"""A-share fundamentals from Eastmoney F10, official CNINFO filings and BaoStock."""

from __future__ import annotations

import contextlib
import io
import json
import os
import re
import tempfile
import threading
import time
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urljoin
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from bs4 import BeautifulSoup

from ..fundamentals_store import SourceClient, SourceError, complete_annual, iso_date, number, percentage
from .mda_keyword_engine import pdf_pages

_SZSE_CACHE_LOCK = threading.Lock()
_SZSE_MEM_CACHE: tuple[float, dict[str, str]] | None = None
_SZSE_TTL_SEC = 86400.0


def _szse_cache_path() -> Path:
    base = os.environ.get("SRW_CACHE_DIR", "").strip()
    root = Path(base).expanduser().resolve() if base else Path(tempfile.gettempdir())
    return root / "srw_cninfo_szse_stock_v1.json"


def _load_cninfo_org_map(client) -> dict[str, str]:
    """Load CNINFO code->orgId map with 24h in-memory + disk TTL cache for real SourceClient."""
    global _SZSE_MEM_CACHE
    use_cache = (
        type(client) is SourceClient
        and getattr(type(client), "json", None) is SourceClient.json
        and os.environ.get("SRW_DISABLE_CNINFO_DISK_CACHE", "").strip() != "1"
    )
    now = time.time()
    if use_cache:
        with _SZSE_CACHE_LOCK:
            if _SZSE_MEM_CACHE is not None and (now - _SZSE_MEM_CACHE[0]) < _SZSE_TTL_SEC:
                return _SZSE_MEM_CACHE[1]
            cpath = _szse_cache_path()
            try:
                st = cpath.stat()
                if (now - st.st_mtime) < _SZSE_TTL_SEC:
                    cached = json.loads(cpath.read_text(encoding="utf-8"))
                    if isinstance(cached, dict) and cached:
                        _SZSE_MEM_CACHE = (st.st_mtime, cached)
                        return cached
            except Exception:
                pass

    stock_list = client.json(f"{CNINFO}/new/data/szse_stock.json").get("stockList", [])
    org_map = {
        str(row["code"]): str(row["orgId"])
        for row in stock_list
        if isinstance(row, dict) and row.get("code") and row.get("orgId")
    }
    if use_cache and org_map:
        with _SZSE_CACHE_LOCK:
            _SZSE_MEM_CACHE = (now, org_map)
            cpath = _szse_cache_path()
            try:
                cpath.parent.mkdir(parents=True, exist_ok=True)
                tmp = cpath.with_name(f".{cpath.name}.{os.getpid()}.tmp")
                tmp.write_text(json.dumps(org_map, separators=(",", ":")), encoding="utf-8")
                os.replace(tmp, cpath)
            except Exception:
                pass
    return org_map


