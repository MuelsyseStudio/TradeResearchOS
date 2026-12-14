"""Cross-sectional dynamic stock screening & Top-K rotation layer (100% causal, zero lookahead)."""

from __future__ import annotations

from typing import Any, Callable

import numpy as np
import pandas as pd

from . import indicators as ind
from .context import BacktestContext
from .portfolio_allocator import select_with_hysteresis


def _is_truthy_flag(value: Any) -> bool:
    if value is None or value is False:
        return False
    if pd.isna(value):
        return False
    return bool(value)


def score_symbol_on_bar(
    hist_df: Any,
    meta: dict[str, Any] | None,
    screener_cfg: dict[str, Any],
    *,
    bar_dt: str | None = None,
    raw_price: float | None = None,
) -> tuple[bool, float, str]:
    """Evaluate screener filter criteria & ranking score causally using data <= current bar."""
    if hist_df is None:
        return False, -1e9, ""

    is_dict = isinstance(hist_df, dict)
    if is_dict:
        closes_raw = hist_df.get("close")
        if closes_raw is None or len(closes_raw) < 22:
            return False, -1e9, ""
    elif len(hist_df) < 22:
        return False, -1e9, ""

    if screener_cfg.get("excludeSt", True) and meta and _is_truthy_flag(meta.get("is_st")):
        return False, -1e9, ""

    # Freshness & suspension guard: reject stale bars (omitted-date suspension), explicit suspension, or zero volume.
    if bar_dt:
        dt_seq = hist_df.get("dt") if is_dict else (hist_df["dt"] if "dt" in hist_df.columns else None)
        if dt_seq is not None and len(dt_seq) > 0:
            last_dt = dt_seq[-1] if is_dict else dt_seq.iloc[-1]
            if last_dt is None or pd.isna(last_dt) or str(last_dt)[:10] != str(bar_dt)[:10]:
                return False, -1e9, ""

    susp_seq = (
        hist_df.get("is_suspended")
        if is_dict
        else (hist_df["is_suspended"] if "is_suspended" in hist_df.columns else None)
    )
    if susp_seq is not None and len(susp_seq) > 0:
        last_susp = susp_seq[-1] if is_dict else susp_seq.iloc[-1]
        if _is_truthy_flag(last_susp):
            return False, -1e9, ""

    has_vol = ("volume" in hist_df) if is_dict else ("volume" in hist_df.columns)
    if is_dict:
        closes = np.asarray(hist_df["close"], dtype=np.float64)
        highs = np.asarray(hist_df["high"], dtype=np.float64) if "high" in hist_df else closes
        vols = np.asarray(hist_df["volume"], dtype=np.float64) if has_vol else np.zeros_like(closes)
        amts = np.asarray(hist_df["amount"], dtype=np.float64) if "amount" in hist_df else (closes * vols)
    else:
        closes = hist_df["close"].to_numpy(dtype=np.float64)
        highs = hist_df["high"].to_numpy(dtype=np.float64)
        vols = hist_df["volume"].to_numpy(dtype=np.float64) if has_vol else np.zeros_like(closes)
        amts = hist_df["amount"].to_numpy(dtype=np.float64) if "amount" in hist_df.columns else (closes * vols)

    if has_vol:
        last_vol = float(vols[-1])
        if not np.isfinite(last_vol) or last_vol <= 0.0:
            return False, -1e9, ""

    c = float(closes[-1])
    if not np.isfinite(c) or c <= 0:
        return False, -1e9, ""

    if raw_price is not None:
        try:
            px_for_filter = float(raw_price)
        except (TypeError, ValueError):
            return False, -1e9, ""
        if not np.isfinite(px_for_filter) or px_for_filter <= 0.0:
            return False, -1e9, ""
    else:
        px_for_filter = c

    min_px = float(screener_cfg.get("minPrice") or 0.0)
    max_px = float(screener_cfg.get("maxPrice") or 0.0)
    if min_px > 0 and px_for_filter < min_px:
        return False, -1e9, ""
    if max_px > 0 and px_for_filter > max_px:
        return False, -1e9, ""

    min_amt_wan = float(screener_cfg.get("minAmountWan") or 0.0)
    if min_amt_wan > 0:
        recent_amt = float(np.nanmean(amts[-5:])) if len(amts) >= 5 else float(amts[-1])
        if not np.isfinite(recent_amt) or recent_amt < min_amt_wan * 10000.0:
            return False, -1e9, ""

    # Skip unused MA5 / MA20 calculations unless actually requested!
    ma5_last = None
    if screener_cfg.get("requireMaBull", False):
        ma5_last = float(np.mean(closes[-5:]))
        ma20_last = float(np.mean(closes[-20:]))
        if np.isnan(ma5_last) or np.isnan(ma20_last) or not (c > ma20_last and ma5_last >= ma20_last):
            return False, -1e9, ""

    max_bias5 = screener_cfg.get("maxBias5Pct")
    if max_bias5 is not None and str(max_bias5).strip() != "":
        if ma5_last is None:
            ma5_last = float(np.mean(closes[-5:]))
        if np.isnan(ma5_last) or ma5_last == 0.0:
            return False, -1e9, ""
        b5_val = ((c - ma5_last) / ma5_last) * 100.0
        if np.isnan(b5_val) or b5_val > float(max_bias5):
            return False, -1e9, ""

    rank_by = str(screener_cfg.get("rankBy") or "momentum_20d").lower()
    if rank_by == "momentum_5d":
        ref = float(closes[-6]) if len(closes) >= 6 else float(closes[0])
        score = ((c - ref) / ref * 100.0) if ref > 0 else -1e9
        reason = f"5日动量 {score:+.1f}%"
    elif rank_by == "volume_ratio":
        vma20 = float(np.nanmean(vols[-21:-1])) if len(vols) >= 21 else float(np.nanmean(vols))
        score = (float(vols[-1]) / vma20) if vma20 > 0 else 0.0
        reason = f"放量比 {score:.2f}x"
    elif rank_by == "rsi_low":
        r14 = ind.rsi(closes, 14)
        rv = float(r14[-1]) if not np.isnan(r14[-1]) else 50.0
        # Lower RSI ranks higher for mean-reversion screening
        score = -rv
        reason = f"低RSI超跌 ({rv:.1f})"
    elif rank_by == "breakout_20d":
        prev_hi = float(np.nanmax(highs[-21:-1])) if len(highs) >= 21 else float(np.nanmax(highs))
        score = ((c - prev_hi) / prev_hi * 100.0) if prev_hi > 0 else -1e9
        reason = f"20日突破强度 {score:+.1f}%"
    elif rank_by == "amount":
        score = float(amts[-1]) / 1e8 if np.isfinite(amts[-1]) else 0.0
        reason = f"成交额 {score:.1f}亿"
    else:
        # default: momentum_20d
        ref = float(closes[-21]) if len(closes) >= 21 else float(closes[0])
        score = ((c - ref) / ref * 100.0) if ref > 0 else -1e9
        reason = f"20日动量 {score:+.1f}%"

    if not np.isfinite(score):
        return False, -1e9, ""
    return True, float(score), reason


