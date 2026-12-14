"""Auditable, isolated company fundamentals database. Amounts use native currency units."""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from contextlib import contextmanager, suppress
from datetime import date, datetime, timezone
from functools import partial
from pathlib import Path

import duckdb
import pandas as pd
import requests

from .db_lock import acquire_db_lock, canonicalize_db_path
from .importers.eastmoney_guard import guarded_eastmoney_request

_MIGRATED_DB_LOCK = threading.Lock()
_MIGRATED_DB_FILES: dict[str, tuple[int, int]] = {}


WORKBENCH = Path(__file__).resolve().parents[3]
MARKETS = {"CN", "HK", "US"}
# Physical keys retain independent disclosures, sources and report versions.
TABLES = {
    "fundamentals_annual": (
        "symbol:! market:! fiscal_year:I! fiscal_year_end:D! currency:! unit_scale:I! accounting_basis "
        "restated_flag:B revenue:N net_profit_parent:N net_profit_deduct:N ocf:N capex:N fcf:N gross_margin_pct:N "
        "net_margin_pct:N roe_pct:N rd_expense:N rd_intensity_pct:N debt_ratio_pct:N eps_basic:N "
        "report_version:! source_name:! source_ref:! updated_at:T! "
        # Year-end balance sheet and expense lines; appended so older databases migrate by ADD COLUMN.
        "operating_cost:N sale_expense:N manage_expense:N finance_expense:N accounts_receivable:N "
        "notes_receivable:N inventory:N contract_liab:N advance_receipts:N monetary_funds:N short_loan:N "
        "noncurrent_liab_1y:N long_loan:N bonds_payable:N lease_liab:N current_assets:N current_liab:N "
        "total_assets:N total_liab:N total_equity:N parent_equity:N balance_source_ref",
        ("symbol", "market", "fiscal_year", "source_name", "report_version"),
    ),
    "fundamentals_quarterly": (
        "symbol:! market:! report_date:D! notice_date:D! period_type:! currency:! revenue:N revenue_yoy_pct:N "
        "net_profit_parent:N net_profit_yoy_pct:N net_profit_deduct:N ocf:N gross_margin_pct:N net_margin_pct:N "
        "roe_pct:N debt_ratio_pct:N rd_expense:N eps_basic:N source_name:! source_ref:! updated_at:T!",
        ("symbol", "market", "report_date", "notice_date", "period_type", "source_name"),
    ),
    "daily_valuation": (
        "symbol:! market:! trade_date:D! pe_ttm:N pb_mrq:N ps_ttm:N pcf_ttm:N total_cap:N float_cap:N industry "
        "is_st:B source_name:! updated_at:T!",
        ("symbol", "market", "trade_date", "source_name"),
    ),
    "business_segments": (
        "symbol:! market:! fiscal_year:I! segment_name:! segment_name_zh revenue:N revenue_share_pct:N "
        "gross_margin_pct:N yoy_pct:N currency:! change_event change_note industry_metric_json:J "
        "source_name:! source_ref:! updated_at:T!",
        ("symbol", "market", "fiscal_year", "segment_name", "source_name"),
    ),
    "annual_report_index": (
        "symbol:! market:! fiscal_year:I! filing_date:D report_title:! report_version:! language:! source_name:! "
        "source_url local_pdf_path parse_status:! page_count:I note updated_at:T!",
        ("symbol", "market", "fiscal_year", "language", "source_name", "report_version"),
    ),
    "annual_report_keywords": (
        "symbol:! market:! fiscal_year:I! compare_year:I! language:! term:! term_zh count_current:I count_prev:I "
        "per_10k_current:N per_10k_prev:N delta_per_10k:N trend excerpts_json:J unavailable_reason updated_at:T!",
        ("symbol", "market", "fiscal_year", "compare_year", "language", "term"),
    ),
}
TYPES = {"": "VARCHAR", "I": "INTEGER", "D": "DATE", "T": "TIMESTAMPTZ", "N": "DOUBLE", "B": "BOOLEAN", "J": "JSON"}
CHECKS = {
    "fundamentals_annual": ", CHECK (unit_scale > 0)",
    "fundamentals_quarterly": ", CHECK (notice_date >= report_date)",
    "business_segments": ", CHECK (change_event IN ('rename', 'split', 'merge'))",
    "annual_report_keywords": ", CHECK (trend IN ('heating', 'cooling', 'steady'))",
}


