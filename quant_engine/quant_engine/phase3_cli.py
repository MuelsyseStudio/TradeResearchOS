"""Local, read-only company intelligence at a Shanghai observation cutoff."""
import hashlib
import json
import math
import os
import re
import sys
import time
from contextlib import ExitStack, contextmanager
from datetime import date, datetime
from pathlib import Path

import duckdb
import numpy as np

from .protocol import normalize_symbol
from .storage.corporate_intel_store import CorporateIntelStore, SHANGHAI, normalize_chinese_time
from .storage.db_lock import DuckDBLockTimeoutError, _lock_root, acquire_db_lock, canonicalize_db_path
from .storage.duckdb_store import DuckDBStore
from .storage.tick_store import TicksDuckDBStore, tick_partitions, verify_tick_turnover_completeness


def normalize_cn_symbol(raw):
    match = re.fullmatch(r"(?:(SH|SZ|BJ)|([01])\.)?(\d{6})(?:\.(SH|SZ|BJ))?", str(raw).strip().upper())
    if not match:
        return None
    prefix, secid, code, suffix = match.groups()
    market = ("SH" if code.startswith("6") else "SZ" if code.startswith(("00", "30")) else
              "BJ" if code.startswith(("4", "8", "92")) else None)
    if not market or any(tag and tag != market for tag in (prefix, suffix)):
        return None
    if secid and secid != ("1" if market == "SH" else "0"):
        return None
    return f"{code}.{market}"


def _native_lock_error(exc):
    detail = re.sub(r'"[^"]*"', '', str(exc)).lower()
    return isinstance(exc, duckdb.IOException) and (
        re.search(r"\bbusy\b", detail) or any(message in detail for message in (
            "cannot access the file", "being used by another process", "file is already open in",
            "另一个程序正在使用此文件", "conflicting lock", "could not set lock", "database is locked")))


@contextmanager
def _open_symbol_index(path):
    digest = hashlib.sha256(canonicalize_db_path(path).encode()).hexdigest()
    sidecar = _lock_root() / (digest + ".lock")
    timeout = float(os.getenv("SRW_DB_LOCK_TIMEOUT_SEC", "30"))
    deadline = time.monotonic() + timeout
    while path.is_file():
        with ExitStack() as stack:
            if sidecar.is_file():
                remaining = max(0, deadline - time.monotonic())
                if not stack.enter_context(acquire_db_lock(path, "read", timeout_sec=remaining)):
                    break
            try:
                conn = stack.enter_context(duckdb.connect(str(path), read_only=True))
            except duckdb.IOException as exc:
                if not _native_lock_error(exc):
                    raise
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise DuckDBLockTimeoutError(f"{path}: {exc}") from exc
            else:
                yield conn
                return
        # Release the managed handle before waiting. A legacy publisher may
        # acquire its first sidecar while our native read is being retried.
        time.sleep(min(0.025, remaining))
    yield None


