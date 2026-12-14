import { MODULE_MAP } from './uiCustomization';
import type { ActiveTab } from '../types';
import type { AppLang } from '../i18n';

type LocalizedText = readonly [zh: string, en: string];

interface Guide {
  purpose: LocalizedText;
  read: LocalizedText;
  verify: LocalizedText;
  example?: LocalizedText;
}

// Page titles come from the navigation registry so renamed modules keep the same help.
const pages = {
  dashboard: {
    purpose: ['开盘前找出今天需要处理的事项，收盘后回看最近一次复盘留下的判断。', 'Find items that need attention before the open and revisit the latest review after the close.'],
    read: ['先看盘前预检和认知卡到期提醒，再看评分轨迹。点击图表旁的「台账」可查评分依据，点击卡号可查规则原文。', 'Start with preflight and expiring cards, then read the score history. Open Ledger beside the chart for the reasoning, or a card ID for the original rule.'],
    verify: ['留意每块的日期。评分取自已登记的日度复盘，交易日没有评分时，曲线上就没有那个点。', 'Check the date on each panel. The chart includes trading sessions with a recorded review score and skips sessions without one.'],
  },
  market_temp: {
    purpose: ['比较所选市场和宽基指数的整体强弱，并查看模型如何据此约束仓位。', 'Compare market conditions for the selected market and index, then inspect the constraints on model exposure.'],
    read: ['先选市场、指数和日期，看温度 T 的价格、广度和成交分项。A 股另有短线温度 S。「大盘与仓位」列出风险上限和执行仓位。', 'Select a market, index and date. Inspect price, breadth and participation in T. A-shares also have a short-term reading S. The position view shows the risk cap and execution weight.'],
    verify: ['先核对数据口径。成分覆盖不足时页面使用价格代理，跨口径处重新计算温差和连续确认。横向比较要对齐日期与覆盖范围。', 'Check the data basis. Thin constituent coverage triggers a price proxy and a change of basis resets daily change and confirmation. Align dates and coverage before comparing indices.'],
  },
  etf_flow: {
    purpose: ['跟踪 ETF 的盘中成交和盘后申赎，查清一笔放量来自交易活跃，还是伴随份额变化。', 'Follow intraday ETF trading and end-of-day creations and redemptions to see whether heavy trading coincided with a change in shares.'],
    read: ['选中一只 ETF，看分时成交额和折溢价，再对照官方份额日期、当日份额变化以及 5 日、20 日覆盖。', 'Select an ETF and read intraday turnover and the premium or discount. Then check the official share date, share change and coverage of the 5- and 20-day windows.'],
    verify: ['二级市场成交的买卖双方可以互相换手。核实申赎要看份额，窗口缺数会影响累计值。', 'Secondary-market shares can trade between existing investors. Use share changes to check creations and redemptions, and check missing dates before using window totals.'],
  },
  watchlist: {
    purpose: ['把正在跟踪的标的放在同一张报价表里，同时保留各市场自己的交易时间和计价单位。', 'Follow securities in a single quote table while retaining each market’s trading session and currency.'],
    read: ['从「我的自选」或市场分类查找标的，查看价格、涨跌幅和更新时间。打开全屏研股可继续查分时、K 线和公司资料。', 'Find a security in My Watchlist or a market view, then check price, percentage change and update time. Open the fullscreen terminal for intraday charts, candles and company research.'],
    verify: ['跨市场比较前核对交易所、币种和开收盘时间。刚更新的本地页面也可能展示上一交易时段的行情。', 'Check the exchange, currency and session when comparing markets. A freshly updated page can still be showing the last completed session.'],
  },
  technical: {
    purpose: ['把图上的关键价位和方法论卡里的条件变成可检查的技术预警。', 'Inspect technical alerts against chart levels and the conditions recorded in methodology cards.'],
    read: ['选定标的与周期，查看支撑、压力或预警规则。若出现规则漂移提示，打开关联卡，核对触发预警时使用的条件。', 'Choose the security and timeframe and inspect its levels or alerts. If a rule has drifted, open the linked card and compare it with the conditions behind the alert.'],
    verify: ['同一标的在日线和分钟线上的价位会不同。判断触发是否有效时，把时间周期、当前价格和失效条件放在一起看。', 'Levels can differ across daily and intraday charts. Check timeframe, price and invalidation criteria together when assessing a trigger.'],
  },
  trades: {
    purpose: ['从已登记的成交还原持仓与盈亏，再追溯哪些交易和方法论卡贡献了结果。', 'Reconstruct holdings and P&L from recorded fills, then trace the trades and rules that contributed.'],
    read: ['先选实盘或模拟账户和日期范围，逐笔对齐买卖记录，再看在途持仓、月度盈亏和卡片归因。', 'Choose the real or paper account and date range. Reconcile the fills before reading open positions, monthly P&L and rule attribution.'],
    verify: ['有漏单、重复导入或卡片未关联时，先查成交明细。账户口径与平仓样本数都会影响胜率。', 'Check the fills for missing trades, duplicates and unlinked cards. Account scope and the number of closed trades both affect win rate.'],
  },
  backtest: {
    purpose: ['用历史行情检验一套明确的策略条件，并比较不同设置的回撤和收益。', 'Test explicit strategy rules on historical prices and compare returns and drawdowns across configurations.'],
    read: ['在工作区选市场、标的池、时间区间和策略参数。运行后从报告中的交易明细、净值曲线和回撤核对策略表现。', 'Choose the market, universe, date range and strategy settings. Inspect the resulting trades, equity curve and drawdown in the report.'],
    verify: ['比较两次结果前对齐撮合规则、成本、数据覆盖和基准。挑选参数所用的历史区间要和样本外验证区间分开。', 'Align fill assumptions, costs, coverage and benchmark before comparing runs. Keep the period used to select parameters separate from out-of-sample evaluation.'],
  },
  intel: {
    purpose: ['把订阅信源或本地材料整理成可追溯的候选条目，供复盘或三库收录使用。', 'Turn subscribed sources and local materials into traceable candidates for a review or one of the research libraries.'],
    read: ['选择信源与提取方式，在候选收件箱查看原文、摘要和目标库。需要入库时逐项核对差异，再确认合并。', 'Choose the source and extraction mode. Inspect the original, summary and destination in the candidate inbox. Review the diff before confirming a merge.'],
    verify: ['事件发生、材料发布和采集入库可能是三个时间。回看历史判断时，以当时可见的原文和发布时间核验。', 'An event, its publication and its ingestion can have three different timestamps. For a historical judgment, verify what the original source disclosed by that time.'],
  },
  methodology: {
    purpose: ['查一条研究或交易规则在什么条件下适用，以及历次复盘怎样校准了它。', 'Check where a research or trading rule applies and how earlier reviews have calibrated it.'],
    read: ['按卡号或关键词找到规则，依次读适用条件、例外、关联冲突与复盘记录。两张卡结论相反时，到冲突矩阵查各自前提。', 'Find a rule by ID or keyword. Read its conditions, exceptions, linked conflicts and review history. Use the conflict matrix to compare the premises of opposing rules.'],
    verify: ['引用一张卡时核对版本、状态和适用市场。可信度记录的是该规则的校准情况，交易胜率另从成交样本统计。', 'Check version, status and market before citing a card. Credibility records rule calibration. Trade win rate comes from a separate sample of fills.'],
  },
  cognition: {
    purpose: ['沿着行业事实、产业含义和标的映射，追查一条投资判断是怎样形成的。', 'Trace an investment thesis from industry facts through their implications to the securities concerned.'],
    read: ['选专题或认知卡，从来源和证据等级读起，再看产业链环节、受影响的公司及后续验证条件。', 'Select a topic or card. Start with sources and evidence grades, then inspect the supply-chain link, exposed companies and conditions to verify next.'],
    verify: ['分别核对事实日期、预测期和映射依据。一条行业事实要经过业务敞口和兑现时间的验证，才能用于具体公司。', 'Check the observation date, forecast horizon and basis for the company mapping. Verify business exposure and timing before applying an industry fact to a company.'],
  },
  ledger: {
    purpose: ['保存每次复盘或标的研判在当时的理由，并在后续交易日检验它。', 'Preserve the reasoning available at the time of each review or thesis, then test it in later sessions.'],
    read: ['用日期找日度复盘，用标的或编号找单项研判。先看原始结论与观察锚，再沿跟踪记录查看成立、证伪和待验证项。', 'Find a daily review by date or an individual thesis by security or ID. Read the original thesis and checkpoints before inspecting follow-ups and unresolved items.'],
    verify: ['记录日、评分面向的交易日、后续跟踪日可能不同。复核当时是否判断合理，要先对齐证据可见时间。', 'The review date, target session and follow-up date can differ. Match evidence availability to the decision time when evaluating the original judgment.'],
  },
  maintenance: {
    purpose: ['集中检查三库结构、推送任务和备份，定位资料或任务出了什么问题。', 'Inspect library integrity, scheduled dispatches and backups to locate data or job issues.'],
    read: ['从质检结果打开对应条目，看受影响的文件或引用。推送查执行记录，备份查生成时间和对应工作空间。', 'Open an audit finding to see the affected file or reference. Use job records for dispatches and timestamps and workspace names for backups.'],
    verify: ['任务已排期、执行成功、消息已送达各有自己的证据。回滚会改变工作空间数据，先核对快照时间和对象。', 'Scheduling, execution and delivery each have their own evidence. Before a rollback, check the snapshot time and workspace it will affect.'],
  },
  st_watch: {
    purpose: ['盘中从板块下钻到成分股，把分时走势和五档盘口放在一起观察。', 'Follow live sector moves down to individual names and inspect intraday action beside market depth.'],
    read: ['先选板块或股票池，再点一只股票，核对联动图表的代码。结合分时、成交与盘口，看板块走强时个股是否同步。', 'Choose a sector or stock pool, then select a name and check the symbol on the linked chart. Compare its price, trading and order book with the sector move.'],
    verify: ['盘口记录的是采样时可见挂单，可能撤回。判断承接还需看后续实际成交和更新时间。', 'Displayed orders reflect a snapshot and can be cancelled. Check subsequent trades and quote timestamps when assessing buying support.'],
  },
  st_ladder: {
    purpose: ['追踪 A 股涨停接力中，哪些高度有股票晋级，哪些梯队出现了断层。', 'Track which A-share limit-up tiers advanced and where gaps appeared in the streak ladder.'],
    read: ['从首板、二板往上看各梯队的晋级和断板，再结合炸板、竞价以及赚钱效应核对当日接力环境。', 'Read from first boards upwards and examine promotions and broken streaks by tier. Check limit breaks, auctions and profit feedback for context.'],
    verify: ['晋级率要看上一个交易日对应梯队有几只。高位若只有一两只股票，单只晋级就会大幅改变比例。', 'Check how many names were in the relevant tier on the prior session. One promotion can move the rate sharply in a small upper tier.'],
  },
  st_clouds: {
    purpose: ['从图块面积看成交或封单集中在哪里，从颜色看对应涨跌。', 'Read tile area for concentration of turnover or seal orders and use the legend to interpret colour.'],
    read: ['先看所选云图和图例。成交云图以成交额衡量大小，情绪封单云图按涨停封单观察题材和个股。点入图块看明细。', 'Check the selected map and its legend first. The turnover view sizes by trading value. The seal-order view groups limit-up orders by theme and stock. Open a tile for details.'],
    verify: ['大图块可来自放量下跌。封单快照也可能随撤单变化，核对方向、金额和采样时间后再解释。', 'Heavy selling can produce a large tile too. Seal-order snapshots can change after cancellations, so check direction, amount and timestamp.'],
  },
  st_anomaly: {
    purpose: ['在异动扫描中找到相对基准偏离较大、需要核查公告的 A 股。', 'Use the deviation scan to find A-shares whose moves warrant a review of exchange announcements.'],
    read: ['选择扫描状态，打开标的核对基准、累计区间、偏离值和距阈值的距离，再查看是否有相关公告。', 'Filter by scan status. Check the benchmark, lookback, deviation and distance to the threshold for each name, then look for relevant notices.'],
    verify: ['扫描是按页面口径计算的预警。是否被监管重点监控或停牌，以对应交易所或公司的正式公告为准。', 'The scan applies the rules shown on the page. Confirm formal monitoring or suspension against the relevant exchange or company notice.'],
  },
  st_themes: {
    purpose: ['把短期领涨与较长周期的板块表现放在一起，区分新近转强与持续领先的题材。', 'Compare recent leadership with longer-term sector performance to distinguish new strength from sustained leadership.'],
    read: ['四象限先读横纵轴及各自窗口，再点板块看成分。在区间复盘中，先选起止日，再解释该区间的涨幅排名。', 'Read both axes and their lookbacks before selecting a sector for its constituents. Set the start and end dates before interpreting a range ranking.'],
    verify: ['区间、市场和成分范围会影响排名。比较两个题材前先对齐这三项，并查龙头与其余成分是否同步。', 'Rankings depend on the dates, market and constituent universe. Align all three and check whether leaders and the rest of the sector moved together.'],
  },
  st_lhb: {
    purpose: ['查看公开龙虎榜披露了哪些标的和席位交易，并追踪上榜原因。', 'Inspect publicly disclosed Dragon-Tiger List entries, the seats involved and the reasons for listing.'],
    read: ['选披露日期和单日或三日榜，先看上榜原因，再看买入额、卖出额与净额，结合标的走势理解。', 'Select the disclosure date and the one- or three-day list. Read the listing reason before comparing purchases, sales and net amounts with the stock chart.'],
    verify: ['榜单仅覆盖符合披露条件的席位和交易。三日榜有自己的统计区间，与单日榜重叠时直接相加会重复。', 'Coverage is limited to the disclosed seats and qualifying trades. A three-day entry can overlap a daily entry, so adding them can double count.'],
  },
} satisfies Record<ActiveTab, Guide>;