_DEFAULT_SCORE_SYMBOL_ON_BAR = score_symbol_on_bar


def _is_current_bar_tradable(ctx: BacktestContext, sym: str, day: str) -> bool:
    """Check current native bar freshness, suspension flag, and positive volume."""
    cur = (
        ctx.history_arrays(sym, 1, ("dt", "is_suspended", "volume"))
        if hasattr(ctx, "history_arrays")
        else ctx.history(sym, 1)
    )
    if cur is None:
        return False
    if isinstance(cur, dict):
        if not cur:
            return False
        dt_arr = cur.get("dt")
        if dt_arr is not None:
            if len(dt_arr) == 0 or dt_arr[-1] is None or pd.isna(dt_arr[-1]) or str(dt_arr[-1])[:10] != day:
                return False
        susp_arr = cur.get("is_suspended")
        if susp_arr is not None and len(susp_arr) > 0 and _is_truthy_flag(susp_arr[-1]):
            return False
        vol_arr = cur.get("volume")
        if vol_arr is not None and len(vol_arr) > 0:
            v = float(vol_arr[-1])
            if not np.isfinite(v) or v <= 0.0:
                return False
        return True
    if cur.empty:
        return False
    if "dt" in cur.columns:
        last_dt = cur["dt"].iloc[-1]
        if last_dt is None or pd.isna(last_dt) or str(last_dt)[:10] != day:
            return False
    if "is_suspended" in cur.columns and _is_truthy_flag(cur["is_suspended"].iloc[-1]):
        return False
    if "volume" in cur.columns:
        v = float(cur["volume"].iloc[-1])
        if not np.isfinite(v) or v <= 0.0:
            return False
    return True