def search_local_symbols(data_dir, query, limit=14, *, single_lookup=False):
    limit = max(0, int(limit))
    hits = {}
    label = str(query or "").strip()
    needle = "".join(label.lower().split())
    if not needle or not limit:
        return []
    root = Path(data_dir) / "duckdb"
    busy_exc = None
    for filename, tables in (("market.duckdb", ("security_meta", "universe_members")),
                             ("fundamentals.duckdb", ("annual_report_index",))):
        path = root / filename
        if not path.is_file():
            continue
        try:
            with _open_symbol_index(path) as conn:
                if conn is None:
                    continue
                existing = {row[0] for row in conn.execute("SHOW TABLES").fetchall()}
                for table in tables:
                    if table not in existing:
                        continue
                    if table == "annual_report_index":
                        rows = conn.execute(r"""
                            SELECT DISTINCT symbol, upper(market) FROM annual_report_index
                            WHERE upper(market) IN ('CN', 'HK', 'US')
                              AND contains(regexp_replace(lower(report_title), '\s+', '', 'g'), ?)
                            ORDER BY symbol, upper(market) LIMIT ?""", [needle, 2 if single_lookup else limit]).fetchall()
                        if single_lookup and len(rows) != 1:
                            continue
                        rows = [(raw, market, label) for raw, market in rows]
                    else:
                        rows = conn.execute(rf"""
                            WITH candidates AS (
                                SELECT symbol, upper(market) AS market, name,
                                       regexp_replace(lower(name), '\s+', '', 'g') AS compact
                                FROM {table} WHERE upper(market) IN ('CN', 'HK', 'US')
                            )
                            SELECT symbol, market, name FROM candidates
                            WHERE lower(symbol)=? OR lower(regexp_replace(symbol, '\.[^.]+$', ''))=?
                               OR contains(compact, ?)
                            QUALIFY row_number() OVER (PARTITION BY symbol, market
                                ORDER BY CASE WHEN compact=? THEN 0 WHEN starts_with(compact, ?) THEN 1 ELSE 2 END,
                                         length(compact), name)=1
                            ORDER BY CASE WHEN lower(symbol)=? THEN 0
                                          WHEN lower(regexp_replace(symbol, '\.[^.]+$', ''))=? THEN 1
                                          WHEN compact=? THEN 2 WHEN starts_with(compact, ?) THEN 3 ELSE 4 END,
                                     length(compact), symbol, name LIMIT ?""", [needle] * 9 + [limit]).fetchall()
                    for raw, market, name in rows:
                        symbol, kind = normalize_symbol(raw, market)
                        hits.setdefault(symbol, dict(ok=True, found=True, symbol=symbol, code=symbol.rsplit(".", 1)[0],
                                                     market=market, marketKind=kind, name=name or symbol, source=table))
                        if len(hits) == limit:
                            return list(hits.values())
        except DuckDBLockTimeoutError as exc:
            busy_exc = exc
        except duckdb.IOException as exc:
            if not _native_lock_error(exc):
                raise
            busy_exc = DuckDBLockTimeoutError(str(exc))
    if busy_exc is not None and not hits:
        raise busy_exc
    return list(hits.values())


def resolve_local_symbol(data_dir, query):
    hits = search_local_symbols(data_dir, query, 1, single_lookup=True)
    return hits[0] if hits else dict(ok=True, found=False, reason="missing")


def _cutoff(value):
    if not value:
        return None
    text = str(value).strip()
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", text):
        text += "T23:59:59.999999+08:00"
    elif not re.fullmatch(r"\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?", text):
        raise ValueError("无效的截至日期")
    return normalize_chinese_time(text.replace("Z", "+00:00"), text.replace("Z", "+00:00"))


def query_investor_qa_versions(data_dir, symbol, *, as_of_date=None, replay_active=False, include_rebuilt=None, limit=50):
    symbol = normalize_cn_symbol(symbol)
    result = dict(ok=True, available=False, reason="missing", symbol=symbol, asOfDate=as_of_date,
                  replayActive=replay_active, cutoffIso=None, excludedRebuiltCount=0, items=[])
    if not symbol:
        return dict(result, reason="non_cn_market")
    try:
        cutoff = _cutoff(as_of_date)
    except (ValueError, OverflowError):
        return dict(result, reason="replay_missing_as_of_date" if replay_active else "invalid_as_of_date")
    if replay_active and not cutoff:
        return dict(result, reason="replay_missing_as_of_date")
    if not (Path(data_dir) / "duckdb" / CorporateIntelStore.filename).is_file():
        return result
    cutoff = cutoff or "9999-12-31T23:59:59+08:00"
    include = not replay_active if include_rebuilt is None else include_rebuilt is True
    with CorporateIntelStore(data_dir, read_only=True) as store:
        rows, result["excludedRebuiltCount"] = store.visible_investor_qa_versions(
            cutoff, symbol=symbol, include_rebuilt=include, limit=limit, replay_active=replay_active, count_excluded=True)
    fields = {"qa_id": "qaId", "version_no": "versionNo", "symbol": "symbol", "platform": "platform",
              "question": "question", "answer": "answer", "question_time_iso": "questionTimeIso",
              "answer_time_iso": "answerTimeIso", "first_visible_at": "firstVisibleAt",
              "content_sha256": "contentSha256", "provenance_layer": "provenanceLayer"}
    for row in rows:
        item = {alias: row[key] for key, alias in fields.items()}
        for key in ("questionTimeIso", "answerTimeIso", "firstVisibleAt"):
            if item[key] is not None:
                item[key] = item[key].astimezone(SHANGHAI).isoformat()
        item["provenanceLayer"] = "rebuilt" if item["provenanceLayer"] == "rebuilt" else "live_captured"
        result["items"].append(item)
    return dict(result, cutoffIso=cutoff, available=bool(rows), reason=None if rows else "no_visible_records")


