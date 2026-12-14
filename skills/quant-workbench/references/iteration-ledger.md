# Quant Workbench 严格留出集迭代台账与静态防穿越规范

本规范约束策略研发从初稿到样本外验证的全过程纪律，防止多轮调参把留出集消耗为“隐性训练集”，并明确静态 AST 校验与负知识沉淀标准。

## 1. 严格留出集纪律（Holdout Discipline）

1. **开发窗硬边界**：每条策略家族（`strategyFamilyId`）在启动研发前必须锁定不可变的留出集起始日 `holdoutStartDate`。所有开发、特征筛选、参数网格与 Walk-Forward 滚动调参必须严格满足 `endDate < holdoutStartDate`。
2. **远期标签截尾**：涉及前向收益标签（如 `forwardDays = 5` / `20` 的因子 IC 或分层检验）时，必须剔除收益观测终点跨过 `holdoutStartDate` 的样本行，确保任何留出期价格变化不泄漏至开发评分。
3. **唯一终审解封史**：留出集仅允许在开发窗完全冻结后执行一次最终检验（`final_unseal`），并在台账中永久记录解封时间、代码指纹、参数快照与输入快照哈希；若解封后未达标，不得在同一留出集上反复微调重测，须更换新策略家族假设或重新划定未来样本外观察期。

服务端在终审回测入队前原子占用该家族的唯一名额，将 `reservationToken`、运行编号、`strategyDigest`、`paramsDigest`、`specDigest` 与输入库版本 `inputVersion` 绑定。占用即冻结开发，失败或取消也消耗名额。登记终审时核对预留记录、归档规格、快照和结果，仅接受该次成功运行。

## 2. 策略家族台账与迭代上限

每轮实验归属于固定 `strategyFamilyId`（同一底层逻辑假设与标的域的演化链），台账记录须包含：
- `strategyFamilyId`、`roundNo`（从 1 递增）、`parentRoundId`
- 本轮明确假设（仅改单一主变量或有经济含义的一组联动参数）
- 开发窗日期范围（校验 `endDate < holdoutStartDate`）、输入数据快照标识、代码摘要
- 核心验证指标（开发窗/WFO OOS 收益、夏普、最大回撤、最小成交笔数 `minTrades`、换手与成本）
- 判定结论（`improved` / `flat` / `regressed` / `rejected_invalid`）

**硬性停止规则**：
1. **单家族上限 8 轮**：同一 `strategyFamilyId` 累计有效调优轮次最多 **8 轮**；满 8 轮仍未满足上线阈值时强制停止迭代，转入假设重构或归档放弃。
2. **连 2 轮无改善即停**：连续 **2 轮**相对当前家族最优 OOS 基准无实质改善（或仅以显著降低成交笔数、放大回撤换取虚高夏普）时，必须停止继续微调参数，先复盘失效根因再决定是否终止该家族。

## 3. 负知识沉淀（Negative Knowledge Capture）

失败与被拒绝的轮次是防止后续重复踩坑的核心资产，台账不得删除失败记录，须结构化留存：
- **失效原因分类**：样本过少（未过 `minTrades`）、成本敏感（加滑点/佣金即失效）、单时期依赖（仅靠极端单段行情贡献）、参数孤岛（邻域参数表现骤降）、逻辑与市场微观规则冲突（如 A 股 T+1/涨跌停导致信号不可成交）。
- **排除参数区与被证伪假设**：明确写出“哪类信号/参数区间在何种市场状态下已证伪”，供后续轮次与新家族启动前检索避坑。

## 4. 静态 AST 校验与前视边界期望

所有 AI 生成或手工修改的 Python 策略代码在进入回测前，均须通过 `python -m quant_engine validate-strategy` 静态 AST 校验（生成链路最多允许 **1 次**带精确诊断信息的自动自修复，修复后仍不通过则硬阻断，绝不带错执行）：

| 检查项 | 合规写法（应放行） | 违规写法（必须拦截） |
| --- | --- | --- |
| 历史窗口访问 | 基于引擎已按 `<= bar_dt` 截断的 `df = ctx.history(sym, n)` 读取 `df["close"].iloc[-1]`、`df["high"].max()`、`df["close"].rolling(20).mean().iloc[-1]` | 使用负偏移 `shift(-1)`、`pct_change(-5)`、在 `init()` 中预计算全区间指标或直接访问未截断原始表 |
| 安全沙箱边界 | 仅使用全局注入的 `np`、`pd`、`math`、`ind` 与 `ctx` API | 导入 `os`/`sys`/`subprocess`/`requests`/`socket`/`ctypes` 或调用 `eval`/`exec`/`open`/`__import__` |
| 入口与预热契约 | 定义 `STRATEGY_NAME`、`CARD_REFS`、`WARMUP_PERIOD` 及 `init(ctx)` / `on_bar(ctx, bar_dt)`，且在 `on_bar` 内校验长度与 `NaN` | 缺少 `on_bar`、无长度防护导致越界或跳过 `NaN` 直接下单 |
