"""US consolidated fundamentals and audited segment disclosures from SEC EDGAR."""

from __future__ import annotations

import os
import re
from collections import defaultdict
from datetime import date
from urllib.parse import urlparse

from bs4 import BeautifulSoup

from ..fundamentals_store import SourceError, complete_annual, iso_date, number, percentage
from .cn_fundamentals import eastmoney_product_segments, optional


SEC = "https://www.sec.gov"
DATA = "https://data.sec.gov"
SOURCE = "SEC EDGAR"
SEC_CONTACT_MISSING = (
    "SEC EDGAR 要求请求方提供真实联系人：请在「策略回测实验室 → 本地数据仓管理 → SEC EDGAR 联系人」填写您本人的姓名与邮箱，"
    "或设置环境变量 SRW_SEC_USER_AGENT（例如 \"Jane Doe jane@yourdomain.com\"）。"
    " / SEC EDGAR requires a real contact: add your own name and email under "
    "Backtesting Lab → Local Market Store → SEC EDGAR contact, or set SRW_SEC_USER_AGENT (e.g. \"Jane Doe jane@yourdomain.com\")."
)


def sec_user_agent():
    """The user's own SEC contact, read on every call so a newly saved setting applies at once."""
    value = (os.environ.get("SRW_SEC_USER_AGENT") or "").strip()
    if "@" not in value or re.search(r"@example\.(com|org|net)\b", value, re.I) or any(c in value for c in "\r\n\0"):
        raise SourceError(SEC_CONTACT_MISSING)
    return value
ANNUAL_FORMS = {"10-K", "10-K/A"}
QUARTER_FORMS = {"10-Q", "10-Q/A"}
CONCEPTS = {
    "revenue": ("RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "SalesRevenueNet",
                "RevenueFromContractWithCustomerIncludingAssessedTax"),
    "net_profit_parent": ("NetIncomeLoss",),
    "ocf": ("NetCashProvidedByUsedInOperatingActivities",),
    "capex": ("PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"),
    "gross": ("GrossProfit",),
    "cost": ("CostOfRevenue", "CostOfGoodsAndServicesSold", "CostOfGoodsSold"),
    "rd_expense": ("ResearchAndDevelopmentExpense", "ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost"),
    "sale_expense": ("SellingAndMarketingExpense", "SellingExpense"),
    "manage_expense": ("GeneralAndAdministrativeExpense", "SellingGeneralAndAdministrativeExpense"),
    "finance_expense": ("InterestExpense", "InterestExpenseDebt"),
    "eps_basic": ("EarningsPerShareBasic", "EarningsPerShareBasicAndDiluted"),
    "accounts_receivable": ("AccountsReceivableNetCurrent", "AccountsAndNotesReceivableNet", "ReceivablesNetCurrent"),
    "inventory": ("InventoryNet", "InventoryFinishedGoodsNetOfReserves"),
    "contract_liab": ("ContractWithCustomerLiabilityCurrent", "DeferredRevenueCurrent"),
    "monetary_funds": ("CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsAndShortTermInvestments"),
    "short_loan": ("ShortTermBorrowings", "DebtCurrent"),
    "noncurrent_liab_1y": ("LongTermDebtCurrent",),
    "long_loan": ("LongTermDebtNoncurrent", "LongTermDebt"),
    "lease_liab": ("OperatingLeaseLiabilityNoncurrent", "OperatingLeaseLiability"),
    "current_assets": ("AssetsCurrent",),
    "current_liab": ("LiabilitiesCurrent",),
    "assets": ("Assets",),
    "liabilities": ("Liabilities",),
    "equity": ("StockholdersEquity",),
    "equity_total": ("StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest",),
}
INSTANT = {
    "assets", "liabilities", "equity", "equity_total",
    "accounts_receivable", "inventory", "contract_liab", "monetary_funds",
    "short_loan", "noncurrent_liab_1y", "long_loan", "lease_liab",
    "current_assets", "current_liab",
}


def sec_json(client, url):
    return client.json(url, headers={"User-Agent": sec_user_agent(), "Accept": "application/json"})