DATACENTER = "https://datacenter.eastmoney.com/securities/api/data/v1/get"
F10 = "https://emweb.securities.eastmoney.com/PC_HSF10"
CNINFO = "https://www.cninfo.com.cn"
CNINFO_CDN = "https://static.cninfo.com.cn/"
MAIN = "RPT_F10_FINANCE_MAINFINADATA"
CASH = "RPT_DMSK_FN_CASHFLOW"
INCOME = "RPT_DMSK_FN_INCOME"
BALANCE = "RPT_F10_FINANCE_GBALANCE"
BALANCE_SUMMARY = "RPT_DMSK_FN_BALANCE"
# Year-end balance sheet lines. Financial issuers have no general-template sheet; the summary table
# still carries totals, cash, receivables and inventory for them.
BALANCE_FIELDS = {
    "accounts_receivable": "ACCOUNTS_RECE", "notes_receivable": "NOTE_RECE", "inventory": "INVENTORY",
    "contract_liab": "CONTRACT_LIAB", "advance_receipts": "ADVANCE_RECEIVABLES", "monetary_funds": "MONETARYFUNDS",
    "short_loan": "SHORT_LOAN", "noncurrent_liab_1y": "NONCURRENT_LIAB_1YEAR", "long_loan": "LONG_LOAN",
    "bonds_payable": "BOND_PAYABLE", "lease_liab": "LEASE_LIAB", "current_assets": "TOTAL_CURRENT_ASSETS",
    "current_liab": "TOTAL_CURRENT_LIAB", "total_assets": "TOTAL_ASSETS", "total_liab": "TOTAL_LIABILITIES",
    "total_equity": "TOTAL_EQUITY", "parent_equity": "TOTAL_PARENT_EQUITY",
}
INCOME_FIELDS = {
    "operating_cost": "OPERATE_COST", "sale_expense": "SALE_EXPENSE", "manage_expense": "MANAGE_EXPENSE",
    "finance_expense": "FINANCE_EXPENSE",
}
CN_FIELDS = {
    "revenue": "TOTALOPERATEREVE", "net_profit_parent": "PARENTNETPROFIT",
    "net_profit_deduct": "KCFJCXSYJLR", "ocf": "NETCASH_OPERATE_PK", "gross_margin_pct": "XSMLL",
    "roe_pct": "ROEJQ", "rd_expense": "RDEXPEND", "debt_ratio_pct": "ZCFZL", "eps_basic": "EPSJB",
    "revenue_yoy_pct": "TOTALOPERATEREVETZ", "net_profit_yoy_pct": "PARENTNETPROFITTZ",
}
QUARTER_FIELDS = {
    "revenue": "TOTALOPERATEREVE", "net_profit_parent": "PARENTNETPROFIT", "net_profit_deduct": "DEDU_PARENT_PROFIT",
    "gross_margin_pct": "GROSS_PROFIT_RATIO", "roe_pct": "ROE_DILUTED", "eps_basic": "EPSJB",
    "revenue_yoy_pct": "TOTALOPERATEREVETZ", "net_profit_yoy_pct": "PARENTNETPROFITTZ",
}


def optional(load, warnings, source):
    try:
        return load()
    except (SourceError, KeyError, ValueError, OSError) as exc:
        warnings.append(f"{source}：{exc}")
        return None


def eastmoney_rows(client, symbol, report, *, market="HSF10", where="", limit=100, sort="REPORT_DATE"):
    params = {
        "reportName": report, "filter": f'(SECUCODE="{symbol}"){where}', "columns": "ALL",
        "source": market, "client": "PC", "pageSize": min(limit, 200), "pageNumber": 1,
    }
    if sort:
        params.update(sortColumns=sort, sortTypes="-1")
    rows = []
    while len(rows) < limit:
        payload = client.json(DATACENTER, params=params)
        result = payload.get("result")
        if not result:
            if payload.get("code") == 9501:
                raise SourceError(payload.get("message") or f"{report} 无可用数据")
            break
        rows.extend(result.get("data") or [])
        if params["pageNumber"] >= (result.get("pages") or 1) or not result.get("data"):
            break
        params["pageNumber"] += 1
    return rows[:limit]


def eastmoney_product_segments(client, symbol, vendor_codes, annual, report, name_field, source):
    """Select full-year product data for exact fiscal dates and matching report currencies."""
    by_end = {row["fiscal_year_end"]: row for row in annual}
    if not by_end:
        return []
    dates = ",".join(f"'{end}'" for end in sorted(by_end))
    for vendor_code in vendor_codes:
        source_rows = eastmoney_rows(client, vendor_code, report, market="SECURITIES",
                                     where=f"(REPORT_DATE in ({dates}))", limit=200)
        output = {}
        for item in source_rows:
            start, end = iso_date(item.get("START_DATE")), iso_date(item.get("REPORT_DATE"))
            financial = by_end.get(end)
            name = str(item.get(name_field) or "").strip()
            if not financial or not start or item.get("CURRENCY") != financial["currency"] or not name:
                continue
            if not 350 <= (date.fromisoformat(end) - date.fromisoformat(start)).days + 1 <= 380:
                continue
            if str(item.get("IS_TOTAL")) != "0":
                continue
            share, margin = number(item.get("MBI_RATIO")), number(item.get("GROSS_RPOFIT_RATIO"))
            year = financial["fiscal_year"]
            output[year, name] = {
                "symbol": symbol, "market": financial["market"], "fiscal_year": year, "segment_name": name,
                "segment_name_zh": name, "currency": financial["currency"],
                "revenue": number(item.get("MAIN_BUSINESS_INCOME")),
                "revenue_share_pct": share * 100 if share is not None else None,
                "gross_margin_pct": margin * 100 if margin is not None else None,
                "source_name": source, "source_ref": f"{vendor_code} {start} 至 {end} / {report} / 产品口径 / {name}",
            }
        if output:
            return list(output.values())
    return []


