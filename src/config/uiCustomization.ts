import type { ActiveTab, WorkbenchMode } from '../types';
import { CRYPTO_ENABLED, IS_OPEN_SOURCE_EDITION, RESEARCH_ONLY_MODE } from './edition';

export type UiThemeId = 'tv_dark' | 'tv_light' | 'paper_light' | 'midnight_dark';
export type ShellLayoutId = 'sidebar' | 'tv_terminal' | 'topnav' | 'zen';
export type UiDensityId = 'compact' | 'comfort';
export type WatchlistViewMode = 'cards' | 'table' | 'tv_split';

export type DashboardWidgetId =
  | 'hero_actions'
  | 'preflight_inbox'
  | 'kb_stale_patrol'
  | 'kpi_summary'
  | 'score_timeline'
  | 'high_freq_cards'
  | 'gaps_proposals'
  | 'recent_activity';

export interface UiThemeMeta {
  id: UiThemeId;
  baseMode: 'light' | 'dark';
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  swatches: {
    bg: string;
    surface: string;
    border: string;
    accent: string;
    text: string;
  };
}

export interface ShellLayoutMeta {
  id: ShellLayoutId;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export interface ModuleDefinition {
  id: ActiveTab;
  labelZh: string;
  labelEn: string;
  shortZh: string;
  shortEn: string;
  descZh: string;
  descEn: string;
  group: 'research' | 'short_term' | 'shared';
  iconKey:
    | 'dashboard'
    | 'market_temp'
    | 'etf_flow'
    | 'watchlist'
    | 'technical'
    | 'trades'
    | 'backtest'
    | 'intel'
    | 'methodology'
    | 'cognition'
    | 'ledger'
    | 'maintenance'
    | 'st_watch'
    | 'st_ladder'
    | 'st_clouds'
    | 'st_anomaly'
    | 'st_themes'
    | 'st_lhb';
}

export interface DashboardWidgetMeta {
  id: DashboardWidgetId;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export interface UiCustomizationState {
  version: 1;
  themeId: UiThemeId;
  layoutId: ShellLayoutId;
  density: UiDensityId;
  enabledModules: Record<WorkbenchMode, ActiveTab[]>;
  pinnedModules: ActiveTab[];
  dashboardWidgets: { id: DashboardWidgetId; visible: boolean }[];
  watchlistDefaultView: WatchlistViewMode;
}

export interface ChartSurfacePalette {
  themeId: UiThemeId;
  isDark: boolean;
  canvasBg: string;
  gridColor: string;
  axisBorder: string;
  axisText: string;
  crosshairLine: string;
  crosshairLabelBg: string;
  crosshairLabelText: string;
  tooltipBg: string;
  tooltipBorder: string;
  tooltipText: string;
  tooltipMuted: string;
  separatorColor: string;
  vwapColor: string;
}

export const UI_THEMES: UiThemeMeta[] = [
  {
    id: 'tv_dark',
    baseMode: 'dark',
    labelZh: 'TradingView 经典暗黑',
    labelEn: 'TradingView Dark',
    descZh: '纯正 #131722 炭黑画布 + #2962FF 电光蓝强调，锐利专业看盘质感',
    descEn: 'Crisp #131722 charcoal canvas with #2962FF accent for prolonged trading',
    swatches: { bg: '#131722', surface: '#1e222d', border: '#2a2e39', accent: '#2962ff', text: '#d1d4dc' },
  },
  {
    id: 'tv_light',
    baseMode: 'light',
    labelZh: 'TradingView 纯净亮白',
    labelEn: 'TradingView Light',
    descZh: '极简纯白画布 + 高对比细边框与蓝标，日间盘口极致通透',
    descEn: 'Pure #FFFFFF terminal surface with crisp borders and high-contrast ink',
    swatches: { bg: '#ffffff', surface: '#f8f9fd', border: '#e0e3eb', accent: '#2962ff', text: '#131722' },
  },
  {
    id: 'paper_light',
    baseMode: 'light',
    labelZh: '研报羊皮纸（经典暖白）',
    labelEn: 'Editorial Paper',
    descZh: '柔和米白纸张底色 + 藏青墨色，长时间阅读三库长文与复盘最护眼',
    descEn: 'Warm editorial paper surface with deep navy ink for long-form research',
    swatches: { bg: '#f6f5f0', surface: '#ffffff', border: '#e3e0d6', accent: '#14365d', text: '#16202a' },
  },
  {
    id: 'midnight_dark',
    baseMode: 'dark',
    labelZh: '深海终端暗色',
    labelEn: 'Midnight Terminal',
    descZh: '深海午夜蓝底色 + 柔和冰蓝高亮，兼顾多屏盯盘与夜间复盘',
    descEn: 'Deep midnight slate surface with soft sky-blue accents',
    swatches: { bg: '#0d121a', surface: '#141c27', border: '#243044', accent: '#3b82f6', text: '#e6edf5' },
  },
];

export const SHELL_LAYOUTS: ShellLayoutMeta[] = [
  {
    id: 'sidebar',
    labelZh: '经典左侧栏',
    labelEn: 'Classic Sidebar',
    descZh: '完整 244px 左侧导航（可折叠为 56px 图标轨）+ 顶栏，投研层次清晰',
    descEn: 'Full left navigation rail (collapsible to 56px) + top utility header',
  },
  {
    id: 'tv_terminal',
    labelZh: 'TradingView 极简终端',
    labelEn: 'TradingView Terminal',
    descZh: '44px 极薄顶栏直载导航页签 + 48px 极窄左轨快捷工具，看盘画布立增 ~20%',
    descEn: 'Slim 44px top tab bar + 48px left quick-tool rail for maximum chart area',
  },
  {
    id: 'topnav',
    labelZh: '纯顶部横向宽屏',
    labelEn: 'Top Bar Widescreen',
    descZh: '零左侧栏占用，横向顶部标签条一字排开，宽屏/单屏视野最开阔',
    descEn: 'Zero left sidebar; horizontal tab strip across the top for full-width panes',
  },
  {
    id: 'zen',
    labelZh: '专注禅模式（最大化画布）',
    labelEn: 'Zen Canvas Focus',
    descZh: '隐藏侧栏、主顶栏与底部栏，仅留右上角轻量悬浮微条（Alt+Z 随时切回）',
    descEn: 'Hides sidebar, header & bottom dock with a sleek floating pill (Alt+Z)',
  },
];

const RAW_MODULE_REGISTRY: ModuleDefinition[] = [
  {
    id: 'dashboard',
    labelZh: '研究总览驾驶舱',
    labelEn: 'Research Cockpit',
    shortZh: '总览',
    shortEn: 'Cockpit',
    descZh: '盘前预检收件箱、10态市场情绪、三库状态与高频卡可信度',
    descEn: 'Preflight inbox, regime status, 3-library stats & credibility matrix',
    group: 'research',
    iconKey: 'dashboard',
  },
  {
    id: 'market_temp',
    labelZh: '市场温度与大盘',
    labelEn: 'Market Temp & Index',
    shortZh: '市场温度',
    shortEn: 'Temp',
    descZh: '跨市场整体温度、A股短线情绪双核对照、板块热度、涨跌分布与大盘三线仓位模型',
    descEn: 'Cross-market breadth temperature, short-term sentiment & daily index position model',
    group: 'shared',
    iconKey: 'market_temp',
  },
  {
    id: 'watchlist',
    labelZh: CRYPTO_ENABLED ? '全球多市场 · 期货 · 加密' : '全球市场与期货盯盘',
    labelEn: CRYPTO_ENABLED ? 'Global Markets & Crypto' : 'Global Markets',
    shortZh: '全球行情',
    shortEn: 'Markets',
    descZh: 'A/美/港/欧亚股与期货实时看板，支持分时卡片、列表与 TradingView 盯盘',
    descEn: 'Multi-market live quotes with Cards, Table & TradingView split chart view',
    group: 'shared',
    iconKey: 'watchlist',
  },
  {
    id: 'etf_flow',
    labelZh: 'ETF 资金与申赎中心',
    labelEn: 'ETF Flows & Shares',
    shortZh: 'ETF资金',
    shortEn: 'ETF Flow',
    descZh: '20大宽基分钟节奏、五层 ETF 二级估算、IOPV 折溢价与盘后官方份额',
    descEn: 'Core-20 intraday pacing, 5-layer IOPV & official share flow tracker',
    group: 'shared',
    iconKey: 'etf_flow',
  },
  {
    id: 'st_watch',
    labelZh: '短线全景看盘与精灵',
    labelEn: 'Short-Term Cockpit',
    shortZh: '全景看盘',
    shortEn: 'Tape',
    descZh: '板块→成分股→分时/K线/五档盘口全联动、多图同屏与短线精灵',
    descEn: 'Linked sector/pool/intraday/K-line/order-book multi-pane cockpit',
    group: 'short_term',
    iconKey: 'st_watch',
  },
  {
    id: 'st_ladder',
    labelZh: '连板天梯与竞价雷达',
    labelEn: 'Board Ladder & Cycle',
    shortZh: '连板竞价',
    shortEn: 'Ladder',
    descZh: '连板晋级率、4联情绪周期曲线、涨停封单强度与赚钱模式雷达',
    descEn: 'Streak promotion ladder, 4-chart emotion cycle & profit-effect modes',
    group: 'short_term',
    iconKey: 'st_ladder',
  },
  {
    id: 'st_clouds',
    labelZh: '题材与情绪封单云图',
    labelEn: 'Theme & Seal Treemaps',
    shortZh: '云图热力',
    shortEn: 'Clouds',
    descZh: '全A成交额热力云图与涨停封单资金按题材分组下钻',
    descEn: 'Turnover-weighted sector heatmap & limit-up seal capital treemap',
    group: 'short_term',
    iconKey: 'st_clouds',
  },
  {
    id: 'st_anomaly',
    labelZh: '异动与监管监控中心',
    labelEn: 'Anomaly Center',
    shortZh: '监管异动',
    shortEn: 'Anomaly',
    descZh: '10日(+100%)/30日(+200%)偏离值精确测算与重点监控预警',
    descEn: '10D/30D regulatory deviation tracker & suspension watch',
    group: 'short_term',
    iconKey: 'st_anomaly',
  },
  {
    id: 'st_themes',
    labelZh: '题材小表格·四象限·区间',
    labelEn: 'Themes & Range',
    shortZh: '题材轮动',
    shortEn: 'Themes',
    descZh: '产业链小表格、60日×5日四象限轮动与大盘拖拽区间涨幅统计',
    descEn: 'Theme matrix, 4-quadrant rotation & brushable date-range stats',
    group: 'short_term',
    iconKey: 'st_themes',
  },
  {
    id: 'st_lhb',
    labelZh: 'A股龙虎榜与席位资金',
    labelEn: 'Dragon-Tiger List',
    shortZh: '龙虎榜',
    shortEn: 'LHB',
    descZh: '近10日上榜趋势与单日/三日席位净买卖明细',
    descEn: '10-day institutional/hot-money seat flow breakdown',
    group: 'short_term',
    iconKey: 'st_lhb',
  },
  {
    id: 'technical',
    labelZh: '技术流派与预警点位',
    labelEn: 'Technical Lab',
    shortZh: '技术点位',
    shortEn: 'Tech Lab',
    descZh: '6流派共振支撑压力、趋势线、R倍数仓位与跨日10态情绪链',
    descEn: '6-school S/R levels, trendlines, R-multiple sizing & alert radar',
    group: 'shared',
    iconKey: 'technical',
  },
  {
    id: 'trades',
    labelZh: '实盘交易账本与归因',
    labelEn: 'Trade Ledger',
    shortZh: '交易账本',
    shortEn: 'Trades',
    descZh: '交割单导入、K线B/S点位复盘、卖飞审计与方法论卡片胜率归因',
    descEn: 'FIFO trade ledger, K-line B/S markers & card/mistake attribution',
    group: 'shared',
    iconKey: 'trades',
  },
  {
    id: 'backtest',
    labelZh: '策略回测实验室',
    labelEn: 'Backtest Lab',
    shortZh: '策略回测',
    shortEn: 'Backtest',
    descZh: 'Python 多市场事件驱动回测与全市场策B/策S信号发布',
    descEn: 'Python multi-market backtester & live strategy signals',
    group: 'research',
    iconKey: 'backtest',
  },
  {
    id: 'intel',
    labelZh: '情报信源与定时进化',
    labelEn: 'Intel Hub',
    shortZh: '情报进化',
    shortEn: 'Intel',
    descZh: '本地研报、公众号、公开电报与 RSS 多源三轨提纯收件箱',
    descEn: 'Multi-channel research ingestion & candidate inbox',
    group: 'research',
    iconKey: 'intel',
  },
  {
    id: 'methodology',
    labelZh: '方法论卡片库',
    labelEn: 'Methodology Cards',
    shortZh: '方法论库',
    shortEn: 'Rules',
    descZh: '交易纪律、条件约束、冲突矩阵与复盘可信度演化',
    descEn: 'Trading rules, conflict matrix & credibility evolution',
    group: 'shared',
    iconKey: 'methodology',
  },
  {
    id: 'cognition',
    labelZh: '行业前沿认知库',
    labelEn: 'Industry Cognition',
    shortZh: '前沿认知',
    shortEn: 'Cognition',
    descZh: 'A/B/C 三级证据产业认知、A股映射、时效锚与反证关联',
    descEn: 'Graded industry facts, mappings & knowledge freshness',
    group: 'shared',
    iconKey: 'cognition',
  },
  {
    id: 'ledger',
    labelZh: '研判与复盘台账',
    labelEn: 'Review Ledger',
    shortZh: '复盘台账',
    shortEn: 'Ledger',
    descZh: '短线情绪+产业逻辑统一复盘、标的假设 T+N 追踪与否决池',
    descEn: 'Unified daily reviews, thesis tracking & veto ledger',
    group: 'shared',
    iconKey: 'ledger',
  },
  {
    id: 'maintenance',
    labelZh: '质检 · 推送 · 备份中心',
    labelEn: 'Audit & Backup',
    shortZh: '系统维护',
    shortEn: 'System',
    descZh: '三库质检、Webhook 定时推送、记忆引擎扩展槽与全量 ZIP 备份',
    descEn: 'Integrity checks, scheduler, memory provider & ZIP backups',
    group: 'research',
    iconKey: 'maintenance',
  },
];

export const MODULE_REGISTRY: ModuleDefinition[] = RESEARCH_ONLY_MODE
  ? RAW_MODULE_REGISTRY.filter((m) => m.group !== 'short_term')
  : RAW_MODULE_REGISTRY;

export const MODULE_MAP: Record<ActiveTab, ModuleDefinition> = RAW_MODULE_REGISTRY.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<ActiveTab, ModuleDefinition>
);

export const DEFAULT_RESEARCH_MODULES: ActiveTab[] = IS_OPEN_SOURCE_EDITION && !RESEARCH_ONLY_MODE
  ? [
      'dashboard',
      'market_temp',
      'etf_flow',
      'watchlist',
      'technical',
      'trades',
      'methodology',
      'cognition',
      'ledger',
      'maintenance',
    ]
  : [
      'dashboard',
      'market_temp',
      'etf_flow',
      'watchlist',
      'technical',
      'trades',
      'backtest',
      'intel',
      'methodology',
      'cognition',
      'ledger',
      'maintenance',
    ];

export const DEFAULT_SHORT_TERM_MODULES: ActiveTab[] = RESEARCH_ONLY_MODE
  ? [...DEFAULT_RESEARCH_MODULES]
  : [
      'st_watch',
      'market_temp',
      'st_ladder',
      'st_clouds',
      'st_anomaly',
      'st_themes',
      'st_lhb',
      'etf_flow',
      'ledger',
      'trades',
      'technical',
      'watchlist',
    ];

export interface ModulePresetDefinition {
  id: 'minimal_market' | 'pure_research' | 'short_term_pro' | 'full_workbench';
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  recommendedLayout?: ShellLayoutId;
  modules: Record<WorkbenchMode, ActiveTab[]>;
}

const RAW_MODULE_PRESETS: ModulePresetDefinition[] = [
  {
    id: 'minimal_market',
    labelZh: '极简行情盯盘',
    labelEn: 'Minimal Market',
    descZh: RESEARCH_ONLY_MODE
      ? '只留全球行情、市场温度、ETF资金、技术点位与交易账本，极致清爽'
      : '只留全球行情、全景看盘、ETF资金、技术点位与交易账本，极致清爽',
    descEn: RESEARCH_ONLY_MODE
      ? 'Focused on Markets, Market Temp, ETF Flows, Technicals & Trade Ledger'
      : 'Focused on Markets, Tape Cockpit, ETF Flows, Technicals & Trade Ledger',
    recommendedLayout: 'tv_terminal',
    modules: {
      research: RESEARCH_ONLY_MODE
        ? ['watchlist', 'market_temp', 'etf_flow', 'technical', 'trades', 'ledger']
        : ['watchlist', 'market_temp', 'st_watch', 'etf_flow', 'technical', 'trades', 'ledger'],
      short_term: RESEARCH_ONLY_MODE
        ? ['watchlist', 'market_temp', 'etf_flow', 'technical', 'trades', 'ledger']
        : ['st_watch', 'market_temp', 'watchlist', 'st_ladder', 'etf_flow', 'trades'],
    },
  },
  {
    id: 'pure_research',
    labelZh: '纯三库投研',
    labelEn: 'Pure 3-Library',
    descZh: '专注总览驾驶舱、三库编辑、情报进化、自选行情与质检维护',
    descEn: 'Cockpit, Methodology, Cognition, Ledger, Intel, Watchlist & Maintenance',
    recommendedLayout: 'sidebar',
    modules: {
      research: IS_OPEN_SOURCE_EDITION && !RESEARCH_ONLY_MODE
        ? ['dashboard', 'market_temp', 'watchlist', 'etf_flow', 'methodology', 'cognition', 'ledger', 'maintenance']
        : ['dashboard', 'market_temp', 'watchlist', 'etf_flow', 'methodology', 'cognition', 'ledger', 'intel', 'maintenance'],
      short_term: RESEARCH_ONLY_MODE
        ? ['dashboard', 'market_temp', 'watchlist', 'etf_flow', 'methodology', 'cognition', 'ledger', 'intel', 'maintenance']
        : ['st_watch', 'market_temp', 'etf_flow', 'methodology', 'cognition', 'ledger'],
    },
  },
  {
    id: 'short_term_pro',
    labelZh: '短线打板作战',
    labelEn: 'Short-Term Pro',
    descZh: '强化全景看盘、连板竞价、云图热力、异动监管、龙虎榜与盘后复盘',
    descEn: 'All short-term tactical screens + ETF flow + unified review & trades',
    recommendedLayout: 'tv_terminal',
    modules: {
      research: ['st_watch', 'market_temp', 'st_ladder', 'etf_flow', 'watchlist', 'trades', 'ledger', 'methodology'],
      short_term: ['st_watch', 'market_temp', 'st_ladder', 'st_clouds', 'st_anomaly', 'st_themes', 'st_lhb', 'etf_flow', 'ledger', 'trades'],
    },
  },
  {
    id: 'full_workbench',
    labelZh: RESEARCH_ONLY_MODE ? '完整投研工作站（默认全开）' : '全能工作站（默认全开）',
    labelEn: RESEARCH_ONLY_MODE ? 'Full Research Workbench' : 'Full Workbench',
    descZh: RESEARCH_ONLY_MODE ? '恢复投研模式全部 12 大标准功能模块' : '恢复投研与短线全部标准功能模块',
    descEn: RESEARCH_ONLY_MODE
      ? 'Restore all 12 standard Research Mode modules'
      : 'Restore all standard modules across Research and Short-Term modes',
    modules: {
      research: [...DEFAULT_RESEARCH_MODULES],
      short_term: [...DEFAULT_SHORT_TERM_MODULES],
    },
  },
];

export const MODULE_PRESETS: ModulePresetDefinition[] = RESEARCH_ONLY_MODE
  ? RAW_MODULE_PRESETS.filter((p) => p.id !== 'short_term_pro')
  : RAW_MODULE_PRESETS;

export const DASHBOARD_WIDGET_REGISTRY: DashboardWidgetMeta[] = [
  {
    id: 'hero_actions',
    labelZh: '三库指挥台与快捷创建栏',
    labelEn: 'Command Header & Quick Actions',
    descZh: '知识库状态徽标、子系统分布与一键新建方法论/认知/复盘/研判',
    descEn: 'Knowledge base badges, subsystem stats & quick-create toolbar',
  },
  {
    id: 'preflight_inbox',
    labelZh: '盘前预检收件箱与止损核验',
    labelEn: 'Preflight Inbox & Stop-Loss Check',
    descZh: '到期假设、规则漂移、10态市场节点与在途持仓止损状态',
    descEn: 'Due hypotheses, rule drift, regime badge & stop-loss verification',
  },
  {
    id: 'kb_stale_patrol',
    labelZh: '认知卡时效巡检提醒',
    labelEn: 'Knowledge Freshness Patrol',
    descZh: '高亮展示已过期或到期复核的产业认知卡片',
    descEn: 'Highlights expired and check-due industry cognition cards',
  },
  {
    id: 'kpi_summary',
    labelZh: '四大核心 KPI 卡片',
    labelEn: '4 Core KPI Cards',
    descZh: '方法论库、认知库、台账评分与结构质检健康状态总览',
    descEn: 'Methodology, Cognition, Review Ledger & Integrity summary cards',
  },
  {
    id: 'score_timeline',
    labelZh: '大盘日度评分走势与跟踪锚',
    labelEn: 'Market Score Trajectory & Anchors',
    descZh: '近期日度复盘评分折线图与最新交易日跟踪要点',
    descEn: 'Interactive daily score curve & next-session tracking anchors',
  },
  {
    id: 'high_freq_cards',
    labelZh: '高频核心方法论卡可信度矩阵',
    labelEn: 'High-Frequency Credibility Matrix',
    descZh: 'Top 14 高频复盘规则可信度进度条与活跃/暂停状态',
    descEn: 'Top 14 reviewed methodology rules with credibility progress bars',
  },
  {
    id: 'gaps_proposals',
    labelZh: '待补数据缺口与待拍板建议',
    labelEn: 'Data Gaps & Pending Proposals',
    descZh: '最新复盘缺口清单与人工裁决规则优化建议列表',
    descEn: 'Open data gaps and human-reviewed rule proposals',
  },
  {
    id: 'recent_activity',
    labelZh: '最新三库入库动态三栏',
    labelEn: 'Recent 3-Library Activity',
    descZh: '最新入库认知卡、方法论卡与冲突矩阵条目快捷预览',
    descEn: 'Latest cognition, methodology & conflict entries',
  },
];

export const DEFAULT_DASHBOARD_WIDGETS: { id: DashboardWidgetId; visible: boolean }[] =
  DASHBOARD_WIDGET_REGISTRY.map((w) => ({ id: w.id, visible: true }));

export const DEFAULT_UI_CUSTOMIZATION: UiCustomizationState = {
  version: 1,
  themeId: 'paper_light',
  layoutId: 'sidebar',
  density: 'comfort',
  enabledModules: {
    research: [...DEFAULT_RESEARCH_MODULES],
    short_term: [...DEFAULT_SHORT_TERM_MODULES],
  },
  pinnedModules: RESEARCH_ONLY_MODE
    ? ['dashboard', 'market_temp', 'watchlist', 'etf_flow', 'technical', 'ledger']
    : ['dashboard', 'market_temp', 'watchlist', 'st_watch', 'etf_flow', 'ledger'],
  dashboardWidgets: DEFAULT_DASHBOARD_WIDGETS.map((x) => ({ ...x })),
  watchlistDefaultView: 'cards',
};

const STORAGE_KEY = 'srw_ui_customization_v1';
const MIGRATION_MARKET_TEMP_KEY = 'srw_ui_migrated_market_temp_v1';
const VALID_THEME_IDS = new Set<UiThemeId>(UI_THEMES.map((t) => t.id));
const VALID_LAYOUT_IDS = new Set<ShellLayoutId>(SHELL_LAYOUTS.map((l) => l.id));
const VALID_TAB_IDS = new Set<ActiveTab>(MODULE_REGISTRY.map((m) => m.id));
const VALID_WIDGET_IDS = new Set<DashboardWidgetId>(DASHBOARD_WIDGET_REGISTRY.map((w) => w.id));

function sanitizeModuleList(raw: unknown, fallback: ActiveTab[]): ActiveTab[] {
  if (!Array.isArray(raw)) return [...fallback];
  const dedup: ActiveTab[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && VALID_TAB_IDS.has(item as ActiveTab) && !dedup.includes(item as ActiveTab)) {
      dedup.push(item as ActiveTab);
    }
  }
  return dedup.length > 0 ? dedup : [...fallback];
}

