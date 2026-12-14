"""JSON CLI used by the local company research service."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile
from urllib.parse import urljoin, urlparse

import duckdb

from .company_insights import financial_highlights, valuation_bands
from .storage.db_lock import acquire_db_lock
from .storage.fundamentals_store import FundamentalsStore, SourceClient, SourceError, normalize_symbol
from .storage.importers.cn_fundamentals import baostock_valuation_history, import_cn
from .storage.importers.hk_fundamentals import COVERAGE_NOTE, import_hk
from .storage.importers.mda_keyword_engine import compare_chapters, parse_document
from .storage.importers.us_edgar_fundamentals import import_us, sec_html


IMPORTERS = {"CN": import_cn, "HK": import_hk, "US": import_us}
LOCAL_SOURCE = "本地导入 PDF"
MAX_PDF_BYTES = 24 * 1024 * 1024
APPROVED_REPORT_HOSTS = {
    "www.sec.gov",
    "static.cninfo.com.cn",
    "star.sse.com.cn",
    "www.sse.com.cn",
    "static.www.tencent.com",
    "www1.hkexnews.hk",
    "www.hkexnews.hk",
    "www.szse.cn",
    "disc.static.szse.cn",
    "reportdocs.static.szse.cn",
}


def coverage(years):
    ordered = sorted(set(years))
    return {"coveredYears": ordered, "missingYears": sorted(set(range(ordered[-1] - 9, ordered[-1] + 1)) - set(ordered)) if ordered else []}


def public_report(report):
    return {key: value for key, value in report.items() if key != "local_pdf_path"} | {
        "availableLocally": bool(report.get("local_pdf_path") and report.get("source_name") == LOCAL_SOURCE),
    }


def latest_rows(annual):
    chosen = {}
    def order(row):
        # Keep the most recent primary disclosure ahead of a vendor fallback.
        return (row["source_name"] != "Yahoo Finance / yfinance", row["report_version"], row["updated_at"])
    for row in sorted(annual, key=order, reverse=True):
        chosen.setdefault(row["fiscal_year"], row)
    return sorted(chosen.values(), key=lambda row: row["fiscal_year"])[-10:]


def disclosure_rows(store, symbol, conn):
    if conn is None:
        return [], [], [], []
    annual = store.read("fundamentals_annual", symbol, conn=conn)
    quarters = sorted(store.read("fundamentals_quarterly", symbol, conn=conn),
                      key=lambda r: (r["report_date"], r["notice_date"], r["period_type"]))
    segments = sorted(store.read("business_segments", symbol, conn=conn),
                      key=lambda r: (r["fiscal_year"], -(r["revenue_share_pct"] or 0), r["segment_name"]))
    reports = sorted(store.read("annual_report_index", symbol, conn=conn), key=report_preference, reverse=True)
    return annual, quarters, segments, reports


def snapshot(store, symbol):
    with store.connect() as conn:
        annual, quarters, segments, reports = disclosure_rows(store, symbol, conn)
    annual = latest_rows(annual)
    if annual:
        years = {row["fiscal_year"] for row in annual}
        primary = {row["fiscal_year"] for row in segments if row["source_name"] in ("SEC EDGAR", "腾讯投资者关系")}
        segments = [row for row in segments if row["fiscal_year"] in years and
                    (row["fiscal_year"] not in primary or row["source_name"] in ("SEC EDGAR", "腾讯投资者关系"))]
    cutoff = f"{date.today().year - 5}-01-01"
    return annual, [row for row in quarters if row["report_date"] >= cutoff], segments, reports


def local_availability(store, available, reason="no_local_records"):
    return {"readOnly": True, "available": bool(available),
            "unavailableReason": None if available else (reason if store.path.is_file() else "missing_database")}


def annual_research(store, symbol, *, refresh=False, include_valuation=False, read_only=False):
    symbol, market = normalize_symbol(symbol)
    annual, quarters, segments, reports = snapshot(store, symbol)
    warnings, refresh_failed = [], False
    if not read_only and (refresh or not annual):
        try:
            kwargs = {"include_valuation": include_valuation} if market == "CN" else {}
            batches, warnings = IMPORTERS[market](SourceClient(), symbol, **kwargs)
            if any(batches.values()):
                store.write(batches, replace_segments=True)
            if not batches.get("fundamentals_annual"):
                warnings.append("来源暂未返回可核对的年度财务")
                refresh_failed = True
        except (SourceError, KeyError, ValueError) as exc:
            warnings.append(str(exc))
            refresh_failed = True
        annual, quarters, segments, reports = snapshot(store, symbol)
    return {
        "ok": True, "symbol": symbol, "market": market, "annual": annual, "quarterly": quarters, "segments": segments,
        "reports": [public_report(report) for report in reports],
        "coverage": coverage(row["fiscal_year"] for row in annual) | {
            "segmentYears": sorted({row["fiscal_year"] for row in segments}),
            "reportYears": sorted({row["fiscal_year"] for row in reports}),
        },
        "coverageNote": COVERAGE_NOTE if market == "HK" else None,
        "highlights": financial_highlights(annual, market),
        "warnings": warnings, "refreshFailed": refresh_failed,
        "updatedAt": max((row["updated_at"] for row in annual), default=None),
        **(local_availability(store, annual or quarters or segments or reports) if read_only else {}),
    }


def _parse_time(value):
    try:
        parsed = datetime.fromisoformat(str(value))
    except (TypeError, ValueError):
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def valuation_research(store, symbol, *, refresh=False, fetch=baostock_valuation_history, today=None, now=None,
                       read_only=False):
    """Ten-year PE/PB/PS percentile bands for Shanghai and Shenzhen listings, cached in daily_valuation."""
    symbol, market = normalize_symbol(symbol)
    result = {"ok": True, "symbol": symbol, "market": market, "warnings": [], "refreshFailed": False,
              "unavailableReason": None, "bands": None, "updatedAt": None}
    if market != "CN" or symbol.endswith(".BJ"):
        if read_only:
            return result | local_availability(store, False, "market_unsupported")
        return result | {"unavailableReason": "market_unsupported"}
    today = today or date.today()
    now = now or datetime.now(timezone.utc)
    rows = store.read("daily_valuation", symbol)
    days = sorted(str(row["trade_date"])[:10] for row in rows)
    fetched = max((_parse_time(row.get("updated_at")) for row in rows if _parse_time(row.get("updated_at"))), default=None)
    recent = fetched is not None and now - fetched < timedelta(days=1)
    needs = (
        refresh or not days
        or (date.fromisoformat(days[-1]) < today - timedelta(days=5) and not recent)
        # The quick five-year snapshot from the annual sync lacks history and industry; widen it once a week at most.
        or (date.fromisoformat(days[0]) > today - timedelta(days=round(365.25 * 9.5))
            and (fetched is None or now - fetched > timedelta(days=7)))
        or (not any(row.get("industry") for row in rows) and not recent)
    )
    if not read_only and needs:
        try:
            fresh = fetch(symbol)
            if fresh:
                store.write({"daily_valuation": fresh})
            else:
                result["warnings"].append("BaoStock 未返回估值序列")
                result["refreshFailed"] = not rows
        except SourceError as exc:
            result["warnings"].append(str(exc))
            result["refreshFailed"] = True
        rows = store.read("daily_valuation", symbol)
    bands = valuation_bands(rows)
    result.update(bands=bands, updatedAt=max((str(row["updated_at"]) for row in rows), default=None))
    if read_only:
        return result | local_availability(store, bands is not None, "valuation_unavailable")
    if bands is None:
        result["unavailableReason"] = "valuation_unavailable"
    return result


def write_content(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=path.parent, delete=False) as target:
        temp_path = Path(target.name)
        try:
            target.write(content)
        except BaseException:
            target.close()
            temp_path.unlink(missing_ok=True)
            raise
    try:
        # Atomic publication prevents readers from opening a partially downloaded filing.
        os.replace(temp_path, path)
    finally:
        temp_path.unlink(missing_ok=True)


def import_pdf(store, symbol, year, pdf, language=None, file_name=None):
    symbol, market = normalize_symbol(symbol)
    pdf = Path(pdf)
    if pdf.suffix.lower() != ".pdf" or not pdf.is_file() or pdf.stat().st_size > MAX_PDF_BYTES:
        raise ValueError("请提供不超过 24 MiB 的 PDF")
    with pdf.open("rb") as file:
        content = file.read(MAX_PDF_BYTES + 1)
    if not content.startswith(b"%PDF-") or len(content) > MAX_PDF_BYTES:
        raise ValueError("PDF 文件无效或超过大小限制")
    digest = hashlib.sha256(content).hexdigest()
    target = store.root / "company_reports" / "imported" / symbol / str(year) / f"{digest}.pdf"
    if not target.exists():
        write_content(target, content)
    chapter = parse_document(target, language)
    name = re.split(r"[/\\]", file_name or pdf.name)[-1].strip()[:180]
    report = {
        "symbol": symbol, "market": market, "fiscal_year": year, "report_title": name or f"{symbol} {year} 年报.pdf",
        "report_version": digest, "language": chapter.language or language or "und", "source_name": LOCAL_SOURCE,
        "local_pdf_path": str(target), "parse_status": chapter.unavailable_reason or "parsed",
        "page_count": chapter.page_count, "note": "证券代码与财年由导入者指定",
    }
    store.write({"annual_report_index": [report]}, invalidate_local=(symbol, market, year))
    return {"ok": True, "symbol": symbol, "market": market, "report": public_report(report),
            "unavailableReason": chapter.unavailable_reason}


def get_local_report_pdf(store, symbol, year, version):
    if not re.fullmatch(r"[a-f0-9]{64}", version):
        raise ValueError("年报版本无效")
    symbol, _ = normalize_symbol(symbol)
    root = (store.root / "company_reports" / "imported").resolve()
    path = root / symbol / str(year) / f"{version}.pdf"
    if not path.resolve().is_relative_to(root) or not path.is_file() or not any(
        row["report_version"] == version and row["source_name"] == LOCAL_SOURCE
        for row in store.read("annual_report_index", symbol, year=year)
    ):
        raise ValueError("未找到本地年报")
    return {"ok": True, "path": str(path)}


def report_preference(report):
    return (report["source_name"] == LOCAL_SOURCE,
            report["updated_at"] if report["source_name"] == LOCAL_SOURCE else report["filing_date"] or "",
            report["report_version"])


def _validate_report_url(url):
    parsed = urlparse(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or host not in APPROVED_REPORT_HOSTS or parsed.username or parsed.password:
        raise SourceError("年报索引没有受支持的官方地址")
    return parsed, host


def _download_official_report(client, url, *, max_hops=3, max_bytes=MAX_PDF_BYTES):
    import time
    import requests

    _validate_report_url(url)
    if not hasattr(client, "session"):
        return client.request(url)
    current = url
    for hop in range(max_hops + 1):
        _validate_report_url(current)
        interval = getattr(client, "interval", 0.0) or 0.0
        last_req = getattr(client, "last_request", 0.0) or 0.0
        time.sleep(max(0.0, interval - (time.monotonic() - last_req)))
        client.last_request = time.monotonic()
        try:
            with client.session.get(current, timeout=(6, 20), stream=True, allow_redirects=False) as response:
                status = response.status_code
                if status in {301, 302, 303, 307, 308}:
                    location = (response.headers or {}).get("Location")
                    if not location or hop >= max_hops:
                        raise SourceError("年报地址重定向次数超限或缺少目标地址")
                    current = urljoin(current, location)
                    _validate_report_url(current)
                    continue
                if not response.ok:
                    raise SourceError(f"{current}: HTTP {status}")
                content = bytearray()
                deadline = time.monotonic() + 30
                for chunk in response.iter_content(65536):
                    content.extend(chunk)
                    if len(content) > max_bytes or time.monotonic() > deadline:
                        raise SourceError("年报响应超过大小或时间限制")
                return bytes(content)
        except requests.RequestException as exc:
            raise SourceError(f"{current}: {exc.__class__.__name__}") from exc
    raise SourceError("年报下载失败")


def report_chapter(store, client, report, refresh):
    language = report["language"] if report["language"] in {"zh", "en"} else None
    if report["source_name"] == LOCAL_SOURCE:
        path = get_local_report_pdf(store, report["symbol"], report["fiscal_year"], report["report_version"])["path"]
        return parse_document(path, language)
    url = report.get("source_url") or ""
    parsed, host = _validate_report_url(url)
    suffix = Path(parsed.path).suffix.lower()
    if suffix not in {".pdf", ".html", ".htm", ".txt"}:
        raise SourceError("年报文件类型无效")
    digest = hashlib.sha256(url.encode()).hexdigest()
    path = store.root / "company_reports" / "downloaded" / f"{digest}{suffix}"
    if refresh or not path.exists():
        content = (
            sec_html(client, url)
            if host == "www.sec.gov" and suffix in {".htm", ".html"}
            else _download_official_report(client, url)
        )
        if suffix == ".pdf" and not content.startswith(b"%PDF-"):
            raise SourceError("年报地址未返回 PDF")
        write_content(path, content)
    return parse_document(path, language)


def keyword_research(store, symbol, year, compare_year, *, refresh=False, read_only=False):
    if compare_year >= year:
        raise ValueError("对比财年必须早于当前财年")
    symbol, market = normalize_symbol(symbol)
    result = {"ok": True, "symbol": symbol, "market": market, "year": year, "compareYear": compare_year,
              "keywords": [], "unavailableReason": None, "language": None, "reports": [], "warnings": []}
    if read_only:
        with store.connect() as conn:
            if conn is None:
                return result | local_availability(store, False, "annual_report_missing")
            cached = store.read("annual_report_keywords", symbol, year=year, compare_year=compare_year, conn=conn)
            records = store.read("annual_report_index", symbol, conn=conn)
        keywords = sorted((row for row in cached if row["term"]),
                          key=lambda row: (-abs(row["delta_per_10k"] or 0), row["term"]))
        language = keywords[0]["language"] if keywords else None
        reports = sorted((r for r in records if r["fiscal_year"] in (year, compare_year) and r["language"] == language),
                         key=lambda r: (r["fiscal_year"], report_preference(r)), reverse=True)
        result.update(keywords=keywords, language=language, reports=[public_report(r) for r in reports])
        reason = next((r["unavailable_reason"] for r in cached if r["unavailable_reason"]), "annual_report_missing")
        return result | local_availability(store, keywords, reason)
    client = SourceClient()
    records = store.read("annual_report_index", symbol)
    updates = []
    options = {}
    unavailable = {}
    for target_year in (year, compare_year):
        choices = sorted((row for row in records if row["fiscal_year"] == target_year), key=report_preference, reverse=True)
        usable = {}
        reasons = []
        for report in choices:
            if report["language"] in usable:
                continue
            try:
                chapter = report_chapter(store, client, report, refresh)
            except (SourceError, ValueError, OSError) as exc:
                result["warnings"].append(f'{report["report_title"]}：{exc}')
                reasons.append("report_source_unavailable")
                continue
            if chapter.unavailable_reason:
                reasons.append(chapter.unavailable_reason)
            else:
                usable.setdefault(chapter.language, (chapter, report))
            if report["source_name"] != LOCAL_SOURCE:
                updates.append(dict(report, parse_status=chapter.unavailable_reason or "parsed", page_count=chapter.page_count))
        options[target_year] = usable
        if not usable:
            unavailable[target_year] = reasons[0] if reasons else "annual_report_missing"
    language = next((lang for lang in options[year] if lang in options[compare_year]), None)
    if language:
        curr, report = options[year][language]
        prev, previous = options[compare_year][language]
        rows, reason = compare_chapters(curr, prev, report, previous)
        for row in rows:
            for side, source in (("current", report), ("previous", previous)):
                if source["source_name"] == LOCAL_SOURCE:
                    for quote in row["excerpts_json"][side]:
                        quote.update(localReportVersion=source["report_version"], fiscalYear=source["fiscal_year"])
        result.update(language=language, keywords=rows, unavailableReason=reason,
                      reports=[public_report(report), public_report(previous)])
    else:
        reason = next(iter(unavailable.values()), "incomparable_language")
        result.update(unavailableReason=reason, unavailableYears=unavailable)
    keys = (symbol, market, year, compare_year)
    identity = {"symbol": symbol, "market": market, "fiscal_year": year, "compare_year": compare_year}
    data = [dict(identity, **row) for row in result["keywords"]]
    if result["unavailableReason"]:
        data.append(dict(identity, language=language or "und", term="", unavailable_reason=result["unavailableReason"]))
    # A local upload that arrived during analysis takes precedence over this run's keyword cache.
    source_versions = sorted(
        row["report_version"] for row in records
        if row["source_name"] == LOCAL_SOURCE and row["fiscal_year"] in (year, compare_year)
    )
    store.write({"annual_report_index": updates, "annual_report_keywords": data},
                replace_keywords=keys, keyword_local_versions=source_versions)
    return result


def compare_research(store, symbols, *, read_only=False):
    results = [annual_research(store, symbol, read_only=read_only) for symbol in dict.fromkeys(symbols)]
    result = {"ok": True, "companies": results}
    if read_only:
        result.update(local_availability(store, any(item["available"] for item in results)))
    return result


def quote_currencies(store, symbols):
    # The pilot's two tickers have annual filings but no security_meta rows in the local price DB.
    # These are listing-specific quote metadata, independent of the issuer's reporting currency.
    quotes = {symbol: ("USD", f"https://www.google.com/finance/quote/{symbol.split('.')[0]}:NASDAQ")
              for symbol in symbols if symbol in {"AMAT.US", "KLAC.US"}}
    path = store.path.with_name("market.duckdb")
    if path.is_file():
        try:
            with acquire_db_lock(path, "read"), duckdb.connect(str(path), read_only=True) as conn:
                rows = conn.execute(
                    "SELECT symbol, market, currency FROM security_meta WHERE symbol IN (SELECT unnest(?))",
                    [symbols],
                ).fetchall()
                for symbol, market, currency in rows:
                    if normalize_symbol(symbol)[1] == market and re.fullmatch(r"[A-Z]{3}", currency or ""):
                        quotes[symbol] = (currency, f"本地行情库 · security_meta.currency · {symbol}")
        except (duckdb.IOException, duckdb.CatalogException, duckdb.BinderException):
            # Independent optional data source. A locked or legacy price DB cannot invalidate annual filings.
            pass
    return quotes


def peer_snapshot(store, symbols):
    """Read every stored version so the caller can choose the disclosure known at its cutoff."""
    quotes = quote_currencies(store, symbols)
    companies = []
    with store.connect() as conn:
        if conn is not None:
            conn.execute("BEGIN TRANSACTION")
        for symbol in symbols:
            annual, quarters, segments, reports = disclosure_rows(store, symbol, conn)
            currency, source = quotes.get(symbol, (None, None))
            companies.append({
                "ok": True, "symbol": symbol, "market": normalize_symbol(symbol)[1],
                "tradingCurrency": currency, "tradingCurrencySource": source,
                "annual": annual, "quarterly": quarters, "segments": segments,
                "reports": [public_report(report) for report in reports],
            })
        if conn is not None:
            conn.execute("COMMIT")
    return {"ok": True, "companies": companies}


def valid_year(value):
    year = int(value)
    if not 1900 <= year <= 2100:
        raise argparse.ArgumentTypeError("财年超出范围")
    return year


def parser():
    root = argparse.ArgumentParser(description=__doc__)
    root.add_argument("--read-only", action="store_true", help="仅读取本地缓存")
    root.add_argument("--data-dir", help="基本面库数据目录")
    commands = root.add_subparsers(dest="command", required=True)
    annual = commands.add_parser("annual")
    annual.add_argument("--symbol", required=True)
    annual.add_argument("--refresh", action="store_true")
    valuation = commands.add_parser("valuation")
    valuation.add_argument("--symbol", required=True)
    valuation.add_argument("--refresh", action="store_true")
    keywords = commands.add_parser("keywords")
    keywords.add_argument("--symbol", required=True)
    keywords.add_argument("--year", type=valid_year, required=True)
    keywords.add_argument("--compare-year", type=valid_year, required=True)
    keywords.add_argument("--refresh", action="store_true")
    compare = commands.add_parser("compare")
    compare.add_argument("--symbols", nargs="+", required=True)
    peers = commands.add_parser("peer-snapshot")
    peers.add_argument("--symbols", nargs="+", required=True)
    upload = commands.add_parser("import-report")
    upload.add_argument("--symbol", required=True)
    upload.add_argument("--year", type=valid_year, required=True)
    upload.add_argument("--pdf", required=True)
    upload.add_argument("--language", choices=("zh", "en"))
    upload.add_argument("--file-name")
    core = commands.add_parser("sync-core")
    core.add_argument("--market", choices=sorted(IMPORTERS), required=True)
    core.add_argument("--symbols", nargs="+", required=True)
    report = commands.add_parser("report-file")
    report.add_argument("--symbol", required=True)
    report.add_argument("--year", type=valid_year, required=True)
    report.add_argument("--version", required=True)
    for sub in commands.choices.values():
        # An omitted subcommand option must preserve a value given before the command.
        sub.add_argument("--read-only", action="store_true", default=argparse.SUPPRESS, help="仅读取本地缓存")
        sub.add_argument("--data-dir", default=argparse.SUPPRESS, help="基本面库数据目录")
    return root


def symbol_list(values):
    symbols = list(dict.fromkeys(normalize_symbol(value)[0] for arg in values for value in arg.split(",") if value.strip()))
    if not symbols:
        raise ValueError("请指定至少一个股票代码")
    return symbols


def main(argv=None):
    args = parser().parse_args(argv)
    try:
        if args.read_only and (args.command in {"import-report", "sync-core"} or getattr(args, "refresh", False)):
            raise ValueError("只读模式禁止联网刷新或写入基本面库")
        store = FundamentalsStore(data_dir=args.data_dir)
        if args.command == "annual":
            result = annual_research(store, args.symbol, refresh=args.refresh, read_only=args.read_only)
        elif args.command == "valuation":
            result = valuation_research(store, args.symbol, refresh=args.refresh, read_only=args.read_only)
        elif args.command == "keywords":
            result = keyword_research(store, args.symbol, args.year, args.compare_year,
                                      refresh=args.refresh, read_only=args.read_only)
        elif args.command == "import-report":
            result = import_pdf(store, args.symbol, args.year, args.pdf, args.language, args.file_name)
        elif args.command == "report-file":
            result = get_local_report_pdf(store, args.symbol, args.year, args.version)
        else:
            symbols = symbol_list(args.symbols)
            if args.command == "peer-snapshot":
                result = peer_snapshot(store, symbols)
            elif args.command == "sync-core":
                if any(normalize_symbol(symbol)[1] != args.market for symbol in symbols):
                    raise ValueError("股票代码与 --market 不一致")
                result = {"ok": True, "companies": [annual_research(store, symbol, refresh=True, include_valuation=True)
                                                   for symbol in symbols]}
            else:
                result = compare_research(store, symbols, read_only=args.read_only)
    except (SourceError, ValueError, OSError) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=True))
        return 1
    print(json.dumps(result, ensure_ascii=True, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
