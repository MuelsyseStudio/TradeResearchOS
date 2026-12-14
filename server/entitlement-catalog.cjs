'use strict';

/**
 * 商业化四档权益目录单一真源（零外部依赖，供 entitlement-guard.cjs 与 license-service.cjs 共享）
 *
 * 严格遵循《商业化总蓝图》与四档权益矩阵规范：
 * - Free 基础版：三库闭环、悬停K线迷你窗、自定义自选分组与表头、行情与数据任务中心、多指数横向总结与PDF导出、A股题材猎手、合规自定义数据源永久不拦截；
 * - Pro 专业版：15 项（含多工作空间、AI 日度复盘、红队辩论、批量提纯、交割单、画线预警、定时巡检、周月报、SlimeBot L2-L3、品牌定制、K 线盲测、多图同屏、全局时间回溯、事后回验、白盒信号历史回放）；
 * - Max 量化版：2 项（Python 多市场策略回测实验室、美股强势热点猎手与跨市场追踪）；
 * - Partner 合作版：1 项（机构合作白标与只读内容包）。
 */

const ENTITLEMENT_DOMAINS = [
  { key: 'knowledge', label: '三库与知识图谱', labelEn: '3-Library & Knowledge Graph', order: 1 },
  { key: 'market_chart', label: '看盘与图表', labelEn: 'Market & Charts', order: 2 },
  { key: 'hunter_audit', label: '猎手与回验', labelEn: 'Hunter & Forward Audit', order: 3 },
  { key: 'alerts_automation', label: '预警与自动化', labelEn: 'Alerts & Automation', order: 4 },
  { key: 'quant_ai', label: '量化与 AI', labelEn: 'Quant & AI', order: 5 },
  { key: 'institution_partner', label: '机构协作', labelEn: 'Institutional Partner', order: 6 },
];

const FREE_CORE_FEATURES = [
  {
    key: 'core_three_libraries',
    category: 'knowledge',
    label: '三库基础浏览与研判台账',
    labelEn: 'Core 3-Library & Review Ledger',
    desc: '方法论、认知与复盘台账纯文本读写、全文检索与手工交易账本永久免费开放',
    descEn: 'Plain-Markdown methodology, cognition & review ledger with full-text search and manual trade journal',
  },
  {
    key: 'hover_kline_peek',
    category: 'market_chart',
    label: '全局悬停 K 线迷你窗',
    labelEn: 'Global Hover K-Line Peek',
    desc: '0.6s 悬停快览分时/日K/60m/15m、加自选与全屏穿透（含 5m/30m/月K 与画布右键菜单）',
    descEn: '0.6s hover chart preview with intraday/day/60m/15m switching, 5m/30m/month timeframes & canvas context menu',
  },
  {
    key: 'custom_quote_table',
    category: 'market_chart',
    label: '自定义自选分组与表头模板',
    labelEn: 'Custom Watchlist Groups & Column Templates',
    desc: '自选分组管理、列序/字号/排序定制与多套表头命名模板持久化',
    descEn: 'Watchlist group CRUD, customizable columns, font sizes & persistent table presets',
  },
  {
    key: 'index_summary_panel',
    category: 'market_chart',
    label: '多指数横向总结与 PDF 导出',
    labelEn: 'Multi-Index Summary & PDF Export',
    desc: 'A/港/美 15 大宽基正交温度、仓位对照、诊断迷你图与观点 PDF 打印导出',
    descEn: 'Cross-market 15-index temperature, position comparison, diagnostic mini charts & PDF print export',
  },
  {
    key: 'cn_theme_hunter',
    category: 'hunter_audit',
    label: 'A 股题材猎手（周期矩阵与二段筛）',
    labelEn: 'CN Theme Hunter (Cycle Matrix & Screener)',
    desc: 'A 股近 10 日题材涨停周期矩阵、单体柱图与活跃股池二段筛选永久免费',
    descEn: 'CN A-share 10-day theme limit-up cycle matrix, entity bar chart & two-stage pool screener',
  },
  {
    key: 'data_pipeline_center',
    category: 'alerts_automation',
    label: '行情与数据任务中心',
    labelEn: 'Market & Data Pipeline Center',
    desc: '后台异步任务进度、数据缺口覆盖与多行情通道健康状态统一观测',
    descEn: 'Unified observability for background jobs, backfill gaps & market feed channel health',
  },
  {
    key: 'compliant_custom_sources',
    category: 'alerts_automation',
    label: '合规自定义数据源与基础信号扫描',
    labelEn: 'Compliant Custom Data Sources & Basic Signals',
    desc: '永久允许接入自配合规数据源与基础白盒规则扫描（绝不锁入付费墙）',
    descEn: 'Connect your own compliant market data feeds and run basic white-box signal scans',
  },
  {
    key: 'manual_ai_prompt_workbench',
    category: 'quant_ai',
    label: '手工 Prompt 复制与基础 AI 助手',
    labelEn: 'Prompt Export & Basic AI Assistant',
    desc: '三库研究包与 Prompt 一键复制、SlimeBot L1 只读问答与量化环境只读预览',
    descEn: 'One-click research prompt export, read-only assistant Q&A & quant environment preview',
  },
];