function sanitizeDashboardWidgets(raw: unknown): { id: DashboardWidgetId; visible: boolean }[] {
  const seen = new Set<DashboardWidgetId>();
  const out: { id: DashboardWidgetId; visible: boolean }[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && VALID_WIDGET_IDS.has((item as any).id) && !seen.has((item as any).id)) {
        seen.add((item as any).id);
        out.push({ id: (item as any).id, visible: (item as any).visible !== false });
      }
    }
  }
  for (const def of DEFAULT_DASHBOARD_WIDGETS) {
    if (!seen.has(def.id)) {
      out.push({ ...def });
    }
  }
  return out;
}

export function sanitizeUiCustomization(raw: unknown): UiCustomizationState {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, any>) : {};
  const themeId: UiThemeId = VALID_THEME_IDS.has(obj.themeId) ? obj.themeId : DEFAULT_UI_CUSTOMIZATION.themeId;
  const layoutId: ShellLayoutId = VALID_LAYOUT_IDS.has(obj.layoutId) ? obj.layoutId : DEFAULT_UI_CUSTOMIZATION.layoutId;
  const density: UiDensityId = obj.density === 'compact' || obj.density === 'comfort' ? obj.density : DEFAULT_UI_CUSTOMIZATION.density;
  const watchlistDefaultView: WatchlistViewMode =
    obj.watchlistDefaultView === 'cards' || obj.watchlistDefaultView === 'table' || obj.watchlistDefaultView === 'tv_split'
      ? obj.watchlistDefaultView
      : 'cards';
  const enabledRaw = obj.enabledModules && typeof obj.enabledModules === 'object' ? obj.enabledModules : {};

  return {
    version: 1,
    themeId,
    layoutId,
    density,
    enabledModules: {
      research: sanitizeModuleList(enabledRaw.research, DEFAULT_RESEARCH_MODULES),
      short_term: sanitizeModuleList(enabledRaw.short_term, DEFAULT_SHORT_TERM_MODULES),
    },
    pinnedModules: sanitizeModuleList(obj.pinnedModules, DEFAULT_UI_CUSTOMIZATION.pinnedModules).slice(0, 8),
    dashboardWidgets: sanitizeDashboardWidgets(obj.dashboardWidgets),
    watchlistDefaultView,
  };
}

