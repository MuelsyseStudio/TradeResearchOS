"""Hong Kong financials and permitted issuer IR documents."""

from __future__ import annotations

import re
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory

from ..fundamentals_store import SourceError, complete_annual, iso_date, number, percentage
from .cn_fundamentals import eastmoney_product_segments, eastmoney_rows, optional
from .mda_keyword_engine import pdf_pages


COVERAGE_NOTE = "港股覆盖以合规来源及已导入本地年报为准"
MAIN = "RPT_HKF10_FN_MAININDICATOR"
DISCLOSURES = "RPT_HKF10_FN_GMAININDICATOR"
INCOME = "RPT_HKF10_FN_INCOME"
BALANCE = "RPT_HKF10_FN_BALANCE"
CASH = "RPT_HKF10_FN_CASHFLOW_PC"
# Verified public issuer IR files. Website upload dates are recorded as such in the index.
TENCENT_REPORTS = {
    2025: ("2026-04-09", "62d786fcf3d3c8cb7e54791ee95439ac"),
    2024: ("2025-04-08", "1132b72b565389d1b913aea60a648d73"),
    2023: ("2024-04-08", "e95c902973fc282be3b3e285c6245281"),
}
CURRENCIES = {"人民币": "CNY", "港元": "HKD", "港币": "HKD", "美元": "USD", "欧元": "EUR",
              "新加坡元": "SGD", "日元": "JPY", "英镑": "GBP"}
FIELDS = {
    "revenue": "OPERATE_INCOME", "revenue_yoy_pct": "OPERATE_INCOME_YOY", "net_profit_parent": "HOLDER_PROFIT",
    "net_profit_yoy_pct": "HOLDER_PROFIT_YOY", "gross_margin_pct": "GROSS_PROFIT_RATIO", "roe_pct": "ROE_AVG",
    "debt_ratio_pct": "DEBT_ASSET_RATIO", "eps_basic": "BASIC_EPS",
}
HK_BALANCE_CODES = {
    "total_assets": "004009999",
    "total_liab": "004025999",
    "total_equity": "004036999",
    "parent_equity": "004030999",
    "current_assets": "004002999",
    "current_liab": "004011999",
    "monetary_funds": "004002010",
    "accounts_receivable": "004002003",
    "inventory": "004002001",
    "contract_liab": "004011007",
    "short_loan": "004011010",
    "long_loan": "004020001",
    "bonds_payable": "004020018",
    "lease_liab": "004020005",
}
HK_INCOME_CODES = {
    "operating_cost": "004005001",
    "sale_expense": "004010003",
    "manage_expense": "004010004",
    "finance_expense": "004011201",
}


def first_value(*values):
    return next((value for value in values if value is not None), None)


def hk_identity(symbol):
    return {"symbol": symbol, "market": "HK"}


def reporting_currency(value):
    if isinstance(value, str):
        return CURRENCIES.get(value) or (value if re.fullmatch(r"[A-Z]{3}", value) else None)
    return None


def group_statements(rows):
    grouped = {}
    for row in rows:
        end = iso_date(row.get("REPORT_DATE"))
        kind = str(row.get("DATE_TYPE_CODE"))
        key = str(row.get("STD_ITEM_CODE"))
        value = number(row.get("AMOUNT"))
        if end and value is not None:
            grouped.setdefault((end, kind), {}).setdefault(key, []).append((value, row.get("CURRENCY_CODE")))
    return grouped


def statement_value(group, key, currency):
    values = {value for value, explicit in group.get(key, []) if not explicit or explicit == currency}
    return next(iter(values)) if len(values) == 1 else None