def china_identity(symbol):
    return {"symbol": symbol, "market": "CN"}


def filing_local_date(value):
    try:
        tz = ZoneInfo("Asia/Shanghai")
    except ZoneInfoNotFoundError:
        tz = timezone(timedelta(hours=8))
    try:
        return datetime.fromtimestamp(value / 1000, tz).date().isoformat()
    except (TypeError, OverflowError, OSError, ValueError):
        return None


def annual_reports(client, symbol):
    code, exchange = symbol.split(".")
    referer = {"Referer": f"{CNINFO}/", "X-Requested-With": "XMLHttpRequest"}
    org_map = _load_cninfo_org_map(client)
    org_id = org_map.get(code)
    if not org_id:
        raise SourceError("巨潮证券索引缺少证券组织编号")
    column, plate = {"SH": ("sse", "sh"), "SZ": ("szse", "sz"), "BJ": ("bse", "bj")}[exchange]
    payload = client.json(f"{CNINFO}/new/hisAnnouncement/query", headers=referer, data={
        "stock": f'{code},{org_id}', "column": column, "plate": plate,
        "category": "category_ndbg_szsh", "pageNum": 1, "pageSize": 50, "tabName": "fulltext",
        "isHLtitle": "false", "seDate": f"{date.today().year - 12}-01-01~{date.today().isoformat()}",
    })
    rows = []
    for item in payload.get("announcements") or []:
        title = BeautifulSoup(item.get("announcementTitle") or "", "html.parser").get_text(" ", strip=True)
        match = re.search(r"((?:19|20)\d{2})\s*年(?:年)?(?:度报告|报)", title)
        path = str(item.get("adjunctUrl") or "")
        if (not match or not re.fullmatch(r"finalpage/[0-9/-]+\.pdf", path, re.I)
                or re.search(r"摘要|英文|港股公告|问询|说明会|提示性|公告$|更正公告", title)):
            continue
        if item.get("secCode") != code:
            continue
        rows.append(dict(
            china_identity(symbol), fiscal_year=int(match[1]), filing_date=filing_local_date(item.get("announcementTime")),
            report_title=title, report_version=str(item["announcementId"]), language="zh",
            source_name="巨潮资讯 / CNINFO", source_url=urljoin(CNINFO_CDN, path), parse_status="indexed",
            note="修订版" if re.search(r"修订|更正|更新后", title) else None,
        ))
    return rows


def year_end_balances(full_rows, summary_rows):
    """Map fiscal year-end dates to balance lines, preferring the full general-template sheet."""
    merged = {}
    for rows, report in ((summary_rows, BALANCE_SUMMARY), (full_rows, BALANCE)):
        for row in rows:
            end = iso_date(row.get("REPORT_DATE"))
            if not end or not end.endswith("-12-31") or (row.get("CURRENCY") or "CNY") != "CNY":
                continue
            values = {field: number(row.get(key)) for field, key in BALANCE_FIELDS.items()}
            if not any(value is not None for value in values.values()):
                continue
            notice = iso_date(row.get("NOTICE_DATE")) or "—"
            # The summary table's date can be a later data refresh, so it is not labelled as the filing date.
            label = "公告" if report == BALANCE else "来源日期"
            values["balance_source_ref"] = f"{report} {end}（{label} {notice}）"
            merged[end] = values
    return merged