const FEATURE_CATALOG = {
  multi_workspace: {
    requiredTier: 'pro',
    category: 'knowledge',
    label: '多工作空间 & Obsidian / Git 热切换',
    labelEn: 'Multi-Workspace & Obsidian / Git Hot-Switch',
    desc: '自由创建和挂载多个独立三库目录，隔离实盘与模拟研究档案',
    descEn: 'Create and mount multiple isolated 3-library folders in plain Markdown',
  },
  ai_daily_review: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: 'AI 全自动日度复盘与数值防幻觉对账',
    labelEn: 'AI Daily Review & Numerical Reconciliation',
    desc: '基于真实 1 分钟数据自动生成十节复盘草稿、校验数值并一键归档 HTML',
    descEn: 'Generate structured daily reviews from 1-minute data with strict numerical checks & HTML export',
  },
  ic_adversarial_debate: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: 'AI 标的研判与红队反驳辩论',
    labelEn: 'AI Thesis Synthesis & Red-Team Debate',
    desc: '自动拉取公开财务/公告生成客观研究笔记与逻辑证伪清单',
    descEn: 'Compile public filings & falsifiable hypotheses with symmetric bull/bear stress tests',
  },
  ai_batch_ingest: {
    requiredTier: 'pro',
    category: 'knowledge',
    label: '文献 / 语音 / 情报中心 / 存量库批量提纯',
    labelEn: 'Document / Voice / Intel Hub Batch Ingestion',
    desc: 'PDF/Word/录音转写与多源资料批量分流提纯至方法论/认知候选箱',
    descEn: 'Batch distill PDFs, docs, audio & local vaults into structured candidate cards',
  },
  trade_ledger_ai_import: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: '券商交割单批量解析与 AI 坏习惯归因',
    labelEn: 'Broker CSV/AI Trade Import & Attribution',
    desc: '一键解析交割单 CSV/截图并统计方法论卡片胜率与坏习惯成本',
    descEn: 'Batch broker statements, intraday swing breakdown & behavioral cost analytics',
  },
  custom_chart_drawings: {
    requiredTier: 'pro',
    category: 'market_chart',
    label: 'K 线画线本地持久化与穿线预警',
    labelEn: 'Persistent Chart Drawings & Breakout Alerts',
    desc: '趋势线/支撑阻力线永久存档并自动接入盘中穿线监测',
    descEn: 'Persist trendlines & S/R levels locally with live breakout radar alerts',
  },
  scheduler_webhooks: {
    requiredTier: 'pro',
    category: 'alerts_automation',
    label: '自动化定时巡检与 Webhook 推送',
    labelEn: 'Scheduled Scans & Webhook Notifications',
    desc: '开启盘中/盘后定时巡检任务及飞书/企微/钉钉自动化推送（用户自配合规数据源永久向免费基础版开放）',
    descEn: 'Scheduled intraday/post-close scans & push alerts (custom compliant feeds remain free)',
  },
  periodic_meta_review: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: '周报 / 月报聚合复盘与独立 HTML 导出',
    labelEn: 'Weekly / Monthly Meta-Review & HTML Reports',
    desc: '跨日评分演化、跟踪锚命中率统计与 AI 周期深度反思',
    descEn: 'Cross-session score curves, anchor hit-rate stats & periodic rule reflection',
  },
  slime_bot_autonomous: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: 'SlimeBot L2–L3 写库管家与桌面悬浮挂件',
    labelEn: 'Autonomous Assistant & Desktop Companion',
    desc: '授权 Bot 自动提案写库与独立透明桌宠挂件联动',
    descEn: 'Diff-gated library proposals & desktop companion sync',
  },
  brand_custom: {
    requiredTier: 'pro',
    category: 'institution_partner',
    label: '工作台个性化品牌图标与 AI 矢量重绘',
    labelEn: 'Custom Workspace Branding & Vector Styling',
    desc: '自定义左上角图标、标题与专属工作台视觉风格',
    descEn: 'Customize brand emblem, title & visual identity',
  },
  bar_replay_trainer: {
    requiredTier: 'pro',
    category: 'market_chart',
    label: 'K 线历史盲测回放训练器',
    labelEn: 'Historical Bar Replay Trainer',
    desc: '遮蔽未来 K 线逐根推进推演并实时核算模拟交易净值与回撤',
    descEn: 'Step bar-by-bar through hidden future candles with simulated orders & P&L',
  },
  multi_chart: {
    requiredTier: 'pro',
    category: 'market_chart',
    label: '短线多图同屏盯盘（2 屏 / 4 屏）',
    labelEn: 'Multi-Chart Tape Layout (2x / 4x)',
    desc: '同时监控多只核心标的的分时与 K 线走势，联动或独立盯盘',
    descEn: 'Side-by-side intraday & K-line monitoring with linked switching',
  },
  global_time_replay: {
    requiredTier: 'pro',
    category: 'market_chart',
    label: '全局截面时间回溯（◷ 历史回溯）',
    labelEn: 'Global As-Of Time Replay',
    desc: '一键切换全站至历史交易日截面，锁定可回溯视图并自动静默纯实时模块防串扰',
    descEn: 'Switch workspace views to historical trading-day snapshots with live-feed muting',
  },
  forward_return_audit: {
    requiredTier: 'pro',
    category: 'hunter_audit',
    label: '事后回验引擎（次日 / 次高 / 次5日 / 次5高）',
    labelEn: 'Forward Return Audit Engine (1D / 5D)',
    desc: '为短线阶梯、猎手池与策略回放批量计算前复权事后收益，停牌/未满 N 日显性标注',
    descEn: 'Batch forward-return auditing (1D/5D close & high) with explicit suspension/horizon guards',
  },
  signal_matrix_replay: {
    requiredTier: 'pro',
    category: 'alerts_automation',
    label: '白盒信号矩阵历史预警回放',
    labelEn: 'White-Box Signal Matrix Historical Replay',
    desc: '在历史 K 线区段逐根无未来函数回放信号触发点并联动事后收益回验',
    descEn: 'Causal bar-by-bar historical signal trigger replay coupled with forward-return auditing',
  },
  quant_backtest: {
    requiredTier: 'max',
    category: 'quant_ai',
    label: 'Python 多市场策略回测实验室（Max）',
    labelEn: 'Python Multi-Market Backtest Lab (Max)',
    desc: '本地历史行情仓、可视化/Python 策略撮合回测与 K 线 B/S 复盘',
    descEn: 'Local historical market store, visual/Python strategy simulator & K-line B/S replay',
  },
  cross_market_hunter: {
    requiredTier: 'max',
    category: 'hunter_audit',
    label: '美股强势热点猎手与跨市场追踪（Max）',
    labelEn: 'US Momentum Hunter & Cross-Market Matrix (Max)',
    desc: '解锁美股标普/纳指/ETF 热点周期矩阵、跨市场二段筛选与代码消歧追踪',
    descEn: 'Unlock US equity/ETF momentum cycle matrices, cross-market screening & ticker disambiguation',
  },
  partner_whitelabel: {
    requiredTier: 'partner',
    category: 'institution_partner',
    label: '机构合作白标与只读内容包（Partner）',
    labelEn: 'Institutional Whitelabel & Content Packs (Partner)',
    desc: '签名机构清单锁定品牌免责栏与机构合规分发能力',
    descEn: 'Signed institutional manifest for locked brand disclaimers & compliant pack distribution',
  },
  open_api: {
    requiredTier: 'pro',
    category: 'alerts_automation',
    label: '分级开放接口与令牌管理 (Open API)',
    labelEn: 'Scoped Open API & Access Token Management',
    desc: '通过分级只读、研究与受控回测接口对接外部投研脚本，支持工作空间强隔离与实时撤销',
    descEn: 'Scoped local Open API with workspace isolation, backtest quota guards & instant token revocation',
    editionDefaults: {
      personal: true,
      research: true,
      open_source: false,
      cn_commercial: 'pro',
      global_commercial: 'pro',
      partner: true,
    },
  },
  mcp_stdio: {
    requiredTier: 'pro',
    category: 'quant_ai',
    label: '外部智能体本地协议服务 (Stdio MCP)',
    labelEn: 'External AI Agent Local Protocol Server (Stdio MCP)',
    desc: '面向外部桌面智能体提供洁净 Stdio 协议工具，按权限范围与工作空间实时复核审批与撤销状态',
    descEn: 'Protocol-clean Stdio MCP server exposing scoped research & backtest tools with live revocation checks',
    editionDefaults: {
      personal: true,
      research: true,
      open_source: false,
      cn_commercial: 'pro',
      global_commercial: 'pro',
      partner: true,
    },
  },
  im_stream_bot: {
    requiredTier: 'pro',
    category: 'alerts_automation',
    label: '个人即时通讯长连接投研助手 (IM Stream)',
    labelEn: 'Personal IM Stream Research Assistant',
    desc: '通过独立个人长连接通道提供只读查询与待审草稿提交，四维身份隔离且仅限私聊交互',
    descEn: 'Dedicated personal IM stream channel for read-only queries and pending draft proposals with strict identity isolation',
    editionDefaults: {
      personal: true,
      research: true,
      open_source: false,
      cn_commercial: 'pro',
      global_commercial: 'pro',
      partner: true,
    },
  },
};