const sections = {
  shadowObservation: {
    title: ['影子盘观察', 'Shadow Portfolio Observations'],
    purpose: ['查看北京时间工作日 19:30 收盘登记中的政策候选、高低温提醒和两套模拟账。数据日期与冻结时间列在区块上方。', 'Read the policy candidates, temperature alerts and two simulated accounts recorded by the weekday 19:30 Beijing close register. The panel identifies its data date and freeze time.'],
    read: ['先看候选是否仍在等确认，再比较沪深 300 ETF 两套账。正式基准参考、已持额外仓与下一开盘待单分行读取；模拟成交与转入基准仓分别登记。', 'Check whether the candidate is awaiting confirmation. Compare the two CSI 300 ETF accounts across separate rows for the official base, held overlay and pending next-open orders. Fills and transfers to the base are recorded separately.'],
    verify: ['两账各用确认 B，额外仓位上限均为 5 个净值百分点。指定历史日只查该日登记；首次实际登记前，最新视图展示带冻结标识的周末预案。', 'Each account uses confirmation B and a five-percentage-point overlay limit. Historical lookup reads the exact selected date. Before the first capture, the latest view shows the labelled frozen weekend plan.'],
  },
  dailyScore: {
    title: ['大盘日度评分轨迹', 'Daily Market Score Trajectory'],
    purpose: ['每个点取自《研判与复盘台账》一篇已评分的日度复盘。满分 10 分，反映记录者对下一交易日盘面可参与度的判断。', 'Each point is a scored daily review from the ledger. The score is out of 10 and expresses the reviewer’s assessment of tradability for the following session.'],
    read: ['以 5 分为中性参照，复盘结合成交、涨跌家数、涨跌停和主线承接评估内部结构，再按已知外部事件调整。每天加减多少可在原文「评分」段核对。', 'Using 5 as a neutral reference, the review weighs turnover, breadth, limit moves and leadership, then adjusts for known external events. Check the score section of the source review for the actual adjustments.'],
    verify: ['曲线日期是复盘日。图下「最新复盘」的跟踪锚按其标注日期读取。行情温度另按 0–100 分计算，仓位另在「大盘与仓位」查看。', 'The chart uses review dates. Read the latest follow-up notes against their own displayed date. Market temperature has a separate 0–100 scale. Position sizing is available in the index and position view.'],
    example: ['2026 年 10 月 23 日的深 V 反转，内部结构 7.2 分，外部事件调低 0.9 分，得到 6.3/10。它面向 10 月 26 日的交易。', 'For the V-shaped reversal on 23 Oct 2026, the review recorded 7.2 internally and deducted 0.9 for external events. The resulting 6.3/10 applied to the 26 Oct session.'],
  },
  preflight: {
    title: ['盘前预检与待办', 'Pre-Market Preflight'],
    purpose: ['当日有止损、假设验证或跟踪事项要处理时，从这张清单找到对应记录。', 'Find the underlying records when a stop, thesis checkpoint or follow-up needs attention.'],
    read: ['先看日期和高优项，再打开事项查看标的、触发原因及关联记录。把原先约定的条件与最近可用的数据逐项核对。', 'Start with the date and high-priority items. Open an item for its security, trigger and linked record, then compare the original condition with the latest available data.'],
    verify: ['清单里的触发项需要复核。交易执行及处置结果分别通过成交记录和台账跟踪。', 'A flagged item calls for review. Use fills to verify execution and the ledger to track the outcome.'],
  },
  freshness: {
    title: ['认知卡保鲜期巡检', 'Knowledge Freshness Patrol'],
    purpose: ['找出已到复核时间的行业认知，防止继续引用已经变化的事实。', 'Identify industry cards due for a source review before reusing their claims.'],
    read: ['核对巡检基准日，点击卡号查看证据等级、上次更新和来源。用新一期公告或原始数据复核关键事实。', 'Check the patrol date. Open a card for its evidence grade, last update and sources. Verify the key facts against a newer original disclosure or dataset.'],
    verify: ['到期表示需要复核。结论是否失效，仍取决于新证据和卡片列出的条件。', 'Expiry marks a review date. Whether the conclusion still holds depends on new evidence and the conditions recorded on the card.'],
  },
  credibility: {
    title: ['高频复盘核心卡可信度', 'High-Frequency Rule Credibility'],
    purpose: ['查看哪些方法论卡经常进入复盘，以及这些卡当前记录的可信度和状态。', 'See which rules recur in reviews and inspect their recorded credibility and status.'],
    read: ['先读复盘频次和最近日期，再点卡号查原文与校准记录。高频使用和较高可信度回答的是两个不同问题。', 'Read the review count and latest date, then open the card and its calibration history. Frequency counts references while credibility reflects its recorded assessment.'],
    verify: ['0.8 这样的可信度值不能换算成八成交易胜率。要查交易结果，请在交易账本核对关联卡和已平仓样本。', 'A credibility reading of 0.8 does not give an 80% trade win rate. Use linked cards and closed trades in the trade ledger for realised results.'],
  },
  temperatureT: {
    title: ['行情温度 T', 'Market Temperature T'],
    purpose: ['T 用 0–100 分描述所选指数及其覆盖股票的强弱。它让你看清指数、参与上涨的股票和成交是否同步。', 'T describes the selected index and its covered stocks on a 0–100 scale. Use it to see whether index price, breadth and turnover participation agree.'],
    read: ['完整口径为 T = 0.45P + 0.35B + 0.20F。P 看指数价格强度，B 看个股站上 50 日、200 日均线的比例，F 看近 5 日成交额中上涨股票所占份额，平盘按一半计。', 'With full coverage, T = 0.45P + 0.35B + 0.20F. P measures index price strength. B uses the fractions above the 50- and 200-day averages. F averages advancing turnover share over five sessions, counting half of flat turnover.'],
    verify: ['先读「历史成分」「现行名册」或「价格代理」标签。缺少有效 B/F 时 T = P。比较温差前对齐指数、日期和口径。', 'Read the historical-constituent, current-roster or price-proxy label first. When breadth and flow are unavailable, T = P. Compare readings only after aligning index, date and basis.'],
  },
  temperatureS: {
    title: ['A 股短线情绪温度 S', 'A-Share Short-Term Temperature S'],
    purpose: ['观察 A 股涨停股的隔日反馈和连板接力环境。它可以和宽基温度 T 各走各的。', 'Track next-day outcomes for prior limit-ups and the environment for board-streak trades. S can move independently of broad-market T.'],
    read: ['分别取昨日涨停股溢价、晋级反馈、涨停占比和反向跌停占比的历史分位，依次按 35%、25%、20%、20% 合成。先看是哪一项推动变化。', 'Historical percentile readings for prior limit-up premiums, promotion feedback, limit-up share and inverse limit-down share carry 35%, 25%, 20% and 20%. Inspect the component driving the move.'],
    verify: ['一并查看样本覆盖、日期和接力开关。触发独立风控时，模型可以关闭新增接力，S 本身仍保留当日读数。', 'Check coverage, date and the relay gate together. An independent risk trigger can close new relay exposure while S keeps its measured reading.'],
  },
  position: {
    title: ['每日参考仓位', 'Daily Reference Position'],
    purpose: ['把行情环境和风险预算转成模型参考仓位。仓位按组合总资金的百分比读取。', 'Translate market conditions and a risk budget into model exposure, expressed as a percentage of total portfolio capital.'],
    read: ['先看趋势底仓与短线仓，再看目标波动率、市场压力和个人回撤施加的上限。最后区分理论目标、执行仓位与已有持仓可新增的额度。', 'Read trend and short-term allocations, then the caps imposed by target volatility, market stress and personal drawdown. Distinguish theoretical target, execution weight and room above existing holdings.'],
    verify: ['默认 5 个百分点调仓缓冲带会影响执行仓位。偏离小且未突破硬上限时，模型可沿用原仓。读数时核对所选指数、账户回撤档和已有持仓。', 'The default five-percentage-point deadband affects execution weight. Small differences can leave exposure unchanged within the hard cap. Check index, account drawdown tier and current holdings.'],
  },
  temperaturePaths: {
    title: ['温度信号的历史路径', 'Historical Temperature Signal Paths'],
    purpose: ['回答某个温度条件过去出现后，所选指数在随后几个持有期走出了怎样的分布。', 'Examine the distribution of subsequent index moves after a selected temperature condition occurred.'],
    read: ['先固定指数、触发规则和持有期，再读去重样本数、收益分布与路径风险。不同持有期可能只有部分样本已经走完。', 'Fix the index, trigger and holding period, then inspect distinct events, outcome distribution and path risk. Some recent events may not have completed the longer horizons.'],
    verify: ['核对历史口径和样本量。少数急跌反弹就可能拉高均值，可结合中位数和不利路径理解结果。', 'Check data basis and sample size. A few sharp rebounds can lift a mean, so inspect the median and adverse paths as well.'],
  },
  sessionTracker: {
    title: ['今日分时追踪与同假设链', 'Intraday Thesis Tracking'],
    purpose: ['让盘前假设、盘中证据和收盘核验始终对应同一条判断。', 'Keep the pre-market thesis, intraday evidence and closing review attached to the same judgment.'],
    read: ['选择交易日，找到盘前假设，沿同一编号读盘中追加的证据，再看收盘结论是否支持原来的判断。', 'Select a session, find the pre-market thesis, follow the intraday evidence under its ID and read the closing assessment.'],
    verify: ['留意证据的可见时间。复核上午的决定时，只使用那一刻已经披露或观察到的信息。', 'Check when the evidence became available. Reconstruct a morning decision using only information already disclosed or observed at that time.'],
  },
  industryStudio: {
    title: ['产业链深度工作台', 'Industry Studio'],
    purpose: ['把一个产业专题的原图、产业链环节、供需假设和催化事件放在一起研究。', 'Study a topic’s source diagrams, supply chain, supply-and-demand assumptions and catalysts together.'],
    read: ['选专题，核对原图出处，再沿链条查看利润分配、供需数据和催化时间。需要写回认知库时先审阅差异。', 'Choose a topic and verify diagram sources. Inspect profit distribution, supply and demand and the catalyst timeline. Review the diff before writing back to the library.'],
    verify: ['对照事实与预测的标识，给预测保留假设、时间和验证依据。新材料先核对日期再并入判断。', 'Use the fact and forecast labels. Keep assumptions, time horizons and validation evidence with forecasts, and check the date of new material.'],
  },
  stockTerminal: {
    title: ['全屏研股', 'Fullscreen Security Terminal'],
    purpose: ['在同一只标的下切换分时、K 线和公司投研，把价格行为与公司披露放在同一个研究过程里。', 'Follow intraday trading, candles and company disclosures for the same security in one research window.'],
    read: ['核对代码和市场后切换视图。看形态先选周期和复权口径，再查看关联预警、交易点或公司资料。', 'Confirm the symbol and market before switching views. Choose timeframe and adjustment basis, then inspect alerts, trade markers or company materials.'],
    verify: ['行情时间与财报披露时间分别核对。历史回溯时，留意各个面板标注的可用范围。', 'Verify quote time and financial-report publication time separately. In replay, check the availability indicated for each panel.'],
  },
  companyResearch: {
    title: ['公司投研', 'Company Research'],
    purpose: ['从原始披露、财务指标、业务结构和同行对照研究一家公司。', 'Research a company through its filings, financials, business mix and peers.'],
    read: ['先选公司与报告期，查营收、利润或现金流的时间序列，再从来源和披露日查原件。“财报看点”按年报复算现金含量、应收存货、净现金与杜邦三项，只标出需要复核的项；“估值分位”按行业类型选默认的 PE、PB 或 PS。横向比较前对齐期间、单位与币种。', 'Choose the company and period. Read revenue, earnings or cash-flow history, then trace figures to their source and filing date. Financial highlights recompute cash conversion, receivables, inventory, net cash and DuPont from annual reports and only flag items for review. Valuation bands pick PE, PB or PS by industry type. Align period, units and currency before comparing peers.'],
    verify: ['财季结束日与财报公开日不同。回看历史判断时以公开时间为准，字段留空表示该口径还有缺口。估值分位只说明当前在自身历史中的位置，周期股低 PE、成长股 PE 分位都要结合对应卡片判断。', 'A fiscal period end can precede public release. Use the disclosure date for historical decisions and treat an empty field as a coverage gap. A valuation percentile only locates the current value in its own history; read low cyclical PE and growth-stock PE percentiles with the linked cards.'],
  },
  etfShares: {
    title: ['ETF 官方申赎热力矩阵', 'Official ETF Share-Flow Matrix'],
    purpose: ['逐日检查宽基 ETF 是否发生净申购或净赎回，以及这种变化持续了多少天。', 'Inspect whether broad-index ETFs saw net creations or redemptions and how long the pattern lasted.'],
    read: ['按交易日和类别读格子，金额单位是亿元。这里依据已披露份额变化推算申赎金额，盘中成交强弱在分时区域另看。', 'Read each date and category in hundreds of millions of yuan. Values infer creation or redemption amounts from disclosed share changes. Intraday trading activity is shown separately.'],
    verify: ['先看份额的披露日和覆盖情况。空白或待补代表缺数据，数值为零才表示该口径下净额为零。', 'Check disclosure dates and coverage. A missing cell represents unavailable data. A numeric zero represents zero net flow on that basis.'],
  },
  tradeAttribution: {
    title: ['方法论卡片实战归因', 'Methodology Card Attribution'],
    purpose: ['从已记录的交易观察，哪些方法论卡对应了哪些实际结果。', 'Trace recorded trade outcomes back to the methodology cards associated with them.'],
    read: ['先选账户，看每张卡关联的样本数和盈亏，再回查具体交易的开平仓记录。相同胜率可能对应很不一样的盈亏幅度。', 'Choose an account, inspect sample size and P&L per card and return to the individual entries and exits. Similar win rates can hide very different gains and losses.'],
    verify: ['归因依赖成交完整和卡片关联。样本很少或尚未平仓时，先补看明细，再评价规则表现。', 'Attribution depends on complete fills and card links. With small samples or open trades, inspect the records before judging a rule.'],
  },
} satisfies Record<string, Guide & { title: LocalizedText }>;

export type HelpTopic = ActiveTab | keyof typeof sections;

export function getModuleHelp(topic: HelpTopic, lang: AppLang) {
  const index = lang === 'zh' ? 0 : 1;
  const isSection = (id: HelpTopic): id is keyof typeof sections => Object.hasOwn(sections, id);
  const guide: Guide = isSection(topic) ? sections[topic] : pages[topic];
  const title = isSection(topic) ? sections[topic].title[index] : lang === 'zh' ? MODULE_MAP[topic].labelZh : MODULE_MAP[topic].labelEn;
  return { title, purpose: guide.purpose[index], read: guide.read[index], verify: guide.verify[index], example: guide.example?.[index] };
}
