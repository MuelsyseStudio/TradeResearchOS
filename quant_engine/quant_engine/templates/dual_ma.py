"""示例策略 1：双均线趋势跟踪（支持 A股 / 美股 / 港股 / 全球期货全市场通用）。"""

STRATEGY_NAME = "双均线趋势跟踪 (MA5/MA20)"
CARD_REFS = ["053", "062"]


def init(ctx):
    ctx.params.setdefault("fast", 5)
    ctx.params.setdefault("slow", 20)
    ctx.params.setdefault("weight", 0.45)


def on_bar(ctx, bar_dt):
    fast = int(ctx.params.get("fast", 5))
    slow = int(ctx.params.get("slow", 20))
    per_weight = ctx.equal_slot_weight(float(ctx.params.get("weight", 0.45)))
    min_bars = slow + 2
    if hasattr(ctx, "causal_dual_ma_signals") and len(ctx.symbols) >= 16:
        sigs = ctx.causal_dual_ma_signals(fast, slow, min_bars)
        if sigs is not None:
            for sym, direction in sigs:
                if direction > 0:
                    ctx.order_target_percent(sym, per_weight, reason=f"MA{fast} 上穿 MA{slow} 金叉开仓")
                else:
                    ctx.close_position(sym, reason=f"MA{fast} 下穿 MA{slow} 死叉离场")
            return

    use_fast = hasattr(ctx, "causal_indicator_at")

    for sym in ctx.symbols:
        pos = ctx.position(sym)
        if use_fast:
            stop, f1, f0 = ctx.causal_indicator_at(sym, "MA", fast, min_bars=min_bars)
            if stop < min_bars:
                continue
            _, s1, s0 = ctx.causal_indicator_at(sym, "MA", slow, min_bars=min_bars)
            if f0 != f0 or f1 != f1 or s0 != s0 or s1 != s1:
                continue
            if f0 <= s0 and f1 > s1 and (pos is None or pos.quantity <= 0):
                ctx.order_target_percent(sym, per_weight, reason=f"MA{fast} 上穿 MA{slow} 金叉开仓")
            elif f0 >= s0 and f1 < s1 and pos is not None and pos.quantity > 0:
                ctx.close_position(sym, reason=f"MA{fast} 下穿 MA{slow} 死叉离场")
            continue

        hist = ctx.history(sym, slow + 5)
        if hist is None or len(hist) < min_bars:
            continue
        closes = hist["close"].to_numpy()
        ma_fast = ctx.ind.sma(closes, fast)
        ma_slow = ctx.ind.sma(closes, slow)

        if ctx.ind.crossover(ma_fast, ma_slow) and (pos is None or pos.quantity <= 0):
            ctx.order_target_percent(sym, per_weight, reason=f"MA{fast} 上穿 MA{slow} 金叉开仓")
        elif ctx.ind.crossunder(ma_fast, ma_slow) and pos is not None and pos.quantity > 0:
            ctx.close_position(sym, reason=f"MA{fast} 下穿 MA{slow} 死叉离场")
