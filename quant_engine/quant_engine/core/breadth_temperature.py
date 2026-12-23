"""Constituent breadth & flow participation engine (v2) backed by read-only DuckDB.

Aligned 100% with the empirical research methodology (00_行情温度与仓位公式.md,
05_历史成员重建说明.md, temperature_replay.py):
- Strictly read-only DuckDB access (never creates files or directories).
- Exact ``universe_members`` constituent resolution (never fabricates hs300/zz500/zz1000/sp500 from bars_daily).
- Survivor-bias-free point-in-time eligible denominators for ``cn_all`` when lifecycle metadata
  (``list_date`` + ``delist_date`` including delisted stocks) is populated in ``universe_members``/``security_meta``,
  returning ``basis='historical_constituents'``.
- Strict HFQ corporate-action adjustment for known raw A-share bars (fails closed to ``insufficient``
  if ``adjust_factors`` is missing or has no valid positive HFQ factors), preserving raw ``amount``.
- Market trading calendar alignment via ``trade_calendar`` (union with bar dates over ``[min_date, max_date]``)
  so whole-pool outage days remain ``NaN`` rows and naturally break MA50/MA200/shift(1)/F5 windows.
- Individual stock breadth ``B``: strict ``close > MA50`` / ``close > MA200`` on the exact
  same valid denominator (continuous 50/200 trading-day windows, zero forward-fill).
- Value-weighted up-volume flow ``F``: 5-day arithmetic mean of daily up-amount share
  (up=1.0, flat=0.5, down=0.0; continuous 2-day active closes, zero forward-fill).
- Strict coverage gate ``MIN_COVERAGE_RATIO = 0.85`` at both pool and daily B/F levels.
"""

from __future__ import annotations

import os
import re
import warnings
from bisect import bisect_left, bisect_right
from datetime import date
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from ..storage.db_lock import acquire_db_lock

import duckdb
import numpy as np
import pandas as pd

from ..storage.importers.baostock_sync import CN_INDEX_CODES
from ..storage.cn_universes import is_cn_ordinary_equity
from .accelerator import (
    accel_find_last_bar_rows,
    accel_fused_breadth_bf,
    accel_nanmedian_axis1,
    accel_rolling_2d,
)

FORMULA_VERSION = "v2"
RAW_HFQ_SOURCES = ("baostock_raw", "eastmoney_raw", "tencent_mirror_raw", "ricequant_rqalpha_202611_raw")

EXPECTED_COUNTS: dict[str, int] = {
    "hs300": 300,
    "zz500": 500,
    "zz1000": 1000,
    "sh": 0,
    "cyb": 100,
    "kc50": 50,
    "cn_all": 3000,
    "sp500": 500,
    "ndx100": 100,
    "dji": 30,
    "sox": 30,
    "iwm": 0,
    "hsi": 0,
    "hstech": 30,
    "hscei": 50,
}

# Variable-size indices (SSE Composite ~2,200+, Russell 2000 ~1,950, HSI ~85-100) derive exact
# expected count from the stored official roster, guarded by a minimum sanity floor.
MIN_ROSTER_COUNTS: dict[str, int] = {
    "sh": 1500,
    "iwm": 1500,
    "hsi": 70,
}

POOL_ALIASES: dict[str, str] = {
    "hs300": "hs300",
    "cn_hs300": "hs300",
    "csi300": "hs300",
    "zz500": "zz500",
    "cn_zz500": "zz500",
    "csi500": "zz500",
    "zz1000": "zz1000",
    "cn_zz1000": "zz1000",
    "csi1000": "zz1000",
    "sh": "sh",
    "cn_sh": "sh",
    "sh000001": "sh",
    "000001": "sh",
    "cyb": "cyb",
    "cn_cyb": "cyb",
    "sz399006": "cyb",
    "399006": "cyb",
    "kc50": "kc50",
    "cn_kc50": "kc50",
    "sh000688": "kc50",
    "000688": "kc50",
    "cn_all": "cn_all",
    "sp500": "sp500",
    "us_sp500": "sp500",
    "spx": "sp500",
    "ndx": "ndx100",
    "ndx100": "ndx100",
    "us_ndx100": "ndx100",
    "nasdaq100": "ndx100",
    "dji": "dji",
    "djia": "dji",
    "us_dji": "dji",
    "dow30": "dji",
    "sox": "sox",
    "us_sox": "sox",
    "iwm": "iwm",
    "us_iwm": "iwm",
    "rut": "iwm",
    "russell2000": "iwm",
    "hsi": "hsi",
    "hk_hsi": "hsi",
    "hstech": "hstech",
    "hk_hstech": "hstech",
    "hscei": "hscei",
    "hk_hscei": "hscei",
}

POOL_UNIVERSE_CANDIDATES: dict[str, tuple[str, ...]] = {
    "hs300": ("hs300", "cn_hs300"),
    "zz500": ("zz500", "cn_zz500"),
    "zz1000": ("zz1000", "cn_zz1000"),
    "sh": ("cn_sh", "sh"),
    "cyb": ("cn_cyb", "cyb"),
    "kc50": ("cn_kc50", "kc50"),
    "cn_all": ("cn_all",),
    "sp500": ("sp500", "us_sp500"),
    "ndx100": ("us_ndx100", "ndx100"),
    "dji": ("us_dji", "dji"),
    "sox": ("us_sox", "sox"),
    "iwm": ("us_iwm", "iwm"),
    "hsi": ("hk_hsi", "hsi"),
    "hstech": ("hk_hstech", "hstech"),
    "hscei": ("hk_hscei", "hscei"),
}

POOL_MARKETS: dict[str, str] = {
    "hs300": "CN",
    "zz500": "CN",
    "zz1000": "CN",
    "sh": "CN",
    "cyb": "CN",
    "kc50": "CN",
    "cn_all": "CN",
    "sp500": "US",
    "ndx100": "US",
    "dji": "US",
    "sox": "US",
    "iwm": "US",
    "hsi": "HK",
    "hstech": "HK",
    "hscei": "HK",
}

EXCLUDED_INDEX_CODES: set[str] = {
    *{s.upper() for s in CN_INDEX_CODES},
    "000985.SH",
    "399317.SZ",
    "SPY.US",
    "QQQ.US",
    "IWM.US",
    "DIA.US",
    "HSI.HK",
    "HSTECH.HK",
    "HSCEI.HK",
}

MIN_COVERAGE_RATIO = 0.85
MA_SHORT_WINDOW = 50
MA_LONG_WINDOW = 200
FLOW_SMOOTH_WINDOW = 5
FETCH_WARMUP_DAYS = 260


_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _normalize_as_of_date(as_of_date: str | None) -> str | None:
    if as_of_date is None:
        return None
    s = str(as_of_date).strip()
    if not s:
        return None
    if not _ISO_DATE_RE.fullmatch(s):
        raise ValueError(f"Invalid as_of_date (expected YYYY-MM-DD): {as_of_date!r}")
    date.fromisoformat(s)
    return s


def _round_clean(value: float, ndigits: int) -> float:
    rounded = round(float(value), ndigits)
    return 0.0 if rounded == 0.0 else rounded


