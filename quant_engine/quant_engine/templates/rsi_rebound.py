"""RSI 超卖反弹（带趋势止损保护，防止单边熊市深套）。"""

STRATEGY_NAME = "RSI 超卖反弹 (带止损/趋势退出)"
CARD_REFS = ["054", "055"]


def init(ctx):
    ctx.params.setdefault("rsi_period", 14)
    ctx.params.setdefault("oversold", 30.0)
    ctx.params.setdefault("overbought", 72.0)
    ctx.params.setdefault("trend_ma", 60)
    ctx.params.setdefault("stop_loss_pct", 0.08)
    ctx.params.setdefault("trend_exit", True)


def on_bar(ctx, bar_dt):
    p = int(ctx.params.get("rsi_period", 14))
    oversold = float(ctx.params.get("oversold", 30.0))
    overbought = float(ctx.params.get("overbought", 72.0))
    trend_ma = int(ctx.params.get("trend_ma", 60))
    stop_loss_pct = float(ctx.params.get("stop_loss_pct", 0.08) or 0.0)
    trend_exit = bool(ctx.params.get("trend_exit", True))
    per_weight = ctx.equal_slot_weight(float(ctx.params.get("weight", 0.45)))
    min_bars = max(trend_ma, p) + 2
    if (
        stop_loss_pct <= 0.0
        and not trend_exit
        and hasattr(ctx, "causal_rsi_signals")
        and len(ctx.symbols) >= 16
    ):
        sigs = ctx.causal_rsi_signals(p, oversold, overbought, min_bars)
        if sigs is not None:
            for sym, direction, cur_rsi in sigs:
                if direction > 0:
                    ctx.order_target_percent(sym, per_weight, reason=f"RSI({p})={cur_rsi:.1f} <= {oversold} 超跌吸筹")
                else:
                    ctx.close_position(sym, reason=f"RSI({p})={cur_rsi:.1f} >= {overbought} 获利了结")
            return

    use_fast = hasattr(ctx, "causal_indicator_at")

    for sym in ctx.symbols:
        pos = ctx.position(sym)
        if use_fast:
            stop, cur_rsi, _ = ctx.causal_indicator_at(sym, "RSI", p, min_bars=min_bars)
            if stop < min_bars or cur_rsi != cur_rsi:
                continue
            cur_close = None
            cur_ma = None
            if trend_exit and trend_ma > 0:
                _, cur_close, _ = ctx.causal_indicator_at(sym, "CLOSE", 0, min_bars=min_bars)
                _, cur_ma, _ = ctx.causal_indicator_at(sym, "MA", trend_ma, min_bars=min_bars)
        else:
            hist = ctx.history(sym, max(trend_ma, p) + 10)
            if hist is None or len(hist) < min_bars:
                continue
            closes = hist["close"].to_numpy()
            rsi_arr = ctx.ind.rsi(closes, p)
            cur_rsi = float(rsi_arr[-1])
            if cur_rsi != cur_rsi:
                continue
            cur_close = float(closes[-1])
            cur_ma = float(ctx.ind.sma(closes, trend_ma)[-1]) if (trend_exit and trend_ma > 0) else None

        if pos is None or pos.quantity <= 0:
            if cur_rsi <= oversold:
                ctx.order_target_percent(sym, per_weight, reason=f"RSI({p})={cur_rsi:.1f} <= {oversold} 超跌吸筹")
        else:
            if stop_loss_pct > 0.0 and pos.avg_cost > 0:
                raw_px = ctx.current_price(sym)
                if raw_px is not None and raw_px <= pos.avg_cost * (1.0 - stop_loss_pct):
                    ctx.close_position(sym, reason=f"触发 {stop_loss_pct * 100:.1f}% 硬止损离场")
                    continue
            if cur_rsi >= overbought:
                ctx.close_position(sym, reason=f"RSI({p})={cur_rsi:.1f} >= {overbought} 获利了结")
            elif (
                trend_exit
                and trend_ma > 0
                and cur_close is not None
                and cur_ma is not None
                and cur_ma == cur_ma
                and cur_close < cur_ma
            ):
                ctx.close_position(sym, reason=f"跌破 MA{trend_ma} 趋势止损离场")
