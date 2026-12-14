"""Columnar tensor fabric (`MarketFabric`) with zero-copy `np.memmap` persistent binary cache.

Design goals:
- Immutable read-only `(T, N)` C-contiguous NumPy arrays keyed by `(data_dir, market)` and
  DuckDB `(size, mtime_ns)` signatures so data writes auto-invalidate or incrementally tail-patch.
- Persistent 64-byte-aligned binary `np.memmap` cache under `<data_dir>/duckdb/.fabric_mmap_v2_<market>/`
  (or `SRW_FABRIC_CACHE_DIR` override) with immutable generation filenames (`tensors_<gen>.bin`)
  and atomic `orjson` `manifest.json` so cold cross-process loads complete in `< 50 ms` with
  ZERO DuckDB queries and OS demand-paged shared memory.
- Zero open DuckDB file handles between requests; deterministic Windows `mmap` handle release on
  `release_market_fabric()` across all live generations so temporary directories clean up cleanly.
- Pre-computed `hfq_factor`, `qfq_factor`, `share_factor`, `has_hfq_factor`, `has_bar`,
  `execution_unavailable`, `is_raw_hfq`, merged `local + fdb` `daily_valuation` fields + sparse
  `val_industry_*`, causal `pit_panels` + `pit_proxy_used`, `universe_membership_cache` `(T, N)`
  bitmasks, `sector_timeline_cache`, `security_actions`, and shared plain-dict metadata so
  `breadth_temperature`, `factor_engine._load_market_panel`, and `engine` run in milliseconds.
"""

from __future__ import annotations

import gc
import hashlib
import json
import logging
import math
import os
import sys
import threading
import time
import weakref
from bisect import bisect_left, bisect_right
from contextlib import contextmanager, suppress
from datetime import date, datetime
from pathlib import Path
from typing import Any

import duckdb
import numpy as np
import pandas as pd

try:
    import orjson as _orjson  # type: ignore
except ImportError:
    _orjson = None

logger = logging.getLogger(__name__)

from .adjust import (
    PRE_ADJUSTED_SOURCES,
    align_multiplicative_factors,
    close_price_basis,
    is_execution_unavailable_source,
)
from .cn_universes import is_cn_ordinary_equity
from .db_lock import acquire_db_locks
from .duckdb_store import DuckDBStore, resolve_duckdb_path
from .importers.baostock_sync import CN_INDEX_CODES

RAW_HFQ_SOURCES = frozenset(
    {"baostock_raw", "eastmoney_raw", "tencent_mirror_raw", "ricequant_rqalpha_202611_raw"}
)
_PRE_ADJ_SET = frozenset(PRE_ADJUSTED_SOURCES)
_EXCLUDED_BREADTH_INDEX_CODES = frozenset(
    CN_INDEX_CODES | {"SPY.US", "QQQ.US", "DIA.US", "SOXX.US", "IWM.US", "HSI.HK", "HSTECH.HK", "HSCEI.HK"}
)
_BREADTH_POOL_ALIASES: dict[str, str] = {
    "hs300": "hs300", "cn_hs300": "hs300", "csi300": "hs300",
    "zz500": "zz500", "cn_zz500": "zz500", "csi500": "zz500",
    "zz1000": "zz1000", "cn_zz1000": "zz1000", "csi1000": "zz1000",
    "sh": "sh", "cn_sh": "sh", "sh000001": "sh",
    "cyb": "cyb", "cn_cyb": "cyb", "chinext": "cyb",
    "kc50": "kc50", "cn_kc50": "kc50", "star50": "kc50",
    "cn_all": "cn_all", "all_a": "cn_all", "a_all": "cn_all", "cn": "cn_all",
    "sp500": "sp500", "us_sp500": "sp500", "spx": "sp500",
    "ndx100": "ndx100", "us_ndx100": "ndx100", "nasdaq100": "ndx100",
    "dji": "dji", "us_dji": "dji", "dow30": "dji",
    "sox": "sox", "us_sox": "sox", "soxx": "sox",
    "iwm": "iwm", "us_iwm": "iwm", "rut2000": "iwm",
    "hsi": "hsi", "hk_hsi": "hsi",
    "hstech": "hstech", "hk_hstech": "hstech",
    "hscei": "hscei", "hk_hscei": "hscei",
}
_BREADTH_POOL_UNIVERSE_CANDIDATES: dict[str, tuple[str, ...]] = {
    "hs300": ("cn_hs300", "hs300"),
    "zz500": ("cn_zz500", "zz500"),
    "zz1000": ("cn_zz1000", "zz1000"),
    "sh": ("cn_sh", "sh"),
    "cyb": ("cn_cyb", "cyb"),
    "kc50": ("cn_kc50", "kc50"),
    "cn_all": ("cn_all",),
    "sp500": ("us_sp500", "sp500"),
    "ndx100": ("us_ndx100", "ndx100"),
    "dji": ("us_dji", "dji"),
    "sox": ("us_sox", "sox"),
    "iwm": ("us_iwm", "iwm"),
    "hsi": ("hk_hsi", "hsi"),
    "hstech": ("hk_hstech", "hstech"),
    "hscei": ("hk_hscei", "hscei"),
}
_BREADTH_EXPECTED_COUNTS: dict[str, int] = {
    "hs300": 300, "zz500": 500, "zz1000": 1000, "sh": 0, "cyb": 100, "kc50": 50,
    "cn_all": 3000, "sp500": 500, "ndx100": 100, "dji": 30, "sox": 30, "iwm": 0,
    "hsi": 0, "hstech": 30, "hscei": 50,
}
_BREADTH_MIN_ROSTER_COUNTS: dict[str, int] = {"sh": 1500, "iwm": 1500, "hsi": 70}

_UNIVERSE_ALIAS_GROUPS: tuple[tuple[str, ...], ...] = (
    ("cn_hs300", "hs300", "csi300"),
    ("cn_zz500", "csi500", "zz500"),
    ("cn_zz1000", "zz1000", "csi1000"),
    ("cn_sh", "sh", "sh000001"),
    ("cn_cyb", "cyb", "sz399006"),
    ("cn_kc50", "kc50", "sh000688"),
    ("us_sp500", "sp500"),
    ("us_ndx100", "ndx100", "nasdaq100"),
    ("us_dji", "dji", "djia"),
    ("us_sox", "sox"),
    ("us_iwm", "iwm", "rut", "russell2000"),
    ("hk_hsi", "hsi"),
    ("hk_hstech", "hstech"),
    ("hk_hscei", "hscei"),
    ("duckdb_all", "all"),
)

_PRICE_FIELDS = ("open", "high", "low", "close", "pre_close", "up_limit", "down_limit")
_BAR_FLOAT_FIELDS = (
    "open",
    "high",
    "low",
    "close",
    "pre_close",
    "volume",
    "amount",
    "turnover_pct",
    "up_limit",
    "down_limit",
)
_VALUATION_FLOAT_FIELDS = ("pe_ttm", "pb_mrq", "ps_ttm", "pcf_ttm", "total_cap", "float_cap")
_AUX_DOWNCAST_FIELDS = ("volume", "amount", "turnover_pct", *_VALUATION_FLOAT_FIELDS)
_PIT_FIELDS = (
    "roe_pit",
    "gross_margin_pit",
    "rev_yoy_pit",
    "profit_yoy_pit",
    "ocf_to_profit_pit",
    "rd_intensity_pit",
)
_DATE_LIKE_KEYS = frozenset(
    {"list_date", "delist_date", "snapshot_date", "valid_from", "valid_to", "trade_date", "pay_date"}
)
_MMAP_FORMAT_VERSION = 6
_MMAP_ALIGN_BYTES = 64
_REBIND_BUILDER_MIN_BYTES = 32 * 1024 * 1024
_DEFAULT_MAX_RAM_MB = 1800
_DEFAULT_IDLE_TTL_SEC = 1800.0


class _RWLock:
    """Deadlock-free, writer-preferring Reader-Writer lock supporting reentrant read->read, write->write, and write->read."""

    def __init__(self) -> None:
        self._cond = threading.Condition(threading.Lock())
        self._reader_counts: dict[int, int] = {}
        self._writer_thread: int | None = None
        self._writer_depth: int = 0
        self._waiting_writers: int = 0

    @contextmanager
    def read_lock(self):
        tid = threading.get_ident()
        acquired_reader = False
        with self._cond:
            if self._writer_thread == tid:
                pass
            elif self._reader_counts.get(tid, 0) > 0:
                self._reader_counts[tid] += 1
                acquired_reader = True
            else:
                while self._writer_thread is not None or self._waiting_writers > 0:
                    self._cond.wait()
                self._reader_counts[tid] = 1
                acquired_reader = True
        try:
            yield
        finally:
            if acquired_reader:
                with self._cond:
                    rem = self._reader_counts.get(tid, 1) - 1
                    if rem <= 0:
                        self._reader_counts.pop(tid, None)
                        if not self._reader_counts:
                            self._cond.notify_all()
                    else:
                        self._reader_counts[tid] = rem

    @contextmanager
    def write_lock(self):
        tid = threading.get_ident()
        with self._cond:
            if self._writer_thread == tid:
                self._writer_depth += 1
            else:
                if self._reader_counts.get(tid, 0) > 0:
                    raise RuntimeError("Cannot upgrade _RWLock from read_lock to write_lock on the same thread")
                self._waiting_writers += 1
                try:
                    while self._writer_thread is not None or self._reader_counts:
                        self._cond.wait()
                finally:
                    self._waiting_writers -= 1
                self._writer_thread = tid
                self._writer_depth = 1
        try:
            yield
        finally:
            with self._cond:
                self._writer_depth -= 1
                if self._writer_depth <= 0:
                    self._writer_depth = 0
                    self._writer_thread = None
                    self._cond.notify_all()


def _attach_fdb_if_exists(conn: Any, fund_db: Path) -> bool:
    """Idempotently attach fundamentals.duckdb as `fdb (READ_ONLY)` safe across concurrent DatabaseInstance readers."""
    if conn is None or not fund_db.is_file():
        return False
    sql_lit = "'" + fund_db.as_posix().replace("'", "''") + "'"
    try:
        conn.execute(f"ATTACH IF NOT EXISTS {sql_lit} AS fdb (READ_ONLY)")
        return True
    except duckdb.Error as exc:
        if "already attached" in str(exc).lower():
            return True
        try:
            dbs = {str(r[1]).lower() for r in conn.execute("PRAGMA database_list").fetchall() if len(r) > 1}
            if "fdb" in dbs:
                return True
        except duckdb.Error as pragma_exc:
            logger.warning("Failed to inspect attached databases after ATTACH error for %s: %s", fund_db, pragma_exc)
        raise


def _json_default(obj: Any) -> Any:
    if isinstance(obj, (set, frozenset)):
        return sorted(obj)
    if isinstance(obj, (date, datetime, pd.Timestamp)):
        return obj.isoformat()
    if hasattr(obj, "item") and callable(obj.item):
        val = obj.item()
        if isinstance(val, float) and not math.isfinite(val):
            return None
        return val
    if hasattr(obj, "tolist") and callable(obj.tolist):
        return obj.tolist()
    if isinstance(obj, Path):
        return str(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _json_dumps_bytes(payload: Any) -> bytes:
    if _orjson is not None:
        return _orjson.dumps(
            payload,
            default=_json_default,
            option=_orjson.OPT_SERIALIZE_NUMPY | _orjson.OPT_NON_STR_KEYS,
        )
    return json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"), default=_json_default
    ).encode("utf-8")


def _json_loads(raw: bytes | str) -> Any:
    if _orjson is not None:
        return _orjson.loads(raw)
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8")
    return json.loads(raw)