def cn_periods(symbol, indicators, cashflows, incomes, standalone, balances=None):
    annual, quarterly = [], []
    identity = china_identity(symbol)
    balances = balances or {}
    cash = {iso_date(r.get("REPORT_DATE")): r for r in reversed(cashflows)}
    income = {iso_date(r.get("REPORT_DATE")): r for r in reversed(incomes)}
    versions = {}
    cumulative = {}
    for row in indicators:
        end = iso_date(row.get("REPORT_DATE"))
        notice = iso_date(row.get("NOTICE_DATE"))
        revision = iso_date(row.get("UPDATE_DATE"))
        if not end or row.get("CURRENCY") != "CNY" or int(end[:4]) < date.today().year - 11:
            continue
        if row.get("REPORT_TYPE") != "年报" and not end.endswith("-12-31"):
            if not notice or notice < end or int(end[:4]) < date.today().year - 5:
                continue
        report = row.get("REPORT_DATE_NAME") or end
        values = {field: number(row.get(key)) for field, key in CN_FIELDS.items()}
        values["net_margin_pct"] = percentage(values["net_profit_parent"], values["revenue"])
        if notice and notice >= end:
            cumulative[end] = (max(notice, revision or notice), report, values)
        if row.get("REPORT_TYPE") == "年报":
            statement_cash = cash.get(end, {})
            statement_income = income.get(end, {})
            if values["ocf"] is None:
                values["ocf"] = number(statement_cash.get("NETCASH_OPERATE"))
            if values["rd_expense"] is None:
                values["rd_expense"] = number(statement_income.get("RESEARCH_EXPENSE"))
            extras = {field: number(statement_income.get(key)) for field, key in INCOME_FIELDS.items()}
            extras.update(balances.get(end, {}))
            annual.append(complete_annual(dict(
                identity, **values, **extras, fiscal_year=int(end[:4]), fiscal_year_end=end, currency="CNY",
                unit_scale=1, accounting_basis="合并报表", restated_flag=None,
                report_version=f"{revision or notice or end}/{notice or '未提供公告日'}", source_name="东方财富 F10",
                source_ref=f"{report} {end} / {MAIN}; 现金流 {CASH}（公告 {iso_date(statement_cash.get('NOTICE_DATE')) or '—'}）; 利润表 {INCOME}; 公告 {notice or '—'}，更新 {revision or '—'}",
                capex=number(statement_cash.get("CONSTRUCT_LONG_ASSET")),
            )))
            continue
        if not notice or notice < end:
            continue
        # F10 rewrites historical comparatives. A changed snapshot is usable from its update date.
        effective = max(notice, revision or notice)
        periods = {"一季报": "Q1", "中报": "H1", "三季报": "9M"}
        kind = periods.get(row.get("REPORT_TYPE"))
        if not kind:
            continue
        versions[end] = (notice, effective, report)
        quarterly.append(dict(
            identity, **values, report_date=end, notice_date=effective, period_type=kind, currency="CNY",
            source_name="东方财富 F10", source_ref=f"{report} / {MAIN}; 原公告 {notice}，当前版本可用日 {effective}",
        ))
    for row in standalone:
        end = iso_date(row.get("REPORT_DATE"))
        if end is None or int(end[:4]) < date.today().year - 5:
            continue
        year_data = versions.get(end)
        if year_data is None and end.endswith("-12-31"):
            fy = next((v for v in indicators if iso_date(v.get("REPORT_DATE")) == end and v.get("CURRENCY") == "CNY"), {})
            notice = iso_date(fy.get("NOTICE_DATE"))
            if notice and notice >= end:
                year_data = (notice, max(notice, iso_date(fy.get("UPDATE_DATE")) or notice), fy.get("REPORT_DATE_NAME"))
        if not year_data:
            continue
        notice, effective, report = year_data
        # The standalone endpoint carries no version date. Admit only matching, unrevised report snapshots.
        if effective != notice:
            continue
        quarter = {"03": "Q1", "06": "Q2", "09": "Q3", "12": "Q4"}.get(end[5:7])
        if quarter in (None, "Q1"):
            continue
        vals = {field: number(row.get(key)) for field, key in QUARTER_FIELDS.items()}
        vals["net_margin_pct"] = percentage(vals["net_profit_parent"], vals["revenue"])
        # 东财单季度表不含单季经营现金流与研发费用时，用同财年累计差额补齐
        prev_suffix = {"06-30": "03-31", "09-30": "06-30", "12-31": "09-30"}.get(end[5:])
        cur_cum = cumulative.get(end)
        prev_cum = cumulative.get(f"{end[:4]}-{prev_suffix}") if prev_suffix else None
        if cur_cum and prev_cum:
            for extra_field in ("ocf", "rd_expense"):
                if vals.get(extra_field) is None and cur_cum[2].get(extra_field) is not None and prev_cum[2].get(extra_field) is not None:
                    vals[extra_field] = cur_cum[2][extra_field] - prev_cum[2][extra_field]
        quarterly.append(dict(
            identity, **vals, report_date=end, notice_date=notice, period_type=quarter, currency="CNY",
            source_name="东方财富 F10 单季度", source_ref=f"{report} / ZYZBAjaxNew?type=2; 披露日来自 {MAIN}",
        ))
    direct = {(row["report_date"], row["period_type"]) for row in quarterly}
    flow_fields = ("revenue", "net_profit_parent", "net_profit_deduct", "ocf", "rd_expense")
    previous_periods = {"06-30": ("03-31", "Q2"), "09-30": ("06-30", "Q3"), "12-31": ("09-30", "Q4")}
    for end, (notice, report, vals) in cumulative.items():
        period = previous_periods.get(end[5:])
        if not period or int(end[:4]) < date.today().year - 5:
            continue
        previous, kind = period
        baseline = cumulative.get(f"{end[:4]}-{previous}")
        if not baseline or (end, kind) in direct:
            continue
        previous_notice, previous_report, previous_values = baseline
        derived = {key: vals[key] - previous_values[key]
                   for key in flow_fields if vals[key] is not None and previous_values[key] is not None}
        if not derived:
            continue
        derived["net_margin_pct"] = percentage(derived.get("net_profit_parent"), derived.get("revenue"))
        quarterly.append(dict(
            identity, **derived, report_date=end, notice_date=max(notice, previous_notice), period_type=kind,
            currency="CNY", source_name="东方财富 F10 / 累计差额",
            source_ref=f"{MAIN}；{report}（版本 {notice}）减 {previous_report}（版本 {previous_notice}）",
        ))
    return sorted(annual, key=lambda r: r["fiscal_year"])[-10:], quarterly