function insertModuleAfter(list: ActiveTab[], modId: ActiveTab, afterId: ActiveTab): ActiveTab[] {
  if (list.includes(modId)) return list;
  const idx = list.indexOf(afterId);
  if (idx >= 0) {
    return [...list.slice(0, idx + 1), modId, ...list.slice(idx + 1)];
  }
  return [modId, ...list];
}

export function loadUiCustomization(): UiCustomizationState {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = sanitizeUiCustomization(JSON.parse(raw));
      if (localStorage.getItem(MIGRATION_MARKET_TEMP_KEY) !== '1') {
        const migrated: UiCustomizationState = {
          ...parsed,
          enabledModules: {
            research: insertModuleAfter(parsed.enabledModules.research, 'market_temp', 'dashboard'),
            short_term: insertModuleAfter(parsed.enabledModules.short_term, 'market_temp', 'st_watch'),
          },
          pinnedModules: insertModuleAfter(parsed.pinnedModules, 'market_temp', 'dashboard').slice(0, 8),
        };
        saveUiCustomization(migrated);
        localStorage.setItem(MIGRATION_MARKET_TEMP_KEY, '1');
        return migrated;
      }
      return parsed;
    }
    localStorage.setItem(MIGRATION_MARKET_TEMP_KEY, '1');
    // 无缝迁移历史 srw-theme 偏好，避免已有用户首次升级丢暗黑模式
    const legacyTheme = localStorage.getItem('srw-theme');
    if (legacyTheme === 'dark') {
      return { ...DEFAULT_UI_CUSTOMIZATION, themeId: 'midnight_dark' };
    }
  } catch {
    // ignore storage errors
  }
  return { ...DEFAULT_UI_CUSTOMIZATION };
}