def columns(table):
    for spec in TABLES[table][0].split():
        name, _, kind = spec.partition(":")
        yield name, kind


SCHEMA_SQL = "\n".join(
    f"CREATE TABLE IF NOT EXISTS {table} ("
    + ", ".join(f"{name} {TYPES[kind.rstrip('!')]}{' NOT NULL' if kind.endswith('!') else ''}"
                for name, kind in columns(table))
    + f", PRIMARY KEY ({', '.join(keys)}){CHECKS.get(table, '')});"
    for table, (_, keys) in TABLES.items()
)
# Columns added after the first release; databases created earlier gain them on the next write.
MIGRATION_SQL = [
    f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {name} {TYPES[kind.rstrip('!')]}"
    for table in TABLES
    for name, kind in columns(table)
    if not kind.endswith("!")
]


def normalize_symbol(value):
    query = value.strip().upper()
    prefix, dot, code = query.partition(".")
    if dot and prefix in {"0", "1", "116", "105", "106", "107"}:
        suffix = {"0": "SZ", "1": "SH", "116": "HK", "105": "US", "106": "US", "107": "US"}[prefix]
        if prefix == "0" and code.startswith(("4", "8", "92")):
            suffix = "BJ"
        query = f"{code}.{suffix}"
    if match := re.fullmatch(r"(\d{6})(?:\.(SH|SZ|BJ))?", query):
        code, exchange = match.groups()
        exchange = exchange or ("SH" if code.startswith(("6", "9")) and not code.startswith("92")
                                else "BJ" if code.startswith(("4", "8", "92")) else "SZ")
        return f"{code}.{exchange}", "CN"
    if match := re.fullmatch(r"(\d{1,5})\.HK|(\d{5})", query):
        return f"{(match[1] or match[2]).zfill(5)}.HK", "HK"
    if match := re.fullmatch(r"([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?)(?:\.US)?", query):
        return f"{match[1].replace('.', '-')}.US", "US"
    raise ValueError(f"不支持的股票代码：{value}")


def iso_date(value):
    try:
        return date.fromisoformat(str(value)[:10]).isoformat()
    except ValueError:
        return None


def number(value):
    if isinstance(value, bool):
        return None
    try:
        parsed = float(str(value).replace(",", "").strip().removesuffix("%"))
    except (TypeError, ValueError):
        return None
    return parsed if math.isfinite(parsed) else None


def percentage(numerator, denominator):
    return 100 * numerator / denominator if numerator is not None and denominator not in (0, None) else None


def complete_annual(row):
    row.setdefault("fcf", None)
    if row.get("capex") is not None:
        row["capex"] = abs(row["capex"])
        if row.get("ocf") is not None:
            row["fcf"] = row["ocf"] - row["capex"]
    if row.get("net_margin_pct") is None:
        row["net_margin_pct"] = percentage(row.get("net_profit_parent"), row.get("revenue"))
    if row.get("rd_intensity_pct") is None:
        row["rd_intensity_pct"] = percentage(row.get("rd_expense"), row.get("revenue"))
    return row


class SourceError(RuntimeError):
    pass