def cn_segments(symbol, data, annual):
    by_year = {row["fiscal_year"]: row for row in annual}
    grouped = {}
    for item in data:
        end = iso_date(item.get("REPORT_DATE"))
        if end is None or not end.endswith("-12-31") or int(end[:4]) not in by_year:
            continue
        grouped.setdefault((int(end[:4]), str(item.get("MAINOP_TYPE"))), []).append(item)
    rows = []
    for year, financials in by_year.items():
        for group, label in (("2", "按产品"), ("1", "按行业"), ("3", "按地区")):
            items = grouped.get((year, group))
            if not items:
                continue
            for item in items:
                name = str(item.get("ITEM_NAME") or "").strip()
                if not name or re.match(r"^(其中|合计|总计)", name):
                    continue
                share, gross = number(item.get("MBI_RATIO")), number(item.get("GROSS_RPOFIT_RATIO"))
                revenue = number(item.get("MAIN_BUSINESS_INCOME"))
                rows.append(dict(
                    china_identity(symbol), fiscal_year=year, segment_name=name, segment_name_zh=name,
                    revenue=revenue, revenue_share_pct=share * 100 if share is not None else None,
                    gross_margin_pct=gross * 100 if gross is not None else None, currency=financials["currency"],
                    change_event=None, change_note=None, source_name="东方财富 F10 / 主营构成",
                    source_ref=f'{financials["fiscal_year_end"]} / BusinessAnalysis 或 RPT_F10_FN_MAINOP / {label} {name}，占比按该表主营收入',
                ))
            break
    return rows


def enrich_foundry_segments(client, symbol, segments, reports, warnings):
    if symbol != "688981.SH":
        return
    # The figures are the issuer's year-end monthly capacity in 8-inch equivalents.
    seen = set()
    for report in sorted(reports, key=lambda r: (r["fiscal_year"], r["filing_date"] or ""), reverse=True):
        year = report["fiscal_year"]
        if year in seen:
            continue
        target = next((row for row in segments if row["fiscal_year"] == year and "晶圆" in row["segment_name"]), None)
        if not target:
            continue

        def read_metrics():
            with TemporaryDirectory(prefix="srw-cn-report-") as temp:
                path = Path(temp) / "company.pdf"
                content = client.request(report["source_url"])
                if not content.startswith(b"%PDF-"):
                    raise SourceError("巨潮地址未返回 PDF")
                path.write_bytes(content)
                return pdf_pages(path)

        pages = optional(read_metrics, warnings, f"{year} 年晶圆产能")
        for page, text in enumerate(pages or [], 1):
            text = re.sub(r"\s+", "", text)
            found = re.search(rf"{year}年末[，,]?晶圆月产能(?:为|达)([\d.]+)万片折合8英寸", text)
            utilization = re.search(rf"{year}年(?:度|的)?(?:本集团|本公司)?(?:全年)?(?:平均|年均)产能利用率(?:为|达)([\d.]+)%", text)
            if not found and not utilization:
                continue
            metrics = target.setdefault("industry_metric_json", {})
            if found:
                metrics["wafer_capacity"] = float(found[1]) * 10_000
            if utilization:
                metrics["utilization_pct"] = float(utilization[1])
            target["source_ref"] += f'; {report["report_title"]} PDF 第 {page} 页（按 8 英寸等效片计） {report["source_url"]}#page={page}'
            seen.add(year)