def _read_ticks(root, symbol, target, cutoff):
    index = root / "duckdb" / TicksDuckDBStore.filename
    # Bootstrap the publisher's lock from an existing file, then rediscover all sources under it.
    witness = None if index.is_file() else next((p for _, _, p in tick_partitions(root, symbol)), None)
    with acquire_db_lock(index, "read", existing_source=witness) as locked:
        if not locked:
            return None, "no_data_for_symbol" if (root / "ticks").is_dir() else "missing"
        partitions = {day: path for _, day, path in tick_partitions(root, symbol)}
        indexed = index.is_file()
        with duckdb.connect(str(index) if indexed else ":memory:", read_only=indexed) as conn:
            days = set(partitions)
            has_meta = False
            if indexed:
                days.update(day for (day,) in conn.execute(
                    "SELECT DISTINCT trade_date FROM ticks WHERE symbol=?", [symbol]).fetchall())
                has_meta = ("ticks_partition_meta",) in conn.execute("SHOW TABLES").fetchall()
            predicate = "symbol=? AND trade_date=?"
            time_params = []
            if cutoff:
                predicate += " AND CAST(trade_date || ' ' || trade_time AS TIMESTAMP)<=?"
                time_params.append(datetime.fromisoformat(cutoff).replace(tzinfo=None))
            for day in sorted(days, reverse=True):
                if (target and day != target) or (cutoff and day > cutoff[:10]):
                    continue
                path = partitions.get(day)
                source, table, params = "ticks_duckdb", "ticks", [symbol, day, *time_params]
                if path is not None:
                    st = path.stat()
                    meta = conn.execute(
                        "SELECT file_size, file_mtime_ns FROM ticks_partition_meta WHERE symbol=? AND trade_date=?",
                        [symbol, day]).fetchone() if has_meta else None
                    if not meta or meta[0] != st.st_size or meta[1] != st.st_mtime_ns:
                        source, table = "ticks_parquet", "read_parquet(?)"
                        params.insert(0, str(path))
                frame = conn.execute(f"SELECT * FROM {table} WHERE {predicate}", params).fetchdf()
                if not frame.empty:
                    return frame, source
    return None, "no_data_for_symbol"


BUCKETS = (("open_call", "集合竞价"), ("morning_open", "早盘前段"), ("morning_late", "早盘后段"),
           ("afternoon_early", "午盘前段"), ("afternoon_close", "尾盘"))