/**
 * 分版本默认权益策略声明（Open-Core 两档架构，与 server/entitlement-guard.cjs Fail-Closed 语义一致）：
 * - open_source（开源社区版 Free Core）：仅开放 FREE_CORE_FEATURES，全部 Pro/Max 商业能力锁定并在发行包中物理剥离；
 * - cn_commercial（邮箱授权全功能商业版 / permissive）：联网邮箱审批通过后全量解锁 Pro + Max；
 * - research（受控投研邮箱审批版）：permissive 全量放行 + 强制在线/跨进程审批校验；
 * - personal（个人开发者模式）：permissive 全量放行；
 * - enforced 商业离线授权模式：按 requiredTier（Pro/Max/Partner）门控，未知键严格 Fail-Closed。
 */
const EDITION_DEFAULT_ENTITLEMENTS = Object.freeze({
  personal: Object.freeze({
    enforcement: 'permissive',
    open_api: true,
    mcp_stdio: true,
    im_stream_bot: true,
  }),
  research: Object.freeze({
    enforcement: 'permissive',
    requiresOnlineApproval: true,
    open_api: true,
    mcp_stdio: true,
    im_stream_bot: true,
  }),
  open_source: Object.freeze({
    enforcement: 'open_source',
    open_api: false,
    mcp_stdio: false,
    im_stream_bot: false,
  }),
  cn_commercial: Object.freeze({
    enforcement: 'enforced',
    open_api: 'pro',
    mcp_stdio: 'pro',
    im_stream_bot: 'pro',
  }),
  global_commercial: Object.freeze({
    enforcement: 'enforced',
    open_api: 'pro',
    mcp_stdio: 'pro',
    im_stream_bot: 'pro',
  }),
  partner: Object.freeze({
    enforcement: 'enforced',
    open_api: true,
    mcp_stdio: true,
    im_stream_bot: true,
  }),
});

const PRO_FEATURES = Object.keys(FEATURE_CATALOG).filter((k) => FEATURE_CATALOG[k].requiredTier === 'pro');
const MAX_FEATURES = Object.keys(FEATURE_CATALOG).filter((k) => FEATURE_CATALOG[k].requiredTier === 'max');
const PARTNER_FEATURES = Object.keys(FEATURE_CATALOG).filter((k) => FEATURE_CATALOG[k].requiredTier === 'partner');

module.exports = {
  ENTITLEMENT_DOMAINS,
  FREE_CORE_FEATURES,
  FEATURE_CATALOG,
  EDITION_DEFAULT_ENTITLEMENTS,
  PRO_FEATURES,
  MAX_FEATURES,
  PARTNER_FEATURES,
};