def wrap_strategy_with_screener(
    init_fn: Callable[[BacktestContext], None],
    on_bar_fn: Callable[[BacktestContext, str], None],
    screener_cfg: dict[str, Any],
    symbol_meta: dict[str, dict[str, Any]] | None = None,
    screener_history: list[dict[str, Any]] | None = None,
) -> tuple[Callable[[BacktestContext], None], Callable[[BacktestContext, str], None]]:
    """Wrap any strategy with causal cross-sectional Top-K stock selection & periodic rotation."""
    top_k = max(1, min(30, int(screener_cfg.get("topK") or 5)))
    rebalance_days = max(1, min(60, int(screener_cfg.get("rebalanceDays") or 5)))
    pure_rotation = bool(screener_cfg.get("pureRotation", False))
    hold_top_m = max(top_k, int(screener_cfg.get("holdTopM") or top_k))
    drift_band = float(screener_cfg.get("driftBandPct", 0.02))
    meta_map = symbol_meta or {}
    state = {"session": None, "session_count": 0, "active_pool": []}

    def wrapped_init(ctx: BacktestContext) -> None:
        ctx.params["_all_universe_symbols"] = list(ctx.symbols)
        init_fn(ctx)

    def wrapped_on_bar(ctx: BacktestContext, bar_dt: str) -> None:
        all_syms = list(ctx.symbols)
        ctx.params["_all_universe_symbols"] = all_syms
        day = bar_dt[:10]
        new_day = state["session"] != day
        need_rebalance = new_day and state["session_count"] % rebalance_days == 0
        if new_day:
            state["session"] = day
            state["session_count"] += 1

        if need_rebalance:
            ranked: list[tuple[float, str, str]] = []
            missing_st = []
            is_daily = len(bar_dt) == 10
            using_default_scorer = score_symbol_on_bar is _DEFAULT_SCORE_SYMBOL_ON_BAR
            use_fast_arrays = is_daily and using_default_scorer and hasattr(ctx, "history_arrays")
            rank_by = str(screener_cfg.get("rankBy") or "momentum_20d").lower()
            need_fields = ["close", "dt", "is_suspended", "volume"]
            if rank_by == "breakout_20d":
                need_fields.append("high")
            if rank_by == "volume_ratio" or float(screener_cfg.get("minAmountWan") or 0.0) > 0 or rank_by == "amount":
                need_fields.append("amount")
            fields_tuple = tuple(dict.fromkeys(need_fields))
            exclude_st_cn = screener_cfg.get("excludeSt", True) and ctx._broker.profile.market == "CN"
            for sym in all_syms:
                if exclude_st_cn:
                    status = meta_map.get(sym, {}).get("st_by_date", {}).get(day)
                    if status is None or pd.isna(status):
                        missing_st.append(sym)
                    elif bool(status):
                        continue
                if using_default_scorer:
                    raw_px = ctx.current_price(sym)
                    if raw_px is None or not np.isfinite(float(raw_px)) or float(raw_px) <= 0.0:
                        continue
                    if not is_daily and not _is_current_bar_tradable(ctx, sym, day):
                        continue
                    h = ctx.history_arrays(sym, 65, fields_tuple) if use_fast_arrays else ctx.session_history(sym, 65)
                    ok, sc, reason = score_symbol_on_bar(
                        h,
                        None,
                        screener_cfg,
                        bar_dt=(day if is_daily else None),
                        raw_price=float(raw_px),
                    )
                else:
                    h = ctx.session_history(sym, 65)
                    ok, sc, reason = score_symbol_on_bar(h, None, screener_cfg)
                if ok:
                    ranked.append((sc, sym, reason))
            ranked.sort(key=lambda x: x[0], reverse=True)
            held = {s for s, pos in ctx.positions.items() if pos.quantity > 1e-9}
            chosen = set(select_with_hysteresis({s: score for score, s, _ in ranked}, held, top_k, hold_top_m))
            picked = [row for row in ranked if row[1] in chosen]
            picked_syms = [x[1] for x in picked]
            state["active_pool"] = picked_syms
            ctx.params["screened_symbols"] = picked_syms

            if screener_history is not None:
                screener_history.append(
                    {
                        "date": str(bar_dt)[:10],
                        "candidates": len(all_syms),
                        "unknownStSymbols": missing_st,
                        "passed": len(ranked),
                        "selected": [{"symbol": s, "score": round(sc, 3), "reason": r} for sc, s, r in picked],
                    }
                )

            # Rotate out held positions that dropped out of Top-K
            picked_set = set(picked_syms)
            for held_sym, pos in list(ctx._broker.positions.items()):
                if pos.quantity > 1e-9 and held_sym not in picked_set:
                    ctx.close_position(held_sym, reason="选股轮动剔除离场")

            if pure_rotation and picked_syms:
                w = min(0.92 / len(picked_syms), float(screener_cfg.get("maxWeightPerStock") or 0.30))
                equity = ctx.equity
                adjustments = []
                for sc, sym, reason in picked:
                    pos = ctx.position(sym)
                    price = ctx.current_price(sym)
                    current = pos.quantity * price / equity if pos and price and equity > 0 else 0.0
                    if current <= 0 or abs(current - w) >= drift_band:
                        adjustments.append((current <= w, sym, reason))
                for _, sym, reason in sorted(adjustments):
                    ctx.order_target_percent(sym, w, reason=f"动态选股调仓 ({reason})")
                return

        active_members = set(all_syms)
        state["active_pool"] = [s for s in state["active_pool"] if s in active_members]
        ctx.params["screened_symbols"] = list(state["active_pool"])
        if not pure_rotation:
            # Expose only currently screened Top-K + held symbols to the underlying timing strategy
            held = [s for s, p in ctx._broker.positions.items() if p.quantity > 1e-9]
            active_syms = list(dict.fromkeys([*state["active_pool"], *(s for s in held if s in active_members)]))
            prev_syms = ctx.symbols
            ctx.symbols = active_syms
            try:
                on_bar_fn(ctx, bar_dt)
            finally:
                ctx.symbols = prev_syms

    return wrapped_init, wrapped_on_bar