def query_tick_summary(data_dir, symbol, *, trade_date=None, as_of_date=None, replay_active=False,
                       large_order_threshold_yuan=200000.0):
    symbol = normalize_cn_symbol(symbol)
    threshold = float(large_order_threshold_yuan)
    if not math.isfinite(threshold) or threshold < 0:
        raise ValueError("大单阈值必须为有限非负数")
    result = dict(ok=True, available=False, symbol=symbol, tradeDate=None, asOfDate=as_of_date, replayActive=replay_active,
                  source=None, tickCount=0, totalVolume=0., totalAmount=0., buyAmount=0., sellAmount=0., neutralAmount=0.,
                  largeOrderThresholdYuan=threshold, largeOrderCount=0, largeBuyAmount=0., largeSellAmount=0.,
                  largeOrderNetFlow=0., sessionBuckets=[], completeness=verify_tick_turnover_completeness([], None))
    if not symbol:
        return dict(result, reason="non_cn_market")
    try:
        cutoff = _cutoff(as_of_date)
    except (ValueError, OverflowError):
        return dict(result, reason="replay_missing_as_of_date" if replay_active else "invalid_as_of_date")
    if trade_date:
        try:
            trade_date = date.fromisoformat(trade_date).isoformat()
        except ValueError:
            return dict(result, reason="invalid_trade_date")
    if replay_active and not cutoff and not trade_date:
        return dict(result, reason="replay_missing_as_of_date")
    if cutoff and trade_date and trade_date > cutoff[:10]:
        return dict(result, reason="trade_date_after_as_of")
    root = Path(data_dir)
    frame, source = _read_ticks(root, symbol, trade_date, cutoff)
    if frame is None:
        return dict(result, reason=source)
    day = str(frame.trade_date.iloc[0])
    side = frame.side.str.upper().str[0]
    buy, sell = side.eq("B"), side.eq("S")
    amount = frame.amount
    big = amount >= threshold
    clock = frame.trade_time.str[:5]
    masks = (clock < "09:30", clock.between("09:30", "10:29"), clock.between("10:30", "11:30"),
             clock.between("13:00", "14:29"), clock >= "14:30")
    buckets = []
    for (key, label), mask in zip(BUCKETS, masks):
        bought, sold = float(amount[mask & buy].sum()), float(amount[mask & sell].sum())
        buckets.append(dict(bucket=key, label=label, tickCount=int(mask.sum()), volume=float(frame.volume[mask].sum()),
                            amount=float(amount[mask].sum()), buyAmount=bought, sellAmount=sold, netFlow=bought-sold))
    daily = None
    if (not cutoff or day < cutoff[:10] or cutoff[11:16] >= "15:00") and (root / "duckdb/market.duckdb").is_file():
        with DuckDBStore(root, read_only=True) as store:
            if store.has_table("bars_daily"):
                row = store.conn.execute("SELECT amount FROM bars_daily WHERE symbol=? AND trade_date=?", [symbol, day]).fetchone()
                daily = row[0] if row and row[0] is not None and np.isfinite(row[0]) else None
    bought, sold = float(amount[big & buy].sum()), float(amount[big & sell].sum())
    return dict(result, available=True, reason=None, tradeDate=day, source=source, tickCount=len(frame),
                totalVolume=float(frame.volume.sum()), totalAmount=float(amount.sum()), buyAmount=float(amount[buy].sum()),
                sellAmount=float(amount[sell].sum()), neutralAmount=float(amount[~(buy | sell)].sum()),
                largeOrderCount=int(big.sum()), largeBuyAmount=bought, largeSellAmount=sold, largeOrderNetFlow=bought-sold,
                sessionBuckets=buckets, completeness=verify_tick_turnover_completeness(frame, daily))


def _query(args, body):
    if args.operation == "resolve-symbol":
        return resolve_local_symbol(args.data_dir, body.get("query"))
    if args.operation == "search-symbols":
        items = search_local_symbols(args.data_dir, body.get("query"), body.get("limit", 14))
        return dict(ok=True, found=bool(items), items=items)
    if args.operation == "resolve-universe":
        if not (Path(args.data_dir) / "duckdb" / "market.duckdb").is_file():
            return dict(ok=True, available=False, reason="missing", count=None)
        from .core.factor_engine import resolve_spec_universe_scope
        return dict(ok=True, available=True, **resolve_spec_universe_scope(args.data_dir, body))
    symbol = body.get("symbol")
    shared = dict(as_of_date=body.get("asOfDate"), replay_active=body.get("replayActive") is True)
    if args.operation in ("qa", "company-intel"):
        qa = query_investor_qa_versions(args.data_dir, symbol, **shared, include_rebuilt=body.get("includeRebuilt"),
                                        limit=body.get("limit", 50))
    if args.operation in ("ticks", "company-intel"):
        ticks = query_tick_summary(args.data_dir, symbol, **shared, trade_date=body.get("tradeDate"),
                                   large_order_threshold_yuan=body.get("largeOrderThresholdYuan", 200000))
    if args.operation == "company-intel":
        return dict(ok=True, symbol=normalize_cn_symbol(symbol), asOfDate=shared["as_of_date"],
                    replayActive=shared["replay_active"], investorQaVersions=qa, tickSummary=ticks)
    return qa if args.operation == "qa" else ticks


def run(args):
    try:
        result = _query(args, json.load(sys.stdin))
    except (DuckDBLockTimeoutError, duckdb.IOException) as exc:
        if not isinstance(exc, DuckDBLockTimeoutError) and not _native_lock_error(exc):
            raise
        result = dict(ok=False, busy=True, code="DB_BUSY", statusCode=503, reason="db_busy", error=str(exc))
        if args.operation in ("resolve-symbol", "search-symbols"):
            result["found"] = False
        else:
            result["available"] = False
            if args.operation == "resolve-universe":
                result["count"] = None
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0
