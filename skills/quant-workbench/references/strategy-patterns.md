# Quant Workbench 策略范式库（Strategy Patterns）

根据策略类型选择对应范式，优先保证数据完备性检查、先卖后买顺序与可解释退出条件。

## 范式一：单标的 / 多标的独立趋势跟踪（Trend Following）

适用场景：均线多头突破、乖离过滤不追高、量能确认、2N/破位离场。

```python
STRATEGY_NAME = "趋势均线 + 不追高乖离过滤"
CARD_REFS = ["053"]
WARMUP_PERIOD = 25

def init(ctx):
    ctx.state["fast"] = int(ctx.params.get("fast", 5))
    ctx.state["slow"] = int(ctx.params.get("slow", 20))
    ctx.state["max_bias5"] = float(ctx.params.get("max_bias5", 7.0))
    ctx.state["weight"] = float(ctx.params.get("weight", 0.45))

def on_bar(ctx, bar_dt):
    fast = ctx.state["fast"]
    slow = ctx.state["slow"]
    need = max(slow, 20) + 2

    for sym in ctx.symbols:
        df = ctx.history(sym, need)
        if df is None or len(df) < need:
            continue
        close = df["close"].to_numpy(dtype=float)
        if np.isnan(close[-1]) or close[-1] <= 0:
            continue

        ma_f = ind.sma(close, fast)
        ma_s = ind.sma(close, slow)
        bias5 = ind.bias(close, 5)
        if np.isnan(ma_f[-1]) or np.isnan(ma_s[-1]) or np.isnan(bias5[-1]):
            continue

        pos = ctx.position(sym)
        held = pos is not None and pos.quantity > 0

        if not held and ind.crossover(ma_f, ma_s) and bias5[-1] <= ctx.state["max_bias5"]:
            ctx.order_target_percent(sym, ctx.state["weight"], reason=f"MA{fast}上穿MA{slow}且5日乖离{bias5[-1]:.1f}%可控")
        elif held and ind.crossunder(ma_f, ma_s):
            ctx.close_position(sym, reason=f"MA{fast}下穿MA{slow}，趋势失效离场")
```

## 范式二：横截面多标的动量/评分轮动（Cross-Sectional Rotation）

适用场景：多只候选股/ETF 定期打分，持有前 Top-K，自动跳过停牌/缺数据标的，结合缓冲排名避免高频换手。

核心纪律：
1. **统一时钟评估**：在单次 `on_bar` 内遍历全部 `ctx.symbols` 计算横截面分数，再统一决策目标权重。
2. **先清后建**：先对落选持仓调用 `ctx.close_position`，再对入选标的调用 `ctx.order_target_percent`（引擎也会优先撮合平仓卖单释放现金）。
3. **调仓周期 + 缓冲持有（Hysteresis）**：用 `(ctx.state["bar_count"] - 1) % max(1, rebalance_days) == 0` 控制换仓频率（兼顾 `rebalance_days=1` 逐日调仓与多日周期调仓）；配合风控层 `rebalance_tolerance`（如 `0.01`）屏蔽微小碎单。

```python
STRATEGY_NAME = "横截面动量轮动（带趋势过滤）"
CARD_REFS = []
WARMUP_PERIOD = 25

def init(ctx):
    ctx.state["lookback"] = int(ctx.params.get("lookback", 20))
    ctx.state["top_k"] = int(ctx.params.get("top_k", 3))
    ctx.state["rebalance_days"] = int(ctx.params.get("rebalance_days", 5))
    ctx.state["total_exposure"] = float(ctx.params.get("total_exposure", 0.90))
    ctx.state["bar_count"] = 0

def on_bar(ctx, bar_dt):
    ctx.state["bar_count"] += 1
    rebalance_days = max(1, int(ctx.state["rebalance_days"]))
    if (ctx.state["bar_count"] - 1) % rebalance_days != 0:
        return

    lookback = ctx.state["lookback"]
    scores = {}
    for sym in ctx.symbols:
        df = ctx.history(sym, lookback + 5)
        if df is None or len(df) < lookback + 1:
            continue
        close = df["close"].to_numpy(dtype=float)
        if np.isnan(close[-1]) or np.isnan(close[-lookback]) or close[-lookback] <= 0:
            continue
        ma20 = ind.sma(close, min(20, len(close)))
        if np.isnan(ma20[-1]) or close[-1] < ma20[-1]:
            continue  # 弱于均线不入选
        scores[sym] = (close[-1] - close[-lookback]) / close[-lookback]

    ranked = sorted(scores, key=scores.get, reverse=True)
    selected = set(ranked[: ctx.state["top_k"]])

    # 1. 先清理未入选持仓（遍历 ctx.positions 确保动态选股池掉出标的也被及时清仓）
    for sym in list(ctx.positions.keys()):
        if sym not in selected:
            ctx.close_position(sym, reason="横截面动量跌出前排或破趋势过滤")

    # 2. 等权分配目标仓位
    if selected:
        w = ctx.state["total_exposure"] / len(selected)
        for sym in ranked[: ctx.state["top_k"]]:
            ctx.order_target_percent(sym, w, reason=f"动量入选(score={scores[sym]*100:.1f}%)")
```

## 范式三：均值回归与波段反抽（Mean Reversion）

核心纪律：
- 必须带**大趋势过滤或波动率过滤**（如收盘高于年线/60日线或放量企稳），严禁无条件接下跌飞刀。
- 必须设置**最大持有期或硬止损退出**，防止逆势死扛。
- 禁止仅凭 RSI 单指标超卖重仓；优先用布林下轨 + RSI 企稳 + 缩量止跌组合。
