"""Original Multi-Market Event-Driven Backtest Engine + AST Safety Validator."""

from __future__ import annotations

import ast
from collections.abc import Mapping
import csv
import gzip
import json
import math
import os
import random
import zlib
from bisect import bisect_left, bisect_right
from contextlib import ExitStack
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

try:
    import orjson as _orjson
except ImportError:
    _orjson = None

import numpy as np
import pandas as pd

from ..protocol import (
    default_benchmark_for_market,
    emit_done,
    emit_error,
    emit_log,
    emit_progress,
    normalize_symbol,
    validate_edition_asset_inputs,
)
from ..storage.adjust import audit_listing_coverage, prepare_price_bases
from ..storage.calendar import accounting_tail_dates, generate_calendar_dates, is_symbol_tradable_on
from ..storage.duckdb_store import DuckDBStore
from ..storage.snapshot_store import Lease, SnapshotDataStore, build_manifest, holdout_metadata, make_scope, manifest_digest, summary, UncoveredDependencyError
from . import indicators as ind
from .broker import Broker, OrderIntent, RejectRecord, is_star_equity
from .context import BacktestContext, index_closed_bars, visible_history
from .market_profiles import MarketProfile, get_market_profile
from .metrics import compute_performance_metrics
from .risk import RiskConfig, RiskManager, industry_cap
from ..storage.industry_pit import industry_coverage, industry_mode, resolve_pit_industry_matrix
from .rule_compiler import compile_visual_rule
from .screener import wrap_strategy_with_screener

CALC_ENGINE_VERSION = "v2.2-cn-execution"

def validate_strategy_code_ast(code: str) -> list[str]:
    """Syntax validation for local user strategy scripts."""
    try:
        ast.parse(code)
    except SyntaxError as exc:
        return [f"Python 语法错误 (第 {exc.lineno} 行): {exc.msg}"]
    return []


_RISK_DEFAULT_BOUNDS: dict[str, tuple[float, float]] = {
    "maxPositionPct": (0.02, 1.0),
}


def _extract_strategy_risk_defaults(raw: Any) -> dict[str, float]:
    if not isinstance(raw, dict):
        return {}
    out: dict[str, float] = {}
    for key, (lo, hi) in _RISK_DEFAULT_BOUNDS.items():
        val = raw.get(key)
        if isinstance(val, bool) or not isinstance(val, (int, float)):
            continue
        fval = float(val)
        if not math.isfinite(fval):
            continue
        out[key] = max(lo, min(hi, fval))
    return out


def load_python_strategy(code: str) -> tuple[Callable[[BacktestContext], None], Callable[[BacktestContext, str], None], dict[str, Any]]:
    issues = validate_strategy_code_ast(code)
    if issues:
        raise ValueError("；".join(issues))

    ns: dict[str, Any] = {
        "random": random,
        "np": np,
        "pd": pd,
        "math": math,
        "ind": ind,
    }
    exec(compile(code, "<strategy>", "exec"), ns)  # noqa: S102 — local owner research runtime
    init_fn = ns.get("init") or (lambda ctx: None)
    on_bar_fn = ns.get("on_bar")
    if not callable(on_bar_fn):
        raise ValueError("策略脚本必须定义 `def on_bar(ctx, bar_dt):` 回调函数")
    raw_warmup = ns.get("WARMUP_PERIOD")
    warmup_period = int(raw_warmup) if isinstance(raw_warmup, (int, float)) and raw_warmup > 0 else 0
    meta = {
        "cardRefs": list(ns.get("CARD_REFS") or []),
        "strategyName": str(ns.get("STRATEGY_NAME") or ""),
        "warmupPeriod": warmup_period,
        "riskDefaults": _extract_strategy_risk_defaults(ns.get("RISK_DEFAULTS")),
    }
    return init_fn, on_bar_fn, meta


def _order_execution_sequence(orders: list[OrderIntent], broker: Broker) -> list[OrderIntent]:
    """Run closing sells for already-held symbols first to free cash for rebalancing,
    while preserving exact order for same-symbol buy-then-sell sequences."""
    bought_syms: set[str] = set()
    early_sells: list[OrderIntent] = []
    rest: list[OrderIntent] = []
    for o in orders:
        is_sell = (o.kind == "shares" and o.value < 0) or (o.kind == "target_percent" and o.value <= 0)
        pos = broker.positions.get(o.symbol)
        has_long = pos is not None and pos.quantity > 1e-9
        if is_sell and has_long and o.symbol not in bought_syms:
            early_sells.append(o)
        else:
            if not is_sell:
                bought_syms.add(o.symbol)
            rest.append(o)
    return [*early_sells, *rest]


def _signal_bars(frame: pd.DataFrame) -> pd.DataFrame:
    columns = {col: col.removeprefix("signal_") for col in frame if col.startswith("signal_")}
    return frame.drop(columns=list(columns.values()), errors="ignore").rename(columns=columns)


class _ExecutionBars:
    """Keep raw matching fields in columns. Materialize only the requested session on demand."""

    __slots__ = ("dates", "_n", "_cursor", "_close_cursor", "columns", "_list_date", "_delist_date", "_close_arr", "_sf_arr", "_unavail_arr", "has_sf_change")

    def __init__(self, frame: pd.DataFrame, dates: list[str], meta: dict[str, Any] | None = None) -> None:
        self.dates = dates
        bool_fields = {"is_suspended", "execution_unavailable"}
        self._n = len(dates)
        self._cursor = 0
        self._close_cursor = 0
        ld = meta.get("list_date") if meta else None
        dd = meta.get("delist_date") if meta else None
        self._list_date = str(ld)[:10] if (ld and not pd.isna(ld)) else ""
        self._delist_date = str(dd)[:10] if (dd and not pd.isna(dd)) else ""
        fields = ("open", "high", "low", "close", "volume", "is_suspended", "up_limit",
                  "down_limit", "execution_unavailable", "share_factor")
        columns = {}
        for name in fields:
            if name not in frame:
                continue
            series = frame[name]
            if name in bool_fields:
                if pd.api.types.is_bool_dtype(series.dtype):
                    arr = series.fillna(False).to_numpy(dtype=bool, copy=False)
                else:
                    num = pd.to_numeric(series, errors="coerce")
                    arr = (num.notna() & num.ne(0)).to_numpy(dtype=bool, copy=False)
            else:
                arr = series.to_numpy(dtype=np.float64, na_value=np.nan, copy=False)
            columns[name] = arr
        self.columns = columns
        self._close_arr = columns.get("close")
        self._sf_arr = columns.get("share_factor")
        self._unavail_arr = columns.get("execution_unavailable")
        self.has_sf_change = bool(
            self._sf_arr is not None
            and self._n > 0
            and np.any(np.isfinite(self._sf_arr) & (np.abs(self._sf_arr - 1.0) > 1e-10))
        )

    def is_tradable(self, dt: str) -> bool:
        if not self._list_date and not self._delist_date:
            return True
        d = dt[:10]
        if self._list_date and d < self._list_date:
            return False
        if self._delist_date and d > self._delist_date:
            return False
        return True

    def index_on(self, dt: str) -> int:
        n = self._n
        if n == 0:
            return -1
        idx = self._cursor
        dates = self.dates
        if idx < n and dates[idx] == dt:
            self._cursor = idx + 1
            return idx
        if idx > 0 and dates[idx - 1] == dt:
            return idx - 1
        if idx > 0 and dates[idx - 1] > dt:
            idx = bisect_left(dates, dt)
        else:
            while idx < n and dates[idx] < dt:
                idx += 1
        self._cursor = idx
        if idx == n or dates[idx] != dt:
            return -1
        self._cursor = idx + 1
        return idx

    def bar_at(self, idx: int) -> dict[str, Any]:
        # Python scalars preserve the broker's original rounding of fractional shares.
        return {key: values.item(idx) for key, values in self.columns.items()}

    def on(self, dt: str) -> dict[str, Any] | None:
        idx = self.index_on(dt)
        if idx < 0:
            return None
        return self.bar_at(idx)

    def latest_close_up_to(self, dt: str) -> float | None:
        n = self._n
        if n == 0 or self._close_arr is None:
            return None
        dates = self.dates
        cur = self._close_cursor
        if cur > 0 and dates[cur - 1] > dt:
            cur = bisect_right(dates, dt)
        else:
            while cur < n and dates[cur] <= dt:
                cur += 1
        self._close_cursor = cur
        if cur == 0:
            return None
        idx = cur - 1
        while idx >= 0:
            if self.is_tradable(dates[idx]):
                return float(self._close_arr.item(idx))
            idx -= 1
        return None

    def last_known_share_factor_up_to(self, dt: str) -> tuple[float, str] | None:
        if self._sf_arr is None or self._n == 0:
            return None
        idx = bisect_right(self.dates, dt) - 1
        while idx >= 0:
            d = self.dates[idx]
            if self.is_tradable(d):
                if self._unavail_arr is None or not bool(self._unavail_arr.item(idx)):
                    f = float(self._sf_arr.item(idx))
                    if math.isfinite(f) and f > 0.0:
                        return (f, d[:10])
            idx -= 1
        return None


class _LazyDayBars(Mapping):
    """On-demand day bar map: materializes dicts ONLY for held positions & orders (~15/day vs 5,500/day)."""

    __slots__ = ("_bars", "_retired", "_dt", "_cache")

    def __init__(self, execution_bars: dict[str, _ExecutionBars], retired_symbols: set[str]) -> None:
        self._bars = execution_bars
        self._retired = retired_symbols
        self._dt = ""
        self._cache: dict[str, dict[str, Any] | None] = {}

    def reset(self, dt: str) -> None:
        self._dt = dt
        self._cache.clear()

    def get(self, sym: str, default: Any = None) -> Any:
        hit = self._cache.get(sym, _SENTINEL)
        if hit is not _SENTINEL:
            return default if hit is None else hit
        if sym in self._retired:
            self._cache[sym] = None
            return default
        series = self._bars.get(sym)
        if series is None or not series.is_tradable(self._dt):
            self._cache[sym] = None
            return default
        b = series.on(self._dt)
        self._cache[sym] = b
        return default if b is None else b

    def __getitem__(self, sym: str) -> dict[str, Any]:
        val = self.get(sym, _SENTINEL)
        if val is _SENTINEL:
            raise KeyError(sym)
        return val

    def __contains__(self, sym: object) -> bool:
        if not isinstance(sym, str):
            return False
        return self.get(sym) is not None

    def __iter__(self):
        for sym in self._bars:
            if self.get(sym) is not None:
                yield sym

    def open_and_unavail(self, sym: str) -> tuple[float | None, bool]:
        """Fast scalar lookup of `(open, execution_unavailable)` without allocating a bar dict."""
        hit = self._cache.get(sym, _SENTINEL)
        if hit is not _SENTINEL:
            if hit is None:
                return None, False
            return float(hit["open"]), bool(hit.get("execution_unavailable"))
        if sym in self._retired:
            self._cache[sym] = None
            return None, False
        series = self._bars.get(sym)
        if series is None or not series.is_tradable(self._dt):
            self._cache[sym] = None
            return None, False
        idx = series.index_on(self._dt)
        if idx < 0:
            self._cache[sym] = None
            return None, False
        open_arr = series.columns.get("open")
        unavail_arr = series._unavail_arr
        op = float(open_arr.item(idx)) if open_arr is not None else math.nan
        unav = bool(unavail_arr.item(idx)) if unavail_arr is not None else False
        return op, unav

    def __len__(self) -> int:
        return sum(1 for _ in self)