def hk_periods(symbol, dated, general, statements):
    cash, balance, income = (group_statements(rows) for rows in statements)
    older = {(iso_date(row.get("REPORT_DATE")), str(row.get("DATE_TYPE_CODE"))): row for row in general}
    annual, quarterly = [], []
    for row in dated:
        end = iso_date(row.get("REPORT_DATE"))
        kind = str(row.get("DATE_TYPE_CODE"))
        start = iso_date(row.get("START_DATE"))
        currency = reporting_currency(row.get("CURRENCY_ABBR")) or reporting_currency(row.get("CURRENCY"))
        if not end or not currency or kind not in {"001", "002", "003", "004"}:
            continue
        key = end, kind
        alt = older.get(key, {})
        # The main indicator may expose listing currency. Join statement items by disclosed reporting currency.
        vals = {field: number(row.get(tag)) for field, tag in FIELDS.items()}
        parent = number(row.get("HOLDER_PROFITACTUAL"))
        vals["net_profit_parent"] = first_value(parent, statement_value(income.get(key, {}), "004025002", currency))
        vals["net_profit_yoy_pct"] = number(row.get("HOLDER_PROFITACTUAL_YOY"))
        # Some older rows label HOLDER_PROFIT as total profit. Without an explicit parent line it remains NULL.
        if parent is not None and number(alt.get("HOLDER_PROFIT")) == parent and vals["net_profit_yoy_pct"] is None:
            vals["net_profit_yoy_pct"] = number(alt.get("HOLDER_PROFIT_YOY"))
        vals["net_margin_pct"] = percentage(vals["net_profit_parent"], vals["revenue"])
        notice = iso_date(row.get("NOTICE_DATE"))
        version = iso_date(row.get("UPDATE_DATE")) or notice
        rows_cash = cash.get(key, {})
        cash_in_statement = statement_value(rows_cash, "003999", currency)
        # Main indicator OCF is admitted only when its amount is reconciled with the report-currency statement.
        main_ocf = number(alt.get("NETCASH_OPERATE"))
        vals["ocf"] = cash_in_statement if main_ocf is None or cash_in_statement == main_ocf else None
        source = (f'{row.get("REPORT_DATA_TYPE") or end} {end}; {DISCLOSURES}; {MAIN}; 公告 {notice or "—"}')
        if kind == "001":
            if not start or not 350 <= (date.fromisoformat(end) - date.fromisoformat(start)).days + 1 <= 380:
                continue
            bal_group = balance.get(key, {})
            inc_group = income.get(key, {})
            for field, code in HK_BALANCE_CODES.items():
                vals[field] = statement_value(bal_group, code, currency)
            for field, code in HK_INCOME_CODES.items():
                vals[field] = statement_value(inc_group, code, currency)
            assets = vals.get("total_assets")
            liabilities = vals.get("total_liab")
            if vals["debt_ratio_pct"] is None:
                vals["debt_ratio_pct"] = percentage(liabilities, assets)
            vals["capex"] = statement_value(rows_cash, "005005", currency)
            has_bal = any(vals.get(k) is not None for k in HK_BALANCE_CODES)
            annual.append(complete_annual(dict(
                hk_identity(symbol), **vals, fiscal_year=int(end[:4]), fiscal_year_end=end, currency=currency,
                unit_scale=1, accounting_basis=f'合并报表 / {row.get("ACCOUNTING_STANDARDS") or "会计准则未标注"}',
                restated_flag=None, report_version=version or end, source_name="东方财富 港股 F10",
                source_ref=f"{source}; {INCOME}; {BALANCE}; {CASH}（CapEx 为购建固定资产）",
                balance_source_ref=f"{BALANCE} ({end}, {currency})" if has_bal else None,
            )))
        elif notice and notice >= end and int(end[:4]) >= date.today().year - 5:
            quarterly.append(dict(
                hk_identity(symbol), **vals, report_date=end, notice_date=max(notice, version),
                period_type={"002": "H1", "003": "Q1", "004": "9M"}[kind], currency=currency,
                source_name="东方财富 港股 F10", source_ref=f"{source}; {CASH}; 当前版本日期 {version}",
            ))
    return sorted(annual, key=lambda r: r["fiscal_year"])[-10:], quarterly


