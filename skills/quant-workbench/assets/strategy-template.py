"""三库工作台 quant_engine 标准策略模板（零未来函数 + AST 安全沙箱兼容）"""

STRATEGY_NAME = "方法论标准策略模板"
CARD_REFS = []
WARMUP_PERIOD = 25


def init(ctx):
    """初始化参数与状态（仅在回测启动前调用一次）。"""
    ctx.state["fast_period"] = int(ctx.params.get("fast_period", 5))
    ctx.state["slow_period"] = int(ctx.params.get("slow_period", 20))
    ctx.state["target_weight"] = float(ctx.params.get("target_weight", 0.30))


def on_bar(ctx, bar_dt):
    """每根 K 线收盘触发，仅使用 <= bar_dt 的历史数据生成下一根 Bar 开盘执行信号。"""
    fast_n = ctx.state["fast_period"]
    slow_n = ctx.state["slow_period"]
    need = max(WARMUP_PERIOD, slow_n + 2)

    for sym in ctx.symbols:
        df = ctx.history(sym, need)
        if df is None or len(df) < need:
            continue

        close = df["close"].to_numpy(dtype=float)
        if np.isnan(close[-1]) or close[-1] <= 0:
            continue

        ma_fast = ind.sma(close, fast_n)
        ma_slow = ind.sma(close, slow_n)
        if np.isnan(ma_fast[-1]) or np.isnan(ma_slow[-1]):
            continue

        pos = ctx.position(sym)
        is_holding = pos is not None and pos.quantity > 0

        if not is_holding and ind.crossover(ma_fast, ma_slow):
            ctx.order_target_percent(
                sym,
                ctx.state["target_weight"],
                reason=f"MA{fast_n}上穿MA{slow_n}触发趋势入场",
            )
        elif is_holding and ind.crossunder(ma_fast, ma_slow):
            ctx.close_position(
                sym,
                reason=f"MA{fast_n}下穿MA{slow_n}触发趋势退出",
            )