def sec_html(client, url):
    if urlparse(url).hostname != "www.sec.gov" or not url.startswith(f"{SEC}/Archives/edgar/data/"):
        raise SourceError("无效的 SEC EDGAR 报告地址")
    return client.request(url, headers={"User-Agent": sec_user_agent(), "Accept": "text/html"})


def lookup_cik(client, ticker):
    ticker = ticker.upper().replace(".", "-")
    payload = sec_json(client, f"{SEC}/files/company_tickers.json")
    match = next((row for row in payload.values() if str(row.get("ticker", "")).upper().replace(".", "-") == ticker), None)
    if not match:
        raise SourceError(f"SEC ticker 索引没有 {ticker}")
    return int(match["cik_str"])


def filing_rows(index, cik):
    records = []
    for i, form in enumerate(index.get("form") or []):
        if form not in ANNUAL_FORMS | QUARTER_FORMS:
            continue
        end, filed = iso_date(index["reportDate"][i]), iso_date(index["filingDate"][i])
        accn, document = index["accessionNumber"][i], index["primaryDocument"][i]
        if not end or not filed or filed < end or not re.fullmatch(r"\d{10}-\d{2}-\d{6}", accn):
            continue
        valid_name = re.fullmatch(r"[A-Za-z0-9_.-]+\.(?:html?|txt)", document, re.I)
        url = f"{SEC}/Archives/edgar/data/{cik}/{accn.replace('-', '')}/{document}" if valid_name else None
        records.append({"end": end, "filed": filed, "accn": accn, "form": form, "url": url})
    return records


def report_rows(client, cik, warnings):
    index = sec_json(client, f"{DATA}/submissions/CIK{cik:010}.json")["filings"]
    rows = filing_rows(index["recent"], cik)
    cutoff = f"{date.today().year - 11}-01-01"
    for old in index.get("files", []):
        name = old.get("name", "")
        if str(old.get("filingTo") or "") < cutoff or not re.fullmatch(r"CIK\d{10}-submissions-\d+\.json", name):
            continue
        historic = optional(lambda: sec_json(client, f"{DATA}/submissions/{name}"), warnings, "SEC 历史申报索引")
        if historic:
            rows.extend(filing_rows(historic, cik))
    return sorted({row["accn"]: row for row in rows}.values(), key=lambda row: (row["end"], row["filed"]))


def companyfacts_index(payload):
    concepts = payload.get("facts", {}).get("us-gaap", {})
    index = defaultdict(lambda: defaultdict(list))
    for field, tags in CONCEPTS.items():
        unit = "USD/shares" if field == "eps_basic" else "USD"
        for rank, tag in enumerate(tags):
            for fact in concepts.get(tag, {}).get("units", {}).get(unit, []):
                end, start = iso_date(fact.get("end")), iso_date(fact.get("start"))
                value = number(fact.get("val"))
                if not end or value is None or (field in INSTANT) != (start is None):
                    continue
                index[fact.get("accn"), end][field].append((rank, tag, start, value, fact.get("filed"), fact.get("form")))
    return index


def elapsed(start, end):
    return (date.fromisoformat(end) - date.fromisoformat(start)).days + 1


def filing_metrics(index, filing, duration):
    accn, end = filing["accn"], filing["end"]
    lo, hi = duration
    matches = index.get((accn, end), {})
    # Use the same exact start/end on every flow in a row. Distinct contexts never get mixed.
    starts = sorted(
        {fact[2] for field in ("revenue", "net_profit_parent", "ocf", "eps_basic")
         for fact in matches.get(field, []) if fact[2] and lo <= elapsed(fact[2], end) <= hi},
        key=lambda value: abs(elapsed(value, end) - (lo + hi) / 2),
    )
    if not starts:
        return {}, {}, None
    start = starts[0]
    found, tags = {}, {}
    for field, candidates in matches.items():
        eligible = [fact for fact in candidates if fact[2] == (None if field in INSTANT else start)
                    and fact[4] == filing["filed"] and fact[5] == filing["form"]]
        if not eligible:
            continue
        primary = min(fact[0] for fact in eligible)
        entries = [fact for fact in eligible if fact[0] == primary]
        values = {fact[3] for fact in entries}
        if len(values) == 1:
            found[field] = values.pop()
            tags[field] = entries[0][1]
    return found, tags, start


