---
name: quant-workbench
description: 三库工作台自研 quant_engine 量化策略开发技能。涵盖策略 SDK 契约、事件驱动与横截面轮动范式、风控检查链（单日亏损熔断、行业集中度、交易所监管异动红线、情绪周期控仓）、调仓容忍带、零未来函数与 AST 安全沙箱。当需要在三库工作台编写、转译或调试 Python 量化策略、配置回测风控或运行 Walk-Forward 优化时使用。
---

# Quant Workbench — 三库工作台量化策略开发技能

本 Skill 定义了三库工作台自研量化引擎 `quant_engine` 的标准策略开发规范，采用**渐进式按需披露**架构：先按下方路由表识别策略类型与市场，再读取对应的 `references/` 规范文档和 `assets/strategy-template.py` 模板。

## 1. 任务路由表（按需加载）

| 场景 / 策略类型 | 必读参考文档 | 关键关注点 |
| --- | --- | --- |
| 所有策略（必读基础） | [references/context-api.md](references/context-api.md) | `init`/`on_bar` 契约、`ctx.history`、`ctx.ind`、订单 API、`WARMUP_PERIOD` |
| 单标的趋势 / 均线 / 突破 / 均值回归 | [references/strategy-patterns.md](references/strategy-patterns.md) | 趋势跟踪与双轨止损、均值回归防接飞刀模板 |
| 多标的横截面轮动 / 行业轮动 / 选股打分 | [references/strategy-patterns.md](references/strategy-patterns.md) | 同步评估、停牌/NaN 跳过、先卖后买、`rebalance_tolerance` 防碎单 |
| 风控配置 / A股规则 / 监管异动红线 / 情绪周期 / 防未来函数 | [references/risk-and-pit.md](references/risk-and-pit.md) | `max_daily_loss_pct`、`max_sector_pct`、T+1、涨跌停、PIT 零未来函数 |
| 严格留出集 / 策略迭代台账 / 过拟合停止规则 / AST 校验 | [references/iteration-ledger.md](references/iteration-ledger.md) | `endDate < holdoutStartDate`、策略家族 ID、最多 8 轮 / 连 2 轮无改善即停、负知识沉淀 |
| 快速生成代码骨架 | [assets/strategy-template.py](assets/strategy-template.py) | 标准模块常量与安全注释模板 |

## 2. 铁律与红线

1. **AST 安全沙箱红线**：严禁导入 `os`, `sys`, `subprocess`, `shutil`, `socket`, `ctypes`, `multiprocessing`, `requests`, `urllib`, `http`, `webbrowser`；严禁调用 `eval`, `exec`, `compile`, `__import__`, `open`, `input`。全局已注入 `np`, `pd`, `math`, `ind`，无需额外导入。
2. **零未来函数（Zero Lookahead）**：`ctx.history(sym, count)` 严格截断至 `<= bar_dt`。策略只能使用末尾 `[-1]` / `[-2]` 历史值判定信号，严禁使用未来切片、全局均值或未截断数据；撮合默认 `next_open`（次日开盘成交）。
3. **显式声明预热期**：模块级定义 `WARMUP_PERIOD = <最小指标窗口>`，并在 `on_bar` 内额外检查 `len(df) < warmup` 及 `np.isnan(...)`，避免前 N 根 Bar 误触发。
4. **方法论溯源**：必须定义模块级 `STRATEGY_NAME = "..."` 与 `CARD_REFS = ["001", ...]`，清晰标注逻辑对应的方法论卡号与失效退出条件。

## 3. 标准开发工作流

1. **明确主轴**：确认目标市场（`CN` / `US` / `HK` / `FUT`）、策略范式（趋势 / 横截面 / 均值回归）与对应方法论卡号。
2. **校验数据前提**：确认所需 K 线周期与预热长度；横截面策略必须处理停牌、缺失值与新股上市初期数据不足。
3. **编写策略主体**：以 `assets/strategy-template.py` 为骨架，使用 `ctx.ind` 计算指标，使用 `ctx.order_target_percent` 或 `ctx.close_position` 下单。
4. **绑定风控层**：将硬止损、2N 海龟移动止损、单日最大亏损熔断、行业集中度上限、交易所监管异动红线与情绪周期控仓交给 `RiskConfig`，策略内只保留逻辑失效退出。
5. **样本外验证**：通过 Walk-Forward 滚动验证 + 最小成交笔数过滤（`minTrades`）检验稳健性，禁止仅凭单段历史网格最优参数上线。
