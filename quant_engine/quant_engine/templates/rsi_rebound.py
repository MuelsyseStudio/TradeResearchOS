"""RSI 超卖买入、超买退出。"""

STRATEGY_NAME = "RSI 超卖反弹"
CARD_REFS = ["054", "055"]


def init(ctx):
    ctx.params.setdefault("rsi_period", 14)
    ctx.params.setdefault("oversold", 30.0)
    ctx.params.setdefault("overbought", 72.0)
    ctx.params.setdefault("trend_ma", 60)


def on_bar(ctx, bar_dt):
    p = int(ctx.params.get("rsi_period", 14))
    oversold = float(ctx.params.get("oversold", 30.0))
    overbought = float(ctx.params.get("overbought", 72.0))
    trend_ma = int(ctx.params.get("trend_ma", 60))
    per_weight = ctx.equal_slot_weight(float(ctx.params.get("weight", 0.45)))
    min_bars = max(trend_ma, p) + 2
    if hasattr(ctx, "causal_rsi_signals") and len(ctx.symbols) >= 16:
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
        else:
            hist = ctx.history(sym, max(trend_ma, p) + 10)
            if hist is None or len(hist) < min_bars:
                continue
            closes = hist["close"].to_numpy()
            rsi_arr = ctx.ind.rsi(closes, p)
            cur_rsi = float(rsi_arr[-1])

        if pos is None or pos.quantity <= 0:
            if cur_rsi <= oversold:
                ctx.order_target_percent(sym, per_weight, reason=f"RSI({p})={cur_rsi:.1f} <= {oversold} 超跌吸筹")
        else:
            if cur_rsi >= overbought:
                ctx.close_position(sym, reason=f"RSI({p})={cur_rsi:.1f} >= {overbought} 获利了结")