def gaap_metrics(found, prior_equity=None):
    values = {
        key: found.get(key)
        for key in (
            "revenue", "net_profit_parent", "ocf", "capex", "rd_expense", "eps_basic",
            "sale_expense", "manage_expense", "finance_expense",
            "accounts_receivable", "inventory", "contract_liab", "monetary_funds",
            "short_loan", "noncurrent_liab_1y", "long_loan", "lease_liab",
            "current_assets", "current_liab",
        )
    }
    revenue, net = values["revenue"], values["net_profit_parent"]
    gross, cost = found.get("gross"), found.get("cost")
    if gross is None and cost is not None and revenue is not None:
        gross = revenue - cost
    if cost is None and gross is not None and revenue is not None:
        cost = revenue - gross
    assets, liabilities = found.get("assets"), found.get("liabilities")
    if liabilities is None and assets is not None and "equity_total" in found:
        liabilities = assets - found["equity_total"]
    equity = found.get("equity")
    equity_total = found.get("equity_total") if found.get("equity_total") is not None else equity
    roe = percentage(net, (equity + prior_equity) / 2) if equity is not None and prior_equity is not None else None
    values.update(
        operating_cost=cost,
        total_assets=assets,
        total_liab=liabilities,
        total_equity=equity_total,
        parent_equity=equity,
        gross_margin_pct=percentage(gross, revenue),
        net_margin_pct=percentage(net, revenue),
        roe_pct=roe,
        debt_ratio_pct=percentage(liabilities, assets),
    )
    return values


def equity_before_period(index, filing, start):
    target = date.fromisoformat(start).toordinal() - 1
    for offset in range(8):
        key = filing["accn"], date.fromordinal(target - offset).isoformat()
        choices = {f[3] for f in index.get(key, {}).get("equity", [])
                   if f[4] == filing["filed"] and f[5] == filing["form"]}
        if len(choices) == 1:
            return choices.pop()
    return None


def quarter_growth(index, filing, start, values):
    current_end = date.fromisoformat(filing["end"]).toordinal()
    current_start = date.fromisoformat(start).toordinal()
    matches = []
    for offset in range(357, 374):
        end = date.fromordinal(current_end - offset).isoformat()
        prior, tags, prior_start = filing_metrics(index, dict(filing, end=end),
                                                   (elapsed(start, filing["end"]) - 3, elapsed(start, filing["end"]) + 3))
        if prior_start and abs(current_start - date.fromisoformat(prior_start).toordinal() - offset) <= 3:
            matches.append((prior, tags, prior_start, end))
    if len(matches) != 1:
        return {}
    prior, _, _, _ = matches[0]
    output = {}
    for field in ("revenue", "net_profit_parent"):
        previous, current = prior.get(field), values.get(field)
        yoy_field = "net_profit_yoy_pct" if field == "net_profit_parent" else "revenue_yoy_pct"
        if current is not None and previous not in (None, 0):
            output[yoy_field] = (current - previous) / abs(previous) * 100
    return output


def fact_provenance(filing, start, tags):
    facts = ", ".join(f"{metric}={tag}" for metric, tag in sorted(tags.items()))
    return (f'{filing["form"]} {filing["accn"]}; filed {filing["filed"]}; {start} 至 {filing["end"]}; '
            f'{facts}; {filing["url"] or DATA}')