def _clean_meta_dict(raw: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in raw.items():
        if v is None:
            continue
        if isinstance(v, (dict, list, tuple)):
            out[k] = v
            continue
        if isinstance(v, float) and math.isnan(v):
            continue
        try:
            if pd.isna(v):
                continue
        except (TypeError, ValueError):
            pass
        if k in _DATE_LIKE_KEYS or isinstance(v, (date, datetime, pd.Timestamp)):
            s = v.isoformat()[:10] if hasattr(v, "isoformat") else str(v)[:10]
            if not s or s.lower() in {"nat", "none", "nan"}:
                continue
            out[k] = s
        elif isinstance(v, np.generic):
            item = v.item()
            if isinstance(item, float) and math.isnan(item):
                continue
            out[k] = item
        else:
            out[k] = v
    return out


def _file_sig(path: Path) -> tuple[int, int] | None:
    try:
        st = path.stat()
        return (int(st.st_size), int(st.st_mtime_ns))
    except OSError:
        return None


def _db_signature(data_dir: str | Path) -> tuple[tuple[int, int] | None, tuple[int, int] | None]:
    market_db = resolve_duckdb_path(data_dir, create_dir=False)
    fund_db = market_db.with_name("fundamentals.duckdb")
    return _file_sig(market_db), _file_sig(fund_db)


def _freeze_array(arr: np.ndarray) -> np.ndarray:
    if not arr.flags.c_contiguous:
        arr = np.ascontiguousarray(arr)
    if arr.flags.writeable:
        arr.flags.writeable = False
    return arr


def _date_array_to_iso_list(arr: np.ndarray) -> list[str]:
    if len(arr) == 0:
        return []
    if np.issubdtype(arr.dtype, np.datetime64):
        return np.datetime_as_string(arr.astype("datetime64[D]"), unit="D").tolist()
    return [str(x)[:10] for x in arr.tolist()]


def _encode_labels(labels: list[str]) -> tuple[np.ndarray, list[str]]:
    vocab: list[str] = ["Unknown"]
    lut: dict[str, int] = {"Unknown": 0}
    ids = np.zeros(len(labels), dtype=np.int32)
    for i, raw in enumerate(labels):
        label = str(raw or "").strip()
        if not label or label.upper() == "UNKNOWN":
            ids[i] = 0
            continue
        idx = lut.get(label)
        if idx is None:
            idx = len(vocab)
            lut[label] = idx
            vocab.append(label)
        ids[i] = idx
    return _freeze_array(ids), vocab


def _clean_sum_float(val: Any, ndigits: int = 6) -> float:
    f = float(val or 0.0)
    return round(f, ndigits) if math.isfinite(f) else 0.0


def _bars_checksum(
    store: DuckDBStore, market: str, max_date: str
) -> tuple[int, float, float, float, float, float, float, int, float, float]:
    """Fast columnar aggregate checksum detecting in-place UPDATEs across all price/volume/limit/suspension columns on bars_daily."""
    row = store.conn.execute(
        "SELECT COUNT(*), "
        "COALESCE(SUM(CASE WHEN isfinite(close) THEN close ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(open) THEN open ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(high) THEN high ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(low) THEN low ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(volume) THEN volume ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(amount) THEN amount ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CAST(COALESCE(is_suspended, FALSE) AS BIGINT)), 0), "
        "COALESCE(SUM(CASE WHEN isfinite(up_limit) THEN COALESCE(up_limit, 0.0) ELSE 0.0 END), 0.0), "
        "COALESCE(SUM(CASE WHEN isfinite(down_limit) THEN COALESCE(down_limit, 0.0) ELSE 0.0 END), 0.0) "
        "FROM bars_daily WHERE market = ? AND trade_date <= CAST(? AS DATE)",
        [market, max_date],
    ).fetchone()
    if not row:
        return (0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0, 0.0, 0.0)
    return (
        int(row[0] or 0),
        _clean_sum_float(row[1], 6),
        _clean_sum_float(row[2], 6),
        _clean_sum_float(row[3], 6),
        _clean_sum_float(row[4], 6),
        _clean_sum_float(row[5], 2),
        _clean_sum_float(row[6], 2),
        int(row[7] or 0),
        _clean_sum_float(row[8], 6),
        _clean_sum_float(row[9], 6),
    )


def _parse_bars_checksum(
    raw_cs: Any,
) -> tuple[int, float, float, float, float, float, float, int, float, float] | None:
    if not isinstance(raw_cs, (list, tuple)) or len(raw_cs) != 10:
        return None
    return (
        int(raw_cs[0]),
        float(raw_cs[1]),
        float(raw_cs[2]),
        float(raw_cs[3]),
        float(raw_cs[4]),
        float(raw_cs[5]),
        float(raw_cs[6]),
        int(raw_cs[7]),
        float(raw_cs[8]),
        float(raw_cs[9]),
    )


def _adjust_signature(store: DuckDBStore, *, max_val_date: str | None = None) -> tuple[Any, ...]:
    """Composite metadata signature covering factors, actions, valuations, fdb stat, universes, PIT industry & security_meta."""
    adj_cnt, adj_max, adj_sum, qfq_sum = 0, None, 0.0, 0.0
    if store.has_table("adjust_factors"):
        row = store.conn.execute(
            "SELECT COUNT(*), CAST(MAX(trade_date) AS VARCHAR), "
            "COALESCE(SUM(CASE WHEN isfinite(hfq_factor) THEN hfq_factor ELSE 0.0 END), 0.0), "
            "COALESCE(SUM(CASE WHEN isfinite(qfq_factor) THEN qfq_factor ELSE 0.0 END), 0.0) "
            "FROM adjust_factors"
        ).fetchone()
        if row:
            adj_cnt = int(row[0] or 0)
            adj_max = str(row[1])[:10] if row[1] else None
            adj_sum = _clean_sum_float(row[2], 6)
            qfq_sum = _clean_sum_float(row[3], 6)
    aff_cnt, aff_max, aff_sum = 0, None, 0.0
    if store.has_table("etf_affine_factors"):
        af_row = store.conn.execute(
            "SELECT COUNT(*), CAST(MAX(trade_date) AS VARCHAR), "
            "COALESCE(SUM(CASE WHEN isfinite(split_factor_s) THEN split_factor_s ELSE 0.0 END + "
            "CASE WHEN isfinite(cash_offset_u) THEN cash_offset_u ELSE 0.0 END), 0.0) "
            "FROM etf_affine_factors"
        ).fetchone()
        if af_row:
            aff_cnt = int(af_row[0] or 0)
            aff_max = str(af_row[1])[:10] if af_row[1] else None
            aff_sum = _clean_sum_float(af_row[2], 6)
    act_cnt, act_max, act_sum = 0, None, 0.0
    if store.has_table("security_actions"):
        arow = store.conn.execute(
            "SELECT COUNT(*), CAST(MAX(trade_date) AS VARCHAR), "
            "COALESCE(SUM((CASE WHEN isfinite(cash_per_share) THEN COALESCE(cash_per_share, 0.0) ELSE 0.0 END) + "
            "(CASE WHEN isfinite(split_ratio) THEN COALESCE(split_ratio, 0.0) ELSE 0.0 END)), 0.0) "
            "FROM security_actions"
        ).fetchone()
        if arow:
            act_cnt = int(arow[0] or 0)
            act_max = str(arow[1])[:10] if arow[1] else None
            act_sum = _clean_sum_float(arow[2], 6)
    val_cnt, val_max, val_pe_sum, val_cap_sum = 0, None, 0.0, 0.0
    if store.has_table("daily_valuation"):
        if max_val_date:
            vrow = store.conn.execute(
                "SELECT COUNT(*), CAST(MAX(trade_date) AS VARCHAR), "
                "COALESCE(SUM(CASE WHEN isfinite(pe_ttm) THEN COALESCE(pe_ttm, 0.0) ELSE 0.0 END), 0.0), "
                "COALESCE(SUM(CASE WHEN isfinite(total_cap) THEN COALESCE(total_cap, 0.0) ELSE 0.0 END), 0.0) "
                "FROM daily_valuation WHERE trade_date <= CAST(? AS DATE)",
                [str(max_val_date)[:10]],
            ).fetchone()
        else:
            vrow = store.conn.execute(
                "SELECT COUNT(*), CAST(MAX(trade_date) AS VARCHAR), "
                "COALESCE(SUM(CASE WHEN isfinite(pe_ttm) THEN COALESCE(pe_ttm, 0.0) ELSE 0.0 END), 0.0), "
                "COALESCE(SUM(CASE WHEN isfinite(total_cap) THEN COALESCE(total_cap, 0.0) ELSE 0.0 END), 0.0) "
                "FROM daily_valuation"
            ).fetchone()
        if vrow:
            val_cnt = int(vrow[0] or 0)
            val_max = str(vrow[1])[:10] if vrow[1] else None
            val_pe_sum = _clean_sum_float(vrow[2], 4)
            val_cap_sum = _clean_sum_float(vrow[3], 2)
    fdb_size, fdb_mtime = 0, 0
    try:
        fdb_path = store.db_path.with_name("fundamentals.duckdb")
        if fdb_path.is_file():
            fst = fdb_path.stat()
            fdb_size = int(fst.st_size)
            fdb_mtime = int(fst.st_mtime_ns)
    except OSError:
        pass
    uni_cnt, uni_upd = 0, None
    if store.has_table("universe_members"):
        urow = store.conn.execute("SELECT COUNT(*), MAX(updated_at) FROM universe_members").fetchone()
        if urow:
            uni_cnt = int(urow[0] or 0)
            uni_upd = str(urow[1]) if urow[1] else None
    snap_cnt, snap_max = 0, None
    if store.has_table("universe_member_snapshots"):
        srow = store.conn.execute(
            "SELECT COUNT(*), CAST(MAX(snapshot_date) AS VARCHAR) FROM universe_member_snapshots"
        ).fetchone()
        if srow:
            snap_cnt = int(srow[0] or 0)
            snap_max = str(srow[1])[:10] if srow[1] else None
    intv_cnt, intv_max, intv_to_max = 0, None, ""
    if store.has_table("universe_member_intervals"):
        irow = store.conn.execute(
            "SELECT COUNT(*), CAST(MAX(valid_from) AS VARCHAR), "
            "COALESCE(MAX(COALESCE(CAST(valid_to AS VARCHAR), '')), '') "
            "FROM universe_member_intervals"
        ).fetchone()
        if irow:
            intv_cnt = int(irow[0] or 0)
            intv_max = str(irow[1])[:10] if irow[1] else None
            intv_to_max = str(irow[2])[:10] if irow[2] else ""
    pit_ind_cnt = 0
    if store.has_table("industry_membership_history"):
        pit_ind_cnt = int(
            store.conn.execute("SELECT COUNT(*) FROM industry_membership_history").fetchone()[0] or 0
        )
    meta_cnt, meta_st_sum, meta_delist_cnt = 0, 0, 0
    if store.has_table("security_meta"):
        mrow = store.conn.execute(
            "SELECT COUNT(*), COALESCE(SUM(CAST(COALESCE(is_st, FALSE) AS INT)), 0), COUNT(delist_date) "
            "FROM security_meta"
        ).fetchone()
        if mrow:
            meta_cnt = int(mrow[0] or 0)
            meta_st_sum = int(mrow[1] or 0)
            meta_delist_cnt = int(mrow[2] or 0)
    return (
        adj_cnt,
        adj_max,
        adj_sum,
        qfq_sum,
        aff_cnt,
        aff_max,
        aff_sum,
        act_cnt,
        act_max,
        act_sum,
        val_cnt,
        val_max,
        val_pe_sum,
        val_cap_sum,
        fdb_size,
        fdb_mtime,
        uni_cnt,
        uni_upd,
        snap_cnt,
        snap_max,
        intv_cnt,
        intv_max,
        intv_to_max,
        pit_ind_cnt,
        meta_cnt,
        meta_st_sum,
        meta_delist_cnt,
    )


def _derive_unpub_action_factors(
    actions: dict[str, dict[str, dict[str, Any]]],
    published_symbols: set[str] | frozenset[str],
    all_dates: list[str],
    sym_index: pd.Index,
    close_mat: np.ndarray,
) -> tuple[pd.DataFrame, frozenset[str], frozenset[str]]:
    """Mirror adjust.py:prepare_price_bases derived factor logic for symbols with actions but no published factors."""
    unpub = [(sym, events) for sym, events in actions.items() if sym not in published_symbols and events]
    if not unpub:
        return pd.DataFrame(), frozenset(), frozenset()
    derived: list[dict[str, Any]] = []
    unpub_syms: set[str] = set()
    invalid_syms: set[str] = set()
    for sym, events in unpub:
        if sym not in sym_index:
            continue
        col_j = sym_index.get_loc(sym)
        if not isinstance(col_j, (int, np.integer)):
            continue
        col_closes = close_mat[:, int(col_j)]
        valid_t = np.flatnonzero(np.isfinite(col_closes))
        if len(valid_t) == 0:
            sym_dates: list[str] = []
            sym_vals = np.empty(0, dtype=np.float64)
        else:
            sym_dates = [all_dates[int(t)] for t in valid_t]
            sym_vals = col_closes[valid_t].astype(np.float64, copy=False)
        cumulative = 1.0
        symbol_rows: list[dict[str, Any]] = []
        for day, action in sorted(events.items()):
            split = action.get("split") or 1.0
            cash = action.get("dividend") or 0.0
            if split == 1.0 and cash == 0.0:
                continue
            previous = bisect_left(sym_dates, day) - 1
            if cash:
                if previous < 0:
                    continue
                prior = float(sym_vals[previous])
                if not np.isfinite(prior) or prior <= cash:
                    invalid_syms.add(sym)
                    symbol_rows = []
                    break
                split *= prior / (prior - cash)
            cumulative *= split
            symbol_rows.append({"symbol": sym, "trade_date": day, "hfq_factor": cumulative})
        if symbol_rows:
            unpub_syms.add(sym)
            for row in symbol_rows:
                row["qfq_factor"] = row["hfq_factor"] / cumulative
                derived.append(row)
    if not derived:
        return pd.DataFrame(), frozenset(), frozenset(invalid_syms)
    return pd.DataFrame(derived), frozenset(unpub_syms), frozenset(invalid_syms)


def _cn_all_stock_candidates(symbols: list[str], meta_by_sym: dict[str, dict[str, Any]]) -> list[str]:
    return [
        symbol for symbol in symbols
        if symbol.upper() not in _EXCLUDED_BREADTH_INDEX_CODES
        and is_cn_ordinary_equity(symbol, meta_by_sym.get(symbol, {}).get("board_type"))
    ]


def _build_cn_all_meta(
    store: DuckDBStore,
    symbols: list[str],
    universe_rosters: dict[str, list[str]],
    meta_by_sym: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    """Precompute cn_all candidates and survivor-bias-free lifecycle matching breadth_temperature.py 100%."""
    candidates = _cn_all_stock_candidates(universe_rosters.get("cn_all") or symbols, meta_by_sym)
    roster_traceable = bool(candidates)
    expected_count = _BREADTH_EXPECTED_COUNTS["cn_all"]

    lifecycle: dict[str, tuple[str | None, str | None]] = {}
    cand_set = set(candidates)
    for sym in candidates:
        m = meta_by_sym.get(sym)
        if m:
            ld = m.get("list_date")
            dd = m.get("delist_date")
            lifecycle[sym] = (
                (ld.isoformat()[:10] if hasattr(ld, "isoformat") else str(ld)[:10])
                if ld is not None and pd.notna(ld)
                else None,
                (dd.isoformat()[:10] if hasattr(dd, "isoformat") else str(dd)[:10])
                if dd is not None and pd.notna(dd)
                else None,
            )

    if store.has_table("universe_members") and candidates:
        u_rows = store.conn.execute(
            "SELECT symbol, CAST(list_date AS VARCHAR), CAST(delist_date AS VARCHAR) "
            "FROM universe_members WHERE lower(universe_id) = 'cn_all'"
        ).fetchall()
        for sym, ld, dd in u_rows:
            s = str(sym).strip()
            if s not in cand_set:
                continue
            prev_ld, prev_dd = lifecycle.get(s, (None, None))
            cur_ld = str(ld)[:10] if ld else prev_ld
            cur_dd = prev_dd or (str(dd)[:10] if dd else None)
            lifecycle[s] = (cur_ld, cur_dd)

    with_list = sum(1 for sym in candidates if lifecycle.get(sym, (None, None))[0])
    with_delist = sum(1 for sym in candidates if lifecycle.get(sym, (None, None))[1])
    is_pit = len(candidates) > 0 and (with_list / len(candidates)) >= 0.90 and with_delist >= 1
    return {
        "canonical": "cn_all",
        "candidates": candidates,
        "lifecycle": lifecycle,
        "is_pit": is_pit,
        "roster_traceable": roster_traceable,
        "expected_count": expected_count,
        "ordinary_equity_only": True,
    }


def _pit_quarterly_sql() -> str:
    return """
        WITH visible AS (
            SELECT *, max(report_date) OVER (
                PARTITION BY symbol ORDER BY notice_date RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS latest_report
            FROM fdb.fundamentals_quarterly
            WHERE market = ? AND notice_date >= report_date AND notice_date <= CAST(? AS DATE)
                  AND symbol IN (SELECT unnest(?::VARCHAR[]))
        )
        SELECT symbol, notice_date AS effective, report_date AS report_period_end,
               roe_pct AS roe_pit, gross_margin_pct AS gross_margin_pit,
               revenue_yoy_pct AS rev_yoy_pit, net_profit_yoy_pct AS profit_yoy_pit,
               ocf / CASE WHEN net_profit_parent > 0 THEN net_profit_parent END AS ocf_to_profit_pit,
               rd_expense / CASE WHEN revenue > 0 THEN revenue END * 100 AS rd_intensity_pit,
               (rd_expense IS NULL OR revenue IS NULL) AS rd_undisclosed,
               (ocf IS NULL OR net_profit_parent IS NULL) AS ocf_undisclosed
        FROM visible WHERE report_date = latest_report
        QUALIFY row_number() OVER (PARTITION BY symbol, notice_date ORDER BY
            CASE WHEN lower(period_type) = 'annual' THEN 0 ELSE 1 END, source_name, period_type) = 1
    """


def _pit_annual_sql(has_index: bool) -> str:
    filing = (
        """(SELECT min(i.filing_date) FROM fdb.annual_report_index i
            WHERE (i.symbol, i.market, i.fiscal_year, i.report_version) =
                  (a.symbol, a.market, a.fiscal_year, a.report_version)
              AND i.filing_date >= a.fiscal_year_end)"""
        if has_index
        else "NULL::DATE"
    )
    return f"""
        WITH dated AS (
            SELECT a.*, {filing} AS filed FROM fdb.fundamentals_annual a
            WHERE market = ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
        ), known AS (
            SELECT *, coalesce(filed, fiscal_year_end + 120) AS effective
            FROM dated WHERE filed IS NOT NULL OR NOT coalesce(restated_flag, false)
        ), visible AS (
            SELECT *, max(fiscal_year) OVER (PARTITION BY symbol ORDER BY effective
                RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS latest_year
            FROM known WHERE effective <= CAST(? AS DATE)
        ), annual AS (
            SELECT * FROM visible WHERE fiscal_year = latest_year
            QUALIFY row_number() OVER (PARTITION BY symbol, effective ORDER BY fiscal_year DESC,
                source_name, report_version) = 1
        )
        SELECT a.symbol, a.effective,
               coalesce(a.fiscal_year_end, make_date(a.fiscal_year, 12, 31)) AS report_period_end,
               a.filed IS NULL AS proxy_used, a.roe_pct AS roe_pit, a.gross_margin_pct AS gross_margin_pit,
               (a.revenue - prev.revenue) / CASE WHEN prev.revenue > 0 THEN prev.revenue END * 100 AS rev_yoy_pit,
               (a.net_profit_parent - prev.net_profit_parent) / nullif(abs(prev.net_profit_parent), 0) * 100 AS profit_yoy_pit,
               a.ocf / CASE WHEN a.net_profit_parent > 0 THEN a.net_profit_parent END AS ocf_to_profit_pit,
               coalesce(a.rd_intensity_pct, a.rd_expense / CASE WHEN a.revenue > 0 THEN a.revenue END * 100) AS rd_intensity_pit
        FROM annual a LEFT JOIN LATERAL (
            SELECT p.revenue, p.net_profit_parent FROM known p
            WHERE p.symbol = a.symbol AND p.fiscal_year = a.fiscal_year - 1 AND p.effective <= a.effective
            ORDER BY p.effective DESC, p.source_name, p.report_version LIMIT 1
        ) prev ON true
    """


def _merge_pit_events_monotonic(
    dates: list[str],
    symbols: list[str],
    annual_df: pd.DataFrame | None,
    quarterly_df: pd.DataFrame | None,
) -> tuple[dict[str, np.ndarray], np.ndarray, str | None]:
    """Merge annual & quarterly PIT fundamentals monotonically by `(effective_date, report_period_end)`.

    Guarantees:
    - An effective newer annual report is NEVER overwritten by an older quarterly report.
    - A delayed older annual report NEVER overwrites a newer quarterly report's period metrics,
      except backfilling an undisclosed `rd_intensity_pit`.
    - Undisclosed quarterly fields (e.g. `rd_expense IS NULL`) preserve the same-year or most
      recent effective annual value rather than wiping it to `NaN`, while explicitly disclosed
      loss/non-positive denominators (`net_profit_parent <= 0` or `revenue <= 0`) honestly emit `NaN`.
    """
    shape = (len(dates), len(symbols))
    output = {field: np.full(shape, np.nan, dtype=np.float64) for field in _PIT_FIELDS}
    proxy_used = np.zeros(shape, dtype=np.bool_)
    if not dates or not symbols:
        return output, proxy_used, None

    date_vals = np.array([str(d)[:10] for d in dates], dtype="datetime64[D]")
    order = np.argsort(date_vals, kind="stable")
    sorted_date_ints = date_vals[order].astype(np.int64)
    sym_to_col = {s: j for j, s in enumerate(symbols)}

    def _prep_events(df: pd.DataFrame | None, is_quarterly: bool):
        if df is None or df.empty:
            return None
        eff = pd.to_datetime(df["effective"]).to_numpy(dtype="datetime64[D]")
        per_col = "report_period_end" if "report_period_end" in df.columns else "effective"
        per = pd.to_datetime(df[per_col]).to_numpy(dtype="datetime64[D]")
        valid = (~np.isnat(eff)) & (~np.isnat(per))
        if not valid.any():
            return None
        if not valid.all():
            df = df.loc[valid].reset_index(drop=True)
            eff = eff[valid]
            per = per[valid]
        max_day = str(np.datetime_as_string(eff.max(), unit="D"))[:10]
        vals = np.column_stack(
            [df[name].to_numpy(dtype=np.float64, na_value=np.nan) for name in _PIT_FIELDS]
        )
        proxy = (
            df["proxy_used"].fillna(False).to_numpy(dtype=np.bool_)
            if (not is_quarterly and "proxy_used" in df.columns)
            else np.zeros(len(df), dtype=np.bool_)
        )
        rd_undisc = (
            df["rd_undisclosed"].fillna(False).to_numpy(dtype=np.bool_)
            if (is_quarterly and "rd_undisclosed" in df.columns)
            else np.zeros(len(df), dtype=np.bool_)
        )
        ocf_undisc = (
            df["ocf_undisclosed"].fillna(False).to_numpy(dtype=np.bool_)
            if (is_quarterly and "ocf_undisclosed" in df.columns)
            else np.zeros(len(df), dtype=np.bool_)
        )
        groups = df.groupby("symbol", sort=False).indices
        return (
            eff.astype(np.int64),
            per.astype(np.int64),
            vals,
            proxy,
            rd_undisc,
            ocf_undisc,
            groups,
            max_day,
        )

    ann = _prep_events(annual_df, is_quarterly=False)
    qtr = _prep_events(quarterly_df, is_quarterly=True)
    max_eff: str | None = None
    for part in (ann, qtr):
        if part is not None and (max_eff is None or part[7] > max_eff):
            max_eff = part[7]

    if ann is None and qtr is None:
        return output, proxy_used, max_eff

    ann_groups = ann[6] if ann is not None else {}
    qtr_groups = qtr[6] if qtr is not None else {}
    active_syms = set(ann_groups.keys()) | set(qtr_groups.keys())

    for sym in active_syms:
        col = sym_to_col.get(sym)
        if col is None:
            continue
        events: list[tuple[int, int, int, bool, tuple[float, ...], bool, bool]] = []
        if sym in ann_groups:
            eff_a, per_a, vals_a, proxy_a, _, _, _, _ = ann
            for idx_i in ann_groups[sym]:
                events.append(
                    (
                        int(eff_a[idx_i]),
                        int(per_a[idx_i]),
                        0,
                        bool(proxy_a[idx_i]),
                        tuple(float(x) for x in vals_a[idx_i]),
                        False,
                        False,
                    )
                )
        if sym in qtr_groups:
            eff_q, per_q, vals_q, _, rdu_q, ocfu_q, _, _ = qtr
            for idx_i in qtr_groups[sym]:
                events.append(
                    (
                        int(eff_q[idx_i]),
                        int(per_q[idx_i]),
                        1,
                        False,
                        tuple(float(x) for x in vals_q[idx_i]),
                        bool(rdu_q[idx_i]),
                        bool(ocfu_q[idx_i]),
                    )
                )
        if not events:
            continue
        events.sort(key=lambda e: (e[0], e[1], e[2]))

        cur_period: int | None = None
        cur_vals = [math.nan] * len(_PIT_FIELDS)
        proxy_fields = [False] * len(_PIT_FIELDS)
        last_annual_period: int | None = None
        last_annual_rd = math.nan
        last_annual_proxy = False
        cur_rd_undisclosed = True

        states_eff: list[int] = []
        states_vals: list[tuple[float, ...]] = []
        states_proxy: list[bool] = []

        for eff_d, per_d, is_q, is_proxy, vals_row, rd_undisc, ocf_undisc in events:
            if is_q == 0:
                if math.isfinite(vals_row[5]) and (last_annual_period is None or per_d >= last_annual_period):
                    last_annual_period = per_d
                    last_annual_rd = vals_row[5]
                    last_annual_proxy = is_proxy
                if cur_period is None or per_d > cur_period:
                    cur_period = per_d
                    cur_vals = list(vals_row)
                    proxy_fields = [is_proxy and math.isfinite(v) for v in vals_row]
                    cur_rd_undisclosed = not math.isfinite(vals_row[5])
                elif per_d == cur_period:
                    for k in range(len(_PIT_FIELDS)):
                        if math.isfinite(vals_row[k]):
                            cur_vals[k] = vals_row[k]
                            proxy_fields[k] = is_proxy
                    if math.isfinite(vals_row[5]):
                        cur_rd_undisclosed = False
                else:
                    # Older annual arriving after a newer quarterly report: never overwrite newer period metrics,
                    # only backfill undisclosed rd_intensity_pit when still missing.
                    if cur_rd_undisclosed and not math.isfinite(cur_vals[5]) and math.isfinite(last_annual_rd):
                        cur_vals[5] = last_annual_rd
                        proxy_fields[5] = last_annual_proxy
            else:
                if cur_period is not None and per_d < cur_period:
                    # Strict monotonic guard: older quarterly report never overwrites newer annual/quarterly report.
                    continue
                cur_period = per_d
                for k in range(4):
                    if math.isfinite(vals_row[k]):
                        cur_vals[k] = vals_row[k]
                        proxy_fields[k] = False
                # ocf_to_profit_pit (index 4): preserve when undisclosed, clear to NaN when profit <= 0 is disclosed
                if math.isfinite(vals_row[4]):
                    cur_vals[4] = vals_row[4]
                    proxy_fields[4] = False
                elif not ocf_undisc:
                    cur_vals[4] = math.nan
                    proxy_fields[4] = False
                # rd_intensity_pit (index 5): preserve latest annual when rd_expense/revenue undisclosed
                if math.isfinite(vals_row[5]):
                    cur_vals[5] = vals_row[5]
                    proxy_fields[5] = False
                    cur_rd_undisclosed = False
                elif rd_undisc:
                    cur_rd_undisclosed = True
                    if math.isfinite(last_annual_rd):
                        cur_vals[5] = last_annual_rd
                        proxy_fields[5] = last_annual_proxy
                else:
                    cur_vals[5] = math.nan
                    proxy_fields[5] = False
                    cur_rd_undisclosed = False

            snap_vals = tuple(cur_vals)
            snap_proxy = any(proxy_fields)
            if states_eff and states_eff[-1] == eff_d:
                states_vals[-1] = snap_vals
                states_proxy[-1] = snap_proxy
            else:
                states_eff.append(eff_d)
                states_vals.append(snap_vals)
                states_proxy.append(snap_proxy)

        if not states_eff:
            continue
        eff_arr = np.asarray(states_eff, dtype=np.int64)
        pos = np.searchsorted(eff_arr, sorted_date_ints, side="right") - 1
        has = pos >= 0
        if not has.any():
            continue
        rows = order[has]
        matched = pos[has]
        state_mat = np.asarray(states_vals, dtype=np.float64)
        state_proxy = np.asarray(states_proxy, dtype=np.bool_)
        for k, name in enumerate(_PIT_FIELDS):
            output[name][rows, col] = state_mat[matched, k]
        proxy_used[rows, col] = state_proxy[matched]

    return output, proxy_used, max_eff


def _build_pit_panels_from_fdb(
    store: DuckDBStore,
    all_dates: list[str],
    symbols: list[str],
    market: str,
    fundamentals_attached: bool,
) -> tuple[dict[str, np.ndarray], np.ndarray, str | None]:
    """Pre-align causal `(T, N)` float64 PIT matrices + `pit_proxy_used` matching `factor_engine._pit_panels` 100%."""
    shape = (len(all_dates), len(symbols))
    output = {field: np.full(shape, np.nan, dtype=np.float64) for field in _PIT_FIELDS}
    proxy_used = np.zeros(shape, dtype=np.bool_)
    if not fundamentals_attached or not all_dates or not symbols:
        return output, proxy_used, None

    end_bound = "9999-12-31"
    annual_df = (
        store.conn.execute(
            _pit_annual_sql(store.has_table("annual_report_index", "fdb")),
            [market, symbols, end_bound],
        ).fetchdf()
        if store.has_table("fundamentals_annual", "fdb")
        else None
    )
    quarterly_df = (
        store.conn.execute(
            _pit_quarterly_sql(),
            [market, end_bound, symbols],
        ).fetchdf()
        if store.has_table("fundamentals_quarterly", "fdb")
        else None
    )
    return _merge_pit_events_monotonic(all_dates, symbols, annual_df, quarterly_df)


def _merge_sector_observations(
    obs_by_sym: dict[str, list[tuple[str, int, bool, dict[str, str]]]],
) -> dict[str, list[tuple[str, dict[str, str]]]]:
    result: dict[str, list[tuple[str, dict[str, str]]]] = {}
    for symbol, observations in obs_by_sym.items():
        changes: list[tuple[str, dict[str, str]]] = []
        latest: dict[int, dict[str, str]] = {}
        preferred_member = False
        for day, priority, preferred, labels in sorted(observations, key=lambda ev: ev[:2]):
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
        if changes:
            result[symbol] = changes
    return result


def _build_sector_timeline_diffs(
    store: DuckDBStore,
    symbols: list[str],
    market: str,
    max_date: str,
    sector_timeline_empty: bool,
) -> tuple[dict[str, list[tuple[str, dict[str, str]]]], dict[str, dict[str, list[tuple[str, dict[str, str]]]]]]:
    """Precompute `query_symbol_sector_timeline(..., include_history=False)` base (`__none__`) + per-universe diffs."""
    if sector_timeline_empty or not symbols:
        return {}, {}

    ind_expr = "CASE WHEN upper(trim(industry)) NOT IN ('', 'UNKNOWN') THEN trim(industry) END"
    sec_expr = "CASE WHEN upper(trim(sector)) NOT IN ('', 'UNKNOWN') THEN trim(sector) END"

    val_obs_by_sym: dict[str, list[tuple[str, int, bool, dict[str, str]]]] = {}
    if store.has_table("daily_valuation"):
        v_rows = store.conn.execute(
            f"""WITH classified AS (
                SELECT symbol, trade_date::VARCHAR AS observed,
                       {ind_expr} AS industry, {ind_expr} AS sector
                FROM daily_valuation WHERE market = ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
            )
            SELECT symbol, observed, sector, industry FROM classified
            WHERE observed <= ? AND (sector IS NOT NULL OR industry IS NOT NULL)
            QUALIFY lag(industry) OVER (PARTITION BY symbol ORDER BY observed) IS DISTINCT FROM industry""",
            [market, symbols, max_date],
        ).fetchall()
        for sym, day, sec_v, ind_v in v_rows:
            labels = {k: v for k, v in (("sector", sec_v), ("industry", ind_v)) if v}
            val_obs_by_sym.setdefault(str(sym), []).append((str(day), 1, False, labels))

    snap_raw_by_sym: dict[str, list[tuple[str, str, dict[str, str]]]] = {}
    classified_uids: set[str] = set()
    if store.has_table("universe_member_snapshots"):
        s_rows = store.conn.execute(
            f"""WITH classified AS (
                SELECT symbol, snapshot_date::VARCHAR AS observed, coalesce(universe_id, '') AS roster,
                       {ind_expr} AS industry, {sec_expr} AS sector
                FROM universe_member_snapshots WHERE market = ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
            )
            SELECT symbol, observed, roster, sector, industry FROM classified
            WHERE observed <= ? AND (sector IS NOT NULL OR industry IS NOT NULL)""",
            [market, symbols, max_date],
        ).fetchall()
        for sym, day, roster, sec_v, ind_v in s_rows:
            r_str = str(roster)
            if r_str:
                classified_uids.add(r_str)
            labels = {k: v for k, v in (("sector", sec_v), ("industry", ind_v)) if v}
            snap_raw_by_sym.setdefault(str(sym), []).append((str(day), r_str, labels))

    mem_raw_by_sym: dict[str, list[tuple[str, str, dict[str, str]]]] = {}
    if store.has_table("universe_members"):
        m_rows = store.conn.execute(
            f"""WITH classified AS (
                SELECT symbol, coalesce(substr(nullif(trim(updated_at::VARCHAR), ''), 1, 10), '') AS observed,
                       coalesce(universe_id, '') AS roster,
                       {ind_expr} AS industry, {sec_expr} AS sector
                FROM universe_members WHERE market = ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
            )
            SELECT symbol, observed, roster, sector, industry FROM classified
            WHERE observed <= ? AND (sector IS NOT NULL OR industry IS NOT NULL)""",
            [market, symbols, max_date],
        ).fetchall()
        for sym, day, roster, sec_v, ind_v in m_rows:
            r_str = str(roster)
            if r_str:
                classified_uids.add(r_str)
            labels = {k: v for k, v in (("sector", sec_v), ("industry", ind_v)) if v}
            mem_raw_by_sym.setdefault(str(sym), []).append((str(day), r_str, labels))

    all_classified_syms = set(val_obs_by_sym) | set(snap_raw_by_sym) | set(mem_raw_by_sym)
    if not all_classified_syms:
        return {}, {}

    def _compile_for_uid(target_uid: str, subset_syms: set[str]) -> dict[str, list[tuple[str, dict[str, str]]]]:
        obs_map: dict[str, list[tuple[str, int, bool, dict[str, str]]]] = {}
        for sym in subset_syms:
            v_list = val_obs_by_sym.get(sym)
            if v_list:
                obs_map.setdefault(sym, []).extend(v_list)
            s_list = snap_raw_by_sym.get(sym)
            if s_list:
                best_by_day: dict[str, tuple[tuple[int, str], bool, dict[str, str]]] = {}
                for day, r_str, lbl in s_list:
                    pref = (r_str == target_uid) if target_uid else False
                    rk = (0 if pref else 1, r_str)
                    cur = best_by_day.get(day)
                    if cur is None or rk < cur[0]:
                        best_by_day[day] = (rk, pref, lbl)
                out_s = obs_map.setdefault(sym, [])
                for day, (_, pref, lbl) in best_by_day.items():
                    out_s.append((day, 0, pref, lbl))
            m_list = mem_raw_by_sym.get(sym)
            if m_list:
                best_by_day_m: dict[str, tuple[tuple[int, str], bool, dict[str, str]]] = {}
                for day, r_str, lbl in m_list:
                    pref = (r_str == target_uid) if target_uid else False
                    rk = (0 if pref else 1, r_str)
                    cur = best_by_day_m.get(day)
                    if cur is None or rk < cur[0]:
                        best_by_day_m[day] = (rk, pref, lbl)
                out_m = obs_map.setdefault(sym, [])
                for day, (_, pref, lbl) in best_by_day_m.items():
                    out_m.append((day, 2, pref, lbl))
        return _merge_sector_observations(obs_map)

    base_none = _compile_for_uid("", all_classified_syms)
    diffs_by_uid: dict[str, dict[str, list[tuple[str, dict[str, str]]]]] = {}
    if classified_uids:
        syms_by_uid: dict[str, set[str]] = {u: set() for u in classified_uids}
        for sym, s_list in snap_raw_by_sym.items():
            for _, r_str, _ in s_list:
                if r_str in syms_by_uid:
                    syms_by_uid[r_str].add(sym)
        for sym, m_list in mem_raw_by_sym.items():
            for _, r_str, _ in m_list:
                if r_str in syms_by_uid:
                    syms_by_uid[r_str].add(sym)
        for uid, u_syms in syms_by_uid.items():
            if not u_syms:
                continue
            sub_tl = _compile_for_uid(uid, u_syms)
            diff = {sym: ch for sym, ch in sub_tl.items() if base_none.get(sym) != ch}
            if diff:
                diffs_by_uid[uid.lower()] = diff
                if uid != uid.lower():
                    diffs_by_uid[uid] = diff
    return base_none, diffs_by_uid


def _build_universe_tables_and_masks(
    store: DuckDBStore,
    market: str,
    all_dates: list[str],
    symbol_to_idx: dict[str, int],
) -> tuple[dict[str, Any], dict[str, np.ndarray]]:
    """Extract universe intervals/snapshots/static/member_meta and build `(T, N)` bool bitmasks."""
    t_len = len(all_dates)
    n_syms = len(symbol_to_idx)
    date_arr = np.asarray(all_dates)

    intervals_by_uid: dict[str, list[tuple[str, str, str | None]]] = {}
    if store.has_table("universe_member_intervals"):
        i_rows = store.conn.execute(
            "SELECT universe_id, symbol, valid_from::VARCHAR, valid_to::VARCHAR "
            "FROM universe_member_intervals WHERE upper(market) = ? "
            "ORDER BY universe_id, symbol, valid_from",
            [market],
        ).fetchall()
        for uid, sym, vf, vt in i_rows:
            if uid and sym and vf:
                key = str(uid)
                entry = (str(sym), str(vf)[:10], str(vt)[:10] if vt else None)
                intervals_by_uid.setdefault(key, []).append(entry)
                if key.lower() != key:
                    intervals_by_uid.setdefault(key.lower(), []).append(entry)

    if market.upper() == "CN" and store.has_table("universe_members") and store.has_table("security_meta"):
        from .cn_universes import listed_periods
        for uid in ("cn_all", "cn_etf"):
            rows = listed_periods(store.conn, uid)
            intervals_by_uid[uid] = rows

    snapshots_by_uid: dict[str, list[tuple[str, list[str]]]] = {}
    snapshot_periods_by_uid: dict[str, list[tuple[str, str, str | None]]] = {}
    if store.has_table("universe_member_snapshots"):
        s_rows = store.conn.execute(
            "SELECT universe_id, snapshot_date::VARCHAR, symbol "
            "FROM universe_member_snapshots WHERE upper(market) = ? "
            "ORDER BY universe_id, snapshot_date, symbol",
            [market],
        ).fetchall()
        grouped_snaps: dict[str, dict[str, list[str]]] = {}
        for uid, sd, sym in s_rows:
            if uid and sd and sym:
                grouped_snaps.setdefault(str(uid), {}).setdefault(str(sd)[:10], []).append(str(sym))
        for uid, by_day in grouped_snaps.items():
            day_keys = sorted(by_day.keys())
            snap_list = [(d, by_day[d]) for d in day_keys]
            periods: list[tuple[str, str, str | None]] = []
            for idx_d, d in enumerate(day_keys):
                until = day_keys[idx_d + 1] if (idx_d + 1) < len(day_keys) else None
                for sym in by_day[d]:
                    periods.append((sym, d, until))
            snapshots_by_uid[uid] = snap_list
            snapshot_periods_by_uid[uid] = periods
            if uid.lower() != uid:
                snapshots_by_uid.setdefault(uid.lower(), snap_list)
                snapshot_periods_by_uid.setdefault(uid.lower(), periods)

    static_by_uid: dict[str, list[str]] = {}
    member_meta_by_uid: dict[str, dict[str, dict[str, Any]]] = {}
    if store.has_table("universe_members"):
        um_df = store.conn.execute(
            "SELECT * FROM universe_members WHERE upper(market) = ? ORDER BY universe_id, symbol",
            [market],
        ).fetchdf()
        if not um_df.empty:
            for rec in um_df.to_dict("records"):
                uid_raw = rec.get("universe_id")
                sym_raw = rec.get("symbol")
                if not uid_raw or not sym_raw:
                    continue
                uid_s = str(uid_raw)
                sym_s = str(sym_raw)
                static_by_uid.setdefault(uid_s, []).append(sym_s)
                cleaned = {
                    k: v
                    for k, v in _clean_meta_dict(rec).items()
                    if k not in ("sector", "industry")
                }
                member_meta_by_uid.setdefault(uid_s, {})[sym_s] = cleaned
                if uid_s.lower() != uid_s:
                    static_by_uid.setdefault(uid_s.lower(), []).append(sym_s)
                    member_meta_by_uid.setdefault(uid_s.lower(), {})[sym_s] = cleaned

    def _periods_to_bitmask(periods: list[tuple[str, str, str | None]]) -> np.ndarray:
        mask = np.zeros((t_len, n_syms), dtype=np.bool_)
        if not periods or t_len == 0 or n_syms == 0:
            return _freeze_array(mask)
        valid_p = [(symbol_to_idx.get(s, -1), since, until) for s, since, until in periods]
        valid_p = [item for item in valid_p if item[0] >= 0]
        if not valid_p:
            return _freeze_array(mask)
        cols = np.array([item[0] for item in valid_p], dtype=np.int32)
        sinces = np.array([item[1] for item in valid_p])
        firsts = np.searchsorted(date_arr, sinces, side="left")
        has_until = [item[2] is not None for item in valid_p]
        stops = np.full(len(valid_p), t_len, dtype=np.int64)
        if any(has_until):
            u_pos = [i for i, flag in enumerate(has_until) if flag]
            u_strs = np.array([valid_p[i][2] for i in u_pos])
            stops[u_pos] = np.searchsorted(date_arr, u_strs, side="left")
        for col_j, f_i, s_i in zip(cols.tolist(), firsts.tolist(), stops.tolist()):
            if f_i < s_i:
                mask[f_i:s_i, col_j] = True
        return _freeze_array(mask)

    masks_by_tag: dict[str, np.ndarray] = {}
    for uid, periods in intervals_by_uid.items():
        if uid == uid.lower():
            masks_by_tag[f"historical_intervals:{uid}"] = _periods_to_bitmask(periods)
    for uid, periods in snapshot_periods_by_uid.items():
        if uid == uid.lower():
            masks_by_tag[f"historical_snapshots:{uid}"] = _periods_to_bitmask(periods)

    raw_tables = {
        "intervals": {k: v for k, v in intervals_by_uid.items() if k == k.lower()},
        "snapshots": {k: v for k, v in snapshots_by_uid.items() if k == k.lower()},
        "snapshot_periods": {k: v for k, v in snapshot_periods_by_uid.items() if k == k.lower()},
        "static": {k: sorted(set(v)) for k, v in static_by_uid.items() if k == k.lower()},
        "member_meta": {k: v for k, v in member_meta_by_uid.items() if k == k.lower()},
    }
    return raw_tables, masks_by_tag


def _assemble_universe_membership_cache(
    raw_tables: dict[str, Any],
    masks_by_tag: dict[str, np.ndarray],
) -> dict[str, dict[str, Any]]:
    """Build O(1) lookup dictionary keyed by every known universe_id AND all UNIVERSE_SCOPE_ALIASES."""
    intervals = raw_tables.get("intervals") or {}
    snap_periods = raw_tables.get("snapshot_periods") or {}
    static = raw_tables.get("static") or {}
    member_meta = raw_tables.get("member_meta") or {}

    concrete_entries: dict[tuple[str, str], dict[str, Any]] = {}

    def _get_entry(mode: str, uid: str) -> dict[str, Any]:
        key = (mode, uid)
        hit = concrete_entries.get(key)
        if hit is not None:
            return hit
        if mode == "historical_intervals":
            raw_p = intervals[uid]
            periods = [(str(s), str(vf), (str(vt) if vt else None)) for s, vf, vt in raw_p]
            mmode: str | None = "historical_intervals"
            first_d: str | None = min((p[1] for p in periods), default=None)
            syms = {p[0] for p in periods}
            mask = masks_by_tag.get(f"historical_intervals:{uid}")
        elif mode == "historical_snapshots":
            raw_p = snap_periods[uid]
            periods = [(str(s), str(vf), (str(vt) if vt else None)) for s, vf, vt in raw_p]
            mmode = "dated_snapshots"
            first_d = min((p[1] for p in periods), default=None)
            syms = {p[0] for p in periods}
            mask = masks_by_tag.get(f"historical_snapshots:{uid}")
        else:
            periods = []
            mmode = None
            first_d = None
            syms = set(static.get(uid) or ())
            mask = None
        entry = {
            "resolved_id": uid,
            "roster_mode": mode,
            "membership_mode": mmode,
            "mask": mask,
            "bitmask": mask,
            "periods": periods,
            "first_snapshot_date": first_d,
            "roster_symbols": syms,
            "member_meta": member_meta.get(uid) or {},
        }
        concrete_entries[key] = entry
        return entry

    all_candidates: set[str] = set(intervals) | set(snap_periods) | set(static)
    for grp in _UNIVERSE_ALIAS_GROUPS:
        all_candidates.update(grp)

    cache: dict[str, dict[str, Any]] = {}
    for universe in sorted(all_candidates):
        aliases = next((grp for grp in _UNIVERSE_ALIAS_GROUPS if universe in grp), ())
        ids = list(dict.fromkeys([universe, *aliases]))
        resolved_entry: dict[str, Any] | None = None
        for mode, tbl in (
            ("historical_intervals", intervals),
            ("historical_snapshots", snap_periods),
            ("static_members", static),
        ):
            for uid in ids:
                if tbl.get(uid):
                    resolved_entry = _get_entry(mode, uid)
                    break
            if resolved_entry is not None:
                break
        if resolved_entry is not None:
            cache[universe] = resolved_entry
    return cache


class _LazyUniversePanelMetaDict(dict):
    """On-demand plain-dict cache of `{resolved_uid: {sym: merged_meta_dict}}`."""

    def __init__(self, fabric: "MarketFabric") -> None:
        super().__init__()
        self._fabric_ref = weakref.ref(fabric)
        self._lock = threading.RLock()

    def _build_uid(self, key: str) -> dict[str, dict[str, Any]]:
        fab = self._fabric_ref()
        if fab is None:
            return {}
        base_actions = fab.actions_merged_metadata
        uid = "" if key in ("__base__", "__none__", "") else key.lower()
        mem_meta = (fab._universe_raw_tables.get("member_meta") or {}).get(uid) if uid else None
        sec_tl = fab.get_sector_timeline(universe_id=uid or None) if not fab.sector_timeline_empty else {}
        if not mem_meta and not sec_tl:
            return base_actions
        out = dict(base_actions)
        special = set(mem_meta or ()) | set(sec_tl or ())
        raw_sec = fab.raw_security_meta
        acts = fab.actions
        for sym in special:
            d = dict(raw_sec.get(sym) or {})
            if mem_meta and sym in mem_meta:
                d.update(mem_meta[sym])
            if sec_tl and sym in sec_tl and sec_tl[sym]:
                d.update(sec_tl[sym][-1][1])
            if sym in acts:
                d["actions"] = acts[sym]
            out[sym] = d
        return out

    def get(self, key: Any, default: Any = None) -> Any:  # type: ignore[override]
        k = str(key or "__base__")
        if super().__contains__(k):
            return super().__getitem__(k)
        with self._lock:
            if super().__contains__(k):
                return super().__getitem__(k)
            built = self._build_uid(k)
            super().__setitem__(k, built)
            return built

    def __getitem__(self, key: Any) -> dict[str, dict[str, Any]]:
        return self.get(key)


class MarketFabric:
    """Immutable columnar tensor store for one market inside a DuckDB data_dir (RAM or OS `np.memmap`)."""

    def __init__(
        self,
        *,
        data_dir: str,
        market: str,
        dates: list[str],
        symbols: list[str],
        fields: dict[str, np.ndarray],
        sector_ids: np.ndarray,
        sector_vocab: list[str],
        industry_ids: np.ndarray,
        industry_vocab: list[str],
        metadata: dict[str, dict[str, Any]] | None = None,
        sources: tuple[str, ...],
        calendar_open_dates: list[str],
        db_sig: tuple[tuple[int, int] | None, tuple[int, int] | None],
        adj_sig: tuple[Any, ...],
        base_bar_count: int,
        base_bar_checksum: tuple[Any, ...] | None = None,
        epoch: int,
        trimmed_oldest: bool = False,
        affine_symbols: frozenset[str] = frozenset(),
        affine_factors_df: pd.DataFrame | None = None,
        actions: dict[str, dict[str, dict[str, Any]]] | None = None,
        has_published_factors: frozenset[str] = frozenset(),
        unpub_action_symbols: frozenset[str] = frozenset(),
        invalid_action_symbols: frozenset[str] = frozenset(),
        universe_rosters: dict[str, list[str]] | None = None,
        cn_all_meta: dict[str, Any] | None = None,
        has_pit_industry_table: bool = False,
        sector_timeline_empty: bool = False,
        has_universe_member_snapshots: bool = False,
        has_universe_member_intervals: bool = False,
        # Phase 4 extensions:
        row_has_bar: np.ndarray | None = None,
        sym_first_bar_idx: np.ndarray | None = None,
        sym_last_bar_idx: np.ndarray | None = None,
        all_known_symbols: frozenset[str] | None = None,
        first_adj_date_by_sym: dict[str, str] | None = None,
        max_action_date_by_sym: dict[str, str] | None = None,
        fundamentals_attached: bool = False,
        fdb_valuation_merged: bool = True,
        pit_panels: dict[str, np.ndarray] | None = None,
        pit_proxy_used: np.ndarray | None = None,
        max_pit_effective_date: str | None = None,
        val_industry_rows: np.ndarray | None = None,
        val_industry_cols: np.ndarray | None = None,
        val_industry_codes: np.ndarray | None = None,
        val_industry_vocab: list[str] | None = None,
        raw_security_meta: dict[str, dict[str, Any]] | None = None,
        universe_raw_tables: dict[str, Any] | None = None,
        universe_masks_by_tag: dict[str, np.ndarray] | None = None,
        sector_timeline_base: dict[str, list[tuple[str, dict[str, str]]]] | None = None,
        sector_timeline_diffs: dict[str, dict[str, list[tuple[str, dict[str, str]]]]] | None = None,
        mmap_backed: bool = False,
        mmap_bin_path: str | None = None,
        mmap_aux_path: str | None = None,
        _base_memmap: np.memmap | None = None,
        _aux_meta_bytes: bytes | None = None,
    ) -> None:
        self.data_dir = data_dir
        self.market = market
        self.dates = list(dates)
        self.symbols = list(symbols)
        self.symbol_to_idx: dict[str, int] = {s: i for i, s in enumerate(self.symbols)}
        self.date_to_idx: dict[str, int] = {d: i for i, d in enumerate(self.dates)}
        self.fields: dict[str, np.ndarray] = {k: _freeze_array(v) for k, v in fields.items()}
        self.sector_ids = _freeze_array(sector_ids)
        self.sector_vocab = list(sector_vocab)
        self.industry_ids = _freeze_array(industry_ids)
        self.industry_vocab = list(industry_vocab)
        self.sources = tuple(sources)
        self.calendar_open_dates = list(calendar_open_dates)
        self.db_sig = db_sig
        self._adj_sig = adj_sig
        self._base_bar_count = int(base_bar_count)
        self._base_bar_checksum = base_bar_checksum
        self.epoch = int(epoch)
        self.trimmed_oldest = bool(trimmed_oldest)
        self.affine_symbols = frozenset(affine_symbols)
        self.has_published_factors = frozenset(has_published_factors)
        self.unpub_action_symbols = frozenset(unpub_action_symbols)
        self.invalid_action_symbols = frozenset(invalid_action_symbols)
        self.universe_rosters: dict[str, list[str]] = universe_rosters if universe_rosters is not None else {}
        self.cn_all_meta: dict[str, Any] | None = cn_all_meta
        self.has_pit_industry_table = bool(has_pit_industry_table)
        self.sector_timeline_empty = bool(sector_timeline_empty)
        self.has_universe_member_snapshots = bool(has_universe_member_snapshots)
        self.has_universe_member_intervals = bool(has_universe_member_intervals)

        t_len = len(self.dates)
        n_syms = len(self.symbols)

        # Avoid scanning mmap tensors when row_has_bar is already persisted!
        if row_has_bar is not None:
            self.row_has_bar = _freeze_array(row_has_bar)
        elif "close" in self.fields and t_len > 0:
            row_active = (
                np.isfinite(self.fields["close"])
                | np.isfinite(self.fields["amount"])
                | self.fields["is_suspended"]
            ).any(axis=1)
            self.row_has_bar = _freeze_array(row_active.astype(np.bool_, copy=False))
        else:
            self.row_has_bar = _freeze_array(np.zeros(t_len, dtype=np.bool_))

        if sym_first_bar_idx is not None and sym_last_bar_idx is not None:
            self.sym_first_bar_idx = _freeze_array(sym_first_bar_idx)
            self.sym_last_bar_idx = _freeze_array(sym_last_bar_idx)
        elif "has_bar" in self.fields and t_len > 0 and n_syms > 0:
            hb = self.fields["has_bar"]
            any_b = hb.any(axis=0)
            first_b = np.where(any_b, np.argmax(hb, axis=0), -1).astype(np.int32)
            last_b = np.where(any_b, (t_len - 1) - np.argmax(hb[::-1], axis=0), -1).astype(np.int32)
            self.sym_first_bar_idx = _freeze_array(first_b)
            self.sym_last_bar_idx = _freeze_array(last_b)
        else:
            self.sym_first_bar_idx = _freeze_array(np.full(n_syms, -1, dtype=np.int32))
            self.sym_last_bar_idx = _freeze_array(np.full(n_syms, -1, dtype=np.int32))

        self.all_known_symbols: frozenset[str] = (
            frozenset(all_known_symbols) if all_known_symbols is not None else frozenset(self.symbols)
        )
        self.first_adj_date_by_sym: dict[str, str] = dict(first_adj_date_by_sym or {})
        self.max_action_date_by_sym: dict[str, str] = dict(max_action_date_by_sym or {})

        self.fundamentals_attached = bool(fundamentals_attached)
        self.fdb_valuation_merged = bool(fdb_valuation_merged)
        if pit_panels is not None:
            self.pit_panels: dict[str, np.ndarray] = {k: _freeze_array(v) for k, v in pit_panels.items()}
        else:
            self.pit_panels = {
                k: _freeze_array(np.full((t_len, n_syms), np.nan, dtype=np.float64)) for k in _PIT_FIELDS
            }
        self.pit_proxy_used: np.ndarray = (
            _freeze_array(pit_proxy_used)
            if pit_proxy_used is not None
            else _freeze_array(np.zeros((t_len, n_syms), dtype=np.bool_))
        )
        self._max_pit_effective_date = max_pit_effective_date

        self.val_industry_rows = _freeze_array(
            val_industry_rows if val_industry_rows is not None else np.empty(0, dtype=np.int32)
        )
        self.val_industry_cols = _freeze_array(
            val_industry_cols if val_industry_cols is not None else np.empty(0, dtype=np.int32)
        )
        self.val_industry_codes = _freeze_array(
            val_industry_codes if val_industry_codes is not None else np.empty(0, dtype=np.int32)
        )
        self.val_industry_vocab: list[str] = list(val_industry_vocab) if val_industry_vocab is not None else [""]

        # Lazy / eager aux metadata state
        self._aux_lock = threading.RLock()
        self._aux_meta_bytes: bytes | None = _aux_meta_bytes
        self._aux_loaded: bool = _aux_meta_bytes is None
        self._metadata: dict[str, dict[str, Any]] = metadata if metadata is not None else {}
        self._raw_security_meta: dict[str, dict[str, Any]] = (
            raw_security_meta
            if raw_security_meta is not None
            else {
                s: {k: v for k, v in m.items() if k not in ("sector", "industry", "actions")}
                for s, m in self._metadata.items()
            }
        )
        self._actions: dict[str, dict[str, dict[str, Any]]] = actions if actions is not None else {}
        self._affine_df_cached: pd.DataFrame | None = affine_factors_df
        self._affine_records: list[dict[str, Any]] | None = None
        self._universe_raw_tables: dict[str, Any] = universe_raw_tables or {
            "intervals": {},
            "snapshots": {},
            "snapshot_periods": {},
            "static": {k: list(v) for k, v in self.universe_rosters.items()},
            "member_meta": {},
        }
        self._universe_masks_by_tag: dict[str, np.ndarray] = {
            k: _freeze_array(v) for k, v in (universe_masks_by_tag or {}).items()
        }
        self._universe_membership_cache: dict[str, dict[str, Any]] | None = None
        self._sector_timeline_base: dict[str, list[tuple[str, dict[str, str]]]] = sector_timeline_base or {}
        self._sector_timeline_diffs: dict[str, dict[str, list[tuple[str, dict[str, str]]]]] = (
            sector_timeline_diffs or {}
        )
        self._sector_timeline_cache: dict[str, dict[str, list[tuple[str, dict[str, str]]]]] | None = None
        self._actions_merged_metadata: dict[str, dict[str, Any]] | None = None
        self._pre_class_meta_cache: dict[str, dict[str, dict[str, Any]]] = {}
        self._panel_meta_dict: _LazyUniversePanelMetaDict | None = None

        self.mmap_backed = bool(mmap_backed)
        self.mmap_bin_path = mmap_bin_path
        self.mmap_aux_path = mmap_aux_path
        self._base_memmap = _base_memmap

        self.created_at = time.time()
        self.last_access = self.created_at
        self.nbytes = int(
            sum(a.nbytes for a in self.fields.values() if k_is_core(k))
            for k in [0]  # dummy comprehension avoided below
        ) if False else int(
            sum(v.nbytes for k, v in self.fields.items() if k not in ("has_bar", "source_code"))
            + self.sector_ids.nbytes
            + self.industry_ids.nbytes
            + self.row_has_bar.nbytes
        )

    def _ensure_aux_loaded(self) -> None:
        if self._aux_loaded:
            return
        with self._aux_lock:
            if self._aux_loaded:
                return
            raw = self._aux_meta_bytes
            if raw is not None:
                parsed = _json_loads(raw)
                self._metadata = parsed.get("metadata") or {}
                self._raw_security_meta = parsed.get("raw_security_meta") or {}
                self._actions = parsed.get("actions") or {}
                self._affine_records = parsed.get("affine_records")
                self._universe_raw_tables = parsed.get("universe_raw_tables") or {}
                raw_tl_base = parsed.get("sector_timeline_base") or {}
                self._sector_timeline_base = {
                    sym: [(str(d), dict(lbl)) for d, lbl in ch] for sym, ch in raw_tl_base.items()
                }
                raw_tl_diffs = parsed.get("sector_timeline_diffs") or {}
                self._sector_timeline_diffs = {
                    uid: {sym: [(str(d), dict(lbl)) for d, lbl in ch] for sym, ch in dmap.items()}
                    for uid, dmap in raw_tl_diffs.items()
                }
                self._aux_meta_bytes = None
            self._aux_loaded = True

    @property
    def metadata(self) -> dict[str, dict[str, Any]]:
        self._ensure_aux_loaded()
        return self._metadata

    @property
    def raw_security_meta(self) -> dict[str, dict[str, Any]]:
        self._ensure_aux_loaded()
        return self._raw_security_meta

    @property
    def actions(self) -> dict[str, dict[str, dict[str, Any]]]:
        self._ensure_aux_loaded()
        return self._actions

    @property
    def _affine_factors_df(self) -> pd.DataFrame | None:
        self._ensure_aux_loaded()
        if self._affine_df_cached is None and self._affine_records:
            self._affine_df_cached = pd.DataFrame(self._affine_records)
        return self._affine_df_cached

    @property
    def actions_merged_metadata(self) -> dict[str, dict[str, Any]]:
        self._ensure_aux_loaded()
        if self._actions_merged_metadata is not None:
            return self._actions_merged_metadata
        with self._aux_lock:
            if self._actions_merged_metadata is None:
                merged: dict[str, dict[str, Any]] = {}
                acts = self._actions
                for sym, m in self._raw_security_meta.items():
                    ev = acts.get(sym)
                    merged[sym] = {**m, "actions": ev} if ev else m
                for sym, ev in acts.items():
                    if sym not in merged and ev:
                        merged[sym] = {"actions": ev}
                self._actions_merged_metadata = merged
            return self._actions_merged_metadata

    @property
    def panel_meta_by_universe(self) -> dict[str, dict[str, dict[str, Any]]]:
        self._ensure_aux_loaded()
        if self._panel_meta_dict is None:
            with self._aux_lock:
                if self._panel_meta_dict is None:
                    self._panel_meta_dict = _LazyUniversePanelMetaDict(self)
        return self._panel_meta_dict

    @property
    def universe_membership_cache(self) -> dict[str, dict[str, Any]]:
        self._ensure_aux_loaded()
        if self._universe_membership_cache is not None:
            return self._universe_membership_cache
        with self._aux_lock:
            if self._universe_membership_cache is None:
                self._universe_membership_cache = _assemble_universe_membership_cache(
                    self._universe_raw_tables, self._universe_masks_by_tag
                )
            return self._universe_membership_cache

    @property
    def sector_timeline_cache(self) -> dict[str, dict[str, list[tuple[str, dict[str, str]]]]]:
        self._ensure_aux_loaded()
        if self._sector_timeline_cache is not None:
            return self._sector_timeline_cache
        with self._aux_lock:
            if self._sector_timeline_cache is None:
                base = self._sector_timeline_base
                cache: dict[str, dict[str, list[tuple[str, dict[str, str]]]]] = {"__none__": base, "": base}
                for uid, diff in self._sector_timeline_diffs.items():
                    merged = dict(base)
                    merged.update(diff)
                    cache[uid] = merged
                    cache[uid.lower()] = merged
                self._sector_timeline_cache = cache
            return self._sector_timeline_cache

    def _detach_mmap_handles(self) -> Any:
        """Deterministically drop all `np.memmap` views without mutating live dicts in-place, returning `mmap.mmap`."""
        raw_mm = getattr(self._base_memmap, "_mmap", None) if self._base_memmap is not None else None
        empty_b = _freeze_array(np.empty((0, 0), dtype=np.bool_))
        empty_i = _freeze_array(np.empty(0, dtype=np.int32))
        self.fields = {}
        self.pit_panels = {}
        self.pit_proxy_used = empty_b
        self.sector_ids = empty_i
        self.industry_ids = empty_i
        self.row_has_bar = _freeze_array(np.empty(0, dtype=np.bool_))
        self.sym_first_bar_idx = empty_i
        self.sym_last_bar_idx = empty_i
        self.val_industry_rows = empty_i
        self.val_industry_cols = empty_i
        self.val_industry_codes = empty_i
        if self._universe_membership_cache is not None:
            for u_entry in self._universe_membership_cache.values():
                u_entry["mask"] = None
                u_entry["bitmask"] = None
        self._universe_masks_by_tag = {}
        self._universe_membership_cache = None
        self._panel_meta_dict = None
        self._aux_meta_bytes = None
        self._base_memmap = None
        self.mmap_backed = False
        return raw_mm

    @property
    def shape(self) -> tuple[int, int]:
        return len(self.dates), len(self.symbols)

    @property
    def min_trade_date(self) -> str | None:
        return self.dates[0] if self.dates else None

    @property
    def max_trade_date(self) -> str | None:
        return self.dates[-1] if self.dates else None

    def covers_range(self, start_date: str | None, end_date: str | None) -> bool:
        if not self.dates:
            return False
        if self.trimmed_oldest and start_date and str(start_date)[:10] < self.dates[0]:
            return False
        return True

    def touch(self) -> None:
        self.last_access = time.time()

    def market_bar_pool_1d(self, warm_start: str, end_date: str) -> set[str]:
        """Exact zero-DuckDB equivalent of `SELECT DISTINCT symbol FROM bars_daily WHERE market=? AND trade_date BETWEEN ? AND ?`."""
        self.touch()
        if not self.dates or not self.symbols:
            return set()
        lo = bisect_left(self.dates, str(warm_start)[:10])
        hi = bisect_right(self.dates, str(end_date)[:10])
        if lo >= hi:
            return set()
        f_idx = self.sym_first_bar_idx
        l_idx = self.sym_last_bar_idx
        in_bounds = (f_idx >= 0) & (f_idx < hi) & (l_idx >= lo)
        if not np.any(in_bounds):
            return set()
        # Any symbol whose first bar >= lo or last bar < hi MUST have at least one bar in [lo, hi)!
        definite = in_bounds & ((f_idx >= lo) | (l_idx < hi))
        hb = self.fields.get("has_bar")
        if hb is None:
            hb = np.isfinite(self.fields["close"])
        definite = definite | (in_bounds & hb[hi - 1])
        uncertain = np.flatnonzero(in_bounds & ~definite)
        if len(uncertain) > 0:
            definite[uncertain] = hb[lo:hi, uncertain].any(axis=0)
        return {self.symbols[int(j)] for j in np.flatnonzero(definite)}

    def resolve_constituent_roster(
        self,
        universe: str,
        start_date: str,
        end_date: str,
        *,
        frozen_scope: dict[str, Any] | None = None,
    ) -> tuple[set[str], str | None, str, list[tuple[str, str, str | None]]]:
        """Exact zero-DuckDB equivalent of `factor_engine._constituent_roster(store, universe, market, start, end)`."""
        self.touch()
        self._ensure_aux_loaded()
        u = str(universe or "").strip().lower()
        aliases = next((grp for grp in _UNIVERSE_ALIAS_GROUPS if u in grp), ())
        ids = list(dict.fromkeys([u, *aliases]))
        f_scope = frozen_scope or {}
        raw_frozen_mode = f_scope.get("constituentRosterMode") or f_scope.get("universeResolutionMode")
        frozen_mode = None if raw_frozen_mode == "subset_override" else raw_frozen_mode
        if f_scope.get("resolvedUniverseId"):
            ids = [str(f_scope["resolvedUniverseId"]).lower()]

        start_s = str(start_date)[:10]
        end_s = str(end_date)[:10]
        intervals = self._universe_raw_tables.get("intervals") or {}
        snapshots = self._universe_raw_tables.get("snapshots") or {}
        static = self._universe_raw_tables.get("static") or {}

        modes = ("historical_intervals", "historical_snapshots", "static_members")
        if self.market == "CN" and u in ("cn_all", "cn_etf") and not frozen_mode:
            modes = ("historical_intervals",)
        for mode in modes:
            if frozen_mode and frozen_mode != mode:
                continue
            for uid in ids:
                if mode == "historical_intervals":
                    raw_i = intervals.get(uid)
                    if not raw_i:
                        continue
                    rows = [(str(s), str(vf), (str(vt) if vt else None)) for s, vf, vt in raw_i]
                elif mode == "historical_snapshots":
                    snap_list = snapshots.get(uid)
                    if not snap_list:
                        continue
                    vis_snaps = [(str(sd), syms) for sd, syms in snap_list if str(sd) <= end_s]
                    if not vis_snaps:
                        continue
                    extra_dates = [str(d)[:10] for d in (f_scope.get("constituentSnapshotDates") or ()) if str(d)[:10] <= end_s]
                    all_snap_dates = sorted({sd for sd, _ in vis_snaps} | set(extra_dates))
                    next_map = {
                        all_snap_dates[k]: (all_snap_dates[k + 1] if (k + 1) < len(all_snap_dates) else None)
                        for k in range(len(all_snap_dates))
                    }
                    rows = []
                    for sd, syms in vis_snaps:
                        until = next_map[sd]
                        for s in syms:
                            rows.append((str(s), sd, until))
                else:
                    st_syms = static.get(uid)
                    if not st_syms:
                        continue
                    rows = [(str(s), "", None) for s in st_syms]

                if rows:
                    active = {
                        s
                        for s, since, until in rows
                        if (not since or since <= end_s) and (not until or until > start_s)
                    }
                    return active, mode, uid, (rows if mode != "static_members" else [])
        return set(), frozen_mode or (modes[0] if len(modes) == 1 else None), u, []

    def get_sector_timeline(
        self,
        symbols: list[str] | set[str] | tuple[str, ...] | None = None,
        *,
        universe_id: str | None = None,
        end_date: str | None = None,
    ) -> dict[str, list[tuple[str, dict[str, str]]]]:
        """Exact zero-DuckDB equivalent of `store.query_symbol_sector_timeline(..., include_history=False)`."""
        self.touch()
        if self.sector_timeline_empty:
            return {}
        uid_key = str(universe_id or "").strip().lower()
        cache = self.sector_timeline_cache
        full_map = cache.get(uid_key)
        if full_map is None:
            full_map = cache["__none__"]
        if not full_map:
            return {}
        cutoff = str(end_date)[:10] if end_date else None
        need_cutoff = cutoff is not None and self.max_trade_date is not None and cutoff < self.max_trade_date
        if symbols is None and not need_cutoff:
            return full_map
        target_iter = full_map.keys() if symbols is None else symbols
        out: dict[str, list[tuple[str, dict[str, str]]]] = {}
        for sym in target_iter:
            ch = full_map.get(sym)
            if not ch:
                continue
            if need_cutoff:
                filtered = [item for item in ch if item[0] <= cutoff]  # type: ignore[operator]
                if filtered:
                    out[sym] = filtered
            else:
                out[sym] = ch
        return out

    def slice_val_industry_panel(
        self,
        lo: int,
        hi: int,
        symbols: list[str] | None = None,
    ) -> np.ndarray | None:
        """Return `(hi - lo, len(symbols))` object array of `daily_valuation.industry` (or `None` if empty in window)."""
        self.touch()
        if len(self.val_industry_rows) == 0 or lo >= hi:
            return None
        k0 = int(np.searchsorted(self.val_industry_rows, lo, side="left"))
        k1 = int(np.searchsorted(self.val_industry_rows, hi, side="left"))
        if k0 >= k1:
            return None
        sub_r = self.val_industry_rows[k0:k1] - lo
        sub_c = self.val_industry_cols[k0:k1]
        sub_v = self.val_industry_codes[k0:k1]
        vocab_arr = np.asarray(self.val_industry_vocab, dtype=object)

        is_full = symbols is None or (symbols is self.symbols) or (len(symbols) == len(self.symbols) and symbols == self.symbols)
        if is_full:
            out = np.full((hi - lo, len(self.symbols)), None, dtype=object)
            out[sub_r, sub_c] = vocab_arr[sub_v]
            return out

        assert symbols is not None
        remap = np.full(len(self.symbols), -1, dtype=np.int32)
        for dst_j, sym in enumerate(symbols):
            src_j = self.symbol_to_idx.get(sym, -1)
            if src_j >= 0:
                remap[src_j] = dst_j
        mapped_c = remap[sub_c]
        keep = mapped_c >= 0
        if not np.any(keep):
            return None
        out = np.full((hi - lo, len(symbols)), None, dtype=object)
        out[sub_r[keep], mapped_c[keep]] = vocab_arr[sub_v[keep]]
        return out

    def get_pre_classification_meta(
        self,
        symbols: list[str],
        resolved_universe_id: str | None = None,
    ) -> dict[str, dict[str, Any]]:
        """Return shared plain-dict `{sym: raw_security_meta + non-sector member_meta}` (pre-timeline/actions)."""
        self._ensure_aux_loaded()
        uid = str(resolved_universe_id or "").strip().lower()
        cached_u = self._pre_class_meta_cache.get(uid)
        if cached_u is None:
            with self._aux_lock:
                cached_u = self._pre_class_meta_cache.get(uid)
                if cached_u is None:
                    base = dict(self._raw_security_meta)
                    mem_m = (self._universe_raw_tables.get("member_meta") or {}).get(uid) if uid else None
                    if mem_m:
                        for sym, extra in mem_m.items():
                            if extra:
                                base[sym] = {**(base.get(sym) or {}), **extra}
                    cached_u = base
                    self._pre_class_meta_cache[uid] = cached_u
        empty: dict[str, Any] = {}
        return {s: cached_u.get(s, empty) for s in symbols}

    def close_price_basis_on(self, trade_date: str, symbols: list[str]) -> dict[str, str]:
        """Return `{symbol: closePriceBasis}` for symbols with a bar on `trade_date` (`for_screen=True`)."""
        r = self.date_to_idx.get(str(trade_date)[:10], -1)
        src_codes = self.fields.get("source_code")
        if r < 0 or src_codes is None or not self.sources:
            return {}
        row_codes = src_codes[r]
        out: dict[str, str] = {}
        for sym in symbols:
            cj = self.symbol_to_idx.get(sym, -1)
            if cj >= 0:
                code = int(row_codes[cj])
                if code > 0 and code <= len(self.sources):
                    basis = close_price_basis(self.sources[code - 1], sym)
                    if basis:
                        out[sym] = basis
        return out

    def slice_actions(
        self,
        symbols: list[str] | set[str] | tuple[str, ...],
        end_date: str | None = None,
    ) -> dict[str, dict[str, dict[str, Any]]]:
        """Return `{sym: {day: action}}` for requested symbols with `day <= end_date` (zero DuckDB I/O)."""
        self.touch()
        acts = self.actions
        if not acts or not symbols:
            return {}
        cutoff = str(end_date)[:10] if end_date else None
        out: dict[str, dict[str, dict[str, Any]]] = {}
        for sym in symbols:
            evs = acts.get(sym)
            if not evs:
                continue
            if cutoff is None or self.max_action_date_by_sym.get(sym, "") <= cutoff:
                out[sym] = evs
            else:
                filtered = {d: act for d, act in evs.items() if d <= cutoff}
                if filtered:
                    out[sym] = filtered
        return out

    def get_breadth_pool_meta(self, pool_id: str) -> dict[str, Any] | None:
        """Return cached pool roster/lifecycle/calendar metadata for live (`as_of_date=None`) breadth queries."""
        self.touch()
        raw = str(pool_id or "").strip().lower()
        canonical = _BREADTH_POOL_ALIASES.get(raw, raw)
        if not canonical:
            return None
        if canonical == "cn_all" and self.market == "CN" and self.cn_all_meta is not None:
            # Older persisted panels may have been built with ETF rows in the stock roster.
            if not self.cn_all_meta.get("ordinary_equity_only"):
                candidates = _cn_all_stock_candidates(self.cn_all_meta["candidates"], self.metadata)
                lifecycle = self.cn_all_meta["lifecycle"]
                with_list = sum(1 for symbol in candidates if lifecycle.get(symbol, (None, None))[0])
                with_delist = any(lifecycle.get(symbol, (None, None))[1] for symbol in candidates)
                self.cn_all_meta = {
                    **self.cn_all_meta,
                    "candidates": candidates,
                    "roster_traceable": bool(candidates),
                    "is_pit": bool(candidates and with_list / len(candidates) >= 0.90 and with_delist),
                    "ordinary_equity_only": True,
                }
            return {
                **self.cn_all_meta,
                "calendar_open_dates": self.calendar_open_dates,
            }
        expected = _BREADTH_EXPECTED_COUNTS.get(canonical, 0)
        candidates_ids = _BREADTH_POOL_UNIVERSE_CANDIDATES.get(canonical, (canonical, raw))
        for uid in candidates_ids:
            if not uid:
                continue
            roster = self.universe_rosters.get(uid.lower())
            if roster:
                syms = [s for s in roster if s.upper() not in _EXCLUDED_BREADTH_INDEX_CODES]
                if syms:
                    min_roster = _BREADTH_MIN_ROSTER_COUNTS.get(canonical, 0)
                    if min_roster > 0 and len(syms) < min_roster:
                        return {
                            "canonical": canonical,
                            "candidates": [],
                            "expected_count": min_roster,
                            "roster_traceable": False,
                            "lifecycle": {},
                            "is_pit": False,
                            "calendar_open_dates": self.calendar_open_dates,
                        }
                    exp = (
                        len(syms)
                        if expected <= 0
                        else (max(expected, len(syms)) if canonical != "cn_all" else expected)
                    )
                    return {
                        "canonical": canonical,
                        "candidates": syms,
                        "expected_count": exp,
                        "roster_traceable": True,
                        "lifecycle": {},
                        "is_pit": False,
                        "calendar_open_dates": self.calendar_open_dates,
                    }
        return None

    def slice_arrays(
        self,
        symbols: list[str],
        start_date: str | None = None,
        end_date: str | None = None,
        *,
        adjust: str = "hfq",
        fields: tuple[str, ...] | list[str] | None = None,
        zero_copy_views: bool = False,
        include_metadata: bool = True,
    ) -> dict[str, Any]:
        """Return sliced `(T_sub, N_sub)` arrays, pre-scaled signal_* matrices, and sliced actions."""
        if adjust not in {"qfq", "hfq", "none"}:
            raise ValueError("adjust must be qfq, hfq or none")
        self.touch()
        req_syms = list(symbols)
        if not self.dates or not req_syms:
            return {
                "dates": [],
                "symbols": req_syms,
                "fields": {},
                "sector_ids": np.zeros(len(req_syms), dtype=np.int32),
                "sector_vocab": list(self.sector_vocab),
                "industry_ids": np.zeros(len(req_syms), dtype=np.int32),
                "industry_vocab": list(self.industry_vocab),
                "metadata": {s: dict(self.metadata.get(s, {})) for s in req_syms} if include_metadata else {},
                "actions": {},
                "sources": self.sources,
                "epoch": self.epoch,
            }

        lo = bisect_left(self.dates, str(start_date)[:10]) if start_date else 0
        hi = bisect_right(self.dates, str(end_date)[:10]) if end_date else len(self.dates)
        sub_dates = self.dates[lo:hi]
        t_len = len(sub_dates)
        n_len = len(req_syms)

        is_full_axis = (req_syms is self.symbols) or (n_len == len(self.symbols) and req_syms == self.symbols)
        if is_full_axis:
            col_idx = None
            all_present = True
            present_pos = None
            present_cols = None
        else:
            col_idx = np.array([self.symbol_to_idx.get(s, -1) for s in req_syms], dtype=np.int64)
            present = col_idx >= 0
            all_present = bool(np.all(present))
            present_pos = np.flatnonzero(present) if not all_present else None
            present_cols = col_idx[present] if not all_present else col_idx

        wanted_fields = tuple(fields) if fields is not None else tuple(self.fields.keys())
        out_fields: dict[str, np.ndarray] = {}

        def _gather(name: str, default_val: Any = np.nan) -> np.ndarray:
            src = self.fields.get(name)
            if src is None:
                return np.full((t_len, n_len), default_val, dtype=np.float64)
            window = src[lo:hi]
            if is_full_axis:
                return window if zero_copy_views else np.ascontiguousarray(window)
            if all_present:
                return np.ascontiguousarray(window[:, col_idx])
            if src.dtype == np.bool_:
                buf = np.full((t_len, n_len), bool(default_val), dtype=np.bool_)
            else:
                buf = np.full((t_len, n_len), default_val, dtype=src.dtype)
            if present_cols is not None and len(present_cols) > 0:
                buf[:, present_pos] = window[:, present_cols]
            return buf

        for fname in wanted_fields:
            if fname in self.fields:
                dt = self.fields[fname].dtype
                default: Any = (
                    False
                    if dt == np.bool_
                    else (
                        0
                        if np.issubdtype(dt, np.integer)
                        else (1.0 if fname in ("hfq_factor", "qfq_factor", "share_factor") else np.nan)
                    )
                )
                out_fields[fname] = _gather(fname, default)

        # Compute signal_* scaled matrices directly from cached factors (zero merge_asof).
        scale_key = f"{adjust}_factor" if adjust in ("hfq", "qfq") else None
        scale_mat = None
        if scale_key is not None:
            scale_mat = out_fields.get(scale_key)
            if scale_mat is None:
                scale_mat = _gather(scale_key, 1.0)
        for pfield in _PRICE_FIELDS:
            if pfield in out_fields:
                base_arr = out_fields[pfield]
                if scale_mat is not None:
                    out_fields["signal_" + pfield] = np.ascontiguousarray(
                        base_arr.astype(np.float64, copy=False) * scale_mat.astype(np.float64, copy=False)
                    )
                else:
                    out_fields["signal_" + pfield] = (
                        base_arr if zero_copy_views else base_arr.astype(np.float64, copy=True)
                    )

        # Handle rare affine ETF symbols if any appear in requested slice (strictly causal up to end_date)
        if adjust != "none" and self.affine_symbols and self._affine_factors_df is not None:
            hit_aff = [i for i, s in enumerate(req_syms) if s in self.affine_symbols]
            if hit_aff and t_len > 0:
                from .etf_adjust import affine_coefficients

                aff_df = self._affine_factors_df
                sub_dates_arr = np.array(sub_dates, dtype=str)
                cutoff_s = str(end_date)[:10] if end_date else None
                src_code_mat = self.fields.get("source_code")
                pre_adj_codes: set[int] = set()
                if src_code_mat is not None and self.sources:
                    for idx_src, sname in enumerate(self.sources, 1):
                        if sname in _PRE_ADJ_SET and sname != "baostock_raw":
                            pre_adj_codes.add(idx_src)
                for j in hit_aff:
                    sym = req_syms[j]
                    grp_all = aff_df[aff_df["symbol"] == sym]
                    if grp_all.empty:
                        continue
                    if cutoff_s is not None:
                        td_all = grp_all["trade_date"].astype(str).str[:10]
                        truncated = bool((td_all > cutoff_s).any())
                        grp = grp_all[td_all <= cutoff_s]
                    else:
                        truncated = False
                        grp = grp_all
                    cj_sym = self.symbol_to_idx.get(sym, -1)
                    if pre_adj_codes and src_code_mat is not None and cj_sym >= 0:
                        sc_col = src_code_mat[lo:hi, cj_sym]
                        raw_col_mask = ~np.isin(sc_col, list(pre_adj_codes))
                    else:
                        raw_col_mask = None
                    if grp.empty:
                        for pfield in _PRICE_FIELDS:
                            sig_key = "signal_" + pfield
                            if pfield in out_fields and sig_key in out_fields:
                                if not out_fields[sig_key].flags.writeable:
                                    out_fields[sig_key] = out_fields[sig_key].copy()
                                raw_col = out_fields[pfield][:, j].astype(np.float64, copy=False)
                                out_fields[sig_key][:, j] = (
                                    np.where(raw_col_mask, np.nan, raw_col) if raw_col_mask is not None else np.nan
                                )
                        continue
                    if adjust == "qfq" and truncated:
                        # Re-anchor QFQ causally from hfq (or single-mode affine events <= end_date) at levels[-1]
                        # so post-end_date ETF cash distributions NEVER leak into historical QFQ prices or returns!
                        hfq_sub = grp[grp["factor_mode"] == "hfq"]
                        series = hfq_sub if not hfq_sub.empty else grp[grp["factor_mode"] == "qfq"]
                        if series.empty:
                            series = grp
                        convert = True
                    else:
                        series = grp[grp["factor_mode"] == adjust]
                        convert = series.empty
                        if convert:
                            series = grp
                    series = series.sort_values("trade_date")
                    levels = np.array([affine_coefficients(r) for r in series.to_dict("records")], dtype=np.float64)
                    if convert:
                        anchor_a, anchor_b = levels[-1 if adjust == "qfq" else 0].copy()
                        levels[:, 0] /= anchor_a
                        levels[:, 1] = (levels[:, 1] - anchor_b) / anchor_a
                    ev_dates = series["trade_date"].astype(str).str[:10].to_numpy()
                    pos = np.searchsorted(ev_dates, sub_dates_arr, side="right") - 1
                    a_vec = levels[np.clip(pos, 0, len(levels) - 1), 0]
                    b_vec = levels[np.clip(pos, 0, len(levels) - 1), 1]
                    for pfield in _PRICE_FIELDS:
                        sig_key = "signal_" + pfield
                        if pfield in out_fields and sig_key in out_fields:
                            if not out_fields[sig_key].flags.writeable:
                                out_fields[sig_key] = out_fields[sig_key].copy()
                            raw_col = out_fields[pfield][:, j].astype(np.float64, copy=False)
                            adj_col = np.where(pos >= 0, raw_col * a_vec + b_vec, np.nan)
                            out_fields[sig_key][:, j] = (
                                np.where(raw_col_mask, adj_col, raw_col) if raw_col_mask is not None else adj_col
                            )

        if is_full_axis:
            sec_ids = self.sector_ids if zero_copy_views else self.sector_ids.copy()
            ind_ids = self.industry_ids if zero_copy_views else self.industry_ids.copy()
        elif all_present:
            sec_ids = self.sector_ids[col_idx].copy()
            ind_ids = self.industry_ids[col_idx].copy()
        else:
            sec_ids = np.zeros(n_len, dtype=np.int32)
            ind_ids = np.zeros(n_len, dtype=np.int32)
            if present_cols is not None and len(present_cols) > 0:
                sec_ids[present_pos] = self.sector_ids[present_cols]
                ind_ids[present_pos] = self.industry_ids[present_cols]

        return {
            "dates": sub_dates,
            "symbols": req_syms,
            "lo": lo,
            "hi": hi,
            "fields": out_fields,
            "sector_ids": sec_ids,
            "sector_vocab": list(self.sector_vocab),
            "industry_ids": ind_ids,
            "industry_vocab": list(self.industry_vocab),
            "metadata": (
                {s: dict(self.metadata.get(s, {})) for s in req_syms}
                if include_metadata and not zero_copy_views
                else ({s: self.metadata.get(s, {}) for s in req_syms} if include_metadata else {})
            ),
            "actions": self.slice_actions(req_syms, end_date),
            "sources": self.sources,
            "epoch": self.epoch,
        }

    def slice_breadth_panel(
        self,
        symbols: list[str],
        start_date: str,
        end_date: str,
        *,
        zero_copy: bool = False,
    ) -> dict[str, Any]:
        """Fast breadth/stress/intraday slice (`< 1 ms` in zero_copy mode, zero DuckDB I/O)."""
        self.touch()
        req_syms = list(symbols)
        if not self.dates or not req_syms:
            empty_f = np.empty((0, len(req_syms)), dtype=np.float64)
            empty_b = np.empty((0, len(req_syms)), dtype=np.bool_)
            base = {
                "dates": [],
                "symbols": req_syms,
                "hfq_close": empty_f,
                "raw_close": empty_f,
                "amount": empty_f,
                "is_suspended": empty_b,
                "is_raw_hfq": empty_b,
                "epoch": self.epoch,
            }
            if zero_copy:
                base.update(
                    lo=0,
                    hi=0,
                    is_full_axis=False,
                    col_idx=np.full(len(req_syms), -1, dtype=np.int64),
                    hfq_factor=empty_f,
                    has_hfq_factor=empty_b,
                )
            return base

        lo = bisect_left(self.dates, str(start_date)[:10])
        hi = bisect_right(self.dates, str(end_date)[:10])
        sub_dates = self.dates[lo:hi]
        t_len = len(sub_dates)
        n_len = len(req_syms)

        is_full_axis = (req_syms is self.symbols) or (n_len == len(self.symbols) and req_syms == self.symbols)
        if zero_copy:
            col_idx = (
                None if is_full_axis else np.array([self.symbol_to_idx.get(s, -1) for s in req_syms], dtype=np.int64)
            )
            return {
                "dates": sub_dates,
                "symbols": req_syms,
                "lo": lo,
                "hi": hi,
                "is_full_axis": is_full_axis,
                "col_idx": col_idx,
                "raw_close": self.fields["close"][lo:hi],
                "hfq_factor": self.fields["hfq_factor"][lo:hi],
                "has_hfq_factor": self.fields["has_hfq_factor"][lo:hi],
                "amount": self.fields["amount"][lo:hi],
                "is_suspended": self.fields["is_suspended"][lo:hi],
                "is_raw_hfq": self.fields["is_raw_hfq"][lo:hi],
                "epoch": self.epoch,
            }

        if is_full_axis:
            raw_close = self.fields["close"][lo:hi]
            hfq_factor = self.fields["hfq_factor"][lo:hi]
            has_hfq = self.fields["has_hfq_factor"][lo:hi]
            amount = self.fields["amount"][lo:hi]
            is_suspended = self.fields["is_suspended"][lo:hi]
            is_raw_hfq = self.fields["is_raw_hfq"][lo:hi]
        else:
            col_idx = np.array([self.symbol_to_idx.get(s, -1) for s in req_syms], dtype=np.int64)
            present = col_idx >= 0
            all_present = bool(np.all(present))
            present_pos = np.flatnonzero(present) if not all_present else None
            present_cols = col_idx[present] if not all_present else col_idx

            def _g(name: str, fill: Any, dtype: Any) -> np.ndarray:
                src = self.fields[name][lo:hi]
                if all_present:
                    return np.ascontiguousarray(src[:, col_idx], dtype=dtype)
                buf = np.full((t_len, n_len), fill, dtype=dtype)
                if len(present_cols) > 0:
                    buf[:, present_pos] = src[:, present_cols]
                return buf

            raw_close = _g("close", np.nan, np.float64)
            hfq_factor = _g("hfq_factor", np.nan, np.float64)
            has_hfq = _g("has_hfq_factor", False, np.bool_)
            amount = _g("amount", np.nan, np.float64)
            is_suspended = _g("is_suspended", False, np.bool_)
            is_raw_hfq = _g("is_raw_hfq", False, np.bool_)

        hfq_close = np.where(
            is_raw_hfq,
            np.where(has_hfq & np.isfinite(hfq_factor) & (hfq_factor > 0.0), raw_close * hfq_factor, np.nan),
            raw_close,
        )
        return {
            "dates": sub_dates,
            "symbols": req_syms,
            "hfq_close": np.ascontiguousarray(hfq_close, dtype=np.float64),
            "raw_close": raw_close,
            "amount": amount,
            "is_suspended": is_suspended,
            "is_raw_hfq": is_raw_hfq,
            "epoch": self.epoch,
        }


def _resolve_mmap_cache_dir(data_dir: str, market: str) -> Path | None:
    if os.environ.get("SRW_DISABLE_FABRIC_MMAP") == "1":
        return None
    mkt = market.upper()
    override = (os.environ.get("SRW_FABRIC_CACHE_DIR") or "").strip()
    if override:
        norm = str(Path(data_dir).expanduser().resolve()).lower()
        tag = hashlib.sha1(norm.encode("utf-8")).hexdigest()[:12]
        return Path(override).expanduser().resolve() / f".fabric_mmap_v2_{mkt}_{tag}"
    db_path = resolve_duckdb_path(data_dir, create_dir=False)
    return db_path.parent / f".fabric_mmap_v2_{mkt}"


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    tmp = path.with_name(f"{path.name}.tmp_{os.getpid()}_{threading.get_ident()}")
    try:
        tmp.write_bytes(data)
        os.replace(tmp, path)
    except BaseException:
        with suppress(OSError):
            tmp.unlink()
        raise


def _cleanup_old_mmap_generations(cache_dir: Path, keep_names: set[str]) -> None:
    with suppress(OSError):
        for child in cache_dir.iterdir():
            if child.name in keep_names or child.name == "manifest.json":
                continue
            if child.name.startswith(("tensors_", "aux_")) or ".tmp_" in child.name:
                with suppress(OSError):
                    child.unlink()


def _persist_and_mmap_fabric(
    fabric: MarketFabric,
    *,
    cap_bytes: int,
    reuse_existing_files_only_manifest: bool = False,
    defer_cleanup: bool = False,
) -> MarketFabric:
    """Persist `fabric` to `.fabric_mmap_v2_<market>/` and swap its arrays to OS-shared `np.memmap` views."""
    cache_dir = _resolve_mmap_cache_dir(fabric.data_dir, fabric.market)
    if cache_dir is None:
        return fabric

    try:
        cache_dir.mkdir(parents=True, exist_ok=True)
    except OSError:
        return fabric

    manifest_path = cache_dir / "manifest.json"

    # Fast manifest-only signature bump when DB mtime changed from unrelated tables/markets
    if (
        reuse_existing_files_only_manifest
        and fabric.mmap_backed
        and fabric.mmap_bin_path
        and fabric.mmap_aux_path
        and manifest_path.is_file()
    ):
        try:
            old_m = _json_loads(manifest_path.read_bytes())
            bin_p = Path(fabric.mmap_bin_path)
            aux_p = Path(fabric.mmap_aux_path)
            if (
                old_m.get("bin_file") == bin_p.name
                and old_m.get("aux_file") == aux_p.name
                and bin_p.is_file()
                and aux_p.is_file()
            ):
                old_m["db_sig"] = [
                    list(fabric.db_sig[0]) if fabric.db_sig[0] is not None else None,
                    list(fabric.db_sig[1]) if fabric.db_sig[1] is not None else None,
                ]
                old_m["adj_sig"] = list(fabric._adj_sig)
                old_m["base_bar_count"] = fabric._base_bar_count
                old_m["base_bar_checksum"] = (
                    list(fabric._base_bar_checksum) if fabric._base_bar_checksum is not None else None
                )
                _atomic_write_bytes(manifest_path, _json_dumps_bytes(old_m))
                return fabric
        except (OSError, ValueError, TypeError, KeyError) as exc:
            logger.warning(
                "Failed to refresh MarketFabric manifest %s in place; rewriting cache: %s",
                manifest_path,
                exc,
            )

    fabric._ensure_aux_loaded()
    gen_tag = f"e{fabric.epoch}_{time.time_ns():x}_{os.getpid():x}"
    bin_name = f"tensors_{gen_tag}.bin"
    aux_name = f"aux_{gen_tag}.json"
    bin_path = cache_dir / bin_name
    aux_path = cache_dir / aux_name
    tmp_bin = cache_dir / f"{bin_name}.tmp_{os.getpid()}_{threading.get_ident()}"

    tensor_items: list[tuple[str, np.ndarray]] = []
    for k in sorted(fabric.fields.keys()):
        tensor_items.append((f"field:{k}", np.ascontiguousarray(fabric.fields[k])))
    for k in sorted(fabric.pit_panels.keys()):
        tensor_items.append((f"pit:{k}", np.ascontiguousarray(fabric.pit_panels[k])))
    tensor_items.append(("meta:pit_proxy_used", np.ascontiguousarray(fabric.pit_proxy_used)))
    tensor_items.append(("meta:sector_ids", np.ascontiguousarray(fabric.sector_ids)))
    tensor_items.append(("meta:industry_ids", np.ascontiguousarray(fabric.industry_ids)))
    tensor_items.append(("meta:row_has_bar", np.ascontiguousarray(fabric.row_has_bar)))
    tensor_items.append(("meta:sym_first_bar_idx", np.ascontiguousarray(fabric.sym_first_bar_idx)))
    tensor_items.append(("meta:sym_last_bar_idx", np.ascontiguousarray(fabric.sym_last_bar_idx)))
    tensor_items.append(("meta:val_industry_rows", np.ascontiguousarray(fabric.val_industry_rows)))
    tensor_items.append(("meta:val_industry_cols", np.ascontiguousarray(fabric.val_industry_cols)))
    tensor_items.append(("meta:val_industry_codes", np.ascontiguousarray(fabric.val_industry_codes)))
    for utag in sorted(fabric._universe_masks_by_tag.keys()):
        tensor_items.append((f"umask:{utag}", np.ascontiguousarray(fabric._universe_masks_by_tag[utag])))

    descriptors: dict[str, dict[str, Any]] = {}
    try:
        offset = 0
        with tmp_bin.open("wb") as fh:
            for tag, arr in tensor_items:
                pad = (-offset) & (_MMAP_ALIGN_BYTES - 1)
                if pad:
                    fh.write(b"\x00" * pad)
                    offset += pad
                nb = int(arr.nbytes)
                if nb > 0:
                    fh.write(memoryview(arr).cast("B"))
                descriptors[tag] = {
                    "offset": offset,
                    "nbytes": nb,
                    "dtype": arr.dtype.str,
                    "shape": list(arr.shape),
                }
                offset += nb
            if offset == 0:
                fh.write(b"\x00" * _MMAP_ALIGN_BYTES)
                offset = _MMAP_ALIGN_BYTES
            fh.flush()
        os.replace(tmp_bin, bin_path)

        aff_df = fabric._affine_factors_df
        aff_records: list[dict[str, Any]] | None = None
        if aff_df is not None and not aff_df.empty:
            aff_copy = aff_df.copy()
            if "trade_date" in aff_copy:
                aff_copy["trade_date"] = aff_copy["trade_date"].astype(str).str[:10]
            if "pay_date" in aff_copy:
                aff_copy["pay_date"] = aff_copy["pay_date"].where(aff_copy["pay_date"].notna(), None)
            clean_aff = [
                {
                    k: (None if (isinstance(v, float) and not math.isfinite(v)) or pd.isna(v) else v)
                    for k, v in rec.items()
                }
                for rec in aff_copy.to_dict("records")
            ]
            aff_records = _json_loads(_json_dumps_bytes(clean_aff))

        aux_payload = {
            "metadata": fabric._metadata,
            "raw_security_meta": fabric._raw_security_meta,
            "actions": fabric._actions,
            "affine_records": aff_records,
            "universe_raw_tables": fabric._universe_raw_tables,
            "sector_timeline_base": fabric._sector_timeline_base,
            "sector_timeline_diffs": fabric._sector_timeline_diffs,
        }
        aux_bytes = _json_dumps_bytes(aux_payload)
        _atomic_write_bytes(aux_path, aux_bytes)

        aux_dtype_str = str(fabric.fields["volume"].dtype) if "volume" in fabric.fields else "float64"
        full_fp64_bytes = int((19 * 8 + 5) * len(fabric.dates) * len(fabric.symbols))
        manifest_payload = {
            "format_version": _MMAP_FORMAT_VERSION,
            "market": fabric.market,
            "epoch": fabric.epoch,
            "db_sig": [
                list(fabric.db_sig[0]) if fabric.db_sig[0] is not None else None,
                list(fabric.db_sig[1]) if fabric.db_sig[1] is not None else None,
            ],
            "adj_sig": list(fabric._adj_sig),
            "base_bar_count": fabric._base_bar_count,
            "base_bar_checksum": list(fabric._base_bar_checksum) if fabric._base_bar_checksum is not None else None,
            "cap_bytes": int(cap_bytes),
            "nbytes_core": int(fabric.nbytes),
            "full_fp64_bytes": full_fp64_bytes,
            "aux_dtype": aux_dtype_str,
            "trimmed_oldest": fabric.trimmed_oldest,
            "bin_file": bin_name,
            "bin_size": offset,
            "aux_file": aux_name,
            "aux_size": len(aux_bytes),
            "tensors": descriptors,
            "dates": fabric.dates,
            "symbols": fabric.symbols,
            "sector_vocab": fabric.sector_vocab,
            "industry_vocab": fabric.industry_vocab,
            "val_industry_vocab": fabric.val_industry_vocab,
            "sources": list(fabric.sources),
            "calendar_open_dates": fabric.calendar_open_dates,
            "affine_symbols": sorted(fabric.affine_symbols),
            "has_published_factors": sorted(fabric.has_published_factors),
            "unpub_action_symbols": sorted(fabric.unpub_action_symbols),
            "invalid_action_symbols": sorted(fabric.invalid_action_symbols),
            "all_known_symbols": sorted(fabric.all_known_symbols),
            "first_adj_date_by_sym": fabric.first_adj_date_by_sym,
            "max_action_date_by_sym": fabric.max_action_date_by_sym,
            "universe_rosters": fabric.universe_rosters,
            "cn_all_meta": fabric.cn_all_meta,
            "has_pit_industry_table": fabric.has_pit_industry_table,
            "sector_timeline_empty": fabric.sector_timeline_empty,
            "has_universe_member_snapshots": fabric.has_universe_member_snapshots,
            "has_universe_member_intervals": fabric.has_universe_member_intervals,
            "fundamentals_attached": fabric.fundamentals_attached,
            "fdb_valuation_merged": fabric.fdb_valuation_merged,
            "max_pit_effective_date": fabric._max_pit_effective_date,
        }
        _atomic_write_bytes(manifest_path, _json_dumps_bytes(manifest_payload))

        # Rebind builder arrays onto read-only np.memmap for large fabrics (>=32MB) to reclaim 1.6GB+ heap RAM,
        # while keeping tiny unit-test fixtures (<32MB) handle-free in the builder so tests can rename `duckdb/`
        # without calling `release_market_fabric()` first (cold loads ALWAYS use `_load_fabric_from_mmap`).
        fabric.mmap_bin_path = str(bin_path)
        fabric.mmap_aux_path = str(aux_path)
        if fabric.nbytes >= _REBIND_BUILDER_MIN_BYTES:
            base_mm = np.memmap(bin_path, dtype=np.uint8, mode="r")

            def _view(tag: str) -> np.ndarray:
                desc = descriptors[tag]
                nb = int(desc["nbytes"])
                dt = np.dtype(desc["dtype"])
                shp = tuple(desc["shape"])
                if nb == 0:
                    empty = np.empty(shp, dtype=dt)
                    empty.flags.writeable = False
                    return empty
                off = int(desc["offset"])
                arr = np.asarray(base_mm[off : off + nb]).view(dt).reshape(shp)
                arr.flags.writeable = False
                return arr

            fabric.fields = {k: _view(f"field:{k}") for k in fabric.fields}
            fabric.pit_panels = {k: _view(f"pit:{k}") for k in fabric.pit_panels}
            fabric.pit_proxy_used = _view("meta:pit_proxy_used")
            fabric.sector_ids = _view("meta:sector_ids")
            fabric.industry_ids = _view("meta:industry_ids")
            fabric.row_has_bar = _view("meta:row_has_bar")
            fabric.sym_first_bar_idx = _view("meta:sym_first_bar_idx")
            fabric.sym_last_bar_idx = _view("meta:sym_last_bar_idx")
            fabric.val_industry_rows = _view("meta:val_industry_rows")
            fabric.val_industry_cols = _view("meta:val_industry_cols")
            fabric.val_industry_codes = _view("meta:val_industry_codes")
            fabric._universe_masks_by_tag = {
                utag: _view(f"umask:{utag}") for utag in fabric._universe_masks_by_tag
            }
            if fabric._universe_membership_cache is not None:
                for entry in fabric._universe_membership_cache.values():
                    if entry["membership_mode"] is not None:
                        m_arr = fabric._universe_masks_by_tag.get(f"{entry['roster_mode']}:{entry['resolved_id']}")
                        entry["mask"] = m_arr
                        entry["bitmask"] = m_arr
            fabric._base_memmap = base_mm
            fabric.mmap_backed = True
            del tensor_items
            gc.collect()
        else:
            del tensor_items
        if not defer_cleanup:
            _cleanup_old_mmap_generations(cache_dir, {bin_name, aux_name})
    except OSError as exc:
        logger.warning("Failed to persist MarketFabric mmap cache to %s: %s", cache_dir, exc)
        with suppress(OSError):
            tmp_bin.unlink()
    return fabric


def _load_fabric_from_mmap(
    data_dir: str,
    market: str,
    cur_sig: tuple[tuple[int, int] | None, tuple[int, int] | None],
    *,
    cap_bytes: int,
) -> MarketFabric | None:
    """Zero-DuckDB cold start from `.fabric_mmap_v2_<market>/` when `(market_sig, fund_sig)` matches."""
    cache_dir = _resolve_mmap_cache_dir(data_dir, market)
    if cache_dir is None:
        return None
    manifest_path = cache_dir / "manifest.json"
    if not manifest_path.is_file():
        return None
    try:
        m = _json_loads(manifest_path.read_bytes())
        if m.get("format_version") != _MMAP_FORMAT_VERSION or m.get("market") != market.upper():
            return None
        raw_sig = m.get("db_sig")
        if not isinstance(raw_sig, list) or len(raw_sig) != 2:
            return None
        saved_sig = (
            tuple(raw_sig[0]) if raw_sig[0] is not None else None,
            tuple(raw_sig[1]) if raw_sig[1] is not None else None,
        )
        if saved_sig != cur_sig:
            return None

        saved_cap = int(m.get("cap_bytes") or 0)
        trimmed = bool(m.get("trimmed_oldest"))
        nbytes_core = int(m.get("nbytes_core") or 0)
        full_fp64 = int(m.get("full_fp64_bytes") or 0)
        aux_dt = str(m.get("aux_dtype") or "float64")
        if saved_cap != cap_bytes:
            if trimmed or cap_bytes < nbytes_core:
                return None
            if aux_dt != "float64" and full_fp64 <= cap_bytes:
                return None

        bin_path = cache_dir / str(m["bin_file"])
        aux_path = cache_dir / str(m["aux_file"])
        if not bin_path.is_file() or not aux_path.is_file():
            return None
        if bin_path.stat().st_size != int(m["bin_size"]):
            return None
        aux_bytes = aux_path.read_bytes()
        if len(aux_bytes) != int(m["aux_size"]):
            return None

        descriptors: dict[str, dict[str, Any]] = m["tensors"]
        base_mm = np.memmap(bin_path, dtype=np.uint8, mode="r")

        def _view(tag: str) -> np.ndarray:
            desc = descriptors[tag]
            nb = int(desc["nbytes"])
            dt = np.dtype(desc["dtype"])
            shp = tuple(desc["shape"])
            if nb == 0:
                empty = np.empty(shp, dtype=dt)
                empty.flags.writeable = False
                return empty
            off = int(desc["offset"])
            arr = np.asarray(base_mm[off : off + nb]).view(dt).reshape(shp)
            arr.flags.writeable = False
            return arr

        fields: dict[str, np.ndarray] = {}
        pit_panels: dict[str, np.ndarray] = {}
        umask_by_tag: dict[str, np.ndarray] = {}
        for tag in descriptors:
            if tag.startswith("field:"):
                fields[tag[6:]] = _view(tag)
            elif tag.startswith("pit:"):
                pit_panels[tag[4:]] = _view(tag)
            elif tag.startswith("umask:"):
                umask_by_tag[tag[6:]] = _view(tag)

        raw_cn_meta = m.get("cn_all_meta")
        if isinstance(raw_cn_meta, dict) and isinstance(raw_cn_meta.get("lifecycle"), dict):
            raw_cn_meta = {
                **raw_cn_meta,
                "lifecycle": {
                    k: (v[0], v[1]) if isinstance(v, (list, tuple)) and len(v) == 2 else (None, None)
                    for k, v in raw_cn_meta["lifecycle"].items()
                },
            }

        raw_cs = m.get("base_bar_checksum")
        checksum = _parse_bars_checksum(raw_cs)

        return MarketFabric(
            data_dir=data_dir,
            market=market.upper(),
            dates=m["dates"],
            symbols=m["symbols"],
            fields=fields,
            sector_ids=_view("meta:sector_ids"),
            sector_vocab=m["sector_vocab"],
            industry_ids=_view("meta:industry_ids"),
            industry_vocab=m["industry_vocab"],
            sources=tuple(m.get("sources") or ()),
            calendar_open_dates=m.get("calendar_open_dates") or [],
            db_sig=cur_sig,
            adj_sig=tuple(m.get("adj_sig") or ()),
            base_bar_count=int(m.get("base_bar_count") or 0),
            base_bar_checksum=checksum,
            epoch=int(m.get("epoch") or 1),
            trimmed_oldest=trimmed,
            affine_symbols=frozenset(m.get("affine_symbols") or ()),
            has_published_factors=frozenset(m.get("has_published_factors") or ()),
            unpub_action_symbols=frozenset(m.get("unpub_action_symbols") or ()),
            invalid_action_symbols=frozenset(m.get("invalid_action_symbols") or ()),
            universe_rosters=m.get("universe_rosters") or {},
            cn_all_meta=raw_cn_meta,
            has_pit_industry_table=bool(m.get("has_pit_industry_table")),
            sector_timeline_empty=bool(m.get("sector_timeline_empty")),
            has_universe_member_snapshots=bool(m.get("has_universe_member_snapshots")),
            has_universe_member_intervals=bool(m.get("has_universe_member_intervals")),
            row_has_bar=_view("meta:row_has_bar"),
            sym_first_bar_idx=_view("meta:sym_first_bar_idx"),
            sym_last_bar_idx=_view("meta:sym_last_bar_idx"),
            all_known_symbols=frozenset(m.get("all_known_symbols") or m["symbols"]),
            first_adj_date_by_sym=m.get("first_adj_date_by_sym") or {},
            max_action_date_by_sym=m.get("max_action_date_by_sym") or {},
            fundamentals_attached=bool(m.get("fundamentals_attached")),
            fdb_valuation_merged=bool(m.get("fdb_valuation_merged", True)),
            pit_panels=pit_panels,
            pit_proxy_used=_view("meta:pit_proxy_used"),
            max_pit_effective_date=m.get("max_pit_effective_date"),
            val_industry_rows=_view("meta:val_industry_rows"),
            val_industry_cols=_view("meta:val_industry_cols"),
            val_industry_codes=_view("meta:val_industry_codes"),
            val_industry_vocab=m.get("val_industry_vocab") or [""],
            universe_masks_by_tag=umask_by_tag,
            mmap_backed=True,
            mmap_bin_path=str(bin_path),
            mmap_aux_path=str(aux_path),
            _base_memmap=base_mm,
            _aux_meta_bytes=aux_bytes,
        )
    except (OSError, ValueError, TypeError, KeyError, BufferError) as exc:
        logger.warning(
            "Failed to load MarketFabric mmap cache from %s; falling back to DuckDB rebuild: %s",
            manifest_path,
            exc,
        )
        return None


def _build_fabric_from_store(
    store: DuckDBStore,
    data_dir: str,
    market: str,
    db_sig: tuple[tuple[int, int] | None, tuple[int, int] | None],
    *,
    max_ram_bytes: int,
    epoch: int,
    fundamentals_attached: bool = False,
) -> MarketFabric | None:
    if store.missing or not store.has_table("bars_daily"):
        return None
    mkt = market.upper()

    date_rows = store.conn.execute(
        "SELECT DISTINCT trade_date FROM bars_daily WHERE market = ? ORDER BY trade_date ASC",
        [mkt],
    ).fetchall()
    if not date_rows:
        return None
    bar_dates = [
        r[0].isoformat()[:10] if hasattr(r[0], "isoformat") else str(r[0])[:10]
        for r in date_rows
        if r[0] is not None
    ]
    if not bar_dates:
        return None

    cal_open: list[str] = []
    if store.has_table("trade_calendar"):
        cal_rows = store.conn.execute(
            "SELECT DISTINCT trade_date FROM trade_calendar WHERE market = ? AND coalesce(is_open, TRUE) = TRUE "
            "AND trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) ORDER BY trade_date ASC",
            [mkt, bar_dates[0], bar_dates[-1]],
        ).fetchall()
        cal_open = [
            r[0].isoformat()[:10] if hasattr(r[0], "isoformat") else str(r[0])[:10]
            for r in cal_rows
            if r[0] is not None
        ]
    all_dates = sorted(set(bar_dates) | set(cal_open))

    sym_rows = store.conn.execute(
        "SELECT DISTINCT symbol FROM bars_daily WHERE market = ? ORDER BY symbol ASC",
        [mkt],
    ).fetchall()
    symbols = [str(r[0]) for r in sym_rows if r and r[0]]
    if not symbols:
        return None

    known_syms: set[str] = set(symbols)
    for extra_tbl in ("security_meta", "bars_minute"):
        if store.has_table(extra_tbl):
            erows = store.conn.execute(
                f"SELECT DISTINCT symbol FROM {extra_tbl} WHERE market = ?", [mkt]
            ).fetchall()
            known_syms.update(str(r[0]) for r in erows if r and r[0])

    t_full = len(all_dates)
    n_syms = len(symbols)
    # 10 bar floats + 3 factor floats + 6 val floats = 19 float arrays + 5 bool arrays
    bytes_fp64 = (19 * 8 + 5) * n_syms
    bytes_mixed = (10 * 8 + 9 * 4 + 5) * n_syms
    aux_dtype: Any = np.float64
    trimmed_oldest = False
    start_filter: str | None = None

    if t_full * bytes_fp64 > max_ram_bytes:
        aux_dtype = np.float32
        if t_full * bytes_mixed > max_ram_bytes:
            max_days = max(60, int(max_ram_bytes // max(1, bytes_mixed)))
            if max_days < t_full:
                all_dates = all_dates[-max_days:]
                start_filter = all_dates[0]
                trimmed_oldest = True

    t_len = len(all_dates)
    raw_bars = store.query_daily_bars_fast(
        symbols=None,
        start_date=start_filter,
        end_date=None,
        market=mkt,
        as_numpy=True,
    )
    bar_syms = raw_bars["symbol"]
    row_count = len(bar_syms)
    if row_count == 0:
        return None

    date_index = pd.Index(all_dates)
    sym_index = pd.Index(symbols)
    symbol_to_idx = {s: i for i, s in enumerate(symbols)}
    bar_date_strs = _date_array_to_iso_list(raw_bars["trade_date"])
    r_idx = date_index.get_indexer(bar_date_strs)
    c_idx = sym_index.get_indexer(bar_syms)
    valid_rc = (r_idx >= 0) & (c_idx >= 0)
    r_v = r_idx[valid_rc]
    c_v = c_idx[valid_rc]

    fields: dict[str, np.ndarray] = {}
    for col in _BAR_FLOAT_FIELDS:
        dt = aux_dtype if col in _AUX_DOWNCAST_FIELDS else np.float64
        mat = np.full((t_len, n_syms), np.nan, dtype=dt)
        vals = raw_bars[col][valid_rc]
        mat[r_v, c_v] = vals.astype(dt, copy=False)
        fields[col] = mat

    has_bar_mat = np.zeros((t_len, n_syms), dtype=np.bool_)
    has_bar_mat[r_v, c_v] = True
    fields["has_bar"] = has_bar_mat

    sym_first_bar_idx = np.full(n_syms, np.iinfo(np.int32).max, dtype=np.int32)
    sym_last_bar_idx = np.full(n_syms, -1, dtype=np.int32)
    r_v_i32 = r_v.astype(np.int32, copy=False)
    np.minimum.at(sym_first_bar_idx, c_v, r_v_i32)
    np.maximum.at(sym_last_bar_idx, c_v, r_v_i32)
    sym_first_bar_idx = np.where(sym_last_bar_idx >= 0, sym_first_bar_idx, -1).astype(np.int32, copy=False)

    susp = np.zeros((t_len, n_syms), dtype=np.bool_)
    susp[r_v, c_v] = np.asarray(raw_bars["is_suspended"][valid_rc], dtype=np.bool_)
    fields["is_suspended"] = susp

    bar_sources_arr = np.asarray(raw_bars["source"][valid_rc], dtype=object)
    src_series = pd.Series(bar_sources_arr).fillna("")
    sym_series = pd.Series(bar_syms[valid_rc])
    unique_sources = tuple(sorted({str(s) for s in src_series.unique() if s}))
    if unique_sources and len(unique_sources) < 255:
        src_lut = {s: idx + 1 for idx, s in enumerate(unique_sources)}
        src_codes_1d = src_series.map(src_lut).fillna(0).to_numpy(dtype=np.uint8)
        src_code_mat = np.zeros((t_len, n_syms), dtype=np.uint8)
        src_code_mat[r_v, c_v] = src_codes_1d
        fields["source_code"] = src_code_mat

    exec_unavail_row = is_execution_unavailable_source(src_series, sym_series).to_numpy(dtype=np.bool_)
    raw_mask_row = (~src_series.isin(_PRE_ADJ_SET) | src_series.eq("baostock_raw")).to_numpy(dtype=np.bool_)
    raw_hfq_row = src_series.isin(RAW_HFQ_SOURCES).to_numpy(dtype=np.bool_)

    exec_unavail_mat = np.zeros((t_len, n_syms), dtype=np.bool_)
    exec_unavail_mat[r_v, c_v] = exec_unavail_row
    fields["execution_unavailable"] = exec_unavail_mat

    raw_hfq_mat = np.zeros((t_len, n_syms), dtype=np.bool_)
    raw_hfq_mat[r_v, c_v] = raw_hfq_row
    fields["is_raw_hfq"] = raw_hfq_mat

    # Load security_actions across all known symbols of this market
    all_query_syms = sorted(known_syms)
    actions = store.query_security_actions(all_query_syms, "9999-12-31")
    max_action_date_by_sym = {sym: max(evs.keys()) for sym, evs in actions.items() if evs}

    factors_df = store.query_adjust_factors_fast(symbols=all_query_syms)
    has_published_factors: frozenset[str] = (
        frozenset(str(s) for s in factors_df["symbol"].unique()) if not factors_df.empty else frozenset()
    )
    affine_symbols: frozenset[str] = frozenset()
    affine_df: pd.DataFrame | None = None
    mult_factors = factors_df
    if not factors_df.empty and "factor_mode" in factors_df and factors_df["factor_mode"].notna().any():
        affine_df = factors_df.dropna(subset=["factor_mode"]).copy()
        affine_symbols = frozenset(str(s) for s in affine_df["symbol"].unique())
        mult_factors = factors_df[
            factors_df["factor_mode"].isna() & ~factors_df["symbol"].isin(affine_symbols)
        ].drop(columns="factor_mode")

    first_adj_date_by_sym: dict[str, str] = {}
    if mult_factors is not None and not mult_factors.empty:
        first_all_by_sym = mult_factors.groupby("symbol")["trade_date"].min()
        first_adj_date_by_sym = {
            str(k): (v.isoformat()[:10] if hasattr(v, "isoformat") else str(v)[:10])
            for k, v in first_all_by_sym.items()
        }

    derived_df, unpub_action_symbols, invalid_action_symbols = _derive_unpub_action_factors(
        actions, has_published_factors, all_dates, sym_index, fields["close"]
    )
    effective_mult = mult_factors
    if not derived_df.empty:
        if effective_mult is None or effective_mult.empty:
            effective_mult = derived_df
        else:
            effective_mult = pd.concat([effective_mult, derived_df], ignore_index=True)

    hfq_mat = np.ones((t_len, n_syms), dtype=np.float64)
    qfq_mat = np.ones((t_len, n_syms), dtype=np.float64)
    share_mat = np.ones((t_len, n_syms), dtype=np.float64)
    has_hfq_mat = np.zeros((t_len, n_syms), dtype=np.bool_)

    if effective_mult is not None and not effective_mult.empty:
        sub_syms_v = bar_syms[valid_rc]
        sub_dates_v = raw_bars["trade_date"][valid_rc]
        exec_ok_row = ~exec_unavail_row
        both_row = raw_mask_row | exec_ok_row
        hfq_vals, _ = align_multiplicative_factors(
            sub_syms_v, sub_dates_v, effective_mult, col="hfq_factor", mask=both_row
        )
        qfq_vals, _ = align_multiplicative_factors(
            sub_syms_v, sub_dates_v, effective_mult, col="qfq_factor", mask=raw_mask_row
        )
        hfq_mat[r_v, c_v] = np.where(raw_mask_row, hfq_vals, 1.0)
        qfq_mat[r_v, c_v] = np.where(raw_mask_row, qfq_vals, 1.0)
        share_mat[r_v, c_v] = np.where(exec_ok_row, hfq_vals, 1.0)

    if mult_factors is not None and not mult_factors.empty and "hfq_factor" in mult_factors:
        valid_ev = mult_factors[
            pd.to_numeric(mult_factors["hfq_factor"], errors="coerce").gt(0)
            & np.isfinite(pd.to_numeric(mult_factors["hfq_factor"], errors="coerce"))
        ]
        if not valid_ev.empty:
            first_ev_by_sym = valid_ev.groupby("symbol")["trade_date"].min()
            for k_sym, v_dt in first_ev_by_sym.items():
                col_i = symbol_to_idx.get(str(k_sym), -1)
                if col_i >= 0:
                    first_d = v_dt.isoformat()[:10] if hasattr(v_dt, "isoformat") else str(v_dt)[:10]
                    start_r = bisect_left(all_dates, first_d)
                    if start_r < t_len:
                        has_hfq_mat[start_r:, col_i] = True

    fields["hfq_factor"] = hfq_mat
    fields["qfq_factor"] = qfq_mat
    fields["share_factor"] = share_mat
    fields["has_hfq_factor"] = has_hfq_mat

    # Daily valuation + industry: overlay `fdb.daily_valuation` first, then `local` `daily_valuation` on top!
    for vcol in _VALUATION_FLOAT_FIELDS:
        fields[vcol] = np.full((t_len, n_syms), np.nan, dtype=aux_dtype)
    is_st_mat = np.zeros((t_len, n_syms), dtype=np.bool_)
    val_ind_mat = np.zeros((t_len, n_syms), dtype=np.int32)
    val_ind_vocab: list[str] = [""]
    val_ind_lut: dict[str, int] = {}

    def _encode_val_ind(arr_obj: np.ndarray) -> np.ndarray:
        codes = np.zeros(len(arr_obj), dtype=np.int32)
        for idx_s, raw_s in enumerate(arr_obj.tolist()):
            if raw_s is None:
                continue
            s = str(raw_s).strip()
            if not s or s.upper() == "UNKNOWN":
                continue
            cid = val_ind_lut.get(s)
            if cid is None:
                cid = len(val_ind_vocab)
                val_ind_lut[s] = cid
                val_ind_vocab.append(s)
            codes[idx_s] = cid
        return codes

    if fundamentals_attached and store.has_table("daily_valuation", "fdb"):
        fv_where = ["market = ?"]
        fv_params: list[Any] = [mkt]
        if start_filter:
            fv_where.append("trade_date >= CAST(? AS DATE)")
            fv_params.append(start_filter)
        fv_cols = ", ".join(
            f"any_value({f} ORDER BY source_name) AS {f}" for f in (*_VALUATION_FLOAT_FIELDS, "is_st", "industry")
        )
        fv_raw = store.conn.execute(
            f"SELECT symbol, trade_date, {fv_cols} FROM fdb.daily_valuation "
            f"WHERE {' AND '.join(fv_where)} GROUP BY symbol, trade_date",
            fv_params,
        ).fetchnumpy()
        if len(fv_raw["symbol"]) > 0:
            er = date_index.get_indexer(_date_array_to_iso_list(fv_raw["trade_date"]))
            ec = sym_index.get_indexer(fv_raw["symbol"])
            eok = (er >= 0) & (ec >= 0)
            er_v, ec_v = er[eok], ec[eok]
            for vcol in _VALUATION_FLOAT_FIELDS:
                arr = fv_raw[vcol]
                if isinstance(arr, np.ma.MaskedArray):
                    arr = arr.filled(np.nan)
                fields[vcol][er_v, ec_v] = np.asarray(arr[eok], dtype=aux_dtype)
            est_arr = fv_raw["is_st"]
            if isinstance(est_arr, np.ma.MaskedArray):
                est_valid = ~np.asarray(est_arr.mask, dtype=np.bool_)[eok]
                est_vals = np.asarray(est_arr.filled(False), dtype=np.bool_)[eok]
                is_st_mat[er_v[est_valid], ec_v[est_valid]] = est_vals[est_valid]
            else:
                is_st_mat[er_v, ec_v] = np.asarray(est_arr[eok], dtype=np.bool_)
            eind = fv_raw["industry"]
            if isinstance(eind, np.ma.MaskedArray):
                eind = np.where(np.ma.getmaskarray(eind), "", np.ma.getdata(eind))
            ecodes = _encode_val_ind(np.asarray(eind, dtype=object)[eok])
            enz = ecodes > 0
            if np.any(enz):
                val_ind_mat[er_v[enz], ec_v[enz]] = ecodes[enz]

    has_val_industry = False
    if store.has_table("daily_valuation"):
        v_where = ["market = ?"]
        v_params: list[Any] = [mkt]
        if start_filter:
            v_where.append("trade_date >= CAST(? AS DATE)")
            v_params.append(start_filter)
        v_raw = store.conn.execute(
            f"SELECT symbol, trade_date, pe_ttm, pb_mrq, ps_ttm, pcf_ttm, total_cap, float_cap, is_st, industry "
            f"FROM daily_valuation WHERE {' AND '.join(v_where)}",
            v_params,
        ).fetchnumpy()
        if len(v_raw["symbol"]) > 0:
            v_dates = _date_array_to_iso_list(v_raw["trade_date"])
            vr = date_index.get_indexer(v_dates)
            vc = sym_index.get_indexer(v_raw["symbol"])
            vok = (vr >= 0) & (vc >= 0)
            vr_v, vc_v = vr[vok], vc[vok]
            for vcol in _VALUATION_FLOAT_FIELDS:
                arr = v_raw[vcol]
                if isinstance(arr, np.ma.MaskedArray):
                    arr = arr.filled(np.nan)
                sub_vals = np.asarray(arr[vok], dtype=aux_dtype)
                fin = np.isfinite(sub_vals)
                if np.all(fin):
                    fields[vcol][vr_v, vc_v] = sub_vals
                elif np.any(fin):
                    fields[vcol][vr_v[fin], vc_v[fin]] = sub_vals[fin]
            st_arr = v_raw["is_st"]
            if isinstance(st_arr, np.ma.MaskedArray):
                st_valid = ~np.asarray(st_arr.mask, dtype=np.bool_)[vok]
                st_vals = np.asarray(st_arr.filled(False), dtype=np.bool_)[vok]
                is_st_mat[vr_v[st_valid], vc_v[st_valid]] = st_vals[st_valid]
            else:
                is_st_mat[vr_v, vc_v] = np.asarray(st_arr[vok], dtype=np.bool_)
            lind = v_raw["industry"]
            if isinstance(lind, np.ma.MaskedArray):
                lind = np.where(np.ma.getmaskarray(lind), "", np.ma.getdata(lind))
            lcodes = _encode_val_ind(np.asarray(lind, dtype=object)[vok])
            lnz = lcodes > 0
            if np.any(lnz):
                val_ind_mat[vr_v[lnz], vc_v[lnz]] = lcodes[lnz]
        has_val_industry = bool(
            store.conn.execute(
                "SELECT 1 FROM daily_valuation WHERE market = ? "
                "AND industry IS NOT NULL AND upper(trim(industry)) NOT IN ('', 'UNKNOWN') LIMIT 1",
                [mkt],
            ).fetchone()
        )
    fields["is_st"] = is_st_mat

    nz_r, nz_c = np.nonzero(val_ind_mat)
    val_industry_rows = nz_r.astype(np.int32, copy=False)
    val_industry_cols = nz_c.astype(np.int32, copy=False)
    val_industry_codes = val_ind_mat[nz_r, nz_c].astype(np.int32, copy=False)
    del val_ind_mat

    # PIT quarterly + annual fundamental matrices
    pit_panels, pit_proxy_used, max_pit_eff = _build_pit_panels_from_fdb(
        store, all_dates, symbols, mkt, fundamentals_attached
    )

    # Security metadata & pre-encoded int32 sector/industry labels
    meta_all = store.query_security_meta(all_query_syms)
    raw_security_meta: dict[str, dict[str, Any]] = {
        sym: _clean_meta_dict(m) for sym, m in meta_all.items()
    }
    sector_map = store.query_symbol_sectors(symbols, market=mkt)
    sec_labels: list[str] = []
    ind_labels: list[str] = []
    clean_meta: dict[str, dict[str, Any]] = {}
    for sym, base_m in raw_security_meta.items():
        if sym not in symbol_to_idx:
            clean_meta[sym] = dict(base_m)
    for sym in symbols:
        m = dict(raw_security_meta.get(sym) or {})
        sinfo = sector_map.get(sym, {})
        if sinfo.get("sector"):
            m.setdefault("sector", sinfo["sector"])
        if sinfo.get("industry"):
            m.setdefault("industry", sinfo["industry"])
        clean_meta[sym] = m
        sec_labels.append(str(m.get("sector") or m.get("industry") or "Unknown"))
        ind_labels.append(str(m.get("industry") or m.get("sector") or "Unknown"))

    sector_ids, sector_vocab = _encode_labels(sec_labels)
    industry_ids, industry_vocab = _encode_labels(ind_labels)

    # Universe rosters, `(T, N)` membership bitmasks, cn_all lifecycle & PIT flags
    universe_raw_tables, universe_masks_by_tag = _build_universe_tables_and_masks(
        store, mkt, all_dates, symbol_to_idx
    )
    universe_rosters: dict[str, list[str]] = dict(universe_raw_tables["static"])
    has_uni_sectors = False
    if store.has_table("universe_members"):
        has_uni_sectors = bool(
            store.conn.execute(
                "SELECT 1 FROM universe_members WHERE upper(market) = ? "
                "AND ((industry IS NOT NULL AND upper(trim(industry)) NOT IN ('', 'UNKNOWN')) "
                "OR (sector IS NOT NULL AND upper(trim(sector)) NOT IN ('', 'UNKNOWN'))) LIMIT 1",
                [mkt],
            ).fetchone()
        )

    cn_all_meta = _build_cn_all_meta(store, symbols, universe_rosters, meta_all) if mkt == "CN" else None

    has_pit_industry = False
    if store.has_table("industry_membership_history"):
        has_pit_industry = bool(
            store.conn.execute(
                "SELECT 1 FROM industry_membership_history WHERE symbol IN (SELECT unnest(?::VARCHAR[])) LIMIT 1",
                [all_query_syms],
            ).fetchone()
        )
    has_snapshots = bool(universe_raw_tables["snapshots"])
    has_intervals = bool(universe_raw_tables["intervals"])
    sector_timeline_empty = not (has_snapshots or has_val_industry or has_uni_sectors or has_pit_industry)

    sector_tl_base, sector_tl_diffs = _build_sector_timeline_diffs(
        store, all_query_syms, mkt, all_dates[-1], sector_timeline_empty
    )

    row_active = (
        np.isfinite(fields["close"]) | np.isfinite(fields["amount"]) | fields["is_suspended"]
    ).any(axis=1)
    row_has_bar = _freeze_array(row_active.astype(np.bool_, copy=False))

    base_bar_checksum = _bars_checksum(store, mkt, all_dates[-1])
    base_bar_count = base_bar_checksum[0]
    adj_sig = _adjust_signature(store, max_val_date=all_dates[-1])

    return MarketFabric(
        data_dir=data_dir,
        market=mkt,
        dates=all_dates,
        symbols=symbols,
        fields=fields,
        sector_ids=sector_ids,
        sector_vocab=sector_vocab,
        industry_ids=industry_ids,
        industry_vocab=industry_vocab,
        metadata=clean_meta,
        sources=unique_sources,
        calendar_open_dates=cal_open,
        db_sig=db_sig,
        adj_sig=adj_sig,
        base_bar_count=base_bar_count,
        base_bar_checksum=base_bar_checksum,
        epoch=epoch,
        trimmed_oldest=trimmed_oldest,
        affine_symbols=affine_symbols,
        affine_factors_df=affine_df,
        actions=actions,
        has_published_factors=has_published_factors,
        unpub_action_symbols=unpub_action_symbols,
        invalid_action_symbols=invalid_action_symbols,
        universe_rosters=universe_rosters,
        cn_all_meta=cn_all_meta,
        has_pit_industry_table=has_pit_industry,
        sector_timeline_empty=sector_timeline_empty,
        has_universe_member_snapshots=has_snapshots,
        has_universe_member_intervals=has_intervals,
        row_has_bar=row_has_bar,
        sym_first_bar_idx=sym_first_bar_idx,
        sym_last_bar_idx=sym_last_bar_idx,
        all_known_symbols=frozenset(known_syms),
        first_adj_date_by_sym=first_adj_date_by_sym,
        max_action_date_by_sym=max_action_date_by_sym,
        fundamentals_attached=fundamentals_attached,
        fdb_valuation_merged=True,
        pit_panels=pit_panels,
        pit_proxy_used=pit_proxy_used,
        max_pit_effective_date=max_pit_eff,
        val_industry_rows=val_industry_rows,
        val_industry_cols=val_industry_cols,
        val_industry_codes=val_industry_codes,
        val_industry_vocab=val_ind_vocab,
        raw_security_meta=raw_security_meta,
        universe_raw_tables=universe_raw_tables,
        universe_masks_by_tag=universe_masks_by_tag,
        sector_timeline_base=sector_tl_base,
        sector_timeline_diffs=sector_tl_diffs,
    )


def _try_tail_patch(
    old: MarketFabric,
    store: DuckDBStore,
    db_sig: tuple[tuple[int, int] | None, tuple[int, int] | None],
    *,
    max_ram_bytes: int,
    fundamentals_attached: bool = False,
) -> MarketFabric | None:
    """Incrementally append strictly newer trading days (> old.max_trade_date) when history & metadata are unchanged."""
    if not old.dates or store.missing or not store.has_table("bars_daily"):
        return None
    if db_sig[1] != old.db_sig[1]:
        return None
    mkt = old.market
    old_max = old.dates[-1]
    base_adj_sig = _adjust_signature(store, max_val_date=old_max)
    if base_adj_sig != old._adj_sig:
        return None

    if old._max_pit_effective_date and old._max_pit_effective_date > old_max:
        return None

    cur_base_checksum = _bars_checksum(store, mkt, old_max)
    cur_base_cnt = cur_base_checksum[0]
    if cur_base_cnt != old._base_bar_count or (
        old._base_bar_checksum is not None and cur_base_checksum != old._base_bar_checksum
    ):
        return None

    tail_dates_rows = store.conn.execute(
        "SELECT DISTINCT trade_date FROM bars_daily WHERE market = ? AND trade_date > CAST(? AS DATE) "
        "ORDER BY trade_date ASC",
        [mkt, old_max],
    ).fetchall()
    if not tail_dates_rows:
        if _adjust_signature(store, max_val_date=None) != base_adj_sig:
            return None
        old._ensure_aux_loaded()
        return MarketFabric(
            data_dir=old.data_dir,
            market=old.market,
            dates=old.dates,
            symbols=old.symbols,
            fields=old.fields,
            sector_ids=old.sector_ids,
            sector_vocab=old.sector_vocab,
            industry_ids=old.industry_ids,
            industry_vocab=old.industry_vocab,
            metadata=old._metadata,
            sources=old.sources,
            calendar_open_dates=old.calendar_open_dates,
            db_sig=db_sig,
            adj_sig=base_adj_sig,
            base_bar_count=cur_base_cnt,
            base_bar_checksum=cur_base_checksum,
            epoch=old.epoch,
            trimmed_oldest=old.trimmed_oldest,
            affine_symbols=old.affine_symbols,
            affine_factors_df=old._affine_factors_df,
            actions=old._actions,
            has_published_factors=old.has_published_factors,
            unpub_action_symbols=old.unpub_action_symbols,
            invalid_action_symbols=old.invalid_action_symbols,
            universe_rosters=old.universe_rosters,
            cn_all_meta=old.cn_all_meta,
            has_pit_industry_table=old.has_pit_industry_table,
            sector_timeline_empty=old.sector_timeline_empty,
            has_universe_member_snapshots=old.has_universe_member_snapshots,
            has_universe_member_intervals=old.has_universe_member_intervals,
            row_has_bar=old.row_has_bar,
            sym_first_bar_idx=old.sym_first_bar_idx,
            sym_last_bar_idx=old.sym_last_bar_idx,
            all_known_symbols=old.all_known_symbols,
            first_adj_date_by_sym=old.first_adj_date_by_sym,
            max_action_date_by_sym=old.max_action_date_by_sym,
            fundamentals_attached=old.fundamentals_attached,
            fdb_valuation_merged=old.fdb_valuation_merged,
            pit_panels=old.pit_panels,
            pit_proxy_used=old.pit_proxy_used,
            max_pit_effective_date=old._max_pit_effective_date,
            val_industry_rows=old.val_industry_rows,
            val_industry_cols=old.val_industry_cols,
            val_industry_codes=old.val_industry_codes,
            val_industry_vocab=old.val_industry_vocab,
            raw_security_meta=old._raw_security_meta,
            universe_raw_tables=old._universe_raw_tables,
            universe_masks_by_tag=old._universe_masks_by_tag,
            sector_timeline_base=old._sector_timeline_base,
            sector_timeline_diffs=old._sector_timeline_diffs,
            mmap_backed=old.mmap_backed,
            mmap_bin_path=old.mmap_bin_path,
            mmap_aux_path=old.mmap_aux_path,
            _base_memmap=old._base_memmap,
        )

    old._ensure_aux_loaded()
    # If any historical universe interval has a future boundary > old_max, rebuild cleanly
    for intv_list in (old._universe_raw_tables.get("intervals") or {}).values():
        if any((vf and vf > old_max) or (vt and vt > old_max) for _, vf, vt in intv_list):
            return None

    new_dates = [
        r[0].isoformat()[:10] if hasattr(r[0], "isoformat") else str(r[0])[:10]
        for r in tail_dates_rows
        if r[0] is not None
    ]
    if store.has_table("trade_calendar"):
        cal_tail = store.conn.execute(
            "SELECT DISTINCT trade_date FROM trade_calendar WHERE market = ? AND coalesce(is_open, TRUE) = TRUE "
            "AND trade_date > CAST(? AS DATE) AND trade_date <= CAST(? AS DATE) ORDER BY trade_date ASC",
            [mkt, old_max, new_dates[-1]],
        ).fetchall()
        cal_extra = [
            r[0].isoformat()[:10] if hasattr(r[0], "isoformat") else str(r[0])[:10]
            for r in cal_tail
            if r[0] is not None
        ]
        new_dates = sorted(set(new_dates) | set(cal_extra))
    else:
        cal_extra = []

    raw_tail = store.query_daily_bars_fast(
        symbols=None,
        start_date=new_dates[0],
        end_date=None,
        market=mkt,
        as_numpy=True,
    )
    tail_syms = raw_tail["symbol"]
    if len(tail_syms) == 0:
        return None

    sym_idx = pd.Index(old.symbols)
    c_idx = sym_idx.get_indexer(tail_syms)
    if np.any(c_idx < 0):
        return None

    t_old = len(old.dates)
    t_add = len(new_dates)
    n_syms = len(old.symbols)
    date_idx = pd.Index(new_dates)
    r_idx = date_idx.get_indexer(_date_array_to_iso_list(raw_tail["trade_date"]))
    ok = (r_idx >= 0) & (c_idx >= 0)
    r_v, c_v = r_idx[ok], c_idx[ok]

    new_fields: dict[str, np.ndarray] = {}
    for col in _BAR_FLOAT_FIELDS:
        old_arr = old.fields[col]
        dt = old_arr.dtype
        tail_mat = np.full((t_add, n_syms), np.nan, dtype=dt)
        tail_mat[r_v, c_v] = raw_tail[col][ok].astype(dt, copy=False)
        new_fields[col] = np.concatenate((old_arr, tail_mat), axis=0)

    has_bar_tail = np.zeros((t_add, n_syms), dtype=np.bool_)
    has_bar_tail[r_v, c_v] = True
    if "has_bar" in old.fields:
        new_fields["has_bar"] = np.concatenate((old.fields["has_bar"], has_bar_tail), axis=0)

    susp_tail = np.zeros((t_add, n_syms), dtype=np.bool_)
    susp_tail[r_v, c_v] = np.asarray(raw_tail["is_suspended"][ok], dtype=np.bool_)
    new_fields["is_suspended"] = np.concatenate((old.fields["is_suspended"], susp_tail), axis=0)

    src_series = pd.Series(np.asarray(raw_tail["source"][ok], dtype=object)).fillna("")
    sym_series = pd.Series(tail_syms[ok])
    new_sources = tuple(sorted(set(old.sources) | {str(s) for s in src_series.unique() if s}))
    if "source_code" in old.fields and new_sources == old.sources:
        src_lut = {s: idx + 1 for idx, s in enumerate(new_sources)}
        sc_tail = np.zeros((t_add, n_syms), dtype=np.uint8)
        sc_tail[r_v, c_v] = src_series.map(src_lut).fillna(0).to_numpy(dtype=np.uint8)
        new_fields["source_code"] = np.concatenate((old.fields["source_code"], sc_tail), axis=0)
    elif new_sources != old.sources:
        return None

    exec_unavail_row = is_execution_unavailable_source(src_series, sym_series).to_numpy(dtype=np.bool_)
    raw_mask_row = (~src_series.isin(_PRE_ADJ_SET) | src_series.eq("baostock_raw")).to_numpy(dtype=np.bool_)
    exec_unavail_tail = np.zeros((t_add, n_syms), dtype=np.bool_)
    exec_unavail_tail[r_v, c_v] = exec_unavail_row
    new_fields["execution_unavailable"] = np.concatenate(
        (old.fields["execution_unavailable"], exec_unavail_tail), axis=0
    )

    raw_hfq_tail = np.zeros((t_add, n_syms), dtype=np.bool_)
    raw_hfq_tail[r_v, c_v] = src_series.isin(RAW_HFQ_SOURCES).to_numpy(dtype=np.bool_)
    new_fields["is_raw_hfq"] = np.concatenate((old.fields["is_raw_hfq"], raw_hfq_tail), axis=0)

    hfq_tail = np.ones((t_add, n_syms), dtype=np.float64)
    qfq_tail = np.ones((t_add, n_syms), dtype=np.float64)
    share_tail = np.ones((t_add, n_syms), dtype=np.float64)
    tail_uniq_syms = sorted(set(tail_syms[ok].tolist()))
    if tail_uniq_syms:
        tail_factors = (
            store.query_adjust_factors_fast(symbols=tail_uniq_syms)
            if store.has_table("adjust_factors")
            else pd.DataFrame()
        )
        if not tail_factors.empty and "factor_mode" in tail_factors and tail_factors["factor_mode"].notna().any():
            aff_syms = set(tail_factors.loc[tail_factors["factor_mode"].notna(), "symbol"])
            tail_factors = tail_factors[
                tail_factors["factor_mode"].isna() & ~tail_factors["symbol"].isin(aff_syms)
            ].drop(columns="factor_mode")
        if old.unpub_action_symbols:
            derived_tail_df, _, _ = _derive_unpub_action_factors(
                {s: old.actions[s] for s in tail_uniq_syms if s in old.unpub_action_symbols and s in old.actions},
                old.has_published_factors,
                old.dates,
                sym_idx,
                old.fields["close"],
            )
            if not derived_tail_df.empty:
                tail_factors = (
                    derived_tail_df
                    if tail_factors.empty
                    else pd.concat([tail_factors, derived_tail_df], ignore_index=True)
                )
        if not tail_factors.empty:
            exec_ok_row = ~exec_unavail_row
            both_row = raw_mask_row | exec_ok_row
            hfq_v, _ = align_multiplicative_factors(
                tail_syms[ok], raw_tail["trade_date"][ok], tail_factors, col="hfq_factor", mask=both_row
            )
            qfq_v, _ = align_multiplicative_factors(
                tail_syms[ok], raw_tail["trade_date"][ok], tail_factors, col="qfq_factor", mask=raw_mask_row
            )
            hfq_tail[r_v, c_v] = np.where(raw_mask_row, hfq_v, 1.0)
            qfq_tail[r_v, c_v] = np.where(raw_mask_row, qfq_v, 1.0)
            share_tail[r_v, c_v] = np.where(exec_ok_row, hfq_v, 1.0)
    new_fields["hfq_factor"] = np.concatenate((old.fields["hfq_factor"], hfq_tail), axis=0)
    new_fields["qfq_factor"] = np.concatenate((old.fields["qfq_factor"], qfq_tail), axis=0)
    new_fields["share_factor"] = np.concatenate((old.fields["share_factor"], share_tail), axis=0)
    has_hfq_carry = np.repeat(old.fields["has_hfq_factor"][-1:, :], t_add, axis=0)
    new_fields["has_hfq_factor"] = np.concatenate((old.fields["has_hfq_factor"], has_hfq_carry), axis=0)

    # Daily valuation tail: overlay `fdb.daily_valuation` first, then `local` `daily_valuation` on top!
    val_dtype = old.fields["pe_ttm"].dtype
    val_tails = {vcol: np.full((t_add, n_syms), np.nan, dtype=val_dtype) for vcol in _VALUATION_FLOAT_FIELDS}
    st_tail = np.zeros((t_add, n_syms), dtype=np.bool_)
    if fundamentals_attached and store.has_table("daily_valuation", "fdb"):
        fv_cols = ", ".join(
            f"any_value({f} ORDER BY source_name) AS {f}" for f in (*_VALUATION_FLOAT_FIELDS, "is_st", "industry")
        )
        fv_raw = store.conn.execute(
            f"SELECT symbol, trade_date, {fv_cols} FROM fdb.daily_valuation "
            f"WHERE market = ? AND trade_date > CAST(? AS DATE) GROUP BY symbol, trade_date",
            [mkt, old_max],
        ).fetchnumpy()
        if len(fv_raw["symbol"]) > 0:
            eind_tail = fv_raw["industry"]
            if isinstance(eind_tail, np.ma.MaskedArray):
                eind_tail = np.where(np.ma.getmaskarray(eind_tail), "", np.ma.getdata(eind_tail))
            if any(x is not None and str(x).strip().upper() not in ("", "UNKNOWN") for x in eind_tail.tolist()):
                return None
            er = date_idx.get_indexer(_date_array_to_iso_list(fv_raw["trade_date"]))
            ec = sym_idx.get_indexer(fv_raw["symbol"])
            eok = (er >= 0) & (ec >= 0)
            er_v, ec_v = er[eok], ec[eok]
            for vcol in _VALUATION_FLOAT_FIELDS:
                arr = fv_raw[vcol]
                if isinstance(arr, np.ma.MaskedArray):
                    arr = arr.filled(np.nan)
                val_tails[vcol][er_v, ec_v] = np.asarray(arr[eok], dtype=val_dtype)
            est_arr = fv_raw["is_st"]
            if isinstance(est_arr, np.ma.MaskedArray):
                est_valid = ~np.asarray(est_arr.mask, dtype=np.bool_)[eok]
                est_vals = np.asarray(est_arr.filled(False), dtype=np.bool_)[eok]
                st_tail[er_v[est_valid], ec_v[est_valid]] = est_vals[est_valid]
            else:
                st_tail[er_v, ec_v] = np.asarray(est_arr[eok], dtype=np.bool_)

    if store.has_table("daily_valuation"):
        v_raw = store.conn.execute(
            "SELECT symbol, trade_date, pe_ttm, pb_mrq, ps_ttm, pcf_ttm, total_cap, float_cap, is_st, industry "
            "FROM daily_valuation WHERE market = ? AND trade_date > CAST(? AS DATE)",
            [mkt, old_max],
        ).fetchnumpy()
        if len(v_raw["symbol"]) > 0:
            ind_tail = v_raw["industry"]
            if isinstance(ind_tail, np.ma.MaskedArray):
                ind_tail = np.where(np.ma.getmaskarray(ind_tail), "", np.ma.getdata(ind_tail))
            if any(x is not None and str(x).strip().upper() not in ("", "UNKNOWN") for x in ind_tail.tolist()):
                return None
            vr = date_idx.get_indexer(_date_array_to_iso_list(v_raw["trade_date"]))
            vc = sym_idx.get_indexer(v_raw["symbol"])
            vok = (vr >= 0) & (vc >= 0)
            vr_v, vc_v = vr[vok], vc[vok]
            for vcol in _VALUATION_FLOAT_FIELDS:
                arr = v_raw[vcol]
                if isinstance(arr, np.ma.MaskedArray):
                    arr = arr.filled(np.nan)
                sub_vals = np.asarray(arr[vok], dtype=val_dtype)
                fin = np.isfinite(sub_vals)
                if np.all(fin):
                    val_tails[vcol][vr_v, vc_v] = sub_vals
                elif np.any(fin):
                    val_tails[vcol][vr_v[fin], vc_v[fin]] = sub_vals[fin]
            st_arr = v_raw["is_st"]
            if isinstance(st_arr, np.ma.MaskedArray):
                st_valid = ~np.asarray(st_arr.mask, dtype=np.bool_)[vok]
                st_vals = np.asarray(st_arr.filled(False), dtype=np.bool_)[vok]
                st_tail[vr_v[st_valid], vc_v[st_valid]] = st_vals[st_valid]
            else:
                st_tail[vr_v, vc_v] = np.asarray(st_arr[vok], dtype=np.bool_)
    for vcol in _VALUATION_FLOAT_FIELDS:
        new_fields[vcol] = np.concatenate((old.fields[vcol], val_tails[vcol]), axis=0)
    new_fields["is_st"] = np.concatenate((old.fields["is_st"], st_tail), axis=0)

    new_pit_panels = {
        k: np.concatenate((v, np.repeat(v[-1:, :], t_add, axis=0)), axis=0)
        for k, v in old.pit_panels.items()
    }
    new_pit_proxy = np.concatenate(
        (old.pit_proxy_used, np.repeat(old.pit_proxy_used[-1:, :], t_add, axis=0)), axis=0
    )
    new_umasks = {
        k: np.concatenate((v, np.repeat(v[-1:, :], t_add, axis=0)), axis=0)
        for k, v in old._universe_masks_by_tag.items()
    }

    all_dates = old.dates + new_dates
    trimmed = old.trimmed_oldest
    core_est = (
        sum(v.nbytes for k, v in new_fields.items() if k not in ("has_bar", "source_code"))
        + old.sector_ids.nbytes
        + old.industry_ids.nbytes
    )
    drop = 0
    if core_est > max_ram_bytes and len(all_dates) > 60:
        drop = min(
            len(all_dates) - 60,
            max(t_add, int(len(all_dates) * (1.0 - max_ram_bytes / core_est)) + 1),
        )
        all_dates = all_dates[drop:]
        new_fields = {k: v[drop:] for k, v in new_fields.items()}
        new_pit_panels = {k: v[drop:] for k, v in new_pit_panels.items()}
        new_pit_proxy = new_pit_proxy[drop:]
        new_umasks = {k: v[drop:] for k, v in new_umasks.items()}
        trimmed = True

    if drop > 0:
        sym_first = None
        sym_last = None
        if len(old.val_industry_rows) > 0:
            keep_vi = old.val_industry_rows >= drop
            vi_rows = old.val_industry_rows[keep_vi] - drop
            vi_cols = old.val_industry_cols[keep_vi]
            vi_codes = old.val_industry_codes[keep_vi]
        else:
            vi_rows = old.val_industry_rows.copy()
            vi_cols = old.val_industry_cols.copy()
            vi_codes = old.val_industry_codes.copy()
    else:
        sym_first = old.sym_first_bar_idx.copy()
        sym_last = old.sym_last_bar_idx.copy()
        abs_r = (t_old + r_v).astype(np.int32, copy=False)
        unseen = sym_first < 0
        if np.any(unseen):
            tmp_first = np.where(unseen, np.iinfo(np.int32).max, sym_first)
            np.minimum.at(tmp_first, c_v, abs_r)
            sym_first = np.where(tmp_first == np.iinfo(np.int32).max, -1, tmp_first).astype(np.int32)
        np.maximum.at(sym_last, c_v, abs_r)
        vi_rows = old.val_industry_rows.copy()
        vi_cols = old.val_industry_cols.copy()
        vi_codes = old.val_industry_codes.copy()

    tail_row_active = (
        np.isfinite(new_fields["close"][-t_add:])
        | np.isfinite(new_fields["amount"][-t_add:])
        | new_fields["is_suspended"][-t_add:]
    ).any(axis=1)
    new_row_has_bar = np.concatenate((old.row_has_bar, tail_row_active.astype(np.bool_, copy=False)))
    if drop > 0:
        new_row_has_bar = new_row_has_bar[drop:]

    new_bar_checksum = _bars_checksum(store, mkt, all_dates[-1])
    new_bar_cnt = new_bar_checksum[0]
    new_adj_sig = _adjust_signature(store, max_val_date=all_dates[-1])

    return MarketFabric(
        data_dir=old.data_dir,
        market=old.market,
        dates=all_dates,
        symbols=old.symbols,
        fields=new_fields,
        sector_ids=old.sector_ids.copy(),
        sector_vocab=old.sector_vocab,
        industry_ids=old.industry_ids.copy(),
        industry_vocab=old.industry_vocab,
        metadata=old._metadata,
        sources=new_sources,
        calendar_open_dates=old.calendar_open_dates + cal_extra,
        db_sig=db_sig,
        adj_sig=new_adj_sig,
        base_bar_count=new_bar_cnt,
        base_bar_checksum=new_bar_checksum,
        epoch=old.epoch + 1,
        trimmed_oldest=trimmed,
        affine_symbols=old.affine_symbols,
        affine_factors_df=old._affine_factors_df,
        actions=old._actions,
        has_published_factors=old.has_published_factors,
        unpub_action_symbols=old.unpub_action_symbols,
        invalid_action_symbols=old.invalid_action_symbols,
        universe_rosters=old.universe_rosters,
        cn_all_meta=old.cn_all_meta,
        has_pit_industry_table=old.has_pit_industry_table,
        sector_timeline_empty=old.sector_timeline_empty,
        has_universe_member_snapshots=old.has_universe_member_snapshots,
        has_universe_member_intervals=old.has_universe_member_intervals,
        row_has_bar=new_row_has_bar,
        sym_first_bar_idx=sym_first,
        sym_last_bar_idx=sym_last,
        all_known_symbols=old.all_known_symbols,
        first_adj_date_by_sym=old.first_adj_date_by_sym,
        max_action_date_by_sym=old.max_action_date_by_sym,
        fundamentals_attached=bool(fundamentals_attached or old.fundamentals_attached),
        fdb_valuation_merged=True,
        pit_panels=new_pit_panels,
        pit_proxy_used=new_pit_proxy,
        max_pit_effective_date=old._max_pit_effective_date,
        val_industry_rows=vi_rows,
        val_industry_cols=vi_cols,
        val_industry_codes=vi_codes,
        val_industry_vocab=old.val_industry_vocab,
        raw_security_meta=old._raw_security_meta,
        universe_raw_tables=old._universe_raw_tables,
        universe_masks_by_tag=new_umasks,
        sector_timeline_base=old._sector_timeline_base,
        sector_timeline_diffs=old._sector_timeline_diffs,
    )


class _FabricRegistry:
    """Thread-safe global registry enforcing 1.8 GB total RAM cap, persistent `np.memmap`, and idle auto-unload."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.rw_lock = _RWLock()
        self._key_locks: dict[tuple[str, str], threading.Lock] = {}
        self._fabrics: dict[tuple[str, str], MarketFabric] = {}
        self._live_instances: weakref.WeakSet[MarketFabric] = weakref.WeakSet()
        self._hits = 0
        self._mmap_hits = 0
        self._misses = 0
        self._tail_patches = 0
        self._reloads = 0
        self._max_ram_mb = int(os.environ.get("SRW_FABRIC_MAX_RAM_MB") or _DEFAULT_MAX_RAM_MB)
        self._idle_ttl_sec = float(os.environ.get("SRW_FABRIC_IDLE_SEC") or _DEFAULT_IDLE_TTL_SEC)
        self._reaper_started = False

    def _ensure_reaper(self) -> None:
        if self._reaper_started or self._idle_ttl_sec <= 0:
            return
        self._reaper_started = True

        def _loop() -> None:
            while True:
                time.sleep(60.0)
                try:
                    self.evict_idle()
                except Exception:
                    logger.warning("MarketFabric idle reaper iteration failed", exc_info=True)

        t = threading.Thread(target=_loop, name="market-fabric-idle-reaper", daemon=True)
        t.start()

    def _get_key_lock(self, key: tuple[str, str]) -> threading.Lock:
        with self._lock:
            lk = self._key_locks.get(key)
            if lk is None:
                lk = threading.Lock()
                self._key_locks[key] = lk
            return lk

    def _enforce_global_cap_locked(
        self, max_bytes: int, protect_key: tuple[str, str] | None = None
    ) -> list[MarketFabric]:
        retired: list[MarketFabric] = []
        total = sum(f.nbytes for f in self._fabrics.values())
        if total <= max_bytes:
            return retired
        victims = sorted(
            ((k, f) for k, f in self._fabrics.items() if k != protect_key),
            key=lambda kv: kv[1].last_access,
        )
        for k, f in victims:
            if total <= max_bytes:
                break
            popped = self._fabrics.pop(k, None)
            if popped is not None:
                retired.append(popped)
            total -= f.nbytes
        return retired

    def _collect_keep_names(self, cache_dir: Path, extra_keep: set[str] | None = None) -> set[str]:
        keep: set[str] = set(extra_keep or ())
        manifest_path = cache_dir / "manifest.json"
        if manifest_path.is_file():
            try:
                m = _json_loads(manifest_path.read_bytes())
                if m.get("bin_file"):
                    keep.add(str(m["bin_file"]))
                if m.get("aux_file"):
                    keep.add(str(m["aux_file"]))
            except (OSError, ValueError, TypeError, KeyError) as exc:
                logger.warning("Failed to read MarketFabric manifest %s during cleanup: %s", manifest_path, exc)
        with self._lock:
            live_list = list(self._live_instances)
        try:
            resolved_cdir = cache_dir.resolve()
        except OSError:
            resolved_cdir = cache_dir
        for lf in live_list:
            if lf.mmap_bin_path:
                bp = Path(lf.mmap_bin_path)
                try:
                    same_dir = bp.parent.resolve() == resolved_cdir
                except OSError:
                    same_dir = bp.parent == cache_dir
                if same_dir:
                    keep.add(bp.name)
                    if lf.mmap_aux_path:
                        keep.add(Path(lf.mmap_aux_path).name)
        del live_list
        return keep

    def _retire_and_cleanup(
        self,
        retired: list[MarketFabric],
        *,
        active_cache_dir: Path | None = None,
        active_keep_names: set[str] | None = None,
    ) -> None:
        """Close retired `np.memmap` handles (when no external references remain) BEFORE unlinking old `.bin` files."""
        if retired:
            gc.collect()
        cleanup_dirs: list[Path] = []
        if active_cache_dir is not None:
            cleanup_dirs.append(active_cache_dir)
        closed_any_mm = False
        while retired:
            r_fab = retired.pop()
            c_dir = _resolve_mmap_cache_dir(r_fab.data_dir, r_fab.market)
            if c_dir is not None and c_dir not in cleanup_dirs:
                cleanup_dirs.append(c_dir)
            # `r_fab` is popped from `retired` and already removed from `self._fabrics`:
            # refcount == 2 (1 for `r_fab` + 1 for `getrefcount` arg) iff NO external caller holds `r_fab`.
            if sys.getrefcount(r_fab) <= 2:
                with self._lock:
                    self._live_instances.discard(r_fab)
                mm = r_fab._detach_mmap_handles()
                del r_fab
                if mm is not None:
                    gc.collect()
                    if sys.getrefcount(mm) <= 2:
                        with suppress(BufferError, ValueError, OSError):
                            mm.close()
                            closed_any_mm = True
                    del mm
            else:
                del r_fab
        if closed_any_mm:
            gc.collect()
        for c_dir in cleanup_dirs:
            extra = active_keep_names if c_dir == active_cache_dir else None
            keep = self._collect_keep_names(c_dir, extra)
            _cleanup_old_mmap_generations(c_dir, keep)

    def evict_idle(self, *, now: float | None = None) -> int:
        if self._idle_ttl_sec <= 0:
            return 0
        ts = time.time() if now is None else now
        retired: list[MarketFabric] = []
        with self._lock:
            stale = [k for k, f in self._fabrics.items() if (ts - f.last_access) >= self._idle_ttl_sec]
            for k in stale:
                popped = self._fabrics.pop(k, None)
                if popped is not None:
                    retired.append(popped)
        removed = len(retired)
        if retired:
            self._retire_and_cleanup(retired)
            gc.collect()
        return removed

    def get(
        self,
        data_dir: str | Path,
        market: str = "CN",
        *,
        auto_load: bool = True,
        max_ram_mb: int | None = None,
    ) -> MarketFabric | None:
        resolved = str(Path(data_dir).expanduser().resolve())
        mkt = str(market or "CN").upper()
        key = (resolved, mkt)
        cap_mb = int(max_ram_mb if max_ram_mb is not None else self._max_ram_mb)
        cap_bytes = max(64, cap_mb) * 1024 * 1024
        cur_sig = _db_signature(resolved)

        with self._lock:
            existing = self._fabrics.get(key)
            if existing is not None and existing.db_sig == cur_sig and cur_sig[0] is not None:
                existing.touch()
                self._hits += 1
                return existing
            if not auto_load or cur_sig[0] is None:
                if existing is not None and cur_sig[0] is None:
                    self._fabrics.pop(key, None)
                return None

        key_lock = self._get_key_lock(key)
        with key_lock:
            cur_sig = _db_signature(resolved)
            if cur_sig[0] is None:
                return None
            with self._lock:
                existing = self._fabrics.get(key)
                if existing is not None and existing.db_sig == cur_sig:
                    existing.touch()
                    self._hits += 1
                    return existing

            # 1. Zero-DuckDB cold start via content-verified persistent `np.memmap` cache!
            if existing is None:
                mmap_fab = _load_fabric_from_mmap(resolved, mkt, cur_sig, cap_bytes=cap_bytes)
                if mmap_fab is not None:
                    with self._lock:
                        self._fabrics[key] = mmap_fab
                        self._live_instances.add(mmap_fab)
                        evicted = self._enforce_global_cap_locked(cap_bytes, protect_key=key)
                        self._mmap_hits += 1
                        self._misses += 1
                        self._ensure_reaper()
                    if evicted:
                        self._retire_and_cleanup(evicted)
                    return mmap_fab

            # 2. Tail-patch or full build from DuckDB (locking market.duckdb + fundamentals.duckdb in canonical order)
            market_db = resolve_duckdb_path(resolved, create_dir=False)
            fund_db = market_db.with_name("fundamentals.duckdb")
            has_fdb = cur_sig[1] is not None and fund_db.is_file()
            lock_paths = [market_db, fund_db] if has_fdb else [market_db]

            patched: MarketFabric | None = None
            fabric: MarketFabric | None = None
            with acquire_db_locks(lock_paths, mode="read"), DuckDBStore(resolved, read_only=True) as store:
                if store.missing:
                    return None
                fdb_attached = _attach_fdb_if_exists(store.conn, fund_db) if has_fdb else False
                if existing is not None:
                    patched = _try_tail_patch(
                        existing,
                        store,
                        cur_sig,
                        max_ram_bytes=cap_bytes,
                        fundamentals_attached=fdb_attached,
                    )
                if patched is None:
                    next_epoch = (existing.epoch + 1) if existing is not None else 1
                    fabric = _build_fabric_from_store(
                        store,
                        resolved,
                        mkt,
                        cur_sig,
                        max_ram_bytes=cap_bytes,
                        epoch=next_epoch,
                        fundamentals_attached=fdb_attached,
                    )

            if patched is not None:
                is_patch = existing is not None and patched.epoch > existing.epoch
                patched = _persist_and_mmap_fabric(
                    patched,
                    cap_bytes=cap_bytes,
                    reuse_existing_files_only_manifest=not is_patch,
                    defer_cleanup=True,
                )
                retired_p: list[MarketFabric] = []
                with self._lock:
                    prev_p = self._fabrics.get(key)
                    self._fabrics[key] = patched
                    self._live_instances.add(patched)
                    retired_p.extend(self._enforce_global_cap_locked(cap_bytes, protect_key=key))
                    if is_patch:
                        self._tail_patches += 1
                    else:
                        self._hits += 1
                    self._ensure_reaper()
                if (
                    prev_p is not None
                    and prev_p is not patched
                    and (
                        prev_p.mmap_bin_path != patched.mmap_bin_path
                        or (prev_p._base_memmap is not None and prev_p._base_memmap is not patched._base_memmap)
                    )
                    and prev_p not in retired_p
                ):
                    retired_p.append(prev_p)
                prev_p = None
                existing = None
                p_cdir = _resolve_mmap_cache_dir(patched.data_dir, patched.market)
                p_keep = set()
                if patched.mmap_bin_path:
                    p_keep.add(Path(patched.mmap_bin_path).name)
                if patched.mmap_aux_path:
                    p_keep.add(Path(patched.mmap_aux_path).name)
                self._retire_and_cleanup(retired_p, active_cache_dir=p_cdir if is_patch else None, active_keep_names=p_keep)
                return patched

            if fabric is None:
                return None

            fabric = _persist_and_mmap_fabric(fabric, cap_bytes=cap_bytes, defer_cleanup=True)
            retired_f: list[MarketFabric] = []
            with self._lock:
                prev_f = self._fabrics.get(key)
                was_reload = prev_f is not None
                self._fabrics[key] = fabric
                self._live_instances.add(fabric)
                retired_f.extend(self._enforce_global_cap_locked(cap_bytes, protect_key=key))
                if was_reload:
                    self._reloads += 1
                else:
                    self._misses += 1
                self._ensure_reaper()
            if (
                prev_f is not None
                and prev_f is not fabric
                and (
                    prev_f.mmap_bin_path != fabric.mmap_bin_path
                    or (prev_f._base_memmap is not None and prev_f._base_memmap is not fabric._base_memmap)
                )
                and prev_f not in retired_f
            ):
                retired_f.append(prev_f)
            prev_f = None
            existing = None
            f_cdir = _resolve_mmap_cache_dir(fabric.data_dir, fabric.market)
            f_keep = set()
            if fabric.mmap_bin_path:
                f_keep.add(Path(fabric.mmap_bin_path).name)
            if fabric.mmap_aux_path:
                f_keep.add(Path(fabric.mmap_aux_path).name)
            self._retire_and_cleanup(retired_f, active_cache_dir=f_cdir, active_keep_names=f_keep)
            return fabric

    def release(self, data_dir: str | Path | None = None) -> dict[str, Any]:
        with self.rw_lock.write_lock():
            target = str(Path(data_dir).expanduser().resolve()) if data_dir else None
            released = 0
            freed_bytes = 0
            to_detach: list[MarketFabric] = []
            with self._lock:
                keys = [k for k in list(self._fabrics) if target is None or k[0] == target]
                for k in keys:
                    fab = self._fabrics.pop(k, None)
                    if fab is not None:
                        released += 1
                        freed_bytes += fab.nbytes
                        to_detach.append(fab)
                for live_fab in list(self._live_instances):
                    if target is None or live_fab.data_dir == target:
                        if live_fab not in to_detach:
                            to_detach.append(live_fab)
                        self._live_instances.discard(live_fab)
                remaining = len(self._fabrics)
            raw_mms: list[Any] = []
            for fab in to_detach:
                mm = fab._detach_mmap_handles()
                if mm is not None:
                    raw_mms.append(mm)
            del to_detach
            gc.collect()
            deferred_handles = 0
            for idx_mm in range(len(raw_mms)):
                mm = raw_mms[idx_mm]
                raw_mms[idx_mm] = None
                if sys.getrefcount(mm) > 2:
                    # An external caller still holds a live ndarray slice / memoryview over this mmap:
                    # defer unmapping until its refcount drops to 0 (prevents UnmapViewOfFile under live views!).
                    deferred_handles += 1
                    del mm
                    continue
                try:
                    mm.close()
                except BufferError:
                    deferred_handles += 1
                except (ValueError, OSError):
                    pass
                del mm
            del raw_mms
            gc.collect()
            return {
                "releasedEntries": released,
                "freedBytes": freed_bytes,
                "freedMb": round(freed_bytes / (1024 * 1024), 2),
                "remainingEntries": remaining,
                "deferredHandles": deferred_handles,
            }

    def stats(self) -> dict[str, Any]:
        with self._lock:
            total_bytes = sum(f.nbytes for f in self._fabrics.values())
            private_bytes = sum(0 if f.mmap_backed else f.nbytes for f in self._fabrics.values())
            entries = [
                {
                    "dataDir": k[0],
                    "market": k[1],
                    "shape": list(f.shape),
                    "epoch": f.epoch,
                    "bytes": f.nbytes,
                    "mb": round(f.nbytes / (1024 * 1024), 2),
                    "mmapBacked": f.mmap_backed,
                    "mmapBinPath": f.mmap_bin_path,
                    "minDate": f.min_trade_date,
                    "maxDate": f.max_trade_date,
                    "trimmedOldest": f.trimmed_oldest,
                }
                for k, f in self._fabrics.items()
            ]
            return {
                "entries": len(self._fabrics),
                "details": entries,
                "totalBytes": total_bytes,
                "totalMb": round(total_bytes / (1024 * 1024), 2),
                "privateBytes": private_bytes,
                "privateMb": round(private_bytes / (1024 * 1024), 2),
                "maxRamMb": self._max_ram_mb,
                "hits": self._hits,
                "mmapHits": self._mmap_hits,
                "misses": self._misses,
                "tailPatches": self._tail_patches,
                "reloads": self._reloads,
            }


MarketFabricManager = _FabricRegistry
_REGISTRY = _FabricRegistry()


def get_market_fabric(
    data_dir: str | Path,
    market: str = "CN",
    *,
    auto_load: bool = True,
    max_ram_mb: int = _DEFAULT_MAX_RAM_MB,
) -> MarketFabric | None:
    """Return an immutable MarketFabric for `(data_dir, market)`, loading from OS `np.memmap` or DuckDB on demand."""
    return _REGISTRY.get(data_dir, market=market, auto_load=auto_load, max_ram_mb=max_ram_mb)


def release_market_fabric(data_dir: str | Path | None = None) -> dict[str, Any]:
    """Release cached MarketFabric tensors & close Windows `np.memmap` handles cleanly."""
    return _REGISTRY.release(data_dir=data_dir)


def market_fabric_stats() -> dict[str, Any]:
    """Return live memory/mmap usage, epoch, hit/mmapHit/miss, and tail-patch metrics for MarketFabric."""
    return _REGISTRY.stats()
