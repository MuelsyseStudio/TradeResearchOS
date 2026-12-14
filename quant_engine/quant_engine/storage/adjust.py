"""Price adjustment (qfq / hfq / none) and missing-day data quality auditor."""

from __future__ import annotations

from bisect import bisect_left, bisect_right
from datetime import date
from typing import Any

import numpy as np
import pandas as pd


PRE_ADJUSTED_SOURCES = ("baostock", "yfinance", "eastmoney", "tencent", "tencent_mirror")


def raw_price_mask(bars_df: pd.DataFrame) -> pd.Series:
    source = bars_df.get("source", pd.Series("", index=bars_df.index)).fillna("")
    explicit = bars_df.get("is_raw", pd.Series(False, index=bars_df.index)).eq(True).fillna(False)
    return ~source.isin(PRE_ADJUSTED_SOURCES) | source.eq("baostock_raw") | explicit


def is_execution_unavailable_source(source, symbol):
    """Pre-adjusted equity prices cannot fill orders. Accept scalar or aligned Series inputs."""
    from .importers.baostock_sync import CN_INDEX_CODES
    if isinstance(source, pd.Series):
        return source.isin(PRE_ADJUSTED_SOURCES) & ~symbol.isin(CN_INDEX_CODES)
    return source in PRE_ADJUSTED_SOURCES and symbol not in CN_INDEX_CODES


def close_price_basis(source, symbol):
    if not isinstance(source, str) or not source:
        return None
    return f"adjusted:{source}" if is_execution_unavailable_source(source, symbol) else "raw"


_PRICE_FIELDS = ("open", "high", "low", "close", "pre_close", "up_limit", "down_limit")
_DAY_NS = 86_400_000_000_000
_DAY_OFFSET = 1_000_000


def _dates_to_ns(values: pd.Series | np.ndarray) -> np.ndarray:
    """Fast date/timestamp array to int64 nanoseconds, exploiting low cardinality of trading dates."""
    if isinstance(values, pd.Series):
        if pd.api.types.is_datetime64_any_dtype(values.dtype):
            return values.to_numpy(dtype="datetime64[ns]", copy=False).view(np.int64)
        codes, uniques = pd.factorize(values, sort=False)
    else:
        arr = np.asarray(values)
        if np.issubdtype(arr.dtype, np.datetime64):
            return arr.astype("datetime64[ns]", copy=False).view(np.int64)
        codes, uniques = pd.factorize(arr, sort=False)
    if len(uniques) == 0:
        return np.empty(len(codes), dtype=np.int64)
    uniq_ns = pd.to_datetime(uniques).to_numpy(dtype="datetime64[ns]").view(np.int64)
    out = np.full(len(codes), np.iinfo(np.int64).min, dtype=np.int64)
    valid = codes >= 0
    if valid.any():
        out[valid] = uniq_ns[codes[valid]]
    return out