def baostock_snapshot(symbol, quarterly, warnings):
    try:
        import baostock as bs
    except ImportError:
        warnings.append("BaoStock：未安装备用数据组件")
        return [], []
    code, exchange = symbol.split(".")
    if exchange not in {"SH", "SZ"}:
        return [], []
    ticker = f"{exchange.lower()}.{code}"
    years = range(date.today().year - 5, date.today().year + 1)
    needed = {(year, quarter) for year in years for quarter in (1, 2, 3)}
    for row in quarterly:
        match = re.fullmatch(r"Q([1-3])", row["period_type"])
        if match and row["notice_date"][:4] == row["report_date"][:4]:
            needed.discard((int(row["report_date"][:4]), int(match[1])))
    backup, valuations = [], []
    # BaoStock uses sockets and prints status messages to stdout.
    import socket
    old_timeout = socket.getdefaulttimeout()
    socket.setdefaulttimeout(4)
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            session = bs.login()
            if session.error_code != "0":
                raise SourceError(session.error_msg)
            try:
                for year, quarter in sorted(needed):
                    result = bs.query_profit_data(code=ticker, year=year, quarter=quarter)
                    while result.error_code == "0" and result.next():
                        raw = dict(zip(result.fields, result.get_row_data()))
                        end, notice = iso_date(raw.get("statDate")), iso_date(raw.get("pubDate"))
                        if not end or not notice or notice < end:
                            continue
                        # BaoStock netProfit is consolidated net profit; assigning it to parent profit would be incorrect.
                        backup.append(dict(
                            china_identity(symbol), report_date=end, notice_date=notice, period_type=f"BS_Q{quarter}",
                            currency="CNY", revenue=number(raw.get("MBRevenue")),
                            gross_margin_pct=percentage(number(raw.get("gpMargin")), 1),
                            source_name="BaoStock", source_ref=f"query_profit_data statDate={end} pubDate={notice}; MBRevenue 为主营业务收入",
                        ))
                today = date.today()
                result = bs.query_history_k_data_plus(
                    ticker, "date,peTTM,pbMRQ,psTTM,isST", start_date=(today - timedelta(days=366 * 5)).isoformat(),
                    end_date=today.isoformat(), frequency="d", adjustflag="3",
                )
                while result.error_code == "0" and result.next():
                    day, pe, pb, ps, st = result.get_row_data()
                    if iso_date(day):
                        valuations.append(dict(china_identity(symbol), trade_date=day, pe_ttm=number(pe), pb_mrq=number(pb),
                                               ps_ttm=number(ps), is_st=(st == "1") if st in ("0", "1") else None,
                                               source_name="BaoStock / 不复权日线"))
            finally:
                bs.logout()
    except (OSError, SourceError, AttributeError) as exc:
        warnings.append(f"BaoStock：{exc}")
    finally:
        socket.setdefaulttimeout(old_timeout)
    return backup, valuations