class SourceClient:
    """One bounded, serial request stream per CLI. Retry only transient HTTP failures."""

    def __init__(self, user_agent=None, interval=0.15):
        self.session = requests.Session()
        self.session.headers["User-Agent"] = user_agent or "SecondaryResearchWorkbench/2.0 (local-research@example.com)"
        self.interval = interval
        self.last_request = 0.0

    def request(self, url, *, params=None, data=None, headers=None, max_bytes=40 * 1024 * 1024):
        for attempt in range(2):
            time.sleep(max(0, self.interval - (time.monotonic() - self.last_request)))
            self.last_request = time.monotonic()
            try:
                method = "POST" if data is not None else "GET"
                with guarded_eastmoney_request(partial(self.session.request, method), url, params=params, data=data,
                                          headers=headers, timeout=(6, 15), stream=True) as response:
                    status = response.status_code
                    if status in {429, 500, 502, 503, 504} and attempt == 0:
                        retry_after = response.headers.get("Retry-After")
                        if retry_after and (not retry_after.isdigit() or int(retry_after) > 5):
                            raise SourceError(f"{url}: HTTP {status}, Retry-After {retry_after}")
                        time.sleep(max(1, int(retry_after)) if retry_after else 1)
                        continue
                    if not response.ok:
                        raise SourceError(f"{url}: HTTP {status}")
                    deadline = time.monotonic() + 25
                    content = bytearray()
                    for chunk in response.iter_content(65536):
                        content.extend(chunk)
                        if len(content) > max_bytes or time.monotonic() > deadline:
                            raise SourceError(f"{url}: 响应超过大小或时间限制")
                    return bytes(content)
            except requests.RequestException as exc:
                if attempt:
                    raise SourceError(f"{url}: {exc.__class__.__name__}") from exc
                time.sleep(1)
        raise SourceError(f"{url}: 读取失败")

    def json(self, url, **kwargs):
        try:
            return json.loads(self.request(url, **kwargs))
        except (ValueError, UnicodeError) as exc:
            raise SourceError(f"{url}: 数据源未返回有效 JSON") from exc