export function saveUiCustomization(state: UiCustomizationState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    const baseMode = getThemeBaseMode(state.themeId);
    localStorage.setItem('srw-theme', baseMode);
  } catch {
    // ignore storage quota errors
  }
}

export function getThemeBaseMode(themeId: UiThemeId): 'light' | 'dark' {
  const found = UI_THEMES.find((t) => t.id === themeId);
  return found ? found.baseMode : 'light';
}

export function applyUiCustomizationToDom(state: UiCustomizationState): void {
  if (typeof document === 'undefined') return;
  const el = document.documentElement;
  const baseMode = getThemeBaseMode(state.themeId);
  el.setAttribute('data-theme', baseMode);
  el.setAttribute('data-ui-theme', state.themeId);
  el.setAttribute('data-layout', state.layoutId);
  el.setAttribute('data-density', state.density);
  el.style.removeProperty('background-color');
  el.style.removeProperty('color');
}

export function getChartPaletteForTheme(themeId: UiThemeId): ChartSurfacePalette {
  if (themeId === 'tv_dark') {
    return {
      themeId,
      isDark: true,
      canvasBg: '#131722',
      gridColor: 'rgba(42, 46, 57, 0.78)',
      axisBorder: '#2a2e39',
      axisText: '#787b86',
      crosshairLine: '#758696',
      crosshairLabelBg: '#2a2e39',
      crosshairLabelText: '#f0f3fa',
      tooltipBg: 'rgba(30, 34, 45, 0.94)',
      tooltipBorder: '#363a45',
      tooltipText: '#d1d4dc',
      tooltipMuted: '#787b86',
      separatorColor: '#2a2e39',
      vwapColor: '#f59e0b',
    };
  }
  if (themeId === 'tv_light') {
    return {
      themeId,
      isDark: false,
      canvasBg: '#ffffff',
      gridColor: 'rgba(224, 227, 235, 0.78)',
      axisBorder: '#e0e3eb',
      axisText: '#6a6d78',
      crosshairLine: '#9598a1',
      crosshairLabelBg: '#131722',
      crosshairLabelText: '#ffffff',
      tooltipBg: 'rgba(255, 255, 255, 0.96)',
      tooltipBorder: '#d1d4dc',
      tooltipText: '#131722',
      tooltipMuted: '#6a6d78',
      separatorColor: '#e0e3eb',
      vwapColor: '#d97706',
    };
  }
  if (themeId === 'midnight_dark') {
    return {
      themeId,
      isDark: true,
      canvasBg: '#0d121a',
      gridColor: 'rgba(36, 48, 68, 0.72)',
      axisBorder: '#243044',
      axisText: '#94a3b8',
      crosshairLine: '#64748b',
      crosshairLabelBg: '#1e293b',
      crosshairLabelText: '#f8fafc',
      tooltipBg: 'rgba(13, 18, 26, 0.94)',
      tooltipBorder: '#243044',
      tooltipText: '#cbd5e1',
      tooltipMuted: '#7c8ea4',
      separatorColor: '#243044',
      vwapColor: '#f59e0b',
    };
  }
  // paper_light
  return {
    themeId: 'paper_light',
    isDark: false,
    canvasBg: '#fcfbf8',
    gridColor: 'rgba(203, 213, 225, 0.55)',
    axisBorder: '#d6d2c4',
    axisText: '#64748b',
    crosshairLine: '#475569',
    crosshairLabelBg: '#14365d',
    crosshairLabelText: '#ffffff',
    tooltipBg: 'rgba(255, 255, 255, 0.96)',
    tooltipBorder: '#cbc6b8',
    tooltipText: '#16202a',
    tooltipMuted: '#6b7280',
    separatorColor: '#d6d2c4',
    vwapColor: '#d97706',
  };
}

export function getActiveChartPalette(): ChartSurfacePalette {
  if (typeof document !== 'undefined') {
    const uiAttr = document.documentElement.getAttribute('data-ui-theme') as UiThemeId | null;
    if (uiAttr && VALID_THEME_IDS.has(uiAttr)) {
      return getChartPaletteForTheme(uiAttr);
    }
    const baseAttr = document.documentElement.getAttribute('data-theme');
    if (baseAttr === 'dark') return getChartPaletteForTheme('midnight_dark');
  }
  return getChartPaletteForTheme('paper_light');
}

export function exportUiCustomizationJson(state: UiCustomizationState): string {
  return JSON.stringify(
    {
      schema: 'srw.ui-customization.v1',
      exportedAt: new Date().toISOString(),
      customization: state,
    },
    null,
    2
  );
}

export function parseUiCustomizationJson(rawText: string): UiCustomizationState {
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('配置文件格式无效（非 JSON 对象）');
  }
  const inner = parsed.customization && typeof parsed.customization === 'object' ? parsed.customization : parsed;
  if (!inner.themeId && !inner.layoutId && !inner.enabledModules) {
    throw new Error('未检测到有效的外观/布局/模块字段');
  }
  return sanitizeUiCustomization(inner);
}