def baostock_valuation_history(symbol, years=10):
    """Daily unadjusted PE(TTM)/PB(MRQ)/PS(TTM) plus the CSRC industry used for valuation-method hints."""
    try:
        import baostock as bs
    except ImportError as exc:
        raise SourceError("BaoStock：未安装备用数据组件") from exc
    code, exchange = symbol.split(".")
    if exchange not in {"SH", "SZ"}:
        raise SourceError("BaoStock 仅覆盖沪深 A 股")
    ticker = f"{exchange.lower()}.{code}"
    import socket
    old_timeout = socket.getdefaulttimeout()
    socket.setdefaulttimeout(8)
    rows, industry = [], None
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            session = bs.login()
            if session.error_code != "0":
                raise SourceError(f"BaoStock：{session.error_msg}")
            try:
                result = bs.query_stock_industry(code=ticker)
                while result.error_code == "0" and result.next():
                    raw = dict(zip(result.fields, result.get_row_data()))
                    industry = (raw.get("industry") or "").strip() or None
                today = date.today()
                result = bs.query_history_k_data_plus(
                    ticker, "date,peTTM,pbMRQ,psTTM,isST", start_date=(today - timedelta(days=366 * years + 10)).isoformat(),
                    end_date=today.isoformat(), frequency="d", adjustflag="3",
                )
                if result.error_code != "0":
                    raise SourceError(f"BaoStock：{result.error_msg}")
                while result.next():
                    day, pe, pb, ps, st = result.get_row_data()
                    if iso_date(day):
                        rows.append(dict(china_identity(symbol), trade_date=day, pe_ttm=number(pe), pb_mrq=number(pb),
                                         ps_ttm=number(ps), is_st=(st == "1") if st in ("0", "1") else None,
                                         industry=industry, source_name="BaoStock / 不复权日线"))
            finally:
                bs.logout()
    except (OSError, AttributeError) as exc:
        raise SourceError(f"BaoStock：{exc}") from exc
    finally:
        socket.setdefaulttimeout(old_timeout)
    return rows


def import_cn(client, symbol, *, include_valuation=False):
    warnings = []
    code, exchange = symbol.split(".")
    endpoint = f"{F10}/NewFinanceAnalysis/ZYZBAjaxNew"
    primary = optional(lambda: eastmoney_rows(client, symbol, MAIN, limit=70), warnings, MAIN)
    annual_f10 = optional(lambda: client.json(endpoint, params={"code": exchange + code, "type": 0}), warnings, "F10 年报/累计")
    if not primary:
        primary = (annual_f10 or {}).get("data") or []
    qf10 = optional(lambda: client.json(endpoint, params={"code": exchange + code, "type": 2}), warnings, "F10 单季度") or {}
    # F10's summary JSON is bounded. Older periods come from uncapped datacenter rows, with
    # stand-alone flows derived only when both cumulative disclosures are available.
    standalone = qf10.get("data") or []
    balances = year_end_balances(
        optional(lambda: eastmoney_rows(client, symbol, BALANCE, where='(REPORT_TYPE="年报")', limit=12),
                 warnings, BALANCE) or [],
        optional(lambda: eastmoney_rows(client, symbol, BALANCE_SUMMARY, limit=60), warnings, BALANCE_SUMMARY) or [],
    )
    annual, quarters = cn_periods(
        symbol, primary,
        optional(lambda: eastmoney_rows(client, symbol, CASH, limit=60), warnings, CASH) or [],
        optional(lambda: eastmoney_rows(client, symbol, INCOME, limit=60), warnings, INCOME) or [],
        standalone, balances,
    )
    business = optional(lambda: eastmoney_rows(client, symbol, "RPT_F10_FN_MAINOP",
                                               where='(REPORT_DATE_CODE="001")', limit=200), warnings, "F10 历年主营构成") or []
    if not business:
        business = (optional(lambda: client.json(f"{F10}/BusinessAnalysis/PageAjax", params={"code": exchange + code}),
                             warnings, "F10 BusinessAnalysis") or {}).get("zygcfx") or []
    reports = optional(lambda: annual_reports(client, symbol), warnings, "巨潮资讯") or []
    if not reports:
        warnings.append("巨潮资讯暂无完整 A 股年报索引")
    # CNINFO identifies corrected filings; provider refresh dates alone are not evidence of a restatement.
    for row in annual:
        candidates = [r for r in reports if r["fiscal_year"] == row["fiscal_year"]]
        filing = max(candidates, key=lambda r: (r["filing_date"] or "", r["report_version"]), default=None)
        if filing and filing.get("note") == "修订版":
            row["restated_flag"] = True
            row["source_ref"] += f'; 修订公告 {filing["report_title"]} {filing["source_url"]}'
    segments = cn_segments(symbol, business, annual)
    enrich_foundry_segments(client, symbol, segments, reports, warnings)
    backup, valuations = baostock_snapshot(symbol, quarters, warnings) if include_valuation or not quarters else ([], [])
    return {
        "fundamentals_annual": annual, "fundamentals_quarterly": quarters + backup,
        "daily_valuation": valuations, "business_segments": segments,
        "annual_report_index": reports,
    }, warnings
