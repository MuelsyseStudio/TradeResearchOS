"""DuckDB local multi-market historical data store (single-writer, read-only backtest safe)."""

from __future__ import annotations

import importlib.util
import json
import os
from contextlib import contextmanager, suppress
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import duckdb
import numpy as np
import pandas as pd

from .db_lock import acquire_db_lock

PRE_ADJUSTED_CN_SOURCES = ("baostock", "eastmoney", "tencent_mirror", "yfinance")
_DAILY_BAR_COLUMNS = (
    "symbol",
    "market",
    "trade_date",
    "open",
    "high",
    "low",
    "close",
    "pre_close",
    "volume",
    "amount",
    "turnover_pct",
    "is_suspended",
    "up_limit",
    "down_limit",
    "source",
)
_DAILY_BAR_COL_SET = frozenset(_DAILY_BAR_COLUMNS)


class _ArrowTableCompat:
    """Zero-dependency columnar Arrow-table-compatible wrapper over unmasked fetchnumpy() arrays."""

    __slots__ = ("_cols", "_names", "num_rows")

    def __init__(self, cols: dict[str, np.ndarray]) -> None:
        self._cols = cols
        self._names = list(cols.keys())
        self.num_rows = int(len(cols[self._names[0]])) if self._names else 0

    @property
    def column_names(self) -> list[str]:
        return list(self._names)

    @property
    def num_columns(self) -> int:
        return len(self._names)

    @property
    def shape(self) -> tuple[int, int]:
        return (self.num_rows, len(self._names))

    @property
    def columns(self) -> list[np.ndarray]:
        return [self._cols[k] for k in self._names]

    def column(self, key: str | int) -> np.ndarray:
        return self[key]

    def to_pandas(self) -> pd.DataFrame:
        return pd.DataFrame(self._cols)

    def to_pydict(self) -> dict[str, list[Any]]:
        return {k: v.tolist() for k, v in self._cols.items()}

    def __len__(self) -> int:
        return self.num_rows

    def __getitem__(self, key: str | int) -> np.ndarray:
        if isinstance(key, int):
            return self._cols[self._names[key]]
        return self._cols[key]


def _unmask_fetchnumpy(raw: dict[str, Any]) -> dict[str, np.ndarray]:
    """Convert DuckDB fetchnumpy() dict (which may contain MaskedArrays) to plain contiguous ndarrays."""
    out: dict[str, np.ndarray] = {}
    for col, val in raw.items():
        if isinstance(val, np.ma.MaskedArray):
            if np.issubdtype(val.dtype, np.floating):
                arr = np.asarray(val.filled(np.nan), dtype=np.float64)
            elif val.dtype == np.bool_:
                arr = np.asarray(val.filled(False), dtype=np.bool_)
            elif np.issubdtype(val.dtype, np.datetime64):
                arr = np.asarray(val.filled(np.datetime64("NaT")))
            elif np.issubdtype(val.dtype, np.integer):
                arr = np.asarray(val.filled(0))
            else:
                arr = np.where(np.ma.getmaskarray(val), None, np.ma.getdata(val)).astype(object, copy=False)
        else:
            arr = np.asarray(val)
        out[col] = arr
    return out

REPAIR_SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS meta_repair_versions (
    repair_key VARCHAR PRIMARY KEY, version INTEGER NOT NULL, manifest_sha256 VARCHAR,
    trade_date VARCHAR, updated_at VARCHAR, detail_json VARCHAR
);
CREATE TABLE IF NOT EXISTS meta_repaired_bars (
    symbol VARCHAR NOT NULL,
    trade_date DATE NOT NULL,
    market VARCHAR NOT NULL,
    repair_queue VARCHAR NOT NULL,
    repair_version INTEGER NOT NULL,
    repaired_volume DOUBLE NOT NULL,
    repaired_amount DOUBLE NOT NULL,
    evidence_ref VARCHAR,
    updated_at VARCHAR NOT NULL,
    PRIMARY KEY (symbol, trade_date, market)
);
"""
from .raw_staging import SCHEMA as RAW_STAGING_SCHEMA
from .industry_pit import (SCHEMA as INDUSTRY_SCHEMA, industry_intervals_to_timeline, industry_label,
                           query_industry_membership_intervals)

SCHEMA_SQL = REPAIR_SCHEMA_SQL + RAW_STAGING_SCHEMA + INDUSTRY_SCHEMA + """
CREATE TABLE IF NOT EXISTS bars_daily (
    symbol VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    trade_date DATE NOT NULL,
    open DOUBLE,
    high DOUBLE,
    low DOUBLE,
    close DOUBLE,
    pre_close DOUBLE,
    volume DOUBLE,
    amount DOUBLE,
    turnover_pct DOUBLE,
    is_suspended BOOLEAN DEFAULT FALSE,
    up_limit DOUBLE,
    down_limit DOUBLE,
    source VARCHAR,
    PRIMARY KEY (symbol, trade_date)
);

CREATE TABLE IF NOT EXISTS bars_minute (
    symbol VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    freq VARCHAR NOT NULL,
    bar_time TIMESTAMP NOT NULL,
    open DOUBLE,
    high DOUBLE,
    low DOUBLE,
    close DOUBLE,
    volume DOUBLE,
    amount DOUBLE,
    source VARCHAR,
    PRIMARY KEY (symbol, freq, bar_time)
);

CREATE TABLE IF NOT EXISTS adjust_factors (
    symbol VARCHAR NOT NULL,
    trade_date DATE NOT NULL,
    qfq_factor DOUBLE DEFAULT 1.0,
    hfq_factor DOUBLE DEFAULT 1.0,
    source VARCHAR,
    PRIMARY KEY (symbol, trade_date)
);

CREATE TABLE IF NOT EXISTS etf_affine_factors (
    symbol VARCHAR, trade_date DATE, split_factor_s DOUBLE NOT NULL CHECK(split_factor_s > 0),
    cash_offset_u DOUBLE NOT NULL, factor_mode VARCHAR CHECK(factor_mode IN ('qfq','hfq')),
    source VARCHAR, ingest_version VARCHAR, updated_at TIMESTAMP DEFAULT now(), pay_date DATE,
    PRIMARY KEY(symbol, trade_date, factor_mode)
);

CREATE TABLE IF NOT EXISTS security_actions (
    symbol VARCHAR NOT NULL, trade_date DATE NOT NULL, split_ratio DOUBLE,
    cash_per_share DOUBLE, pay_date DATE, recovery_per_share DOUBLE, source VARCHAR,
    PRIMARY KEY (symbol, trade_date)
);

CREATE TABLE IF NOT EXISTS trade_calendar (
    market VARCHAR NOT NULL,
    trade_date DATE NOT NULL,
    is_open BOOLEAN NOT NULL DEFAULT TRUE,
    source VARCHAR DEFAULT 'legacy_unknown',
    PRIMARY KEY (market, trade_date)
);
ALTER TABLE trade_calendar ADD COLUMN IF NOT EXISTS source VARCHAR DEFAULT 'legacy_unknown';