def extract_financials(symbol, filings, payload):
    annual, quarterly, reports = [], [], []
    ticker = symbol.split(".")[0]
    identity = {"symbol": symbol, "market": "US"}
    index = companyfacts_index(payload)
    # The SEC's fiscal period belongs to the filing, including issuers with non-calendar years.
    fiscal_periods = defaultdict(set)
    for concept in payload.get("facts", {}).get("us-gaap", {}).values():
        for facts in concept.get("units", {}).values():
            for fact in facts:
                if fact.get("fp") in {"Q1", "Q2", "Q3"} and fact.get("form") in QUARTER_FORMS:
                    fiscal_periods[fact.get("accn"), fact.get("end")].add(fact["fp"])
    full_years, nine_months = [], []
    years = sorted({int(f["end"][:4]) for f in filings if f["form"] in ANNUAL_FORMS})[-10:]
    for filing in filings:
        end, form = filing["end"], filing["form"]
        fiscal_year = int(end[:4])
        if form in ANNUAL_FORMS and fiscal_year in years:
            if filing["url"]:
                reports.append(dict(
                    identity, fiscal_year=fiscal_year, filing_date=filing["filed"], report_title=f"{ticker} {form} FY{fiscal_year}",
                    report_version=filing["accn"], language="en", source_name=SOURCE, source_url=filing["url"],
                    parse_status="indexed", note="提交了 10-K/A" if form == "10-K/A" else None,
                ))
            found, tags, start = filing_metrics(index, filing, (350, 380))
            if not start or not any(key in found for key in ("revenue", "net_profit_parent", "ocf")):
                continue
            vals = gaap_metrics(found, equity_before_period(index, filing, start))
            full_years.append((filing, start, vals))
            provenance = fact_provenance(filing, start, tags)
            annual.append(complete_annual(dict(
                identity, **vals, fiscal_year=fiscal_year, fiscal_year_end=end, currency="USD", unit_scale=1,
                accounting_basis="合并报表 / US GAAP", restated_flag=form == "10-K/A",
                report_version=f'{filing["filed"]}/{filing["accn"]}', source_name=SOURCE,
                source_ref=provenance,
                balance_source_ref=provenance if any(vals.get(k) is not None for k in ("total_assets", "total_liab", "parent_equity", "monetary_funds")) else None,
            )))
        if fiscal_year >= date.today().year - 5:
            periods = (("Q4", (75, 105)),) if form in ANNUAL_FORMS else (("Q", (75, 105)), ("H1", (165, 200)), ("9M", (255, 295)))
            for kind, bounds in periods:
                found, tags, start = filing_metrics(index, filing, bounds)
                if not start:
                    continue
                vals = gaap_metrics(found, equity_before_period(index, filing, start))
                if kind == "9M":
                    nine_months.append((filing, start, vals))
                growth = quarter_growth(index, filing, start, vals)
                provenance = fact_provenance(filing, start, tags)
                if growth:
                    provenance += "；同比基于同一申报文件的上年同期，分母取绝对值"
                periods_for_filing = fiscal_periods.get((filing["accn"], end), set())
                period_type = next(iter(periods_for_filing)) if kind == "Q" and len(periods_for_filing) == 1 else kind
                quarterly.append(dict(
                    identity, **vals, **growth, report_date=end, notice_date=filing["filed"], period_type=period_type, currency="USD",
                    source_name=SOURCE, source_ref=provenance,
                ))
    for filing, start, full in full_years:
        end, notice = filing["end"], filing["filed"]
        if int(end[:4]) < date.today().year - 5 or any(
            row["report_date"] == end and row["period_type"] == "Q4" and row["notice_date"] == notice for row in quarterly
        ):
            continue
        matching = [
            (prior, values) for prior, prior_start, values in nine_months
            if prior_start == start and prior["filed"] <= notice and 75 <= elapsed(prior["end"], end) - 1 <= 105
        ]
        if not matching:
            continue
        prior, prior_values = max(matching, key=lambda pair: (pair[0]["end"], pair[0]["filed"]))
        # Cumulative cash flows are subtracted in the same currency and fiscal period. Ratios and EPS
        # require their own disclosures and are not subtracted.
        vals = {field: full[field] - prior_values[field] for field in ("revenue", "net_profit_parent", "ocf", "rd_expense")
                if full[field] is not None and prior_values[field] is not None}
        if vals:
            quarterly.append(dict(
                identity, **vals, currency="USD", report_date=end, notice_date=notice, period_type="Q4",
                net_margin_pct=percentage(vals.get("net_profit_parent"), vals.get("revenue")),
                source_name=SOURCE,
                source_ref=f'{filing["form"]} {filing["accn"]} {end} ({notice}) 减 9M {prior["form"]} {prior["accn"]} '
                           f'{prior["end"]} ({prior["filed"]})；{filing["url"]}；{prior["url"]}',
            ))
    return annual, quarterly, reports


