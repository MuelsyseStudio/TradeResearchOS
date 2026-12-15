"""示例策略 5：目标波动率趋势择时（MA200 趋势过滤 + 20日年化波动率动态调仓 + 10% 换手缓冲带）。"""

STRATEGY_NAME = "目标波动率趋势择时 (MA200 + 12% Vol)"
CARD_REFS = ["001", "053", "061"]
WARMUP_PERIOD = 200
RISK_DEFAULTS = {"maxPositionPct": 0.95}


def init(ctx):
    ctx.params.setdefault("trend_ma", 200)
    ctx.params.setdefault("vol_window", 20)
    ctx.params.setdefault("target_annual_vol", 0.12)
    ctx.params.setdefault("max_weight", 0.95)
    ctx.params.setdefault("rebalance_band", 0.10)


def on_bar(ctx, bar_dt):
    ma_n = max(20, int(ctx.params.get("trend_ma", 200)))
    vol_win = max(5, int(ctx.params.get("vol_window", 20)))
    target_vol = max(0.01, float(ctx.params.get("target_annual_vol", 0.12)))
    raw_max_w = float(ctx.params.get("max_weight", 0.95))
    max_w = raw_max_w if len(ctx.symbols) == 1 else ctx.equal_slot_weight(raw_max_w)
    rebal_band = max(0.0, float(ctx.params.get("rebalance_band", 0.10)))
    min_bars = max(ma_n, vol_win + 2)
    np_mod = ctx.ind.np

    for sym in ctx.symbols:
        hist = ctx.history(sym, min_bars + 5)
        if hist is None or len(hist) < min_bars:
            continue
        closes = hist["close"].to_numpy(dtype=float)
        cur_c = float(closes[-1])
        cur_ma = float(ctx.ind.sma(closes, ma_n)[-1])
        if not np_mod.isfinite(cur_c) or not np_mod.isfinite(cur_ma) or cur_c <= 0:
            continue

        pos = ctx.position(sym)
        if cur_c <= cur_ma:
            if pos is not None and pos.quantity > 0:
                ctx.close_position(sym, reason=f"收盘跌破 MA{ma_n} 趋势离场")
            continue

        recent = closes[-(vol_win + 1):]
        if len(recent) < vol_win + 1 or np_mod.any(recent[:-1] <= 0):
            continue
        rets = np_mod.diff(recent) / recent[:-1]
        daily_vol = float(np_mod.std(rets, ddof=1)) if len(rets) > 1 else 0.0
        ann_vol = daily_vol * float(np_mod.sqrt(252.0))
        if not np_mod.isfinite(ann_vol) or ann_vol <= 1e-6:
            target_w = max_w
        else:
            target_w = min(max_w, target_vol / ann_vol)

        eq = float(ctx.equity)
        cur_w = 0.0
        if pos is not None and pos.quantity > 0 and eq > 0:
            px = ctx.current_price(sym) or cur_c
            cur_w = (pos.quantity * float(px)) / eq

        if cur_w <= 1e-4 or abs(target_w - cur_w) >= rebal_band:
            ctx.order_target_percent(
                sym,
                target_w,
                reason=f"站上MA{ma_n} · 年化波动{ann_vol * 100:.1f}% → 目标仓位{target_w * 100:.0f}%",
            )