def align_multiplicative_factors(
    symbols: pd.Series | np.ndarray,
    trade_dates: pd.Series | np.ndarray,
    factors_df: pd.DataFrame | None,
    *,
    col: str = "hfq_factor",
    mask: np.ndarray | None = None,
    bar_ns: np.ndarray | None = None,
) -> tuple[np.ndarray, bool]:
    """Single-pass vectorized backward-asof alignment of multiplicative factors via int64 searchsorted.

    Returns (scale_array of float64 length N, any_non_unit: bool).
    100% bit-exact with pandas merge_asof(..., direction='backward') + qfq pre-first-event anchor.
    """
    n = len(symbols)
    scale = np.ones(n, dtype=np.float64)
    if n == 0 or factors_df is None or factors_df.empty or col not in factors_df:
        return scale, False
    if mask is not None and not np.any(mask):
        return scale, False

    ev_col = pd.to_numeric(factors_df[col], errors="coerce").to_numpy(dtype=np.float64, copy=False)
    valid_ev = np.isfinite(ev_col) & (ev_col > 0.0)
    if not np.any(valid_ev):
        return scale, False

    ev_syms = factors_df["symbol"].to_numpy()[valid_ev]
    ev_ns = _dates_to_ns(factors_df["trade_date"].iloc[valid_ev])
    ev_vals = ev_col[valid_ev]
    need_qfq_anchor = col == "qfq_factor" and "hfq_factor" in factors_df
    ev_hfq = (
        pd.to_numeric(factors_df["hfq_factor"], errors="coerce").to_numpy(dtype=np.float64, copy=False)[valid_ev]
        if need_qfq_anchor
        else None
    )

    # Map unique event symbols to 0..K-1; bars not in event symbols skip immediately (scale stays 1.0).
    ev_sym_codes, uniq_syms = pd.factorize(ev_syms, sort=False)
    sym_idx = pd.Index(uniq_syms)

    if mask is not None:
        active_pos = np.flatnonzero(mask)
        sub_syms = symbols.iloc[active_pos] if isinstance(symbols, pd.Series) else symbols[active_pos]
        bar_sym_codes = sym_idx.get_indexer(sub_syms)
        matched = bar_sym_codes >= 0
        if not np.any(matched):
            return scale, False
        target_pos = active_pos[matched]
        bar_sym_codes = bar_sym_codes[matched].astype(np.int64, copy=False)
        if bar_ns is not None:
            sub_ns = bar_ns[target_pos]
        else:
            sub_dt = trade_dates.iloc[target_pos] if isinstance(trade_dates, pd.Series) else trade_dates[target_pos]
            sub_ns = _dates_to_ns(sub_dt)
    else:
        bar_sym_codes = sym_idx.get_indexer(symbols)
        matched = bar_sym_codes >= 0
        if not np.any(matched):
            return scale, False
        target_pos = np.flatnonzero(matched)
        bar_sym_codes = bar_sym_codes[matched].astype(np.int64, copy=False)
        if bar_ns is not None:
            sub_ns = bar_ns[target_pos]
        else:
            sub_dt = trade_dates.iloc[target_pos] if isinstance(trade_dates, pd.Series) else trade_dates[target_pos]
            sub_ns = _dates_to_ns(sub_dt)

    # Fast int64 composite key when timestamps are midnight-aligned (all daily bars).
    nat_i64 = np.iinfo(np.int64).min
    ev_valid_ts = ev_ns != nat_i64
    sub_valid_ts = sub_ns != nat_i64
    midnight_only = bool(
        np.all((ev_ns[ev_valid_ts] % _DAY_NS) == 0)
        and np.all((sub_ns[sub_valid_ts] % _DAY_NS) == 0)
    )

    if midnight_only:
        ev_days = np.where(ev_valid_ts, (ev_ns // _DAY_NS) + _DAY_OFFSET, 0)
        ev_keys = (ev_sym_codes.astype(np.int64) << 32) | ev_days
        # Stable sort preserves last duplicate on same (symbol, trade_date) for searchsorted(side='right') - 1
        order = np.argsort(ev_keys, kind="mergesort")
        ev_keys_s = ev_keys[order]
        ev_sym_s = ev_sym_codes[order]
        ev_vals_s = ev_vals[order]

        bar_days = np.where(sub_valid_ts, (sub_ns // _DAY_NS) + _DAY_OFFSET, 0)
        bar_keys = (bar_sym_codes << 32) | bar_days
        pos = np.searchsorted(ev_keys_s, bar_keys, side="right") - 1
        safe_pos = np.maximum(pos, 0)
        hit = sub_valid_ts & (pos >= 0) & (ev_sym_s[safe_pos] == bar_sym_codes)
        aligned_vals = np.full(len(target_pos), np.nan, dtype=np.float64)
        aligned_vals[hit] = ev_vals_s[safe_pos[hit]]
    else:
        # Sub-day timestamp fallback (rare minute bars with ex-date times)
        order = np.lexsort((ev_ns, ev_sym_codes))
        ev_sym_s = ev_sym_codes[order]
        ev_ns_s = ev_ns[order]
        ev_vals_s = ev_vals[order]
        aligned_vals = np.full(len(target_pos), np.nan, dtype=np.float64)
        # Per-symbol slices using searchsorted on sym boundaries
        bounds_l = np.searchsorted(ev_sym_s, np.arange(len(uniq_syms)), side="left")
        bounds_r = np.searchsorted(ev_sym_s, np.arange(len(uniq_syms)), side="right")
        bar_order = np.argsort(bar_sym_codes, kind="mergesort")
        sorted_b_syms = bar_sym_codes[bar_order]
        b_splits = np.flatnonzero(np.diff(sorted_b_syms)) + 1
        starts = np.concatenate(([0], b_splits))
        ends = np.concatenate((b_splits, [len(sorted_b_syms)]))
        for st, en in zip(starts, ends):
            sc = int(sorted_b_syms[st])
            el, er = int(bounds_l[sc]), int(bounds_r[sc])
            if el >= er:
                continue
            b_idx = bar_order[st:en]
            p = np.searchsorted(ev_ns_s[el:er], sub_ns[b_idx], side="right") - 1
            ok = (p >= 0) & sub_valid_ts[b_idx]
            if np.any(ok):
                aligned_vals[b_idx[ok]] = ev_vals_s[el + p[ok]]

    if need_qfq_anchor and ev_hfq is not None:
        miss = np.isnan(aligned_vals)
        if np.any(miss):
            # Match pandas: base = events.loc[events.hfq_factor.gt(0)].sort_values("trade_date").drop_duplicates("symbol")
            good_h = np.isfinite(ev_hfq) & (ev_hfq > 0.0)
            if np.any(good_h):
                h_syms = ev_sym_codes[good_h]
                h_ns = ev_ns[good_h]
                h_ratio = ev_vals[good_h] / ev_hfq[good_h]
                h_ord = np.argsort(h_ns, kind="mergesort")
                anchor_by_sym = np.full(len(uniq_syms), np.nan, dtype=np.float64)
                # Walk in reverse so earliest date wins per symbol (equivalent to drop_duplicates keeping first)
                anchor_by_sym[h_syms[h_ord[::-1]]] = h_ratio[h_ord[::-1]]
                aligned_vals[miss] = anchor_by_sym[bar_sym_codes[miss]]

    aligned_vals = np.where(np.isnan(aligned_vals), 1.0, aligned_vals)
    scale[target_pos] = aligned_vals
    return scale, bool(np.any(scale != 1.0))


def apply_adjustment(
    bars_df: pd.DataFrame,
    factors_df: pd.DataFrame | None,
    adjust_mode: str = "qfq",
) -> pd.DataFrame:
    """Scale raw prices with sparse BaoStock ex-date factors.

    The API returns cumulative values, effective FROM the named ex-date
    inclusive for both directions. This matches BaoStock's local-data example
    and daily adjustflag=2/1 quotes. Before the first event HFQ is 1 and
    QFQ is the symbol's normalization constant, fore / back.
    """
    if adjust_mode not in {"qfq", "hfq", "none"}:
        raise ValueError("adjust_mode must be qfq, hfq or none")
    if bars_df is None or bars_df.empty or adjust_mode == "none" or factors_df is None or factors_df.empty:
        return bars_df
    if "factor_mode" in factors_df and factors_df.factor_mode.notna().any():
        from .etf_adjust import apply_affine_prices
        affine = factors_df.dropna(subset=["factor_mode"])
        multiplicative = factors_df[factors_df.factor_mode.isna() & ~factors_df.symbol.isin(affine.symbol)].drop(columns="factor_mode")
        return apply_affine_prices(apply_adjustment(bars_df, multiplicative, adjust_mode), affine, adjust_mode)
    col = f"{adjust_mode}_factor"
    if col not in factors_df:
        return bars_df

    raw = raw_price_mask(bars_df).to_numpy(dtype=bool, copy=False)
    scale, changed = align_multiplicative_factors(
        bars_df["symbol"], bars_df["trade_date"], factors_df, col=col, mask=raw
    )
    if not changed:
        return bars_df
    work = bars_df.copy()
    for price_col in _PRICE_FIELDS:
        if price_col in work:
            work[price_col] = work[price_col].to_numpy(dtype=np.float64, copy=False) * scale
    return work


def stock_hfq_levels(factors):
    """Yield dated cumulative return factors for securities without an affine series."""
    if factors is None or factors.empty or "hfq_factor" not in factors:
        return
    levels = factors
    if "factor_mode" in levels:
        affine_symbols = levels.loc[levels.factor_mode.notna(), "symbol"]
        levels = levels[~levels.symbol.isin(affine_symbols)]
    levels = levels[levels.hfq_factor.gt(0) & levels.hfq_factor.lt(np.inf)]
    yield from levels.sort_values("trade_date").groupby("symbol")


def prepare_price_bases(bars, factors, mode, actions=None):
    """Carry raw execution prices and separate signal prices through both backtest paths.

    Single-copy, single-pass vectorized implementation: computes both signal scaling
    and share_factor (hfq_factor) without double DataFrame copying or per-symbol Python loops.
    """
    if mode not in {"qfq", "hfq", "none"}:
        raise ValueError("adjust_mode must be qfq, hfq or none")
    if bars.empty:
        return bars
    work = bars.copy()
    if "trade_date" not in work:
        work["trade_date"] = work.bar_time.astype(str).str[:10]
    source = work["source"].fillna("")
    work["execution_unavailable"] = is_execution_unavailable_source(source, work.symbol)

    # A verified local action sheet can also supply signal continuity for a symbol
    # with no published factor series. Cash is per old share on the ex-date.
    derived = []
    published = set(factors.symbol) if factors is not None and not factors.empty else set()
    unpub_actions = [(sym, events) for sym, events in (actions or {}).items() if sym not in published]
    if unpub_actions:
        sym_groups = work.groupby("symbol", sort=False).indices
        sort_cols = ["trade_date"] + (["bar_time"] if "bar_time" in work else [])
        for sym, events in unpub_actions:
            row_idx = sym_groups.get(sym)
            if row_idx is None or len(row_idx) == 0:
                closes = pd.Series(dtype=float)
            else:
                sub = work.iloc[row_idx].sort_values(sort_cols)
                closes = sub.groupby("trade_date").close.last()
            cumulative = 1.0
            symbol_rows = []
            for day, action in sorted(events.items()):
                split, cash = action.get("split") or 1.0, action.get("dividend") or 0.0
                if split == 1 and cash == 0:
                    continue
                previous = closes.index.searchsorted(day) - 1
                if cash:
                    if previous < 0:
                        continue
                    prior = closes.iloc[previous]
                    if not np.isfinite(prior) or prior <= cash:
                        raise ValueError(f"{sym} {day} 派息金额和前收盘无法计算复权因子")
                    split *= prior / (prior - cash)
                cumulative *= split
                symbol_rows.append({"symbol": sym, "trade_date": day, "hfq_factor": cumulative})
            for row in symbol_rows:
                row["qfq_factor"] = row["hfq_factor"] / cumulative
                derived.append(row)
    if derived:
        factors = pd.concat([factors, pd.DataFrame(derived)], ignore_index=True)

    has_factors = factors is not None and not factors.empty
    affine = None
    multiplicative = factors
    if has_factors and "factor_mode" in factors and factors.factor_mode.notna().any():
        affine = factors.dropna(subset=["factor_mode"])
        multiplicative = factors[factors.factor_mode.isna() & ~factors.symbol.isin(affine.symbol)].drop(columns="factor_mode")

    raw_mask = raw_price_mask(work).to_numpy(dtype=bool, copy=False)
    exec_ok = ~work["execution_unavailable"].to_numpy(dtype=bool, copy=False)
    bar_ns = _dates_to_ns(work["trade_date"]) if (has_factors and (raw_mask.any() or exec_ok.any())) else None

    # Compute share_factor (hfq_factor on exec_ok rows) and signal scale in minimal passes.
    has_hfq_col = multiplicative is not None and not multiplicative.empty and "hfq_factor" in multiplicative
    if has_hfq_col and exec_ok.any():
        if mode == "hfq":
            # Single alignment covers union(raw_mask, exec_ok) in ONE pass!
            both_mask = raw_mask | exec_ok
            hfq_all, _ = align_multiplicative_factors(
                work["symbol"], work["trade_date"], multiplicative, col="hfq_factor", mask=both_mask, bar_ns=bar_ns
            )
            share_factors = np.where(exec_ok, hfq_all, 1.0)
            signal_scale = np.where(raw_mask, hfq_all, 1.0)
            signal_changed = bool(np.any(signal_scale != 1.0))
        else:
            share_factors, _ = align_multiplicative_factors(
                work["symbol"], work["trade_date"], multiplicative, col="hfq_factor", mask=exec_ok, bar_ns=bar_ns
            )
            if mode == "qfq" and "qfq_factor" in multiplicative and raw_mask.any():
                signal_scale, signal_changed = align_multiplicative_factors(
                    work["symbol"], work["trade_date"], multiplicative, col="qfq_factor", mask=raw_mask, bar_ns=bar_ns
                )
            else:
                signal_scale = None
                signal_changed = False
    else:
        share_factors = np.ones(len(work), dtype=np.float64)
        if mode in {"qfq", "hfq"} and multiplicative is not None and not multiplicative.empty and f"{mode}_factor" in multiplicative and raw_mask.any():
            signal_scale, signal_changed = align_multiplicative_factors(
                work["symbol"], work["trade_date"], multiplicative, col=f"{mode}_factor", mask=raw_mask, bar_ns=bar_ns
            )
        else:
            signal_scale = None
            signal_changed = False

    present_fields = [f for f in _PRICE_FIELDS if f in work]
    if signal_changed and signal_scale is not None:
        for field in present_fields:
            work["signal_" + field] = work[field].to_numpy(dtype=np.float64, copy=False) * signal_scale
    else:
        for field in present_fields:
            work["signal_" + field] = work[field]

    # Apply affine ETF adjustment only to the small subset of affine ETF rows (zero full-frame copy!)
    if affine is not None and not affine.empty and mode != "none":
        aff_mask = work["symbol"].isin(set(affine["symbol"])).to_numpy(dtype=bool, copy=False)
        if np.any(aff_mask):
            from .etf_adjust import apply_affine_prices

            sub_cols = ["symbol", "trade_date", "source", *present_fields]
            if "is_raw" in work:
                sub_cols.append("is_raw")
            sub_adj = apply_affine_prices(work.loc[aff_mask, sub_cols], affine, mode)
            for field in present_fields:
                sig_col = "signal_" + field
                if not pd.api.types.is_float_dtype(work[sig_col]):
                    work[sig_col] = work[sig_col].astype(float)
                work.loc[aff_mask, sig_col] = sub_adj[field]

    work["share_factor"] = share_factors
    return work


def audit_listing_coverage(
    symbols: list[str],
    bars_by_symbol: dict[str, pd.DataFrame],
    calendar_dates: list[str],
    metadata: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """Audit daily rows within the security's listing period, including reported suspensions."""
    calendar = sorted(set(calendar_dates))
    groups = {kind: dict(poolSymbols=0, outsideDays=0, expectedDays=0, missingDays=0, missingSymbols=0)
              for kind in ("stock", "etf", "other")}
    warnings = []
    unverified = []
    stock_boards = {"MAIN", "CHINEXT", "STAR", "BSE", "ST", "STOCK"}
    for symbol in dict.fromkeys(symbols):
        meta = metadata.get(symbol, {})
        board = str(meta.get("board_type", "")).upper()
        kind = "etf" if board == "ETF" else "stock" if board in stock_boards else "other"
        group = groups[kind]
        group["poolSymbols"] += 1
        try:
            listed = _listing_day(meta.get("list_date"))
            delisted = _listing_day(meta.get("delist_date"))
            if listed and delisted and delisted < listed:
                raise ValueError
            reason = "" if listed else "缺上市日期"
        except (ValueError, TypeError):
            listed = delisted = None
            reason = "挂牌日期无效"
        start = bisect_left(calendar, listed) if listed else 0
        stop = bisect_right(calendar, delisted) if delisted else len(calendar)
        frame = bars_by_symbol.get(symbol)
        if kind == "etf" and delisted and stop and calendar[stop - 1] == delisted:
            # ETF termination takes effect on the stated day. A traded bar documents
            # legacy metadata where the field instead records the last trading day.
            if not _traded_on(frame, delisted):
                stop -= 1
        expected = calendar[start:stop]
        group["outsideDays"] += len(calendar) - len(expected)
        if not expected:
            continue
        # The loader groups by symbol and supplies ISO session labels including the warmup.
        present = set(frame["trade_date"]) if frame is not None else set()
        missing = len(expected) - len(present.intersection(expected))
        if reason:
            if missing:
                unverified.append(dict(symbol=symbol, assetClass=kind, uncertainDays=missing, reason=reason))
            continue
        group["expectedDays"] += len(expected)
        if missing:
            group["missingSymbols"] += 1
            group["missingDays"] += missing
            present_days = len(expected) - missing
            warnings.append(dict(symbol=symbol, assetClass=kind, expectedDays=len(expected),
                                 presentDays=present_days, missingDays=missing,
                                 coveragePct=round(100 * present_days / len(expected), 2)))
    return dict(version=2, calendarDays=len(calendar), groups=groups, unverified=unverified), warnings


def _traded_on(frame: pd.DataFrame | None, day: str) -> bool:
    if frame is None or frame.empty:
        return False
    rows = frame.loc[frame["trade_date"].eq(day)]
    if "is_suspended" in rows:
        rows = rows.loc[~rows.is_suspended.eq(True).fillna(False)]
    for field in ("volume", "amount"):
        if field in rows:
            values = pd.to_numeric(rows[field], errors="coerce")
            if (values.gt(0) & np.isfinite(values)).any():
                return True
    return False


def _listing_day(value: Any) -> str | None:
    if pd.isna(value) or value == "":
        return None
    return date.fromisoformat(str(value)[:10]).isoformat()