SEGMENT_NAMES = {
    "ComputeAndNetworkingSegmentMember": ("Compute & Networking", "计算与网络"),
    "ComputeAndNetworkingMember": ("Compute & Networking", "计算与网络"),
    "GraphicsSegmentMember": ("Graphics", "图形"),
    "GpuSegmentMember": ("GPU", "图形处理器"),
    "GpuMember": ("GPU", "图形处理器"),
    "GPUMember": ("GPU", "图形处理器"),
    "TegraProcessorSegmentMember": ("Tegra Processor", "Tegra 处理器"),
}
SEGMENT_AXIS = {"StatementBusinessSegmentsAxis", "BusinessSegmentsAxis"}
REVENUE_CONCEPTS = set(CONCEPTS["revenue"]) | {"RevenueFromExternalCustomers"}


def local_name(value):
    return value.split(":")[-1]


def segment_label(member):
    if member in SEGMENT_NAMES:
        return SEGMENT_NAMES[member]
    value = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", re.sub(r"(?:Segment)?Member$", "", member))
    return value, None


def filing_html(content):
    return BeautifulSoup(re.sub(rb"^<\?xml[^>]+>\s*", b"", content, count=1), "lxml")


def usd_units(soup):
    return {tag.get("id") for tag in soup.find_all("xbrli:unit") if local_name(tag.get_text(strip=True)) == "USD"}


def inline_number(fact):
    value, scale = number(fact.get_text(strip=True)), str(fact.get("scale", "0")).strip()
    if value is None or not re.fullmatch(r"-?\d{1,2}", scale):
        return None
    exp = int(scale)
    if exp < -12 or exp > 18:
        return None
    return value * 10 ** exp * (-1 if fact.get("sign") == "-" else 1)


def supplement_capex(soup, annual_row):
    if annual_row["capex"] is not None:
        return
    # Company Facts omits issuer-specific concepts. Admit this cash-flow line only on the original
    # filing, USD and exact fiscal period, with no dimensional members.
    contexts = set()
    for ctx in soup.find_all("xbrli:context"):
        start, end = ctx.find("xbrli:startdate"), ctx.find("xbrli:enddate")
        if not start or not end or ctx.find("xbrldi:explicitmember") or ctx.find("xbrldi:typedmember"):
            continue
        start, end = iso_date(start.get_text()), iso_date(end.get_text())
        if end != annual_row["fiscal_year_end"] or not start or f"{start} 至 {end}" not in annual_row["source_ref"]:
            continue
        contexts.add(ctx.get("id"))
    unit_ids = usd_units(soup)
    tag_name = "nvda:PurchasesOfPropertyAndEquipmentAndIntangibleAssets"
    values = {inline_number(fact) for fact in soup.find_all("ix:nonfraction", attrs={"name": tag_name})
              if fact.get("contextref") in contexts and fact.get("unitref") in unit_ids}
    values.discard(None)
    if len(values) == 1:
        annual_row["capex"] = values.pop()
        annual_row["source_ref"] += f"; capex={tag_name}（含无形资产）"
        complete_annual(annual_row)