class FundamentalsStore:
    def __init__(self, data_dir=None):
        base = data_dir or os.environ.get("SRW_COMPANY_DATA_DIR") or WORKBENCH / "quant_data"
        self.root = Path(base).resolve()
        self.path = self.root / "duckdb" / "fundamentals.duckdb"

    @contextmanager
    def connect(self, *, write=False):
        if not write and not self.path.exists():
            yield None
            return
        with acquire_db_lock(self.path, "write" if write else "read"):
            if write:
                self.path.parent.mkdir(parents=True, exist_ok=True)
            conn = None
            # DuckDB holds the file lock only for the short local transaction, never during downloads or parsing.
            for attempt in range(24):
                try:
                    conn = duckdb.connect(str(self.path), read_only=not write, config={"threads": 2})
                    break
                except duckdb.IOException as exc:
                    if not write and not self.path.exists():
                        yield None
                        return
                    message = str(exc).lower()
                    if attempt == 23 or not any(marker in message for marker in (
                        "lock", "another process", "being used", "sharing violation"
                    )):
                        raise
                    time.sleep(min(0.03 * (attempt + 1), 0.2))
            try:
                if write:
                    canon = canonicalize_db_path(self.path)
                    try:
                        st = self.path.stat()
                        file_id = (int(st.st_dev), int(st.st_ino))
                    except OSError:
                        file_id = None
                    with _MIGRATED_DB_LOCK:
                        already_migrated = file_id is not None and _MIGRATED_DB_FILES.get(canon) == file_id
                    if not already_migrated:
                        conn.execute(SCHEMA_SQL)
                        for statement in MIGRATION_SQL:
                            conn.execute(statement)
                        try:
                            st_after = self.path.stat()
                            with _MIGRATED_DB_LOCK:
                                _MIGRATED_DB_FILES[canon] = (int(st_after.st_dev), int(st_after.st_ino))
                        except OSError:
                            pass
                yield conn
            finally:
                conn.close()

    def write(self, batches, *, replace_keywords=None, keyword_local_versions=None, invalidate_local=None,
              replace_segments=False):
        with self.connect(write=True) as conn:
            conn.execute("BEGIN TRANSACTION")
            try:
                if invalidate_local:
                    symbol, market, year = invalidate_local
                    conn.execute(
                        "DELETE FROM annual_report_keywords WHERE symbol=? AND market=? AND (fiscal_year=? OR compare_year=?)",
                        [symbol, market, year, year],
                    )
                if replace_keywords:
                    current = conn.execute(
                        "SELECT report_version FROM annual_report_index "
                        "WHERE symbol=? AND market=? AND fiscal_year IN (?,?) AND local_pdf_path IS NOT NULL ORDER BY report_version",
                        list(replace_keywords),
                    ).fetchall()
                    unchanged = keyword_local_versions is None or [row[0] for row in current] == keyword_local_versions
                    if unchanged:
                        conn.execute(
                            "DELETE FROM annual_report_keywords WHERE symbol=? AND market=? AND fiscal_year=? AND compare_year=?",
                            list(replace_keywords),
                        )
                    else:
                        batches = {name: rows for name, rows in batches.items() if name != "annual_report_keywords"}
                if replace_segments:
                    groups = {(row["symbol"], row["market"], row["fiscal_year"], row["source_name"])
                              for row in batches.get("business_segments", [])}
                    if groups:
                        conn.executemany(
                            "DELETE FROM business_segments WHERE symbol=? AND market=? AND fiscal_year=? AND source_name=?",
                            sorted(groups),
                        )
                for table, rows in batches.items():
                    if not rows:
                        continue
                    names = list(columns(table))
                    pk_cols = list(TABLES[table][1])
                    now = datetime.now(timezone.utc)
                    col_data: dict[str, list] = {name: [] for name, _ in names}
                    for row in rows:
                        for name, kind in names:
                            value = now if name == "updated_at" else row.get(name)
                            if kind == "N":
                                value = number(value)
                            elif kind == "J" and value is not None:
                                value = json.dumps(value, ensure_ascii=False, allow_nan=False)
                            col_data[name].append(value)
                    frame = pd.DataFrame(col_data)
                    if not frame.empty:
                        frame = frame.drop_duplicates(subset=pk_cols, keep="last")
                        names_sql = ", ".join(name for name, _ in names)
                        select_sql = ", ".join(
                            f"CAST({name} AS {TYPES[kind.rstrip('!')]})" for name, kind in names
                        )
                        conn.register("_tmp_fund_batch", frame)
                        try:
                            conn.execute(
                                f"INSERT OR REPLACE INTO {table} ({names_sql}) "
                                f"SELECT {select_sql} FROM _tmp_fund_batch"
                            )
                        finally:
                            with suppress(duckdb.TransactionException):
                                conn.unregister("_tmp_fund_batch")
                conn.execute("COMMIT")
            except Exception:
                conn.execute("ROLLBACK")
                raise

    def read(self, table, symbol, *, year=None, compare_year=None, as_of=None, conn=None):
        # Quarterly callers must provide the decision date for any PIT view.
        if table not in TABLES:
            raise ValueError("未知数据表")
        symbol, market = normalize_symbol(symbol)
        filters, args = ["symbol=?", "market=?"], [symbol, market]
        for column, value in (("fiscal_year", year), ("compare_year", compare_year)):
            if value is not None:
                filters.append(f"{column}=?")
                args.append(value)
        if as_of is not None:
            if table != "fundamentals_quarterly" or not iso_date(as_of):
                raise ValueError("as_of 仅支持季报披露日期")
            filters.append("notice_date<=?")
            args.append(iso_date(as_of))
        if conn is None:
            with self.connect() as connection:
                return [] if connection is None else self.read(
                    table, symbol, year=year, compare_year=compare_year, as_of=as_of, conn=connection,
                )
        cursor = conn.execute(f"SELECT * FROM {table} WHERE {' AND '.join(filters)}", args)
        names = [item[0] for item in cursor.description]
        json_names = {name for name, kind in columns(table) if kind == "J"}
        return [
            {key: json.loads(value) if key in json_names and value is not None else value.isoformat()
             if isinstance(value, (date, datetime)) else value for key, value in zip(names, values)}
            for values in cursor.fetchall()
        ]