def yahoo_annual(symbol):
    try:
        import yfinance as yf
        ticker = yf.Ticker(f'{int(symbol.split(".")[0]):04}.HK')
        currency = reporting_currency(ticker.get_info().get("financialCurrency"))
        if not currency:
            return []
        frames = (ticker.income_stmt, ticker.cash_flow, ticker.balance_sheet)
        fields = {
            "revenue": (0, "Total Revenue"), "net_profit_parent": (0, "Net Income"),
            "ocf": (1, "Operating Cash Flow"), "capex": (1, "Capital Expenditure"),
            "rd_expense": (0, "Research And Development"), "gross": (0, "Gross Profit"),
            "eps_basic": (0, "Basic EPS"), "assets": (2, "Total Assets"),
            "liabilities": (2, "Total Liabilities Net Minority Interest"),
        }
        rows = []
        for end in frames[0].columns:
            values = {}
            for field, (index, line) in fields.items():
                frame = frames[index]
                values[field] = number(frame.at[line, end]) if line in frame.index and end in frame.columns else None
            if values["revenue"] is None and values["net_profit_parent"] is None:
                continue
            values["gross_margin_pct"] = percentage(values.pop("gross"), values["revenue"])
            values["debt_ratio_pct"] = percentage(values.pop("liabilities"), values.pop("assets"))
            date_end = iso_date(end)
            rows.append(complete_annual(dict(
                hk_identity(symbol), **values, fiscal_year=int(date_end[:4]), fiscal_year_end=date_end,
                currency=currency, unit_scale=1, accounting_basis="Yahoo Finance 年度合并财务报表",
                restated_flag=None, report_version="provider_snapshot", source_name="Yahoo Finance / yfinance",
                source_ref=f'{ticker.ticker} {date_end} / income_stmt, cash_flow, balance_sheet',
            )))
        return rows
    except (AttributeError, KeyError, TypeError, ValueError, OSError, ImportError, RuntimeError) as exc:
        raise SourceError(f"Yahoo 年度财务暂不可用（{exc.__class__.__name__}）") from exc


def issuer_reports(symbol):
    if symbol != "00700.HK":
        return []
    return [
        dict(hk_identity(symbol), fiscal_year=year, filing_date=day, report_title=f"Tencent Holdings Annual Report {year}",
             report_version=f"ir-{day}", language="en", source_name="腾讯投资者关系",
             source_url=f'https://static.www.tencent.com/uploads/{day.replace("-", "/")}/{key}.pdf',
             parse_status="indexed", note="发行人网站上传日期")
        for year, (day, key) in TENCENT_REPORTS.items()
    ]


TENCENT_SEGMENTS = {
    "VAS": "增值服务", "Marketing Services": "营销服务", "Online Advertising": "网络广告",
    "FinTech and Business Services": "金融科技及企业服务", "Others": "其他",
}
TENCENT_GROUP = "|".join(TENCENT_SEGMENTS)
TENCENT_ROW = re.compile(rf"^\s*({TENCENT_GROUP})\s+([\d,]+)\s+([\d,]+)\s+([+-]?\d+)%\s+(\d+)%\s+(\d+)%\s*$")
TENCENT_LEGACY = re.compile(rf"^\s*({TENCENT_GROUP})\s+([\d,]+)\s+(\d+)%\s+([\d,]+)\s+(\d+)%\s*$")


def tencent_table(text):
    parsed = []
    for line in text.splitlines():
        if row := TENCENT_ROW.fullmatch(line):
            name, current, previous, yoy, share, prev_share = row.groups()
            change = int(yoy)
        elif row := TENCENT_LEGACY.fullmatch(line):
            name, current, share, previous, prev_share = row.groups()
            change = None
        else:
            continue
        current, previous = (int(value.replace(",", "")) * 1_000_000 for value in (current, previous))
        parsed.append((name, current, previous, int(share), int(prev_share), change))
    return parsed


