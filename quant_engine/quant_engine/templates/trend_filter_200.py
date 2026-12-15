"""示例策略 4：200日均线趋势过滤（低换手长周期顺势持有，跌破年线空仓避险）。"""

STRATEGY_NAME = "200日均线趋势过滤"
CARD_REFS = ["053", "062"]
WARMUP_PERIOD = 200
RISK_DEFAULTS = {"maxPositionPct": 0.95}


def init(ctx):
    ctx.params.setdefault("trend_ma", 200)
    ctx.params.setdefault("weight", 0.95)


def on_bar(ctx, bar_dt):
    ma_n = max(5, int(ctx.params.get("trend_ma", 200)))
    raw_weight = float(ctx.params.get("weight", 0.95))
    target_w = raw_weight if len(ctx.symbols) == 1 else ctx.equal_slot_weight(raw_weight)
    min_bars = ma_n + 1
    use_fast = hasattr(ctx, "causal_indicator_at")

    for sym in ctx.symbols:
        pos = ctx.position(sym)
        if use_fast:
            stop, cur_c, _ = ctx.causal_indicator_at(sym, "CLOSE", 0, min_bars=min_bars)
            if stop < min_bars or cur_c != cur_c:
                continue
            _, cur_ma, _ = ctx.causal_indicator_at(sym, "MA", ma_n, min_bars=min_bars)
            if cur_ma != cur_ma:
                continue
        else:
            hist = ctx.history(sym, ma_n + 5)
            if hist is None or len(hist) < min_bars:
                continue
            closes = hist["close"].to_numpy()
            cur_c = float(closes[-1])
            cur_ma = float(ctx.ind.sma(closes, ma_n)[-1])
            if cur_ma != cur_ma:
                continue

        if cur_c > cur_ma:
            if pos is None or pos.quantity <= 0:
                ctx.order_target_percent(sym, target_w, reason=f"收盘站上 MA{ma_n} 趋势多头入场")
        else:
            if pos is not None and pos.quantity > 0:
                ctx.close_position(sym, reason=f"收盘跌破 MA{ma_n} 空仓避险")
