# Quant Workbench Context & Indicator API 参考

本文件描述 `quant_engine` 策略脚本在 AST 安全沙箱中可直接使用的全部上下文接口、内置指标函数与模块约定。

## 1. 必选模块级声明

```python
STRATEGY_NAME = "策略中文名称"
CARD_REFS = ["053", "112"]  # 对应方法论卡片 3 位编号，可为空列表
WARMUP_PERIOD = 25          # 最小预热 Bar 数量（引擎据此保护指标未就绪阶段）
```

## 2. 生命周期回调

- `def init(ctx):` — 回测开始前调用一次，用于从 `ctx.params` 读取参数并初始化 `ctx.state`。
- `def on_bar(ctx, bar_dt):` — 每根 K 线收盘时触发一次，`bar_dt` 为当前时间字符串（如 `"2025-06-03"`）。

## 3. `ctx` 上下文接口

| 属性 / 方法 | 返回类型 | 说明 |
| --- | --- | --- |
| `ctx.symbols` | `list[str]` | 当前回测股票池（若启用动态选股或历史指数成分，则为当日可见入选标的） |
| `ctx.params` | `dict` | 运行时外部传入的参数字典，优先用 `ctx.params.get("key", default)` |
| `ctx.state` | `dict` | 策略私有状态存储字典（记录入场日期、冷却期、峰值、轮动计数等） |
| `ctx.current_dt` | `str` | 当前交易日/分钟时间字符串（与 `on_bar(ctx, bar_dt)` 的 `bar_dt` 参数一致） |
| `ctx.cash` | `float` | 当前可用现金 |
| `ctx.equity` | `float` | 当前总权益（现金 + 应收 + 持仓市值） |
| `ctx.positions` | `dict[str, Position]` | 当前全部非零持仓字典映射；动态池调仓清仓时务必遍历 `list(ctx.positions.keys())` |
| `ctx.position(sym)` | `Position \| None` | 单个持仓对象，含 `.quantity`、`.avg_cost`、`.sellable_qty`、`.locked_qty`、`.highest_price`、`.entry_dt` |
| `ctx.current_price(sym)` | `float \| None` | 当前可见标的的未复权最新成交参考价（用于真实价位风控/止损比较） |
| `ctx.bar_count(sym)` | `int` | 截至 `current_dt` 该标的严格因果可见的原生 K 线根数 |
| `ctx.history(sym, count=60, freq=None, fields=None)` | `pd.DataFrame` | 严格截断至 `<= current_dt` 的复权信号行情表，默认列含 `open, high, low, close, volume, amount`；可选 `freq`（`1d/1m/5m/15m/30m/60m/4h`）与 `fields` 裁剪列；无数据时返回空 DataFrame |
| `ctx.history_arrays(sym, count=60, fields=("close",))` | `dict[str, np.ndarray]` | 原生周期零拷贝只读 NumPy 切片视图（热路径高频循环加速，避免逐日构造 DataFrame） |
| `ctx.session_history(sym, count)` | `pd.DataFrame` | 分钟频下仅汇总已完整收盘交易日的日频数据（避免盘中日线未来函数）；日频下等价于 `ctx.history(sym, count)` |
| `ctx.causal_indicator_at(sym, kind, period=20, min_bars=1)` | `tuple[int, float, float]` | O(1) 严格因果前缀指标查询，返回 `(bar_count, cur_val, prev_val)`，支持 `CLOSE/MA/SMA/EMA/RSI/BIAS/MACD_*/BOLL_*/VOL_RATIO/PCT_CHG` |
| `ctx.order_target_percent(sym, target_pct, reason="")` | `None` | 按目标权益占比下单（`0.0` 表示清仓；受 `RiskConfig` 与 `rebalance_tolerance` 约束） |
| `ctx.order_shares(sym, shares, reason="")` | `None` | 正数买入、负数卖出。沪深主板和创业板按 100 股整手申报，科创板单笔至少 200 股，可按 1 股递增。卖清时可一次申报剩余零股。 |
| `ctx.close_position(sym, reason="")` | `None` | 一键清仓指定标的 |
| `ctx.log(msg)` | `None` | 写入策略运行日志（将展示在回测日志流中） |

## 4. 内置技术指标 (`ctx.ind` / 全局 `ind`)

所有函数输入为 `numpy.ndarray` 或 `list[float]`，返回同长度 `np.ndarray`（前段未就绪值为 `np.nan`，使用前必须检查 `np.isnan(...)`）：

- `ind.sma(close, n)` — 简单移动平均
- `ind.ema(close, n)` — 指数移动平均
- `ind.boll(close, n=20, k=2.0)` — 返回 `(mid, upper, lower)`
- `ind.macd(close, fast=12, slow=26, signal=9)` — 返回 `(dif, dea, hist)`
- `ind.rsi(close, n=14)` — 相对强弱指标（0–100）
- `ind.kdj(high, low, close, n=9)` — 返回 `(k, d, j)`
- `ind.atr(high, low, close, n=14)` — 平均真实波幅（海龟 2N 止损核心）
- `ind.bias(close, n=20)` — 乖离率百分比 `(close - ma) / ma * 100`
- `ind.highest(arr, n)` / `ind.lowest(arr, n)` — 滚动最高/最低值
- `ind.crossover(a, b)` / `ind.crossunder(a, b)` — 返回布尔值，判断最近一根 Bar 是否发生上穿/下穿

## 5. 全局已注入模块

沙箱全局默认提供 `np`（NumPy）、`pd`（Pandas）、`math`、`ind`，**严禁**写任何文件系统、网络或系统进程相关 `import`。