def tencent_segments(pages, report, annual):
    """Extract only the issuer's full-year consolidated segment table and reconcile its revenue."""
    year = report["fiscal_year"]
    if not annual or annual.get("currency") != "CNY" or annual.get("revenue") is None:
        return []
    rows = []
    renamed_page = next((i for i, text in enumerate(pages, 1) if re.search(
        r"renamed this revenue segment from .Online Advertising. to .Marketing Services. during the year ended\s+31 December\s+2024",
        text, re.I)), None)
    for page, text in enumerate(pages, 1):
        if "Revenues" not in text or "RMB in millions" not in text:
            continue
        matched = tencent_table(text)
        if not matched or sum(item[1] for item in matched) != annual["revenue"]:
            continue
        for name, amount, prior, share, _, yoy in matched:
            event = year == 2024 and name == "Marketing Services" and renamed_page
            ref = f'{report["report_title"]} / 收入分部表 / PDF 第 {page} 页 / {report["source_url"]}#page={page}'
            if event:
                ref += f"；更名依据见 PDF 第 {renamed_page} 页"
            rows.append(dict(
                hk_identity(report["symbol"]), fiscal_year=year, segment_name=name, segment_name_zh=TENCENT_SEGMENTS[name],
                revenue=amount, revenue_share_pct=share, yoy_pct=yoy if yoy is not None else percentage(amount - prior, prior),
                currency="CNY", source_name=report["source_name"], source_ref=ref,
                change_event="rename" if event else None, change_note="由网络广告更名为营销服务" if event else None,
            ))
        if page < len(pages) and "Gross margin" in pages[page]:
            margins = {item[0]: item[3] for item in tencent_table(pages[page])}
            for row in rows:
                if row["segment_name"] in margins:
                    row["gross_margin_pct"] = margins[row["segment_name"]]
                    row["source_ref"] += f"；毛利率于 PDF 第 {page + 1} 页"
        return rows
    return []


def import_hk(client, symbol):
    warnings = []
    def pull(report, **kwargs):
        return optional(lambda: eastmoney_rows(client, symbol, report, market="HKF10", **kwargs), warnings, report) or []

    dated = pull(DISCLOSURES, limit=60)
    general = pull(MAIN, limit=60)
    # Cash flow rows lack disclosure dates. Their amounts join only by the matching fiscal statement period.
    cash = pull(CASH, where='(STD_ITEM_CODE in ("003999","005005"))', limit=180)
    inc_codes = ",".join(f'"{c}"' for c in sorted({"004025002", *HK_INCOME_CODES.values()}))
    bal_codes = ",".join(f'"{c}"' for c in sorted(HK_BALANCE_CODES.values()))
    income = pull(INCOME, where=f'(STD_ITEM_CODE in ({inc_codes}))', limit=260)
    balance = pull(BALANCE, where=f'(STD_ITEM_CODE in ({bal_codes}))(DATE_TYPE_CODE="001")', limit=300)
    annual, quarterly = hk_periods(symbol, dated, general, (cash, balance, income))
    if len(annual) < 2:
        backup = optional(lambda: yahoo_annual(symbol), warnings, "Yahoo Finance 年报") or []
        years = {row["fiscal_year"] for row in annual}
        annual = sorted(annual + [row for row in backup if row["fiscal_year"] not in years], key=lambda r: r["fiscal_year"])[-10:]
    reports = issuer_reports(symbol)
    annual_by_year = {row["fiscal_year"]: row for row in annual}
    segments = []
    for report in reports:
        def read_segments():
            with TemporaryDirectory(prefix="srw-hk-report-") as temp:
                pdf = Path(temp) / "annual.pdf"
                content = client.request(report["source_url"])
                if not content.startswith(b"%PDF-"):
                    raise SourceError("发行人地址未返回 PDF")
                pdf.write_bytes(content)
                return tencent_segments(pdf_pages(pdf), report, annual_by_year.get(report["fiscal_year"]))
        try:
            segments.extend(read_segments())
        except (SourceError, ValueError, OSError) as exc:
            warnings.append(f'{report["report_title"]}：{exc}')
    covered = {row["fiscal_year"] for row in segments}
    segments.extend(optional(lambda: eastmoney_product_segments(
        client, symbol, [symbol], [row for row in annual if row["fiscal_year"] not in covered],
        "RPT_HKF10_INFO_PRODUCTSTRUCTURE", "PRODUCT_NAME_SIMPLE", "东方财富 港股 F10 / 分产品",
    ), warnings, "东方财富 港股分部") or [])
    if not reports:
        warnings.append("本标的暂无已核对的发行人年报索引，可导入本地年报")
    if not segments:
        warnings.append("当前来源暂无可交叉核对的分部金额")
    return {
        "fundamentals_annual": annual, "fundamentals_quarterly": quarterly, "business_segments": segments,
        "annual_report_index": reports,
    }, warnings
