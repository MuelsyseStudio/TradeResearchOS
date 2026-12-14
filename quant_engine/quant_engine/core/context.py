"""Zero-lookahead strategy execution context."""

from __future__ import annotations

import math
from bisect import bisect_right
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any, Callable

import numpy as np
import pandas as pd

from . import indicators as ind
from .broker import Broker, OrderIntent, Position


@dataclass
class BarSnapshot:
    dt: str
    open: float
    high: float
    low: float
    close: float
    pre_close: float | None
    volume: float
    amount: float
    is_suspended: bool = False
    up_limit: float | None = None
    down_limit: float | None = None


def index_closed_bars(bars, freq, market):
    if bars.empty:
        return bars
    times = pd.to_datetime(bars["dt"])
    if freq == "1d":
        closes = times + pd.Timedelta(hours={"CN":15, "HK":16, "US":16}.get(market, 24))
    else:
        duration = pd.Timedelta(minutes=int(freq[:-1]) * (60 if freq.endswith("h") else 1))
        closes = times + duration
        if "source" in bars:
            # BaoStock supplies interval ends. Untagged imports may label interval starts.
            closes = closes.where(~bars["source"].isin(("baostock", "baostock_raw")), times)
    return bars.set_index(closes).sort_index(kind="stable")


def visible_history(bars, clock, market, continuous=False):
    if bars.empty or not clock:
        return bars.iloc[:0]
    cutoff = pd.Timestamp(clock)
    if len(clock) == 10:
        # Date-only clocks on exchanges with early closes have no precise intraday cutoff.
        cutoff += pd.Timedelta(hours=15 if market == "CN" else 24 if continuous else 0)
    return bars.iloc[:bars.index.searchsorted(cutoff, side="right")]


class _LazyFabricFrames(Mapping):
    """On-demand symbol -> DataFrame view backed by `_FabricEventBacking` (zero eager DataFrames)."""

    __slots__ = ("_ctx", "_cache")

    def __init__(self, ctx: "BacktestContext") -> None:
        self._ctx = ctx
        self._cache: dict[str, pd.DataFrame] = {}

    def _build(self, sym: str) -> pd.DataFrame | None:
        hit = self._cache.get(sym)
        if hit is not None:
            return hit
        cols = self._ctx._ensure_symbol_arrays(sym)
        if not cols:
            return None
        df = pd.DataFrame({k: v for k, v in cols.items()})
        self._cache[sym] = df
        return df

    def __getitem__(self, sym: str) -> pd.DataFrame:
        df = self._build(sym)
        if df is None:
            raise KeyError(sym)
        return df

    def get(self, sym: str, default: Any = None) -> Any:
        df = self._build(sym)
        return default if df is None else df

    def __contains__(self, sym: object) -> bool:
        if not isinstance(sym, str):
            return False
        fb = self._ctx._fabric_backing
        if fb is None:
            return False
        j = fb.sym_to_pos.get(sym)
        if j is None:
            return False
        cj = int(fb.col_idx[j])
        return cj >= 0 and bool(np.any(np.isfinite(fb.raw_close[:, cj])))

    def __iter__(self):
        for sym in self._ctx._base_symbols:
            if sym in self:
                yield sym

    def __len__(self) -> int:
        return sum(1 for _ in self)