CREATE TABLE IF NOT EXISTS security_meta (
    symbol VARCHAR PRIMARY KEY,
    market VARCHAR NOT NULL,
    currency VARCHAR NOT NULL DEFAULT 'CNY',
    name VARCHAR,
    exchange VARCHAR,
    board_type VARCHAR,
    lot_size DOUBLE DEFAULT 100.0,
    allow_fractional BOOLEAN DEFAULT FALSE,
    list_date DATE,
    delist_date DATE,
    is_st BOOLEAN DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS sync_log (
    symbol VARCHAR NOT NULL,
    freq VARCHAR NOT NULL,
    market VARCHAR NOT NULL,
    min_date VARCHAR,
    max_date VARCHAR,
    row_count BIGINT DEFAULT 0,
    source VARCHAR,
    updated_at VARCHAR,
    PRIMARY KEY (symbol, freq)
);

CREATE TABLE IF NOT EXISTS download_ranges (
    symbol VARCHAR, freq VARCHAR, provider VARCHAR, first_day DATE, last_day DATE,
    PRIMARY KEY (symbol, freq, provider, first_day)
);

CREATE TABLE IF NOT EXISTS universe_members (
    universe_id VARCHAR, symbol VARCHAR, market VARCHAR, name VARCHAR, industry VARCHAR,
    sector VARCHAR, list_date DATE, delist_date DATE, weight DOUBLE, updated_at VARCHAR,
    PRIMARY KEY (universe_id, symbol)
);
CREATE TABLE IF NOT EXISTS universe_member_intervals (
    universe_id VARCHAR NOT NULL, market VARCHAR NOT NULL, symbol VARCHAR NOT NULL,
    valid_from DATE NOT NULL, valid_to DATE, source VARCHAR NOT NULL,
    PRIMARY KEY (universe_id, market, symbol, valid_from),
    CHECK (valid_to IS NULL OR valid_to > valid_from)
);
CREATE TABLE IF NOT EXISTS universe_member_snapshots (
    universe_id VARCHAR NOT NULL,
    snapshot_date DATE NOT NULL,
    symbol VARCHAR NOT NULL,
    market VARCHAR,
    name VARCHAR,
    industry VARCHAR,
    sector VARCHAR,
    list_date DATE,
    delist_date DATE,
    weight DOUBLE,
    updated_at VARCHAR,
    PRIMARY KEY (universe_id, snapshot_date, symbol)
);
CREATE TABLE IF NOT EXISTS sync_checkpoints (
    job_key VARCHAR PRIMARY KEY, universe_id VARCHAR, market VARCHAR, total_symbols INTEGER,
    completed_symbols INTEGER, failed_symbols INTEGER, last_symbol VARCHAR, status VARCHAR,
    updated_at VARCHAR, detail_json VARCHAR
);
CREATE TABLE IF NOT EXISTS daily_valuation (
    symbol VARCHAR, market VARCHAR, trade_date DATE, pe_ttm DOUBLE, pb_mrq DOUBLE, ps_ttm DOUBLE,
    pcf_ttm DOUBLE, total_cap DOUBLE, float_cap DOUBLE, industry VARCHAR, is_st BOOLEAN, source VARCHAR,
    PRIMARY KEY (symbol, trade_date)
);
CREATE TABLE IF NOT EXISTS market_iv_daily (
    market VARCHAR NOT NULL,
    series_id VARCHAR NOT NULL,
    trade_date DATE NOT NULL,
    iv_close DOUBLE NOT NULL,
    source VARCHAR,
    updated_at VARCHAR,
    PRIMARY KEY (market, series_id, trade_date)
);
"""


def resolve_duckdb_path(data_dir: str | Path, *, create_dir: bool = True) -> Path:
    base = Path(data_dir).expanduser().resolve()
    db_dir = base / "duckdb"
    if create_dir:
        db_dir.mkdir(parents=True, exist_ok=True)
    return db_dir / "market.duckdb"


class DuckDBStore:
    """Safe wrapper over DuckDB supporting read-only concurrent backtest reads."""

    def __init__(self, data_dir: str | Path, read_only: bool = False) -> None:
        self.data_dir = Path(data_dir).expanduser().resolve()
        self.db_path = resolve_duckdb_path(self.data_dir, create_dir=not read_only)
        self.read_only = read_only
        self.missing = read_only and not self.db_path.exists()
        self.conn = None
        self._tracking_daily_writes = False
        self._tx_depth = 0
        self._lock_cm = None
        if self.missing:
            return
        lock = acquire_db_lock(self.db_path, "read" if read_only else "write")
        if not lock.__enter__():
            lock.__exit__(None, None, None)
            self.missing = True
            return
        self._lock_cm = lock
        try:
            self.conn = duckdb.connect(str(self.db_path), read_only=read_only)
            if not read_only:
                self._init_schema()
        except BaseException:
            self.close()
            raise

    def _init_schema(self) -> None:
        self.conn.execute(SCHEMA_SQL)
        from .cn_universes import seed_core_etf_members
        seed_core_etf_members(self.conn)

    def close(self) -> None:
        if self.conn is not None:
            self.conn.close()
            self.conn = None
        if self._lock_cm is not None:
            self._lock_cm.__exit__(None, None, None)
            self._lock_cm = None

    def __enter__(self) -> "DuckDBStore":
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.close()

    @contextmanager
    def transaction(self):
        depth = getattr(self, "_tx_depth", 0)
        if depth > 0:
            self._tx_depth = depth + 1
            try:
                yield
            finally:
                self._tx_depth = depth
            return
        self.conn.begin()
        self._tx_depth = 1
        try:
            yield
        except BaseException:
            self._tx_depth = 0
            self.conn.rollback()
            raise
        else:
            self._tx_depth = 0
            self.conn.commit()

    def has_table(self, table: str, catalog: str | None = None) -> bool:
        if self.missing:
            return False
        return bool(self.conn.execute(
            "SELECT count(*) FROM information_schema.tables WHERE table_name = ? "
            "AND table_catalog = coalesce(?, current_database())", [table, catalog],
        ).fetchall()[0][0])

    @staticmethod
    def _coerce_upsert_types(frame: pd.DataFrame, types: dict[str, str]) -> pd.DataFrame:
        """Coerce DataFrame columns safely for Pandas 3.1 + DuckDB 2.0 registration."""
        for col, target in types.items():
            if col not in frame.columns:
                continue
            s = frame[col]
            if target == "float64":
                frame[col] = pd.to_numeric(s, errors="coerce").astype("float64")
            elif target == "Int64":
                frame[col] = pd.to_numeric(s, errors="coerce").astype("Int64")
            elif target == "string":
                frame[col] = s.where(s.notna(), pd.NA).astype("string")
            elif target == "boolean":
                if pd.api.types.is_bool_dtype(s.dtype):
                    frame[col] = s.astype("boolean")
                else:
                    def _to_bool(v: Any) -> Any:
                        if v is None or pd.isna(v):
                            return pd.NA
                        if isinstance(v, (bool, np.bool_)):
                            return bool(v)
                        if isinstance(v, (int, float, np.integer, np.floating)):
                            return bool(v)
                        sv = str(v).strip().lower()
                        if sv in ("1", "true", "t", "yes", "y"):
                            return True
                        if sv in ("0", "false", "f", "no", "n"):
                            return False
                        return pd.NA

                    frame[col] = pd.array([_to_bool(v) for v in s.tolist()], dtype="boolean")
            elif target == "date":
                cleaned = [
                    None if (v is None or pd.isna(v) or (isinstance(v, str) and not v.strip())) else v
                    for v in s.tolist()
                ]
                parsed = pd.to_datetime(pd.Series(cleaned, index=frame.index, dtype=object))
                frame[col] = pd.Series(
                    [v.date() if pd.notna(v) else None for v in parsed],
                    index=frame.index,
                    dtype=object,
                )
            else:
                frame[col] = s.astype(target)
        return frame

    def _upsert_frame(self, table: str, rows, columns: str, keys: list[str], defaults=None,
                      preserve_missing=False, types=None) -> int:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        frame = pd.DataFrame(rows)
        if frame.empty:
            return 0
        frame = frame.assign(**{key: value for key, value in (defaults or {}).items() if key not in frame})
        frame = frame.reindex(columns=columns.split(", ")).drop_duplicates(keys, keep="last")
        if types:
            frame = self._coerce_upsert_types(frame, types)
        with suppress(Exception):
            self.conn.fetchall()
        self.conn.register("_bulk_records", frame)
        try:
            if preserve_missing:
                updates = ", ".join(f"{col} = coalesce(excluded.{col}, {table}.{col})"
                                    for col in columns.split(", ") if col not in keys)
                self.conn.execute(f"INSERT INTO {table} ({columns}) SELECT {columns} FROM _bulk_records "
                                  f"ON CONFLICT ({', '.join(keys)}) DO UPDATE SET {updates}")
            else:
                self.conn.execute(f"INSERT OR REPLACE INTO {table} ({columns}) SELECT {columns} FROM _bulk_records")
        finally:
            # DuckDB rolls back registrations created inside an aborted transaction.
            with suppress(duckdb.TransactionException):
                self.conn.unregister("_bulk_records")
        return len(frame)

    def upsert_universe_members(self, rows, universe_id=None) -> int:
        return self._upsert_frame(
            "universe_members", rows,
            "universe_id, symbol, market, name, industry, sector, list_date, delist_date, weight, updated_at",
            ["universe_id", "symbol"], {"universe_id": universe_id, "updated_at": datetime.now(timezone.utc).isoformat()},
            types={
                **dict.fromkeys(("universe_id", "symbol", "market", "name", "industry", "sector", "updated_at"), "string"),
                "list_date": "date",
                "delist_date": "date",
                "weight": "float64",
            },
        )

    def replace_constituent_intervals(self, universe, market, periods, source):
        frame = pd.DataFrame(periods, columns=["symbol", "valid_from", "valid_to"])
        with self.transaction():
            self.conn.execute("DELETE FROM universe_member_intervals WHERE universe_id=? AND market=?", [universe, market])
            self._upsert_frame(
                "universe_member_intervals", frame, "universe_id, market, symbol, valid_from, valid_to, source",
                ["universe_id", "market", "symbol", "valid_from"],
                {"universe_id": universe, "market": market, "source": source},
                types={
                    **dict.fromkeys(("universe_id", "market", "symbol", "source"), "string"),
                    "valid_from": "date",
                    "valid_to": "date",
                },
            )

    def upsert_universe_member_snapshots(self, rows, universe_id=None, snapshot_date=None) -> int:
        return self._upsert_frame(
            "universe_member_snapshots", rows,
            "universe_id, snapshot_date, symbol, market, name, industry, sector, list_date, delist_date, weight, updated_at",
            ["universe_id", "snapshot_date", "symbol"],
            {
                "universe_id": universe_id,
                "snapshot_date": snapshot_date,
                "updated_at": datetime.now(timezone.utc).isoformat(),
            },
            types={
                **dict.fromkeys(("universe_id", "symbol", "market", "name", "industry", "sector", "updated_at"), "string"),
                "snapshot_date": "date",
                "list_date": "date",
                "delist_date": "date",
                "weight": "float64",
            },
        )

    def query_universe_members(self, universe_id: str | None = None, market: str | None = None) -> pd.DataFrame:
        if not self.has_table("universe_members"):
            return pd.DataFrame()
        from .cn_universes import universe_catalog
        catalog, params = universe_catalog(self, universe_id, market)
        return self.conn.execute(
            f"SELECT * FROM {catalog} WHERE (? IS NULL OR universe_id = ?) "
            "AND (? IS NULL OR market = ?) ORDER BY universe_id, symbol", [*params, universe_id, universe_id, market, market],
        ).fetchdf()

    def save_sync_checkpoint(self, checkpoint: dict[str, Any]) -> None:
        row = dict(checkpoint)
        if not isinstance(row.get("detail_json"), str):
            row["detail_json"] = json.dumps(row.get("detail_json", {}), ensure_ascii=False)
        self._upsert_frame(
            "sync_checkpoints", [row],
            "job_key, universe_id, market, total_symbols, completed_symbols, failed_symbols, last_symbol, "
            "status, updated_at, detail_json", ["job_key"],
            {"updated_at": datetime.now(timezone.utc).isoformat()},
            types={
                **dict.fromkeys(("job_key", "universe_id", "market", "last_symbol", "status", "updated_at", "detail_json"), "string"),
                **dict.fromkeys(("total_symbols", "completed_symbols", "failed_symbols"), "Int64"),
            },
        )

    def get_sync_checkpoint(self, job_key: str) -> dict[str, Any] | None:
        if not self.has_table("sync_checkpoints"):
            return None
        cursor = self.conn.execute("SELECT * FROM sync_checkpoints WHERE job_key = ?", [job_key])
        columns = [col[0] for col in cursor.description]
        rows = cursor.fetchall()
        return dict(zip(columns, rows[0])) if rows else None

    def upsert_daily_valuation(self, rows, symbol=None, market=None, source=None) -> int:
        return self._upsert_frame(
            "daily_valuation", rows,
            "symbol, market, trade_date, pe_ttm, pb_mrq, ps_ttm, pcf_ttm, total_cap, float_cap, industry, is_st, source",
            ["symbol", "trade_date"], {"symbol": symbol, "market": market, "source": source}, preserve_missing=True,
            types={
                **dict.fromkeys(("symbol", "market", "industry", "source"), "string"),
                "trade_date": "date",
                **dict.fromkeys(("pe_ttm", "pb_mrq", "ps_ttm", "pcf_ttm", "total_cap", "float_cap"), "float64"),
                "is_st": "boolean",
            },
        )

    def query_daily_valuation(self, symbols: list[str] | None = None, start_date=None, end_date=None) -> pd.DataFrame:
        if not self.has_table("daily_valuation") or symbols == []:
            return pd.DataFrame()
        filters = ["(?::DATE IS NULL OR trade_date >= ?::DATE)", "(?::DATE IS NULL OR trade_date <= ?::DATE)"]
        params = [start_date, start_date, end_date, end_date]
        if symbols is not None:
            filters.append("symbol IN (SELECT unnest(?::VARCHAR[]))")
            params.append(symbols)
        return self.conn.execute(
            f"SELECT * FROM daily_valuation WHERE {' AND '.join(filters)} ORDER BY trade_date, symbol", params,
        ).fetchdf()

    def upsert_market_iv(self, rows) -> int:
        if not rows:
            return 0
        frame = pd.DataFrame(rows)
        if frame.empty:
            return 0
        frame["trade_date"] = pd.to_datetime(frame["trade_date"]).dt.date
        frame["iv_close"] = pd.to_numeric(frame["iv_close"], errors="coerce")
        frame = frame.dropna(subset=["market", "series_id", "trade_date", "iv_close"])
        frame = frame[frame["iv_close"] > 0.0]
        if frame.empty:
            return 0
        return self._upsert_frame(
            "market_iv_daily",
            frame,
            "market, series_id, trade_date, iv_close, source, updated_at",
            ["market", "series_id", "trade_date"],
            {"updated_at": datetime.now(timezone.utc).isoformat()},
            types={
                **dict.fromkeys(("market", "series_id", "source", "updated_at"), "string"),
                "trade_date": "date",
                "iv_close": "float64",
            },
        )

    def query_market_iv(
        self,
        market: str,
        series_id: str | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
    ) -> pd.DataFrame:
        if not self.has_table("market_iv_daily"):
            return pd.DataFrame()
        filters = ["upper(market) = upper(?)"]
        params: list[Any] = [market]
        if series_id:
            filters.append("lower(series_id) = lower(?)")
            params.append(series_id)
        if start_date:
            filters.append("trade_date >= CAST(? AS DATE)")
            params.append(start_date)
        if end_date:
            filters.append("trade_date <= CAST(? AS DATE)")
            params.append(end_date)
        return self.conn.execute(
            f"""
            SELECT market, series_id, CAST(trade_date AS VARCHAR) AS trade_date, iv_close, source, updated_at
            FROM market_iv_daily
            WHERE {' AND '.join(filters)}
            ORDER BY series_id ASC, trade_date ASC
            """,
            params,
        ).fetchdf()

    def get_symbol_source(self, symbol: str, freq: str = "1d") -> str | None:
        if self.missing:
            return None
        if freq == "1d":
            row = self.conn.execute(
                "SELECT source FROM bars_daily WHERE symbol = ? "
                "ORDER BY (source = 'baostock') DESC NULLS LAST, "
                "(source IN (SELECT unnest(?::VARCHAR[]))) DESC NULLS LAST, trade_date DESC LIMIT 1",
                [symbol, list(PRE_ADJUSTED_CN_SOURCES)],
            ).fetchall()
        else:
            row = self.conn.execute("SELECT source FROM sync_log WHERE symbol = ? AND freq = ?", [symbol, freq]).fetchall()
        return row[0][0] if row else None

    def get_universe_summary(self) -> list[dict[str, Any]]:
        if not self.has_table("universe_members"):
            return []
        from .cn_universes import universe_catalog
        catalog, params = universe_catalog(self)
        rows = self.conn.execute(
            f"""SELECT u.universe_id, u.market, count(*), count(s.symbol), max(u.updated_at)
               FROM {catalog} u LEFT JOIN sync_log s ON s.symbol = u.symbol AND s.freq = '1d'
               GROUP BY u.universe_id, u.market ORDER BY u.universe_id, u.market""", params
        ).fetchall()
        return [{"universeId": uid, "market": market, "memberCount": n, "syncedCount": synced,
                 "updatedAt": updated} for uid, market, n, synced, updated in rows]

    def list_symbols_by_market(self, market: str, freq: str = "1d", exclude_symbols: list[str] | None = None) -> list[str]:
        if self.missing:
            return []
        mkt = str(market or "CN").upper()
        excl = {str(s).upper() for s in (exclude_symbols or []) if s}
        if freq == "1d":
            rows = self.conn.execute(
                "SELECT DISTINCT symbol FROM bars_daily WHERE UPPER(market) = ? ORDER BY symbol",
                [mkt],
            ).fetchall()
        else:
            rows = self.conn.execute(
                "SELECT DISTINCT symbol FROM bars_minute WHERE UPPER(market) = ? AND freq = ? ORDER BY symbol",
                [mkt, freq],
            ).fetchall()
        out: list[str] = []
        for (sym,) in rows:
            s = str(sym or "").strip()
            if not s or s.upper() in excl:
                continue
            # 排除常见指数基准代码，避免选股把指数当个股买入
            if s.upper() in {"000300.SH", "000001.SH", "399001.SZ", "399006.SZ", "000688.SH", "SPY.US", "QQQ.US", "HSI.HK"}:
                continue
            out.append(s)
        return out

    def get_symbol_max_date(self, symbol: str, freq: str = "1d") -> str | None:
        if self.missing:
            return None
        if freq == "1d":
            row = self.conn.execute(
                "SELECT CAST(MAX(trade_date) AS VARCHAR) FROM bars_daily WHERE symbol = ?",
                [symbol],
            ).fetchone()
        else:
            row = self.conn.execute(
                "SELECT CAST(MAX(bar_time) AS VARCHAR) FROM bars_minute WHERE symbol = ? AND freq = ?",
                [symbol, freq],
            ).fetchone()
        return row[0] if row and row[0] else None

    def query_security_actions(self, symbols, end_date):
        if not symbols or not self.has_table("security_actions"):
            return {}
        rows = self.conn.execute(
            "SELECT symbol, trade_date::VARCHAR, split_ratio, cash_per_share, pay_date::VARCHAR, recovery_per_share "
            "FROM security_actions WHERE symbol IN (SELECT unnest(?::VARCHAR[])) AND trade_date <= ? ORDER BY trade_date",
            [symbols, end_date],
        ).fetchall()
        from .etf_adjust import convert_cumulative_su_to_events
        events = {}
        if self.has_table("etf_affine_factors"):
            levels = self.conn.execute(
                "SELECT * FROM etf_affine_factors WHERE symbol IN (SELECT unnest(?::VARCHAR[])) AND trade_date <= ?",
                [symbols, end_date]).fetchdf()
            for item in convert_cumulative_su_to_events(levels):
                events.setdefault(item["symbol"], {})[item["ex_date"]] = dict(
                    split=item["split_ratio"], dividend=item["cash_div_per_old_share"], pay=item["pay_date"])
        # A documented event and payment date take precedence over inferred settlement.
        for sym, day, split, dividend, pay, recovery in rows:
            inferred = events.setdefault(sym, {}).get(day, {})
            events[sym][day] = {"split": split if split is not None else inferred.get("split"),
                                "dividend": dividend if dividend is not None else inferred.get("dividend"),
                                "pay": pay or inferred.get("pay"), "recovery": recovery}
        return events

    def upsert_security_meta(self, meta: dict[str, Any]) -> None:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        self.conn.execute(
            """
            INSERT OR REPLACE INTO security_meta
            (symbol, market, currency, name, exchange, board_type, lot_size, allow_fractional, list_date, delist_date, is_st)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [
                meta["symbol"],
                meta["market"],
                meta.get("currency", "CNY"),
                meta.get("name", meta["symbol"]),
                meta.get("exchange", ""),
                meta.get("board_type", ""),
                float(meta.get("lot_size", 100.0)),
                bool(meta.get("allow_fractional", False)),
                meta.get("list_date") or None,
                meta.get("delist_date") or None,
                bool(meta.get("is_st", False)),
            ],
        )

    @contextmanager
    def track_daily_writes(self):
        """Read each symbol's committed dates during a single or batched provider request."""
        self.conn.execute("CREATE TEMP TABLE daily_write_dates(symbol VARCHAR, market VARCHAR, trade_date DATE)")

        def dates_for(symbol, market):
            return {row[0] for row in self.conn.execute(
                "SELECT DISTINCT trade_date FROM daily_write_dates WHERE symbol=? AND market=?", [symbol, market]
            ).fetchall()}

        self._tracking_daily_writes = True
        try:
            yield dates_for
        finally:
            self._tracking_daily_writes = False
            self.conn.execute("DROP TABLE daily_write_dates")

    @contextmanager
    def capture_daily_write_dates(self, symbol, market):
        days = set()
        with self.track_daily_writes() as dates_for:
            yield days
            days.update(dates_for(symbol, market))

    def upsert_daily_bars(self, df: pd.DataFrame, symbol: str, market: str, source: str, *,
                          allow_repaired_override: bool = False) -> int:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        if df is None or df.empty:
            return 0
        if market == "CN" and source in (*PRE_ADJUSTED_CN_SOURCES, "baostock_raw"):
            incompatible = list(PRE_ADJUSTED_CN_SOURCES) if source == "baostock_raw" else ["baostock_raw"]
            existing = self.conn.execute(
                "SELECT source FROM bars_daily WHERE symbol = ? AND source IN (SELECT unnest(?::VARCHAR[])) LIMIT 1",
                [symbol, incompatible],
            ).fetchall()
            if existing:
                raise ValueError(f"Cannot mix {existing[0][0]} and {source} daily bars for {symbol}")
        work = df.copy()
        work["symbol"] = symbol
        work["market"] = market
        work["source"] = source
        for col, default in [
            ("pre_close", None),
            ("amount", 0.0),
            ("turnover_pct", None),
            ("is_suspended", False),
            ("up_limit", None),
            ("down_limit", None),
        ]:
            if col not in work.columns:
                work[col] = default
        work["trade_date"] = pd.to_datetime(work["trade_date"]).dt.date
        work = work.drop_duplicates(subset=["symbol", "trade_date"], keep="last")
        cols = [
            "symbol",
            "market",
            "trade_date",
            "open",
            "high",
            "low",
            "close",
            "pre_close",
            "volume",
            "amount",
            "turnover_pct",
            "is_suspended",
            "up_limit",
            "down_limit",
            "source",
        ]
        work = work[cols]
        with self.transaction():
            self.conn.register("_tmp_daily", work)
            try:
                if not allow_repaired_override and self.has_table("meta_repaired_bars"):
                    self.conn.execute("""
                        INSERT OR REPLACE INTO bars_daily
                        SELECT t.* REPLACE (COALESCE(r.repaired_volume, t.volume) AS volume,
                                            COALESCE(r.repaired_amount, t.amount) AS amount)
                        FROM _tmp_daily t LEFT JOIN meta_repaired_bars r USING (symbol, trade_date, market)
                    """)
                else:
                    self.conn.execute("INSERT OR REPLACE INTO bars_daily SELECT * FROM _tmp_daily")
                if self._tracking_daily_writes:
                    self.conn.execute("INSERT INTO daily_write_dates SELECT symbol,market,trade_date FROM _tmp_daily")
                self.conn.execute(
                    # An observed bar can fill an unknown date, but cannot reopen an explicit holiday.
                    """INSERT INTO trade_calendar (market, trade_date, is_open, source)
                       SELECT DISTINCT market, trade_date, TRUE, 'bar_inferred' FROM _tmp_daily
                       ON CONFLICT (market, trade_date) DO NOTHING"""
                )
            finally:
                with suppress(duckdb.TransactionException):
                    self.conn.unregister("_tmp_daily")
            # Importers can wrap the bar, calendar, metadata and log writes in one transaction.
            self._refresh_sync_log(symbol, market, "1d", source)
        return len(work)

    def upsert_minute_bars(self, df: pd.DataFrame, symbol: str, market: str, freq: str, source: str) -> int:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        if df is None or df.empty:
            return 0
        work = df.copy()
        work["symbol"] = symbol
        work["market"] = market
        work["freq"] = freq
        work["source"] = source
        if "amount" not in work.columns:
            work["amount"] = 0.0
        work["bar_time"] = pd.to_datetime(work["bar_time"])
        work = work.drop_duplicates(subset=["symbol", "freq", "bar_time"], keep="last")
        cols = ["symbol", "market", "freq", "bar_time", "open", "high", "low", "close", "volume", "amount", "source"]
        work = work[cols]
        self.conn.register("_tmp_min", work)
        try:
            self.conn.execute("INSERT OR REPLACE INTO bars_minute SELECT * FROM _tmp_min")
        finally:
            self.conn.unregister("_tmp_min")
        self._refresh_sync_log(symbol, market, freq, source)
        return len(work)

    def upsert_adjust_factors(self, df: pd.DataFrame, symbol: str, source: str) -> int:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        if df is None or df.empty:
            return 0
        work = df.copy()
        work["symbol"] = symbol
        work["source"] = source
        work["trade_date"] = pd.to_datetime(work["trade_date"]).dt.date
        if "qfq_factor" not in work.columns:
            work["qfq_factor"] = 1.0
        if "hfq_factor" not in work.columns:
            work["hfq_factor"] = 1.0
        work = work.drop_duplicates(subset=["symbol", "trade_date"], keep="last")
        work = work[["symbol", "trade_date", "qfq_factor", "hfq_factor", "source"]]
        self.conn.register("_tmp_adj", work)
        try:
            self.conn.execute("INSERT OR REPLACE INTO adjust_factors SELECT * FROM _tmp_adj")
        finally:
            self.conn.unregister("_tmp_adj")
        return len(work)

    def upsert_calendar(self, market: str, dates: list[str], is_open: bool = True, *, source="official") -> int:
        if self.read_only:
            raise RuntimeError("Cannot write to read-only DuckDBStore")
        if not dates:
            return 0
        df = pd.DataFrame({"market": market, "trade_date": pd.DatetimeIndex(dates).date,
                           "is_open": bool(is_open), "source": source})
        df = df.drop_duplicates(subset=["market", "trade_date"], keep="last")
        self.conn.register("_tmp_cal", df)
        try:
            conflict = "DO NOTHING" if source == "bar_inferred" else "DO UPDATE SET is_open=excluded.is_open, source=excluded.source"
            self.conn.execute("INSERT INTO trade_calendar BY NAME SELECT * FROM _tmp_cal "
                              "ON CONFLICT (market, trade_date) " + conflict)
        finally:
            self.conn.unregister("_tmp_cal")
        return len(df)

    def _refresh_sync_log(self, symbol: str, market: str, freq: str, source: str) -> None:
        if freq == "1d":
            stats = self.conn.execute(
                """
                SELECT CAST(MIN(trade_date) AS VARCHAR), CAST(MAX(trade_date) AS VARCHAR), COUNT(*)
                FROM bars_daily WHERE symbol = ?
                """,
                [symbol],
            ).fetchone()
        else:
            stats = self.conn.execute(
                """
                SELECT CAST(MIN(bar_time) AS VARCHAR), CAST(MAX(bar_time) AS VARCHAR), COUNT(*)
                FROM bars_minute WHERE symbol = ? AND freq = ?
                """,
                [symbol, freq],
            ).fetchone()
        min_d, max_d, cnt = stats if stats else (None, None, 0)
        now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        self.conn.execute(
            """
            INSERT OR REPLACE INTO sync_log (symbol, freq, market, min_date, max_date, row_count, source, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [symbol, freq, market, min_d, max_d, int(cnt or 0), source, now_iso],
        )

    def query_daily_bars(
        self,
        symbols: list[str],
        start_date: str | None = None,
        end_date: str | None = None,
        *,
        trading_sessions_only: bool = False,
    ) -> pd.DataFrame:
        if self.missing or not symbols:
            return pd.DataFrame(columns=list(_DAILY_BAR_COLUMNS))
        params: list[Any] = [list(symbols)]
        where = ["symbol IN (SELECT unnest(?::VARCHAR[]))"]
        if trading_sessions_only:
            where.append("NOT EXISTS (SELECT 1 FROM trade_calendar c WHERE NOT c.is_open "
                         "AND c.market = bars_daily.market AND c.trade_date = bars_daily.trade_date)")
        if start_date:
            where.append("trade_date >= CAST(? AS DATE)")
            params.append(start_date)
        if end_date:
            where.append("trade_date <= CAST(? AS DATE)")
            params.append(end_date)
        sql = f"""
            SELECT symbol, market, CAST(trade_date AS VARCHAR) AS trade_date,
                   open, high, low, close, pre_close, volume, amount,
                   turnover_pct, is_suspended, up_limit, down_limit, source
            FROM bars_daily
            WHERE {' AND '.join(where)}
            ORDER BY trade_date ASC, symbol ASC
        """
        return self.conn.execute(sql, params).fetchdf()

    def query_daily_bars_fast(
        self,
        symbols: list[str] | None = None,
        start_date: str | None = None,
        end_date: str | None = None,
        *,
        market: str | None = None,
        columns: tuple[str, ...] | list[str] | None = None,
        trading_sessions_only: bool = False,
        as_numpy: bool = True,
        as_arrow: bool = False,
    ) -> Any:
        """Fast unsorted native-DATE scan using unnest() and fetchnumpy()/Arrow zero-copy."""
        selected = tuple(columns) if columns else _DAILY_BAR_COLUMNS
        invalid = [c for c in selected if c not in _DAILY_BAR_COL_SET]
        if invalid:
            raise ValueError(f"Invalid bars_daily columns: {invalid}")
        if self.missing or (symbols is not None and len(symbols) == 0):
            empty_cols = {
                c: np.empty(
                    0,
                    dtype=object
                    if c in ("symbol", "market", "source")
                    else ("datetime64[D]" if c == "trade_date" else (np.bool_ if c == "is_suspended" else np.float64)),
                )
                for c in selected
            }
            if as_arrow:
                if importlib.util.find_spec("pyarrow") is not None:
                    try:
                        import pyarrow as pa  # type: ignore

                        return pa.table({c: pa.array([]) for c in selected})
                    except Exception:
                        pass
                return _ArrowTableCompat(empty_cols)
            if as_numpy:
                return empty_cols
            return pd.DataFrame(columns=list(selected))

        where: list[str] = []
        params: list[Any] = []
        if market:
            where.append("market = ?")
            params.append(str(market).upper())
        if symbols is not None:
            where.append("symbol IN (SELECT unnest(?::VARCHAR[]))")
            params.append(list(symbols))
        if start_date:
            where.append("trade_date >= CAST(? AS DATE)")
            params.append(str(start_date)[:10])
        if end_date:
            where.append("trade_date <= CAST(? AS DATE)")
            params.append(str(end_date)[:10])
        if trading_sessions_only:
            where.append("NOT EXISTS (SELECT 1 FROM trade_calendar c WHERE NOT c.is_open "
                         "AND c.market = bars_daily.market AND c.trade_date = bars_daily.trade_date)")

        where_sql = f" WHERE {' AND '.join(where)}" if where else ""
        sql = f"SELECT {', '.join(selected)} FROM bars_daily{where_sql}"
        if as_arrow:
            if importlib.util.find_spec("pyarrow") is not None:
                try:
                    rel = self.conn.sql(sql, params=params)
                    if hasattr(rel, "to_arrow_table"):
                        return rel.to_arrow_table()
                except Exception:
                    pass
            cur = self.conn.execute(sql, params)
            return _ArrowTableCompat(_unmask_fetchnumpy(cur.fetchnumpy()))
        cur = self.conn.execute(sql, params)
        if as_numpy:
            return _unmask_fetchnumpy(cur.fetchnumpy())
        return cur.fetchdf()

    def query_adjust_factors_fast(
        self,
        symbols: list[str] | None = None,
        end_date: str | None = None,
    ) -> pd.DataFrame:
        """Fast adjust_factors query using unnest() and native DATE filtering."""
        if self.missing or (symbols is not None and len(symbols) == 0):
            return pd.DataFrame(columns=["symbol", "trade_date", "qfq_factor", "hfq_factor", "source"])
        where: list[str] = []
        params: list[Any] = []
        if symbols is not None:
            where.append("symbol IN (SELECT unnest(?::VARCHAR[]))")
            params.append(list(symbols))
        if end_date:
            where.append("trade_date <= CAST(? AS DATE)")
            params.append(str(end_date)[:10])
        where_sql = f" WHERE {' AND '.join(where)}" if where else ""
        regular = self.conn.execute(
            f"SELECT symbol, trade_date, qfq_factor, hfq_factor, source FROM adjust_factors{where_sql}",
            params,
        ).fetchdf()
        if self.has_table("etf_affine_factors"):
            affine = self.conn.execute(
                f"SELECT * FROM etf_affine_factors{where_sql}",
                params,
            ).fetchdf()
            if not affine.empty:
                return pd.concat([regular, affine], ignore_index=True)
        return regular

    def cluster_bars_daily(self) -> dict[str, Any]:
        """Physically sort bars_daily by (market, trade_date, symbol) for cross-sectional zone-map pruning."""
        if self.read_only:
            raise RuntimeError("Cannot cluster read-only DuckDBStore")
        import time as _time

        t0 = _time.perf_counter()
        before_cnt, before_close_sum = self.conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(close), 0.0) FROM bars_daily"
        ).fetchone()
        before_cnt = int(before_cnt or 0)
        if before_cnt == 0:
            return {"ok": True, "rows": 0, "clustered": False, "elapsedMs": round((_time.perf_counter() - t0) * 1000, 2)}
        with self.transaction():
            self.conn.execute(
                "CREATE OR REPLACE TEMP TABLE _bars_daily_clustered AS "
                "SELECT * FROM bars_daily ORDER BY market ASC, trade_date ASC, symbol ASC"
            )
            self.conn.execute("DELETE FROM bars_daily")
            self.conn.execute("INSERT INTO bars_daily SELECT * FROM _bars_daily_clustered")
            self.conn.execute("DROP TABLE _bars_daily_clustered")
            after_cnt, after_close_sum = self.conn.execute(
                "SELECT COUNT(*), COALESCE(SUM(close), 0.0) FROM bars_daily"
            ).fetchone()
            if int(after_cnt or 0) != before_cnt:
                raise RuntimeError(f"Cluster verification failed: {before_cnt} != {after_cnt}")
        with suppress(Exception):
            self.conn.execute("CHECKPOINT")
        return {
            "ok": True,
            "rows": before_cnt,
            "clustered": True,
            "closeSumDiff": abs(float(after_close_sum or 0.0) - float(before_close_sum or 0.0)),
            "elapsedMs": round((_time.perf_counter() - t0) * 1000, 2),
        }

    def materialize_adjust_factor_cache(self, *, market: str | None = None) -> dict[str, Any]:
        """Persist aligned per-(symbol, trade_date) hfq/qfq factors in a sidecar cache table."""
        if self.read_only:
            raise RuntimeError("Cannot materialize adjust factor cache on read-only DuckDBStore")
        import time as _time

        t0 = _time.perf_counter()
        mkt_filter = "WHERE b.market = ?" if market else ""
        params = [str(market).upper()] if market else []
        with self.transaction():
            self.conn.execute("""
                CREATE TABLE IF NOT EXISTS bars_daily_adj_cache (
                    symbol VARCHAR NOT NULL,
                    market VARCHAR NOT NULL,
                    trade_date DATE NOT NULL,
                    hfq_factor DOUBLE NOT NULL,
                    qfq_factor DOUBLE NOT NULL,
                    PRIMARY KEY (symbol, trade_date)
                )
            """)
            if market:
                self.conn.execute("DELETE FROM bars_daily_adj_cache WHERE market = ?", params)
            else:
                self.conn.execute("DELETE FROM bars_daily_adj_cache")
            self.conn.execute(
                f"""
                WITH valid_hfq AS (
                    SELECT symbol, trade_date, hfq_factor
                    FROM adjust_factors
                    WHERE isfinite(hfq_factor) AND hfq_factor > 0
                ),
                valid_qfq AS (
                    SELECT symbol, trade_date, qfq_factor, hfq_factor
                    FROM adjust_factors
                    WHERE isfinite(qfq_factor) AND qfq_factor > 0
                ),
                qfq_anchor AS (
                    SELECT symbol,
                           first(qfq_factor / hfq_factor ORDER BY trade_date ASC) AS anchor_qfq
                    FROM valid_qfq
                    WHERE isfinite(hfq_factor) AND hfq_factor > 0
                    GROUP BY symbol
                ),
                base_bars AS (
                    SELECT symbol, market, trade_date
                    FROM bars_daily b
                    {mkt_filter}
                ),
                j1 AS (
                    SELECT b.symbol, b.market, b.trade_date,
                           coalesce(h.hfq_factor, 1.0) AS hfq_factor
                    FROM base_bars b
                    ASOF LEFT JOIN valid_hfq h
                      ON b.symbol = h.symbol AND b.trade_date >= h.trade_date
                )
                INSERT INTO bars_daily_adj_cache (symbol, market, trade_date, hfq_factor, qfq_factor)
                SELECT j1.symbol, j1.market, j1.trade_date, j1.hfq_factor,
                       coalesce(q.qfq_factor, a.anchor_qfq, 1.0) AS qfq_factor
                FROM j1
                ASOF LEFT JOIN valid_qfq q
                  ON j1.symbol = q.symbol AND j1.trade_date >= q.trade_date
                LEFT JOIN qfq_anchor a ON j1.symbol = a.symbol
                ORDER BY j1.market ASC, j1.trade_date ASC, j1.symbol ASC
                """,
                params,
            )
            cnt = int(self.conn.execute("SELECT COUNT(*) FROM bars_daily_adj_cache").fetchone()[0] or 0)
        return {"ok": True, "rows": cnt, "elapsedMs": round((_time.perf_counter() - t0) * 1000, 2)}

    def query_minute_bars(
        self,
        symbols: list[str],
        freq: str,
        start_time: str | None = None,
        end_time: str | None = None,
        *,
        trading_sessions_only: bool = False,
    ) -> pd.DataFrame:
        if self.missing or not symbols:
            return pd.DataFrame(columns="symbol market freq bar_time open high low close volume amount source".split())
        params: list[Any] = [freq, list(symbols)]
        where = ["freq = ?", "symbol IN (SELECT unnest(?::VARCHAR[]))"]
        if trading_sessions_only:
            where.append("NOT EXISTS (SELECT 1 FROM trade_calendar c WHERE NOT c.is_open "
                         "AND c.market = bars_minute.market AND c.trade_date = CAST(bars_minute.bar_time AS DATE))")
        if start_time:
            where.append("bar_time >= CAST(? AS TIMESTAMP)")
            params.append(start_time)
        if end_time:
            where.append("bar_time <= CAST(? AS TIMESTAMP)")
            params.append(end_time)
        sql = f"""
            SELECT symbol, market, freq, CAST(bar_time AS VARCHAR) AS bar_time,
                   open, high, low, close, volume, amount, source
            FROM bars_minute
            WHERE {' AND '.join(where)}
            ORDER BY bar_time ASC, symbol ASC
        """
        return self.conn.execute(sql, params).fetchdf()

    def query_adjust_factors(self, symbols: list[str]) -> pd.DataFrame:
        if self.missing or not symbols:
            return pd.DataFrame(columns="symbol trade_date qfq_factor hfq_factor source".split())
        regular = self.conn.execute(
            """
            SELECT symbol, CAST(trade_date AS VARCHAR) AS trade_date, qfq_factor, hfq_factor, source
            FROM adjust_factors
            WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
            ORDER BY trade_date ASC
            """,
            [list(symbols)],
        ).fetchdf()

        if self.has_table("etf_affine_factors"):
            affine = self.conn.execute("SELECT * REPLACE(trade_date::VARCHAR AS trade_date) FROM etf_affine_factors "
                                       "WHERE symbol IN (SELECT unnest(?::VARCHAR[]))", [symbols]).fetchdf()
            if not affine.empty:
                return pd.concat([regular, affine], ignore_index=True)
        return regular

    def query_industry_membership_history(self, symbols, *, end_date=None, taxonomy="sw", level=1):
        return query_industry_membership_intervals(self, symbols, end_date=end_date, taxonomy=taxonomy, level=level)

    def query_symbol_sectors(self, symbols: list[str], *, market: str | None = None,
                             universe_id: str | None = None, as_of_date: str | None = None,
                             taxonomy="sw", level=1) -> dict[str, dict[str, str]]:
        if as_of_date:
            timeline = self.query_symbol_sector_timeline(symbols, market=market, universe_id=universe_id,
                                                         end_date=as_of_date, taxonomy=taxonomy, level=level)
            return {symbol: changes[-1][1] for symbol, changes in timeline.items()}
        result = {}
        if self.missing or not symbols:
            return result
        sources = (
            ("universe_members", None, "(universe_id = ?) DESC, updated_at DESC NULLS LAST, universe_id"),
            ("universe_member_snapshots", "snapshot_date", "snapshot_date DESC, universe_id"),
            ("daily_valuation", "trade_date", "trade_date DESC"),
        )
        for table, _, order in sources:
            if not self.has_table(table):
                continue
            where = "symbol IN (SELECT unnest(?::VARCHAR[]))"
            params = [symbols]
            if market:
                where += " AND market=?"
                params.append(market)
            fields = ("industry",) if table == "daily_valuation" else ("industry", "sector")
            aggregates = [f"first(trim({field}) ORDER BY {order}) FILTER "
                          f"(WHERE upper(trim({field})) NOT IN ('', 'UNKNOWN'))" for field in fields]
            priorities = [universe_id or ""] * len(fields) if table == "universe_members" else []
            rows = self.conn.execute(f"SELECT symbol, {', '.join(aggregates)} FROM {table} WHERE {where} GROUP BY symbol",
                                     [*priorities, *params]).fetchall()
            for symbol, *labels in rows:
                for field, label in zip(fields, labels):
                    if label:
                        entry = result.setdefault(symbol, {})
                        entry.setdefault(field, label)
                        if table == "daily_valuation":
                            entry.setdefault("sector", label)
        today = getattr(self, "cutoff", None) or getattr(self, "scope", {}).get("endDate") or date.today().isoformat()
        for row in self.query_industry_membership_history(symbols, end_date=today, taxonomy=taxonomy, level=level):
            if row["valid_to"] is None:
                label = industry_label(row)
                result[row["symbol"]] = dict(sector=label, industry=label)
        return result

    def query_symbol_sector_timeline(self, symbols: list[str], *, end_date: str, market: str | None = None,
                                     universe_id: str | None = None, taxonomy="sw", level=1,
                                     include_history=True) -> dict[str, list[tuple[str, dict[str, str]]]]:
        """Effective classification changes through end_date, including pre-window history."""
        if self.missing or not symbols:
            return {}
        events = {}
        industry = "CASE WHEN upper(trim(industry)) NOT IN ('', 'UNKNOWN') THEN trim(industry) END"
        sector = "CASE WHEN upper(trim(sector)) NOT IN ('', 'UNKNOWN') THEN trim(sector) END"
        for priority, (table, observed) in enumerate((
            ("universe_member_snapshots", "snapshot_date::VARCHAR"),
            ("daily_valuation", "trade_date::VARCHAR"),
            ("universe_members", "coalesce(substr(nullif(trim(updated_at::VARCHAR), ''), 1, 10), '')"),
        )):
            if not self.has_table(table):
                continue
            valuation = table == "daily_valuation"
            preference = "false" if valuation else "universe_id = ?"
            roster = "''" if valuation else "universe_id"
            # Avoid returning one observation per day when a valuation classification did not change.
            qualify = ("lag(industry) OVER (PARTITION BY symbol ORDER BY observed) IS DISTINCT FROM industry"
                       if valuation else
                       "row_number() OVER (PARTITION BY symbol, observed ORDER BY preferred DESC, roster) = 1")
            where = " AND market=?" if market else ""
            params = ([] if valuation else [universe_id or ""]) + [symbols] + ([market] if market else [])
            rows = self.conn.execute(
                f"""WITH classified AS (
                    SELECT symbol, {observed} AS observed, {preference} AS preferred, {roster} AS roster,
                           {industry} AS industry, {industry if valuation else sector} AS sector
                    FROM {table} WHERE symbol IN (SELECT unnest(?::VARCHAR[])){where}
                )
                SELECT symbol, observed, preferred, sector, industry FROM classified
                WHERE observed <= ? AND (sector IS NOT NULL OR industry IS NOT NULL)
                QUALIFY {qualify}""",
                [*params, end_date],
            ).fetchall()
            for symbol, day, preferred, sector_value, industry_value in rows:
                labels = {k: v for k, v in (("sector", sector_value), ("industry", industry_value)) if v}
                events.setdefault(symbol, []).append((day, priority, preferred, labels))

        result = {}
        for symbol, observations in events.items():
            changes = []
            latest = {}
            preferred_member = False
            for day, priority, preferred, labels in sorted(observations, key=lambda event: event[:2]):
                if priority == 2:
                    if preferred_member and not preferred:
                        continue
                    preferred_member = preferred
                latest[priority] = labels
                effective = latest[min(latest)]
                if changes and changes[-1][0] == day:
                    changes[-1] = (day, effective)
                elif not changes or changes[-1][1] != effective:
                    changes.append((day, effective))
            result[symbol] = changes
        if include_history:
            intervals = self.query_industry_membership_history(symbols, end_date=end_date, taxonomy=taxonomy, level=level)
            expiring = sorted({r["symbol"] for r in intervals if r["valid_to"]})
            fallback = self.query_security_meta(expiring) if expiring and self.has_table("security_meta") else {}
            return industry_intervals_to_timeline(intervals, result, fallback)
        return result

    def query_security_meta(self, symbols: list[str] | None = None) -> dict[str, dict[str, Any]]:
        if self.missing:
            return {}
        if symbols:
            df = self.conn.execute(
                "SELECT * FROM security_meta WHERE symbol IN (SELECT unnest(?::VARCHAR[]))",
                [list(symbols)],
            ).fetchdf()
        else:
            df = self.conn.execute("SELECT * FROM security_meta").fetchdf()
        records: dict[str, dict[str, Any]] = {}
        for rec in df.to_dict("records"):
            cleaned = {k: (None if pd.isna(v) else v) for k, v in rec.items()}
            records[str(cleaned["symbol"])] = cleaned
        return records

    def get_data_summary(self) -> dict[str, Any]:
        if self.missing:
            return {"missing": True, "dbPath": str(self.db_path), "dbSizeMb": 0, "totalSeries": 0,
                    "marketsCount": {}, "calendars": {}, "benchmarksReady": {"CN": False, "US": False},
                    "universes": [], "items": []}
        rows = self.conn.execute(
            """
            SELECT s.symbol, s.freq, s.market, s.min_date, s.max_date, s.row_count, s.source, s.updated_at,
                   m.name, m.currency, m.lot_size, m.board_type
            FROM sync_log s
            LEFT JOIN security_meta m ON s.symbol = m.symbol
            ORDER BY s.market ASC, s.symbol ASC, s.freq ASC
            """
        ).fetchall()
        items = []
        markets_count: dict[str, int] = {}
        for r in rows:
            mkt = r[2]
            markets_count[mkt] = markets_count.get(mkt, 0) + 1
            items.append(
                {
                    "symbol": r[0],
                    "freq": r[1],
                    "market": mkt,
                    "minDate": r[3],
                    "maxDate": r[4],
                    "rowCount": int(r[5] or 0),
                    "source": r[6] or "",
                    "updatedAt": r[7] or "",
                    "name": r[8] or r[0],
                    "currency": r[9] or "CNY",
                    "lotSize": float(r[10]) if r[10] is not None else 100.0,
                    "boardType": r[11] or "",
                }
            )

        db_size_mb = round(os.path.getsize(self.db_path) / (1024 * 1024), 2) if self.db_path.exists() else 0.0
        cal_rows = self.conn.execute(
            "SELECT market, COUNT(*), CAST(MIN(trade_date) AS VARCHAR), CAST(MAX(trade_date) AS VARCHAR) FROM trade_calendar WHERE is_open = TRUE GROUP BY market"
        ).fetchall()
        calendars = {
            r[0]: {"openDays": int(r[1]), "minDate": r[2], "maxDate": r[3]}
            for r in cal_rows
        }
        from ..extensions import is_cn_commercial, load_market_extension

        is_cn_edition = is_cn_commercial()
        ext = load_market_extension("crypto")
        if is_cn_edition or ext is None:
            items = [x for x in items if x.get("market") != "CRYPTO"]
            markets_count.pop("CRYPTO", None)
        has_cn_benchmark = any(x["symbol"] == "000300.SH" and x["freq"] == "1d" and x["rowCount"] > 20 for x in items)
        has_us_benchmark = any(x["symbol"] == "SPY.US" and x["freq"] == "1d" and x["rowCount"] > 20 for x in items)
        benchmarks_ready: dict[str, bool] = {
            "CN": has_cn_benchmark,
            "US": has_us_benchmark,
        }
        if not is_cn_edition and ext is not None:
            benchmarks_ready[ext.MARKET_CODE] = ext.has_benchmark_ready(items)

        return {
            "dbPath": str(self.db_path),
            "dbSizeMb": db_size_mb,
            "totalSeries": len(items),
            "marketsCount": markets_count,
            "benchmarksReady": benchmarks_ready,
            "calendars": calendars,
            "universes": self.get_universe_summary(),
            "items": items,
        }