def _derive_causal_action_cols(
    fabric: Any,
    sym: str,
    cj: int,
    lo: int,
    hi: int,
    end_date: str,
    adjust_mode: str,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Strictly causal [0:hi] derived (scale_col, share_col) on [lo:hi] for a symbol with actions but no published factors <= end_date.

    Returns None if cash dividend >= prior close (signals caller to fall back to prepare_price_bases ValueError).
    """
    t_sub = max(0, hi - lo)
    if t_sub == 0 or cj < 0:
        return np.ones(t_sub, dtype=np.float64), np.ones(t_sub, dtype=np.float64)
    raw_evs = fabric.actions.get(sym) if getattr(fabric, "actions", None) else None
    cutoff = end_date[:10]
    if not raw_evs:
        return np.ones(t_sub, dtype=np.float64), np.ones(t_sub, dtype=np.float64)
    evs_le = [(d, act) for d, act in sorted(raw_evs.items()) if d <= cutoff]
    if not evs_le:
        return np.ones(t_sub, dtype=np.float64), np.ones(t_sub, dtype=np.float64)

    col_closes = fabric.fields["close"][:hi, cj]
    valid_t = np.flatnonzero(np.isfinite(col_closes))
    sym_dates = [fabric.dates[int(t)] for t in valid_t]
    sym_vals = col_closes[valid_t]
    cumulative = 1.0
    ev_days: list[str] = []
    ev_hfqs: list[float] = []
    for day, action in evs_le:
        split = action.get("split") or 1.0
        cash = action.get("dividend") or 0.0
        if split == 1.0 and cash == 0.0:
            continue
        previous = bisect_left(sym_dates, day) - 1
        if cash:
            if previous < 0:
                continue
            prior = float(sym_vals[previous])
            if not math.isfinite(prior) or prior <= cash:
                return None
            split *= prior / (prior - cash)
        cumulative *= split
        ev_days.append(day)
        ev_hfqs.append(cumulative)

    if not ev_days:
        return np.ones(t_sub, dtype=np.float64), np.ones(t_sub, dtype=np.float64)

    sub_dates = np.asarray(fabric.dates[lo:hi])
    pos = np.searchsorted(np.asarray(ev_days), sub_dates, side="right") - 1
    hfq_arr = np.asarray(ev_hfqs, dtype=np.float64)
    hfq_raw = np.where(pos >= 0, hfq_arr[np.maximum(pos, 0)], 1.0)
    qfq_raw = hfq_raw / cumulative

    fb_has_bar = fabric.fields.get("has_bar")
    if fb_has_bar is not None:
        has_bar = fb_has_bar[lo:hi, cj]
    else:
        has_bar = (
            np.isfinite(fabric.fields["close"][lo:hi, cj])
            | np.isfinite(fabric.fields["open"][lo:hi, cj])
            | fabric.fields["is_suspended"][lo:hi, cj]
        )
    exec_ok = ~fabric.fields["execution_unavailable"][lo:hi, cj]
    fb_is_raw = fabric.fields.get("is_raw_hfq")
    is_raw = fb_is_raw[lo:hi, cj] if fb_is_raw is not None else has_bar
    share_col = np.where(has_bar & exec_ok, hfq_raw, 1.0)
    if adjust_mode == "qfq":
        scale_col = np.where(has_bar & is_raw, qfq_raw, 1.0)
    elif adjust_mode == "hfq":
        scale_col = np.where(has_bar & is_raw, hfq_raw, 1.0)
    else:
        scale_col = np.ones(t_sub, dtype=np.float64)
    return scale_col, share_col


def resolve_causal_qfq_state(
    fabric: Any,
    query_syms: list[str],
    lo: int,
    hi: int,
    end_date: str,
    adjust_mode: str,
    store: Any = None,
    get_store: Callable[[], Any] | None = None,
) -> tuple[set[str], dict[int, np.ndarray], dict[int, np.ndarray], bool]:
    """Resolve O(1) strictly causal QFQ/HFQ overrides up to `end_date` (`[0:hi]`, zero lookahead).

    Returns `(force_unit_syms, scale_overrides_by_cj, share_overrides_by_cj, ok)`.
    `ok=False` only if an unpublished dividend exceeds prior close (caller falls back to prepare_price_bases).
    """
    force_unit_syms: set[str] = set()
    scale_overrides: dict[int, np.ndarray] = {}
    share_overrides: dict[int, np.ndarray] = {}
    if fabric.max_trade_date is None or end_date[:10] >= fabric.max_trade_date or hi <= 0:
        return force_unit_syms, scale_overrides, share_overrides, True

    cutoff = end_date[:10]
    unpub_act = getattr(fabric, "unpub_action_symbols", frozenset())
    has_pub = getattr(fabric, "has_published_factors", frozenset())
    aff_syms = getattr(fabric, "affine_symbols", frozenset()) or frozenset()
    fab_actions = getattr(fabric, "actions", None) or {}
    first_adj_map = getattr(fabric, "first_adj_date_by_sym", None)

    # 1. Symbols with published adjust_factors ONLY after end_date (strictly excluding affine ETFs)
    no_pub_yet: list[str] = []
    if first_adj_map or not has_pub:
        if first_adj_map:
            for s in query_syms:
                if s in aff_syms:
                    continue
                fa = first_adj_map.get(s)
                if fa is not None and fa > cutoff:
                    no_pub_yet.append(s)
    elif hi > lo:
        q_cidx = np.array([fabric.symbol_to_idx.get(s, -1) if s not in aff_syms else -1 for s in query_syms], dtype=np.int64)
        p_mask = q_cidx >= 0
        if np.any(p_mask):
            p_pos = np.flatnonzero(p_mask)
            p_cols = q_cidx[p_pos]
            no_hfq = ~fabric.fields["has_hfq_factor"][hi - 1, p_cols]
            if np.any(no_hfq):
                cand_pos = p_pos[no_hfq]
                cand_cols = p_cols[no_hfq]
                if adjust_mode == "qfq":
                    q_slice = fabric.fields["qfq_factor"][lo:hi, :][:, cand_cols]
                    non_unit = np.any(q_slice != 1.0, axis=0)
                else:
                    non_unit = np.zeros(cand_cols.size, dtype=bool)
                if fab_actions:
                    for k_c in range(cand_cols.size):
                        if query_syms[int(cand_pos[k_c])] in fab_actions:
                            non_unit[k_c] = True
                if np.any(non_unit):
                    suspect_syms = [query_syms[int(cand_pos[k])] for k in np.flatnonzero(non_unit).tolist()]
                    active_store = store if store is not None else (get_store() if get_store is not None else None)
                    if active_store is not None and hasattr(active_store, "conn"):
                        has_le = {
                            str(r[0])
                            for r in active_store.conn.execute(
                                "SELECT DISTINCT symbol FROM adjust_factors "
                                "WHERE symbol IN (SELECT unnest(?::VARCHAR[])) AND trade_date <= CAST(? AS DATE)",
                                [suspect_syms, cutoff],
                            ).fetchall()
                        }
                    else:
                        has_le = set()
                    no_pub_yet = [s for s in suspect_syms if s not in has_le and s not in unpub_act and s not in aff_syms]

    for s in no_pub_yet:
        evs = fab_actions.get(s)
        if evs and any(d <= cutoff for d in evs):
            cj = fabric.symbol_to_idx.get(s, -1)
            if cj >= 0:
                derived = _derive_causal_action_cols(fabric, s, cj, lo, hi, cutoff, adjust_mode)
                if derived is None:
                    return set(), {}, {}, False
                scale_overrides[cj], share_overrides[cj] = derived
        elif adjust_mode == "qfq":
            force_unit_syms.add(s)

    # 2. Unpublished action symbols that have future actions > end_date (re-anchor qfq causally at end_date)
    if adjust_mode == "qfq" and unpub_act:
        max_act_map = getattr(fabric, "max_action_date_by_sym", None)
        use_max_map = bool(max_act_map) or not fab_actions
        for s in query_syms:
            if s in unpub_act:
                if use_max_map:
                    has_future = (max_act_map or {}).get(s, "") > cutoff
                else:
                    evs = fab_actions.get(s)
                    has_future = bool(evs and any(d > cutoff for d in evs))
                if has_future:
                    cj = fabric.symbol_to_idx.get(s, -1)
                    if cj >= 0:
                        derived = _derive_causal_action_cols(fabric, s, cj, lo, hi, cutoff, adjust_mode)
                        if derived is None:
                            return set(), {}, {}, False
                        scale_overrides[cj], _ = derived

    return force_unit_syms, scale_overrides, share_overrides, True


_SIGNAL_COL_KEYS = (
    "dt",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "amount",
    "is_suspended",
    "up_limit",
    "down_limit",
    "execution_unavailable",
    "share_factor",
)
_LAZY_SIGNAL_KEYS = frozenset(_SIGNAL_COL_KEYS) - {"high", "low", "close"}


class _LazySymbolSignalCols(dict):
    """Dict of 1D signal arrays that materializes cold columns on demand while preserving full dict order."""

    __slots__ = ("_loader", "_all_loaded")

    def __init__(self, core: dict[str, np.ndarray], loader: Callable[[str], np.ndarray]) -> None:
        super().__init__(core)
        self._loader = loader
        self._all_loaded = False

    def _ensure_all(self) -> None:
        if not self._all_loaded:
            ordered = {
                k: (dict.__getitem__(self, k) if dict.__contains__(self, k) else self._loader(k))
                for k in _SIGNAL_COL_KEYS
            }
            dict.clear(self)
            dict.update(self, ordered)
            self._all_loaded = True

    def __contains__(self, key: object) -> bool:
        return dict.__contains__(self, key) or (not self._all_loaded and key in _LAZY_SIGNAL_KEYS)

    def __len__(self) -> int:
        return len(_SIGNAL_COL_KEYS) if not self._all_loaded else dict.__len__(self)

    def __bool__(self) -> bool:
        return True

    def __getitem__(self, key: str) -> np.ndarray:
        if dict.__contains__(self, key):
            return dict.__getitem__(self, key)
        if not self._all_loaded and key in _LAZY_SIGNAL_KEYS:
            arr = self._loader(key)
            dict.__setitem__(self, key, arr)
            return arr
        raise KeyError(key)

    def get(self, key: str, default: Any = None) -> Any:
        if dict.__contains__(self, key):
            return dict.__getitem__(self, key)
        if not self._all_loaded and key in _LAZY_SIGNAL_KEYS:
            arr = self._loader(key)
            dict.__setitem__(self, key, arr)
            return arr
        return default

    def keys(self):
        self._ensure_all()
        return dict.keys(self)

    def values(self):
        self._ensure_all()
        return dict.values(self)

    def items(self):
        self._ensure_all()
        return dict.items(self)

    def __iter__(self):
        self._ensure_all()
        return dict.__iter__(self)


class _FabricEventBacking:
    """Zero-copy columnar backing for event-driven backtests hydrated from warm `MarketFabric`."""

    __slots__ = (
        "dates",
        "date_to_row",
        "eval_start",
        "symbols",
        "sym_to_pos",
        "col_idx",
        "force_unit",
        "_col_list",
        "_fu_list",
        "raw_open",
        "raw_high",
        "raw_low",
        "raw_close",
        "raw_volume",
        "raw_amount",
        "is_suspended",
        "up_limit",
        "down_limit",
        "execution_unavailable",
        "share_factor",
        "scale_mat",
        "allow_adjusted_execution",
        "_list_dates",
        "_delist_dates",
        "_sf_change_cache",
        "unavailable_summary",
        "eval_observed_dts",
    )

    def __init__(
        self,
        fabric: Any,
        symbols: list[str],
        warm_start: str,
        start_date: str,
        end_date: str,
        adjust_mode: str,
        allow_adjusted_execution: bool,
        meta_map: dict[str, dict[str, Any]],
        force_unit_symbols: set[str] | None = None,
        scale_col_overrides: dict[int, np.ndarray] | None = None,
        share_col_overrides: dict[int, np.ndarray] | None = None,
    ) -> None:
        lo = bisect_left(fabric.dates, warm_start[:10])
        hi = bisect_right(fabric.dates, end_date[:10])
        self.dates: list[str] = fabric.dates[lo:hi]
        self.date_to_row: dict[str, int] = {d: i for i, d in enumerate(self.dates)}
        self.eval_start: int = bisect_left(self.dates, start_date[:10])
        self.symbols: list[str] = list(symbols)
        self.sym_to_pos: dict[str, int] = {s: i for i, s in enumerate(self.symbols)}
        col_list = [fabric.symbol_to_idx.get(s, -1) for s in self.symbols]
        self._col_list: list[int] = col_list
        self.col_idx: np.ndarray = np.array(col_list, dtype=np.int64)
        fu = np.zeros(len(self.symbols), dtype=np.uint8)
        if force_unit_symbols:
            for j, s in enumerate(self.symbols):
                if s in force_unit_symbols:
                    fu[j] = 1
        self.force_unit: np.ndarray = fu
        self._fu_list: list[int] = fu.tolist()

        self.raw_open = fabric.fields["open"][lo:hi]
        self.raw_high = fabric.fields["high"][lo:hi]
        self.raw_low = fabric.fields["low"][lo:hi]
        self.raw_close = fabric.fields["close"][lo:hi]
        self.raw_volume = fabric.fields["volume"][lo:hi]
        self.raw_amount = fabric.fields["amount"][lo:hi]
        self.is_suspended = fabric.fields["is_suspended"][lo:hi]
        self.up_limit = fabric.fields["up_limit"][lo:hi]
        self.down_limit = fabric.fields["down_limit"][lo:hi]
        self.execution_unavailable = fabric.fields["execution_unavailable"][lo:hi]
        base_sf = fabric.fields["share_factor"][lo:hi]
        if share_col_overrides:
            sf_copy = base_sf.copy()
            for cj_ov, col_ov in share_col_overrides.items():
                sf_copy[:, cj_ov] = col_ov
            self.share_factor = sf_copy
        else:
            self.share_factor = base_sf
        base_sc = (
            fabric.fields[f"{adjust_mode}_factor"][lo:hi]
            if adjust_mode in ("qfq", "hfq")
            else None
        )
        if base_sc is not None and scale_col_overrides:
            sc_copy = base_sc.copy()
            for cj_ov, col_ov in scale_col_overrides.items():
                sc_copy[:, cj_ov] = col_ov
            self.scale_mat = sc_copy
        else:
            self.scale_mat = base_sc
        self.allow_adjusted_execution = bool(allow_adjusted_execution)
        self._sf_change_cache: dict[str, bool] = {}

        list_dates: list[str] = []
        delist_dates: list[str] = []
        for s in self.symbols:
            m = meta_map.get(s)
            if m is None:
                list_dates.append("")
                delist_dates.append("")
                continue
            ld = m.get("list_date")
            dd = m.get("delist_date")
            if isinstance(ld, str):
                list_dates.append(ld[:10])
            else:
                list_dates.append(
                    str(ld)[:10] if (ld is not None and not (isinstance(ld, float) and math.isnan(ld)) and ld is not pd.NaT) else ""
                )
            if isinstance(dd, str):
                delist_dates.append(dd[:10])
            else:
                delist_dates.append(
                    str(dd)[:10] if (dd is not None and not (isinstance(dd, float) and math.isnan(dd)) and dd is not pd.NaT) else ""
                )
        self._list_dates = list_dates
        self._delist_dates = delist_dates

        # Zero-allocation Numba scan of evaluation-window observed dates & unavailable summary (<1 ms)
        from .accelerator import accel_fabric_eval_scan

        self.unavailable_summary: dict[str, dict[str, Any]] = {}
        self.eval_observed_dts: list[str] = []
        if self.eval_start < len(self.dates) and self.col_idx.size > 0:
            scan_out = accel_fabric_eval_scan(
                self.raw_close,
                self.execution_unavailable,
                self.eval_start,
                self.col_idx,
                not allow_adjusted_execution,
            )
            if scan_out is not None:
                any_row, unav_days, unav_first, unav_last = scan_out
                self.eval_observed_dts = [
                    self.dates[self.eval_start + r] for r in np.flatnonzero(any_row).tolist()
                ]
                if not allow_adjusted_execution:
                    for j in np.flatnonzero(unav_days > 0).tolist():
                        self.unavailable_summary[self.symbols[j]] = {
                            "days": int(unav_days[j]),
                            "firstDate": self.dates[self.eval_start + int(unav_first[j])],
                            "lastDate": self.dates[self.eval_start + int(unav_last[j])],
                        }
            else:
                present_pos = np.flatnonzero(self.col_idx >= 0)
                if present_pos.size > 0:
                    present_cols = self.col_idx[present_pos]
                    eval_close = self.raw_close[self.eval_start:, :][:, present_cols]
                    fin_mask = np.isfinite(eval_close)
                    any_row_fb = np.any(fin_mask, axis=1)
                    self.eval_observed_dts = [self.dates[self.eval_start + r] for r in np.flatnonzero(any_row_fb).tolist()]
                    if not allow_adjusted_execution:
                        eval_unav = self.execution_unavailable[self.eval_start:, :][:, present_cols] & fin_mask
                        u_counts = np.sum(eval_unav, axis=0)
                        bad_cols = np.flatnonzero(u_counts > 0)
                        for k in bad_cols.tolist():
                            j = int(present_pos[k])
                            sym = self.symbols[j]
                            bad_rows = np.flatnonzero(eval_unav[:, k])
                            self.unavailable_summary[sym] = {
                                "days": int(bad_rows.size),
                                "firstDate": self.dates[self.eval_start + int(bad_rows[0])],
                                "lastDate": self.dates[self.eval_start + int(bad_rows[-1])],
                            }

    def is_tradable(self, j: int, dt: str) -> bool:
        ld = self._list_dates[j]
        dd = self._delist_dates[j]
        if not ld and not dd:
            return True
        d = dt[:10]
        if ld and d < ld:
            return False
        if dd and d > dd:
            return False
        return True

    def row_for_dt(self, dt: str) -> int:
        day = dt[:10]
        r = self.date_to_row.get(day, -1)
        if r >= 0:
            return r
        return bisect_right(self.dates, day) - 1

    def has_sf_change_for(self, sym: str) -> bool:
        hit = self._sf_change_cache.get(sym)
        if hit is not None:
            return hit
        j = self.sym_to_pos.get(sym)
        if j is None:
            self._sf_change_cache[sym] = False
            return False
        cj = int(self.col_idx[j])
        if cj < 0 or self.raw_close.shape[0] == 0:
            self._sf_change_cache[sym] = False
            return False
        sf_col = self.share_factor[:, cj]
        fin_col = np.isfinite(self.raw_close[:, cj])
        changed = bool(np.any(fin_col & np.isfinite(sf_col) & (np.abs(sf_col - 1.0) > 1e-10)))
        self._sf_change_cache[sym] = changed
        return changed

    def latest_close_up_to(self, sym: str, dt: str) -> float | None:
        j = self.sym_to_pos.get(sym)
        if j is None:
            return None
        cj = int(self.col_idx[j])
        if cj < 0:
            return None
        r = self.row_for_dt(dt)
        while r >= 0:
            c = float(self.raw_close[r, cj])
            if math.isfinite(c) and self.is_tradable(j, self.dates[r]):
                if self.allow_adjusted_execution and self.scale_mat is not None and self.force_unit[j] == 0:
                    c *= float(self.scale_mat[r, cj])
                return c
            r -= 1
        return None

    def last_known_share_factor_up_to(self, sym: str, dt: str) -> tuple[float, str] | None:
        j = self.sym_to_pos.get(sym)
        if j is None:
            return None
        cj = int(self.col_idx[j])
        if cj < 0:
            return None
        r = self.row_for_dt(dt)
        while r >= 0:
            if math.isfinite(float(self.raw_close[r, cj])) and self.is_tradable(j, self.dates[r]):
                if not bool(self.execution_unavailable[r, cj]):
                    f = float(self.share_factor[r, cj])
                    if math.isfinite(f) and f > 0.0:
                        return (f, self.dates[r])
            r -= 1
        return None

    def extract_symbol_signal_cols(self, sym: str) -> tuple[list[str], dict[str, np.ndarray]] | None:
        j = self.sym_to_pos.get(sym)
        if j is None:
            return None
        cj = self._col_list[j]
        if cj < 0:
            return None
        c_col = self.raw_close[:, cj]
        n_tot = c_col.shape[0]
        if n_tot == 0:
            return None
        fin_m = np.isfinite(c_col)
        n_fin = int(np.count_nonzero(fin_m))
        if n_fin == 0:
            return None
        full_axis = n_fin == n_tot
        if full_axis:
            dts = self.dates
            sel: Any = slice(None)
        else:
            idx = np.flatnonzero(fin_m)
            dts = [self.dates[r] for r in idx.tolist()]
            sel = idx
        use_sc = self.scale_mat is not None and self._fu_list[j] == 0
        sc = self.scale_mat[sel, cj].astype(np.float64, copy=False) if use_sc else None

        def _px(mat: np.ndarray) -> np.ndarray:
            arr = mat[sel, cj].astype(np.float64, copy=False)
            return (arr * sc) if sc is not None else arr.copy()

        core_cols: dict[str, np.ndarray] = {
            "high": _px(self.raw_high),
            "low": _px(self.raw_low),
            "close": (c_col.astype(np.float64, copy=False) * sc) if (full_axis and sc is not None) else _px(self.raw_close),
        }

        def _load_cold(k: str) -> np.ndarray:
            if k == "dt":
                return np.asarray(dts, dtype=object)
            if k == "open":
                return _px(self.raw_open)
            if k == "volume":
                return self.raw_volume[sel, cj].astype(np.float64, copy=True)
            if k == "amount":
                return self.raw_amount[sel, cj].astype(np.float64, copy=True)
            if k == "is_suspended":
                return self.is_suspended[sel, cj].copy()
            if k == "up_limit":
                return _px(self.up_limit)
            if k == "down_limit":
                return _px(self.down_limit)
            if k == "execution_unavailable":
                return (
                    np.zeros(n_fin, dtype=bool)
                    if self.allow_adjusted_execution
                    else self.execution_unavailable[sel, cj].copy()
                )
            if k == "share_factor":
                return (
                    np.ones(n_fin, dtype=np.float64)
                    if self.allow_adjusted_execution
                    else self.share_factor[sel, cj].astype(np.float64, copy=True)
                )
            raise KeyError(k)

        return dts, _LazySymbolSignalCols(core_cols, _load_cold)


class _LazyFabricDayBars(Mapping):
    """O(1) on-demand day bar map reading scalars directly from zero-copy `_FabricEventBacking`."""

    __slots__ = (
        "_fb", "_retired", "_dt", "_row", "_cache",
        "_r_close", "_r_open", "_r_high", "_r_low", "_r_vol", "_r_susp", "_r_up", "_r_down", "_r_unav", "_r_sf", "_r_scale",
        "_s2p", "_col_l", "_ld_l", "_dd_l", "_fu_l",
    )

    def __init__(self, backing: _FabricEventBacking, retired_symbols: set[str]) -> None:
        self._fb = backing
        self._retired = retired_symbols
        self._dt = ""
        self._row = -1
        self._cache: dict[str, dict[str, Any] | None] = {}
        self._r_close: Any = None
        self._r_open: Any = None
        self._r_high: Any = None
        self._r_low: Any = None
        self._r_vol: Any = None
        self._r_susp: Any = None
        self._r_up: Any = None
        self._r_down: Any = None
        self._r_unav: Any = None
        self._r_sf: Any = None
        self._r_scale: Any = None
        self._s2p = backing.sym_to_pos
        self._col_l = backing._col_list
        self._ld_l = backing._list_dates
        self._dd_l = backing._delist_dates
        self._fu_l = backing._fu_list

    def reset(self, dt: str) -> None:
        self._dt = dt[:10]
        r = self._fb.date_to_row.get(self._dt, -1)
        self._row = r
        self._cache.clear()
        if r >= 0:
            fb = self._fb
            self._r_close = fb.raw_close[r]
            self._r_open = fb.raw_open[r]
            self._r_high = fb.raw_high[r]
            self._r_low = fb.raw_low[r]
            self._r_vol = fb.raw_volume[r]
            self._r_susp = fb.is_suspended[r]
            self._r_up = fb.up_limit[r]
            self._r_down = fb.down_limit[r]
            self._r_unav = fb.execution_unavailable[r]
            self._r_sf = fb.share_factor[r]
            self._r_scale = fb.scale_mat[r] if fb.scale_mat is not None else None
        else:
            self._r_close = None

    def open_exec_scalars(self, sym: str) -> tuple[float | None, bool, bool, float, float, float]:
        """Single-lookup scalar tuple `(open, exec_unavail, is_suspended, volume, low, up_limit)` with zero dict allocation."""
        if self._r_close is None or sym in self._retired:
            return None, False, False, 0.0, math.nan, 0.0
        j = self._s2p.get(sym)
        if j is None:
            return None, False, False, 0.0, math.nan, 0.0
        cj = self._col_l[j]
        if cj < 0:
            return None, False, False, 0.0, math.nan, 0.0
        ld = self._ld_l[j]
        dd = self._dd_l[j]
        d = self._dt
        if (ld and d < ld) or (dd and d > dd):
            return None, False, False, 0.0, math.nan, 0.0
        c_v = self._r_close.item(cj)
        if not math.isfinite(c_v):
            return None, False, False, 0.0, math.nan, 0.0
        op = self._r_open.item(cj)
        lo = self._r_low.item(cj)
        up = self._r_up.item(cj)
        vol = self._r_vol.item(cj)
        susp = bool(self._r_susp.item(cj))
        if self._fb.allow_adjusted_execution:
            if self._r_scale is not None and self._fu_l[j] == 0:
                sc = self._r_scale.item(cj)
                op *= sc
                lo *= sc
                up *= sc
            return op, False, susp, vol, lo, up
        return op, bool(self._r_unav.item(cj)), susp, vol, lo, up

    def open_and_unavail(self, sym: str) -> tuple[float | None, bool]:
        if self._r_close is None or sym in self._retired:
            return None, False
        j = self._s2p.get(sym)
        if j is None:
            return None, False
        cj = self._col_l[j]
        if cj < 0:
            return None, False
        ld = self._ld_l[j]
        dd = self._dd_l[j]
        d = self._dt
        if (ld and d < ld) or (dd and d > dd):
            return None, False
        if not math.isfinite(self._r_close.item(cj)):
            return None, False
        op = self._r_open.item(cj)
        if self._fb.allow_adjusted_execution:
            if self._r_scale is not None and self._fu_l[j] == 0:
                op *= self._r_scale.item(cj)
            return op, False
        return op, bool(self._r_unav.item(cj))

    def get(self, sym: str, default: Any = None) -> Any:
        hit = self._cache.get(sym, _SENTINEL)
        if hit is not _SENTINEL:
            return default if hit is None else hit
        if self._r_close is None or sym in self._retired:
            self._cache[sym] = None
            return default
        j = self._s2p.get(sym)
        if j is None:
            self._cache[sym] = None
            return default
        cj = self._col_l[j]
        if cj < 0:
            self._cache[sym] = None
            return default
        ld = self._ld_l[j]
        dd = self._dd_l[j]
        d = self._dt
        if (ld and d < ld) or (dd and d > dd):
            self._cache[sym] = None
            return default
        c_v = self._r_close.item(cj)
        if not math.isfinite(c_v):
            self._cache[sym] = None
            return default
        if self._fb.allow_adjusted_execution:
            sc = (
                self._r_scale.item(cj)
                if (self._r_scale is not None and self._fu_l[j] == 0)
                else 1.0
            )
            b = {
                "open": self._r_open.item(cj) * sc,
                "high": self._r_high.item(cj) * sc,
                "low": self._r_low.item(cj) * sc,
                "close": c_v * sc,
                "volume": self._r_vol.item(cj),
                "is_suspended": bool(self._r_susp.item(cj)),
                "up_limit": self._r_up.item(cj) * sc,
                "down_limit": self._r_down.item(cj) * sc,
                "execution_unavailable": False,
                "share_factor": 1.0,
            }
        else:
            b = {
                "open": self._r_open.item(cj),
                "high": self._r_high.item(cj),
                "low": self._r_low.item(cj),
                "close": c_v,
                "volume": self._r_vol.item(cj),
                "is_suspended": bool(self._r_susp.item(cj)),
                "up_limit": self._r_up.item(cj),
                "down_limit": self._r_down.item(cj),
                "execution_unavailable": bool(self._r_unav.item(cj)),
                "share_factor": self._r_sf.item(cj),
            }
        self._cache[sym] = b
        return b

    def __getitem__(self, sym: str) -> dict[str, Any]:
        val = self.get(sym, _SENTINEL)
        if val is _SENTINEL:
            raise KeyError(sym)
        return val

    def __contains__(self, sym: object) -> bool:
        if not isinstance(sym, str):
            return False
        return self.get(sym) is not None

    def __iter__(self):
        for sym in self._fb.symbols:
            if self.get(sym) is not None:
                yield sym

    def __len__(self) -> int:
        return sum(1 for _ in self)


_VALID_LISTING_DAY_CACHE: dict[str, str] = {}


def _audit_listing_coverage_fabric(
    symbols: list[str],
    fb: _FabricEventBacking,
    calendar_dates: list[str],
    metadata: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Numba/vectorized bit-exact equivalent of `audit_listing_coverage` directly over `_FabricEventBacking`."""
    from datetime import date as _date
    from .accelerator import accel_audit_listing_counts

    calendar = sorted(set(calendar_dates))
    n_cal = len(calendar)
    cal0 = calendar[0] if n_cal > 0 else ""
    cal_last = calendar[-1] if n_cal > 0 else ""
    groups = {
        kind: dict(poolSymbols=0, outsideDays=0, expectedDays=0, missingDays=0, missingSymbols=0)
        for kind in ("stock", "etf", "other")
    }
    warnings: list[dict[str, Any]] = []
    unverified: list[dict[str, Any]] = []
    stock_boards = {"MAIN", "CHINEXT", "STAR", "BSE", "ST", "STOCK"}

    uniq_syms = list(dict.fromkeys(symbols))
    n_u = len(uniq_syms)
    cal_rows = np.array([fb.date_to_row.get(d, -1) for d in calendar], dtype=np.int64)
    valid_cal_pos = np.flatnonzero(cal_rows >= 0).astype(np.int32)
    valid_cal_rows = cal_rows[valid_cal_pos].astype(np.int32)
    s2p = fb.sym_to_pos
    col_l = fb._col_list
    u_cols = np.array([col_l[s2p[s]] if s in s2p else -1 for s in uniq_syms], dtype=np.int64)
    iso_cache = _VALID_LISTING_DAY_CACHE
    if len(iso_cache) > 32768:
        iso_cache.clear()

    def _listing_day(val: Any) -> str | None:
        if val is None or val == "":
            return None
        if isinstance(val, str):
            d10 = val[:10]
            hit = iso_cache.get(d10)
            if hit is not None:
                return hit
            norm = _date.fromisoformat(d10).isoformat()
            iso_cache[d10] = norm
            return norm
        if (isinstance(val, float) and math.isnan(val)) or val is pd.NaT:
            return None
        d10 = str(val)[:10]
        hit = iso_cache.get(d10)
        if hit is not None:
            return hit
        norm = _date.fromisoformat(d10).isoformat()
        iso_cache[d10] = norm
        return norm

    starts = np.zeros(n_u, dtype=np.int32)
    stops = np.full(n_u, n_cal, dtype=np.int32)
    kinds: list[str] = []
    reasons: list[str] = []

    for idx_u, symbol in enumerate(uniq_syms):
        meta = metadata.get(symbol)
        board = str(meta.get("board_type", "")).upper() if meta else ""
        kind = "etf" if board == "ETF" else "stock" if board in stock_boards else "other"
        kinds.append(kind)
        groups[kind]["poolSymbols"] += 1
        try:
            listed = _listing_day(meta.get("list_date") if meta else None)
            delisted = _listing_day(meta.get("delist_date") if meta else None)
            if listed and delisted and delisted < listed:
                raise ValueError
            reason = "" if listed else "缺上市日期"
        except (ValueError, TypeError):
            listed = delisted = None
            reason = "挂牌日期无效"
        reasons.append(reason)
        if not listed or not n_cal or listed <= cal0:
            start = 0
        elif listed > cal_last:
            start = n_cal
        else:
            start = bisect_left(calendar, listed)
        if not delisted or not n_cal or delisted >= cal_last:
            stop = n_cal if (not delisted or delisted >= cal_last) else 0
            if delisted and n_cal and delisted == cal_last:
                stop = n_cal
        elif delisted < cal0:
            stop = 0
        else:
            stop = bisect_right(calendar, delisted)
        if kind == "etf" and delisted and stop and calendar[stop - 1] == delisted:
            cj = int(u_cols[idx_u])
            r_del = int(cal_rows[stop - 1])
            traded = False
            if cj >= 0 and r_del >= 0 and math.isfinite(float(fb.raw_close[r_del, cj])):
                if not bool(fb.is_suspended[r_del, cj]):
                    v_d = float(fb.raw_volume[r_del, cj])
                    a_d = float(fb.raw_amount[r_del, cj])
                    traded = (math.isfinite(v_d) and v_d > 0.0) or (math.isfinite(a_d) and a_d > 0.0)
            if not traded:
                stop -= 1
        starts[idx_u] = start
        stops[idx_u] = stop

    present_counts = None
    if valid_cal_pos.size > 0 and n_u > 0:
        present_counts = accel_audit_listing_counts(
            fb.raw_close, valid_cal_pos, valid_cal_rows, u_cols, starts, stops
        )
    if present_counts is None:
        present_counts = np.zeros(n_u, dtype=np.int32)
        present_u = np.flatnonzero(u_cols >= 0)
        if valid_cal_pos.size > 0 and present_u.size > 0:
            csum = np.zeros((n_cal + 1, n_u), dtype=np.int32)
            has_bar = np.zeros((n_cal, present_u.size), dtype=np.int32)
            has_bar[valid_cal_pos, :] = np.isfinite(fb.raw_close[valid_cal_rows, :][:, u_cols[present_u]]).astype(np.int32)
            csum[1:, present_u] = np.cumsum(has_bar, axis=0)
            for idx_u in range(n_u):
                st_i, sp_i = int(starts[idx_u]), int(stops[idx_u])
                if sp_i > st_i:
                    present_counts[idx_u] = csum[sp_i, idx_u] - csum[st_i, idx_u]

    for idx_u, symbol in enumerate(uniq_syms):
        kind = kinds[idx_u]
        group = groups[kind]
        exp_days = max(0, int(stops[idx_u]) - int(starts[idx_u]))
        group["outsideDays"] += n_cal - exp_days
        if exp_days == 0:
            continue
        present_days = int(present_counts[idx_u])
        missing = exp_days - present_days
        reason = reasons[idx_u]
        if reason:
            if missing:
                unverified.append(dict(symbol=symbol, assetClass=kind, uncertainDays=missing, reason=reason))
            continue
        group["expectedDays"] += exp_days
        if missing:
            group["missingSymbols"] += 1
            group["missingDays"] += missing
            warnings.append(
                dict(
                    symbol=symbol,
                    assetClass=kind,
                    expectedDays=exp_days,
                    presentDays=present_days,
                    missingDays=missing,
                    coveragePct=round(100 * present_days / exp_days, 2),
                )
            )
    return dict(version=2, calendarDays=n_cal, groups=groups, unverified=unverified), warnings


_SENTINEL = object()


def run_backtest_core(
    bars_by_symbol: dict[str, pd.DataFrame],
    symbols: list[str],
    market: str,
    start_date: str,
    end_date: str,
    init_fn: Callable[[BacktestContext], None],
    on_bar_fn: Callable[[BacktestContext, str], None],
    *,
    profile: MarketProfile | None = None,
    profile_overrides: dict[str, Any] | None = None,
    initial_cash: float = 1_000_000.0,
    match_mode: str = "next_open",
    risk_config: RiskConfig | None = None,
    benchmark_df: pd.DataFrame | None = None,
    benchmark_symbol: str = "",
    symbol_meta: dict[str, dict[str, Any]] | None = None,
    sector_timeline: dict[str, list[tuple[str, dict[str, str]]]] | None = None,
    params: dict[str, Any] | None = None,
    timeline: list[str] | None = None,
    bar_freq: str | None = None,
    load_history: Callable[[str, str], pd.DataFrame] | None = None,
    trace=None,
    history_guard=None,
    membership=None,
    closed_history=None,
    warmup_period: int = 0,
    risk_free_rate: float = 0.0,
    allow_adjusted_execution: bool = False,
    fabric_backing: _FabricEventBacking | None = None,
    bench_map_override: dict[str, float] | None = None,
    raw_rejects_out: bool = False,
    lazy_sector_loader: Callable[[list[str]], dict[str, list[tuple[str, dict[str, str]]]]] | None = None,
    progress_cb: Callable[[float, str], None] | None = None,
    log_cb: Callable[[str, str], None] | None = None,
) -> dict[str, Any]:
    """Pure in-memory event-driven multi-market backtest loop (directly unit-testable)."""
    prof = profile or get_market_profile(market, profile_overrides)
    r_cfg = risk_config or RiskConfig()
    meta_map = symbol_meta or {}
    if allow_adjusted_execution:
        exec_meta_map = {
            sym: {
                **meta,
                "actions": {
                    d: {"recovery": act["recovery"]}
                    for d, act in (meta.get("actions") or {}).items()
                    if act.get("recovery") is not None
                },
            }
            for sym, meta in meta_map.items()
        }
    else:
        exec_meta_map = meta_map
    risk_mgr = RiskManager(r_cfg, meta_map, sector_timeline)

    lot_sizes = {
        sym: float(meta_map[sym]["lot_size"])
        for sym in symbols
        if sym in meta_map and meta_map[sym].get("lot_size")
    }
    broker = Broker(prof, initial_cash=initial_cash, symbol_lot_sizes=lot_sizes)

    # Standardize bar DataFrames with a unified `dt` string column (or use zero-copy fabric backing!)
    norm_bars: dict[str, pd.DataFrame] = {}
    execution_bars: dict[str, _ExecutionBars] = {}
    unavailable_summary: dict[str, dict[str, Any]] = {}
    all_dts: set[str] = set()
    pre_start_dts: set[str] = set()
    if fabric_backing is not None:
        unavailable_summary = dict(fabric_backing.unavailable_summary)
        all_dts.update(fabric_backing.eval_observed_dts)
    else:
        for symbol_index, sym in enumerate(symbols):
            if progress_cb and symbol_index % 128 == 0:
                progress_cb(20 + 10 * symbol_index / len(symbols),
                            f"准备撮合索引（已检查 {symbol_index}/{len(symbols)} 个候选标的）")
            df = bars_by_symbol.get(sym)
            if df is None or df.empty:
                continue
            w = df.copy(deep=False)
            time_column = "dt" if "dt" in df else ("bar_time" if "bar_time" in df else "trade_date")
            w["dt"] = df[time_column].astype(str)
            if not w.dt.is_monotonic_increasing or not w.dt.is_unique:
                w = w.sort_values("dt").drop_duplicates(subset=["dt"], keep="last")
            w = w.reset_index(drop=True)
            dates = w.dt.tolist()
            first = bisect_left(dates, start_date)
            stop = bisect_left(dates, end_date + "\uffff")
            if allow_adjusted_execution:
                adj_w = _signal_bars(w).copy(deep=False)
                adj_w["execution_unavailable"] = False
                adj_w["share_factor"] = 1.0
                norm_bars[sym] = adj_w
                execution_bars[sym] = _ExecutionBars(adj_w, dates, meta_map.get(sym))
            else:
                if "execution_unavailable" in w:
                    unavail_slice = w["execution_unavailable"].iloc[first:stop].fillna(False).astype(bool)
                    if unavail_slice.any():
                        bad = w["dt"].iloc[first:stop].loc[unavail_slice]
                        unavailable_summary[sym] = {
                            "days": int(len(bad)),
                            "firstDate": str(bad.iloc[0]),
                            "lastDate": str(bad.iloc[-1]),
                        }
                norm_bars[sym] = _signal_bars(w)
                execution_bars[sym] = _ExecutionBars(w, dates, meta_map.get(sym))
            all_dts.update(dates[first:stop])
            if first > 0:
                pre_start_dts.update(dates[:first])

    eval_timeline = list(timeline) if timeline else sorted(all_dts)
    if not eval_timeline or not all_dts:
        raise ValueError(f"选定区间 {start_date} ~ {end_date} 内在本地 DuckDB 未找到任何 K 线数据，请先同步历史数据")

    # Benchmark nav lookup (vectorized, zero iterrows)
    bench_map: dict[str, float] = dict(bench_map_override) if bench_map_override is not None else {}
    if not bench_map and benchmark_df is not None and not benchmark_df.empty:
        b_col = "dt" if "dt" in benchmark_df.columns else ("bar_time" if "bar_time" in benchmark_df.columns else "trade_date")
        px_col = "signal_close" if "signal_close" in benchmark_df.columns else "close"
        is_daily_bench = bar_freq == "1d" or b_col == "trade_date"
        for b_dt, b_px_v in zip(benchmark_df[b_col].astype(str), benchmark_df[px_col].to_numpy(dtype=np.float64)):
            key_dt = b_dt[:10] if (is_daily_bench and len(b_dt) >= 10) else b_dt
            bench_map[key_dt] = float(b_px_v)

    bars_today: Any = (
        _LazyFabricDayBars(fabric_backing, broker.retired_symbols)
        if fabric_backing is not None
        else _LazyDayBars(execution_bars, broker.retired_symbols)
    )
    held_prices: dict[str, float] = {}

    def _lazy_price_lookup(sym: str) -> float | None:
        if sym in held_prices:
            return held_prices[sym]
        if sym in broker.retired_symbols or not ctx._current_dt:
            return None
        if fabric_backing is not None:
            return fabric_backing.latest_close_up_to(sym, ctx._current_dt)
        series = execution_bars.get(sym)
        if series is None:
            return None
        return series.latest_close_up_to(ctx._current_dt)

    _has_rebal_tol = float(r_cfg.rebalance_tolerance or 0.0) > 0.0
    _has_daily_loss = bool(r_cfg.max_daily_loss_pct)
    _can_noop_skip = (not prof.allow_fractional) and (not _has_daily_loss)
    _batch_orders_enabled = (
        trace is None
        and fabric_backing is not None
        and match_mode == "next_open"
        and _can_noop_skip
    )

    ctx = BacktestContext(broker, symbols, norm_bars, params=params, log_cb=log_cb,
                          bar_freq=bar_freq, load_history=load_history, closed_history=closed_history,
                          native_dates={sym: bars.dates for sym, bars in execution_bars.items()} if fabric_backing is None else None,
                          price_lookup=_lazy_price_lookup,
                          fabric_backing=fabric_backing,
                          batch_orders_enabled=_batch_orders_enabled, max_holdings=r_cfg.max_holdings)
    ctx._history_guard = history_guard

    def may_open(intent, dt):
        return membership is None or (intent.symbol in membership(dt) and
                                      intent.symbol in membership(intent.signal_dt or dt))

    if membership is not None:
        ctx._set_universe_members(membership(start_date), symbols)
    init_fn(ctx)

    pending_next_open: list[OrderIntent] = []
    pending_batch_buys: list[Any] = []
    holdings_history = []
    deferred_holdings_weights: list[tuple[str, dict[str, float]]] | None = (
        [] if (lazy_sector_loader is not None and r_cfg.max_sector_pct is None) else None
    )
    ever_held_syms: set[str] = set()
    equity_curve: list[dict[str, Any]] = []
    bench_base: float | None = None
    running_peak_eq = float(initial_cash)
    if eval_timeline and eval_timeline[-1][:10] >= end_date[:10]:
        tail: list[str] = []
    else:
        events = {sym: meta["actions"] for sym, meta in exec_meta_map.items() if meta.get("actions")}
        tail = accounting_tail_dates(eval_timeline, exec_meta_map, events, start_date, end_date)
    eval_timeline.extend(tail)
    total_steps = len(eval_timeline)

    prior_factors: dict[str, tuple[float, str]] = {}
    warmup_bars = max(0, int(warmup_period or 0))
    pre_start_bars = int(fabric_backing.eval_start) if fabric_backing is not None else len(pre_start_dts)
    effective_warmup_bars = max(0, warmup_bars - pre_start_bars)
    _has_card174 = bool(r_cfg.enable_card174_guard and r_cfg.regulatory_blacklist)
    _can_fast_max_hold = (
        _can_noop_skip
        and (not r_cfg.max_drawdown_halt_pct)
        and (r_cfg.max_holdings > 0)
    )
    _max_holdings = int(r_cfg.max_holdings)
    _max_holdings_reason = f"超过最大同时持股数上限 ({_max_holdings})"
    _is_cn_board = prof.price_limit_mode == "cn_board"
    _slippage = prof.slippage_bps / 10000.0
    _slip_mult = 1.0 if prof.market == "CN" else 1.0 + _slippage
    _eff_buy_rate = 1.0 + prof.commission_rate + prof.buy_stamp_duty + (_slippage if prof.market == "CN" else 0.0)
    _min_comm = prof.min_commission
    _has_open_scalars = hasattr(bars_today, "open_exec_scalars")
    _fast_rej_bundle = (
        _FastRejectBundle(
            broker.rejects,
            fabric_backing.symbols if fabric_backing is not None else [],
            eval_timeline,
            _max_holdings_reason,
        )
        if raw_rejects_out
        else None
    )
    if _batch_orders_enabled and fabric_backing is not None:
        from .accelerator import accel_eval_batch_buys_day as _accel_eval_batch_day

        fb_dates_b = fabric_backing.dates
        n_fb_d = len(fb_dates_b)
        fb_d0 = fb_dates_b[0] if n_fb_d > 0 else ""
        _fb_star = np.array([is_star_equity(s, prof.market) for s in fabric_backing.symbols], dtype=bool)
        _fb_step_arr = np.array([broker.step_size_for(s) for s in fabric_backing.symbols], dtype=np.float64)
        _fb_step_arr[_fb_star] = 1.0
        _fb_list_row = np.array(
            [0 if (not ld or ld <= fb_d0) else bisect_left(fb_dates_b, ld) for ld in fabric_backing._list_dates],
            dtype=np.int32,
        )
        _fb_delist_row = np.array(
            [n_fb_d if not dd else bisect_right(fb_dates_b, dd) for dd in fabric_backing._delist_dates],
            dtype=np.int32,
        )
        _fb_zero_retired = np.zeros(len(fabric_backing.symbols), dtype=np.uint8)
    else:
        _accel_eval_batch_day = None
        _fb_step_arr = None
        _fb_list_row = None
        _fb_delist_row = None
        _fb_zero_retired = None
    for step_idx, dt in enumerate(eval_timeline):
        broker.on_new_day(dt)
        broker.account_session(dt, exec_meta_map, held_prices)
        risk_mgr.on_new_day(dt, broker.total_equity(held_prices))
        bars_today.reset(dt)
        active_syms: set[str] = {s for s, p in broker.positions.items() if abs(p.quantity) > 1e-9}

        # Share factor reinvestment check strictly over currently active positions (O(K) instead of O(N)!)
        if not allow_adjusted_execution and active_syms:
            for sym in list(active_syms):
                if fabric_backing is not None:
                    if not fabric_backing.has_sf_change_for(sym):
                        continue
                else:
                    series = execution_bars.get(sym)
                    if series is None or not series.has_sf_change:
                        continue
                b = bars_today.get(sym)
                if b is not None and not b.get("execution_unavailable"):
                    factor = b.get("share_factor", 1.0)
                    if np.isfinite(factor) and factor > 0:
                        previous, last_day = prior_factors.get(sym, (factor, dt[:10]))
                        ratio = factor / previous
                        documented = broker.factor_action_days.get(sym, "") > last_day
                        if abs(ratio - 1) > 1e-10 and not documented:
                            broker.apply_return_factor(sym, ratio, dt[:10], held_prices.get(sym))
                            if sym in held_prices:
                                held_prices[sym] /= ratio
                        prior_factors[sym] = (factor, dt[:10])

        # 1. Execute queued next_open orders at TODAY'S OPEN before today's close signal (O(K) open_prices!)
        open_prices: dict[str, float] = dict(held_prices)
        for sym in active_syms:
            b = bars_today.get(sym)
            if b is not None and not b.get("execution_unavailable"):
                open_prices[sym] = float(b["open"])
        open_eq = broker.total_equity(open_prices)
        risk_mgr.observe_equity(dt, open_eq)
        if match_mode == "next_open" and (pending_next_open or pending_batch_buys):
            deferred_next_open: list[OrderIntent] = []
            cached_eq = open_eq
            cached_aff_cash = max(0.0, (broker.cash - _min_comm) / _eff_buy_rate)
            peak_updated = False
            for intent in _order_execution_sequence(pending_next_open, broker):
                sym_i = intent.symbol
                if (
                    _can_noop_skip
                    and intent.kind == "target_percent"
                    and intent.value > 0.0
                    and sym_i not in active_syms
                ):
                    if _has_open_scalars:
                        op_px, is_unav, is_susp, vol_v, lo_v, up_v = bars_today.open_exec_scalars(sym_i)
                    else:
                        op_px, is_unav = bars_today.open_and_unavail(sym_i)
                        is_susp, vol_v, lo_v, up_v = False, 0.0, math.nan, 0.0
                    if op_px is None:
                        deferred_next_open.append(intent)
                        continue
                    if not is_unav:
                        if not math.isfinite(op_px) or op_px <= 0.0:
                            continue
                        delta_val = cached_eq * intent.value
                        if delta_val < 1e-6:
                            continue
                        slip_px = op_px * _slip_mult
                        req_sh = (delta_val if delta_val < cached_aff_cash else cached_aff_cash) / slip_px
                        step_s = 200.0 if is_star_equity(sym_i, prof.market) else broker.step_size_for(sym_i)
                        if req_sh < step_s - 1e-8:
                            continue
                        if _can_fast_max_hold and _has_open_scalars and len(active_syms) >= _max_holdings:
                            qty_f = broker._round_qty(req_sh, sym_i)
                            if qty_f <= 1e-12:
                                continue
                            if not may_open(intent, dt):
                                broker.rejects.append(RejectRecord(sym_i, dt, "BUY", qty_f, "信号日或成交日不在股票池成分内，仅允许平仓"))
                                continue
                            if is_susp or not (math.isfinite(vol_v) and vol_v > 0.0):
                                broker.rejects.append(RejectRecord(sym_i, dt, "BUY", qty_f, "标的停牌或无成交量，订单被拒"))
                                continue
                            if _is_cn_board and math.isfinite(up_v) and up_v > 0.0:
                                if abs(op_px - up_v) <= 1e-4:
                                    broker.rejects.append(RejectRecord(sym_i, dt, "BUY", qty_f, f"A股涨停板封死 ({up_v:.2f})，买单无法成交"))
                                    continue
                            if not peak_updated:
                                risk_mgr.update_peak(cached_eq)
                                peak_updated = True
                            if _has_card174:
                                c174_i = risk_mgr._is_card174_blocked(sym_i, dt)
                                if c174_i:
                                    broker.rejects.append(RejectRecord(sym_i, dt, "BUY", qty_f, f"风控拦截：{c174_i}"))
                                    continue
                            broker.rejects.append(RejectRecord(sym_i, dt, "BUY", qty_f, _max_holdings_reason))
                            continue
                b = bars_today.get(sym_i)
                if b is None:
                    deferred_next_open.append(intent)
                    continue
                if b.get("execution_unavailable"):
                    broker.execute_order(intent, dt, b, open_prices, match_mode="next_open", risk_manager=risk_mgr,
                                         allow_open=may_open(intent, dt))
                    deferred_next_open.append(intent)
                    continue
                if _has_rebal_tol and risk_mgr.is_within_rebalance_tolerance(broker, intent, open_prices, float(b["open"])):
                    continue
                if _has_daily_loss:
                    intent, _ = risk_mgr.enforce_daily_loss_order(broker, intent, dt, open_prices, float(b["open"]))
                    if intent is None:
                        continue
                was_held = sym_i in active_syms
                fill = broker.execute_order(intent, dt, b, open_prices, match_mode="next_open", risk_manager=risk_mgr,
                                            allow_open=may_open(intent, dt))
                if fill is not None:
                    pos_now = broker.positions.get(sym_i)
                    now_active = pos_now is not None and abs(pos_now.quantity) > 1e-9
                    if now_active:
                        active_syms.add(sym_i)
                    else:
                        active_syms.discard(sym_i)
                        if trace is None and pos_now is not None and abs(pos_now.entry_fees) <= 1e-12 and abs(pos_now.locked_qty) <= 1e-12:
                            broker.positions.pop(sym_i, None)
                    if not was_held and now_active:
                        op_f = float(b["open"])
                        held_prices[sym_i] = op_f
                        open_prices[sym_i] = op_f
                        if not allow_adjusted_execution:
                            if fabric_backing is not None:
                                if fabric_backing.has_sf_change_for(sym_i):
                                    sf_info = fabric_backing.last_known_share_factor_up_to(sym_i, dt)
                                    if sf_info is not None:
                                        prior_factors[sym_i] = sf_info
                            else:
                                ser = execution_bars.get(sym_i)
                                if ser is not None and ser.has_sf_change:
                                    sf_info = ser.last_known_share_factor_up_to(dt)
                                    if sf_info is not None:
                                        prior_factors[sym_i] = sf_info
                    cached_eq = broker.total_equity(open_prices)
                    cached_aff_cash = max(0.0, (broker.cash - _min_comm) / _eff_buy_rate)
                    peak_updated = False

            # Vectorized/Numba batch execution for high-fanout target_percent buys (zero per-order object overhead!)
            deferred_batch_buys: list[Any] = []
            if pending_batch_buys and fabric_backing is not None:
                fb = fabric_backing
                r_today = bars_today._row
                fb_syms = fb.symbols
                s2p_fb = fb.sym_to_pos
                retired_set = broker.retired_symbols
                if retired_set:
                    ret_mask = np.zeros(len(fb_syms), dtype=np.uint8)
                    for s_ret in retired_set:
                        j_ret = s2p_fb.get(s_ret, -1)
                        if j_ret >= 0:
                            ret_mask[j_ret] = 1
                else:
                    ret_mask = _fb_zero_retired
                mem_today = membership(dt) if membership is not None else None
                for batch_desc in pending_batch_buys:
                    hits_j, per_w, bias5_row, sig_dt, ma_n = batch_desc
                    if r_today < 0:
                        deferred_batch_buys.append(batch_desc)
                        continue
                    delta_hi = cached_eq * per_w
                    budget_hi = delta_hi if delta_hi < cached_aff_cash else cached_aff_cash
                    nb_out = (
                        _accel_eval_batch_day(
                            hits_j,
                            fb.col_idx,
                            fb.force_unit,
                            _fb_list_row,
                            _fb_delist_row,
                            _fb_step_arr,
                            ret_mask,
                            r_today,
                            bars_today._r_close,
                            bars_today._r_open,
                            bars_today._r_low,
                            bars_today._r_up,
                            bars_today._r_vol,
                            bars_today._r_susp,
                            bars_today._r_unav,
                            bars_today._r_scale,
                            fb.allow_adjusted_execution,
                            _is_cn_board,
                            delta_hi,
                            budget_hi,
                            _slip_mult,
                        )
                        if (_accel_eval_batch_day is not None and _slip_mult >= 1.0)
                        else None
                    )
                    if nb_out is not None:
                        defer_j, keep_j, keep_op, keep_qty, keep_status, keep_up = nb_out
                    else:
                        cjs = fb.col_idx[hits_j]
                        valid_cj = cjs >= 0
                        safe_cj = np.where(valid_cj, cjs, 0)
                        not_delisted = valid_cj & (r_today < _fb_delist_row[hits_j]) & (ret_mask[hits_j] == 0)
                        tradable = not_delisted & (r_today >= _fb_list_row[hits_j])
                        c_arr = bars_today._r_close[safe_cj]
                        has_bar = tradable & np.isfinite(c_arr)
                        defer_j = hits_j[not_delisted & (~has_bar)]
                        active_hits = hits_j[has_bar]
                        if active_hits.size == 0:
                            if defer_j.size > 0:
                                deferred_batch_buys.append((defer_j, per_w, bias5_row, sig_dt, ma_n))
                            continue
                        acjs = fb.col_idx[active_hits]
                        op_arr = bars_today._r_open[acjs].astype(np.float64, copy=False)
                        if fb.allow_adjusted_execution:
                            if bars_today._r_scale is not None:
                                sc_arr = np.where(fb.force_unit[active_hits] == 0, bars_today._r_scale[acjs], 1.0)
                                op_arr = op_arr * sc_arr
                            unav_arr = np.zeros(active_hits.size, dtype=bool)
                        else:
                            unav_arr = bars_today._r_unav[acjs].astype(bool)
                        valid_op = np.isfinite(op_arr) & (op_arr > 0.0)
                        with np.errstate(divide="ignore", invalid="ignore"):
                            req_arr = np.where(valid_op, budget_hi / (op_arr * _slip_mult), 0.0)
                        step_sub = _fb_step_arr[active_hits]
                        sub_qty_all = np.where(
                            step_sub > 0.0,
                            np.maximum(0.0, np.floor((req_arr + 1e-9) / step_sub)) * step_sub,
                            np.maximum(0.0, req_arr),
                        )
                        keep = unav_arr | (
                            valid_op & (delta_hi >= 1e-6) & ((step_sub <= 0.0) | (req_arr >= step_sub - 1e-8)) & (sub_qty_all > 1e-12)
                        )
                        k_idx = np.flatnonzero(keep)
                        keep_j = active_hits[k_idx]
                        keep_op = op_arr[k_idx]
                        keep_qty = np.round(sub_qty_all[k_idx], 6)
                        k_acjs = acjs[k_idx]
                        k_unav = unav_arr[k_idx]
                        v_k = bars_today._r_vol[k_acjs]
                        m_susp_k = (~k_unav) & (bars_today._r_susp[k_acjs].astype(bool) | ~(np.isfinite(v_k) & (v_k > 0.0)))
                        if _is_cn_board:
                            u_k = bars_today._r_up[k_acjs].astype(np.float64, copy=False)
                            if fb.allow_adjusted_execution and bars_today._r_scale is not None:
                                sc_k = np.where(fb.force_unit[keep_j] == 0, bars_today._r_scale[k_acjs], 1.0)
                                u_k = u_k * sc_k
                            u_val_k = np.isfinite(u_k) & (u_k > 0.0)
                            m_lim_k = (~k_unav) & (~m_susp_k) & u_val_k & (np.abs(keep_op - u_k) <= 1e-4)
                        else:
                            u_k = np.zeros(keep_j.size, dtype=np.float64)
                            m_lim_k = np.zeros(keep_j.size, dtype=bool)
                        keep_status = np.zeros(keep_j.size, dtype=np.uint8)
                        keep_status[k_unav] = 1
                        keep_status[m_susp_k] = 2
                        keep_status[m_lim_k] = 3
                        keep_up = u_k

                    if defer_j.size > 0:
                        deferred_batch_buys.append((defer_j, per_w, bias5_row, sig_dt, ma_n))
                    lot_ok = (keep_status == 1) | (~_fb_star[keep_j]) | (keep_qty >= 200)
                    keep_j, keep_op, keep_qty, keep_status, keep_up = (
                        a[lot_ok] for a in (keep_j, keep_op, keep_qty, keep_status, keep_up))
                    n_keep_b = int(keep_j.shape[0])
                    if n_keep_b == 0:
                        continue

                    mem_sig = membership(sig_dt or dt) if membership is not None else None
                    rej_append = broker.rejects.append
                    _floor = math.floor

                    can_vec_tail = (
                        _fast_rej_bundle is not None
                        and _can_fast_max_hold
                        and not _has_card174
                        and mem_today is None
                    )
                    last_special_idx = -1
                    if can_vec_tail:
                        if np.any(keep_status == 1):
                            last_special_idx = int(np.flatnonzero(keep_status == 1)[-1])
                        if active_syms:
                            for s_act in active_syms:
                                j_act = s2p_fb.get(s_act, -1)
                                if j_act >= 0:
                                    pos_act = int(np.searchsorted(keep_j, j_act))
                                    if pos_act < n_keep_b and int(keep_j[pos_act]) == j_act and pos_act > last_special_idx:
                                        last_special_idx = pos_act

                    vec_tail_pos = -1
                    budget_changed = False
                    for idx_kp in range(n_keep_b):
                        if (
                            can_vec_tail
                            and idx_kp > last_special_idx
                            and len(active_syms) >= _max_holdings
                        ):
                            vec_tail_pos = idx_kp
                            break
                        j_h = int(keep_j[idx_kp])
                        sym_h = fb_syms[j_h]
                        st_h = int(keep_status[idx_kp])
                        if (
                            st_h != 1
                            and sym_h not in active_syms
                            and _can_fast_max_hold
                            and len(active_syms) >= _max_holdings
                        ):
                            if delta_hi < 1e-6:
                                continue
                            if budget_changed:
                                op_h = float(keep_op[idx_kp])
                                req_h = budget_hi / (op_h * _slip_mult)
                                step_h = float(_fb_step_arr[j_h])
                                qty_h = float(max(0, _floor((req_h + 1e-9) / step_h)) * step_h) if step_h > 0.0 else max(0.0, req_h)
                                if qty_h <= 1e-12 or (_fb_star[j_h] and qty_h < 200):
                                    continue
                            else:
                                qty_h = float(keep_qty[idx_kp])
                            if mem_today is not None and (sym_h not in mem_today or sym_h not in mem_sig):
                                rej_append(RejectRecord(sym_h, dt, "BUY", qty_h, "信号日或成交日不在股票池成分内，仅允许平仓"))
                                continue
                            if st_h == 2:
                                rej_append(RejectRecord(sym_h, dt, "BUY", qty_h, "标的停牌或无成交量，订单被拒"))
                                continue
                            if st_h == 3:
                                rej_append(RejectRecord(sym_h, dt, "BUY", qty_h, f"A股涨停板封死 ({float(keep_up[idx_kp]):.2f})，买单无法成交"))
                                continue
                            if not peak_updated:
                                risk_mgr.update_peak(cached_eq)
                                peak_updated = True
                            if _has_card174:
                                c174_h = risk_mgr._is_card174_blocked(sym_h, dt)
                                if c174_h:
                                    rej_append(RejectRecord(sym_h, dt, "BUY", qty_h, f"风控拦截：{c174_h}"))
                                    continue
                            rej_append(RejectRecord(sym_h, dt, "BUY", qty_h, _max_holdings_reason))
                            continue

                        # Standard exact execution for slots < max_holdings, unav, or already-active symbols
                        b5_h = float(bias5_row[j_h])
                        intent_h = OrderIntent(sym_h, "target_percent", per_w, f"站稳MA{ma_n}且MA5乖离={b5_h:.1f}%可控，右侧入场", sig_dt)
                        b_h = bars_today.get(sym_h)
                        if b_h is None:
                            deferred_next_open.append(intent_h)
                            continue
                        if b_h.get("execution_unavailable"):
                            broker.execute_order(intent_h, dt, b_h, open_prices, match_mode="next_open", risk_manager=risk_mgr,
                                                 allow_open=may_open(intent_h, dt))
                            deferred_next_open.append(intent_h)
                            continue
                        if _has_rebal_tol and risk_mgr.is_within_rebalance_tolerance(broker, intent_h, open_prices, float(b_h["open"])):
                            continue
                        was_held_h = sym_h in active_syms
                        fill_h = broker.execute_order(intent_h, dt, b_h, open_prices, match_mode="next_open", risk_manager=risk_mgr,
                                                      allow_open=may_open(intent_h, dt))
                        if fill_h is not None:
                            pos_now_h = broker.positions.get(sym_h)
                            now_act_h = pos_now_h is not None and abs(pos_now_h.quantity) > 1e-9
                            if now_act_h:
                                active_syms.add(sym_h)
                            else:
                                active_syms.discard(sym_h)
                                if trace is None and pos_now_h is not None and abs(pos_now_h.entry_fees) <= 1e-12 and abs(pos_now_h.locked_qty) <= 1e-12:
                                    broker.positions.pop(sym_h, None)
                            if not was_held_h and now_act_h:
                                op_fh = float(b_h["open"])
                                held_prices[sym_h] = op_fh
                                open_prices[sym_h] = op_fh
                                if not allow_adjusted_execution and fb.has_sf_change_for(sym_h):
                                    sf_info_h = fb.last_known_share_factor_up_to(sym_h, dt)
                                    if sf_info_h is not None:
                                        prior_factors[sym_h] = sf_info_h
                            cached_eq = broker.total_equity(open_prices)
                            cached_aff_cash = max(0.0, (broker.cash - _min_comm) / _eff_buy_rate)
                            delta_hi = cached_eq * per_w
                            budget_hi = delta_hi if delta_hi < cached_aff_cash else cached_aff_cash
                            budget_changed = True
                            peak_updated = False

                    if vec_tail_pos >= 0 and delta_hi >= 1e-6 and _fast_rej_bundle is not None:
                        if not budget_changed:
                            c_hits = keep_j[vec_tail_pos:]
                            c_qty = keep_qty[vec_tail_pos:]
                            c_status = keep_status[vec_tail_pos:]
                            c_up = keep_up[vec_tail_pos:]
                        else:
                            rem_j = keep_j[vec_tail_pos:]
                            rem_op = keep_op[vec_tail_pos:]
                            rem_step = _fb_step_arr[rem_j]
                            rem_req = budget_hi / (rem_op * _slip_mult)
                            rem_qty = np.where(
                                rem_step > 0.0,
                                np.maximum(0.0, np.floor((rem_req + 1e-9) / rem_step)) * rem_step,
                                np.maximum(0.0, rem_req),
                            )
                            q_ok = (rem_qty > 1e-12) & (~_fb_star[rem_j] | (rem_qty >= 200))
                            c_hits = rem_j[q_ok]
                            c_qty = np.round(rem_qty[q_ok], 6)
                            c_status = keep_status[vec_tail_pos:][q_ok]
                            c_up = keep_up[vec_tail_pos:][q_ok]
                        if c_hits.size > 0:
                            if not peak_updated and np.any(c_status == 0):
                                risk_mgr.update_peak(cached_eq)
                                peak_updated = True
                            _fast_rej_bundle.add_compact_batch(dt, step_idx, c_hits, c_qty, c_status, c_up)
            pending_next_open = deferred_next_open
            pending_batch_buys = deferred_batch_buys

        # 2. Update close prices & trailing highs ONLY for active positions (O(K)!)
        trailing_bars: dict[str, dict[str, Any]] = {}
        for sym in list(active_syms):
            b = bars_today.get(sym)
            if b is not None and not b.get("execution_unavailable"):
                held_prices[sym] = float(b["close"])
                trailing_bars[sym] = b
        # Prune closed symbols no longer in active positions or retired_claims
        if len(held_prices) > len(active_syms) + len(broker.retired_claims) + 8:
            keep_syms = active_syms | set(broker.retired_claims)
            for s in list(held_prices):
                if s not in keep_syms:
                    del held_prices[s]
                    prior_factors.pop(s, None)
        risk_mgr.observe_equity(dt, broker.total_equity(held_prices))
        if trailing_bars:
            broker.update_trailing_highs(trailing_bars)
        if membership is not None:
            ctx._set_universe_members(membership(dt), symbols)
        ctx._advance_clock(dt, held_prices, replace_prices=True)

        # 3. Compute causal ATR if trailing stop enabled
        atr_map: dict[str, float | None] = {}
        if r_cfg.trailing_atr_mult:
            for sym in broker.positions:
                h_arrs = ctx.history_arrays(sym, 25, ("high", "low", "close"))
                if h_arrs and len(h_arrs["close"]) >= 15:
                    c_arr = h_arrs["close"]
                    a_arr = ind.atr(h_arrs["high"], h_arrs["low"], c_arr, 14)
                    last_atr = float(a_arr[-1])
                    last_c = float(c_arr[-1])
                    px_cur = held_prices.get(sym)
                    if not np.isnan(last_atr) and px_cur is not None:
                        atr_map[sym] = last_atr * px_cur / last_c if last_c > 0 else None

        # 4. Run risk exits + user strategy on_bar(ctx, dt)
        risk_exits = risk_mgr.check_position_exits(broker, dt, bars_today, atr_map)
        if dt not in tail and step_idx >= effective_warmup_bars:
            on_bar_fn(ctx, dt)
        strategy_orders = ctx._pop_orders()
        new_batch_buys = ctx._pop_batch_buys() if _batch_orders_enabled else []
        combined_orders = [*risk_exits, *strategy_orders]

        if combined_orders or new_batch_buys:
            if match_mode == "close":
                for intent in _order_execution_sequence(combined_orders, broker):
                    b = bars_today.get(intent.symbol)
                    if b is None:
                        continue
                    c_px = float(b["close"])
                    if intent.symbol not in broker.positions and not b.get("execution_unavailable"):
                        held_prices[intent.symbol] = c_px
                    if _has_rebal_tol and risk_mgr.is_within_rebalance_tolerance(broker, intent, held_prices, c_px):
                        continue
                    if _has_daily_loss:
                        intent, _ = risk_mgr.enforce_daily_loss_order(broker, intent, dt, held_prices, c_px)
                        if intent is None:
                            continue
                    was_held = intent.symbol in broker.positions and abs(broker.positions[intent.symbol].quantity) > 1e-12
                    fill = broker.execute_order(intent, dt, b, held_prices, match_mode="close", risk_manager=risk_mgr,
                                                allow_open=may_open(intent, dt))
                    if fill is not None:
                        pos_c = broker.positions.get(intent.symbol)
                        if trace is None and pos_c is not None and abs(pos_c.quantity) <= 1e-9 and abs(pos_c.entry_fees) <= 1e-12 and abs(pos_c.locked_qty) <= 1e-12:
                            broker.positions.pop(intent.symbol, None)
                    if fill is not None and not was_held and intent.symbol in broker.positions:
                        if not b.get("execution_unavailable"):
                            held_prices[intent.symbol] = c_px
                        if not allow_adjusted_execution:
                            if fabric_backing is not None:
                                if fabric_backing.has_sf_change_for(intent.symbol):
                                    sf_info = fabric_backing.last_known_share_factor_up_to(intent.symbol, dt)
                                    if sf_info is not None:
                                        prior_factors[intent.symbol] = sf_info
                            else:
                                ser = execution_bars.get(intent.symbol)
                                if ser is not None and ser.has_sf_change:
                                    sf_info = ser.last_known_share_factor_up_to(dt)
                                    if sf_info is not None:
                                        prior_factors[intent.symbol] = sf_info
            else:
                # Queue for next bar open (strictly zero lookahead)
                if (pending_next_open or pending_batch_buys) and fabric_backing is not None and (combined_orders or new_batch_buys):
                    s2p = fabric_backing.sym_to_pos
                    kill_j_mask = np.zeros(len(fabric_backing.symbols), dtype=bool)
                    new_syms = set()
                    for o in combined_orders:
                        new_syms.add(o.symbol)
                        j_o = s2p.get(o.symbol, -1)
                        if j_o >= 0:
                            kill_j_mask[j_o] = True
                    for b_hits, _, _, _, _ in new_batch_buys:
                        kill_j_mask[b_hits] = True
                    if pending_next_open:
                        pending_next_open = [
                            o for o in pending_next_open
                            if o.symbol not in new_syms
                            and not (o.symbol in s2p and kill_j_mask[s2p[o.symbol]])
                        ]
                    if pending_batch_buys:
                        kept_b: list[Any] = []
                        for old_h, old_pw, old_b5, old_sdt, old_man in pending_batch_buys:
                            rem_h = old_h[~kill_j_mask[old_h]]
                            if rem_h.size > 0:
                                kept_b.append((rem_h, old_pw, old_b5, old_sdt, old_man))
                        pending_batch_buys = kept_b
                        if pending_batch_buys and combined_orders and any(
                            not ((o.kind == "shares" and o.value < 0) or (o.kind == "target_percent" and o.value <= 0))
                            for o in combined_orders
                        ):
                            fb_syms_f = fabric_backing.symbols
                            for old_h, old_pw, old_b5, old_sdt, old_man in pending_batch_buys:
                                for j_f in old_h.tolist():
                                    pending_next_open.append(
                                        OrderIntent(fb_syms_f[j_f], "target_percent", old_pw, f"站稳MA{old_man}且MA5乖离={float(old_b5[j_f]):.1f}%可控，右侧入场", old_sdt)
                                    )
                            pending_batch_buys = []
                elif pending_next_open and combined_orders:
                    new_syms = {o.symbol for o in combined_orders}
                    pending_next_open = [o for o in pending_next_open if o.symbol not in new_syms]
                if combined_orders:
                    pending_next_open.extend(combined_orders)
                if new_batch_buys:
                    pending_batch_buys.extend(new_batch_buys)

        # 5. Mark-to-market daily snapshot (O(K) active positions, reusing `eq`)
        eq = broker.total_equity(held_prices)
        risk_mgr.observe_equity(dt, eq)
        risk_mgr.update_peak(eq)
        if eq > running_peak_eq:
            running_peak_eq = eq
        dd_pct = ((eq - running_peak_eq) / running_peak_eq * 100.0) if running_peak_eq > 0 else 0.0
        inv_eq = (1.0 / eq) if eq > 0 else 0.0
        weights = {
            s: p.quantity * held_prices.get(s, p.avg_cost) * inv_eq
            for s, p in broker.positions.items()
            if abs(p.quantity) > 1e-9
        }
        gross = sum(abs(w) for w in weights.values())
        pos_pct = gross * 100.0
        if deferred_holdings_weights is not None:
            if weights:
                ever_held_syms.update(weights)
            deferred_holdings_weights.append((dt, weights))
            holdings_history.append(
                dict(
                    date=dt,
                    count=len(weights),
                    grossExposure=gross,
                    netExposure=sum(weights.values()),
                    sectorWeights={},
                    industryWeights={},
                    topHoldings=[],
                )
            )
        else:
            industries: dict[str, float] = {}
            for s, w_val in weights.items():
                lbl = risk_mgr.sector_for(s, dt)
                industries[lbl] = industries.get(lbl, 0.0) + w_val
            top_syms = sorted(weights, key=lambda s: -abs(weights[s]))[:10]
            holdings_history.append(
                dict(
                    date=dt,
                    count=len(weights),
                    grossExposure=gross,
                    netExposure=sum(weights.values()),
                    sectorWeights=industries,
                    industryWeights=industries,
                    topHoldings=[dict(symbol=s, weight=weights[s], sector=risk_mgr.sector_for(s, dt)) for s in top_syms],
                )
            )

        b_px = bench_map.get(dt)
        bench_nav = None
        if b_px is not None and np.isfinite(b_px) and b_px > 0:
            bench_base = bench_base or b_px
            bench_nav = b_px / bench_base

        if trace is not None:
            trace.append(dict(date=dt, orders=[vars(o).copy() for o in combined_orders],
                              positions={s: vars(p).copy() for s,p in broker.positions.items()},
                              cash=broker.cash, receivable=broker.total_receivables(), equity=eq))
        equity_curve.append(
            {
                "date": dt,
                "equity": round(eq, 2),
                "nav": round(eq / initial_cash, 4) if initial_cash > 0 else 1.0,
                "benchmarkNav": bench_nav,
                "drawdownPct": round(dd_pct, 2),
                "positionPct": round(pos_pct, 2),
                "cash": round(broker.cash, 2),
            }
        )

        if progress_cb and (step_idx % max(1, total_steps // 20) == 0 or step_idx == total_steps - 1):
            pct = 30.0 + (step_idx + 1) / total_steps * 65.0
            progress_cb(pct, f"回测推进 {dt} ({step_idx + 1}/{total_steps})")

    if deferred_holdings_weights is not None:
        if ever_held_syms and lazy_sector_loader is not None:
            risk_mgr.sector_timeline.update(lazy_sector_loader(sorted(ever_held_syms)))
        for h_row, (dt_h, w_h) in zip(holdings_history, deferred_holdings_weights):
            if not w_h:
                continue
            ind_h: dict[str, float] = {}
            sec_by_s: dict[str, str] = {}
            for s, w_val in w_h.items():
                lbl = risk_mgr.sector_for(s, dt_h)
                sec_by_s[s] = lbl
                ind_h[lbl] = ind_h.get(lbl, 0.0) + w_val
            top_s = sorted(w_h, key=lambda s: -abs(w_h[s]))[:10]
            h_row["sectorWeights"] = ind_h
            h_row["industryWeights"] = ind_h
            h_row["topHoldings"] = [dict(symbol=s, weight=w_h[s], sector=sec_by_s[s]) for s in top_s]

    rej_for_metrics: Any = _fast_rej_bundle if _fast_rej_bundle is not None else broker.rejects
    metrics, monthly_returns = compute_performance_metrics(
        equity_curve=equity_curve,
        trades=broker.trades,
        rejects=rej_for_metrics,
        initial_cash=initial_cash,
        total_fees=broker.total_fees,
        total_turnover=broker.total_turnover,
        annual_days=prof.annual_trading_days,
        risk_free_rate=risk_free_rate,
    )

    return {
        "metrics": metrics,
        "accountEvents": broker.account_events,
        "valuationOnlyDates": tail,
        "holdingsHistory": holdings_history,
        "equityCurve": equity_curve,
        "monthlyReturns": monthly_returns,
        "trades": [t.to_dict() for t in broker.trades],
        "rejects": _fast_rej_bundle if _fast_rej_bundle is not None else [r.to_dict() for r in broker.rejects],
        "profile": {
            "market": prof.market,
            "currency": prof.currency,
            "settlementDays": prof.settlement_days,
            "priceLimitMode": prof.price_limit_mode,
            "stepSize": prof.step_size,
            "allowFractional": prof.allow_fractional,
            "allowShort": prof.allow_short,
            "commissionRate": prof.commission_rate,
            "minCommission": prof.min_commission,
            "sellStampDuty": prof.sell_stamp_duty,
            "buyStampDuty": prof.buy_stamp_duty,
            "slippageBps": prof.slippage_bps,
            "calendarMode": prof.calendar_mode,
        },
        "benchmarkSymbol": benchmark_symbol,
        "warmupBarsPreloaded": pre_start_bars,
        "effectiveWarmupBarsSkipped": effective_warmup_bars,
        "executionUnavailable": unavailable_summary,
        "allowAdjustedExecution": allow_adjusted_execution,
    }


_REJECTS_INLINE_CAP = 500


class _FastRejectBundle:
    """Zero-object-allocation compact NumPy reject container for high-reject archived runs."""

    __slots__ = ("records", "compact_batches", "extra_count", "_fb_syms", "_eval_dates", "_mh_reason")

    def __init__(
        self,
        records: list[RejectRecord],
        fb_syms: list[str],
        eval_dates: list[str],
        mh_reason: str,
    ) -> None:
        self.records = records
        self.compact_batches: list[tuple[int, str, int, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = []
        self.extra_count: int = 0
        self._fb_syms = fb_syms
        self._eval_dates = eval_dates
        self._mh_reason = mh_reason

    def __len__(self) -> int:
        return len(self.records) + self.extra_count

    def __bool__(self) -> bool:
        return bool(self.records) or self.extra_count > 0

    def add_compact_batch(
        self,
        dt: str,
        dt_idx: int,
        js: np.ndarray,
        qtys: np.ndarray,
        status: np.ndarray,
        ups: np.ndarray,
    ) -> None:
        n = int(js.shape[0])
        if n == 0:
            return
        rem_inline = _REJECTS_INLINE_CAP - (len(self.records) + self.extra_count)
        start_k = 0
        if rem_inline > 0:
            take = n if n <= rem_inline else rem_inline
            rec_append = self.records.append
            fb_syms = self._fb_syms
            mh_r = self._mh_reason
            for k in range(take):
                st_k = int(status[k])
                rsn = (
                    mh_r
                    if st_k == 0
                    else (
                        "标的停牌或无成交量，订单被拒"
                        if st_k == 2
                        else f"A股涨停板封死 ({float(ups[k]):.2f})，买单无法成交"
                    )
                )
                rec_append(RejectRecord(fb_syms[int(js[k])], dt, "BUY", float(qtys[k]), rsn))
            start_k = take
            if start_k >= n:
                return
        if start_k > 0:
            js = js[start_k:]
            qtys = qtys[start_k:]
            status = status[start_k:]
            ups = ups[start_k:]
        self.compact_batches.append((len(self.records), dt, int(dt_idx), js, qtys, status, ups))
        self.extra_count += int(js.shape[0])

    def build_summary(self) -> list[dict[str, Any]]:
        from .accelerator import accel_accum_reject_summary

        agg: dict[tuple[str, str], list[Any]] = {}
        fb_syms = self._fb_syms
        eval_dates = self._eval_dates
        mh_r = self._mh_reason
        if self.compact_batches and fb_syms:
            n_fb = len(fb_syms)
            mh_cnt = np.zeros(n_fb, dtype=np.int32)
            mh_first = np.full(n_fb, -1, dtype=np.int32)
            mh_last = np.full(n_fb, -1, dtype=np.int32)
            for _, dt, dt_idx, js, _, st, ups in self.compact_batches:
                has_other = accel_accum_reject_summary(js, st, dt_idx, mh_cnt, mh_first, mh_last)
                if has_other is None:
                    for k in range(int(js.shape[0])):
                        st_k = int(st[k])
                        j_k = int(js[k])
                        if st_k == 0:
                            if mh_cnt[j_k] == 0:
                                mh_first[j_k] = dt_idx
                            mh_cnt[j_k] += 1
                            mh_last[j_k] = dt_idx
                        else:
                            rsn_o = (
                                "标的停牌或无成交量，订单被拒"
                                if st_k == 2
                                else f"A股涨停板封死 ({float(ups[k]):.2f})，买单无法成交"
                            )
                            key_o = (rsn_o, fb_syms[j_k])
                            ent_o = agg.get(key_o)
                            if ent_o is None:
                                agg[key_o] = [1, dt, dt]
                            else:
                                ent_o[0] += 1
                                ent_o[2] = dt
                elif has_other:
                    for k in np.flatnonzero(st != 0).tolist():
                        st_k = int(st[k])
                        j_k = int(js[k])
                        rsn_o = (
                            "标的停牌或无成交量，订单被拒"
                            if st_k == 2
                            else f"A股涨停板封死 ({float(ups[k]):.2f})，买单无法成交"
                        )
                        key_o = (rsn_o, fb_syms[j_k])
                        ent_o = agg.get(key_o)
                        if ent_o is None:
                            agg[key_o] = [1, dt, dt]
                        else:
                            ent_o[0] += 1
                            ent_o[2] = dt
            for j_hit in np.flatnonzero(mh_cnt > 0).tolist():
                agg[(mh_r, fb_syms[j_hit])] = [
                    int(mh_cnt[j_hit]),
                    eval_dates[int(mh_first[j_hit])],
                    eval_dates[int(mh_last[j_hit])],
                ]

        for rec in self.records:
            reason = rec.reason or ""
            symbol = rec.symbol or ""
            dt = rec.date or ""
            key = (reason, symbol)
            entry = agg.get(key)
            if entry is None:
                agg[key] = [1, dt, dt]
            else:
                entry[0] += 1
                if dt and (not entry[1] or dt < entry[1]):
                    entry[1] = dt
                if dt and (not entry[2] or dt > entry[2]):
                    entry[2] = dt
        rows = [
            {"reason": r, "symbol": s, "count": cnt, "firstDate": d0, "lastDate": d1}
            for (r, s), (cnt, d0, d1) in agg.items()
        ]
        rows.sort(key=lambda x: (-x["count"], x["reason"], x["symbol"]))
        return rows

    def write_jsonl_gz(self, gz_path: Path) -> None:
        reason_json_cache: dict[str, str] = {}

        def _rj(r_str: str) -> str:
            hit = reason_json_cache.get(r_str)
            if hit is None:
                hit = json.dumps(r_str, ensure_ascii=False)
                reason_json_cache[r_str] = hit
            return hit

        def _rec_line(rec: RejectRecord) -> str:
            req_sh = rec.requestedShares
            req_val = round(req_sh, 6) if (isinstance(req_sh, (int, float)) and math.isfinite(req_sh)) else None
            return (
                f'{{"symbol":{json.dumps(rec.symbol, ensure_ascii=False)},'
                f'"date":{json.dumps(rec.date, ensure_ascii=False)},'
                f'"side":{json.dumps(rec.side, ensure_ascii=False)},'
                f'"requestedShares":{"null" if req_val is None else req_val},'
                f'"reason":{_rj(rec.reason)}}}\n'
            )

        fb_syms = self._fb_syms
        sym_head = [f'{{"symbol":"{s}' for s in fb_syms]
        mh_tail = f',"reason":{_rj(self._mh_reason)}}}\n'
        susp_tail = ',"reason":"标的停牌或无成交量，订单被拒"}\n'

        recs = self.records
        cur_r = 0
        comp = zlib.compressobj(1, zlib.DEFLATED, 31)
        with gz_path.open("wb") as raw_f:
            buf: list[str] = []
            buf_cnt = 0
            for anchor_idx, dt, _, js, qtys, st, ups in self.compact_batches:
                if cur_r < anchor_idx:
                    for r_idx in range(cur_r, anchor_idx):
                        buf.append(_rec_line(recs[r_idx]))
                    buf_cnt += anchor_idx - cur_r
                    cur_r = anchor_idx
                mid = f'","date":"{dt}","side":"BUY","requestedShares":'
                js_l = js.tolist()
                qs_l = qtys.tolist()
                if not np.any(st != 0):
                    buf.append("".join([f"{sym_head[j]}{mid}{q}{mh_tail}" for j, q in zip(js_l, qs_l)]))
                else:
                    st_l = st.tolist()
                    up_l = ups.tolist()
                    buf.append(
                        "".join(
                            [
                                f"{sym_head[j]}{mid}{q}{mh_tail}"
                                if sc_i == 0
                                else (
                                    f"{sym_head[j]}{mid}{q}{susp_tail}"
                                    if sc_i == 2
                                    else f'{sym_head[j]}{mid}{q},"reason":"A股涨停板封死 ({uv_i:.2f})，买单无法成交"}}\n'
                                )
                                for j, q, sc_i, uv_i in zip(js_l, qs_l, st_l, up_l)
                            ]
                        )
                    )
                buf_cnt += len(js_l)
                if buf_cnt >= 32768:
                    chunk_b = comp.compress("".join(buf).encode("utf-8"))
                    if chunk_b:
                        raw_f.write(chunk_b)
                    buf.clear()
                    buf_cnt = 0
            if cur_r < len(recs):
                for r_idx in range(cur_r, len(recs)):
                    buf.append(_rec_line(recs[r_idx]))
            if buf:
                chunk_b = comp.compress("".join(buf).encode("utf-8"))
                if chunk_b:
                    raw_f.write(chunk_b)
            tail_b = comp.flush()
            if tail_b:
                raw_f.write(tail_b)


def _sanitize_json_value(obj: Any) -> Any:
    """Recursively replace non-finite floats (NaN/Inf) with None for strict RFC-8259 JSON."""
    if obj is None or isinstance(obj, (bool, int, str)):
        return obj
    if isinstance(obj, float):
        return None if not math.isfinite(obj) else obj
    if isinstance(obj, np.floating):
        val = float(obj)
        return None if not math.isfinite(val) else val
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, dict):
        return {k: _sanitize_json_value(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitize_json_value(v) for v in obj]
    if isinstance(obj, tuple):
        return [_sanitize_json_value(v) for v in obj]
    if isinstance(obj, np.ndarray):
        return _sanitize_json_value(obj.tolist())
    return obj


def _json_default(obj: Any) -> Any:
    if isinstance(obj, np.floating):
        val = float(obj)
        return None if (math.isnan(val) or math.isinf(val)) else val
    if isinstance(obj, np.integer):
        return int(obj)
    if isinstance(obj, np.bool_):
        return bool(obj)
    if isinstance(obj, np.ndarray):
        return _sanitize_json_value(obj.tolist())
    raise TypeError(f"Type is not JSON serializable: {type(obj).__name__}")


def _write_compact_json(path: Path, payload: Any) -> None:
    sanitized = _sanitize_json_value(payload)
    if _orjson is not None:
        try:
            path.write_bytes(
                _orjson.dumps(
                    sanitized,
                    default=_json_default,
                    option=_orjson.OPT_NON_STR_KEYS | _orjson.OPT_SERIALIZE_NUMPY,
                )
            )
            return
        except Exception:
            pass
    path.write_text(
        json.dumps(sanitized, ensure_ascii=False, separators=(",", ":"), allow_nan=False, default=_json_default),
        encoding="utf-8",
    )


def _build_reject_summary(rejects: list[Any]) -> list[dict[str, Any]]:
    agg: dict[tuple[str, str], list[Any]] = {}
    if rejects and isinstance(rejects[0], RejectRecord):
        for rec in rejects:
            reason = rec.reason or ""
            symbol = rec.symbol or ""
            dt = rec.date or ""
            key = (reason, symbol)
            entry = agg.get(key)
            if entry is None:
                agg[key] = [1, dt, dt]
            else:
                entry[0] += 1
                if dt and (not entry[1] or dt < entry[1]):
                    entry[1] = dt
                if dt and (not entry[2] or dt > entry[2]):
                    entry[2] = dt
    else:
        for item in rejects:
            if isinstance(item, RejectRecord):
                reason, symbol, dt = item.reason or "", item.symbol or "", item.date or ""
            else:
                reason = str(item.get("reason") or "")
                symbol = str(item.get("symbol") or "")
                dt = str(item.get("date") or "")
            key = (reason, symbol)
            entry = agg.get(key)
            if entry is None:
                agg[key] = [1, dt, dt]
            else:
                entry[0] += 1
                if dt and (not entry[1] or dt < entry[1]):
                    entry[1] = dt
                if dt and (not entry[2] or dt > entry[2]):
                    entry[2] = dt
    rows = [
        {"reason": r, "symbol": s, "count": cnt, "firstDate": d0, "lastDate": d1}
        for (r, s), (cnt, d0, d1) in agg.items()
    ]
    rows.sort(key=lambda x: (-x["count"], x["reason"], x["symbol"]))
    return rows


def _archive_backtest(out_path, spec, result_payload):
    # Archive spec.json, compact result.json (with bounded rejects + rejects.jsonl.gz when huge), trades.csv, equity.csv
    _write_compact_json(out_path / "spec.json", spec)

    meta_in = result_payload.get("meta")
    if isinstance(meta_in, dict) and not meta_in.get("calcEngineVersion"):
        result_payload = {**result_payload, "meta": {**meta_in, "calcEngineVersion": CALC_ENGINE_VERSION}}

    archive_payload = result_payload
    rejects = result_payload.get("rejects")
    if isinstance(rejects, _FastRejectBundle):
        total_rej = len(rejects)
        summary_rows = rejects.build_summary() if total_rej > 0 else []
        metrics = result_payload.get("metrics")
        metrics_out = {**metrics, "rejectCount": total_rej} if isinstance(metrics, dict) else metrics
        inline_rej = [r.to_dict() for r in rejects.records[:_REJECTS_INLINE_CAP]]
        if total_rej > _REJECTS_INLINE_CAP:
            gz_path = out_path / "rejects.jsonl.gz"
            rejects.write_jsonl_gz(gz_path)
            archive_payload = {
                **result_payload,
                **({"metrics": metrics_out} if metrics_out is not None else {}),
                "rejects": inline_rej,
                "rejectsTotalCount": total_rej,
                "rejectsTruncated": True,
                "rejectsArchiveFile": gz_path.name,
                "rejectSummary": summary_rows,
            }
        else:
            archive_payload = {
                **result_payload,
                **({"metrics": metrics_out} if metrics_out is not None else {}),
                "rejects": inline_rej,
                "rejectsTotalCount": total_rej,
                "rejectsTruncated": False,
                "rejectSummary": summary_rows,
            }
    elif isinstance(rejects, list):
        total_rej = len(rejects)
        is_record_list = total_rej > 0 and isinstance(rejects[0], RejectRecord)
        summary_rows = _build_reject_summary(rejects) if total_rej > 0 else []
        metrics = result_payload.get("metrics")
        metrics_out = {**metrics, "rejectCount": total_rej} if isinstance(metrics, dict) else metrics
        if total_rej > _REJECTS_INLINE_CAP:
            gz_path = out_path / "rejects.jsonl.gz"
            if _orjson is not None:
                opts = _orjson.OPT_NON_STR_KEYS | _orjson.OPT_SERIALIZE_NUMPY
                dumps = _orjson.dumps
                with gzip.open(gz_path, "wb", compresslevel=1) as gz:
                    if is_record_list:
                        # Zero per-reject dict allocation: mutate one reusable dict across 8K chunks!
                        tpl = {"symbol": "", "date": "", "side": "", "requestedShares": 0.0, "reason": ""}
                        chunk: list[bytes] = []
                        for rec in rejects:
                            tpl["symbol"] = rec.symbol
                            tpl["date"] = rec.date
                            tpl["side"] = rec.side
                            tpl["requestedShares"] = round(rec.requestedShares, 6)
                            tpl["reason"] = rec.reason
                            chunk.append(dumps(tpl))
                            if len(chunk) >= 8192:
                                gz.write(b"\n".join(chunk) + b"\n")
                                chunk.clear()
                        if chunk:
                            gz.write(b"\n".join(chunk) + b"\n")
                    else:
                        gz.write(b"\n".join(dumps(item, default=_json_default, option=opts) for item in rejects) + b"\n")
            else:
                with gzip.open(gz_path, "wt", encoding="utf-8", compresslevel=1) as gz:
                    for item in rejects:
                        d_item = _sanitize_json_value(item.to_dict() if isinstance(item, RejectRecord) else item)
                        gz.write(json.dumps(d_item, ensure_ascii=False, separators=(",", ":"), allow_nan=False, default=_json_default) + "\n")
            inline_rej = [
                r.to_dict() if isinstance(r, RejectRecord) else r
                for r in rejects[:_REJECTS_INLINE_CAP]
            ]
            archive_payload = {
                **result_payload,
                **({"metrics": metrics_out} if metrics_out is not None else {}),
                "rejects": inline_rej,
                "rejectsTotalCount": total_rej,
                "rejectsTruncated": True,
                "rejectsArchiveFile": gz_path.name,
                "rejectSummary": summary_rows,
            }
        else:
            inline_rej = [r.to_dict() if isinstance(r, RejectRecord) else r for r in rejects] if is_record_list else rejects
            archive_payload = {
                **result_payload,
                **({"metrics": metrics_out} if metrics_out is not None else {}),
                "rejects": inline_rej,
                "rejectsTotalCount": total_rej,
                "rejectsTruncated": False,
                "rejectSummary": summary_rows,
            }

    _write_compact_json(out_path / "result.json", archive_payload)

    def _csv_esc(v: Any) -> str:
        if v is None:
            return ""
        s = str(v)
        if "," in s or '"' in s or "\n" in s or "\r" in s:
            return '"' + s.replace('"', '""') + '"'
        return s

    tr_lines = ["symbol,date,side,price,shares,amount,fee,pnl,pnlPct,reason\r\n"]
    tr_lines.extend(
        f"{_csv_esc(t.get('symbol'))},{_csv_esc(t.get('date'))},{_csv_esc(t.get('side'))},"
        f"{'' if t.get('price') is None else t.get('price')},"
        f"{'' if t.get('shares') is None else t.get('shares')},"
        f"{'' if t.get('amount') is None else t.get('amount')},"
        f"{'' if t.get('fee') is None else t.get('fee')},"
        f"{'' if t.get('pnl') is None else t.get('pnl')},"
        f"{'' if t.get('pnlPct') is None else t.get('pnlPct')},"
        f"{_csv_esc(t.get('reason'))}\r\n"
        for t in result_payload["trades"]
    )
    (out_path / "trades.csv").write_bytes("".join(tr_lines).encode("utf-8-sig"))

    eq_lines = ["date,equity,nav,benchmarkNav,drawdownPct,positionPct,cash\r\n"]
    eq_lines.extend(
        f"{_csv_esc(e.get('date'))},"
        f"{'' if e.get('equity') is None else e.get('equity')},"
        f"{'' if e.get('nav') is None else e.get('nav')},"
        f"{'' if e.get('benchmarkNav') is None else e.get('benchmarkNav')},"
        f"{'' if e.get('drawdownPct') is None else e.get('drawdownPct')},"
        f"{'' if e.get('positionPct') is None else e.get('positionPct')},"
        f"{'' if e.get('cash') is None else e.get('cash')}\r\n"
        for e in result_payload["equityCurve"]
    )
    (out_path / "equity.csv").write_bytes("".join(eq_lines).encode("utf-8-sig"))


def _run_panel_spec(spec, out_path, run_id, snapshot_store, capture, finish, trace=None, panel=None, *, sink=None):
    from .accelerator import summarize_telemetry, telemetry_session
    from .analytics_pro import factor_analytics, run_walk_forward_validation
    from .factor_engine import PIT_NOTE, _load_market_panel, panel_backtest_options, portfolio_uses_pit, score_market_panel
    from .panel_backtest import run_panel_backtest

    cfg = panel_backtest_options(spec)
    with telemetry_session() as _telem_events:
        emit_progress(4, "加载每日行情与披露时点数据")
        if panel is None:
            panel = _load_market_panel(cfg["dataDir"], cfg, include_pit=portfolio_uses_pit(cfg),
                                      snapshot_store=snapshot_store, capture=capture,
                                      progress_cb=emit_progress)
        if sink is not None:
            sink["panel"] = panel
        # A benchmark alone can generate a plausible-looking cash-only equity curve.
        # Measure actual price coverage in the requested period, excluding warm-up bars.
        days = np.asarray(panel.dates)
        first = days.searchsorted(panel.evaluation_start(cfg.get("startDate")))
        stop = days.searchsorted(cfg["endDate"] + ("~" if len(cfg["endDate"]) == 10 else ""), side="right")
        active = panel.investable if panel.membership is None else panel.membership[first:stop].any(axis=0) & panel.investable
        symbols = [s for s, member in zip(panel.symbols, active) if member]
        prices = panel["close"][first:stop]
        observed = np.isfinite(prices) & (prices > 0)
        if panel.membership is not None:
            observed &= panel.membership[first:stop]
        with_prices = int((observed.any(axis=0) & active).sum())
        if not with_prices:
            raise ValueError("所选股票池在回测区间内没有有效日线，请先下载该区间的行情。")
        emit_progress(8, f"计算多因子评分与合规过滤（{with_prices} 只有效标的）")
        scores, eligible, processed = score_market_panel(panel, cfg)
        emit_progress(10, "开始组合回测与撮合")
        core = run_panel_backtest(panel, cfg, scores=scores, trace=trace,
                                  progress_cb=lambda pct, stage: emit_progress(10 + pct * 0.65, stage))
        emit_progress(78, "计算因子和组合归因")
        if trace is not None:
            for row in trace:
                i = days.searchsorted(row["date"])
                row.update(scores=scores[i], candidates=eligible[i])
        analysis_cfg = cfg
        if cfg.get("freq", "1d") != "1d" and len(cfg["endDate"]) == 10:
            analysis_cfg = dict(cfg, endDate=cfg["endDate"] + " 23:59:59")
        analytics = factor_analytics(panel, analysis_cfg, scores, processed) if trace is None else {}
        walk = None
        wf = cfg.get("walkForward")
        if trace is None and (wf is True or isinstance(wf, dict) and wf.get("enabled", True)):
            if snapshot_store and isinstance(wf, dict):
                analysis_cfg = dict(analysis_cfg, walkForward=dict(wf, enableCheckpoint=False, checkpointDbPath=None))
            walk = run_walk_forward_validation(cfg["dataDir"], analysis_cfg, panel=panel,
                                               progress_cb=lambda pct, stage, detail: emit_progress(80 + pct * 0.18, stage, detail))
    compute_telemetry = summarize_telemetry(_telem_events)
    equity = core["equityCurve"]
    panel_flags = list(panel.data_quality_flags)
    allow_adjusted_panel = bool(cfg.get("allowAdjustedExecution", False))
    panel_unavail = core.get("executionUnavailable") or {}
    if allow_adjusted_panel:
        panel_flags.append({
            "code": "adjusted_only_research",
            "severity": "warning",
            "source": "panel_backtest",
            "message": "纯复权序列快速研究模式：使用复权报价撮合且不重复计入现金分红，结果仅供信号研究参考。",
        })
    elif panel_unavail:
        unavail_days = sum(v["days"] for v in panel_unavail.values())
        panel_flags.append({
            "code": "execution_unavailable_skipped",
            "severity": "warning",
            "source": "panel_backtest",
            "affectedSymbolCount": len(panel_unavail),
            "affectedDays": unavail_days,
            "affectedSymbols": panel_unavail,
            "message": f"{len(panel_unavail)} 只标的共 {unavail_days} 个交易日仅存复权报价，已跳过新成交并顺延。",
        })
    meta = {
        "calcEngineVersion": CALC_ENGINE_VERSION,
        "strategyId": cfg.get("strategyId", ""), "strategyName": cfg.get("strategyName", "多因子组合"),
        "strategyMode": "quant_multi_factor", "universeMode": "panel_quant", "universeId": panel.universe_id,
        "market": panel.market, "currency": core["profile"]["currency"], "symbols": symbols,
        "symbolNames": {s: panel.metadata[s].get("name") or s for s in symbols},
        "startDate": equity[0]["date"], "endDate": equity[-1]["date"], "freq": cfg.get("freq", "1d"),
        "dataQualityFlags": panel_flags,
        "adjust": cfg.get("adjust", "hfq"), "matchMode": cfg.get("matchMode", "next_open"),
        "allowAdjustedExecution": allow_adjusted_panel,
        "initialCash": float(cfg.get("initialCash", 1_000_000)), "benchmark": panel.benchmark,
        "cardRefs": cfg.get("cardRefs", []), "profile": core["profile"], "params": cfg.get("params", {}),
        "screener": cfg.get("screener"), "screenerRebalances": len(core["screenerHistory"]),
        "sources": list(panel.sources), "gapWarnings": [],
        "marketDataCoverage": {
            "poolSymbols": len(symbols),
            "symbolsWithPrices": with_prices,
            **({"executionUnavailableSymbols": len(panel_unavail),
                "executionUnavailableDays": sum(v["days"] for v in panel_unavail.values()),
                "executionUnavailableDetails": panel_unavail} if panel_unavail else {}),
        },
        "risk": cfg.get("risk", {}), "pitNote": PIT_NOTE, **panel.membership_metadata(),
        "participationBasis": "previous_session_amount_at_open_current_session_amount_at_close",
        "computeTelemetry": compute_telemetry,
    }
    result = {"ok": True, "runId": run_id, "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
              "meta": meta, **{key: value for key, value in core.items() if key not in {"profile", "benchmarkSymbol", "executionUnavailable"}},
              "factorAnalytics": analytics, "walkForward": walk}
    finish(result)
    emit_progress(100, "回测完成并已归档")
    emit_done({"runId": run_id, "summary": core["metrics"], "meta": meta})
    return 0


def run_backtest_from_spec_file(spec_path: str, out_dir: str) -> int:
    spec_file = Path(spec_path).expanduser().resolve()
    out_path = Path(out_dir).expanduser().resolve()
    out_path.mkdir(parents=True, exist_ok=True)
    spec = json.loads(spec_file.read_text(encoding="utf-8-sig"))
    with ExitStack() as resources:
        if spec.get("unsealReservationToken") and not spec.get("snapshotManifestPath"):
            # The bridge's queue lock is process-local. Check again after acquiring
            # the Python kernel locks, before the engine sees any holdout input.
            from ..storage.db_lock import acquire_db_locks
            db_dir = Path(spec["dataDir"]) / "duckdb"
            paths = [db_dir / name for name in ("market.duckdb", "fundamentals.duckdb")]
            resources.enter_context(acquire_db_locks([p for p in paths if p.is_file()]))
            def check_version():
                current = []
                for p in paths:
                    if p.is_file():
                        st = p.stat()
                        current.append(dict(name=p.name, bytes=str(st.st_size), mtimeNs=str(st.st_mtime_ns)))
                if current != spec["holdoutBinding"]["inputVersion"]:
                    raise ValueError("终审输入版本与运行前的预留记录不符")
            check_version()
            return _run_backtest_spec(spec, out_path, resources, check_input_version=check_version)
        return _run_backtest_spec(spec, out_path, resources)


def _run_backtest_spec(spec: dict[str, Any], out_path: Path | None, resources: ExitStack, *,
                       snapshot_store=None, sink=None, lease=None, trace=None, panel=None,
                       cached_manifest=None, check_input_version=None) -> int:
    from .iteration_ledger import NON_NAMED_UNIVERSES, extract_spec_family_scope, symbol_scope, validate_dev_window
    from .factor_engine import (is_panel_spec, event_scope_options, _constituent_roster, constituent_membership,
                                enforce_symbol_quota, resolve_and_validate_universe_scope)
    spec = dict(spec, dataDir=str(Path(spec["dataDir"]).resolve()))
    if "seed" in spec:
        from .lookahead_verifier import seeded
        resources.enter_context(seeded(int(spec["seed"])))
    if spec.get("holdoutStartDate") and spec.get("isFinalHoldoutUnseal") is not True:
        validate_dev_window(spec.get("startDate"), spec.get("endDate"), spec["holdoutStartDate"])
    if snapshot_store is None and spec.get("snapshotManifestPath"):
        snapshot_store = resources.enter_context(SnapshotDataStore(spec["dataDir"], spec["snapshotManifestPath"]))
    run_id = str(spec.get("runId") or f"bt_{datetime.now().strftime('%Y%m%d_%H%M%S')}")
    edition = str(spec.get("edition") or os.environ.get("SRW_EDITION") or "personal").strip().lower()
    data_dir = str(spec["dataDir"])
    is_panel = is_panel_spec(spec)
    from ..storage import snapshot_store as _snap_mod
    _should_exploratory = getattr(_snap_mod, "should_use_exploratory_snapshot", None)
    _build_exploratory = getattr(_snap_mod, "build_exploratory_manifest", None)
    use_exploratory = bool(
        snapshot_store is None
        and _should_exploratory is not None
        and _build_exploratory is not None
        and _should_exploratory(spec)
    )

    manifest = snapshot_store.manifest if snapshot_store else None
    if manifest is None and panel is not None and cached_manifest is not None:
        from ..storage.snapshot_store import blob_path, fingerprints, manifest_digest
        is_cached_exploratory = cached_manifest.get("snapshotMode") == "exploratory"
        if is_cached_exploratory and use_exploratory:
            reused = dict(cached_manifest)
            reused["scope"] = dict(cached_manifest["scope"])
            reused.update(fingerprints(spec, "panel_quant"))
            reused["dataDigest"] = manifest_digest(reused)
            manifest = reused
        elif not is_cached_exploratory:
            if lease is None:
                lease = Lease(data_dir)
                resources.callback(lease.close)
            if all(blob_path(lease.root, item).is_file() for item in cached_manifest.get("slices", [])):
                reused = dict(cached_manifest)
                reused["scope"] = dict(cached_manifest["scope"])
                reused.update(fingerprints(spec, "panel_quant"))
                reused["dataDigest"] = manifest_digest(reused)
                manifest = reused
            else:
                panel = None
    if lease is None and snapshot_store is None and not use_exploratory:
        lease = Lease(data_dir)
        resources.callback(lease.close)

    def capture(connection, scope):
        nonlocal manifest
        if check_input_version:
            check_input_version()
        spec.update({k: scope[k] for k in ("actualSymbols", "actualSymbolsDigest", "universeResolutionMode")})
        eng_type = "panel_quant" if is_panel else "event_driven"
        if use_exploratory:
            manifest = _build_exploratory(connection, spec, scope, eng_type, run_id, data_dir=data_dir)
        else:
            manifest = build_manifest(connection, spec, scope, eng_type, run_id, lease)

    def finish(result):
        nonlocal manifest
        markers = holdout_metadata(spec)
        if out_path is not None and snapshot_store and markers:
            # An archive created from an older frozen snapshot can acquire holdout
            # markers without changing the source manifest or any of its blobs.
            scope = dict(manifest["scope"], **markers)
            if manifest["scope"].get("isFinalHoldoutUnseal") is True:
                scope["isFinalHoldoutUnseal"] = True
            manifest = dict(manifest, scope=scope)
            manifest["dataDigest"] = manifest_digest(manifest)
        proof = {k: manifest["scope"][k] for k in ("actualSymbols", "actualSymbolsDigest", "universeResolutionMode")
                 if k in manifest["scope"]}
        spec.update(proof)
        if out_path is not None or cached_manifest is not None:
            from ..storage.snapshot_store import fingerprints
            manifest = dict(manifest, **fingerprints(spec, manifest["engineType"]))
        result["meta"].update(proof, **markers, dataDir=data_dir)
        meta_defaults = spec.get("metaDefaults")
        if isinstance(meta_defaults, dict):
            result["meta"] = {**meta_defaults, **result["meta"]}
        extra_meta = spec.get("extraMeta")
        if isinstance(extra_meta, dict):
            result["meta"].update(extra_meta)
        if "holdoutBinding" in spec:
            result["meta"]["holdoutBinding"] = spec["holdoutBinding"]
        result["meta"].setdefault("calcEngineVersion", CALC_ENGINE_VERSION)
        result["meta"].setdefault("universeId", extract_spec_family_scope(spec)["universeId"])
        result["meta"]["dataVersionSummary"] = summary(manifest)
        if sink is not None:
            sink.update(result=result, manifest=manifest, spec=spec)
        if out_path is not None:
            _archive_backtest(out_path, spec, result)
            manifest_payload = dict(manifest, runId=run_id, sourceDataDir=data_dir)
            if use_exploratory:
                _write_compact_json(out_path / "data_manifest.json", manifest_payload)
            else:
                (lease or Lease(data_dir)).publish(out_path / "data_manifest.json", manifest_payload, out_path.parent)

    if is_panel:
        return _run_panel_spec(spec, out_path, run_id, snapshot_store, None if (snapshot_store or manifest is not None) else capture, finish, trace, panel, sink=sink)
    market = str(spec.get("market") or "CN").upper()
    screener_cfg = spec.get("screener") if isinstance(spec.get("screener"), dict) else {}
    raw_symbols = spec.get("symbols") or []
    benchmark_raw = spec.get("benchmark")
    check_list = [*raw_symbols, *([benchmark_raw] if benchmark_raw else [])]
    validation_err = validate_edition_asset_inputs(check_list, market_hint=market, edition=edition)
    if validation_err:
        emit_error(validation_err)
        return 1

    scope_options = event_scope_options(spec)
    start_date, end_date, freq = scope_options["start_date"], scope_options["end_date"], scope_options["freq"]
    universe_mode = scope_options["universe_mode"]
    adjust_mode = str(spec.get("adjust") or "qfq")
    match_mode = str(spec.get("matchMode") or "next_open")
    allow_adjusted_execution = bool(spec.get("allowAdjustedExecution", False))
    initial_cash = float(spec.get("initialCash") or 1_000_000.0)
    benchmark_sym = scope_options["benchmark"]
    symbols = scope_options["symbols"]

    # Only hydrate from MarketFabric for pools >= 16 symbols (avoids cold full-market load for 1-symbol queries
    # and ensures tiny explicit CAS/comparison runs read directly from the active DuckDB transaction)
    _want_fabric_ev = (
        snapshot_store is None
        and freq == "1d"
        and os.environ.get("SRW_DISABLE_MARKET_FABRIC") != "1"
        and (len(symbols) >= 16 or (not symbols and scope_options["universe_id"] not in ("explicit", "")))
    )
    fabric = None
    if _want_fabric_ev:
        try:
            from ..storage.market_fabric import get_market_fabric
            fabric = get_market_fabric(data_dir, market=market, auto_load=True)
        except Exception:
            fabric = None

    # 支持「全库选股池 / 动态选股轮动」模式：未显式指定标的时自动拉取本地 DuckDB 同市场全部已入库标的
    universe = scope_options["universe_id"]
    _scope_fab = fabric if (snapshot_store is None and freq == "1d") else None
    _lazy_store = snapshot_store
    if _lazy_store is not None:
        resources.enter_context(_lazy_store.transaction())

    def _get_store():
        nonlocal _lazy_store
        if _lazy_store is None:
            _lazy_store = resources.enter_context(DuckDBStore(data_dir, read_only=True))
            resources.enter_context(_lazy_store.transaction())
        return _lazy_store

    if not use_exploratory or _scope_fab is None:
        _get_store()

    if universe not in NON_NAMED_UNIVERSES:
        if _scope_fab is not None and hasattr(_scope_fab, "resolve_constituent_roster") and _lazy_store is None:
            roster = _constituent_roster(None, universe, market, start_date, end_date, _fabric=_scope_fab)
        else:
            roster = _constituent_roster(_get_store(), universe, market, start_date, end_date, _fabric=_scope_fab)
    else:
        roster = None
    membership = (constituent_membership(roster[3]) if roster and roster[1] in
                  ("historical_intervals", "historical_snapshots") else None)
    market_wide = universe in {"duckdb_all", "cn_all", "screener", "all"}
    if roster or (market_wide and not symbols) or spec.get("strategyFamilyId") or spec.get("isFinalHoldoutUnseal"):
        if snapshot_store is not None and snapshot_store.cutoff and "actualSymbols" in snapshot_store.scope:
            # Preserve the frozen bar axes, even before the first visible membership.
            info = snapshot_store.scope
        else:
            info = resolve_and_validate_universe_scope(
                _lazy_store if _lazy_store is not None else data_dir,
                **scope_options,
                _roster=roster,
                _fabric=_scope_fab,
            )
        symbols = symbols or info["actualSymbols"]
    elif not symbols:
        emit_error("回测标的列表不能为空")
        return 1
    else:
        info = None

    enforce_symbol_quota(spec, symbols)
    emit_progress(4, f"只读加载 DuckDB ({market}, {len(symbols)} 候选标的, 模式={universe_mode})...")

    query_syms = list(dict.fromkeys([*symbols, *([benchmark_sym] if benchmark_sym else [])]))
    spec_warmup_hint = max(0, int(spec.get("warmupPeriod") or 0))
    if spec_warmup_hint > 220:
        warm_start = (pd.Timestamp(start_date) - pd.DateOffset(days=int(spec_warmup_hint * 1.7) + 45)).date().isoformat()
    else:
        warm_start = (pd.Timestamp(start_date) - pd.DateOffset(years=1)).date().isoformat()

    frequencies = {}

    def query_bars(requested_symbols: list[str], period: str) -> pd.DataFrame:
        frequencies.setdefault(period, set()).update(requested_symbols)
        st_db = _get_store()
        if period == "1d":
            return st_db.query_daily_bars(requested_symbols, warm_start, end_date, trading_sessions_only=True)
        return st_db.query_minute_bars(requested_symbols, period, warm_start, (snapshot_store.end_time if snapshot_store else None) or end_date + " 23:59:59.999999",
                                       trading_sessions_only=True)

    inv_act = getattr(fabric, "invalid_action_symbols", frozenset()) if fabric is not None else frozenset()
    _FAST_MKT_SUFFIXES = {"CN": (".SH", ".SZ", ".BJ"), "HK": (".HK",), "US": (".US",)}
    _mkt_sufs = _FAST_MKT_SUFFIXES.get(market)
    all_same_market = all(
        (s.endswith(_mkt_sufs) if _mkt_sufs else False) or normalize_symbol(s, market)[1] == market
        for s in query_syms
    )
    has_closed_bar_days = False
    if fabric is not None and snapshot_store is None and freq == "1d" and all_same_market:
        lo_c = bisect_left(fabric.dates, warm_start[:10])
        hi_c = bisect_right(fabric.dates, end_date[:10])
        fab_window_dates = fabric.dates[lo_c:hi_c]
        cal_open_list = getattr(fabric, "calendar_open_dates", None) or []
        if cal_open_list:
            lo_co = bisect_left(cal_open_list, warm_start[:10])
            hi_co = bisect_right(cal_open_list, end_date[:10])
            open_set = set(cal_open_list[lo_co:hi_co])
            all_open_verified = len(fab_window_dates) == len(open_set) and fab_window_dates == cal_open_list[lo_co:hi_co]
            if not all_open_verified:
                all_open_verified = set(fab_window_dates).issubset(open_set)
        else:
            all_open_verified = False
        if not all_open_verified and _get_store().has_table("trade_calendar"):
            closed_rows = _get_store().conn.execute(
                "SELECT DISTINCT trade_date::VARCHAR FROM trade_calendar "
                "WHERE market = ? AND is_open = FALSE AND trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE)",
                [market, warm_start, end_date],
            ).fetchall()
            if closed_rows:
                fab_day_set = set(fab_window_dates)
                has_closed_bar_days = any(str(r[0])[:10] in fab_day_set for r in closed_rows if r and r[0])

    lo_f = bisect_left(fabric.dates, warm_start[:10]) if fabric is not None else 0
    hi_f = bisect_right(fabric.dates, end_date[:10]) if fabric is not None else 0
    force_unit_syms: set[str] = set()
    scale_col_overrides: dict[int, np.ndarray] = {}
    share_col_overrides: dict[int, np.ndarray] = {}
    causal_qfq_ok = True
    if (
        fabric is not None
        and snapshot_store is None
        and freq == "1d"
        and all_same_market
        and not has_closed_bar_days
        and fabric.covers_range(warm_start, end_date)
        and not (inv_act and any(s in inv_act for s in query_syms))
        and not (adjust_mode != "none" and fabric.affine_symbols and any(s in fabric.affine_symbols for s in query_syms))
    ):
        force_unit_syms, scale_col_overrides, share_col_overrides, causal_qfq_ok = resolve_causal_qfq_state(
            fabric, query_syms, lo_f, hi_f, end_date, adjust_mode, store=_lazy_store, get_store=_get_store
        )
        can_use_fabric_ev = causal_qfq_ok
    else:
        can_use_fabric_ev = False

    actions = (
        fabric.slice_actions(query_syms, end_date)
        if (can_use_fabric_ev and hasattr(fabric, "slice_actions"))
        else _get_store().query_security_actions(query_syms, end_date)
    )
    if can_use_fabric_ev:
        raw_sec_meta = getattr(fabric, "raw_security_meta", None)
        if raw_sec_meta is not None:
            # Share read-only per-symbol metadata dicts; copy-on-mutate only for symbols with actions/st_by_date!
            meta_map = {s: raw_sec_meta[s] for s in query_syms if s in raw_sec_meta}
        else:
            fab_meta = fabric.metadata
            meta_map = {
                s: {k: v for k, v in fab_meta[s].items() if k not in ("sector", "industry")}
                for s in query_syms
                if s in fab_meta
            }
    else:
        meta_map = _get_store().query_security_meta(query_syms)
    for sym, events in actions.items():
        cur_m = meta_map.get(sym)
        meta_map[sym] = {**cur_m, "actions": events} if cur_m is not None else {"actions": events}
    check_st = market == "CN" and (universe_mode == "screener" or screener_cfg.get("enabled")) and screener_cfg.get("excludeSt", True)
    requested = set(symbols)
    bars_by_symbol: dict[str, pd.DataFrame] = {}
    benchmark_df = None
    bench_map_override: dict[str, float] | None = None
    fabric_backing: _FabricEventBacking | None = None
    taxonomy, level = spec.get("industryTaxonomy", "sw"), int(spec.get("industryLevel", 1))
    sector_timeline = {}
    lazy_sector_loader = None
    sources_used: set[str] = set()
    observed_days: set[str] = set()

    if can_use_fabric_ev:
        frequencies["1d"] = set(query_syms)
        fabric_backing = _FabricEventBacking(
            fabric,
            symbols,
            warm_start,
            start_date,
            end_date,
            adjust_mode,
            allow_adjusted_execution,
            meta_map,
            force_unit_symbols=force_unit_syms,
            scale_col_overrides=scale_col_overrides or None,
            share_col_overrides=share_col_overrides or None,
        )
        observed_days.update(fabric_backing.eval_observed_dts)
        # Also include warm-up observed days matching query_bars(warm_start..end_date)
        # and benchmark observed days.
        if benchmark_sym:
            b_cj = fabric.symbol_to_idx.get(benchmark_sym, -1)
            if b_cj >= 0:
                b_raw = fabric_backing.raw_close[:, b_cj]
                b_fin = np.flatnonzero(np.isfinite(b_raw))
                if b_fin.size > 0:
                    if fabric_backing.scale_mat is not None and benchmark_sym not in force_unit_syms:
                        b_px = b_raw[b_fin] * fabric_backing.scale_mat[b_fin, b_cj]
                    else:
                        b_px = b_raw[b_fin]
                    bench_map_override = {
                        fabric_backing.dates[r]: float(px)
                        for r, px in zip(b_fin.tolist(), b_px.tolist())
                    }
                    for r in b_fin.tolist():
                        if r >= fabric_backing.eval_start:
                            observed_days.add(fabric_backing.dates[r])
            else:
                st_db = _get_store()
                b_raw_df = st_db.query_daily_bars([benchmark_sym], warm_start, end_date, trading_sessions_only=True)
                if not b_raw_df.empty:
                    b_fac = st_db.query_adjust_factors([benchmark_sym])
                    if not b_fac.empty:
                        b_fac = b_fac[b_fac.trade_date.astype(str).str[:10] <= end_date]
                    benchmark_df = prepare_price_bases(
                        b_raw_df, b_fac, adjust_mode,
                        {benchmark_sym: actions[benchmark_sym]} if benchmark_sym in actions else {},
                    )
                    observed_days.update(str(day)[:10] for day in benchmark_df.trade_date.unique())

        emit_progress(12, f"已从常驻张量底座映射 {len(query_syms)} 个标的（含基准）")
        if (market_wide and not raw_symbols) or (len(fabric.sources) == 1 and bool(fabric_backing.eval_observed_dts)):
            sources_used.update(fabric.sources)
        else:
            src_rows = _get_store().conn.execute(
                "SELECT DISTINCT source FROM bars_daily WHERE market = ? "
                "AND symbol IN (SELECT unnest(?::VARCHAR[])) "
                "AND trade_date BETWEEN CAST(? AS DATE) AND CAST(? AS DATE) AND source IS NOT NULL",
                [market, symbols, warm_start, end_date],
            ).fetchall()
            sources_used.update(str(r[0]) for r in src_rows if r and r[0])

        if not getattr(fabric, "sector_timeline_empty", False):
            use_fab_sec = hasattr(fabric, "get_sector_timeline") and not getattr(fabric, "has_pit_industry_table", False)
            if industry_cap(spec, nested_first=True) is None and trace is None:
                if use_fab_sec:
                    lazy_sector_loader = lambda held_syms: fabric.get_sector_timeline(
                        held_syms, universe_id=spec.get("universeId"), end_date=end_date
                    )
                else:
                    lazy_sector_loader = lambda held_syms: _get_store().query_symbol_sector_timeline(
                        held_syms,
                        market=market,
                        universe_id=spec.get("universeId"),
                        end_date=end_date,
                        taxonomy=taxonomy,
                        level=level,
                    )
            elif use_fab_sec:
                sector_timeline.update(
                    fabric.get_sector_timeline(
                        query_syms, universe_id=spec.get("universeId"), end_date=end_date
                    )
                )
            else:
                sector_timeline.update(_get_store().query_symbol_sector_timeline(
                    query_syms, market=market, universe_id=spec.get("universeId"), end_date=end_date, taxonomy=taxonomy, level=level,
                ))
        if check_st and symbols:
            st = _get_store().query_daily_valuation(symbols, start_date, end_date)
            if not st.empty:
                known = st.loc[st.is_st.notna(), ["symbol", "trade_date", "is_st"]].copy()
                labels = {day: str(day)[:10] for day in known.trade_date.unique()}
                known["trade_date"] = known.trade_date.map(labels)
                for sym, rows in known.groupby("symbol", sort=False):
                    cur_m = meta_map.get(sym)
                    st_dict = dict(zip(rows.trade_date, rows.is_st.astype(bool)))
                    meta_map[sym] = {**cur_m, "st_by_date": st_dict} if cur_m is not None else {"st_by_date": st_dict}
        emit_progress(19, f"已从常驻张量底座零拷贝加载 {len(query_syms)} 个标的（含基准）")
    else:
        # Every batch carries the complete warmup and factor history for its symbols.
        # No row or frame from the entire market needs to exist in a single DataFrame.
        st_db = _get_store()
        batch_size = 128 if freq == "1d" else 8
        for offset in range(0, len(query_syms), batch_size):
            batch = query_syms[offset:offset + batch_size]
            raw = query_bars(batch, freq)
            factors = st_db.query_adjust_factors(batch)
            if not factors.empty:
                factors = factors[factors.trade_date.astype(str).str[:10] <= end_date]
            prices = prepare_price_bases(raw, factors, adjust_mode, {s: actions[s] for s in batch if s in actions})
            if not prices.empty:
                if freq == "1d":
                    observed_days.update(str(day)[:10] for day in prices.trade_date.unique())
                for sym, frame in prices.groupby("symbol", sort=False):
                    if sym == benchmark_sym:
                        benchmark_df = frame
                    if sym in requested:
                        bars_by_symbol[sym] = frame
                        sources_used.update(frame.source.dropna().unique())
            sector_timeline.update(st_db.query_symbol_sector_timeline(
                batch, market=market, universe_id=spec.get("universeId"), end_date=end_date, taxonomy=taxonomy, level=level,
            ))
            req_batch = [s for s in batch if s in requested]
            if check_st and req_batch:
                st = st_db.query_daily_valuation(req_batch, start_date, end_date)
                if not st.empty:
                    known = st.loc[st.is_st.notna(), ["symbol", "trade_date", "is_st"]].copy()
                    # All symbols share session dates; convert each distinct date just once per batch.
                    labels = {day: str(day)[:10] for day in known.trade_date.unique()}
                    known["trade_date"] = known.trade_date.map(labels)
                    for sym, rows in known.groupby("symbol", sort=False):
                        meta_map.setdefault(sym, {})["st_by_date"] = dict(zip(rows.trade_date, rows.is_st.astype(bool)))
            done = offset + len(batch)
            emit_progress(4 + 15 * done / len(query_syms), f"已读取行情、复权与资料 {done}/{len(query_syms)} 个标的（含基准）")

    has_any_bars = (
        (fabric_backing is not None and (bool(fabric_backing.eval_observed_dts) or bool(bench_map_override)))
        or bool(bars_by_symbol)
        or benchmark_df is not None
    )
    if not has_any_bars:
        emit_error(f"本地 DuckDB 中未找到标的 {', '.join(symbols)} 的 {freq} 历史数据，请先在「本地数据仓管理」一键下载")
        return 1
    if freq == "1d":
        cal_open_ev = getattr(fabric, "calendar_open_dates", None) if (can_use_fabric_ev and market != "CRYPTO") else None
        if cal_open_ev:
            lo_cal = bisect_left(cal_open_ev, start_date[:10])
            hi_cal = bisect_right(cal_open_ev, end_date[:10])
            cal_dates = cal_open_ev[lo_cal:hi_cal] if hi_cal > lo_cal else generate_calendar_dates(_get_store(), market, start_date, end_date, fallback_bars_dates=sorted(observed_days))
        else:
            cal_dates = generate_calendar_dates(_get_store(), market, start_date, end_date, fallback_bars_dates=sorted(observed_days))
    else:
        cal_dates = []
    listing_coverage = None
    if freq == "1d":
        if fabric_backing is not None:
            listing_coverage, gap_warnings = _audit_listing_coverage_fabric(symbols, fabric_backing, cal_dates, meta_map)
        else:
            listing_coverage, gap_warnings = audit_listing_coverage(symbols, bars_by_symbol, cal_dates, meta_map)
    else:
        gap_warnings = [dict(symbol=sym, missingDays=0, coveragePct=0.0, note="本地库缺失该标的")
                        for sym in symbols if sym not in bars_by_symbol]

    emit_progress(20, "已核对行情覆盖，开始准备撮合")
    explicit_benchmark = bool(str(spec.get("benchmark") or "").strip())
    benchmark_missing = (benchmark_df is None or benchmark_df.empty) and not bench_map_override
    benchmark_fallback_reason = None
    if (not benchmark_sym or (not explicit_benchmark and benchmark_missing)) and symbols:
        requested_benchmark = benchmark_sym
        if fabric_backing is not None:
            first_sym = symbols[0]
            j0 = fabric_backing.sym_to_pos.get(first_sym)
            cj0 = int(fabric_backing.col_idx[j0]) if j0 is not None else -1
            if cj0 >= 0:
                c0 = fabric_backing.raw_close[:, cj0]
                f0 = np.flatnonzero(np.isfinite(c0))
                if f0.size > 0:
                    p0 = c0[f0] * fabric_backing.scale_mat[f0, cj0] if (fabric_backing.scale_mat is not None and fabric_backing.force_unit[j0] == 0) else c0[f0]
                    bench_map_override = {fabric_backing.dates[r]: float(px) for r, px in zip(f0.tolist(), p0.tolist())}
                    benchmark_sym = f"{first_sym} (买入持有)"
                    if requested_benchmark:
                        benchmark_fallback_reason = f"默认基准 {requested_benchmark} 缺少本地行情，已自动回退为 {first_sym} 买入持有"
        elif symbols[0] in bars_by_symbol:
            # Fallback benchmark to buy-and-hold of first target symbol (e.g. FUT / single stock without index)
            benchmark_df = bars_by_symbol[symbols[0]].copy()
            benchmark_sym = f"{symbols[0]} (买入持有)"
            if requested_benchmark:
                benchmark_fallback_reason = f"默认基准 {requested_benchmark} 缺少本地行情，已自动回退为 {symbols[0]} 买入持有"

    # Compile strategy (visual rule JSON or Python script)
    strategy_mode = str(spec.get("strategyMode") or "python")
    strategy_name = str(spec.get("strategyName") or "未命名策略")
    card_refs: list[str] = list(spec.get("cardRefs") or [])
    warmup_period = int(spec.get("warmupPeriod") or 0)
    py_risk_defaults: dict[str, float] = {}

    if strategy_mode == "visual":
        rule_json = spec.get("ruleConfig") or {}
        init_fn, on_bar_fn = compile_visual_rule(rule_json)
        if rule_json.get("name"):
            strategy_name = str(rule_json["name"])
    else:
        code = str(spec.get("code") or "")
        if not code.strip():
            emit_error("Python 策略代码为空")
            return 1
        init_fn, on_bar_fn, py_meta = load_python_strategy(code)
        if py_meta.get("cardRefs"):
            card_refs = list(dict.fromkeys([*card_refs, *py_meta["cardRefs"]]))
        if not spec.get("strategyName") and py_meta.get("strategyName"):
            strategy_name = py_meta["strategyName"]
        if not warmup_period and py_meta.get("warmupPeriod"):
            warmup_period = int(py_meta["warmupPeriod"])
        py_risk_defaults = dict(py_meta.get("riskDefaults") or {})

    screener_history: list[dict[str, Any]] = []
    if universe_mode == "screener" or bool(screener_cfg.get("enabled", False)):
        init_fn, on_bar_fn = wrap_strategy_with_screener(
            init_fn,
            on_bar_fn,
            screener_cfg,
            symbol_meta=meta_map,
            screener_history=screener_history,
        )

    raw_risk_spec = spec.get("risk") or {}
    risk_spec = {**py_risk_defaults, **{k: v for k, v in raw_risk_spec.items() if v is not None}}
    sector_cap = industry_cap(spec, nested_first=True)
    raw_daily_loss = risk_spec.get("maxDailyLossPct", risk_spec.get("maxDailyLoss"))
    raw_rebal_tol = risk_spec.get("rebalanceTolerance", spec.get("rebalanceTolerance", 0.0))
    r_cfg = RiskConfig(
        max_position_pct=float(risk_spec.get("maxPositionPct", 0.35)),
        max_total_exposure_pct=float(risk_spec.get("maxTotalExposurePct", 0.95)),
        max_sector_pct=sector_cap,
        max_holdings=int(risk_spec.get("maxHoldings", 10)),
        stop_loss_pct=float(risk_spec["stopLossPct"]) if risk_spec.get("stopLossPct") else None,
        take_profit_pct=float(risk_spec["takeProfitPct"]) if risk_spec.get("takeProfitPct") else None,
        trailing_atr_mult=float(risk_spec["trailingAtrMult"]) if risk_spec.get("trailingAtrMult") else None,
        max_drawdown_halt_pct=float(risk_spec["maxDrawdownHaltPct"]) if risk_spec.get("maxDrawdownHaltPct") else None,
        max_daily_loss_pct=float(raw_daily_loss) if raw_daily_loss else None,
        rebalance_tolerance=float(raw_rebal_tol or 0.0),
        enable_card174_guard=bool(risk_spec.get("enableCard174Guard", False)),
        enable_sentiment_cap=bool(risk_spec.get("enableSentimentCap", False)),
        regulatory_blacklist=list(risk_spec.get("regulatoryBlacklist") or []),
        sentiment_caps=dict(risk_spec.get("sentimentCaps") or {}),
        sector_map=dict(risk_spec.get("sectorMap") or {}),
    )

    fee_overrides = spec.get("feeOverrides") or {}
    prof_overrides: dict[str, Any] = {}
    for src_k, dst_k in [
        ("commissionRate", "commission_rate"),
        ("minCommission", "min_commission"),
        ("sellStampDuty", "sell_stamp_duty"),
        ("buyStampDuty", "buy_stamp_duty"),
        ("slippageBps", "slippage_bps"),
        ("allowShort", "allow_short"),
    ]:
        if fee_overrides.get(src_k) is not None:
            prof_overrides[dst_k] = fee_overrides[src_k]

    timeline = None
    if freq == "1d":
        timeline = sorted(set(cal_dates) | {day for day in observed_days if start_date <= day <= end_date})

    def prepare_history(symbol: str, period: str) -> pd.DataFrame:
        bars = query_bars([symbol], period)
        if bars.empty:
            emit_log("warn", f"{symbol} 缺少 {period} 历史行情")
            return bars
        sym_factors = _get_store().query_adjust_factors([symbol])
        if not sym_factors.empty:
            sym_factors = sym_factors[sym_factors.trade_date.astype(str).str[:10] <= end_date]
        prices = prepare_price_bases(bars, sym_factors, adjust_mode,
                                     {symbol: actions.get(symbol, {})})
        prices["dt"] = bars["trade_date"] if period == "1d" else bars["bar_time"]
        if not allow_adjusted_execution and prices["execution_unavailable"].any():
            emit_log("warn", f"{symbol} 部分 {period} 行情仅存复权报价，无法核对所选价格口径，已排除")
            prices = prices.loc[~prices["execution_unavailable"]]
        sources_used.update(prices["source"].dropna().unique())
        return _signal_bars(prices)

    history_cache = {}

    def load_history(symbol: str, period: str, bar_dt: str) -> pd.DataFrame:
        key = symbol, period
        if key not in history_cache:
            history_cache[key] = index_closed_bars(prepare_history(symbol, period), period, market)
        return visible_history(history_cache[key], bar_dt, market, market == "CRYPTO")

    from .accelerator import summarize_telemetry, telemetry_session

    with telemetry_session() as _ev_telem:
        core_out = run_backtest_core(
            bars_by_symbol=bars_by_symbol,
            symbols=symbols,
            market=market,
            start_date=start_date,
            end_date=end_date,
            init_fn=init_fn,
            on_bar_fn=on_bar_fn,
            profile_overrides=prof_overrides,
            initial_cash=initial_cash,
            match_mode=match_mode,
            risk_config=r_cfg,
            benchmark_df=benchmark_df,
            benchmark_symbol=benchmark_sym,
            symbol_meta=meta_map,
            sector_timeline=sector_timeline,
            params=spec.get("params") or {},
            timeline=timeline,
            bar_freq=freq,
            closed_history=load_history,
            membership=membership,
            trace=trace,
            history_guard=(lambda s, f: snapshot_store.check("bars_daily" if f == "1d" else "bars_minute", [s], f))
                          if snapshot_store else None,
            warmup_period=warmup_period,
            risk_free_rate=float(spec.get("riskFreeRate") or 0.0),
            allow_adjusted_execution=allow_adjusted_execution,
            fabric_backing=fabric_backing,
            bench_map_override=bench_map_override,
            raw_rejects_out=(out_path is not None and sink is None and trace is None),
            lazy_sector_loader=lazy_sector_loader,
            progress_cb=emit_progress,
            log_cb=emit_log,
        )
    ev_compute_telemetry = summarize_telemetry(_ev_telem)

    from .factor_engine import quality_flag
    sessions = sorted({row["date"][:10] for row in core_out["equityCurve"]})
    if fabric is not None and not getattr(fabric, "has_pit_industry_table", True):
        n_rows_cov = sum(1 for day in sessions if start_date <= day[:10] <= end_date) or len(sessions)
        total_cells = n_rows_cov * len(symbols)
        coverage = dict(
            taxonomy=taxonomy,
            level=level,
            totalCells=total_cells,
            pitCoveredCells=0,
            fallbackCells=total_cells,
            pitCoverageRatio=0.0,
            pitCoveredSymbols=0,
            fallbackSymbols=list(symbols) if total_cells > 0 else [],
            fallbackSymbolCount=len(symbols) if total_cells > 0 else 0,
            totalPoolSymbols=len(symbols),
            hasFallback=True,
        )
    else:
        _, covered = resolve_pit_industry_matrix(_get_store(), sessions, symbols, taxonomy=taxonomy, level=level)
        coverage = industry_coverage(covered, sessions, symbols, set(symbols), start_date, end_date, taxonomy, level)
    unavail_map = core_out.get("executionUnavailable") or {}
    quality_flags: list[dict[str, Any]] = [quality_flag("static_industry_fallback", coverage)] if coverage["hasFallback"] else []
    if allow_adjusted_execution:
        quality_flags.append({
            "code": "adjusted_only_research",
            "severity": "warning",
            "source": "engine",
            "message": "纯复权序列快速研究模式：使用复权报价撮合且不重复计入现金分红，结果仅供信号研究参考。",
        })
    elif unavail_map:
        total_unavail_days = sum(v["days"] for v in unavail_map.values())
        quality_flags.append({
            "code": "execution_unavailable_skipped",
            "severity": "warning",
            "source": "engine",
            "affectedSymbolCount": len(unavail_map),
            "affectedDays": total_unavail_days,
            "affectedSymbols": unavail_map,
            "message": f"{len(unavail_map)} 只标的共 {total_unavail_days} 个交易日仅存复权报价，已跳过新成交并顺延。",
        })
        if listing_coverage is not None:
            listing_coverage = {
                **listing_coverage,
                "executionUnavailableSymbols": len(unavail_map),
                "executionUnavailableDays": total_unavail_days,
                "executionUnavailableDetails": unavail_map,
            }
        for sym, info_u in unavail_map.items():
            gap_warnings.append(dict(
                symbol=sym,
                missingDays=info_u["days"],
                coveragePct=round(max(0.0, 100.0 * (1.0 - info_u["days"] / max(1, len(sessions)))), 2),
                note=f"仅存复权报价 {info_u['days']} 天 ({info_u['firstDate']}~{info_u['lastDate']})，已跳过新成交",
            ))
    now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    result_payload = {
        "ok": True,
        "runId": run_id,
        "createdAt": now_iso,
        "meta": {
            "calcEngineVersion": CALC_ENGINE_VERSION,
            "strategyId": spec.get("strategyId") or "",
            "strategyName": strategy_name,
            "strategyMode": strategy_mode,
            "universeMode": universe_mode,
            "screener": screener_cfg if (universe_mode == "screener" or screener_cfg.get("enabled")) else None,
            "screenerRebalances": len(screener_history),
            "market": market,
            "currency": core_out["profile"]["currency"],
            "symbols": symbols,
            "symbolNames": {s: (_m.get("name", s) if (_m := meta_map.get(s)) is not None else s) for s in symbols},
            "startDate": start_date,
            "endDate": end_date,
            "freq": freq,
            "adjust": adjust_mode,
            "matchMode": match_mode,
            "allowAdjustedExecution": allow_adjusted_execution,
            "initialCash": initial_cash,
            "benchmark": core_out["benchmarkSymbol"],
            **({"benchmarkFallbackReason": benchmark_fallback_reason} if benchmark_fallback_reason else {}),
            "riskFreeRate": round(float(spec.get("riskFreeRate") or 0.0), 4),
            "warmupBarsPreloaded": core_out.get("warmupBarsPreloaded", 0),
            "effectiveWarmupBarsSkipped": core_out.get("effectiveWarmupBarsSkipped", 0),
            "sources": sorted(sources_used),
            "gapWarnings": gap_warnings,
            "industryPitCoverage": coverage, "industryPitMode": industry_mode(coverage),
            "dataQualityFlags": quality_flags,
            **({"listingCoverage": listing_coverage} if listing_coverage is not None else {}),
            "cardRefs": card_refs,
            "profile": core_out["profile"],
            "params": spec.get("params") or {},
            "warmupPeriod": warmup_period,
            "risk": {
                "maxPositionPct": r_cfg.max_position_pct,
                "maxTotalExposurePct": r_cfg.max_total_exposure_pct,
                "maxSectorPct": r_cfg.max_sector_pct,
                "stopLossPct": r_cfg.stop_loss_pct,
                "takeProfitPct": r_cfg.take_profit_pct,
                "trailingAtrMult": r_cfg.trailing_atr_mult,
                "maxDrawdownHaltPct": r_cfg.max_drawdown_halt_pct,
                "maxDailyLossPct": r_cfg.max_daily_loss_pct,
                "rebalanceTolerance": r_cfg.rebalance_tolerance,
                "enableCard174Guard": r_cfg.enable_card174_guard,
                "enableSentimentCap": r_cfg.enable_sentiment_cap,
            },
            "computeTelemetry": ev_compute_telemetry,
        },
        "metrics": core_out["metrics"],
        "equityCurve": core_out["equityCurve"],
        "holdingsHistory": core_out["holdingsHistory"],
        "monthlyReturns": core_out["monthlyReturns"],
        "trades": core_out["trades"],
        "rejects": core_out["rejects"],
        "screenerHistory": screener_history,
        "accountEvents": core_out["accountEvents"],
        "valuationOnlyDates": core_out["valuationOnlyDates"],
        "stCoverageGaps": [{"date": row["date"], "symbols": row["unknownStSymbols"]}
                           for row in screener_history if row.get("unknownStSymbols")],
    }

    if not snapshot_store:
        scope = make_scope(dict(spec, market=market), query_syms, benchmark_sym, "", warm_start,
                           start_date, end_date, frequencies)
        scope.update(info or symbol_scope(symbols, "explicit" if raw_symbols else "duckdb_all"))
        if roster:
            scope["resolvedUniverseId"] = roster[2]
            if roster[0] != set(symbols):
                scope["constituentSymbols"] = sorted(roster[0])
            if roster[1] == "historical_snapshots":
                scope["constituentSnapshotDates"] = sorted({since for _, since, _ in roster[3]})
            scope["usedTables"] = sorted(set(scope["usedTables"]) | {"universe_member_intervals"})
        scope["poolSymbols"] = symbols
        capture(None if (use_exploratory and _lazy_store is None) else _get_store().conn, scope)
    finish(result_payload)

    emit_progress(100, "回测完成并已归档")
    emit_done({"runId": run_id, "summary": result_payload["metrics"], "meta": result_payload["meta"]})
    return 0