def extract_segments(symbol, soup, report, annual):
    contexts = {}
    for ctx in soup.find_all("xbrli:context"):
        start, end = ctx.find("xbrli:startdate"), ctx.find("xbrli:enddate")
        if not start or not end:
            continue
        start, end = iso_date(start.get_text()), iso_date(end.get_text())
        members = [(local_name(m.get("dimension", "")), local_name(m.get_text(strip=True)))
                   for m in ctx.find_all("xbrldi:explicitmember")]
        if start and end and 350 <= elapsed(start, end) <= 380 and members:
            contexts[ctx.get("id")] = (end, members)
    candidates = defaultdict(set)
    datacenter = defaultdict(set)
    ends = {r["fiscal_year_end"]: r for r in annual}
    units = usd_units(soup)
    for fact in soup.find_all("ix:nonfraction"):
        context = contexts.get(fact.get("contextref"))
        if local_name(fact.get("name", "")) not in REVENUE_CONCEPTS or not context or fact.get("unitref") not in units:
            continue
        end, members = context
        value = inline_number(fact)
        if end not in ends or value is None:
            continue
        if len(members) == 1 and members[0][1] == "DataCenterMember":
            datacenter[end].add(value)
        # Use the operating-segment axis. A geography or end-market axis would double count sales.
        segments = [member for axis, member in members if axis in SEGMENT_AXIS
                    and member not in {"OperatingSegmentsMember", "ReportableSegmentsMember"}]
        if len(segments) == 1 and len(members) <= 2 and all(
            axis in SEGMENT_AXIS or member in {"OperatingSegmentsMember", "ReportableSegmentsMember"} for axis, member in members
        ):
            candidates[end, segments[0]].add(value)
    restructure = symbol == "NVDA.US" and report["fiscal_year"] == 2021 and soup.find(string=re.compile(
        r'We changed our reportable segments to .*Graphics.*Compute & Networking.*first quarter of fiscal year 2021', re.I
    ))
    rows = []
    for (end, member), amounts in candidates.items():
        if len(amounts) != 1:
            continue
        financials = ends[end]
        name, translation = segment_label(member)
        amount = next(iter(amounts))
        metrics = {}
        if financials.get("rd_intensity_pct") is not None:
            metrics["rd_intensity_pct"] = financials["rd_intensity_pct"]
        if name == "Compute & Networking" and len(datacenter[end]) == 1:
            metrics["datacenter_revenue"] = next(iter(datacenter[end]))
        changed = bool(restructure and financials["fiscal_year"] == 2021 and name == "Compute & Networking")
        rows.append({
            "symbol": symbol, "market": "US", "fiscal_year": financials["fiscal_year"], "segment_name": name,
            "change_event": "split" if changed else None,
            "change_note": "原 GPU、Tegra Processor 业务分拆并重组为 Graphics 和 Compute & Networking（Item 7）" if changed else None,
            "segment_name_zh": translation, "revenue": amount, "revenue_share_pct": percentage(amount, financials["revenue"]),
            "currency": "USD", "industry_metric_json": metrics or None, "source_name": SOURCE,
            "source_ref": f'{report["report_title"]} / iXBRL operating segments / {member} {end} / {report["source_url"]}',
        })
    return rows


def import_us(client, symbol):
    warnings = []
    cik = lookup_cik(client, symbol.rsplit(".", 1)[0])
    filings = report_rows(client, cik, warnings)
    payload = sec_json(client, f"{DATA}/api/xbrl/companyfacts/CIK{cik:010}.json")
    annual, quarterly, reports = extract_financials(symbol, filings, payload)
    segments = {}
    # Original filings take precedence over comparative segment labels reshaped in later reports.
    for report in sorted(reports, key=lambda r: r["fiscal_year"], reverse=True):
        year = report["fiscal_year"]
        if not report["source_url"].endswith((".html", ".htm")) or report.get("note"):
            continue
        content = optional(lambda: sec_html(client, report["source_url"]), warnings, f"SEC {year} 分部")
        if not content:
            continue
        soup = filing_html(content)
        for row in annual:
            if symbol == "NVDA.US" and row["report_version"].endswith("/" + report["report_version"]):
                supplement_capex(soup, row)
        by_year = defaultdict(list)
        for row in extract_segments(symbol, soup, report, annual):
            by_year[row["fiscal_year"]].append(row)
        for segment_year, rows in by_year.items():
            # In descending filing order, overwrite comparatives up to the original filing.
            if segment_year <= year:
                segments[segment_year] = rows
    ticker = symbol.rsplit(".", 1)[0]
    fallback = optional(lambda: eastmoney_product_segments(
        client, symbol, [f"{ticker}.{exchange}" for exchange in ("O", "N", "A")],
        [row for row in annual if row["fiscal_year"] not in segments],
        "RPT_USF10_INFO_PRODUCTSTRUCTURE", "PRODUCT_NAME", "东方财富 美股 F10 / 分产品",
    ), warnings, "东方财富 美股分部") or []
    return {
        "fundamentals_annual": annual, "fundamentals_quarterly": quarterly, "annual_report_index": reports,
        "business_segments": [row for rows in segments.values() for row in rows] + fallback,
    }, warnings