class BacktestContext:
    """Strictly time-truncated strategy context preventing any future bar access."""

    def equal_slot_weight(self, per_symbol_cap: float) -> float:
        """Spread the strategy's 90% target over the positions it can actually open."""
        slots = max(1, min(len(self.symbols), self.max_holdings))
        return min(per_symbol_cap, 0.90 / slots)

    def __init__(
        self,
        broker: Broker,
        symbols: list[str],
        bars_by_symbol: dict[str, pd.DataFrame],
        params: dict[str, Any] | None = None,
        log_cb: Any = None,
        bar_freq: str | None = None,
        load_history: Callable[[str, str], pd.DataFrame] | None = None,
        closed_history: Callable[[str, str, str], pd.DataFrame] | None = None,
        native_dates: dict[str, list[str]] | None = None,
        price_lookup: Callable[[str], float | None] | None = None,
        fabric_backing: Any = None,
        batch_orders_enabled: bool = False,
        max_holdings: int = 10,
    ) -> None:
        self._broker = broker
        self.max_holdings = max(1, max_holdings)
        self.symbols = list(symbols)
        self._base_symbols = list(symbols)
        self._base_symbol_pos: dict[str, int] = {s: i for i, s in enumerate(self._base_symbols)}
        self._last_member_symbols: list[str] | None = None
        self._last_member_pos: dict[str, int] | None = None
        self._universe_members = None
        self._bars_by_symbol: Any = _LazyFabricFrames(self) if (fabric_backing is not None and not bars_by_symbol) else bars_by_symbol
        self._fabric_backing = fabric_backing
        self._batch_orders_enabled = bool(batch_orders_enabled)
        self._queued_batch_buys: list[Any] = []
        self._bar_freq = bar_freq
        self._load_history = load_history
        self._closed_history = closed_history
        self._price_lookup = price_lookup
        self._other_bars: dict[tuple[str, str], pd.DataFrame] = {}
        self._session_history: dict[str, pd.DataFrame] = {}
        self._dt_col_by_symbol: dict[str, list[str]] = {}
        self._native_frequencies: dict[str, str | None] = {}
        self._dt_cursor_by_symbol: dict[str, int] = {}
        self._np_cols_by_symbol: dict[str, dict[str, Any]] = {}
        self._causal_ind_cache: dict[tuple[str, str, int], np.ndarray] = {}
        self._panel_scan_cache: dict[tuple[Any, ...], Any] = {}
        self._panel_close_cache: tuple[Any, ...] | None = None
        self._guard_checked_panel: bool = False
        for sym, df in bars_by_symbol.items():
            dts = native_dates[sym] if native_dates is not None else df["dt"].astype(str).tolist()
            self._dt_col_by_symbol[sym] = dts
            self._dt_cursor_by_symbol[sym] = 0
            if not df.empty:
                self._np_cols_by_symbol[sym] = {col: df[col].to_numpy(copy=False) for col in df.columns}
            if bar_freq is not None:
                self._native_frequencies[sym] = bar_freq
            elif "freq" in df and not df.empty:
                self._native_frequencies[sym] = str(df["freq"].iat[0])
            else:
                self._native_frequencies[sym] = "1d" if dts and len(dts[0]) == 10 else None

        self.params: dict[str, Any] = dict(params or {})
        self.state: dict[str, Any] = {}
        self.ind = ind
        self._current_dt: str = ""
        self._current_prices: dict[str, float] = {}
        self._queued_orders: list[OrderIntent] = []
        self._log_cb = log_cb

    def _advance_clock(self, dt: str, latest_prices: dict[str, float], *, replace_prices: bool = False) -> None:
        self._current_dt = dt
        if replace_prices:
            self._current_prices = latest_prices
        else:
            self._current_prices.update(latest_prices)
        self._queued_orders = []
        self._queued_batch_buys = []

    def _pop_orders(self) -> list[OrderIntent]:
        orders = list(self._queued_orders)
        self._queued_orders = []
        return orders

    def _pop_batch_buys(self) -> list[Any]:
        batches = list(self._queued_batch_buys)
        self._queued_batch_buys = []
        return batches

    @property
    def current_dt(self) -> str:
        return self._current_dt

    @property
    def cash(self) -> float:
        return self._broker.cash

    @property
    def equity(self) -> float:
        return self._broker.total_equity(self._current_prices)

    @property
    def positions(self) -> dict[str, Position]:
        return {k: v for k, v in self._broker.positions.items() if abs(v.quantity) > 1e-9}

    def position(self, symbol: str) -> Position | None:
        pos = self._broker.positions.get(symbol)
        if pos and abs(pos.quantity) > 1e-9:
            return pos
        return None

    def ordered_held_positions(self) -> list[tuple[int, str, Position]]:
        """Active long positions currently observable in `ctx.symbols`, sorted in exact `ctx.symbols` order."""
        held = self._broker.positions
        if not held:
            return []
        base_pos = self._base_symbol_pos
        members = self._universe_members
        items: list[tuple[int, str, Position]] = []
        for sym, pos in held.items():
            if pos.quantity <= 1e-9:
                continue
            if members is not None and sym not in members:
                continue
            idx = base_pos.get(sym)
            if idx is not None:
                items.append((idx, sym, pos))
        if len(items) > 1:
            items.sort(key=lambda x: x[0])
        return items

    def _set_universe_members(self, members, symbols):
        self._universe_members = members
        self.symbols = [s for s in symbols if s in members]
        self._last_member_symbols = self.symbols
        self._last_member_pos = None

    def _symbol_pos_map(self) -> dict[str, int]:
        if self._universe_members is None:
            if len(self.symbols) == len(self._base_symbols) and (
                self.symbols is self._base_symbols or self.symbols == self._base_symbols
            ):
                return self._base_symbol_pos
            return {s: i for i, s in enumerate(self.symbols)}
        if self.symbols is self._last_member_symbols:
            if self._last_member_pos is None:
                self._last_member_pos = {s: i for i, s in enumerate(self.symbols)}
            return self._last_member_pos
        return {s: i for i, s in enumerate(self.symbols)}

    def _symbols_aligned_with_base(self) -> bool:
        if self._universe_members is None:
            return len(self.symbols) == len(self._base_symbols) and (
                self.symbols is self._base_symbols or self.symbols == self._base_symbols
            )
        return self.symbols is self._last_member_symbols

    def _ensure_symbol_arrays(self, symbol: str) -> dict[str, Any] | None:
        cols = self._np_cols_by_symbol.get(symbol)
        if cols is not None:
            return cols
        fb = self._fabric_backing
        if fb is None:
            return None
        extracted = fb.extract_symbol_signal_cols(symbol)
        if extracted is None:
            self._dt_col_by_symbol[symbol] = []
            self._dt_cursor_by_symbol[symbol] = 0
            self._np_cols_by_symbol[symbol] = {}
            self._native_frequencies[symbol] = self._bar_freq or "1d"
            return None
        dts, sym_cols = extracted
        self._dt_col_by_symbol[symbol] = dts
        self._dt_cursor_by_symbol[symbol] = 0
        self._np_cols_by_symbol[symbol] = sym_cols
        self._native_frequencies[symbol] = self._bar_freq or "1d"
        return sym_cols

    def _get_panel_scan_source(self):
        """Return `(raw_close, scale_mat, col_idx, force_unit, eval_start, dates, date_to_row, symbols)` or None."""
        fb = self._fabric_backing
        if fb is not None:
            return (
                fb.raw_close,
                fb.scale_mat,
                fb.col_idx,
                fb.force_unit,
                fb.eval_start,
                fb.dates,
                fb.date_to_row,
                fb.symbols,
            )
        if self._panel_close_cache is not None:
            return self._panel_close_cache
        if len(self._base_symbols) < 16 or (self._bar_freq is not None and self._bar_freq != "1d"):
            return None
        all_dts_set: set[str] = set()
        for sym in self._base_symbols:
            dts = self._dt_col_by_symbol.get(sym)
            if dts:
                all_dts_set.update(dts)
        if not all_dts_set:
            return None
        dates = sorted(all_dts_set)
        if len(dates[0]) != 10:
            return None
        date_to_row = {d: i for i, d in enumerate(dates)}
        t_len = len(dates)
        n_sym = len(self._base_symbols)
        close_mat = np.full((t_len, n_sym), np.nan, dtype=np.float64)
        for j, sym in enumerate(self._base_symbols):
            cols = self._np_cols_by_symbol.get(sym)
            dts = self._dt_col_by_symbol.get(sym)
            if not cols or not dts or "close" not in cols:
                continue
            c_arr = np.asarray(cols["close"], dtype=np.float64)
            rows = np.fromiter((date_to_row[d] for d in dts), dtype=np.int64, count=len(dts))
            close_mat[rows, j] = c_arr
        col_idx = np.arange(n_sym, dtype=np.int64)
        force_unit = np.zeros(n_sym, dtype=np.uint8)
        self._panel_close_cache = (close_mat, None, col_idx, force_unit, 0, dates, date_to_row, self._base_symbols)
        return self._panel_close_cache

    def _panel_eval_row(self, dates: list[str], date_to_row: dict[str, int], eval_start: int) -> int:
        if not self._current_dt or not dates:
            return -1
        day = self._current_dt[:10]
        r = date_to_row.get(day, -1)
        if r < 0:
            r = bisect_right(dates, day) - 1
        return r - eval_start

    def _check_panel_history_guard(self) -> None:
        guard = getattr(self, "_history_guard", None)
        if guard is not None and not self._guard_checked_panel:
            freq = self._bar_freq or "1d"
            for sym in self._base_symbols:
                guard(sym, self._native_frequencies.get(sym, freq))
            self._guard_checked_panel = True

    def queue_causal_bias_2n_batch(
        self,
        ma_n: int,
        bias_max: float,
        min_bars: int,
        per_weight: float,
    ) -> bool:
        """Zero-object batch queue for `bias_2n_stop` entries on fabric-backed runs (no trace).

        Returns True if handled via batch descriptor, False to fall back to `causal_bias_2n_candidates`.
        """
        if not self._batch_orders_enabled or self._fabric_backing is None or not self._current_dt:
            return False
        if not self._symbols_aligned_with_base():
            return False
        fb = self._fabric_backing
        self._check_panel_history_guard()
        key = ("bias_2n", int(ma_n), float(bias_max), int(min_bars))
        cached = self._panel_scan_cache.get(key)
        if cached is None:
            from .accelerator import accel_bias_2n_entry_scan

            cached = accel_bias_2n_entry_scan(
                fb.raw_close, fb.scale_mat, fb.col_idx, fb.force_unit, fb.eval_start,
                int(ma_n), float(bias_max), int(min_bars),
            )
            if cached is None:
                return False
            self._panel_scan_cache[key] = cached
        entry_mask, bias5_out = cached
        ev_r = self._panel_eval_row(fb.dates, fb.date_to_row, fb.eval_start)
        if ev_r < 0 or ev_r >= entry_mask.shape[0]:
            return False
        hits = np.flatnonzero(entry_mask[ev_r])
        if hits.size == 0:
            return True
        if self._universe_members is not None:
            members = self._universe_members
            base_syms = fb.symbols
            hits = np.array([j for j in hits.tolist() if base_syms[j] in members], dtype=np.int64)
            if hits.size == 0:
                return True
        # Exclude active long positions (and emit normal OrderIntent for any rare short position)
        positions = self._broker.positions
        if positions:
            base_syms = fb.symbols
            drop_j: list[int] = []
            for j in hits.tolist():
                pos = positions.get(base_syms[j])
                if pos is not None and abs(pos.quantity) > 1e-9:
                    drop_j.append(j)
                    if pos.quantity < 0:
                        b5 = float(bias5_out[ev_r, j])
                        self.order_target_percent(
                            base_syms[j],
                            per_weight,
                            reason=f"站稳MA{ma_n}且MA5乖离={b5:.1f}%可控，右侧入场",
                        )
            if drop_j:
                drop_set = set(drop_j)
                hits = np.array([j for j in hits.tolist() if j not in drop_set], dtype=np.int64)
                if hits.size == 0:
                    return True
        self._queued_batch_buys.append((hits, float(per_weight), bias5_out[ev_r], self._current_dt, int(ma_n)))
        return True

    def causal_bias_2n_candidates(
        self,
        ma_n: int,
        bias_max: float,
        min_bars: int,
    ) -> list[tuple[int, str, float]] | None:
        """Strictly causal O(1)/bar Numba-backed entry candidate list for `bias_2n_stop`.

        Returns `[(sym_idx_in_base, symbol, cur_bias5), ...]` in exact `ctx.symbols` order for
        currently non-long observable symbols triggering the entry condition, or `None` to fall back.
        """
        if not self._current_dt or not self._symbols_aligned_with_base():
            return None
        src = self._get_panel_scan_source()
        if src is None:
            return None
        self._check_panel_history_guard()
        raw_close, scale_mat, col_idx, force_unit, eval_start, dates, date_to_row, base_syms = src
        key = ("bias_2n", int(ma_n), float(bias_max), int(min_bars))
        cached = self._panel_scan_cache.get(key)
        if cached is None:
            from .accelerator import accel_bias_2n_entry_scan

            cached = accel_bias_2n_entry_scan(
                raw_close, scale_mat, col_idx, force_unit, eval_start, int(ma_n), float(bias_max), int(min_bars)
            )
            if cached is None:
                return None
            self._panel_scan_cache[key] = cached
        entry_mask, bias5_out = cached
        ev_r = self._panel_eval_row(dates, date_to_row, eval_start)
        if ev_r < 0 or ev_r >= entry_mask.shape[0]:
            return None
        hits = np.flatnonzero(entry_mask[ev_r])
        if hits.size == 0:
            return []
        members = self._universe_members
        positions = self._broker.positions
        hit_list = hits.tolist()
        bias_list = bias5_out[ev_r, hits].tolist()
        out: list[tuple[int, str, float]] = []
        if members is None:
            for j, b5 in zip(hit_list, bias_list):
                sym = base_syms[j]
                pos = positions.get(sym)
                if pos is not None and pos.quantity > 1e-9:
                    continue
                out.append((j, sym, b5))
        else:
            for j, b5 in zip(hit_list, bias_list):
                sym = base_syms[j]
                if sym not in members:
                    continue
                pos = positions.get(sym)
                if pos is not None and pos.quantity > 1e-9:
                    continue
                out.append((j, sym, b5))
        return out

    def causal_dual_ma_signals(
        self,
        fast: int,
        slow: int,
        min_bars: int,
    ) -> list[tuple[str, int]] | None:
        """Strictly causal Numba-backed crossover signal list `[(sym, +1/-1), ...]` for `dual_ma`."""
        if not self._current_dt or not self._symbols_aligned_with_base():
            return None
        src = self._get_panel_scan_source()
        if src is None:
            return None
        self._check_panel_history_guard()
        raw_close, scale_mat, col_idx, force_unit, eval_start, dates, date_to_row, base_syms = src
        key = ("dual_ma", int(fast), int(slow), int(min_bars))
        sig_mat = self._panel_scan_cache.get(key)
        if sig_mat is None:
            from .accelerator import accel_dual_ma_signal_scan

            sig_mat = accel_dual_ma_signal_scan(
                raw_close, scale_mat, col_idx, force_unit, eval_start, int(fast), int(slow), int(min_bars)
            )
            if sig_mat is None:
                return None
            self._panel_scan_cache[key] = sig_mat
        ev_r = self._panel_eval_row(dates, date_to_row, eval_start)
        if ev_r < 0 or ev_r >= sig_mat.shape[0]:
            return None
        row = sig_mat[ev_r]
        hits = np.flatnonzero(row)
        if hits.size == 0:
            return []
        members = self._universe_members
        positions = self._broker.positions
        out: list[tuple[str, int]] = []
        for j in hits.tolist():
            sym = base_syms[j]
            if members is not None and sym not in members:
                continue
            d = int(row[j])
            pos = positions.get(sym)
            has_long = pos is not None and pos.quantity > 1e-9
            if d > 0 and not has_long:
                out.append((sym, 1))
            elif d < 0 and has_long:
                out.append((sym, -1))
        return out

    def causal_rsi_signals(
        self,
        period: int,
        oversold: float,
        overbought: float,
        min_bars: int,
    ) -> list[tuple[str, int, float]] | None:
        """Strictly causal Numba-backed RSI signal list `[(sym, +1/-1, cur_rsi), ...]` for `rsi_rebound`."""
        if not self._current_dt or not self._symbols_aligned_with_base():
            return None
        src = self._get_panel_scan_source()
        if src is None:
            return None
        self._check_panel_history_guard()
        raw_close, scale_mat, col_idx, force_unit, eval_start, dates, date_to_row, base_syms = src
        key = ("rsi_rebound", int(period), float(oversold), float(overbought), int(min_bars))
        cached = self._panel_scan_cache.get(key)
        if cached is None:
            from .accelerator import accel_rsi_rebound_signal_scan

            cached = accel_rsi_rebound_signal_scan(
                raw_close, scale_mat, col_idx, force_unit, eval_start,
                int(period), float(oversold), float(overbought), int(min_bars),
            )
            if cached is None:
                return None
            self._panel_scan_cache[key] = cached
        sig_mat, rsi_out = cached
        ev_r = self._panel_eval_row(dates, date_to_row, eval_start)
        if ev_r < 0 or ev_r >= sig_mat.shape[0]:
            return None
        row = sig_mat[ev_r]
        hits = np.flatnonzero(row)
        if hits.size == 0:
            return []
        members = self._universe_members
        positions = self._broker.positions
        row_rsi = rsi_out[ev_r]
        out: list[tuple[str, int, float]] = []
        for j in hits.tolist():
            sym = base_syms[j]
            if members is not None and sym not in members:
                continue
            bits = int(row[j])
            pos = positions.get(sym)
            has_long = pos is not None and pos.quantity > 1e-9
            if not has_long:
                if bits & 1:
                    out.append((sym, 1, float(row_rsi[j])))
            else:
                if bits & 2:
                    out.append((sym, -1, float(row_rsi[j])))
        return out

    def _can_observe(self, symbol):
        return self._universe_members is None or symbol in self._universe_members or self.position(symbol) is not None

    def current_price(self, symbol: str) -> float | None:
        if not self._can_observe(symbol):
            return None
        px = self._current_prices.get(symbol)
        if px is not None:
            return px
        if self._price_lookup is not None:
            return self._price_lookup(symbol)
        return None

    def _get_or_compute_causal_series(self, symbol: str, kind: str, period: int) -> np.ndarray | None:
        """Compute a strictly causal 1D prefix indicator series ONCE per (symbol, kind, period)."""
        key = (symbol, kind, period)
        arr = self._causal_ind_cache.get(key)
        if arr is not None:
            return arr
        cols = self._np_cols_by_symbol.get(symbol)
        if cols is None:
            cols = self._ensure_symbol_arrays(symbol)
        if not cols or "close" not in cols:
            return None
        close = np.asarray(cols["close"], dtype=np.float64)
        n = len(close)
        if kind == "CLOSE":
            arr = close
        elif kind in ("MA", "SMA"):
            arr = ind.sma(close, period)
        elif kind == "EMA":
            arr = ind.ema(close, period)
        elif kind == "RSI":
            arr = ind.rsi(close, period)
        elif kind == "BIAS":
            ma = self._get_or_compute_causal_series(symbol, "MA", period)
            with np.errstate(divide="ignore", invalid="ignore"):
                arr = ((close - ma) / ma) * 100.0
        elif kind in ("MACD_DIF", "MACD_DEA", "MACD_HIST"):
            dif, dea, hist = ind.macd(close)
            self._causal_ind_cache[(symbol, "MACD_DIF", 0)] = dif
            self._causal_ind_cache[(symbol, "MACD_DEA", 0)] = dea
            self._causal_ind_cache[(symbol, "MACD_HIST", 0)] = hist
            return self._causal_ind_cache[(symbol, kind, 0)]
        elif kind in ("BOLL_UPPER", "BOLL_MID", "BOLL_LOWER"):
            u, m, lo = ind.boll(close, period)
            self._causal_ind_cache[(symbol, "BOLL_UPPER", period)] = u
            self._causal_ind_cache[(symbol, "BOLL_MID", period)] = m
            self._causal_ind_cache[(symbol, "BOLL_LOWER", period)] = lo
            return self._causal_ind_cache[(symbol, kind, period)]
        elif kind == "VOL_RATIO":
            vol = np.asarray(cols.get("volume", np.zeros(n)), dtype=np.float64)
            vma = ind.sma(vol, period)
            with np.errstate(divide="ignore", invalid="ignore"):
                arr = np.where(vma > 0.0, vol / vma, np.nan)
        elif kind == "PCT_CHG":
            arr = np.full(n, np.nan, dtype=np.float64)
            if n > 1:
                prev = close[:-1]
                arr[1:] = np.where(prev > 0.0, (close[1:] - prev) / prev * 100.0, np.nan)
        else:
            return None
        self._causal_ind_cache[key] = arr
        return arr

    def bar_count(self, symbol: str) -> int:
        """Number of strictly causal bars visible for `symbol` up to `current_dt`."""
        if not self._can_observe(symbol) or not self._current_dt:
            return 0
        guard = getattr(self, "_history_guard", None)
        if guard:
            guard(symbol, self._native_frequencies.get(symbol, "1d"))
        if symbol not in self._np_cols_by_symbol:
            if self._ensure_symbol_arrays(symbol) is None:
                return 0
        if not self._np_cols_by_symbol.get(symbol):
            return 0
        return self._native_stop_index(symbol)

    def causal_indicator_at(
        self,
        symbol: str,
        kind: str,
        period: int = 20,
        *,
        min_bars: int = 1,
    ) -> tuple[int, float, float]:
        """O(1) strictly causal indicator lookup returning `(bar_count, cur_val, prev_val)`.

        Computes the causal prefix array ONCE per symbol and indexes strictly at `stop - 1`
        and `stop - 2`, guaranteeing zero lookahead and zero per-bar DataFrame allocations.
        """
        stop = self.bar_count(symbol)
        if stop < min_bars:
            return stop, math.nan, math.nan
        k_up = kind.upper()
        p_norm = 0 if k_up in ("CLOSE", "PCT_CHG", "MACD_DIF", "MACD_DEA", "MACD_HIST") else int(period)
        arr = self._get_or_compute_causal_series(symbol, k_up, p_norm)
        if arr is None or stop <= 0:
            return stop, math.nan, math.nan
        cur_v = float(arr[stop - 1])
        prev_v = float(arr[stop - 2]) if stop >= 2 else math.nan
        return stop, cur_v, prev_v

    def _native_stop_index(self, symbol: str) -> int:
        dts = self._dt_col_by_symbol[symbol]
        n = len(dts)
        if n == 0:
            return 0
        cur = self._dt_cursor_by_symbol.get(symbol, 0)
        clock = self._current_dt
        if cur > 0 and dts[cur - 1] > clock:
            cur = bisect_right(dts, clock)
        else:
            while cur < n and dts[cur] <= clock:
                cur += 1
        self._dt_cursor_by_symbol[symbol] = cur
        return cur

    def history_arrays(
        self,
        symbol: str,
        count: int = 60,
        fields: tuple[str, ...] | list[str] = ("close",),
    ) -> dict[str, Any]:
        """Zero-copy read-only NumPy slice view for native-frequency bars (high-speed hot path)."""
        if not self._can_observe(symbol) or not self._current_dt:
            return {}
        guard = getattr(self, "_history_guard", None)
        if guard:
            guard(symbol, self._native_frequencies.get(symbol, "1d"))
        cols = self._np_cols_by_symbol.get(symbol)
        if cols is None:
            cols = self._ensure_symbol_arrays(symbol)
        if not cols:
            return {}
        stop = self._native_stop_index(symbol)
        start = max(0, stop - max(1, int(count)))
        out = {}
        for f in fields:
            arr = cols.get(f)
            if arr is not None:
                view = arr[start:stop]
                out[f] = view
        return out

    def history(
        self,
        symbol: str,
        count: int = 60,
        freq: str | None = None,
        fields: list[str] | None = None,
    ) -> pd.DataFrame:
        """Read native bars by default, or completed bars of the requested stored frequency."""
        if not self._can_observe(symbol):
            return pd.DataFrame()
        guard = getattr(self, "_history_guard", None)
        if guard:
            guard(symbol, freq or self._native_frequencies.get(symbol, "1d"))
        df = self._bars_by_symbol.get(symbol) if self._fabric_backing is None else None
        if (df is None or df.empty) and self._fabric_backing is None:
            return pd.DataFrame()
        if not self._current_dt:
            return pd.DataFrame()

        native_freq = self._native_frequencies.get(symbol, self._bar_freq or "1d")
        if freq is None or freq == native_freq:
            cols = self._np_cols_by_symbol.get(symbol)
            if cols is None:
                cols = self._ensure_symbol_arrays(symbol)
            if cols is not None and cols:
                stop = self._native_stop_index(symbol)
                start = max(0, stop - max(1, int(count)))
                selected = [f for f in fields if f in cols] if fields else list(cols.keys())
                if selected:
                    return pd.DataFrame({f: cols[f][start:stop].copy() for f in selected})
            if df is None or df.empty:
                return pd.DataFrame()
            stop = self._native_stop_index(symbol)
            start = max(0, stop - max(1, int(count)))
            sliced = df.iloc[start:stop]
            if fields:
                valid = [f for f in fields if f in sliced.columns]
                if valid:
                    return sliced[valid].copy().reset_index(drop=True)
            return sliced.copy().reset_index(drop=True)
        else:
            if freq not in ("1d", "1m", "5m", "15m", "30m", "60m", "4h"):
                raise ValueError(f"不支持的历史行情周期 {freq}")
            profile = self._broker.profile
            if self._closed_history is not None:
                df = self._closed_history(symbol, freq, self._current_dt)
            else:
                key = (symbol, freq)
                if key not in self._other_bars:
                    bars = self._load_history(symbol, freq) if self._load_history else pd.DataFrame()
                    self._other_bars[key] = index_closed_bars(bars, freq, profile.market)
                df = visible_history(self._other_bars[key], self._current_dt, profile.market,
                                     profile.calendar_mode == "continuous_24x7")
            stop = len(df)
        sliced = df.iloc[max(0, stop - max(1, int(count))):stop]
        if fields:
            valid = [f for f in fields if f in sliced.columns]
            if valid:
                return sliced[valid].copy().reset_index(drop=True)
        return sliced.copy().reset_index(drop=True)

    def session_history(self, symbol: str, count: int) -> pd.DataFrame:
        """At a minute bar use only fully completed sessions for daily ranking."""
        if not self._can_observe(symbol):
            return pd.DataFrame()
        if len(self.current_dt) == 10:
            return self.history(symbol, count)
        if symbol not in self._session_history:
            frame = self._bars_by_symbol.get(symbol)
            if frame is None or frame.empty:
                return pd.DataFrame()
            rules = {"open": "first", "high": "max", "low": "min", "close": "last",
                     "volume": "sum", "amount": "sum"}
            daily = frame.groupby(frame.dt.str[:10], sort=True).agg({k: v for k, v in rules.items() if k in frame})
            self._session_history[symbol] = daily
        daily = self._session_history[symbol]
        stop = daily.index.searchsorted(self.current_dt[:10])
        return daily.iloc[max(0, stop - count):stop].copy()

    def order_target_percent(self, symbol: str, target_pct: float, reason: str = "") -> None:
        """Queue a target portfolio weight order (0.0 closes long; negative shorts if allowed)."""
        val = float(target_pct)
        self._queued_orders.append(
            OrderIntent(
                symbol,
                "target_percent",
                val,
                reason or f"目标仓位 {round(val * 100, 1)}%",
                self._current_dt,
            )
        )

    def order_shares(self, symbol: str, shares: float, reason: str = "") -> None:
        """Queue a delta quantity order (+ buy, - sell)."""
        if abs(float(shares)) <= 1e-12:
            return
        self._queued_orders.append(
            OrderIntent(
                symbol=symbol,
                kind="shares",
                value=float(shares),
                reason=reason or ("买入" if shares > 0 else "卖出"),
                signal_dt=self._current_dt,
            )
        )

    def close_position(self, symbol: str, reason: str = "平仓") -> None:
        self.order_target_percent(symbol, 0.0, reason=reason)

    def log(self, msg: str, level: str = "info") -> None:
        if self._log_cb:
            self._log_cb(level, f"[{self._current_dt}] {msg}")