def _insufficient(
    pool_id: str,
    covered_count: int,
    expected_count: int,
    *,
    roster_traceable: bool = False,
    partial_series: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    ratio = _round_clean(covered_count / expected_count, 4) if expected_count > 0 else 0.0
    out: dict[str, Any] = {
        "ok": True,
        "poolId": pool_id,
        "basis": "insufficient",
        "formulaVersion": FORMULA_VERSION,
        "coveredCount": int(covered_count),
        "expectedCount": int(expected_count),
        "coverageRatio": float(ratio),
        "rosterTraceable": bool(roster_traceable),
        "series": [],
    }
    if partial_series:
        out["partialSeries"] = partial_series
    return out


def _resolve_existing_db_file(db_path: str | Path) -> Path | None:
    """Resolve an existing DuckDB file path without ever creating files or directories."""
    p = Path(db_path).expanduser()
    if p.is_file():
        return p.resolve()
    if p.is_dir():
        for candidate in (p / "duckdb" / "market.duckdb", p / "market.duckdb"):
            if candidate.is_file():
                return candidate.resolve()
    return None


def _has_table(conn: duckdb.DuckDBPyConnection, table_name: str) -> bool:
    row = conn.execute(
        "SELECT count(*) FROM information_schema.tables "
        "WHERE lower(table_name) = lower(?) AND table_catalog = current_database()",
        [table_name],
    ).fetchone()
    return bool(row and row[0])


def _resolve_pool_snapshots(
    conn: duckdb.DuckDBPyConnection,
    raw_pool: str,
    canonical_pool: str,
    as_of_date: str,
) -> tuple[list[str], int, bool, list[tuple[str, set[str]]]]:
    """Load ALL causal snapshots <= as_of_date for non-PIT index pools."""
    expected = EXPECTED_COUNTS.get(canonical_pool, 0)
    candidates = tuple(
        dict.fromkeys([raw_pool, *POOL_UNIVERSE_CANDIDATES.get(canonical_pool, (canonical_pool,))])
    )
    if not _has_table(conn, "universe_member_snapshots"):
        return [], expected, False, []

    for uid in candidates:
        if not uid:
            continue
        rows = conn.execute(
            """
            SELECT CAST(snapshot_date AS VARCHAR) AS sd, symbol
            FROM universe_member_snapshots
            WHERE lower(universe_id) = lower(?)
              AND snapshot_date <= CAST(? AS DATE)
            ORDER BY snapshot_date ASC, symbol ASC
            """,
            [uid, as_of_date],
        ).fetchall()
        if not rows:
            continue
        by_date: dict[str, set[str]] = {}
        all_syms: set[str] = set()
        for raw_sd, raw_sym in rows:
            if not raw_sd or not raw_sym:
                continue
            sd = str(raw_sd)[:10]
            sym = str(raw_sym).strip()
            if not sym or sym.upper() in EXCLUDED_INDEX_CODES:
                continue
            by_date.setdefault(sd, set()).add(sym)
            all_syms.add(sym)
        timeline = [(sd, by_date[sd]) for sd in sorted(by_date) if by_date[sd]]
        if timeline and all_syms:
            latest_size = len(timeline[-1][1])
            min_roster = MIN_ROSTER_COUNTS.get(canonical_pool, 0)
            if min_roster > 0 and latest_size < min_roster:
                return [], min_roster, False, []
            if expected <= 0:
                expected = latest_size
            elif latest_size > expected:
                expected = latest_size
            return sorted(all_syms), expected, True, timeline
    return [], expected, False, []


def _resolve_pool_symbols(
    conn: duckdb.DuckDBPyConnection,
    raw_pool: str,
    canonical_pool: str,
    as_of_date: str | None = None,
) -> tuple[list[str], int, bool]:
    """Resolve constituent symbol list, expected count, and roster traceability for the pool.

    Index pools (hs300, zz500, zz1000, sp500) strictly require an exact roster match in
    ``universe_members`` (or ``universe_member_snapshots`` when ``as_of_date`` is set) so
    arbitrary stocks in ``bars_daily`` can never masquerade as an index's constituents.
    Only ``cn_all`` falls back to all CN stocks in ``bars_daily`` (against ``expected=3000``).
    """
    expected = EXPECTED_COUNTS.get(canonical_pool, 0)
    candidates = tuple(
        dict.fromkeys([raw_pool, *POOL_UNIVERSE_CANDIDATES.get(canonical_pool, (canonical_pool,))])
    )

    if as_of_date is not None and canonical_pool != "cn_all":
        syms, exp, traceable, _timeline = _resolve_pool_snapshots(
            conn, raw_pool, canonical_pool, as_of_date
        )
        return syms, exp, traceable

    cn_boards = {}
    if canonical_pool == "cn_all" and _has_table(conn, "security_meta"):
        meta_columns = {row[0] for row in conn.execute("DESCRIBE security_meta").fetchall()}
        board = "board_type" if "board_type" in meta_columns else "NULL"
        cn_boards = dict(conn.execute(f"SELECT symbol, {board} FROM security_meta WHERE upper(market) = 'CN'").fetchall())

    def eligible(value):
        symbol = str(value or "").strip().upper()
        return bool(symbol) and symbol not in EXCLUDED_INDEX_CODES and (
            canonical_pool != "cn_all" or is_cn_ordinary_equity(symbol, cn_boards.get(symbol))
        )

    if as_of_date is not None and canonical_pool == "cn_all":
        # Lifecycle masking below keeps delisted stocks on their eligible dates.
        union_syms = {symbol for symbol in cn_boards if eligible(symbol)}
        if _has_table(conn, "universe_members"):
            rows = conn.execute(
                "SELECT DISTINCT symbol FROM universe_members WHERE lower(universe_id) = 'cn_all'"
            ).fetchall()
            union_syms.update(str(r[0]).strip().upper() for r in rows if eligible(r[0]))
        if _has_table(conn, "universe_member_snapshots"):
            rows = conn.execute(
                """
                SELECT DISTINCT symbol
                FROM universe_member_snapshots
                WHERE lower(universe_id) = 'cn_all'
                  AND snapshot_date <= CAST(? AS DATE)
                """,
                [as_of_date],
            ).fetchall()
            union_syms.update(str(r[0]).strip().upper() for r in rows if eligible(r[0]))
        if union_syms:
            return sorted(union_syms), expected, True

    has_universe_table = _has_table(conn, "universe_members")
    if has_universe_table:
        for uid in candidates:
            if not uid:
                continue
            rows = conn.execute(
                "SELECT DISTINCT symbol FROM universe_members WHERE lower(universe_id) = lower(?) ORDER BY symbol",
                [uid],
            ).fetchall()
            syms = [str(r[0]).strip() for r in rows if eligible(r[0])]
            if syms:
                min_roster = MIN_ROSTER_COUNTS.get(canonical_pool, 0)
                if min_roster > 0 and len(syms) < min_roster:
                    return [], min_roster, False
                if expected <= 0:
                    expected = len(syms)
                elif canonical_pool != "cn_all" and len(syms) > expected:
                    expected = len(syms)
                return syms, expected, True

    if canonical_pool == "cn_all":
        if as_of_date is not None:
            rows = conn.execute(
                """
                SELECT DISTINCT symbol
                FROM bars_daily
                WHERE upper(market) = 'CN'
                  AND trade_date <= CAST(? AS DATE)
                ORDER BY symbol
                """,
                [as_of_date],
            ).fetchall()
        else:
            rows = conn.execute(
                "SELECT DISTINCT symbol FROM bars_daily WHERE upper(market) = 'CN' ORDER BY symbol"
            ).fetchall()
        syms = [str(r[0]).strip() for r in rows if eligible(r[0])]
        return syms, expected, bool(syms)

    return [], expected, False


def _load_cn_all_lifecycle(
    conn: duckdb.DuckDBPyConnection,
    candidate_symbols: list[str],
    as_of_date: str | None = None,
) -> tuple[dict[str, tuple[str | None, str | None]], bool]:
    """Load exact (list_date, delist_date) for cn_all symbols and check survivor-bias-free readiness."""
    if not candidate_symbols:
        return {}, False
    lifecycle: dict[str, tuple[str | None, str | None]] = {}

    if _has_table(conn, "security_meta"):
        rows = conn.execute(
            """
            SELECT symbol,
                   CAST(list_date AS VARCHAR) AS ld,
                   CAST(delist_date AS VARCHAR) AS dd
            FROM security_meta
            WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
            """,
            [candidate_symbols],
        ).fetchall()
        for sym, ld, dd in rows:
            s = str(sym).strip()
            lifecycle[s] = (
                str(ld)[:10] if ld else None,
                str(dd)[:10] if dd else None,
            )

    if _has_table(conn, "universe_members"):
        rows = conn.execute(
            """
            SELECT symbol,
                   CAST(list_date AS VARCHAR) AS ld,
                   CAST(delist_date AS VARCHAR) AS dd
            FROM universe_members
            WHERE lower(universe_id) = 'cn_all'
              AND symbol IN (SELECT unnest(?::VARCHAR[]))
            """,
            [candidate_symbols],
        ).fetchall()
        for sym, ld, dd in rows:
            s = str(sym).strip()
            prev_ld, prev_dd = lifecycle.get(s, (None, None))
            cur_ld = str(ld)[:10] if ld else prev_ld
            cur_dd = prev_dd or (str(dd)[:10] if dd else None)
            lifecycle[s] = (cur_ld, cur_dd)

    if as_of_date is not None and _has_table(conn, "universe_member_snapshots"):
        rows = conn.execute(
            """
            SELECT symbol,
                   CAST(list_date AS VARCHAR) AS ld,
                   CAST(delist_date AS VARCHAR) AS dd
            FROM universe_member_snapshots
            WHERE lower(universe_id) = 'cn_all'
              AND snapshot_date <= CAST(? AS DATE)
              AND symbol IN (SELECT unnest(?::VARCHAR[]))
            ORDER BY snapshot_date ASC
            """,
            [as_of_date, candidate_symbols],
        ).fetchall()
        for sym, ld, dd in rows:
            s = str(sym).strip()
            prev_ld, prev_dd = lifecycle.get(s, (None, None))
            cur_ld = prev_ld or (str(ld)[:10] if ld else None)
            cur_dd = prev_dd or (str(dd)[:10] if dd else None)
            lifecycle[s] = (cur_ld, cur_dd)

    if as_of_date is not None:
        filtered: dict[str, tuple[str | None, str | None]] = {}
        eligible_syms: list[str] = []
        for sym in candidate_symbols:
            ld, dd = lifecycle.get(sym, (None, None))
            if ld and ld > as_of_date:
                continue
            if dd and dd > as_of_date:
                dd = None
            filtered[sym] = (ld, dd)
            eligible_syms.append(sym)
        lifecycle = filtered
    else:
        eligible_syms = candidate_symbols

    with_list = sum(1 for sym in eligible_syms if lifecycle.get(sym, (None, None))[0])
    with_delist = sum(1 for sym in eligible_syms if lifecycle.get(sym, (None, None))[1])
    # Point-in-time survivor-bias-free mode activates strictly when >=90% of cn_all symbols carry
    # verified list_date AND historical delisted stocks (delist_date IS NOT NULL) are included.
    is_pit = len(eligible_syms) > 0 and (with_list / len(eligible_syms)) >= 0.90 and with_delist >= 1
    return lifecycle, is_pit


def _apply_causal_hfq_to_raw_bars(
    conn: duckdb.DuckDBPyConnection,
    bars: pd.DataFrame,
    raw_mask: pd.Series,
) -> pd.DataFrame:
    """Apply the most recent valid HFQ factor on or before each raw bar; preserve raw amount."""
    bars["close"] = pd.to_numeric(bars["close"], errors="coerce")
    valid_factors = pd.DataFrame()
    if _has_table(conn, "adjust_factors"):
        raw_symbols = sorted(bars.loc[raw_mask, "symbol"].astype(str).unique().tolist())
        raw_max_date = str(bars.loc[raw_mask, "trade_date"].astype(str).str.slice(0, 10).max())
        factors = conn.execute(
            """
            SELECT symbol,
                   CAST(trade_date AS VARCHAR) AS trade_date,
                   hfq_factor
            FROM adjust_factors
            WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
              AND trade_date <= CAST(? AS DATE)
            ORDER BY trade_date ASC
            """,
            [raw_symbols, raw_max_date],
        ).fetchdf()
        if not factors.empty:
            hfq_vals = pd.to_numeric(factors["hfq_factor"], errors="coerce").to_numpy(dtype=np.float64)
            valid_factors = factors.loc[np.isfinite(hfq_vals) & (hfq_vals > 0.0)].copy()

    if valid_factors.empty:
        bars.loc[raw_mask, "close"] = np.nan
        return bars

    raw_rows = bars.loc[raw_mask, ["symbol", "trade_date"]].copy()
    raw_rows["_row"] = raw_rows.index
    raw_rows["symbol"] = raw_rows["symbol"].astype(str)
    raw_rows["_dt"] = pd.to_datetime(raw_rows["trade_date"].astype(str).str.slice(0, 10)).astype("datetime64[ns]")

    ev = valid_factors[["symbol", "trade_date", "hfq_factor"]].copy()
    ev["symbol"] = ev["symbol"].astype(str)
    ev["_dt"] = pd.to_datetime(ev["trade_date"].astype(str).str.slice(0, 10)).astype("datetime64[ns]")
    ev["hfq_factor"] = pd.to_numeric(ev["hfq_factor"], errors="coerce")
    ev = ev.sort_values(["_dt", "symbol"], kind="stable").drop_duplicates(subset=["symbol", "_dt"], keep="last")

    aligned = pd.merge_asof(
        raw_rows.sort_values("_dt", kind="stable"),
        ev[["symbol", "_dt", "hfq_factor"]].sort_values("_dt", kind="stable"),
        on="_dt",
        by="symbol",
        direction="backward",
    )
    matched_hfq = aligned["hfq_factor"].to_numpy(dtype=np.float64)
    row_positions = aligned["_row"].to_numpy()
    ok_factor = np.isfinite(matched_hfq) & (matched_hfq > 0.0)

    if not np.all(ok_factor):
        bars.loc[row_positions[~ok_factor], "close"] = np.nan
    if np.any(ok_factor):
        ok_rows = row_positions[ok_factor]
        bars.loc[ok_rows, "close"] = bars.loc[ok_rows, "close"].to_numpy(dtype=np.float64) * matched_hfq[ok_factor]
    return bars


def _resolve_fabric_data_dir(resolved_db: Path) -> Path | None:
    try:
        from ..storage.duckdb_store import resolve_duckdb_path
        parent = resolved_db.parent
        cand = parent.parent if parent.name.lower() == "duckdb" else parent
        if resolve_duckdb_path(cand, create_dir=False).resolve() == resolved_db.resolve():
            return cand
    except Exception:
        return None
    return None


def _get_optional_fabric(resolved_db: Path, market: str | None):
    if not market or os.environ.get("SRW_DISABLE_MARKET_FABRIC") == "1":
        return None
    fabric_dir = _resolve_fabric_data_dir(resolved_db)
    if fabric_dir is None:
        return None
    try:
        from ..storage.market_fabric import get_market_fabric
        return get_market_fabric(fabric_dir, market=market, auto_load=True)
    except Exception:
        return None


def _rolling_mean_2d(mat: np.ndarray, window: int) -> np.ndarray:
    fast = accel_rolling_2d(mat, window, "mean")
    if fast is not None:
        return fast
    return pd.DataFrame(mat).rolling(window, min_periods=window).mean().to_numpy(dtype=np.float64)


def _rolling_mean_1d(arr: np.ndarray, window: int) -> np.ndarray:
    n = len(arr)
    out = np.full(n, np.nan, dtype=np.float64)
    if n < window or window <= 0:
        return out
    fin = np.isfinite(arr)
    safe = np.where(fin, arr, 0.0)
    cs = np.concatenate(([0.0], np.cumsum(safe)))
    cc = np.concatenate(([0], np.cumsum(fin.astype(np.int32))))
    ok = (cc[window:] - cc[:-window]) == window
    out[window - 1 :] = np.where(ok, (cs[window:] - cs[:-window]) / float(window), np.nan)
    return out


def _nanmedian_axis1(mat: np.ndarray) -> np.ndarray:
    fast = accel_nanmedian_axis1(mat)
    if fast is not None:
        return fast
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", category=RuntimeWarning)
        return np.nanmedian(mat, axis=1)


_BREADTH_COL_CACHE: dict[tuple[int, int, str], tuple[np.ndarray, list[str]]] = {}


def _cached_present_cols(fabric: Any, canonical: str, candidate_symbols: list[str]) -> tuple[np.ndarray, list[str]]:
    key = (id(fabric), int(getattr(fabric, "epoch", 0)), canonical)
    hit = _BREADTH_COL_CACHE.get(key)
    if hit is not None:
        return hit
    sym_map = fabric.symbol_to_idx
    present_syms: list[str] = []
    cols: list[int] = []
    for s in candidate_symbols:
        idx = sym_map.get(s)
        if idx is not None:
            present_syms.append(s)
            cols.append(idx)
    col_idx = np.asarray(cols, dtype=np.int64)
    if len(_BREADTH_COL_CACHE) > 32:
        _BREADTH_COL_CACHE.clear()
    _BREADTH_COL_CACHE[key] = (col_idx, present_syms)
    return col_idx, present_syms


def _try_fused_fabric_breadth(
    resolved_db: Path,
    raw_pool: str,
    canonical: str,
    target_days: int,
) -> dict[str, Any] | None:
    """Zero-DB-open, zero-copy fused Numba breadth B + flow F path for live (`as_of_date=None`) queries."""
    pool_market = POOL_MARKETS.get(canonical)
    fabric = _get_optional_fabric(resolved_db, pool_market)
    if fabric is None or not fabric.dates or not hasattr(fabric, "get_breadth_pool_meta"):
        return None
    meta = fabric.get_breadth_pool_meta(raw_pool or canonical)
    if meta is None:
        return None

    candidate_symbols: list[str] = meta["candidates"]
    expected_cfg = EXPECTED_COUNTS.get(canonical, 0)
    if not candidate_symbols:
        expected_count = int(meta["expected_count"]) if meta.get("expected_count") else expected_cfg
    elif expected_cfg <= 0:
        expected_count = len(candidate_symbols)
    elif canonical == "cn_all":
        expected_count = expected_cfg
    else:
        expected_count = max(expected_cfg, len(candidate_symbols))
    roster_traceable = bool(meta["roster_traceable"])
    lifecycle: dict[str, tuple[str | None, str | None]] = meta["lifecycle"]
    is_pit = bool(meta["is_pit"])
    cal_open_all: list[str] = meta["calendar_open_dates"]

    if not candidate_symbols or expected_count <= 0:
        return _insufficient(canonical, 0, expected_count, roster_traceable=roster_traceable)

    col_idx, present_syms = _cached_present_cols(fabric, canonical, candidate_symbols)
    if col_idx.size == 0:
        if not fabric.trimmed_oldest:
            return _insufficient(canonical, 0, expected_count, roster_traceable=roster_traceable)
        return None

    fetch_limit = target_days + FETCH_WARMUP_DAYS
    end_hi = len(fabric.dates)
    raw_close_full = fabric.fields["close"]
    amount_full = fabric.fields["amount"]
    susp_full = fabric.fields["is_suspended"]

    bar_rows = accel_find_last_bar_rows(raw_close_full, amount_full, susp_full, col_idx, end_hi, fetch_limit)
    if bar_rows is None:
        return None
    if bar_rows.size == 0:
        if not fabric.trimmed_oldest:
            return _insufficient(canonical, 0, expected_count, roster_traceable=roster_traceable)
        return None
    if fabric.trimmed_oldest and bar_rows.size < fetch_limit:
        return None

    start_pos = int(bar_rows[0])
    end_pos = int(bar_rows[-1])
    sub_fabric_dates = fabric.dates[start_pos : end_pos + 1]
    cal_min = fabric.dates[start_pos]
    cal_max = fabric.dates[end_pos]

    if cal_open_all:
        c_lo = bisect_left(cal_open_all, cal_min)
        c_hi = bisect_right(cal_open_all, cal_max)
        calendar_dates = cal_open_all[c_lo:c_hi]
    else:
        calendar_dates = []

    if bar_rows.size == len(sub_fabric_dates) and not calendar_dates:
        dates = sub_fabric_dates
        row_map = np.arange(len(dates), dtype=np.int32)
    else:
        all_bar_dates = {fabric.dates[int(r)] for r in bar_rows}
        dates = sorted(all_bar_dates | set(calendar_dates))
        if dates == sub_fabric_dates:
            row_map = np.arange(len(dates), dtype=np.int32)
        else:
            row_map = pd.Index(sub_fabric_dates).get_indexer(dates).astype(np.int32)

    n_dates = len(dates)
    n_p = int(col_idx.size)
    if n_dates == 0 or n_p == 0:
        return _insufficient(canonical, 0, expected_count, roster_traceable=roster_traceable)
    if n_dates < MA_LONG_WINDOW:
        # Preserve exact coveredCount reported when history is shorter than MA200
        sl_s = slice(start_pos, end_pos + 1)
        rc_s = raw_close_full[sl_s][:, col_idx]
        hf_s = fabric.fields["hfq_factor"][sl_s][:, col_idx]
        has_h = fabric.fields["has_hfq_factor"][sl_s][:, col_idx]
        is_r = fabric.fields["is_raw_hfq"][sl_s][:, col_idx]
        eff_c = np.where(is_r, np.where(has_h & np.isfinite(hf_s) & (hf_s > 0.0), rc_s * hf_s, np.nan), rc_s)
        cov_cnt = int((np.isfinite(eff_c) & (eff_c > 0.0)).any(axis=0).sum())
        return _insufficient(canonical, cov_cnt, expected_count, roster_traceable=roster_traceable)

    # Compute exact PIT denominator and per-symbol [list_row, delist_row) bounds in O(N log T)
    if is_pit:
        diff_arr = np.zeros(n_dates + 1, dtype=np.int64)
        for sym in candidate_symbols:
            ld, dd = lifecycle.get(sym, (None, None))
            if not ld:
                continue
            lo_r = bisect_left(dates, ld)
            hi_r = bisect_right(dates, dd) if dd else n_dates
            if lo_r < hi_r:
                diff_arr[lo_r] += 1
                diff_arr[hi_r] -= 1
        expected_on_day = np.cumsum(diff_arr[:n_dates]).astype(np.float64)
        list_row = np.full(n_p, n_dates, dtype=np.int32)
        delist_row = np.zeros(n_p, dtype=np.int32)
        for j, sym in enumerate(present_syms):
            ld, dd = lifecycle.get(sym, (None, None))
            if not ld:
                continue
            list_row[j] = bisect_left(dates, ld)
            delist_row[j] = bisect_right(dates, dd) if dd else n_dates
    else:
        expected_on_day = np.full(n_dates, float(expected_count), dtype=np.float64)
        list_row = np.zeros(n_p, dtype=np.int32)
        delist_row = np.full(n_p, n_dates, dtype=np.int32)
        if canonical == "cn_all" and lifecycle:
            for j, sym in enumerate(present_syms):
                ld, dd = lifecycle.get(sym, (None, None))
                if ld:
                    list_row[j] = bisect_left(dates, ld)
                if dd:
                    delist_row[j] = bisect_right(dates, dd)

    sl = slice(start_pos, end_pos + 1)
    fused = accel_fused_breadth_bf(
        raw_close_full[sl],
        fabric.fields["hfq_factor"][sl],
        fabric.fields["has_hfq_factor"][sl],
        fabric.fields["is_raw_hfq"][sl],
        amount_full[sl],
        susp_full[sl],
        col_idx,
        row_map,
        list_row,
        delist_row,
        MA_SHORT_WINDOW,
        MA_LONG_WINDOW,
    )
    if fused is None:
        return None

    (
        n_breadth,
        above50,
        above200,
        n_flow,
        total_amount,
        up_amount,
        median_daily_ret,
        pre_covered,
        post_covered,
    ) = fused

    if (pre_covered / expected_count) < MIN_COVERAGE_RATIO:
        return _insufficient(canonical, int(pre_covered), expected_count, roster_traceable=roster_traceable)
    covered_count = int(post_covered)
    if (covered_count / expected_count) < MIN_COVERAGE_RATIO:
        return _insufficient(canonical, covered_count, expected_count, roster_traceable=roster_traceable)

    with np.errstate(divide="ignore", invalid="ignore"):
        daily_coverage_b = np.where(expected_on_day > 0.0, n_breadth / expected_on_day, 0.0)
        b50_pct = np.where(n_breadth > 0, (above50 / n_breadth) * 100.0, np.nan)
        b200_pct = np.where(n_breadth > 0, (above200 / n_breadth) * 100.0, np.nan)
        b_score = np.where(daily_coverage_b >= MIN_COVERAGE_RATIO, 0.6 * b50_pct + 0.4 * b200_pct, np.nan)

        flow_coverage = np.where(expected_on_day > 0.0, n_flow / expected_on_day, 0.0)
        f_raw = np.where(
            (flow_coverage >= MIN_COVERAGE_RATIO) & (total_amount > 0.0),
            (up_amount / total_amount) * 100.0,
            np.nan,
        )
    f_score = _rolling_mean_1d(f_raw, FLOW_SMOOTH_WINDOW)

    series: list[dict[str, Any]] = []
    partial_series: list[dict[str, Any]] = []
    last_valid_idx = -1
    for i in range(MA_LONG_WINDOW - 1, n_dates):
        bs = b_score[i]
        fs = f_score[i]
        fr = f_raw[i]
        b50 = b50_pct[i]
        b200 = b200_pct[i]
        mdr = median_daily_ret[i]
        b_ok = (
            daily_coverage_b[i] >= MIN_COVERAGE_RATIO
            and np.isfinite(bs)
            and np.isfinite(b50)
            and np.isfinite(b200)
        )
        f_ok = flow_coverage[i] >= MIN_COVERAGE_RATIO and np.isfinite(fs) and np.isfinite(fr)
        if b_ok and f_ok and np.isfinite(mdr):
            last_valid_idx = i
            item: dict[str, Any] = {
                "date": dates[i],
                "b": _round_clean(bs, 2),
                "f": _round_clean(fs, 2),
                "fRaw": _round_clean(fr, 2),
                "b50Pct": _round_clean(b50, 2),
                "b200Pct": _round_clean(b200, 2),
                "medianDailyRetPct": _round_clean(mdr, 2),
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
            }
            if is_pit:
                item["nMembers"] = int(expected_on_day[i])
            series.append(item)
        elif b_ok:
            p_item: dict[str, Any] = {
                "date": dates[i],
                "b": _round_clean(bs, 2),
                "f": None,
                "fRaw": None,
                "b50Pct": _round_clean(b50, 2),
                "b200Pct": _round_clean(b200, 2),
                "medianDailyRetPct": _round_clean(mdr, 2) if np.isfinite(mdr) else None,
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
                "partialFactor": "breadth_only",
            }
            if is_pit:
                p_item["nMembers"] = int(expected_on_day[i])
            partial_series.append(p_item)
        elif f_ok:
            p_item = {
                "date": dates[i],
                "b": None,
                "f": _round_clean(fs, 2),
                "fRaw": _round_clean(fr, 2),
                "b50Pct": None,
                "b200Pct": None,
                "medianDailyRetPct": _round_clean(mdr, 2) if np.isfinite(mdr) else None,
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
                "partialFactor": "flow_only",
            }
            if is_pit:
                p_item["nMembers"] = int(expected_on_day[i])
            partial_series.append(p_item)

    if not series:
        return _insufficient(
            canonical,
            covered_count,
            expected_count,
            roster_traceable=roster_traceable,
            partial_series=partial_series[-target_days:] if partial_series else None,
        )

    if is_pit and last_valid_idx >= 0:
        out_expected = int(expected_on_day[last_valid_idx])
        out_covered = int(n_breadth[last_valid_idx])
        out_ratio = _round_clean(daily_coverage_b[last_valid_idx], 4)
        out_basis = "historical_constituents"
    else:
        out_expected = int(expected_count)
        out_covered = int(covered_count)
        out_ratio = _round_clean(covered_count / expected_count, 4)
        out_basis = "current_roster_breadth"

    return {
        "ok": True,
        "poolId": canonical,
        "basis": out_basis,
        "formulaVersion": FORMULA_VERSION,
        "coveredCount": out_covered,
        "expectedCount": out_expected,
        "coverageRatio": float(out_ratio),
        "rosterTraceable": roster_traceable,
        "series": series[-target_days:],
        "partialSeries": partial_series[-target_days:],
    }


def load_pool_panel(
    db_path: str | Path,
    pool_id: str,
    *,
    fetch_limit: int,
    as_of_date: str | None = None,
) -> dict[str, Any]:
    """Load read-only DuckDB (T x N) active_close, active_amount, and denominator arrays for a pool.

    Shared by both ``breadth_temperature`` and ``market_stress`` so both engines operate on the
    exact same HFQ-adjusted, calendar-aligned, survivor-bias-free panel.
    """
    as_of_norm = _normalize_as_of_date(as_of_date)
    raw_pool = str(pool_id or "").strip().lower()
    canonical = POOL_ALIASES.get(raw_pool, raw_pool)
    expected_default = EXPECTED_COUNTS.get(canonical, 0)

    resolved_db = _resolve_existing_db_file(db_path)
    if resolved_db is None or not canonical:
        return {"ok": False, "canonical": canonical or raw_pool, "coveredCount": 0, "expectedCount": expected_default, "rosterTraceable": False}

    pool_market = POOL_MARKETS.get(canonical)
    # Acquire immutable MarketFabric snapshot BEFORE entering DB read lock (zero lock nesting!)
    fabric = _get_optional_fabric(resolved_db, pool_market)

    all_bar_dates: set[str] = set()
    calendar_dates: list[str] = []
    lifecycle: dict[str, tuple[str | None, str | None]] = {}
    is_pit = False
    roster_traceable = False
    snapshot_timeline: list[tuple[str, set[str]]] = []
    candidate_symbols: list[str] = []
    expected_count = expected_default
    used_fabric = False
    fabric_dates: list[str] = []
    fabric_symbols: list[str] = []
    fabric_close: np.ndarray | None = None
    fabric_amount: np.ndarray | None = None
    fabric_susp: np.ndarray | None = None
    covered_symbols: list[str] = []
    covered_count = 0
    bars: pd.DataFrame | None = None

    resources = ExitStack()
    try:
        resources.enter_context(acquire_db_lock(resolved_db, "read"))
        conn = resources.enter_context(duckdb.connect(str(resolved_db), read_only=True))
        if not _has_table(conn, "bars_daily"):
            return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_default, "rosterTraceable": False}

        if as_of_norm is not None and canonical != "cn_all":
            candidate_symbols, expected_count, roster_traceable, snapshot_timeline = _resolve_pool_snapshots(
                conn, raw_pool, canonical, as_of_norm
            )
        else:
            candidate_symbols, expected_count, roster_traceable = _resolve_pool_symbols(
                conn, raw_pool, canonical, as_of_date=as_of_norm
            )
        if not candidate_symbols or expected_count <= 0:
            return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

        if canonical == "cn_all":
            lifecycle, is_pit = _load_cn_all_lifecycle(conn, candidate_symbols, as_of_date=as_of_norm)
            if as_of_norm is not None:
                candidate_symbols = [sym for sym in candidate_symbols if sym in lifecycle]
                if not candidate_symbols:
                    return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": False}

        if fabric is not None and fabric.dates:
            end_hi = bisect_right(fabric.dates, as_of_norm) if as_of_norm is not None else len(fabric.dates)
            if end_hi > 0:
                present_syms = [s for s in candidate_symbols if s in fabric.symbol_to_idx]
                if not present_syms:
                    if not fabric.trimmed_oldest:
                        return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": roster_traceable}
                else:
                    col_idx = np.array([fabric.symbol_to_idx[s] for s in present_syms], dtype=np.int64)
                    close_w = fabric.fields["close"][:end_hi, col_idx]
                    amt_w = fabric.fields["amount"][:end_hi, col_idx]
                    susp_w = fabric.fields["is_suspended"][:end_hi, col_idx]
                    row_has_bar = (np.isfinite(close_w) | np.isfinite(amt_w) | susp_w).any(axis=1)
                    bar_rows = np.flatnonzero(row_has_bar)
                    if bar_rows.size == 0:
                        if not fabric.trimmed_oldest:
                            return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": roster_traceable}
                    elif (not fabric.trimmed_oldest) or (bar_rows.size >= int(fetch_limit)):
                        used_fabric = True
                        start_pos = int(bar_rows[-min(int(bar_rows.size), int(fetch_limit))])
                        end_pos = int(bar_rows[-1])
                        sliced = fabric.slice_breadth_panel(
                            present_syms,
                            fabric.dates[start_pos],
                            fabric.dates[end_pos],
                        )
                        sub_dates = sliced["dates"]
                        raw_c = sliced["raw_close"]
                        hfq_c = sliced["hfq_close"]
                        amt_c = sliced["amount"]
                        susp_c = sliced["is_suspended"]
                        has_bar_2d = np.isfinite(raw_c) | np.isfinite(amt_c) | susp_c

                        pre_valid = (np.isfinite(raw_c) & (raw_c > 0.0)).any(axis=0)
                        pre_cov_cnt = int(pre_valid.sum())
                        if (pre_cov_cnt / expected_count) < MIN_COVERAGE_RATIO:
                            return {"ok": False, "canonical": canonical, "coveredCount": pre_cov_cnt, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

                        if snapshot_timeline:
                            snap_dates_only = [sd for sd, _ in snapshot_timeline]
                            snap_col_masks = [
                                np.array([s in active_syms for s in present_syms], dtype=bool)
                                for _, active_syms in snapshot_timeline
                            ]
                            all_bar_dates = set()
                            for i_row, td_raw in enumerate(sub_dates):
                                pos = bisect_right(snap_dates_only, td_raw) - 1
                                m_cols = snap_col_masks[pos if pos >= 0 else 0]
                                if (has_bar_2d[i_row] & m_cols).any():
                                    all_bar_dates.add(td_raw)
                            if not all_bar_dates:
                                all_bar_dates = {sub_dates[i_row] for i_row in np.flatnonzero(has_bar_2d.any(axis=1))}
                        else:
                            all_bar_dates = {sub_dates[i_row] for i_row in np.flatnonzero(has_bar_2d.any(axis=1))}

                        cal_min = min(all_bar_dates) if all_bar_dates else ""
                        cal_max = max(all_bar_dates) if all_bar_dates else ""
                        if as_of_norm is not None and cal_max:
                            cal_max = min(cal_max, as_of_norm)
                        if snapshot_timeline and cal_max and cal_max < snapshot_timeline[0][0]:
                            return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": False}

                        post_valid = (np.isfinite(hfq_c) & (hfq_c > 0.0)).any(axis=0)
                        post_indices = np.flatnonzero(post_valid)
                        covered_symbols = sorted(present_syms[int(j)] for j in post_indices)
                        covered_count = len(covered_symbols)
                        if (covered_count / expected_count) < MIN_COVERAGE_RATIO:
                            return {
                                "ok": False,
                                "canonical": canonical,
                                "coveredCount": covered_count,
                                "expectedCount": expected_count,
                                "rosterTraceable": roster_traceable,
                            }

                        if pool_market and _has_table(conn, "trade_calendar") and cal_min and cal_max:
                            cal_rows = conn.execute(
                                """
                                SELECT DISTINCT CAST(trade_date AS VARCHAR) AS td
                                FROM trade_calendar
                                WHERE upper(market) = ?
                                  AND coalesce(is_open, TRUE)
                                  AND trade_date >= CAST(? AS DATE)
                                  AND trade_date <= CAST(? AS DATE)
                                ORDER BY trade_date ASC
                                """,
                                [pool_market, cal_min, cal_max],
                            ).fetchall()
                            calendar_dates = [str(r[0])[:10] for r in cal_rows if r and r[0]]

                        sym_pos_map = {s: idx for idx, s in enumerate(present_syms)}
                        keep_cols = np.array([sym_pos_map[s] for s in covered_symbols], dtype=np.int64)
                        fabric_dates = sub_dates
                        fabric_symbols = covered_symbols
                        fabric_close = hfq_c[:, keep_cols]
                        fabric_amount = amt_c[:, keep_cols]
                        fabric_susp = susp_c[:, keep_cols]

        if not used_fabric:
            mkt_clause = " AND upper(market) = ?" if pool_market else ""
            mkt_params = [pool_market] if pool_market else []
            if as_of_norm is not None:
                date_rows = conn.execute(
                    f"""
                    SELECT CAST(trade_date AS VARCHAR) AS td
                    FROM (
                        SELECT DISTINCT trade_date
                        FROM bars_daily
                        WHERE symbol IN (SELECT unnest(?::VARCHAR[])){mkt_clause}
                          AND trade_date <= CAST(? AS DATE)
                        ORDER BY trade_date DESC
                        LIMIT ?
                    ) t
                    ORDER BY trade_date ASC
                    """,
                    [candidate_symbols, *mkt_params, as_of_norm, int(fetch_limit)],
                ).fetchall()
            else:
                date_rows = conn.execute(
                    f"""
                    SELECT CAST(trade_date AS VARCHAR) AS td
                    FROM (
                        SELECT DISTINCT trade_date
                        FROM bars_daily
                        WHERE symbol IN (SELECT unnest(?::VARCHAR[])){mkt_clause}
                        ORDER BY trade_date DESC
                        LIMIT ?
                    ) t
                    ORDER BY trade_date ASC
                    """,
                    [candidate_symbols, *mkt_params, int(fetch_limit)],
                ).fetchall()

            if not date_rows:
                return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

            min_date = str(date_rows[0][0])[:10]
            if as_of_norm is not None:
                bars = conn.execute(
                    f"""
                    SELECT symbol,
                           CAST(trade_date AS VARCHAR) AS trade_date,
                           close,
                           amount,
                           coalesce(is_suspended, FALSE) AS is_suspended,
                           coalesce(source, '') AS source
                    FROM bars_daily
                    WHERE symbol IN (SELECT unnest(?::VARCHAR[])){mkt_clause}
                      AND trade_date >= CAST(? AS DATE)
                      AND trade_date <= CAST(? AS DATE)
                    """,
                    [candidate_symbols, *mkt_params, min_date, as_of_norm],
                ).fetchdf()
            else:
                bars = conn.execute(
                    f"""
                    SELECT symbol,
                           CAST(trade_date AS VARCHAR) AS trade_date,
                           close,
                           amount,
                           coalesce(is_suspended, FALSE) AS is_suspended,
                           coalesce(source, '') AS source
                    FROM bars_daily
                    WHERE symbol IN (SELECT unnest(?::VARCHAR[])){mkt_clause}
                      AND trade_date >= CAST(? AS DATE)
                    """,
                    [candidate_symbols, *mkt_params, min_date],
                ).fetchdf()

            if bars.empty:
                return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

            close_probe = pd.to_numeric(bars["close"], errors="coerce").to_numpy(dtype=np.float64)
            valid_close_mask = np.isfinite(close_probe) & (close_probe > 0.0)
            covered_symbols = sorted(bars.loc[valid_close_mask, "symbol"].dropna().astype(str).unique().tolist())
            covered_count = len(covered_symbols)
            if (covered_count / expected_count) < MIN_COVERAGE_RATIO:
                return {"ok": False, "canonical": canonical, "coveredCount": covered_count, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

            bars_sym_str = bars["symbol"].astype(str)
            covered_mask = bars_sym_str.isin(covered_symbols)
            if snapshot_timeline:
                snap_dates_only = [sd for sd, _ in snapshot_timeline]
                all_bar_dates = set()
                for td_raw, sym_raw in zip(
                    bars["trade_date"].astype(str).str.slice(0, 10),
                    bars_sym_str,
                ):
                    if not td_raw:
                        continue
                    pos = bisect_right(snap_dates_only, td_raw) - 1
                    active_syms = snapshot_timeline[pos][1] if pos >= 0 else snapshot_timeline[0][1]
                    if sym_raw in active_syms:
                        all_bar_dates.add(td_raw)
                if not all_bar_dates:
                    all_bar_dates = set(bars["trade_date"].dropna().astype(str).str.slice(0, 10).unique().tolist())
            else:
                all_bar_dates = set(bars["trade_date"].dropna().astype(str).str.slice(0, 10).unique().tolist())
            cal_min = min(all_bar_dates) if all_bar_dates else ""
            cal_max = max(all_bar_dates) if all_bar_dates else ""
            if as_of_norm is not None and cal_max:
                cal_max = min(cal_max, as_of_norm)
            if snapshot_timeline and cal_max and cal_max < snapshot_timeline[0][0]:
                return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": False}

            raw_mask = covered_mask & bars["source"].isin(RAW_HFQ_SOURCES)
            if raw_mask.any():
                bars = _apply_causal_hfq_to_raw_bars(conn, bars, raw_mask)
                adj_close = pd.to_numeric(bars["close"], errors="coerce").to_numpy(dtype=np.float64)
                adj_valid_mask = np.isfinite(adj_close) & (adj_close > 0.0)
                covered_symbols = sorted(bars.loc[adj_valid_mask, "symbol"].dropna().astype(str).unique().tolist())
                covered_count = len(covered_symbols)
                if (covered_count / expected_count) < MIN_COVERAGE_RATIO:
                    return {
                        "ok": False,
                        "canonical": canonical,
                        "coveredCount": covered_count,
                        "expectedCount": expected_count,
                        "rosterTraceable": roster_traceable,
                    }

            if pool_market and _has_table(conn, "trade_calendar") and cal_min and cal_max:
                cal_rows = conn.execute(
                    """
                    SELECT DISTINCT CAST(trade_date AS VARCHAR) AS td
                    FROM trade_calendar
                    WHERE upper(market) = ?
                      AND coalesce(is_open, TRUE)
                      AND trade_date >= CAST(? AS DATE)
                      AND trade_date <= CAST(? AS DATE)
                    ORDER BY trade_date ASC
                    """,
                    [pool_market, cal_min, cal_max],
                ).fetchall()
                calendar_dates = [str(r[0])[:10] for r in cal_rows if r and r[0]]
    except Exception:
        return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_default, "rosterTraceable": False}
    finally:
        resources.close()

    dates = sorted(all_bar_dates | set(calendar_dates))
    symbols = covered_symbols
    n_dates = len(dates)
    n_syms = len(symbols)
    if n_dates == 0 or n_syms == 0:
        return {"ok": False, "canonical": canonical, "coveredCount": covered_count, "expectedCount": expected_count, "rosterTraceable": roster_traceable}

    if snapshot_timeline and dates[-1] < snapshot_timeline[0][0]:
        return {"ok": False, "canonical": canonical, "coveredCount": 0, "expectedCount": expected_count, "rosterTraceable": False}

    if used_fabric and fabric_close is not None and fabric_amount is not None and fabric_susp is not None:
        if dates == fabric_dates:
            close_mat = np.where(np.isfinite(fabric_close) & (fabric_close > 0.0), fabric_close, np.nan)
            amount_mat = np.where(np.isfinite(fabric_amount) & (fabric_amount > 0.0), fabric_amount, np.nan)
            susp_mat = fabric_susp
        else:
            close_mat = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
            amount_mat = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
            susp_mat = np.zeros((n_dates, n_syms), dtype=bool)
            src_idx = pd.Index(dates).get_indexer(fabric_dates)
            valid_si = src_idx >= 0
            dst_r = src_idx[valid_si]
            src_r = np.flatnonzero(valid_si)
            fc = fabric_close[src_r]
            fa = fabric_amount[src_r]
            close_mat[dst_r] = np.where(np.isfinite(fc) & (fc > 0.0), fc, np.nan)
            amount_mat[dst_r] = np.where(np.isfinite(fa) & (fa > 0.0), fa, np.nan)
            susp_mat[dst_r] = fabric_susp[src_r]
    else:
        assert bars is not None
        bars = bars.copy()
        bars["symbol"] = bars["symbol"].astype(str)
        bars = bars[bars["symbol"].isin(covered_symbols)]
        bars["trade_date"] = bars["trade_date"].astype(str).str.slice(0, 10)
        bars = bars.drop_duplicates(subset=["trade_date", "symbol"], keep="last")

        row_idx = pd.Index(dates).get_indexer(bars["trade_date"])
        col_idx = pd.Index(symbols).get_indexer(bars["symbol"])
        valid_mask = (row_idx >= 0) & (col_idx >= 0)
        r_i = row_idx[valid_mask]
        c_i = col_idx[valid_mask]

        close_mat = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
        amount_mat = np.full((n_dates, n_syms), np.nan, dtype=np.float64)
        susp_mat = np.zeros((n_dates, n_syms), dtype=bool)

        close_vals = pd.to_numeric(bars["close"], errors="coerce").to_numpy(dtype=np.float64)[valid_mask]
        amount_vals = pd.to_numeric(bars["amount"], errors="coerce").to_numpy(dtype=np.float64)[valid_mask]
        susp_vals = bars["is_suspended"].fillna(False).to_numpy(dtype=bool)[valid_mask]

        close_vals = np.where(np.isfinite(close_vals) & (close_vals > 0.0), close_vals, np.nan)
        amount_vals = np.where(np.isfinite(amount_vals) & (amount_vals > 0.0), amount_vals, np.nan)

        close_mat[r_i, c_i] = close_vals
        amount_mat[r_i, c_i] = amount_vals
        susp_mat[r_i, c_i] = susp_vals

    active_close = np.where(susp_mat, np.nan, close_mat)
    active_amount = np.where(susp_mat, np.nan, amount_mat)

    member_mask: np.ndarray | None = None
    has_snapshot_mask: np.ndarray | None = None
    if is_pit:
        # True point-in-time denominator over ALL candidate_symbols via O(N log T) difference array
        diff_arr = np.zeros(n_dates + 1, dtype=np.int64)
        for sym in candidate_symbols:
            ld, dd = lifecycle.get(sym, (None, None))
            if not ld:
                continue
            lo = bisect_left(dates, ld)
            hi = bisect_right(dates, dd) if dd else n_dates
            if lo < hi:
                diff_arr[lo] += 1
                diff_arr[hi] -= 1
        expected_on_day = np.cumsum(diff_arr[:n_dates]).astype(np.float64)
        # Mask active_close / active_amount strictly by each symbol's [list_date, delist_date]
        pit_mask = np.zeros((n_dates, n_syms), dtype=bool)
        for j, sym in enumerate(symbols):
            ld, dd = lifecycle.get(sym, (None, None))
            if not ld:
                continue
            lo = bisect_left(dates, ld)
            hi = bisect_right(dates, dd) if dd else n_dates
            if lo < hi:
                pit_mask[lo:hi, j] = True
        active_close = np.where(pit_mask, active_close, np.nan)
        active_amount = np.where(pit_mask, active_amount, np.nan)
    elif snapshot_timeline:
        snap_dates_only = [sd for sd, _ in snapshot_timeline]
        snap_sym_masks = [
            np.array([sym in active_syms for sym in symbols], dtype=bool)
            for _, active_syms in snapshot_timeline
        ]
        snap_expected = [
            float(max(expected_default, len(active_syms)) if expected_default > 0 else len(active_syms))
            for _, active_syms in snapshot_timeline
        ]
        member_mask = np.zeros((n_dates, n_syms), dtype=bool)
        has_snapshot_mask = np.zeros(n_dates, dtype=bool)
        expected_on_day = np.zeros(n_dates, dtype=np.float64)
        for i, d in enumerate(dates):
            pos = bisect_right(snap_dates_only, d) - 1
            if pos >= 0:
                has_snapshot_mask[i] = True
                snap_idx = pos
            else:
                snap_idx = 0
            expected_on_day[i] = snap_expected[snap_idx]
            member_mask[i] = snap_sym_masks[snap_idx]
    else:
        if canonical == "cn_all" and lifecycle:
            lc_mask = np.ones((n_dates, n_syms), dtype=bool)
            for j, sym in enumerate(symbols):
                ld, dd = lifecycle.get(sym, (None, None))
                if ld:
                    lo = bisect_left(dates, ld)
                    if lo > 0:
                        lc_mask[:lo, j] = False
                if dd:
                    hi = bisect_right(dates, dd)
                    if hi < n_dates:
                        lc_mask[hi:, j] = False
            active_close = np.where(lc_mask, active_close, np.nan)
            active_amount = np.where(lc_mask, active_amount, np.nan)
        expected_on_day = np.full(n_dates, float(expected_count), dtype=np.float64)

    return {
        "ok": True,
        "canonical": canonical,
        "isPit": is_pit,
        "rosterTraceable": roster_traceable,
        "dates": dates,
        "symbols": symbols,
        "activeClose": active_close,
        "activeAmount": active_amount,
        "expectedOnDay": expected_on_day,
        "memberMask": member_mask,
        "hasSnapshotMask": has_snapshot_mask,
        "coveredCount": covered_count,
        "expectedCount": expected_count,
    }


def compute_pool_breadth_temperature(
    db_path: str | Path,
    pool_id: str,
    days: int = 250,
    as_of_date: str | None = None,
) -> dict[str, Any]:
    """Compute daily constituent breadth ``B`` and flow participation ``F`` (v2) from local DuckDB.

    Opens the DuckDB database strictly read-only. If the file, tables, roster,
    adjust factors for raw prices, constituent coverage (< 85%), or
    MA200/F5 valid series are insufficient, returns ``basis='insufficient'``
    honestly without raising or fabricating values.
    """
    as_of_norm = _normalize_as_of_date(as_of_date)
    target_days = max(1, int(days or 250))

    # Zero-DB-open, zero-copy fused Numba fast path for live (as_of_date=None) breadth queries
    if as_of_norm is None:
        raw_pool = str(pool_id or "").strip().lower()
        canonical_fast = POOL_ALIASES.get(raw_pool, raw_pool)
        resolved_db_fast = _resolve_existing_db_file(db_path)
        if resolved_db_fast is not None and canonical_fast:
            fast_res = _try_fused_fabric_breadth(resolved_db_fast, raw_pool, canonical_fast, target_days)
            if fast_res is not None:
                return fast_res

    panel = load_pool_panel(
        db_path,
        pool_id,
        fetch_limit=target_days + FETCH_WARMUP_DAYS,
        as_of_date=as_of_norm,
    )
    canonical = panel["canonical"]
    covered_count = int(panel["coveredCount"])
    expected_count = int(panel["expectedCount"])
    roster_traceable = bool(panel.get("rosterTraceable", False))
    if not panel["ok"]:
        return _insufficient(canonical, covered_count, expected_count, roster_traceable=roster_traceable)

    dates: list[str] = panel["dates"]
    active_close: np.ndarray = panel["activeClose"]
    active_amount: np.ndarray = panel["activeAmount"]
    expected_on_day: np.ndarray = panel["expectedOnDay"]
    member_mask: np.ndarray | None = panel.get("memberMask")
    has_snapshot_mask: np.ndarray | None = panel.get("hasSnapshotMask")
    is_pit: bool = bool(panel["isPit"])
    n_dates = len(dates)
    if n_dates < MA_LONG_WINDOW or active_close.shape[1] == 0:
        return _insufficient(canonical, covered_count, expected_count, roster_traceable=roster_traceable)

    # 1) Breadth B: continuous MA50 & MA200 on market calendar, shared valid denominator, strict '>'
    ma50 = _rolling_mean_2d(active_close, MA_SHORT_WINDOW)
    ma200 = _rolling_mean_2d(active_close, MA_LONG_WINDOW)

    ready_b = np.isfinite(active_close) & np.isfinite(ma50) & np.isfinite(ma200)
    if member_mask is not None:
        ready_b = ready_b & member_mask
    n_breadth = np.sum(ready_b, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        daily_coverage_b = np.where(expected_on_day > 0.0, n_breadth / expected_on_day, 0.0)
        b50_pct = np.where(
            n_breadth > 0,
            (np.sum(ready_b & (active_close > ma50), axis=1) / n_breadth) * 100.0,
            np.nan,
        )
        b200_pct = np.where(
            n_breadth > 0,
            (np.sum(ready_b & (active_close > ma200), axis=1) / n_breadth) * 100.0,
            np.nan,
        )

    b_score = np.where(
        daily_coverage_b >= MIN_COVERAGE_RATIO,
        0.6 * b50_pct + 0.4 * b200_pct,
        np.nan,
    )

    # 2) Flow participation F: value-weighted up-amount share (up=1, flat=0.5, down=0), 5d mean
    prev_close = np.empty_like(active_close)
    prev_close[0] = np.nan
    prev_close[1:] = active_close[:-1]
    ready_f = np.isfinite(active_close) & np.isfinite(prev_close) & np.isfinite(active_amount)
    if member_mask is not None:
        ready_f = ready_f & member_mask
    n_flow = np.sum(ready_f, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        flow_coverage = np.where(expected_on_day > 0.0, n_flow / expected_on_day, 0.0)

    diff = active_close - prev_close
    up_weight = np.where(diff > 0.0, 1.0, np.where(diff == 0.0, 0.5, 0.0))
    total_amount = np.sum(np.where(ready_f, active_amount, 0.0), axis=1)
    up_amount = np.sum(np.where(ready_f, up_weight * active_amount, 0.0), axis=1)

    with np.errstate(divide="ignore", invalid="ignore"):
        f_raw = np.where(
            (flow_coverage >= MIN_COVERAGE_RATIO) & (total_amount > 0.0),
            (up_amount / total_amount) * 100.0,
            np.nan,
        )
        daily_ret_pct = np.where(
            np.isfinite(active_close) & np.isfinite(prev_close) & (prev_close > 0.0),
            (active_close / prev_close - 1.0) * 100.0,
            np.nan,
        )
        if member_mask is not None:
            daily_ret_pct = np.where(member_mask, daily_ret_pct, np.nan)

    f_score = _rolling_mean_1d(f_raw, FLOW_SMOOTH_WINDOW)

    median_daily_ret = _nanmedian_axis1(daily_ret_pct)

    series: list[dict[str, Any]] = []
    partial_series: list[dict[str, Any]] = []
    last_valid_idx = -1
    for i in range(n_dates):
        if has_snapshot_mask is not None and not has_snapshot_mask[i]:
            continue
        b_ok = (
            daily_coverage_b[i] >= MIN_COVERAGE_RATIO
            and np.isfinite(b_score[i])
            and np.isfinite(b50_pct[i])
            and np.isfinite(b200_pct[i])
        )
        f_ok = (
            flow_coverage[i] >= MIN_COVERAGE_RATIO
            and np.isfinite(f_score[i])
            and np.isfinite(f_raw[i])
        )
        if b_ok and f_ok and np.isfinite(median_daily_ret[i]):
            last_valid_idx = i
            item: dict[str, Any] = {
                "date": dates[i],
                "b": _round_clean(b_score[i], 2),
                "f": _round_clean(f_score[i], 2),
                "fRaw": _round_clean(f_raw[i], 2),
                "b50Pct": _round_clean(b50_pct[i], 2),
                "b200Pct": _round_clean(b200_pct[i], 2),
                "medianDailyRetPct": _round_clean(median_daily_ret[i], 2),
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
            }
            if is_pit:
                item["nMembers"] = int(expected_on_day[i])
            series.append(item)
        elif b_ok:
            p_item: dict[str, Any] = {
                "date": dates[i],
                "b": _round_clean(b_score[i], 2),
                "f": None,
                "fRaw": None,
                "b50Pct": _round_clean(b50_pct[i], 2),
                "b200Pct": _round_clean(b200_pct[i], 2),
                "medianDailyRetPct": _round_clean(median_daily_ret[i], 2) if np.isfinite(median_daily_ret[i]) else None,
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
                "partialFactor": "breadth_only",
            }
            if is_pit:
                p_item["nMembers"] = int(expected_on_day[i])
            partial_series.append(p_item)
        elif f_ok:
            p_item = {
                "date": dates[i],
                "b": None,
                "f": _round_clean(f_score[i], 2),
                "fRaw": _round_clean(f_raw[i], 2),
                "b50Pct": None,
                "b200Pct": None,
                "medianDailyRetPct": _round_clean(median_daily_ret[i], 2) if np.isfinite(median_daily_ret[i]) else None,
                "nBreadth": int(n_breadth[i]),
                "nFlow": int(n_flow[i]),
                "coverageRatio": _round_clean(daily_coverage_b[i], 4),
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
                "partialFactor": "flow_only",
            }
            if is_pit:
                p_item["nMembers"] = int(expected_on_day[i])
            partial_series.append(p_item)

    if not series:
        return _insufficient(
            canonical,
            covered_count,
            expected_count,
            roster_traceable=roster_traceable,
            partial_series=partial_series[-target_days:] if partial_series else None,
        )

    if is_pit and last_valid_idx >= 0:
        out_expected = int(expected_on_day[last_valid_idx])
        out_covered = int(n_breadth[last_valid_idx])
        out_ratio = _round_clean(daily_coverage_b[last_valid_idx], 4)
        out_basis = "historical_constituents"
    elif as_of_norm is not None and last_valid_idx >= 0:
        out_expected = int(expected_on_day[last_valid_idx]) if expected_on_day[last_valid_idx] > 0 else int(expected_count)
        out_covered = int(n_breadth[last_valid_idx])
        out_ratio = _round_clean(daily_coverage_b[last_valid_idx], 4)
        out_basis = "current_roster_breadth"
    else:
        out_expected = int(expected_count)
        out_covered = int(covered_count)
        out_ratio = _round_clean(covered_count / expected_count, 4)
        out_basis = "current_roster_breadth"

    return {
        "ok": True,
        "poolId": canonical,
        "basis": out_basis,
        "formulaVersion": FORMULA_VERSION,
        "coveredCount": out_covered,
        "expectedCount": out_expected,
        "coverageRatio": float(out_ratio),
        "rosterTraceable": roster_traceable,
        "series": series[-target_days:],
        "partialSeries": partial_series[-target_days:],
    }


def compute_market_breadth_batch(
    db_path: str | Path,
    pools: list[str] | tuple[str, ...] | None = None,
    *,
    market: str | None = None,
    days: int = 250,
    as_of_date: str | None = None,
) -> dict[str, Any]:
    """Compute breadth/flow temperature for multiple pools in one shared-fabric pass."""
    import time

    t0 = time.perf_counter()
    target_pools: list[str] = []
    seen: set[str] = set()
    if pools:
        for raw in pools:
            s = str(raw or "").strip().lower()
            if not s:
                continue
            canon = POOL_ALIASES.get(s, s)
            if canon not in seen:
                seen.add(canon)
                target_pools.append(canon)
    elif market:
        mkt = str(market).strip().upper()
        for pool_key, pool_mkt in POOL_MARKETS.items():
            if pool_mkt == mkt and pool_key not in seen:
                seen.add(pool_key)
                target_pools.append(pool_key)

    results: dict[str, Any] = {}
    for pool_id in target_pools:
        results[pool_id] = compute_pool_breadth_temperature(
            db_path,
            pool_id,
            days=days,
            as_of_date=as_of_date,
        )

    return {
        "ok": True,
        "market": str(market).strip().upper() if market else None,
        "pools": target_pools,
        "results": results,
        "elapsedMs": round((time.perf_counter() - t0) * 1000.0, 2),
    }
