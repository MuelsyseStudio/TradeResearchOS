'use strict';

/**
 * Stage 4C · Node ↔ Python (quant_engine) 量化回测与 DuckDB 数据仓桥接层
 *
 * 设计原则：
 * 1. 零破坏与零 Python 容错：未安装 Python 时模块正常加载、工作台其他所有页面零报错；
 * 2. 强制 UTF-8 + NDJSON 流式进度：向 job-runner 实时回传 pct / stage / logs，并支持一键取消终止子进程；
 * 3. DuckDB 单写锁串行保护：写操作（sync / import-csv）串行排队，读操作（summary / bars / backtest）支持多并发只读；
 * 4. 复用 Stage 1 数据源配置（Tushare/自定义REST）与三库风控数据（卡片174黑名单 / 情绪周期 / 方法论卡片 AI 策略生成）。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const ledger = require('./strategy-iteration-ledger.cjs');
const { spawn, spawnSync } = require('node:child_process');

const {
  APP_ROOT,
  PATHS,
  getActiveProjectRootReadOnly,
  resolveStateFileNoCreate,
  resolveStateSubDirNoCreate,
} = require('./app-paths.cjs');
const { getEditionInfo, isResearchInstaller } = require('./edition.cjs');
const { startJob, getJob, registerRetryHandler } = require('./job-runner.cjs');
const { prepareWindowsPython } = require('./quant-runtime.cjs');
const {
  sendWarmRequest,
  cancelWarmRequest,
  isWarmWorkerBusy,
  getWarmWorkerStatus,
  shutdownWarmWorker,
} = require('./quant-worker-client.cjs');
const { buildQuantSkillPromptContext, getQuantSkillManifest } = require('./quant-skill-loader.cjs');
const {
  buildDbHandoffEnv,
  withDbHandoffLock,
  isDbWriteLocked,
  getDbWriteLockOwner,
} = require('./duckdb-lock-manager.cjs');
const {
  enqueueDuckWrite,
  enqueueQueuedWriteJob,
  getDuckWriteQueueStatus,
} = require('./duck-write-queue.cjs');
const {
  normalizeScreenerRuleSpec,
  buildScreenerFiltersFromParams,
} = require('./quant-screener-spec.cjs');
const {
  resolveWorkspaceContextReadOnly,
  assertWorkspaceHeaderOrTargetMatches,
  bindBacktestSpecWorkspace,
  writeBacktestWorkspaceOwnerMarker,
  isBacktestArchiveOwnedByWorkspace,
  assertBacktestArchiveWorkspaceOwnership,
} = require('./open-api-auth.cjs');

const ENGINE_ROOT = path.join(APP_ROOT, 'quant_engine');
const TEMPLATES_DIR = path.join(ENGINE_ROOT, 'quant_engine', 'templates');
const CONFIG_FILE = resolveStateFileNoCreate('quant-config.local.json');
const DEFAULT_DATA_DIR = resolveStateSubDirNoCreate('quant_data');

function resolveQuantJobWorkspaceId(opts = {}) {
  const raw = opts?.workspaceId || opts?.workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot || '';
  const trimmed = String(raw || '').trim();
  return trimmed ? path.resolve(trimmed) : '';
}

function resolveBacktestWorkspaceTarget(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  if (options.workspace && typeof options.workspace === 'object' && options.workspace.workspaceId) {
    return options.workspace;
  }
  const rawWsId = typeof options.workspaceId === 'string' ? options.workspaceId.trim() : '';
  const rawWsRoot = typeof options.workspaceRoot === 'string' ? options.workspaceRoot.trim() : '';
  const isHashId = /^(ws|sub)-[a-f0-9]{12}$/.test(rawWsId);
  return resolveWorkspaceContextReadOnly({
    ...(isHashId ? { workspaceId: rawWsId } : {}),
    ...(rawWsRoot ? { workspaceRoot: rawWsRoot } : !isHashId && rawWsId ? { workspaceRoot: rawWsId } : {}),
    ...(typeof options.stateDir === 'string' && options.stateDir.trim() ? { stateDir: options.stateDir.trim() } : {}),
  });
}

function resolveBacktestIsolationConfig(opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  return {
    strictWorkspaceIsolation: options.strictWorkspaceIsolation !== false,
    allowLegacyShared: options.allowLegacyShared === true,
    targetWorkspace: resolveBacktestWorkspaceTarget(options),
  };
}

function assertNotReplayQuantWrite(payload, blockedMessage = '历史回溯模式下禁止修改实时量化配置或发起写任务') {
  if (!payload || typeof payload !== 'object') return;
  const replay =
    payload.isReplaying === true ||
    payload.isReplaying === 'true' ||
    payload.replay === true ||
    payload.replay === 'true' ||
    payload.replayActive === true ||
    payload.replayActive === 'true' ||
    (payload.asOfDate !== undefined && payload.asOfDate !== null && String(payload.asOfDate).trim() !== '') ||
    (payload.replayAsOfDate !== undefined &&
      payload.replayAsOfDate !== null &&
      String(payload.replayAsOfDate).trim() !== '');
  if (replay) {
    throw Object.assign(new Error(blockedMessage), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }
}

const UNIVERSE_MARKET_MAP = {
  cn_hs300: 'CN',
  cn_zz500: 'CN',
  cn_zz1000: 'CN',
  cn_sh: 'CN',
  cn_cyb: 'CN',
  cn_kc50: 'CN',
  cn_tech: 'CN',
  cn_all: 'CN',
  cn_etf: 'CN',
  us_sp500: 'US',
  us_ndx100: 'US',
  us_dji: 'US',
  us_sox: 'US',
  us_iwm: 'US',
  us_etf: 'US',
  us_core: 'US',
  hk_hsi: 'HK',
  hk_hstech: 'HK',
  hk_hscei: 'HK',
  hk_core: 'HK',
};

const UNIVERSE_LABELS = {
  cn_hs300: '沪深300',
  cn_zz500: '中证500',
  cn_zz1000: '中证1000',
  cn_sh: '上证指数',
  cn_cyb: '创业板指',
  cn_kc50: '科创50',
  cn_tech: '双创科技',
  cn_all: '沪深全 A 股',
  cn_etf: 'A股核心ETF',
  us_sp500: '标普500',
  us_ndx100: '纳指100',
  us_dji: '道琼斯',
  us_sox: '费城半导体',
  us_iwm: '罗素2000',
  us_etf: '美股行业/防御ETF',
  us_core: '美股核心池',
  hk_hsi: '恒生指数',
  hk_hstech: '恒生科技',
  hk_hscei: '国企指数',
  hk_core: '港股核心池',
};

function formatUniverseDisplayLabel(universeId) {
  const uid = String(universeId || '').trim().toLowerCase();
  if (!uid || uid === 'duckdb_all' || uid === 'all') return '全量本地特征';
  return UNIVERSE_LABELS[uid] || uid;
}

function sanitizeQuantDisplayText(raw) {
  if (!raw) return '';
  return String(raw)
    .replace(/duckdb_all/gi, '本地行情仓全库')
    .replace(/duckdb/gi, '本地行情仓')
    .replace(/sqlite[0-9]*/gi, '本地索引库')
    .replace(/fts5/gi, '全文索引')
    .replace(/kb[\s_-]*v2/gi, '知识索引')
    .replace(/(?<![A-Za-z])ssot/gi, '主库真源')
    .replace(/(?<![A-Za-z])hlg/gi, '深度解析');
}

const PRIVATE_FUND_SPEC_KEYS = [
  'universeId',
  'risk',
  'factorWeights',
  'filters',
  'winsorMad',
  'standardize',
  'neutralizeIndustry',
  'neutralizeSize',
  'minFactorCoverage',
  'rebalanceDays',
  'rebalanceSchedule',
  'buyTopN',
  'holdTopM',
  'shortTopN',
  'shortHoldTopM',
  'driftBandPct',
  'allocator',
  'volLookback',
  'covShrinkage',
  'targetAnnualVol',
  'kellyFraction',
  'maxPositionPct',
  'maxSectorPct',
  'maxIndustryWeight',
  'max_industry_weight',
  'sectorCap',
  'sector_cap',
  'sectorConcentration',
  'industryTaxonomy',
  'industryLevel',
  'maxGrossExposure',
  'portfolioMode',
  'longGross',
  'shortGross',
  'shortBorrowAnnualRate',
  'regimeMaWindow',
  'regimeVolCap',
  'defensiveExposure',
  'defensiveSymbol',
  'ddReduceTriggerPct',
  'ddReduceFactor',
  'ddRecoverPct',
  'maxAdvParticipation',
  'impactCoeffBps',
  'retryTtlDays',
  'excludeSt',
  'minListDays',
  'minPrice',
  'maxPrice',
  'minAmountWan',
  'forwardDays',
  'nQuantiles',
  'walkForward',
];

const FALLBACK_QUANT_FACTORS = [
  { id: 'mom_5d', name: '5日动量', category: 'momentum', direction: 1, description: '5个交易日累计收益率（%）' },
  { id: 'mom_20d', name: '20日动量', category: 'momentum', direction: 1, description: '20个交易日累计收益率（%）' },
  { id: 'mom_60d', name: '60日动量', category: 'momentum', direction: 1, description: '60个交易日累计收益率（%）' },
  { id: 'mom_120d', name: '120日动量', category: 'momentum', direction: 1, description: '120个交易日累计收益率（%）' },
  { id: 'mom_12_1', name: '12减1月动量', category: 'momentum', direction: 1, description: '从252日前到21日前的收益率（%）' },
  { id: 'ma_bull_score', name: '均线多头', category: 'momentum', direction: 1, description: '收盘价、5/20/60日均线逐级多头条件达成比例' },
  { id: 'breakout_20d', name: '20日突破', category: 'momentum', direction: 1, description: '相对过去20个交易日最高价的偏离（%）' },
  { id: 'breakout_60d', name: '60日突破', category: 'momentum', direction: 1, description: '相对过去60个交易日最高价的偏离（%）' },
  { id: 'bias_5d', name: '5日乖离', category: 'momentum', direction: 1, description: '收盘价相对5日均线偏离（%）' },
  { id: 'bias_20d', name: '20日乖离', category: 'momentum', direction: 1, description: '收盘价相对20日均线偏离（%）' },
  { id: 'rev_5d', name: '5日反转', category: 'reversal', direction: 1, description: '5日收益率取负（%）' },
  { id: 'rsi_14', name: '14日RSI', category: 'reversal', direction: -1, description: 'Wilder 相对强弱指标（0–100）' },
  { id: 'bollinger_z_20d', name: '布林标准分', category: 'reversal', direction: -1, description: '收盘价相对20日均值的标准差倍数' },
  { id: 'vol_20d', name: '20日波动率', category: 'risk_liquidity', direction: -1, description: '20日收益样本标准差年化（%）' },
  { id: 'vol_60d', name: '60日波动率', category: 'risk_liquidity', direction: -1, description: '60日收益样本标准差年化（%）' },
  { id: 'atr_pct_14', name: '14日ATR', category: 'risk_liquidity', direction: -1, description: '14日平均真实波幅占收盘价比例（%）' },
  { id: 'turnover_20d', name: '20日换手率', category: 'risk_liquidity', direction: 1, description: '20日平均换手率（%）' },
  { id: 'log_amount_20d', name: '20日成交额', category: 'risk_liquidity', direction: 1, description: '20日平均成交额的自然对数' },
  { id: 'volume_ratio_20d', name: '20日量比', category: 'risk_liquidity', direction: 1, description: '当日成交量除以前20日均量' },
  { id: 'amihud_illiq_20d', name: 'Amihud非流动性', category: 'risk_liquidity', direction: -1, description: '近20日绝对收益率与成交额比值均值' },
  { id: 'ep_ttm', name: '盈利收益率', category: 'valuation', direction: 1, description: '正PE TTM倒数' },
  { id: 'bp_mrq', name: '账面市值比', category: 'valuation', direction: 1, description: '正PB MRQ倒数' },
  { id: 'sp_ttm', name: '销售市值比', category: 'valuation', direction: 1, description: '正PS TTM倒数' },
  { id: 'cfp_ttm', name: '现金流市值比', category: 'valuation', direction: 1, description: '正PCF TTM倒数' },
  { id: 'log_mktcap', name: '对数总市值', category: 'valuation', direction: 1, description: '当日总市值的自然对数' },
  { id: 'roe_pit', name: '披露ROE', category: 'fundamentals', direction: 1, description: '当时已披露的净资产收益率（%）' },
  { id: 'gross_margin_pit', name: '披露毛利率', category: 'fundamentals', direction: 1, description: '当时已披露的毛利率（%）' },
  { id: 'rev_yoy_pit', name: '披露营收增速', category: 'fundamentals', direction: 1, description: '当时已披露的营收同比（%）' },
  { id: 'profit_yoy_pit', name: '披露净利增速', category: 'fundamentals', direction: 1, description: '当时已披露的归母净利润同比（%）' },
  { id: 'ocf_to_profit_pit', name: '经营现金流/净利润', category: 'fundamentals', direction: 1, description: '同期间经营现金流除以正归母净利润' },
  { id: 'rd_intensity_pit', name: '披露研发强度', category: 'fundamentals', direction: 1, description: '同期间研发费用占营收比（%）' },
];

function buildFallbackPrivateFundTemplates() {
  const common = {
    strategyMode: 'quant_multi_factor',
    universeMode: 'panel_quant',
    freq: '1d',
    matchMode: 'next_open',
    portfolioMode: 'long_only',
    initialCash: 1_000_000,
    maxAdvParticipation: 0.1,
    impactCoeffBps: 12,
    driftBandPct: 0.02,
    maxGrossExposure: 0.95,
    maxPositionPct: 0.15,
    excludeSt: true,
    minListDays: 60,
    minFactorCoverage: 0.5,
  };
  const defs = [
    {
      id: 'pf_multifactor_index_enh',
      name: '多因子指数增强轮动',
      description: '动量、估值、已披露质量和低波动综合排序，行业与规模中性化，15/25 名排位缓冲。',
      settings: {
        factorWeights: { mom_60d: 0.25, mom_20d: 0.15, ep_ttm: 0.15, bp_mrq: 0.1, roe_pit: 0.15, gross_margin_pit: 0.1, vol_20d: 0.1 },
        neutralizeIndustry: true,
        neutralizeSize: true,
        rebalanceDays: 10,
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.25,
        allocator: 'equal_weight',
      },
    },
    {
      id: 'pf_momentum_regime',
      name: '趋势动量 + 大盘择时轮动',
      description: '60/20日动量与突破，基准趋势或波动恶化时降仓，采用反波动率加权。',
      settings: {
        factorWeights: { mom_60d: 0.45, mom_20d: 0.3, breakout_20d: 0.25 },
        allocator: 'inverse_volatility',
        volLookback: 20,
        regimeMaWindow: 120,
        regimeVolCap: 0.35,
        defensiveExposure: 0.3,
        ddReduceTriggerPct: 0.15,
        ddReduceFactor: 0.5,
        ddRecoverPct: 0.08,
        rebalanceSchedule: 'weekly',
        buyTopN: 12,
        holdTopM: 20,
      },
      marketSettings: { US: { defensiveSymbol: 'SHY.US' } },
    },
    {
      id: 'pf_garp_quality',
      name: 'GARP 基本面质量成长轮动',
      description: '按披露时点纳入 ROE、增速、研发强度与盈利收益率，月度按分数调仓。',
      settings: {
        factorWeights: { roe_pit: 0.25, rev_yoy_pit: 0.2, profit_yoy_pit: 0.2, ep_ttm: 0.25, rd_intensity_pit: 0.1 },
        filters: [{ field: 'roe_pit', op: '>=', value: 8 }],
        allocator: 'score_weighted',
        rebalanceSchedule: 'monthly',
        buyTopN: 15,
        holdTopM: 25,
        maxSectorPct: 0.3,
      },
    },
    {
      id: 'pf_short_reversal',
      name: '短期反转 / 统计套利',
      description: '5日反转与低 RSI，每 3 个交易日调仓，美股支持等量多空。',
      settings: {
        factorWeights: { rev_5d: 0.65, rsi_14: 0.35 },
        allocator: 'equal_weight',
        rebalanceDays: 3,
        buyTopN: 12,
        holdTopM: 18,
        minPrice: 3,
      },
      marketSettings: {
        CN: { filters: [{ field: 'turnover_20d', op: '>=', value: 0.5 }], minAmountWan: 3000 },
        US: { minAmountWan: 500 },
      },
      variants: {
        usLongShort: {
          market: 'US',
          portfolioMode: 'long_short',
          longGross: 1,
          shortGross: 1,
          maxGrossExposure: 2,
          shortTopN: 12,
          shortHoldTopM: 18,
        },
      },
    },
    {
      id: 'pf_etf_risk_parity',
      name: '行业 / 大类 ETF 风险平价轮动',
      description: '筛选趋势向上的行业或大类 ETF，以 ERC 配置并设 10% 年化波动率目标。',
      settings: {
        factorWeights: { mom_60d: 0.7, mom_20d: 0.3 },
        filters: [{ field: 'mom_60d', op: '>', value: 0 }],
        allocator: 'risk_parity',
        targetAnnualVol: 0.1,
        volLookback: 60,
        rebalanceSchedule: 'monthly',
        buyTopN: 8,
        holdTopM: 12,
        maxPositionPct: 0.3,
        maxSectorPct: 0.45,
        minAmountWan: 100,
      },
      marketSettings: { CN: { universeId: 'cn_etf' }, US: { universeId: 'us_etf' } },
    },
  ];
  return defs.map((tpl) => {
    const defaults = {};
    for (const [mkt, pool] of [
      ['CN', 'cn_hs300'],
      ['US', 'us_sp500'],
    ]) {
      defaults[mkt] = {
        ...common,
        market: mkt,
        universeId: pool,
        strategyId: tpl.id,
        strategyName: tpl.name,
        minAmountWan: mkt === 'CN' ? 1000 : 250,
        ...tpl.settings,
        ...(tpl.marketSettings?.[mkt] || {}),
      };
    }
    return {
      id: tpl.id,
      name: tpl.name,
      description: tpl.description,
      defaults,
      variants: tpl.variants || {},
    };
  });
}

let _cachedTemplatesCatalog = null;

const IS_WIN = process.platform === 'win32';
const RUNTIME_DIR = resolveStateFileNoCreate('quant-runtime');
const VENV_DIR = path.join(RUNTIME_DIR, 'venv');
const pythonInVenv = (root) => path.join(root, ...(IS_WIN ? ['Scripts', 'python.exe'] : ['bin', 'python']));
const VENV_PYTHON = pythonInVenv(VENV_DIR);
const LEGACY_VENV_PYTHON = pythonInVenv(path.join(ENGINE_ROOT, '.venv'));
const managedWindows = IS_WIN && process.arch === 'x64';
let activeSetupJob = null;

const BUILTIN_TEMPLATE_META = {
  dual_ma: {
    id: 'builtin_dual_ma',
    file: 'dual_ma.py',
    name: '双均线趋势跟踪 (MA5/MA20)',
    market: 'CN',
    description: 'MA5 上穿 MA20 时建仓，下穿时离场。90% 目标总仓按可用持仓名额等分。',
    cardRefs: ['053', '062'],
    defaultParams: { fast: 5, slow: 20, weight: 0.45 },
  },
  rsi_rebound: {
    id: 'builtin_rsi_rebound',
    file: 'rsi_rebound.py',
    name: 'RSI 超卖反弹 (带止损/趋势退出)',
    market: 'CN',
    description: 'RSI(14) 不高于 30 时买入，不低于 72 时平仓；内置 8% 硬止损与跌破 MA60 趋势止损退出，防止单边熊市深套。',
    cardRefs: ['054', '055'],
    defaultParams: { rsi_period: 14, oversold: 30, overbought: 72, trend_ma: 60, stop_loss_pct: 0.08, trend_exit: true, weight: 0.45 },
  },
  bias_2n_stop: {
    id: 'builtin_bias_2n_stop',
    file: 'bias_2n_stop.py',
    name: '乖离过滤 + 2×ATR 动态跟踪止损 (方法论融合)',
    market: 'CN',
    description: '收盘站上走平或上行的 MA20、不低于 MA5，且 MA5 乖离不超过 8% 时买入。2×ATR(14) 跟踪止损，乖离达到 15% 或跌破 MA20 时退出。90% 目标总仓按可用持仓名额等分。',
    cardRefs: ['053', '054', '061', '196'],
    defaultParams: { ma_trend: 20, ma5_bias_max: 8, ma5_bias_take_profit: 15, atr_mult: 2, weight: 0.40 },
  },
  trend_filter_200: {
    id: 'builtin_trend_filter_200',
    file: 'trend_filter_200.py',
    name: '200日均线趋势过滤',
    market: 'CN',
    description: '收盘站上 MA200 时顺势持有，跌破 MA200 时空仓避险；低换手、强回撤控制。单标运行建议调高单票仓位上限。',
    cardRefs: ['053', '062'],
    defaultParams: { trend_ma: 200, weight: 0.95 },
    defaultRisk: { maxPositionPct: 0.95 },
  },
  vol_targeted_trend: {
    id: 'builtin_vol_targeted_trend',
    file: 'vol_targeted_trend.py',
    name: '目标波动率趋势择时 (MA200 + 12% Vol)',
    market: 'CN',
    description: '仅在收盘站上 MA200 时持仓，按近 20 日实现波动率动态缩放至 12% 年化目标波动率（10% 缓冲带降换手），兼顾趋势收益与极端回撤控制。',
    cardRefs: ['001', '053', '061'],
    defaultParams: { trend_ma: 200, vol_window: 20, target_annual_vol: 0.12, max_weight: 0.95, rebalance_band: 0.10 },
    defaultRisk: { maxPositionPct: 0.95 },
  },
};

function normalizeAccelMode(raw) {
  const v = String(raw || '').trim().toLowerCase();
  return ['auto', 'cpu', 'gpu', 'off'].includes(v) ? v : 'auto';
}

function loadQuantConfig() {
  const defaults = {
    pythonPath: '',
    dataDir: DEFAULT_DATA_DIR,
    defaultMarket: 'CN',
    defaultInitialCash: 1000000,
    accelMode: 'auto',
    accelWorkers: 0,
    accelNumba: true,
    accelWorkerCache: true,
    accelGpuThreshold: 0,
    secContactName: '',
    secContactEmail: '',
    updatedAt: null,
  };
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      return {
        ...defaults,
        ...raw,
        dataDir: raw.dataDir && String(raw.dataDir).trim() ? path.resolve(String(raw.dataDir).trim()) : DEFAULT_DATA_DIR,
        pythonPath: typeof raw.pythonPath === 'string' ? raw.pythonPath.trim() : '',
        accelMode: normalizeAccelMode(raw.accelMode),
        accelWorkers: Number.isFinite(Number(raw.accelWorkers))
          ? Math.max(0, Math.min(64, Math.trunc(Number(raw.accelWorkers))))
          : 0,
        accelNumba: raw.accelNumba !== false,
        accelWorkerCache: raw.accelWorkerCache !== false,
        accelGpuThreshold: Number.isFinite(Number(raw.accelGpuThreshold))
          ? Math.max(0, Math.min(100_000_000, Math.trunc(Number(raw.accelGpuThreshold))))
          : 0,
        secContactName: typeof raw.secContactName === 'string' ? raw.secContactName.trim() : '',
        secContactEmail: typeof raw.secContactEmail === 'string' ? raw.secContactEmail.trim() : '',
      };
    }
  } catch {
    // fallback
  }
  return defaults;
}

const UNC_PATH_RE = /^(?:\\\\|\/\/)/;
const CONTROL_CHAR_RE = /[\0\r\n]/;
const ALLOWED_PYTHON_BASENAME_RE = /^python(?:3(?:\.\d{1,2})?)?(?:\.exe)?$/i;

function validateQuantPythonPath(rawPath) {
  const trimmed = String(rawPath ?? '').trim();
  if (!trimmed) return '';
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw Object.assign(new Error('自定义 Python 路径包含非法控制字符'), {
      statusCode: 400,
      code: 'INVALID_PYTHON_PATH',
    });
  }
  if (UNC_PATH_RE.test(trimmed)) {
    throw Object.assign(new Error('禁止将网络 UNC/SMB 路径配置为 Python 可执行文件'), {
      statusCode: 400,
      code: 'INVALID_PYTHON_PATH',
    });
  }
  if (/[\\/]$/.test(trimmed)) {
    throw Object.assign(new Error('自定义 Python 路径必须指向可执行文件，不能为目录路径'), {
      statusCode: 400,
      code: 'INVALID_PYTHON_PATH',
    });
  }
  const baseName = trimmed.split(/[\\/]/).pop() || '';
  if (!ALLOWED_PYTHON_BASENAME_RE.test(baseName)) {
    throw Object.assign(
      new Error(`自定义 Python 可执行文件名不合法（仅允许 python / python3 及可选 .exe，收到：${baseName || trimmed}）`),
      {
        statusCode: 400,
        code: 'INVALID_PYTHON_PATH',
      }
    );
  }
  return trimmed;
}

// SEC EDGAR asks every automated client to identify itself with a real contact
// (https://www.sec.gov/os/accessing-edgar-data). The user supplies their own; nothing is built in.
const SEC_CONTACT_EMAIL_RE = /^[^\s@<>()"',;]+@[^\s@<>()"',;]+\.[^\s@<>()"',;]+$/;
const SEC_CONTACT_NAME_RE = /^[^\0-\x1f<>"]{0,80}$/;

function validateSecContactEmail(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.length > 254 || !SEC_CONTACT_EMAIL_RE.test(trimmed)) {
    throw Object.assign(new Error('SEC 联系邮箱格式无效 / Invalid SEC contact email'), {
      statusCode: 400,
      code: 'INVALID_SEC_CONTACT',
    });
  }
  if (/@example\.(com|org|net)$/i.test(trimmed)) {
    throw Object.assign(new Error('请填写您本人的真实联系邮箱 / Please enter your own contact email, not an example address'), {
      statusCode: 400,
      code: 'INVALID_SEC_CONTACT',
    });
  }
  return trimmed;
}

function validateSecContactName(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!SEC_CONTACT_NAME_RE.test(trimmed)) {
    throw Object.assign(new Error('SEC 联系人名称过长或含非法字符 / Invalid SEC contact name'), {
      statusCode: 400,
      code: 'INVALID_SEC_CONTACT',
    });
  }
  return trimmed;
}

/** User-Agent for SEC EDGAR built from the user's own contact, or '' when none is set. */
function buildSecUserAgent(cfg) {
  const email = String(cfg?.secContactEmail || '').trim();
  if (!email) return '';
  const name = String(cfg?.secContactName || '').trim();
  return `${name || 'TradeResearchOS user'} ${email}`;
}

function validateQuantDataDir(rawDir) {
  const trimmed = String(rawDir ?? '').trim();
  if (!trimmed) return DEFAULT_DATA_DIR;
  if (CONTROL_CHAR_RE.test(trimmed)) {
    throw Object.assign(new Error('量化数据目录路径包含非法控制字符'), {
      statusCode: 400,
      code: 'INVALID_DATA_DIR',
    });
  }
  if (UNC_PATH_RE.test(trimmed)) {
    throw Object.assign(new Error('禁止将网络 UNC/SMB 路径配置为本地量化数据目录'), {
      statusCode: 400,
      code: 'INVALID_DATA_DIR',
    });
  }
  return path.resolve(trimmed);
}

function saveQuantConfig(patch = {}) {
  assertNotReplayQuantWrite(patch, '历史回溯模式下禁止修改量化环境配置');
  const cur = loadQuantConfig();
  const next = { ...cur };
  if (typeof patch.pythonPath === 'string') {
    next.pythonPath = validateQuantPythonPath(patch.pythonPath);
  }
  if (typeof patch.dataDir === 'string') {
    next.dataDir = validateQuantDataDir(patch.dataDir);
  }
  if (typeof patch.defaultMarket === 'string' && patch.defaultMarket.trim()) {
    next.defaultMarket = patch.defaultMarket.trim().toUpperCase();
  }
  if (patch.defaultInitialCash !== undefined && Number.isFinite(Number(patch.defaultInitialCash))) {
    next.defaultInitialCash = Math.max(1000, Number(patch.defaultInitialCash));
  }
  if (patch.accelMode !== undefined) {
    next.accelMode = normalizeAccelMode(patch.accelMode);
  }
  if (patch.accelWorkers !== undefined && Number.isFinite(Number(patch.accelWorkers))) {
    next.accelWorkers = Math.max(0, Math.min(64, Math.trunc(Number(patch.accelWorkers))));
  }
  if (typeof patch.accelNumba === 'boolean') {
    next.accelNumba = patch.accelNumba;
  }
  if (typeof patch.accelWorkerCache === 'boolean') {
    next.accelWorkerCache = patch.accelWorkerCache;
    if (!patch.accelWorkerCache) {
      shutdownWarmWorker();
    }
  }
  if (patch.accelGpuThreshold !== undefined && Number.isFinite(Number(patch.accelGpuThreshold))) {
    next.accelGpuThreshold = Math.max(0, Math.min(100_000_000, Math.trunc(Number(patch.accelGpuThreshold))));
  }
  if (typeof patch.secContactEmail === 'string') {
    next.secContactEmail = validateSecContactEmail(patch.secContactEmail);
  }
  if (typeof patch.secContactName === 'string') {
    next.secContactName = validateSecContactName(patch.secContactName);
  }
  next.updatedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(CONFIG_FILE), { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function canonicalizePathPreserveCase(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  let ancestor = path.resolve(rawPath);
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(ancestor), ...tail.reverse());
    } catch (err) {
      if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return path.join(ancestor, ...tail.reverse());
      tail.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function getDataDirReadOnly(overrideDataDir = null) {
  if (overrideDataDir && String(overrideDataDir).trim()) {
    return path.resolve(String(overrideDataDir).trim());
  }
  const cfg = loadQuantConfig();
  return path.resolve(cfg.dataDir || DEFAULT_DATA_DIR);
}

function getMarketDuckDbPath(dataDir = null) {
  return path.join(getDataDirReadOnly(dataDir), 'duckdb', 'market.duckdb');
}

function getFundamentalsDuckDbPath(dataDir = null) {
  return path.join(getDataDirReadOnly(dataDir), 'duckdb', 'fundamentals.duckdb');
}

function getDataDirDuckDbPaths(dataDir = null) {
  const dir = getDataDirReadOnly(dataDir);
  return [getMarketDuckDbPath(dir), getFundamentalsDuckDbPath(dir)];
}

function getDataDir() {
  const dir = getDataDirReadOnly();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getStrategiesDirReadOnly() {
  return path.join(getDataDirReadOnly(), 'strategies');
}

function getStrategiesDir() {
  const dir = getStrategiesDirReadOnly();
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function getRunsDirReadOnly() {
  return path.join(getDataDirReadOnly(), 'runs');
}

function resolveTrustedRunsDir({ create = false, runsDir = null } = {}) {
  const realpath = fs.realpathSync.native || fs.realpathSync;
  const samePath = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  const explicitRunsDir = typeof runsDir === 'string' && runsDir.trim() ? path.resolve(runsDir.trim()) : null;
  let parentDir;
  let leafName;
  if (explicitRunsDir) {
    parentDir = path.dirname(explicitRunsDir);
    leafName = path.basename(explicitRunsDir);
    if (create && !fs.existsSync(parentDir)) {
      fs.mkdirSync(parentDir, { recursive: true });
    }
  } else {
    parentDir = create ? getDataDir() : path.resolve(getDataDirReadOnly());
    leafName = 'runs';
  }
  const parentStat = fs.statSync(parentDir, { throwIfNoEntry: false });
  if (!parentStat?.isDirectory()) return null;
  const realParentDir = realpath(parentDir);
  const targetRunsDir = path.join(realParentDir, leafName);
  const runsStat = fs.lstatSync(targetRunsDir, { throwIfNoEntry: false });
  if (runsStat) {
    if (!runsStat.isDirectory() || runsStat.isSymbolicLink() || !samePath(realpath(targetRunsDir), targetRunsDir)) {
      return null;
    }
    return targetRunsDir;
  }
  if (!create) return null;
  fs.mkdirSync(targetRunsDir, { recursive: true });
  const createdStat = fs.lstatSync(targetRunsDir, { throwIfNoEntry: false });
  if (!createdStat?.isDirectory() || createdStat.isSymbolicLink() || !samePath(realpath(targetRunsDir), targetRunsDir)) {
    return null;
  }
  return targetRunsDir;
}

function getRunsDir() {
  const dir = resolveTrustedRunsDir({ create: true });
  if (!dir) {
    throw Object.assign(new Error('量化归档目录 runs 不可为符号链接或目录联接'), { statusCode: 400 });
  }
  return dir;
}

function buildPythonEnv(extraEnv = null) {
  const existingPyPath = process.env.PYTHONPATH || '';
  const pyPath = existingPyPath ? `${ENGINE_ROOT}${path.delimiter}${existingPyPath}` : ENGINE_ROOT;
  const ed = getEditionInfo();
  const qCfg = loadQuantConfig();
  const secUserAgent = process.env.SRW_SEC_USER_AGENT || buildSecUserAgent(qCfg);
  return {
    ...process.env,
    PYTHONPATH: pyPath,
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    SRW_EDITION: ed.edition,
    SRW_RESEARCH_DISTRIBUTION: isResearchInstaller ? '1' : '0',
    SRW_ACCEL_MODE: process.env.SRW_ACCEL_MODE || qCfg.accelMode || 'auto',
    SRW_ACCEL_WORKERS: process.env.SRW_ACCEL_WORKERS || String(qCfg.accelWorkers ?? 0),
    SRW_ACCEL_NUMBA: process.env.SRW_ACCEL_NUMBA || (qCfg.accelNumba === false ? '0' : '1'),
    SRW_ACCEL_WORKER_CACHE: process.env.SRW_ACCEL_WORKER_CACHE || (qCfg.accelWorkerCache === false ? '0' : '1'),
    SRW_ACCEL_GPU_THRESHOLD: process.env.SRW_ACCEL_GPU_THRESHOLD || String(qCfg.accelGpuThreshold ?? 0),
    ...(secUserAgent ? { SRW_SEC_USER_AGENT: secUserAgent } : {}),
    ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}),
  };
}

function parsePythonVersion(text) {
  const m = String(text || '').match(/Python\s+(\d+)\.(\d+)\.(\d+)/i);
  if (!m) return null;
  return {
    raw: `${m[1]}.${m[2]}.${m[3]}`,
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
  };
}

function probePythonExecutable(exe, extraArgs = []) {
  try {
    const trimmedExe = String(exe || '').trim();
    if (!trimmedExe || UNC_PATH_RE.test(trimmedExe) || CONTROL_CHAR_RE.test(trimmedExe)) return null;
    const pyEnv = buildPythonEnv();
    const r = spawnSync(trimmedExe, [...extraArgs, '-B', '--version'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      env: pyEnv,
    });
    if (r.error || r.status !== 0) return null;
    const ver = parsePythonVersion(`${r.stdout || ''} ${r.stderr || ''}`);
    if (!ver) return null;
    if (ver.major < 3 || (ver.major === 3 && ver.minor < 10)) return null;
    // Resolve absolute executable path
    const pRes = spawnSync(trimmedExe, [...extraArgs, '-B', '-c', 'import sys; print(sys.executable)'], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true,
      env: pyEnv,
    });
    const absPath = pRes.status === 0 && pRes.stdout ? pRes.stdout.trim().split(/\r?\n/)[0] : trimmedExe;
    return { executable: absPath, version: ver.raw };
  } catch {
    return null;
  }
}

function findSystemPython() {
  const candidates = IS_WIN
    ? [
        ['py', ['-3']],
        ['python', []],
        ['python3', []],
      ]
    : [
        ['python3', []],
        ['python', []],
      ];
  for (const [cmd, args] of candidates) {
    const probed = probePythonExecutable(cmd, args);
    if (probed) return probed;
  }
  return null;
}

function resolvePythonExecutable(overridePath = null) {
  const cfg = loadQuantConfig();
  const custom = overridePath !== null ? String(overridePath || '').trim() : cfg.pythonPath;

  // 1. 用户显式配置了 pythonPath -> 严格校验该路径（便于诊断和零 Python 回退测试）
  if (custom) {
    const probed = probePythonExecutable(custom);
    if (probed) {
      return { found: true, source: 'custom', ...probed, isVenv: false };
    }
    return {
      found: false,
      source: 'custom',
      reason: `自定义 Python 路径不可用或版本低于 3.10：${custom}`,
    };
  }

  // 1b. 环境变量 SRW_PYTHON_BIN（与 resolvePythonExecutableAsync 对齐，在未显式覆盖时优先使用）
  const envPython = overridePath === null ? String(process.env.SRW_PYTHON_BIN || '').trim() : '';
  if (envPython) {
    const probed = probePythonExecutable(envPython);
    if (probed) {
      return { found: true, source: 'env', ...probed, isVenv: false };
    }
  }

  // Keep previous source-tree and installed environments working until a migration or repair.
  for (const candidate of [VENV_PYTHON, LEGACY_VENV_PYTHON]) {
    if (!fs.existsSync(candidate)) continue;
    const probed = probePythonExecutable(candidate);
    if (probed) {
      return { found: true, source: 'venv', ...probed, isVenv: true };
    }
  }

  // 3. 回退本机系统 Python >= 3.10
  const sysPy = findSystemPython();
  if (sysPy) {
    return { found: true, source: 'system', ...sysPy, isVenv: false };
  }

  return {
    found: false,
    source: 'none',
    reason: managedWindows ? '点「初始化量化环境」后，工作台将下载并配置专用 Python 和数据依赖。' :
      '未检测到 Python 3.10+。请安装 Python 或指定本地 Python 路径。',
  };
}

const activeQuantChildren = new Map(); // child -> { pid, grouped }

function registerActiveQuantChild(child, { grouped = false } = {}) {
  if (!child || !child.pid) return () => {};
  activeQuantChildren.set(child, { pid: child.pid, grouped: Boolean(grouped) });
  const unregister = () => {
    activeQuantChildren.delete(child);
  };
  child.once('exit', unregister);
  child.once('close', unregister);
  child.once('error', unregister);
  return unregister;
}

function getActiveQuantChildCount() {
  return activeQuantChildren.size;
}

function killProcessTree(pid, { grouped = false, force = false, onExit = false } = {}) {
  if (!pid) return;
  if (IS_WIN) {
    const killChild = () => {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
    };
    try {
      if (onExit) {
        const res = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 3000,
          stdio: 'ignore',
        });
        if (res.error || res.status !== 0) killChild();
        return;
      }
      const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      killer.once('error', killChild);
      killer.once('close', (code) => { if (code !== 0) killChild(); });
      killer.unref?.();
    } catch {
      killChild();
    }
    return;
  }
  try {
    process.kill(grouped ? -pid : pid, force || onExit ? 'SIGKILL' : 'SIGTERM');
  } catch {
    // Already exited.
  }
}

process.on('exit', () => {
  for (const [child, entry] of activeQuantChildren.entries()) {
    if (!entry?.pid || child.exitCode !== null) continue;
    killProcessTree(entry.pid, { grouped: entry.grouped, force: true, onExit: true });
  }
  activeQuantChildren.clear();
});

function watchPythonChild(child, { timeoutMs, signal, onCancel, timeoutMessage, finish, idleTimeout = false }) {
  let settled = false;
  let stopReason = null;
  let graceTimer;
  let resolveClosed;
  const closePromise = new Promise((r) => {
    resolveClosed = r;
  });
  const settle = (error, code) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(graceTimer);
    signal?.removeEventListener('abort', cancel);
    try {
      finish(error, code);
    } finally {
      resolveClosed();
    }
  };
  const stop = (error) => {
    if (settled) return closePromise;
    if (!stopReason) {
      stopReason = error;
      clearTimeout(timer);
      killProcessTree(child.pid, { grouped: true });
      graceTimer = setTimeout(() => {
        killProcessTree(child.pid, { grouped: true, force: true });
      }, 1500);
      graceTimer.unref?.();
    }
    return closePromise;
  };
  const cancel = () => stop(new Error('任务已取消'));
  const timer = setTimeout(() => stop(new Error(timeoutMessage)), timeoutMs);
  if (idleTimeout) {
    // Downloads use stdout activity. A backtest must advance its reported work.
    const source = idleTimeout === 'progress' ? child : child.stdout;
    const event = idleTimeout === 'progress' ? 'quantProgress' : 'data';
    const onOutput = () => { if (!settled && !stopReason) timer.refresh(); };
    source.on(event, onOutput);
    child.once('close', () => source.off(event, onOutput));
  }
  child.once('error', (err) => settle(stopReason || err));
  child.once('close', (code) => settle(stopReason, code));
  onCancel?.(cancel);
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();
  return stop;
}

function collectPythonOutput(executable, args, { timeoutMs, signal, maxOutputBytes, stdinData, extraEnv } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('任务已取消'));
    const hasStdin = stdinData !== undefined && stdinData !== null;
    const child = spawn(executable, args, {
      cwd: ENGINE_ROOT, env: buildPythonEnv(extraEnv), windowsHide: true, detached: !IS_WIN,
      stdio: [hasStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    registerActiveQuantChild(child, { grouped: !IS_WIN });
    if (hasStdin && child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE if child exits early */ });
      child.stdin.end(String(stdinData), 'utf8');
    }
    const stdout = [];
    const stderr = [];
    let outputBytes = 0;
    const stop = watchPythonChild(child, {
      timeoutMs, signal, timeoutMessage: 'Python 量化命令执行超时',
      finish: (error, code) => {
        if (error) return reject(error);
        resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8').trim() });
      },
    });
    const collect = (chunks) => (chunk) => {
      outputBytes += chunk.length;
      if (outputBytes > maxOutputBytes) {
        stop(new Error('Python 输出超过字节上限'));
        return;
      }
      chunks.push(chunk);
    };
    child.stdout.on('data', collect(stdout));
    child.stderr.on('data', collect(stderr));
  });
}

async function probePythonExecutableAsync(exe, extraArgs = [], signal = null) {
  try {
    const trimmedExe = String(exe || '').trim();
    if (!trimmedExe || UNC_PATH_RE.test(trimmedExe) || CONTROL_CHAR_RE.test(trimmedExe)) return null;
    const probe = await collectPythonOutput(trimmedExe, [...extraArgs, '-B', '--version'], {
      timeoutMs: 5000,
      signal,
      maxOutputBytes: 4096,
    });
    if (probe.code !== 0) return null;
    const ver = parsePythonVersion(`${probe.stdout || ''} ${probe.stderr || ''}`);
    if (!ver) return null;
    if (ver.major < 3 || (ver.major === 3 && ver.minor < 10)) return null;
    let absPath = trimmedExe;
    try {
      const pRes = await collectPythonOutput(trimmedExe, [...extraArgs, '-B', '-c', 'import sys; print(sys.executable)'], {
        timeoutMs: 5000,
        signal,
        maxOutputBytes: 4096,
      });
      if (pRes.code === 0 && pRes.stdout) {
        const line = pRes.stdout.trim().split(/\r?\n/)[0];
        if (line) absPath = line;
      }
    } catch {
      // fallback to trimmedExe
    }
    return { executable: absPath, version: ver.raw };
  } catch {
    return null;
  }
}

async function findSystemPythonAsync(signal = null) {
  const candidates = IS_WIN
    ? [
        ['py', ['-3']],
        ['python', []],
        ['python3', []],
      ]
    : [
        ['python3', []],
        ['python', []],
      ];
  for (const [cmd, args] of candidates) {
    if (signal?.aborted) break;
    const probed = await probePythonExecutableAsync(cmd, args, signal);
    if (probed) return probed;
  }
  return null;
}

async function resolvePythonExecutableDetailedAsync(overridePath = null, signal = null) {
  const cfg = loadQuantConfig();
  const custom = overridePath !== null ? String(overridePath || '').trim() : cfg.pythonPath;

  if (custom) {
    const probed = await probePythonExecutableAsync(custom, [], signal);
    if (probed) {
      return { found: true, source: 'custom', ...probed, isVenv: false };
    }
    return {
      found: false,
      source: 'custom',
      reason: `自定义 Python 路径不可用或版本低于 3.10：${custom}`,
    };
  }

  const envPython = overridePath === null ? String(process.env.SRW_PYTHON_BIN || '').trim() : '';
  if (envPython) {
    const probed = await probePythonExecutableAsync(envPython, [], signal);
    if (probed) {
      return { found: true, source: 'env', ...probed, isVenv: false };
    }
  }

  for (const candidate of [VENV_PYTHON, LEGACY_VENV_PYTHON]) {
    if (signal?.aborted) break;
    if (!fs.existsSync(candidate)) continue;
    const probed = await probePythonExecutableAsync(candidate, [], signal);
    if (probed) {
      return { found: true, source: 'venv', ...probed, isVenv: true };
    }
  }

  const sysPy = await findSystemPythonAsync(signal);
  if (sysPy) {
    return { found: true, source: 'system', ...sysPy, isVenv: false };
  }

  return {
    found: false,
    source: 'none',
    reason: managedWindows
      ? '点「初始化量化环境」后，工作台将下载并配置专用 Python 和数据依赖。'
      : '未检测到 Python 3.10+。请安装 Python 或指定本地 Python 路径。',
  };
}

async function resolvePythonExecutableAsync(signal) {
  const custom = loadQuantConfig().pythonPath || String(process.env.SRW_PYTHON_BIN || '').trim();
  const candidates = custom ? [[custom, []]] : [
    ...[VENV_PYTHON, LEGACY_VENV_PYTHON].filter(p => fs.existsSync(p)).map(p => [p, []]),
    ...(IS_WIN ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]]),
  ];
  for (const [exe, preArgs] of candidates) {
    if (signal?.aborted) break;
    if (UNC_PATH_RE.test(String(exe || '').trim())) continue;
    try {
      const probe = await collectPythonOutput(exe, [...preArgs, '--version'], {
        timeoutMs: 5000, signal, maxOutputBytes: 4096,
      });
      const version = parsePythonVersion(probe.stdout + probe.stderr);
      if (probe.code === 0 && version && (version.major > 3 || (version.major === 3 && version.minor >= 10))) {
        if (preArgs.length > 0) {
          try {
            const pathProbe = await collectPythonOutput(exe, [...preArgs, '-B', '-c', 'import sys; print(sys.executable)'], {
              timeoutMs: 5000, signal, maxOutputBytes: 4096,
            });
            const resolvedExe = pathProbe.code === 0 ? pathProbe.stdout.trim().split(/\r?\n/)[0] : '';
            if (resolvedExe) return { exe: resolvedExe, preArgs: [] };
          } catch {
            // fallback to launcher with preArgs
          }
        }
        return { exe, preArgs };
      }
    } catch {
      // Try the next interpreter when probing fails.
    }
  }
  return null;
}

async function runPythonJsonWithResolvedAsync(
  resolved,
  args,
  { timeoutMs = 15000, signal = null, maxOutputBytes = 32 * 1024 * 1024, stdinData, extraEnv = null, dbPaths = null, lockMode = 'read', lockOwner = '' } = {}
) {
  if (!resolved?.found || !resolved.executable) {
    return { ok: false, pythonUnavailable: true, error: sanitizeQuantDisplayText(resolved?.reason || 'Python 3.10+ 量化环境未就绪'), resolved };
  }
  const execInner = async (mergedExtraEnv) => {
    try {
      const { code, stdout, stderr } = await collectPythonOutput(resolved.executable, ['-m', 'quant_engine', ...args], {
        timeoutMs,
        signal,
        maxOutputBytes,
        stdinData,
        extraEnv: mergedExtraEnv,
      });
      const rawOut = String(stdout || '').trim();
      const lines = rawOut.split(/\r?\n/).filter(Boolean);
      const lastLine = lines[lines.length - 1] || '';
      try {
        const parsed = JSON.parse(lastLine);
        const isOk = code === 0 && parsed.ok !== false && parsed.type !== 'error';
        if (!isOk) {
          return {
            ok: false,
            data: parsed,
            error: sanitizeQuantDisplayText(
              String(parsed.error || parsed.msg || stderr || `Python 命令执行失败 (code=${code})`).slice(0, 600)
            ),
            resolved,
            stderr,
          };
        }
        return { ok: true, data: parsed, resolved, stderr };
      } catch {
        return {
          ok: false,
          error: sanitizeQuantDisplayText((stderr || rawOut || `Python 进程异常退出 (code=${code})`).slice(0, 600)),
          resolved,
        };
      }
    } catch (err) {
      return { ok: false, error: sanitizeQuantDisplayText(err.message || String(err)), resolved };
    }
  };

  if (dbPaths && (Array.isArray(dbPaths) ? dbPaths.length > 0 : Boolean(dbPaths))) {
    return withDbHandoffLock(
      dbPaths,
      { mode: lockMode === 'write' ? 'write' : 'read', timeoutMs, owner: lockOwner },
      async ({ handoffEnv }) => execInner({ ...(extraEnv || {}), ...handoffEnv })
    );
  }
  return execInner(extraEnv);
}

async function runPythonJsonCommandAsync(
  args,
  { timeoutMs = 60000, signal, maxOutputBytes = 32 * 1024 * 1024, pythonCode, stdinData, extraEnv = null, dbPaths = null, lockMode = 'read', lockOwner = '' } = {}
) {
  const execInner = async (mergedExtraEnv) => {
    try {
      const interpreter = await resolvePythonExecutableAsync(signal);
      if (!interpreter) {
        return { ok: false, pythonUnavailable: true, error: signal?.aborted ? '任务已取消' : 'Python 3.10+ 量化环境未就绪' };
      }
      const { exe, preArgs } = interpreter;
      const entry = pythonCode ? ['-c', pythonCode] : ['-m', 'quant_engine'];
      const { code, stdout, stderr } = await collectPythonOutput(exe, [...preArgs, ...entry, ...args], {
        timeoutMs, signal, maxOutputBytes, stdinData, extraEnv: mergedExtraEnv,
      });
      const lastLine = stdout.trim().split(/\r?\n/).at(-1);
      let data;
      try {
        data = JSON.parse(lastLine);
      } catch {
        return {
          ok: false,
          error: sanitizeQuantDisplayText((stderr || lastLine || `Python 进程异常退出 (code=${code})`).slice(0, 600)),
        };
      }
      if (code !== 0 || data?.ok === false || data?.type === 'error') {
        return {
          ok: false,
          data,
          error: sanitizeQuantDisplayText(String(data?.error ?? data?.msg ?? (stderr || `Python 命令执行失败 (code=${code})`))),
        };
      }
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: sanitizeQuantDisplayText(err.message || String(err)) };
    }
  };

  if (dbPaths && (Array.isArray(dbPaths) ? dbPaths.length > 0 : Boolean(dbPaths))) {
    return withDbHandoffLock(
      dbPaths,
      { mode: lockMode === 'write' ? 'write' : 'read', timeoutMs, owner: lockOwner },
      async ({ handoffEnv }) => execInner({ ...(extraEnv || {}), ...handoffEnv })
    );
  }
  return execInner(extraEnv);
}

/**
 * 同步调用短耗时 CLI（doctor / summary / bars），绝不阻塞事件循环过久
 */
function runPythonJsonCommand(args, timeoutMs = 15000, overridePythonPath = null, options = {}) {
  const resolved = resolvePythonExecutable(overridePythonPath);
  if (!resolved.found) {
    return { ok: false, pythonUnavailable: true, error: sanitizeQuantDisplayText(resolved.reason), resolved };
  }
  const dbPaths = options?.dbPaths || null;
  const lockMode = options?.lockMode === 'write' ? 'write' : 'read';
  let mergedExtraEnv = options?.extraEnv && typeof options.extraEnv === 'object' ? { ...options.extraEnv } : {};
  if (dbPaths && (Array.isArray(dbPaths) ? dbPaths.length > 0 : Boolean(dbPaths))) {
    const handoff = buildDbHandoffEnv(dbPaths, { mode: lockMode });
    mergedExtraEnv = { ...mergedExtraEnv, ...handoff.env };
  }
  try {
    const res = spawnSync(resolved.executable, ['-m', 'quant_engine', ...args], {
      cwd: ENGINE_ROOT,
      env: buildPythonEnv(mergedExtraEnv),
      encoding: 'utf8',
      input: options.input,
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 32 * 1024 * 1024,
    });
    if (res.error) {
      return { ok: false, error: sanitizeQuantDisplayText(`执行 quant_engine 失败: ${res.error.message}`), resolved };
    }
    const rawOut = String(res.stdout || '').trim();
    const lines = rawOut.split(/\r?\n/).filter(Boolean);
    const lastLine = lines[lines.length - 1] || '';
    try {
      const parsed = JSON.parse(lastLine);
      const isOk = res.status === 0 && parsed.ok !== false && parsed.type !== 'error';
      if (!isOk) {
        return {
          ok: false,
          data: parsed,
          error: sanitizeQuantDisplayText(
            String(parsed.error || parsed.msg || (res.stderr || '').trim() || `Python 命令执行失败 (code=${res.status})`).slice(0, 600)
          ),
          resolved,
          stderr: (res.stderr || '').trim(),
        };
      }
      return { ok: true, data: parsed, resolved, stderr: (res.stderr || '').trim() };
    } catch {
      return {
        ok: false,
        error: sanitizeQuantDisplayText((res.stderr || rawOut || `Python 进程异常退出 (code=${res.status})`).slice(0, 600)),
        resolved,
      };
    }
  } catch (err) {
    return { ok: false, error: sanitizeQuantDisplayText(err.message || String(err)), resolved };
  }
}

/**
 * 异步流式调用 NDJSON CLI（sync / backtest / import-csv），对接 job-runner 进度与取消
 */
function runPythonStreamCommand(args, ctx, timeoutMs = 10 * 60 * 1000, idleTimeout = false, options = {}) {
  return new Promise((resolve, reject) => {
    const resolved = resolvePythonExecutable();
    if (!resolved.found) {
      reject(new Error(resolved.reason));
      return;
    }

    const child = spawn(resolved.executable, ['-m', 'quant_engine', ...args], {
      cwd: ENGINE_ROOT,
      env: buildPythonEnv(options?.extraEnv || null),
      windowsHide: true,
      detached: !IS_WIN,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    registerActiveQuantChild(child, { grouped: !IS_WIN });

    let buf = '';
    let stderrText = '';
    let donePayload = null;
    let lastErrorMsg = '';
    let lastProgressPct = -1;
    let lastProgressStage = '';

    const handleLine = (line) => {
      const trimmed = String(line || '').trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        ctx?.update?.({ log: { level: 'info', msg: sanitizeQuantDisplayText(trimmed.slice(0, 300)) } });
        return;
      }
      if (msg.type === 'progress') {
        let stage = String(msg.stage || '');
        const d = msg.detail && typeof msg.detail === 'object' ? msg.detail : null;
        if (d) {
          if (d.totalSymbols) {
            const doneCnt = Number(d.completedSymbols || 0) + Number(d.failedSymbols || 0);
            stage = `${stage} (${doneCnt}/${d.totalSymbols}${d.symbol ? ` · ${d.symbol}` : ''}${d.failedSymbols ? ` · 失败${d.failedSymbols}` : ''})`;
          } else if (d.totalFolds) {
            stage = `${stage} (Fold ${d.fold || 0}/${d.totalFolds})`;
          }
        }
        if (idleTimeout === 'progress' && Number.isFinite(msg.pct) && msg.pct >= 0 && msg.pct <= 100 &&
            (msg.pct !== lastProgressPct || stage !== lastProgressStage)) {
          lastProgressPct = msg.pct;
          lastProgressStage = stage;
          child.emit('quantProgress');
        }
        ctx?.update?.({ pct: Number(msg.pct) || 0, stage: sanitizeQuantDisplayText(stage) });
      } else if (msg.type === 'log') {
        ctx?.update?.({ log: { level: msg.level || 'info', msg: sanitizeQuantDisplayText(String(msg.msg || '')) } });
      } else if (msg.type === 'done') {
        donePayload = msg;
      } else if (msg.type === 'error') {
        const message = sanitizeQuantDisplayText(String(msg.error ?? msg.msg ?? '执行错误'));
        const detail =
          msg.detail == null
            ? ''
            : sanitizeQuantDisplayText(typeof msg.detail === 'string' ? msg.detail : JSON.stringify(msg.detail));
        lastErrorMsg = detail ? message + '\n' + detail : message;
        ctx?.update?.({ log: { level: 'error', msg: lastErrorMsg } });
      }
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr.on('data', (chunk) => {
      stderrText += chunk;
      if (stderrText.length > 6000) stderrText = stderrText.slice(-6000);
    });

    watchPythonChild(child, {
      timeoutMs,
      idleTimeout,
      onCancel: ctx ? (cancel) => ctx.onCancel?.(cancel) : undefined,
      timeoutMessage: (idleTimeout ? '量化任务执行超时：长时间没有进度' : '量化任务执行超时') + '（超过 ' + Math.round(timeoutMs / 1000) + ' 秒）',
      finish: (error, code) => {
        if (buf.trim()) handleLine(buf);
        if (error || ctx?.isCancelled?.()) return reject(error || new Error('任务已取消'));
        if (code === 0 && donePayload && !lastErrorMsg) return resolve(donePayload);
        const errDetail =
          lastErrorMsg ||
          sanitizeQuantDisplayText(stderrText.trim().slice(-600)) ||
          'Python 量化引擎异常退出 (exit=' + code + ')';
        reject(new Error(errDetail));
      },
    });
  });
}

// ============================================================================
// 1. 环境诊断 & 一键初始化隔离 .venv
// ============================================================================

function detectQuantEnv(overridePythonPath = null) {
  const cfg = loadQuantConfig();
  const dataDir = cfg.dataDir || DEFAULT_DATA_DIR;
  const resolved = resolvePythonExecutable(overridePythonPath);
  const sysPy = findSystemPython();

  if (!resolved.found) {
    return {
      ok: false,
      available: false,
      pythonFound: Boolean(sysPy && !overridePythonPath && !cfg.pythonPath),
      canAutoSetup: managedWindows || Boolean(sysPy),
      systemPython: sysPy,
      venvPath: VENV_DIR,
      venvExists: fs.existsSync(VENV_PYTHON),
      reason: resolved.reason,
      dataDir,
      config: cfg,
      engineRoot: ENGINE_ROOT,
      dependencies: {},
    };
  }

  const doc = runPythonJsonCommand(['doctor', '--data-dir', dataDir], 12000, overridePythonPath);
  if (!doc.ok || !doc.data) {
    return {
      ok: false,
      available: false,
      pythonFound: true,
      pythonVersion: resolved.version,
      pythonExecutable: resolved.executable,
      pythonSource: resolved.source,
      isVenv: Boolean(resolved.isVenv),
      canAutoSetup: Boolean(sysPy || resolved.found),
      systemPython: sysPy,
      venvPath: VENV_DIR,
      venvExists: fs.existsSync(VENV_PYTHON),
      reason: doc.data?.missing?.length ? '需要安装或修复量化依赖：' + doc.data.missing.join('、') :
        (doc.error || '量化依赖尚未就绪，请点击初始化量化环境。'),
      dataDir,
      config: cfg,
      engineRoot: ENGINE_ROOT,
      dependencies: doc.data?.dependencies || {},
      missingDependencies: doc.data?.missing || [],
    };
  }

  return {
    ok: true,
    available: true,
    pythonFound: true,
    pythonSource: resolved.source,
    isVenv: Boolean(resolved.isVenv),
    canAutoSetup: !resolved.isVenv && Boolean(sysPy),
    venvPath: VENV_DIR,
    venvExists: fs.existsSync(VENV_PYTHON),
    ...doc.data,
    dataDir,
    config: cfg,
    workerStatus: getWarmWorkerStatus(),
    engineRoot: ENGINE_ROOT,
  };
}

async function detectQuantEnvAsync(options = null) {
  const overridePythonPath =
    typeof options === 'string'
      ? options
      : options && typeof options === 'object' && options.overridePythonPath !== undefined
      ? options.overridePythonPath
      : options && typeof options === 'object' && options.pythonPath !== undefined
      ? options.pythonPath
      : null;
  const signal = options && typeof options === 'object' ? options.signal || null : null;
  const cfg = loadQuantConfig();
  const dataDir = cfg.dataDir || DEFAULT_DATA_DIR;
  const resolved = await resolvePythonExecutableDetailedAsync(overridePythonPath, signal);
  const sysPy =
    resolved.found && resolved.source === 'system'
      ? { executable: resolved.executable, version: resolved.version }
      : await findSystemPythonAsync(signal);

  if (!resolved.found) {
    return {
      ok: false,
      available: false,
      pythonFound: Boolean(sysPy && !overridePythonPath && !cfg.pythonPath),
      canAutoSetup: managedWindows || Boolean(sysPy),
      systemPython: sysPy,
      venvPath: VENV_DIR,
      venvExists: fs.existsSync(VENV_PYTHON),
      reason: resolved.reason,
      dataDir,
      config: cfg,
      engineRoot: ENGINE_ROOT,
      dependencies: {},
    };
  }

  const doc = await runPythonJsonWithResolvedAsync(resolved, ['doctor', '--data-dir', dataDir], {
    timeoutMs: 12000,
    signal,
  });
  if (!doc.ok || !doc.data) {
    return {
      ok: false,
      available: false,
      pythonFound: true,
      pythonVersion: resolved.version,
      pythonExecutable: resolved.executable,
      pythonSource: resolved.source,
      isVenv: Boolean(resolved.isVenv),
      canAutoSetup: Boolean(sysPy || resolved.found),
      systemPython: sysPy,
      venvPath: VENV_DIR,
      venvExists: fs.existsSync(VENV_PYTHON),
      reason: doc.data?.missing?.length
        ? '需要安装或修复量化依赖：' + doc.data.missing.join('、')
        : doc.error || '量化依赖尚未就绪，请点击初始化量化环境。',
      dataDir,
      config: cfg,
      engineRoot: ENGINE_ROOT,
      dependencies: doc.data?.dependencies || {},
      missingDependencies: doc.data?.missing || [],
    };
  }

  return {
    ok: true,
    available: true,
    pythonFound: true,
    pythonSource: resolved.source,
    isVenv: Boolean(resolved.isVenv),
    canAutoSetup: !resolved.isVenv && Boolean(sysPy),
    venvPath: VENV_DIR,
    venvExists: fs.existsSync(VENV_PYTHON),
    ...doc.data,
    dataDir,
    config: cfg,
    workerStatus: getWarmWorkerStatus(),
    engineRoot: ENGINE_ROOT,
  };
}

function shouldUseWarmWorker() {
  if (process.env.SRW_ACCEL_WORKER_CACHE === '0') return false;
  const cfg = loadQuantConfig();
  return cfg.accelWorkerCache !== false && cfg.accelMode !== 'off';
}

async function tryWarmJsonOp(op, payload, { timeoutMs = 90000, signal = null, dbPaths = null, lockMode = 'read', extraEnv = null } = {}) {
  if (!shouldUseWarmWorker()) return null;
  const resolved = await resolvePythonExecutableDetailedAsync(null, signal);
  if (!resolved.found) return null;
  const exec = async (handoffEnv = null) => {
    const merged = { ...(extraEnv || {}), ...(handoffEnv || {}) };
    const reqPayload = Object.keys(merged).length > 0 && payload && typeof payload === 'object'
      ? { ...payload, env: { ...(payload.env || {}), ...merged } }
      : payload;
    const frame = await sendWarmRequest(op, reqPayload, {
      executable: resolved.executable,
      cwd: ENGINE_ROOT,
      env: buildPythonEnv(merged),
      timeoutMs,
      signal,
    });
    return { ok: true, data: frame.data !== undefined ? frame.data : frame, resolved };
  };
  try {
    if (dbPaths && (Array.isArray(dbPaths) ? dbPaths.length > 0 : Boolean(dbPaths))) {
      return await withDbHandoffLock(dbPaths, { mode: lockMode, owner: `WarmWorker ${op}` }, async ({ handoffEnv }) =>
        exec(handoffEnv)
      );
    }
    return await exec(null);
  } catch (err) {
    if (err?.code === 'WARM_WORKER_BUSY') return null;
    if (err?.code === 'CANCELLED' || signal?.aborted) throw err;
    return null;
  }
}

async function tryWarmStreamOp(op, payload, ctx, timeoutMs = 15 * 60 * 1000, options = {}) {
  if (!shouldUseWarmWorker()) return null;
  const resolved = await resolvePythonExecutableDetailedAsync();
  if (!resolved.found) return null;
  try {
    const extraEnv = options?.extraEnv && typeof options.extraEnv === 'object' ? options.extraEnv : null;
    const reqPayload = extraEnv && Object.keys(extraEnv).length > 0 && payload && typeof payload === 'object'
      ? { ...payload, env: { ...(payload.env || {}), ...extraEnv } }
      : payload;
    const frame = await sendWarmRequest(op, reqPayload, {
      executable: resolved.executable,
      cwd: ENGINE_ROOT,
      env: buildPythonEnv(extraEnv),
      timeoutMs,
      ctx,
      onFrame: (msg) => {
        if (msg.type === 'progress') {
          let stage = String(msg.stage || '');
          const d = msg.detail && typeof msg.detail === 'object' ? msg.detail : null;
          if (d && d.totalFolds) {
            stage = `${stage} (Fold ${d.fold || 0}/${d.totalFolds})`;
          }
          ctx?.update?.({ pct: Number(msg.pct) || 0, stage: sanitizeQuantDisplayText(stage) });
        } else if (msg.type === 'log') {
          ctx?.update?.({ log: { level: msg.level || 'info', msg: sanitizeQuantDisplayText(String(msg.msg || '')) } });
        }
      },
    });
    return frame.data || frame;
  } catch (err) {
    if (err?.code === 'CANCELLED' || ctx?.isCancelled?.()) throw err;
    if (err?.code === 'WARM_WORKER_BUSY') return null;
    return null;
  }
}

function getQuantAccelStatus() {
  const env = detectQuantEnv();
  return {
    ok: Boolean(env.ok),
    available: Boolean(env.available),
    config: env.config || loadQuantConfig(),
    hardware: env.hardware || null,
    workerStatus: getWarmWorkerStatus(),
  };
}

async function clearQuantWorkerCache(opts = {}) {
  const status = getWarmWorkerStatus();
  if (!status.running) {
    return { ok: true, cleared: 0, workerStatus: status };
  }
  const resolved = resolvePythonExecutable();
  if (!resolved.found) {
    shutdownWarmWorker();
    return { ok: true, cleared: 0, workerStatus: getWarmWorkerStatus() };
  }
  try {
    const frame = await sendWarmRequest(
      'clear-cache',
      {
        releaseFabric: opts.releaseFabric !== false,
        releaseGpu: opts.releaseGpu !== false,
      },
      {
        executable: resolved.executable,
        cwd: ENGINE_ROOT,
        env: buildPythonEnv(),
        timeoutMs: 10000,
      }
    );
    const data = frame.data || frame;
    return {
      ok: true,
      cleared: data.cleared ?? 0,
      fabricReleased: data.fabricReleased ?? null,
      workerStatus: getWarmWorkerStatus(),
    };
  } catch {
    shutdownWarmWorker();
    return { ok: true, cleared: 0, workerStatus: getWarmWorkerStatus() };
  }
}

async function releaseQuantFabric(opts = {}) {
  const status = getWarmWorkerStatus();
  if (!status.running) {
    return { ok: true, released: false, reason: 'worker_not_running', workerStatus: status };
  }
  const resolved = resolvePythonExecutable();
  if (!resolved.found) {
    return { ok: true, released: false, reason: 'python_not_found', workerStatus: status };
  }
  const releaseGpu = opts.releaseGpu !== false;
  const payload = {
    ...(opts.dataDir ? { dataDir: getDataDirReadOnly(opts.dataDir) } : {}),
    releaseGpu,
  };
  try {
    const frame = await sendWarmRequest('release-fabric', payload, {
      executable: resolved.executable,
      cwd: ENGINE_ROOT,
      env: buildPythonEnv(),
      timeoutMs: 15000,
    });
    const data = frame.data || frame;
    return {
      ok: true,
      released: data.released !== false,
      detail: data,
      workerStatus: getWarmWorkerStatus(),
    };
  } catch (err) {
    return {
      ok: false,
      released: false,
      error: sanitizeQuantDisplayText(err?.message || '释放量化内存底座失败'),
      workerStatus: getWarmWorkerStatus(),
    };
  }
}

function stripUntrustedPathFields(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const { dataDir: _dd, sourceDataDir: _sdd, runsDir: _rd, ...clean } = obj;
  return clean;
}

function collectParamSweepSymbols(params = {}) {
  const out = [];
  const pushMany = (val) => {
    if (Array.isArray(val)) {
      for (const item of val) {
        if (item !== null && item !== undefined && String(item).trim()) out.push(String(item).trim());
      }
    } else if (typeof val === 'string' && val.trim()) {
      for (const tok of val.split(/[,\s;]+/)) {
        if (tok.trim()) out.push(tok.trim());
      }
    }
  };
  pushMany(params.symbols);
  pushMany(params.benchmark);
  pushMany(params.defensiveSymbol);
  if (params.portfolio && typeof params.portfolio === 'object') {
    pushMany(params.portfolio.symbols);
    pushMany(params.portfolio.benchmark);
    pushMany(params.portfolio.defensiveSymbol);
  }
  if (params.screener && typeof params.screener === 'object') {
    pushMany(params.screener.symbols);
  }
  return out;
}

async function runQuantParamSweep(params = {}, opts = {}) {
  const ed = getEditionInfo();
  // Strip untrusted client dataDir: only accept optional trusted server/test override from opts.dataDir
  const dataDir = getDataDirReadOnly(opts?.dataDir);
  const market = String(params.market || 'CN').trim().toUpperCase();
  const universeId = String(params.universeId || params.universe || (market === 'US' ? 'us_mag7' : 'hs300')).trim();
  const timeoutMs = Math.max(15000, Math.min(300000, Number(params.timeoutMs) || 120000));
  const signal = params.signal || opts?.signal || null;

  // Edition compliance validation (mirrors screenFullMarketStocks / runFactorIcAnalysis)
  try {
    assertSupportedQuantInputs(collectParamSweepSymbols(params), market);
  } catch (err) {
    return {
      ok: false,
      statusCode: 400,
      code: 'EDITION_FEATURE_DISABLED',
      error: sanitizeQuantDisplayText(err.message || '当前版本不支持该资产类型或市场'),
    };
  }
  if (!ed.features.crypto && (/crypto/i.test(universeId) || UNIVERSE_MARKET_MAP[universeId.toLowerCase()] === 'CRYPTO')) {
    return {
      ok: false,
      statusCode: 400,
      code: 'EDITION_FEATURE_DISABLED',
      error: `当前国内版不支持股票池 (${universeId})`,
    };
  }

  // Replay & asOfDate truncation validation
  const isReplay = Boolean(
    params.isReplaying === true ||
      params.isReplaying === 'true' ||
      params.replay === true ||
      params.replay === 'true' ||
      params.replayActive === true ||
      params.replayActive === 'true' ||
      hasValue(params.replayAsOfDate)
  );
  const hasReplayCutoff = hasValue(params.replayAsOfDate);
  const replayCutoff = hasReplayCutoff ? normalizeStrictPitIsoDate(params.replayAsOfDate) : null;
  if (hasReplayCutoff && !replayCutoff) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_ASOF_DATE',
      error: '无效的回放截面日期 replayAsOfDate，需为有效日历日期 YYYY-MM-DD',
    };
  }
  const hasExplicitAsOf = hasValue(params.asOfDate);
  const explicitAsOf = hasExplicitAsOf ? normalizeStrictPitIsoDate(params.asOfDate) : null;
  if (hasExplicitAsOf && !explicitAsOf) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_ASOF_DATE',
      error: '无效的截面日期 asOfDate，需为有效日历日期 YYYY-MM-DD',
    };
  }
  const effectiveAsOfDate =
    replayCutoff && explicitAsOf
      ? explicitAsOf > replayCutoff
        ? replayCutoff
        : explicitAsOf
      : explicitAsOf || replayCutoff || undefined;
  if (isReplay && !effectiveAsOfDate) {
    return {
      ok: false,
      statusCode: 400,
      code: 'REPLAY_ASOF_REQUIRED',
      error: '历史回溯模式下必须提供有效截面日期 asOfDate，禁止执行无截止日参数扫参',
    };
  }

  const hasStartParam = hasValue(params.startDate);
  const startDate = hasStartParam ? normalizeStrictPitIsoDate(params.startDate) : undefined;
  if (hasStartParam && !startDate) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATE_WINDOW',
      error: '无效的参数扫参起始日期 startDate，需为有效日历日期 YYYY-MM-DD',
    };
  }
  const hasEndParam = hasValue(params.endDate);
  let endDate = hasEndParam ? normalizeStrictPitIsoDate(params.endDate) : undefined;
  if (hasEndParam && !endDate) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATE_WINDOW',
      error: '无效的参数扫参结束日期 endDate，需为有效日历日期 YYYY-MM-DD',
    };
  }
  if (effectiveAsOfDate) {
    if (startDate && startDate > effectiveAsOfDate) {
      return {
        ok: false,
        statusCode: 400,
        code: 'INVALID_DATE_WINDOW',
        error: `参数扫参起始日期 (${startDate}) 晚于截止日 (${effectiveAsOfDate})`,
      };
    }
    if (!endDate || endDate > effectiveAsOfDate) {
      endDate = effectiveAsOfDate;
    }
  } else if (startDate && endDate && startDate > endDate) {
    return {
      ok: false,
      statusCode: 400,
      code: 'INVALID_DATE_WINDOW',
      error: `参数扫参起始日期 (${startDate}) 晚于结束日期 (${endDate})`,
    };
  }

  const {
    signal: _sig,
    dataDir: _dd,
    sourceDataDir: _sdd,
    runsDir: _rd,
    timeoutMs: _tm,
    isReplaying: _ir,
    replay: _rp,
    replayActive: _ra,
    replayAsOfDate: _rao,
    ...rawRestSpec
  } = params;
  const restSpec = stripUntrustedPathFields(rawRestSpec);
  if (restSpec.portfolio && typeof restSpec.portfolio === 'object') {
    const cleanPortfolio = stripUntrustedPathFields(restSpec.portfolio);
    if (effectiveAsOfDate) {
      const pEnd = hasValue(cleanPortfolio.endDate) ? normalizeStrictPitIsoDate(cleanPortfolio.endDate) : null;
      if (!pEnd || pEnd > effectiveAsOfDate) cleanPortfolio.endDate = effectiveAsOfDate;
      cleanPortfolio.asOfDate = effectiveAsOfDate;
    }
    restSpec.portfolio = cleanPortfolio;
  }
  if (restSpec.screener && typeof restSpec.screener === 'object') {
    const cleanScreener = stripUntrustedPathFields(restSpec.screener);
    if (effectiveAsOfDate) {
      const sAsOf = hasValue(cleanScreener.asOfDate) ? normalizeStrictPitIsoDate(cleanScreener.asOfDate) : null;
      if (!sAsOf || sAsOf > effectiveAsOfDate) cleanScreener.asOfDate = effectiveAsOfDate;
    }
    restSpec.screener = cleanScreener;
  }

  const sweepSpec = {
    ...restSpec,
    edition: ed.edition,
    market,
    universeId,
    snapshotMode: 'exploratory',
    ...(startDate ? { startDate } : {}),
    ...(endDate ? { endDate } : {}),
    ...(effectiveAsOfDate ? { asOfDate: effectiveAsOfDate } : {}),
  };

  const guardSweepOutputPit = (payload) => {
    if (!effectiveAsOfDate || !payload || typeof payload !== 'object') return null;
    for (const candidate of [payload.asOfDate, payload.endDate, payload.meta?.asOfDate, payload.meta?.endDate]) {
      if (!hasValue(candidate)) continue;
      const norm = normalizeStrictPitIsoDate(candidate);
      if (norm && norm > effectiveAsOfDate) {
        return {
          ok: false,
          statusCode: 502,
          code: 'PIT_FUTURE_LEAK_BLOCKED',
          error: `参数扫参实际截止截面 (${norm}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`,
        };
      }
    }
    return null;
  };

  const dbPaths = getDataDirDuckDbPaths(dataDir).filter((f) => fs.existsSync(f));
  const warm = await tryWarmJsonOp(
    'param-sweep',
    { dataDir, spec: sweepSpec },
    { timeoutMs, signal, dbPaths, lockMode: 'read' }
  );
  if (warm?.ok && warm.data && warm.data.ok !== false) {
    const leakErr = guardSweepOutputPit(warm.data);
    if (leakErr) return { ...leakErr, viaWarmWorker: true };
    return { ...warm.data, ok: true, ...(effectiveAsOfDate ? { asOfDate: effectiveAsOfDate } : {}), viaWarmWorker: true };
  }
  if (warm?.ok && warm.data && warm.data.ok === false) {
    return {
      ...warm.data,
      ok: false,
      error: sanitizeQuantDisplayText(warm.data.error || '参数网格扫参失败'),
      viaWarmWorker: true,
    };
  }

  const res = await runPythonJsonCommandAsync(['param-sweep', '--data-dir', dataDir, '--spec', '-'], {
    timeoutMs,
    signal,
    stdinData: JSON.stringify(sweepSpec),
    dbPaths,
    lockMode: 'read',
  });
  if (!res.ok || !res.data || res.data.ok === false) {
    return {
      ok: false,
      statusCode: 400,
      error: sanitizeQuantDisplayText(res.data?.error || res.error || '参数网格扫参失败'),
      viaWarmWorker: false,
    };
  }
  const leakErr = guardSweepOutputPit(res.data);
  if (leakErr) return { ...leakErr, viaWarmWorker: false };
  return { ...res.data, ok: true, ...(effectiveAsOfDate ? { asOfDate: effectiveAsOfDate } : {}), viaWarmWorker: false };
}

async function runQuantHardwareBenchmark(opts = {}) {
  const days = Math.max(100, Math.min(2500, Math.trunc(Number(opts.days) || 1000)));
  const stocks = Math.max(100, Math.min(5000, Math.trunc(Number(opts.stocks) || 1000)));
  const warm = await tryWarmJsonOp('benchmark', { days, stocks }, { timeoutMs: 120000 });
  if (warm?.ok && warm.data?.ok) {
    return { ...warm.data, viaWarmWorker: true, workerStatus: getWarmWorkerStatus() };
  }
  const res = runPythonJsonCommand(['benchmark-accel', '--days', String(days), '--stocks', String(stocks)], 120000);
  if (!res.ok || !res.data) {
    throw new Error(sanitizeQuantDisplayText(res.error || '硬件测速失败'));
  }
  return { ...res.data, viaWarmWorker: false, workerStatus: getWarmWorkerStatus() };
}

async function executeQuantEnvSetup(ctx) {
  const cfg = loadQuantConfig();

  const runStep = (cmd, args, label, startPct, endPct) =>
    new Promise((resolve, reject) => {
      if (ctx.isCancelled()) return reject(new Error('初始化已取消'));
      ctx.update({ stage: label, pct: startPct, log: { level: 'info', msg: `${label}: ${cmd} ${args.join(' ')}` } });
      const child = spawn(cmd, args, {
        cwd: ENGINE_ROOT,
        env: {...buildPythonEnv(), PYTHONNOUSERSITE:'1'},
        windowsHide: true,
        detached: !IS_WIN,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      registerActiveQuantChild(child, { grouped: !IS_WIN });
      let outTail = '';
      let stepClosed = false;
      let resolveStepClose;
      const stepClosePromise = new Promise((r) => {
        resolveStepClose = r;
      });
      const markStepClosed = () => {
        if (!stepClosed) {
          stepClosed = true;
          resolveStepClose();
        }
      };
      ctx.onCancel(() => {
        if (stepClosed) return stepClosePromise;
        killProcessTree(child.pid, { grouped: true });
        const forceTimer = setTimeout(() => {
          killProcessTree(child.pid, { grouped: true, force: true });
        }, 1500);
        forceTimer.unref?.();
        return stepClosePromise.finally(() => clearTimeout(forceTimer));
      });
      const onData = (chunk) => {
        const txt = chunk.toString('utf8');
        outTail = (outTail + txt).slice(-2000);
        const lines = txt.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        for (const ln of lines.slice(-3)) {
          ctx.update({ log: { level: 'info', msg: ln.slice(0, 220) } });
        }
      };
      child.stdout.on('data', onData);
      child.stderr.on('data', onData);
      child.on('error', (err) => {
        markStepClosed();
        reject(err);
      });
      child.on('close', (code) => {
        markStepClosed();
        if (ctx.isCancelled()) return reject(new Error('初始化已取消'));
        if (code !== 0) return reject(new Error(`${label} 失败 (code=${code}): ${outTail.slice(-400)}`));
        ctx.update({ pct: endPct });
        resolve();
      });
    });

  if (!fs.existsSync(VENV_PYTHON) || !probePythonExecutable(VENV_PYTHON)) {
    const system = (cfg.pythonPath && probePythonExecutable(cfg.pythonPath)) || findSystemPython();
    const base = system?.executable || await prepareWindowsPython(RUNTIME_DIR, runStep, probePythonExecutable);
    await runStep(base, ['-m', 'venv', VENV_DIR], '创建工作台专用虚拟环境', 22, 35);
  } else {
    ctx.update({ stage: '检测到已有 .venv，开始校验与更新依赖', pct: 35 });
  }

  const pipVersion = spawnSync(VENV_PYTHON, ['-m','pip','--version'], {cwd: ENGINE_ROOT, env: buildPythonEnv(), windowsHide:true,timeout:10000});
  if (pipVersion.status !== 0) {
    await runStep(VENV_PYTHON, ['-m','ensurepip','--upgrade'], '修复隔离环境的包管理器', 35, 40);
  }
  const pipArgs = ['-m','pip','--isolated','--cache-dir',path.join(RUNTIME_DIR,'pip-cache'),'install','--disable-pip-version-check','--prefer-binary',
    '--retries','3','--timeout','45'];
  await runStep(
    VENV_PYTHON,
    [...pipArgs, '-r',path.join(ENGINE_ROOT,'requirements.txt')],
    '安装或修复历史行情和回测依赖',
    40,
    92
  );

  ctx.update({ stage: '正在运行 quant_engine doctor 自检...', pct: 95 });
  let env = detectQuantEnv(VENV_PYTHON);
  if (!env.available && Object.keys(env.dependencies).length) {
    const repairable = ['duckdb','numpy','pandas','requests','baostock','yfinance'];
    const broken = repairable.filter(name => env.missingDependencies.includes(name) && env.dependencies[name]?.installed === false);
    if (broken.length) {
      await runStep(VENV_PYTHON, [...pipArgs,'--force-reinstall',...broken], '重新安装无法导入的量化依赖', 95, 98);
      env = detectQuantEnv(VENV_PYTHON);
    }
  }
  if (!env.available) {
    throw new Error(env.reason || '环境安装后自检未通过');
  }
  if (cfg.pythonPath && cfg.pythonPath === loadQuantConfig().pythonPath) saveQuantConfig({pythonPath:''});
  return { ok: true, env: detectQuantEnv() };
}

function startQuantEnvSetupJob(opts = {}) {
  assertNotReplayQuantWrite(opts, '历史回溯模式下禁止初始化量化环境');
  if (activeSetupJob && getJob(activeSetupJob.id)?.status === 'running') return activeSetupJob;
  const workspaceId = resolveQuantJobWorkspaceId(opts);
  const job = startJob({
    kind: 'quant_setup',
    title: '初始化 Python 量化隔离环境 (.venv + 本地特征库)',
    meta: { engineRoot: ENGINE_ROOT, venvPath: VENV_DIR, ...(workspaceId ? { workspaceId } : {}) },
    retryPayload: { engineRoot: ENGINE_ROOT, ...(workspaceId ? { workspaceId } : {}) },
    runner: (ctx) => executeQuantEnvSetup(ctx),
  });
  activeSetupJob = job;
  return job;
}

// ============================================================================
// 2. 本地 DuckDB 数据仓摘要、增量同步、离线 CSV/Parquet 导入、K 线读取
// ============================================================================

const LAST_GOOD_SUMMARY_BY_DIR = new Map();

function buildWriteLockedSummarySnapshot(dataDir, dbPath, ed) {
  const cacheKey = path.resolve(dataDir);
  const cached = LAST_GOOD_SUMMARY_BY_DIR.get(cacheKey);
  let dbSizeMb = 0;
  try {
    dbSizeMb = Number((fs.statSync(dbPath).size / (1024 * 1024)).toFixed(2));
  } catch {
    dbSizeMb = 0;
  }
  if (cached) {
    return {
      ...cached,
      ok: true,
      exists: true,
      status: 'syncing',
      available: true,
      dataDir,
      dbPath,
      dbSizeMb: dbSizeMb || cached.dbSizeMb || 0,
      writeLocked: true,
      staleWhileSyncing: true,
    };
  }
  return {
    ok: true,
    exists: true,
    status: 'syncing',
    available: true,
    dataDir,
    dbPath,
    dbSizeMb,
    totalSeries: 0,
    marketsCount: {},
    benchmarksReady: ed.features.crypto ? { CN: false, US: false, CRYPTO: false } : { CN: false, US: false },
    calendars: {},
    items: [],
    fundamentalsSummary: { quarterlySymbolsCount: 0, annualSymbolsCount: 0, latestReportDate: null },
    writeLocked: true,
    staleWhileSyncing: true,
  };
}

function getDataSummary(options = {}) {
  const dataDir = getDataDirReadOnly(options?.dataDir);
  const dbPath = getMarketDuckDbPath(dataDir);
  const ed = getEditionInfo();
  const writeLocked = isDbWriteLocked(dbPath);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      status: 'missing',
      available: true,
      dataDir,
      dbPath,
      dbSizeMb: 0,
      totalSeries: 0,
      marketsCount: {},
      benchmarksReady: ed.features.crypto ? { CN: false, US: false, CRYPTO: false } : { CN: false, US: false },
      calendars: {},
      items: [],
      fundamentalsSummary: { quarterlySymbolsCount: 0, annualSymbolsCount: 0, latestReportDate: null },
      writeLocked,
    };
  }
  if (writeLocked) {
    return buildWriteLockedSummarySnapshot(dataDir, dbPath, ed);
  }
  const res = runPythonJsonCommand(['summary', '--data-dir', dataDir], 12000, null, {
    dbPaths: getDataDirDuckDbPaths(dataDir),
    lockMode: 'read',
  });
  if (!res.ok || !res.data) {
    if (isDbWriteLocked(dbPath)) {
      return buildWriteLockedSummarySnapshot(dataDir, dbPath, ed);
    }
    return {
      ok: false,
      exists: fs.existsSync(dbPath),
      status: fs.existsSync(dbPath) ? 'error' : 'missing',
      available: !res.pythonUnavailable,
      error: res.error || '无法读取本地量化特征库摘要',
      dataDir,
      dbPath,
      dbSizeMb: 0,
      totalSeries: 0,
      marketsCount: {},
      benchmarksReady: ed.features.crypto ? { CN: false, US: false, CRYPTO: false } : { CN: false, US: false },
      calendars: {},
      items: [],
      writeLocked: isDbWriteLocked(dbPath),
    };
  }
  const out = {
    ...res.data,
    exists: res.data.exists !== undefined ? Boolean(res.data.exists) : true,
    status: res.data.status || 'ready',
    available: true,
    dataDir,
    writeLocked: isDbWriteLocked(dbPath),
  };
  LAST_GOOD_SUMMARY_BY_DIR.set(path.resolve(dataDir), out);
  return out;
}

async function getUniverseDayCoverage(day = '') {
  const dataDir = getDataDirReadOnly();
  const dbPath = getMarketDuckDbPath(dataDir);
  if (isDbWriteLocked(dbPath)) return { ok: false, writeLocked: true, pools: [] };
  const args = ['universe-coverage', '--data-dir', dataDir];
  if (day) args.push('--date', day);
  const result = await runPythonJsonCommandAsync(args, {
    timeoutMs: 12000, dbPaths: [dbPath], lockMode: 'read', lockOwner: 'universe-coverage',
  });
  return result.ok && result.data
    ? result.data
    : { ok: false, writeLocked: isDbWriteLocked(dbPath), error: result.error, pools: [] };
}

async function getQuantDataSummaryAsync(options = {}) {
  const dataDir = getDataDirReadOnly(options?.dataDir);
  const dbPath = getMarketDuckDbPath(dataDir);
  const ed = getEditionInfo();
  const writeLocked = isDbWriteLocked(dbPath);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      status: 'missing',
      available: true,
      dataDir,
      dbPath,
      dbSizeMb: 0,
      totalSeries: 0,
      marketsCount: {},
      benchmarksReady: ed.features.crypto ? { CN: false, US: false, CRYPTO: false } : { CN: false, US: false },
      calendars: {},
      items: [],
      fundamentalsSummary: { quarterlySymbolsCount: 0, annualSymbolsCount: 0, latestReportDate: null },
      writeLocked,
    };
  }
  if (writeLocked) {
    return buildWriteLockedSummarySnapshot(dataDir, dbPath, ed);
  }
  const timeoutMs = Number(options?.timeoutMs) || 12000;
  const signal = options?.signal || null;
  const dbPaths = getDataDirDuckDbPaths(dataDir);
  const warm = await tryWarmJsonOp('summary', { dataDir }, { timeoutMs, signal, dbPaths, lockMode: 'read' });
  const res =
    warm?.ok && warm.data && warm.data.ok !== false
      ? warm
      : await runPythonJsonCommandAsync(['summary', '--data-dir', dataDir], {
          timeoutMs,
          signal,
          dbPaths,
          lockMode: 'read',
          lockOwner: 'summary',
        });
  if (!res.ok || !res.data) {
    if (isDbWriteLocked(dbPath)) {
      return buildWriteLockedSummarySnapshot(dataDir, dbPath, ed);
    }
    return {
      ok: false,
      exists: fs.existsSync(dbPath),
      status: fs.existsSync(dbPath) ? 'error' : 'missing',
      available: !res.pythonUnavailable,
      error: res.error || '无法读取本地量化特征库摘要',
      dataDir,
      dbPath,
      dbSizeMb: 0,
      totalSeries: 0,
      marketsCount: {},
      benchmarksReady: ed.features.crypto ? { CN: false, US: false, CRYPTO: false } : { CN: false, US: false },
      calendars: {},
      items: [],
      writeLocked: isDbWriteLocked(dbPath),
    };
  }
  const out = {
    ...res.data,
    exists: res.data.exists !== undefined ? Boolean(res.data.exists) : true,
    status: res.data.status || 'ready',
    available: true,
    dataDir,
    writeLocked: isDbWriteLocked(dbPath),
  };
  LAST_GOOD_SUMMARY_BY_DIR.set(path.resolve(dataDir), out);
  return out;
}

const BASE_QUANT_MARKETS = new Set(['CN', 'US', 'HK', 'TW', 'KR', 'JP', 'FR', 'UK', 'DE', 'FUT']);
const BLOCKED_QUOTE_SUFFIX_DIGESTS = new Set([
  'ca9006bd3fb03d35',
  '8591ee9090c0c02c',
  'bd4ef74463ac3c61',
  '42e52be5cde97422',
  'ed26f35d2079033b',
]);

function sha16Upper(val) {
  return crypto.createHash('sha256').update(String(val || '').toUpperCase()).digest('hex').slice(0, 16);
}

function assertSupportedQuantInputs(symbols, market = '') {
  const ed = getEditionInfo();
  if (ed.features.crypto) return;
  const mkt = String(market || '').trim().toUpperCase();
  if (mkt && !BASE_QUANT_MARKETS.has(mkt)) {
    throw new Error(`当前国内版不支持市场类型 (${mkt})，仅支持 A 股及全球主流股市与期货`);
  }
  const list = Array.isArray(symbols) ? symbols : [symbols];
  for (const raw of list) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const up = s.toUpperCase();
    const unsupported =
      up.startsWith('CRYPTO.') ||
      up.endsWith('.CRYPTO') ||
      up.includes('/') ||
      /^[A-Z0-9]{2,12}_[A-Z]{3,6}$/.test(up) ||
      /^[A-Z0-9]{2,12}-[A-Z]{3,6}$/.test(up) ||
      (/^[A-Z0-9]{6,14}$/.test(up) &&
        (BLOCKED_QUOTE_SUFFIX_DIGESTS.has(sha16Upper(up.slice(-4))) ||
          (up.length >= 7 && BLOCKED_QUOTE_SUFFIX_DIGESTS.has(sha16Upper(up.slice(-5))))));
    if (unsupported) {
      throw new Error(`当前国内版不支持该资产标识 (${s})`);
    }
  }
}

function getSymbolBars({ symbol, market = '', start = '', end = '', freq = '1d', dataDir: overrideDataDir = null }) {
  try {
    assertSupportedQuantInputs([symbol], market);
  } catch (err) {
    return { ok: false, error: err.message, bars: [] };
  }
  const dataDir = getDataDirReadOnly(overrideDataDir);
  const dbPath = getMarketDuckDbPath(dataDir);
  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      status: 'missing',
      symbol: String(symbol || '').trim(),
      market: String(market || '').toUpperCase(),
      freq: freq || '1d',
      dbPath,
      bars: [],
    };
  }
  const args = ['bars', '--data-dir', dataDir, '--symbol', String(symbol || '').trim(), '--freq', freq || '1d'];
  if (market) args.push('--market', String(market).toUpperCase());
  if (start) args.push('--start', String(start).slice(0, 10));
  if (end) args.push('--end', String(end).slice(0, 10));
  const res = runPythonJsonCommand(args, 15000, null, {
    dbPaths: [dbPath],
    lockMode: 'read',
  });
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || '读取本地量化特征库 K 线失败', bars: [] };
  }
  return { exists: true, status: 'ready', ...res.data };
}

async function getQuantDataBarsAsync(options = {}) {
  const {
    symbol,
    market = '',
    start = '',
    end = '',
    freq = '1d',
    dataDir: overrideDataDir = null,
    timeoutMs = 15000,
    signal = null,
  } = options && typeof options === 'object' ? options : {};
  try {
    assertSupportedQuantInputs([symbol], market);
  } catch (err) {
    return { ok: false, error: err.message, bars: [] };
  }
  const dataDir = getDataDirReadOnly(overrideDataDir);
  const dbPath = getMarketDuckDbPath(dataDir);
  const cleanSymbol = String(symbol || '').trim();
  const cleanMarket = String(market || '').toUpperCase();
  const cleanFreq = freq || '1d';
  const cleanStart = start ? String(start).slice(0, 10) : '';
  const cleanEnd = end ? String(end).slice(0, 10) : '';
  if (!fs.existsSync(dbPath)) {
    return {
      ok: true,
      exists: false,
      status: 'missing',
      symbol: cleanSymbol,
      market: cleanMarket,
      freq: cleanFreq,
      dbPath,
      bars: [],
    };
  }
  const warm = await tryWarmJsonOp(
    'bars',
    {
      dataDir,
      symbol: cleanSymbol,
      market: cleanMarket,
      start: cleanStart,
      end: cleanEnd,
      freq: cleanFreq,
    },
    { timeoutMs: Number(timeoutMs) || 15000, signal, dbPaths: [dbPath], lockMode: 'read' }
  );
  let res = warm?.ok && warm.data && warm.data.ok !== false ? warm : null;
  if (!res) {
    const args = ['bars', '--data-dir', dataDir, '--symbol', cleanSymbol, '--freq', cleanFreq];
    if (cleanMarket) args.push('--market', cleanMarket);
    if (cleanStart) args.push('--start', cleanStart);
    if (cleanEnd) args.push('--end', cleanEnd);
    res = await runPythonJsonCommandAsync(args, {
      timeoutMs: Number(timeoutMs) || 15000,
      signal,
      dbPaths: [dbPath],
      lockMode: 'read',
      lockOwner: 'bars',
    });
  }
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error || '读取本地量化特征库 K 线失败', bars: [] };
  }
  return { exists: true, status: 'ready', ...res.data };
}

function buildPaidSourceTempConfig(source, market = '', symbols = []) {
  if (source !== 'tushare' && source !== 'custom_rest') return null;
  const { resolvePaidSourceConfigPayload } = require('./watchlist-coverage-service.cjs');
  const payload = resolvePaidSourceConfigPayload(source, market, null, symbols);
  if (!payload) return null;
  const tmpFile = path.join(os.tmpdir(), `srw-quant-src-${crypto.randomBytes(5).toString('hex')}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify(payload), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  } catch (err) {
    if (err.code !== 'EEXIST') {
      try { fs.unlinkSync(tmpFile); } catch { /* file was not created */ }
    }
    throw err;
  }
  return tmpFile;
}

async function runDataSyncWithHandoff(payload, ctx, { handoffEnv } = {}) {
  if (ctx.isCancelled()) return;
  const symbols = Array.isArray(payload?.symbols) ? payload.symbols : [];
  if (!symbols.length) throw new Error('重试同步缺少标的列表');
  const market = payload?.market ? String(payload.market).toUpperCase() : '';
  assertSupportedQuantInputs(symbols, market);
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();
  let tmpCfg;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    const freq = payload.freq || '1d';
    const source = String(payload.source || 'auto').toLowerCase();
    tmpCfg = buildPaidSourceTempConfig(source, market, symbols);
    const args = ['sync', '--data-dir', dataDir, '--symbols', symbols.join(','), '--freq', freq, '--source', source];
    if (market) args.push('--market', market);
    if (payload.start) args.push('--start', String(payload.start).slice(0, 10));
    if (payload.end) args.push('--end', String(payload.end).slice(0, 10));
    if (payload.force) args.push('--force');
    if (payload.repairMode) args.push('--repair');
    if (tmpCfg) args.push('--config-json', tmpCfg);
    return await runPythonStreamCommand(args, ctx, 10 * 60 * 1000, true, { extraEnv: handoffEnv });
  } finally {
    if (tmpCfg) {
      try {
        fs.unlinkSync(tmpCfg);
      } catch {
        // ignore
      }
    }
  }
}

async function executeDataSync(payload, ctx) {
  if (ctx.isCancelled()) return;
  const symbols = Array.isArray(payload?.symbols) ? payload.symbols : [];
  if (!symbols.length) throw new Error('重试同步缺少标的列表');
  const market = payload?.market ? String(payload.market).toUpperCase() : '';
  assertSupportedQuantInputs(symbols, market);
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();
  const marketDbPath = getMarketDuckDbPath(dataDir);
  const lockOwner = `${symbols.slice(0, 2).join(',')} (${ctx.jobId})`;

  return enqueueDuckWrite({
    dbPaths: [marketDbPath],
    owner: lockOwner,
    jobId: ctx.jobId,
    symbols,
    freq: payload.freq || '1d',
    market: market || null,
    dataDir,
    ctx,
    run: (handoff) => runDataSyncWithHandoff(payload, ctx, handoff),
  });
}

function startDataSyncJob(params = {}) {
  assertNotReplayQuantWrite(params, '历史回溯模式下禁止发起实时数据同步');
  const workspaceId = resolveQuantJobWorkspaceId(params);
  const rawSymbols = Array.isArray(params.symbols)
    ? params.symbols
    : String(params.symbols || '')
        .split(/[\s,，;；]+/)
        .filter(Boolean);
  const symbols = [...new Set(rawSymbols.map((s) => String(s).trim()).filter(Boolean))];
  if (!symbols.length) {
    throw new Error('请至少提供 1 个标的代码');
  }
  const dataDir = params.dataDir ? path.resolve(String(params.dataDir)) : getDataDir();
  const marketDbPath = getMarketDuckDbPath(dataDir);

  const market = params.market ? String(params.market).toUpperCase() : '';
  assertSupportedQuantInputs(symbols, market);
  const start = params.start ? String(params.start).slice(0, 10) : '';
  const end = params.end ? String(params.end).slice(0, 10) : '';
  const freq = params.freq || '1d';
  const source = String(params.source || 'auto').toLowerCase();
  const force = Boolean(params.force);
  const retryPayload = {
    symbols,
    market,
    start,
    end,
    freq,
    source,
    force,
    dataDir,
    ...(workspaceId ? { workspaceId } : {}),
  };
  return enqueueQueuedWriteJob({
    kind: 'quant_sync',
    title: `本地特征库历史数据同步 (${symbols.slice(0, 3).join(', ')}${symbols.length > 3 ? ` 等${symbols.length}只` : ''})`,
    meta: retryPayload,
    retryPayload,
    dbPaths: [marketDbPath],
    owner: `${symbols.slice(0, 2).join(',')}`,
    symbols,
    freq,
    market: market || null,
    dataDir,
    runner: (ctx, handoff) => runDataSyncWithHandoff(retryPayload, ctx, handoff),
  });
}

async function importCsvHistory(params = {}, opts = {}) {
  assertNotReplayQuantWrite(params, '历史回溯模式下禁止导入本地行情数据');
  assertNotReplayQuantWrite(opts, '历史回溯模式下禁止导入本地行情数据');
  const membership = params.kind === 'constituents';
  const symbol = String(params.symbol || '').trim();
  const universe = membership ? validateUniverseId(params.universeId) : '';
  const source = String(params.source || '').trim();
  if (membership) {
    if (![
      'cn_hs300', 'cn_zz500', 'cn_zz1000', 'cn_sh', 'cn_cyb', 'cn_kc50',
      'us_sp500', 'us_ndx100', 'us_dji', 'us_sox', 'us_iwm',
      'hk_hsi', 'hk_hstech', 'hk_hscei',
    ].includes(universe)) {
      throw Object.assign(new Error('请选择可导入历史成分的指数。'), { statusCode: 400 });
    }
    if (!source || typeof params.csvText !== 'string' || !params.csvText.trim() || params.filePath) {
      throw Object.assign(new Error('请选择完整成分 CSV 并填写来源或版本。'), { statusCode: 400 });
    }
    assertSupportedQuantInputs([], UNIVERSE_MARKET_MAP[universe]);
  } else {
    if (!symbol) throw new Error('请填写标的代码（如 300308.SZ / NVDA.US / 00700.HK）');
    assertSupportedQuantInputs([symbol], params.market ? String(params.market).toUpperCase() : '');
  }
  const dataDir = params.dataDir ? path.resolve(String(params.dataDir)) : getDataDir();
  const marketDbPath = getMarketDuckDbPath(dataDir);
  if (isDbWriteLocked(marketDbPath)) {
    throw new Error(`本地量化特征库正在执行写入任务（${getDbWriteLockOwner(marketDbPath)}），请稍后再导入。`);
  }

  let targetFile = params.filePath ? path.resolve(String(params.filePath).trim()) : '';
  let createdTemp = false;
  if (!targetFile && params.csvText) {
    const ext = String(params.fileName || '').toLowerCase().endsWith('.parquet') ? '.parquet' : '.csv';
    targetFile = path.join(os.tmpdir(), `srw-quant-import-${crypto.randomBytes(5).toString('hex')}${ext}`);
    fs.writeFileSync(targetFile, String(params.csvText), 'utf8');
    createdTemp = true;
  }
  if (!targetFile || !fs.existsSync(targetFile)) {
    throw new Error('请上传 CSV 文件内容或提供存在的本地 CSV/Parquet 文件路径');
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const args = [membership ? 'import-constituents' : 'import-csv', '--data-dir', dataDir, '--file', targetFile];
  if (membership) {
    args.push('--universe', universe, '--source', source);
  } else {
    args.push('--symbol', symbol, '--freq', params.freq || '1d');
    if (params.market) args.push('--market', String(params.market).toUpperCase());
    if (params.colMap && typeof params.colMap === 'object') args.push('--col-map', JSON.stringify(params.colMap));
    if (params.volumeMultiplier) args.push('--volume-multiplier', String(params.volumeMultiplier));
    if (params.name) args.push('--name', String(params.name));
  }

  const lockOwner = `CSV导入 ${membership ? universe : symbol}`;
  try {
    return await withDbHandoffLock(
      [marketDbPath],
      { mode: 'write', owner: lockOwner, failFastIfBusy: true },
      async ({ handoffEnv }) => {
        const res = membership
          ? await runPythonJsonCommandAsync(args, { timeoutMs: 60000, extraEnv: handoffEnv })
          : runPythonJsonCommand(args, 60000, null, { extraEnv: handoffEnv });
        if (!res.ok || !res.data) {
          throw new Error(res.error || '离线 CSV/Parquet 导入失败');
        }
        return { ok: true, ...res.data };
      }
    );
  } finally {
    if (createdTemp) {
      try {
        fs.unlinkSync(targetFile);
      } catch {
        // ignore
      }
    }
  }
}

// ============================================================================
// 2.5 私募级模板目录、股票池断点同步、全市场选股与因子 IC / Walk-Forward 验证
// ============================================================================

function getQuantTemplatesAndFactors(options = {}) {
  const forceRefresh = Boolean(options && options.refresh);
  if (!forceRefresh && _cachedTemplatesCatalog) {
    return JSON.parse(JSON.stringify(_cachedTemplatesCatalog));
  }
  const res = runPythonJsonCommand(['templates'], 15000);
  if (res.ok && res.data && Array.isArray(res.data.templates) && Array.isArray(res.data.factors)) {
    const payload = {
      ok: true,
      source: 'python',
      pythonAvailable: true,
      templates: res.data.templates,
      factors: res.data.factors,
      factorCount: Number(res.data.factorCount || res.data.factors.length),
    };
    _cachedTemplatesCatalog = payload;
    return JSON.parse(JSON.stringify(payload));
  }
  const fallbackTemplates = buildFallbackPrivateFundTemplates();
  return {
    ok: true,
    source: 'fallback',
    pythonAvailable: false,
    warning: res.error || 'Python 量化内核暂未就绪，已加载内置私募策略模板与 31 因子目录',
    templates: fallbackTemplates,
    factors: FALLBACK_QUANT_FACTORS.map((f) => ({ ...f })),
    factorCount: FALLBACK_QUANT_FACTORS.length,
  };
}

function validateUniverseId(rawUniverseId, { allowDuckdbAll = false } = {}) {
  const uid = String(rawUniverseId || '').trim().toLowerCase();
  if (!uid) return allowDuckdbAll ? 'duckdb_all' : '';
  if (allowDuckdbAll && (uid === 'duckdb_all' || uid === 'all')) return 'duckdb_all';
  if (!Object.prototype.hasOwnProperty.call(UNIVERSE_MARKET_MAP, uid)) {
    throw new Error(
      `不支持的股票池标识 (${rawUniverseId})。允许值：${Object.keys(UNIVERSE_MARKET_MAP).join(', ')}`
    );
  }
  return uid;
}

function defaultStartDateTwoYearsAgo() {
  const d = new Date();
  d.setFullYear(d.getFullYear() - 2);
  return d.toISOString().slice(0, 10);
}

async function runUniverseSyncWithHandoff(payload, ctx, { handoffEnv } = {}) {
  if (ctx.isCancelled()) return;
  const universeId = validateUniverseId(payload?.universeId || payload?.universe, { allowDuckdbAll: false });
  if (!universeId) throw new Error('重试股票池同步缺少 universeId');
  const market = UNIVERSE_MARKET_MAP[universeId];
  assertSupportedQuantInputs([], market);
  const start = String(payload?.start || payload?.startDate || defaultStartDateTwoYearsAgo()).slice(0, 10);
  const end = String(payload?.end || payload?.endDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const batchSize = Math.max(1, Math.min(500, Math.trunc(Number(payload?.batchSize) || 50)));
  const resume = payload?.resume !== false;
  const force = Boolean(payload?.force);
  const liveRefresh = Boolean(payload?.liveRefresh);
  const maxSymbolsRaw =
    payload?.maxSymbols !== undefined && payload?.maxSymbols !== null && payload?.maxSymbols !== ''
      ? Math.trunc(Number(payload.maxSymbols))
      : null;
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();

  fs.mkdirSync(dataDir, { recursive: true });
  const args = [
    'sync-universe',
    '--data-dir',
    dataDir,
    '--universe',
    universeId,
    '--start',
    start,
    '--end',
    end,
    '--batch-size',
    String(batchSize),
    resume ? '--resume' : '--no-resume',
  ];
  if (force) args.push('--force');
  if (liveRefresh) args.push('--live-refresh');
  if (maxSymbolsRaw !== null) args.push('--max-symbols', String(maxSymbolsRaw));
  const done = await runPythonStreamCommand(args, ctx, 30 * 60 * 1000, true, { extraEnv: handoffEnv });
  return {
    ok: true,
    universeId,
    market,
    summary: done.summary || done,
  };
}

async function executeUniverseSync(payload, ctx) {
  if (ctx.isCancelled()) return;
  const universeId = validateUniverseId(payload?.universeId || payload?.universe, { allowDuckdbAll: false });
  if (!universeId) throw new Error('重试股票池同步缺少 universeId');
  const market = UNIVERSE_MARKET_MAP[universeId];
  assertSupportedQuantInputs([], market);
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();
  const marketDbPath = getMarketDuckDbPath(dataDir);
  const lockOwner = `股票池 ${universeId} (${ctx.jobId})`;

  return enqueueDuckWrite({
    dbPaths: [marketDbPath],
    owner: lockOwner,
    jobId: ctx.jobId,
    market: market || null,
    dataDir,
    ctx,
    run: (handoff) => runUniverseSyncWithHandoff(payload, ctx, handoff),
  });
}

function startUniverseSyncJob(params = {}) {
  assertNotReplayQuantWrite(params, '历史回溯模式下禁止发起股票池同步');
  const workspaceId = resolveQuantJobWorkspaceId(params);
  const universeId = validateUniverseId(params.universeId || params.universe, { allowDuckdbAll: false });
  if (!universeId) {
    throw new Error('请指定要同步的股票池 universeId（如 cn_hs300 / us_sp500）');
  }
  const market = UNIVERSE_MARKET_MAP[universeId];
  assertSupportedQuantInputs([], market);

  const dataDir = params.dataDir ? path.resolve(String(params.dataDir)) : getDataDir();
  const marketDbPath = getMarketDuckDbPath(dataDir);

  const start = String(params.start || params.startDate || defaultStartDateTwoYearsAgo()).slice(0, 10);
  const end = String(params.end || params.endDate || new Date().toISOString().slice(0, 10)).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(start) || !/^\d{4}-\d{2}-\d{2}$/.test(end) || start > end) {
    throw new Error(`同步日期区间无效：${start} ~ ${end}`);
  }
  const batchSize = Math.max(1, Math.min(500, Math.trunc(Number(params.batchSize) || 50)));
  const resume = params.resume !== false;
  const force = Boolean(params.force);
  const liveRefresh = Boolean(params.liveRefresh);
  const maxSymbolsRaw = params.maxSymbols !== undefined && params.maxSymbols !== null && params.maxSymbols !== ''
    ? Math.trunc(Number(params.maxSymbols))
    : null;
  if (maxSymbolsRaw !== null && (!Number.isFinite(maxSymbolsRaw) || maxSymbolsRaw < 1)) {
    throw new Error('maxSymbols 必须为正整数');
  }

  const label = formatUniverseDisplayLabel(universeId);
  const retryPayload = {
    universeId,
    market,
    start,
    end,
    batchSize,
    resume,
    force,
    liveRefresh,
    maxSymbols: maxSymbolsRaw,
    dataDir,
    ...(workspaceId ? { workspaceId } : {}),
  };

  return enqueueQueuedWriteJob({
    kind: 'quant_universe_sync',
    title: `股票池断点同步 [${market}] ${label}${maxSymbolsRaw ? ` (前${maxSymbolsRaw}只试跑)` : ''}`,
    meta: {
      universeId,
      market,
      start,
      end,
      batchSize,
      resume,
      force,
      liveRefresh,
      maxSymbols: maxSymbolsRaw,
      ...(workspaceId ? { workspaceId } : {}),
    },
    retryPayload,
    dbPaths: [marketDbPath],
    owner: `股票池 ${universeId}`,
    market: market || null,
    dataDir,
    runner: (ctx, handoff) => runUniverseSyncWithHandoff(retryPayload, ctx, handoff),
  });
}

const FUNDAMENTALS_SYNC_UNIVERSES = new Set(['stored_cn', 'cn_hs300', 'cn_zz500', 'cn_zz1000', 'cn_all']);

function fundamentalsSyncUniverse(payload) {
  const rawUniv = String(payload?.universeId || payload?.universe || 'stored_cn').trim().toLowerCase();
  if (!FUNDAMENTALS_SYNC_UNIVERSES.has(rawUniv)) {
    throw Object.assign(new Error('无法识别所选财报股票池，请重新选择。'), { statusCode: 400 });
  }
  return rawUniv;
}

async function runFundamentalsSyncWithHandoff(payload, ctx, { handoffEnv } = {}) {
  if (ctx.isCancelled()) return;
  const universeId = fundamentalsSyncUniverse(payload);
  const resume = payload?.resume !== false;
  const force = Boolean(payload?.force);
  const maxSymbolsRaw =
    payload?.maxSymbols !== undefined && payload?.maxSymbols !== null && payload?.maxSymbols !== ''
      ? Math.trunc(Number(payload.maxSymbols))
      : null;
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();

  fs.mkdirSync(dataDir, { recursive: true });
  const args = [
    'sync-fundamentals',
    '--data-dir',
    dataDir,
    '--universe',
    universeId,
    resume ? '--resume' : '--no-resume',
  ];
  if (force) args.push('--force');
  if (maxSymbolsRaw !== null) args.push('--max-symbols', String(maxSymbolsRaw));
  const done = await runPythonStreamCommand(args, ctx, 30 * 60 * 1000, true, { extraEnv: handoffEnv });
  return {
    ok: true,
    universeId,
    summary: done.summary || done,
  };
}

async function executeFundamentalsSync(payload, ctx) {
  if (ctx.isCancelled()) return;
  const universeId = fundamentalsSyncUniverse(payload);
  const dataDir = payload?.dataDir ? path.resolve(String(payload.dataDir)) : getDataDir();
  const targetDbPaths = getDataDirDuckDbPaths(dataDir);
  const lockOwner = `财报同步 ${universeId} (${ctx.jobId})`;

  return enqueueDuckWrite({
    dbPaths: targetDbPaths,
    owner: lockOwner,
    jobId: ctx.jobId,
    market: 'CN',
    dataDir,
    ctx,
    run: (handoff) => runFundamentalsSyncWithHandoff(payload, ctx, handoff),
  });
}

function startFundamentalsSyncJob(params = {}) {
  assertNotReplayQuantWrite(params, '历史回溯模式下禁止发起财报同步');
  const workspaceId = resolveQuantJobWorkspaceId(params);
  const universeId = fundamentalsSyncUniverse(params);
  const resume = params.resume !== false;
  const force = Boolean(params.force);
  const maxSymbolsRaw =
    params.maxSymbols !== undefined && params.maxSymbols !== null && params.maxSymbols !== ''
      ? Math.trunc(Number(params.maxSymbols))
      : null;
  if (maxSymbolsRaw !== null && (!Number.isFinite(maxSymbolsRaw) || maxSymbolsRaw < 1)) {
    throw new Error('maxSymbols 必须为正整数');
  }
  const dataDir = params.dataDir ? path.resolve(String(params.dataDir)) : getDataDir();
  const targetDbPaths = getDataDirDuckDbPaths(dataDir);
  const label = universeId === 'stored_cn' ? '当前已入库 A 股' : formatUniverseDisplayLabel(universeId);
  const retryPayload = {
    universeId,
    resume,
    force,
    maxSymbols: maxSymbolsRaw,
    dataDir,
    ...(workspaceId ? { workspaceId } : {}),
  };

  return enqueueQueuedWriteJob({
    kind: 'quant_fundamentals_sync',
    title: `批量同步财报季报 [CN] ${label}${maxSymbolsRaw ? ` (前${maxSymbolsRaw}只)` : ''}`,
    meta: { universeId, resume, force, maxSymbols: maxSymbolsRaw, ...(workspaceId ? { workspaceId } : {}) },
    retryPayload,
    dbPaths: targetDbPaths,
    owner: `财报同步 ${universeId}`,
    market: 'CN',
    dataDir,
    runner: (ctx, handoff) => runFundamentalsSyncWithHandoff(retryPayload, ctx, handoff),
  });
}

function symbolToSecid(symbol, market = 'CN') {
  const s = String(symbol || '').trim().toUpperCase();
  const mkt = String(market || 'CN').toUpperCase();
  if (!s) return '';
  if (mkt === 'US' || s.endsWith('.US')) {
    return s.endsWith('.US') ? s : s + '.US';
  }
  const code = s.replace(/\.(SH|SZ|BJ)$/i, '');
  if (s.endsWith('.SH') || code.startsWith('6')) return `1.${code}`;
  return `0.${code}`;
}

function extractPrivateFundSpecFields(rawSpec = {}) {
  const merged = {
    ...(rawSpec.quantConfig && typeof rawSpec.quantConfig === 'object' ? rawSpec.quantConfig : {}),
    ...rawSpec,
  };
  const out = {};
  for (const key of PRIVATE_FUND_SPEC_KEYS) {
    if (merged[key] !== undefined) {
      out[key] = merged[key];
    }
  }
  return out;
}

function submittedFeeOverrides(rawSpec, market, universeId, defensiveSymbol) {
  const overrides = rawSpec.feeOverrides && typeof rawSpec.feeOverrides === 'object' ? rawSpec.feeOverrides : {};
  // The CN market profile is for equities. A pure domestic ETF pool is exempt from stamp duty.
  const pureEtfPool = market === 'CN' && universeId === 'cn_etf' && !defensiveSymbol && !rawSpec.symbols?.length;
  return pureEtfPool ? { sellStampDuty: 0, ...overrides } : overrides;
}

const TOP_LEVEL_INDUSTRY_CAP_KEYS = [
  'maxIndustryWeight',
  'max_industry_weight',
  'maxSectorPct',
  'sectorConcentration',
  'sectorCap',
  'sector_cap',
];

function extractIndustryRiskSpecFields(rawSpec = {}) {
  const merged = {
    ...(rawSpec.quantConfig && typeof rawSpec.quantConfig === 'object' ? rawSpec.quantConfig : {}),
    ...rawSpec,
  };
  const out = {};
  for (const key of TOP_LEVEL_INDUSTRY_CAP_KEYS) {
    const raw = merged[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (!Number.isFinite(num) || num < 0 || num > 100) {
      throw Object.assign(new Error(`非法的行业风控上限参数 ${key}：须为 [0, 100] 范围内的有限数值`), {
        statusCode: 400,
        code: 'INVALID_INDUSTRY_RISK_PARAM',
      });
    }
    out[key] = num;
  }
  if (merged.industryTaxonomy !== undefined && merged.industryTaxonomy !== null && String(merged.industryTaxonomy).trim() !== '') {
    const taxonomy = String(merged.industryTaxonomy).trim();
    if (!/^[a-zA-Z0-9_-]{1,32}$/.test(taxonomy)) {
      throw Object.assign(new Error(`非法的行业分类口径 industryTaxonomy: ${taxonomy}`), {
        statusCode: 400,
        code: 'INVALID_INDUSTRY_RISK_PARAM',
      });
    }
    out.industryTaxonomy = taxonomy;
  }
  if (merged.industryLevel !== undefined && merged.industryLevel !== null && String(merged.industryLevel).trim() !== '') {
    const level = Number(merged.industryLevel);
    if (!Number.isInteger(level) || level < 1 || level > 4) {
      throw Object.assign(new Error('非法的行业分类层级 industryLevel：须为 1-4 的整数'), {
        statusCode: 400,
        code: 'INVALID_INDUSTRY_RISK_PARAM',
      });
    }
    out.industryLevel = level;
  }
  return out;
}

const SNAPSHOT_METADATA = {
  universeSnapshotMode: 'point_in_time_snapshot_static',
  survivorshipNote: '历史回测基于当前已同步指数成分快照与上市/退市日过滤，财报采用 notice_date PIT 对齐；若无历史逐日成分变更表，指数成分仍存在一定静态快照偏差。',
};

const PIT_LIVE_ONLY = ['minPct', 'maxPct', 'minTurnover', 'minVolRatio', 'minCapYi', 'maxCapYi',
  'minCapUsdB', 'maxCapUsdB', 'industry', 'strategyId'];
const LIVE_PIT_ONLY = ['asOfDate', 'minRoe', 'minRevYoy', 'roe_pit', 'gross_margin_pit', 'rev_yoy_pit',
  'profit_yoy_pit', 'ocf_to_profit_pit', 'rd_intensity_pit'];
const hasValue = (value) => value !== undefined && value !== null && value !== '';

const READ_UNIVERSE_MEMBERS = [
  'import json, sys',
  'from pathlib import Path',
  'from quant_engine.storage.duckdb_store import DuckDBStore',
  'if not (Path(sys.argv[1]) / "duckdb" / "market.duckdb").is_file():',
  '    print(json.dumps({"members": []}))',
  '    sys.exit(0)',
  'with DuckDBStore(sys.argv[1], read_only=True) as store:',
  '    rows = store.query_universe_members(sys.argv[2], sys.argv[3])',
  '    print(json.dumps({"members": rows["symbol"].tolist() if not rows.empty else []}))',
].join('\n');

function isValidCalendarIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === m && dt.getUTCDate() === d;
}

const STRICT_PIT_ISO_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

function normalizeStrictPitIsoDate(val) {
  if (!hasValue(val)) return null;
  const raw = String(val).trim().replace(/\//g, '-');
  const m = STRICT_PIT_ISO_RE.exec(raw);
  if (!m) return null;
  const datePart = m[1];
  if (!isValidCalendarIsoDate(datePart)) return null;
  if (m[2] !== undefined) {
    const hh = Number(m[2]);
    const mm = Number(m[3]);
    const ss = m[4] !== undefined ? Number(m[4]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
    if (m[6] !== undefined) {
      const tzH = Number(m[6]);
      const tzM = Number(m[7]);
      if (tzH < 0 || tzH > 14 || tzM < 0 || tzM > 59 || (tzH === 14 && tzM > 0)) return null;
    }
  }
  return datePart;
}

async function screenFullMarketStocks(params = {}) {
  const ed = getEditionInfo();
  const market = String(params.market || 'CN').trim().toUpperCase();
  if (!['CN', 'US'].includes(market)) throw new Error('全市场选股仅支持 CN 或 US');
  assertSupportedQuantInputs(params.symbols || [], market);

  const mode = ['duckdb', 'live', 'auto'].includes(String(params.mode || '').toLowerCase())
    ? String(params.mode).toLowerCase() : 'auto';
  const isReplay = Boolean(
    params.isReplaying === true ||
      params.isReplaying === 'true' ||
      params.replay === true ||
      params.replay === 'true' ||
      params.replayActive === true ||
      params.replayActive === 'true' ||
      (params.replayAsOfDate !== undefined &&
        params.replayAsOfDate !== null &&
        String(params.replayAsOfDate).trim() !== '')
  );
  const rawRequestedAsOf = hasValue(params.asOfDate)
    ? params.asOfDate
    : hasValue(params.replayAsOfDate)
    ? params.replayAsOfDate
    : undefined;
  const hasAsOfParam = hasValue(rawRequestedAsOf);
  const effectiveAsOfDate = hasAsOfParam ? normalizeStrictPitIsoDate(rawRequestedAsOf) : undefined;
  const rawAsOfDate = hasAsOfParam ? (effectiveAsOfDate || String(rawRequestedAsOf).trim()) : '';
  const universeId = validateUniverseId(params.universeId, { allowDuckdbAll: true });
  if (universeId !== 'duckdb_all' && UNIVERSE_MARKET_MAP[universeId] !== market) {
    throw new Error(`股票池 ${universeId} 与目标市场 ${market} 不匹配`);
  }

  const allowLive = ed.edition !== 'cn_commercial';
  const limit = Math.max(1, Math.min(200, Math.trunc(Number(params.limit) || 30)));
  const dataDir = getDataDirReadOnly(params.dataDir);
  const marketDbPath = getMarketDuckDbPath(dataDir);
  const timeoutMs = Math.max(5000, Math.min(120000, Number(params.timeoutMs) || 60000));
  const signal = params.signal;
  if (hasValue(params.factorWeights) && typeof params.factorWeights !== 'object') {
    throw Object.assign(new Error('factorWeights 必须为因子权重对象或数组'), { statusCode: 400 });
  }
  const customWeights = params.factorWeights && typeof params.factorWeights === 'object' &&
    Object.keys(params.factorWeights).length > 0;
  const explicitFilters = buildScreenerFiltersFromParams({ filters: params.filters });
  const supportedOperators = ['<', '<=', '>', '>=', '==', '!='];
  if ((hasValue(params.filters) && !Array.isArray(params.filters)) ||
      (Array.isArray(params.filters) && explicitFilters.length !== params.filters.length) ||
      explicitFilters.some((rule) => !supportedOperators.includes(rule.op))) {
    throw new Error('筛选规则必须包含有效字段、比较运算符及数值');
  }
  const numericKeys = ['minPrice', 'maxPrice', 'minAmountWan', 'minAmountYi', 'minPct', 'maxPct', 'minTurnover',
    'minVolRatio', 'minPe', 'maxPe', 'maxPb', 'minCapYi', 'maxCapYi', 'minCapUsdB', 'maxCapUsdB',
    'minRoe', 'minRevYoy', 'minListDays', 'minFactorCoverage', 'minRequired'];
  for (const key of numericKeys) {
    if (hasValue(params[key]) && !Number.isFinite(Number(params[key]))) throw new Error('筛选数值无效：' + key);
  }
  if (hasValue(params.signalFilter) && !['any', 'buy_recent', 'in_position'].includes(params.signalFilter)) {
    throw new Error('未知的实时策略信号过滤条件');
  }
  const requestedAmounts = [
    hasValue(params.minAmountWan) ? Number(params.minAmountWan) : null,
    hasValue(params.minAmountYi) ? Number(params.minAmountYi) * 10000 : null,
  ].filter((value) => value != null);
  const minAmountWan = requestedAmounts.length ? Math.max(0, ...requestedAmounts) : undefined;
  const numericConstraintIsActive = (key) => hasValue(params[key]) && Number(params[key]) > 0;
  const liveOnly = PIT_LIVE_ONLY.filter((key) =>
    ['industry', 'strategyId'].includes(key) ? String(params[key] || '').trim() : key.endsWith('Pct')
      ? hasValue(params[key]) : numericConstraintIsActive(key)
  );
  for (const rule of explicitFilters) {
    if (['pct', 'volume_ratio'].includes(rule.field)) liveOnly.push(rule.field);
  }
  if (params.signalFilter && params.signalFilter !== 'any') liveOnly.push('signalFilter');

  const emptyCoverage = {
    universeId, market, memberCount: 0, validPriceCount: 0, rankedCount: 0, fundamentalsAttached: false,
    requiredFactorCoverage: { count: 0, ratio: 0 }, dataCoverageStatus: 'insufficient_bars', missingRequiredFields: [],
  };
  const failure = (dataSourceMode, errorCode, error, extra = {}) => ({
    ok: false, market, dataSourceMode, errorCode, error: sanitizeQuantDisplayText(error), items: [], ...extra,
  });
  const editionFailure = (coverageDiagnostics) => failure(
    'duckdb_required', 'EDITION_FEATURE_DISABLED', '国内商业版仅提供本地 PIT 多因子选股。请在「本地数据仓管理」同步股票池。',
    { coverageDiagnostics, universeStats: coverageDiagnostics },
  );

  if (rawAsOfDate && !isValidCalendarIsoDate(rawAsOfDate)) {
    return failure('duckdb_required', 'INVALID_ASOF_DATE', '无效的截面日期 asOfDate，需为有效日历日期 YYYY-MM-DD', {
      statusCode: 400,
    });
  }
  if (isReplay && !effectiveAsOfDate) {
    return failure('duckdb_required', 'REPLAY_ASOF_REQUIRED', '历史回溯模式下必须提供有效截面日期 asOfDate，禁止运行实时选股', {
      statusCode: 400,
    });
  }
  if ((isReplay || Boolean(effectiveAsOfDate)) && mode === 'live') {
    return failure(
      'duckdb_required',
      'REPLAY_LIVE_FORBIDDEN',
      '历史回溯模式或指定截面日时禁止运行实时全市场扫描，请切换为历史时点模式',
      { statusCode: 400, asOfDate: effectiveAsOfDate || null }
    );
  }

  const runLiveFallback = async (fallbackReason, coverageDiagnostics) => {
    const safeFallbackReason = fallbackReason ? sanitizeQuantDisplayText(fallbackReason) : fallbackReason;
    if (!allowLive) return editionFailure(coverageDiagnostics);
    if (isReplay) {
      return failure(
        'duckdb_required',
        'REPLAY_LIVE_FORBIDDEN',
        '历史回溯模式下禁止回退实时行情扫描',
        { statusCode: 400, asOfDate: effectiveAsOfDate || null, coverageDiagnostics, universeStats: coverageDiagnostics, fallbackReason: safeFallbackReason }
      );
    }
    const { screenLiveMarketStocks, isLiveNumericFilter } = require('./strategy-signal-engine.cjs');
    const unsupported = [
      ...LIVE_PIT_ONLY.filter((key) => hasValue(params[key])),
      ...explicitFilters.filter((rule) => !isLiveNumericFilter(rule)).map((rule) => rule.field),
    ];
    if (customWeights) unsupported.push('factorWeights');
    for (const key of ['neutralizeIndustry', 'neutralizeSize', 'requireMaBull']) {
      if (params[key]) unsupported.push(key);
    }
    for (const key of ['minListDays', 'minFactorCoverage']) {
      if (numericConstraintIsActive(key)) unsupported.push(key);
    }
    if (params.symbols?.length) unsupported.push('symbols');
    if (market !== 'US') {
      for (const key of ['minCapUsdB', 'maxCapUsdB']) if (numericConstraintIsActive(key)) unsupported.push(key);
    }

    let universeMembers;
    if (universeId !== 'duckdb_all') {
      if (fs.existsSync(marketDbPath)) {
        const members = await runPythonJsonCommandAsync([dataDir, universeId, market], {
          timeoutMs: Math.min(timeoutMs, 10000),
          signal,
          maxOutputBytes: 1024 * 1024,
          pythonCode: READ_UNIVERSE_MEMBERS,
          dbPaths: [marketDbPath],
          lockMode: 'read',
        });
        if (members.ok && members.data?.members?.length) {
          universeMembers = new Set(members.data.members.map((symbol) => String(symbol).toUpperCase()));
        } else {
          unsupported.push('universeId');
        }
      } else {
        unsupported.push('universeId');
      }
    }
    const unsupportedConstraints = [...new Set(unsupported)];
    if (unsupportedConstraints.length) {
      return failure(
        'duckdb_required', 'LIVE_FALLBACK_CONSTRAINTS_UNSUPPORTED',
        `当前筛选包含本地 PIT 基本面/多因子/历史日期约束（${unsupportedConstraints.join('、')}），实时行情无法精确执行；请先在「本地数据仓管理」同步对应股票池与财务底座后再筛选。`,
        { unsupportedConstraints, coverageDiagnostics, universeStats: coverageDiagnostics, fallbackReason: safeFallbackReason },
      );
    }

    const live = await screenLiveMarketStocks({ ...params, market, universeId, universeMembers,
      numericFilters: explicitFilters, minAmountWan: minAmountWan ?? (market === 'CN' ? 30000 : 1000), limit });
    if (!live.ok) return { ...failure('live_paginated', live.errorCode, live.error), ...live, error: sanitizeQuantDisplayText(live.error), fallbackReason: safeFallbackReason, coverageDiagnostics };
    const items = live.items.map((item, index) => ({
      ...item, close: item.price, pbMrq: item.pb, roePct: null, revYoyPct: null,
      compositeScore: null, rank: index + 1, factorScores: {},
      reason: item.latestSignal
        ? `实时多页扫描 #${index + 1} · ${item.latestSignal.side === 'BUY' ? '策B' : '策S'}(${item.latestSignal.barsAgo}日前)`
        : `实时行情 #${index + 1}`,
    }));
    return {
      ...live, items, dataSourceMode: 'live_paginated', fallbackReason: safeFallbackReason, coverageDiagnostics,
      asOfDate: live.quoteAsOfDate || new Date().toISOString().slice(0, 10),
      pitNote: live.sourceNote || '实时行情采用当日成交额。历史 PIT 选股采用近 5 日平均成交额与按披露时点对齐的财报。',
      universeStats: {
        universeId: universeMembers ? universeId : market === 'US' ? 'us_live_all' : 'cn_live_all',
        market, memberCount: universeMembers?.size ?? live.totalPoolScanned, rankedCount: live.matchedCount,
        fundamentalsAttached: false,
      },
    };
  };

  if (mode === 'live' || (mode === 'auto' && liveOnly.length > 0)) {
    return runLiveFallback(mode === 'auto' ? '本次请求包含实时行情条件' : undefined, emptyCoverage);
  }
  if (liveOnly.length) {
    return failure('duckdb_pit', 'PIT_CONSTRAINTS_UNSUPPORTED', `本地 PIT 筛选无法执行这些实时条件：${liveOnly.join('、')}`,
      { unsupportedConstraints: liveOnly });
  }
  const specPayload = {
    edition: ed.edition, market, universeId, symbols: params.symbols,
    asOfDate: effectiveAsOfDate,
    limit, ...normalizeScreenerRuleSpec(params),
  };

  const screenDbPaths = getDataDirDuckDbPaths(dataDir);
  let res = await tryWarmJsonOp('screen', { dataDir, spec: specPayload }, {
    timeoutMs,
    signal,
    dbPaths: screenDbPaths,
    lockMode: 'read',
  });
  if (!res) {
    res = await runPythonJsonCommandAsync(['screen', '--data-dir', dataDir, '--spec', '-'], {
      timeoutMs,
      signal,
      stdinData: JSON.stringify(specPayload),
      dbPaths: screenDbPaths,
      lockMode: 'read',
    });
  }

  const coverageDiagnostics = res.data?.universeStats || emptyCoverage;
  const rawActualAsOf =
    typeof res.data?.asOfDate === 'string' && res.data.asOfDate.trim()
      ? res.data.asOfDate.trim()
      : null;
  const actualAsOfDate = rawActualAsOf ? normalizeStrictPitIsoDate(rawActualAsOf) : null;
  if (res.ok && coverageDiagnostics.dataCoverageStatus === 'ready') {
    if (effectiveAsOfDate || isReplay) {
      if (!actualAsOfDate) {
        return failure(
          'duckdb_pit',
          'PIT_ASOF_DATE_MISSING',
          '历史截面选股未返回有效的实际截面日期，已拦截结果以防未来数据泄漏',
          {
            statusCode: 502,
            asOfDate: null,
            requestedAsOfDate: effectiveAsOfDate || null,
            coverageDiagnostics,
            universeStats: coverageDiagnostics,
          }
        );
      }
      if (effectiveAsOfDate && actualAsOfDate > effectiveAsOfDate) {
        return failure(
          'duckdb_pit',
          'PIT_LOOKAHEAD_REJECTED',
          `历史截面选股返回日期 (${actualAsOfDate}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`,
          {
            statusCode: 502,
            asOfDate: actualAsOfDate,
            requestedAsOfDate: effectiveAsOfDate,
            coverageDiagnostics,
            universeStats: coverageDiagnostics,
          }
        );
      }
    }
    const items = res.data.items.map((item) => {
      const symbol = String(item.symbol || '');
      return {
        ...item, secid: symbolToSecid(symbol, item.market || market),
        code: symbol.replace(/\.(SH|SZ|BJ|US|HK)$/i, ''), price: item.close, pb: item.pbMrq ?? null,
        amountYi: Number.isFinite(item.amount) ? Number((item.amount / 1e8).toFixed(2)) : null,
      };
    });
    return {
      ...res.data,
      asOfDate: actualAsOfDate,
      requestedAsOfDate: effectiveAsOfDate || res.data?.requestedAsOfDate || null,
      items, market, dataSourceMode: 'duckdb_pit', scannedAt: new Date().toISOString(),
      matchedCount: res.data.universeStats.rankedCount, coverageDiagnostics,
      appliedFilters: { ...specPayload, edition: undefined, mode: undefined },
    };
  }

  const detail = coverageDiagnostics.dataCoverageStatus === 'insufficient_factor_data'
    ? `本地估值或财报因子覆盖不足（缺失字段：${coverageDiagnostics.missingRequiredFields.join('、') || '联合覆盖不足'}）`
    : `本地有效日线仅覆盖 ${coverageDiagnostics.validPriceCount} / ${coverageDiagnostics.memberCount} 只标的`;
  const coverageError = sanitizeQuantDisplayText(res.error || detail);
  if (mode === 'auto' && allowLive && !isReplay && !signal?.aborted) return runLiveFallback(coverageError, coverageDiagnostics);
  if (mode === 'auto' && !allowLive) return editionFailure(coverageDiagnostics);
  return failure('duckdb_pit', 'LOCAL_DATA_INSUFFICIENT',
    `${coverageError}。请在「本地数据仓管理」同步对应股票池的日线、估值及财务数据后重试。`,
    {
      asOfDate: actualAsOfDate,
      requestedAsOfDate: effectiveAsOfDate || res.data?.requestedAsOfDate || null,
      pitNote: res.data?.pitNote,
      coverageDiagnostics,
      universeStats: coverageDiagnostics,
    });
}

async function runFactorIcAnalysis(params = {}) {
  const scope = panelResearchScope(params);
  const wsCtx = resolveBacktestWorkspaceTarget(params);
  validateResearchWindow(params, scope, false, { workspaceRoot: wsCtx.workspaceRoot, stateDir: wsCtx.stateDir });
  const ed = getEditionInfo();
  const market = String(params.market || 'CN').trim().toUpperCase();
  const symbols = Array.isArray(params.symbols)
    ? params.symbols.map((s) => String(s).trim()).filter(Boolean)
    : [];
  assertSupportedQuantInputs(symbols, market);

  const isReplay = Boolean(
    params.isReplaying === true ||
      params.isReplaying === 'true' ||
      params.replay === true ||
      params.replay === 'true' ||
      params.replayActive === true ||
      params.replayActive === 'true' ||
      (params.replayAsOfDate !== undefined &&
        params.replayAsOfDate !== null &&
        String(params.replayAsOfDate).trim() !== '')
  );
  const rawRequestedAsOf = hasValue(params.asOfDate)
    ? params.asOfDate
    : hasValue(params.replayAsOfDate)
    ? params.replayAsOfDate
    : undefined;
  const hasAsOfParam = hasValue(rawRequestedAsOf);
  const effectiveAsOfDate = hasAsOfParam ? normalizeStrictPitIsoDate(rawRequestedAsOf) : undefined;
  if (hasAsOfParam && !effectiveAsOfDate) {
    throw Object.assign(new Error('无效的截面日期 asOfDate，需为有效日历日期 YYYY-MM-DD'), { statusCode: 400 });
  }
  if (isReplay && !effectiveAsOfDate) {
    throw Object.assign(new Error('历史回溯模式下必须提供有效截面日期 asOfDate，禁止执行无截止日因子 IC 检验'), {
      statusCode: 400,
    });
  }

  const universeId = validateUniverseId(scope.universeId, { allowDuckdbAll: true });
  if (universeId !== 'duckdb_all' && UNIVERSE_MARKET_MAP[universeId] !== market) {
    throw new Error(`股票池 ${universeId} 与目标市场 ${market} 不匹配`);
  }

  const dataDir = getDataDirReadOnly(params.dataDir);
  const pf = extractPrivateFundSpecFields(params);
  const hasStartParam = hasValue(params.startDate);
  const rawStartDate = hasStartParam ? normalizeStrictPitIsoDate(params.startDate) : undefined;
  if (hasStartParam && !rawStartDate) {
    throw Object.assign(new Error('无效的因子检验起始日期 startDate，需为有效日历日期 YYYY-MM-DD'), { statusCode: 400 });
  }
  const hasEndParam = hasValue(params.endDate);
  let rawEndDate = hasEndParam ? normalizeStrictPitIsoDate(params.endDate) : undefined;
  if (hasEndParam && !rawEndDate) {
    throw Object.assign(new Error('无效的因子检验结束日期 endDate，需为有效日历日期 YYYY-MM-DD'), { statusCode: 400 });
  }
  if (effectiveAsOfDate) {
    if (rawStartDate && rawStartDate > effectiveAsOfDate) {
      throw Object.assign(new Error(`因子检验起始日期 (${rawStartDate}) 晚于截止日 (${effectiveAsOfDate})`), {
        statusCode: 400,
      });
    }
    if (!rawEndDate || rawEndDate > effectiveAsOfDate) {
      rawEndDate = effectiveAsOfDate;
    }
  }
  const specPayload = {
    edition: ed.edition,
    market,
    universeId,
    symbols: symbols.length ? symbols : undefined,
    startDate: rawStartDate,
    endDate: rawEndDate,
    ...(effectiveAsOfDate ? { asOfDate: effectiveAsOfDate } : {}),
    adjust: params.adjust || 'hfq',
    forwardDays: Math.max(1, Math.min(60, Math.trunc(Number(pf.forwardDays ?? params.forwardDays) || 5))),
    nQuantiles: Math.max(2, Math.min(10, Math.trunc(Number(pf.nQuantiles ?? params.nQuantiles) || 5))),
    rebalanceDays: pf.rebalanceDays !== undefined ? Number(pf.rebalanceDays) : 5,
    rebalanceSchedule: pf.rebalanceSchedule || 'interval',
    factorWeights:
      pf.factorWeights && typeof pf.factorWeights === 'object' && Object.keys(pf.factorWeights).length > 0
        ? pf.factorWeights
        : { mom_20d: 1.0 },
    filters: buildScreenerFiltersFromParams(pf),
    neutralizeIndustry: Boolean(pf.neutralizeIndustry),
    neutralizeSize: Boolean(pf.neutralizeSize),
    excludeSt: pf.excludeSt !== false,
    minListDays: pf.minListDays !== undefined ? Number(pf.minListDays) : 0,
    minPrice: pf.minPrice !== undefined ? Number(pf.minPrice) : 0,
    maxPrice: pf.maxPrice !== undefined ? Number(pf.maxPrice) : 0,
    minAmountWan: pf.minAmountWan !== undefined ? Number(pf.minAmountWan) : 0,
    minFactorCoverage: pf.minFactorCoverage !== undefined ? Number(pf.minFactorCoverage) : 0,
  };

  const warmRes = await tryWarmJsonOp(
    'factor-ic',
    { dataDir, spec: specPayload },
    {
      timeoutMs: 90000,
      signal: params.signal,
      dbPaths: getDataDirDuckDbPaths(dataDir),
      lockMode: 'read',
    }
  );
  const res =
    warmRes ||
    (await runPythonJsonCommandAsync(['factor-ic', '--data-dir', dataDir, '--spec', '-'], {
      timeoutMs: 90000,
      signal: params.signal,
      stdinData: JSON.stringify(specPayload),
      dbPaths: getDataDirDuckDbPaths(dataDir),
      lockMode: 'read',
    }));
  if (!res.ok || !res.data || res.data.ok === false) {
      throw new Error(sanitizeQuantDisplayText(res.error || res.data?.error || '因子 IC / 分层检验执行失败'));
    }
    if (effectiveAsOfDate) {
      let explicitAsOfDate = null;
      if (hasValue(res.data.asOfDate)) {
        explicitAsOfDate = normalizeStrictPitIsoDate(res.data.asOfDate);
        if (!explicitAsOfDate) {
          throw Object.assign(new Error('因子 IC 检验返回了无效的截面日期，已拦截结果'), { statusCode: 502 });
        }
        if (explicitAsOfDate > effectiveAsOfDate) {
          throw Object.assign(
            new Error(`因子 IC 检验实际截面 (${explicitAsOfDate}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`),
            { statusCode: 502 }
          );
        }
      }
      if (hasValue(res.data.endDate)) {
        const normEnd = normalizeStrictPitIsoDate(res.data.endDate);
        if (!normEnd) {
          throw Object.assign(new Error('因子 IC 检验返回了无效的结束日期，已拦截结果'), { statusCode: 502 });
        }
        if (normEnd > effectiveAsOfDate) {
          throw Object.assign(
            new Error(`因子 IC 检验结束日期 (${normEnd}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`),
            { statusCode: 502 }
          );
        }
      }

      const seriesDates = [];
      const validateIcRows = (rows) => {
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || typeof row !== 'object' || !hasValue(row.date)) {
            throw Object.assign(new Error('因子 IC 序列包含缺失日期的记录，已拦截结果'), { statusCode: 502 });
          }
          const normDate = normalizeStrictPitIsoDate(row.date);
          if (!normDate) {
            throw Object.assign(new Error('因子 IC 序列包含无效日期，已拦截结果'), { statusCode: 502 });
          }
          if (normDate > effectiveAsOfDate) {
            throw Object.assign(
              new Error(`因子 IC 检验实际截面 (${normDate}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`),
              { statusCode: 502 }
            );
          }
          seriesDates.push(normDate);
          if (hasValue(row.forwardDate)) {
            const normFwd = normalizeStrictPitIsoDate(row.forwardDate);
            if (!normFwd) {
              throw Object.assign(new Error('因子 IC 序列包含无效远期日期，已拦截结果'), { statusCode: 502 });
            }
            if (normFwd > effectiveAsOfDate) {
              throw Object.assign(
                new Error(`因子 IC 检验远期截面 (${normFwd}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`),
                { statusCode: 502 }
              );
            }
            seriesDates.push(normFwd);
          }
        }
      };
      const validateNavRows = (rows) => {
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || typeof row !== 'object' || !hasValue(row.date)) {
            throw Object.assign(new Error('因子分层净值包含缺失日期的记录，已拦截结果'), { statusCode: 502 });
          }
          const normDate = normalizeStrictPitIsoDate(row.date);
          if (!normDate) {
            throw Object.assign(new Error('因子分层净值包含无效日期，已拦截结果'), { statusCode: 502 });
          }
          if (normDate > effectiveAsOfDate) {
            throw Object.assign(
              new Error(`因子分层净值截面 (${normDate}) 晚于请求截止日 (${effectiveAsOfDate})，已拦截以防未来数据泄漏`),
              { statusCode: 502 }
            );
          }
          seriesDates.push(normDate);
        }
      };

      validateIcRows(res.data.icSeries);
      validateNavRows(res.data.quantileNav);
      if (res.data.byFactor && typeof res.data.byFactor === 'object') {
        for (const factorRes of Object.values(res.data.byFactor)) {
          if (!factorRes || typeof factorRes !== 'object') continue;
          if (Array.isArray(factorRes.icSeries)) validateIcRows(factorRes.icSeries);
          if (Array.isArray(factorRes.quantileNav)) validateNavRows(factorRes.quantileNav);
        }
      }

      if (!explicitAsOfDate && seriesDates.length === 0) {
        throw Object.assign(new Error('因子 IC 检验未返回实际截面日期，已拦截结果以防未来函数失真'), {
          statusCode: 502,
        });
      }
      const maxSeriesDate = seriesDates.length > 0 ? seriesDates.reduce((a, b) => (b > a ? b : a)) : null;
      return {
        ...res.data,
        asOfDate: explicitAsOfDate || maxSeriesDate,
        requestedAsOfDate: effectiveAsOfDate,
      };
    }
    return res.data;
}

function createFreshRunTarget(prefix) {
  const runsBase = getRunsDir();
  fs.mkdirSync(runsBase, { recursive: true });
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const id = `${prefix}_${stamp}_${crypto.randomBytes(3).toString('hex')}`;
  const outDir = path.join(runsBase, id);
  fs.mkdirSync(outDir, { recursive: true });
  return { id, outDir };
}

const WFO_CHECKPOINT_EXCLUDED_KEYS = new Set([
  'wfId',
  'wf_id',
  'jobId',
  'job_id',
  'runId',
  'run_id',
  'requestId',
  'request_id',
  'outDir',
  'out_dir',
  'specPath',
  'spec_path',
  'checkpointPath',
  'checkpoint_path',
  'checkpointDir',
  'checkpoint_dir',
  'checkpointDbPath',
  'checkpoint_db_path',
  'enableCheckpoint',
  'enable_checkpoint',
  'createdAt',
  'created_at',
  'timestamp',
  'strategyName',
  'strategyId',
  'edition',
  'workspaceId',
  'workspaceRoot',
  'accelMode',
  'accelWorkers',
  'accelNumba',
  'accelWorkerCache',
  'accelGpuThreshold',
]);

function canonicalizeWfoCheckpointInput(value) {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeWfoCheckpointInput(item));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (WFO_CHECKPOINT_EXCLUDED_KEYS.has(key)) continue;
      const v = value[key];
      if (v === undefined) continue;
      out[key] = canonicalizeWfoCheckpointInput(v);
    }
    return out;
  }
  return value;
}

function computeWalkForwardCheckpointSignature(spec = {}) {
  const normalized = canonicalizeWfoCheckpointInput(spec);
  return crypto.createHash('sha256').update(JSON.stringify(normalized)).digest('hex');
}

function resolveWalkForwardCheckpointDbPath(runsBase, spec = {}) {
  const sig = computeWalkForwardCheckpointSignature(spec);
  return path.join(runsBase, 'wfo_checkpoints', `wfo_${sig.slice(0, 24)}.sqlite`);
}

async function executeWalkForward(payload, ctx) {
  const origSpecPath = String(payload?.specPath || '').trim();
  let outDir = String(payload?.outDir || '').trim();
  let wfId = String(payload?.wfId || '').trim();
  const market = String(payload?.market || 'CN').trim().toUpperCase();
  const symbols = Array.isArray(payload?.symbols) ? payload.symbols : [];
  if (!origSpecPath || !outDir || !fs.existsSync(origSpecPath)) {
    throw new Error('Walk-Forward 任务规格文件不存在，无法重试');
  }
  let specPath = origSpecPath;
  if (ctx?.retriedFromJobId) {
    const fresh = createFreshRunTarget('wf');
    wfId = fresh.id;
    outDir = fresh.outDir;
    const specObj = JSON.parse(fs.readFileSync(origSpecPath, 'utf8'));
    delete specObj.wfId;
    if (specObj.walkForward && typeof specObj.walkForward === 'object') {
      if (specObj.walkForward.enableCheckpoint || specObj.walkForward.checkpointDbPath) {
        specObj.walkForward.enableCheckpoint = true;
        if (!specObj.walkForward.checkpointDbPath) {
          specObj.walkForward.checkpointDbPath = resolveWalkForwardCheckpointDbPath(getRunsDir(), specObj);
        }
        fs.mkdirSync(path.dirname(specObj.walkForward.checkpointDbPath), { recursive: true });
      }
    }
    specPath = path.join(outDir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(specObj, null, 2), 'utf8');
    ctx?.update?.({ meta: { wfId, outDir } });
  } else {
    fs.mkdirSync(outDir, { recursive: true });
  }
  let specDataDir = getDataDirReadOnly();
  try {
    const specForLock = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    if (specForLock?.dataDir) specDataDir = path.resolve(String(specForLock.dataDir));
  } catch {
    // fallback to default dataDir
  }
  const done = await withDbHandoffLock(
    getDataDirDuckDbPaths(specDataDir),
    { mode: 'read', owner: `Walk-Forward ${wfId}` },
    async ({ handoffEnv }) => {
      const warmDone = await tryWarmStreamOp(
        'walk-forward',
        { specPath, outDir },
        ctx,
        15 * 60 * 1000,
        { extraEnv: handoffEnv }
      );
      if (warmDone) return warmDone;
      return runPythonStreamCommand(['walk-forward', '--spec', specPath, '--out', outDir], ctx, 15 * 60 * 1000, false, {
        extraEnv: handoffEnv,
      });
    }
  );
  const wfPath = path.join(outDir, 'walk_forward.json');
  const walkForward = JSON.parse(fs.readFileSync(wfPath, 'utf8'));
  walkForward.wfId = wfId;
  walkForward.meta = { ...SNAPSHOT_METADATA, ...walkForward.meta, market, symbols };
  writeArchiveJson(wfPath, walkForward);
  return {
    ok: true,
    wfId,
    path: wfPath,
    foldCount: done.foldCount ?? walkForward?.folds?.length ?? 0,
    summary: done.summary || walkForward?.oosMetrics || {},
    walkForward,
  };
}

function startWalkForwardJob(rawSpec = {}) {
  const scope = panelResearchScope(rawSpec);
  const wsCtx = resolveBacktestWorkspaceTarget(rawSpec);
  validateResearchWindow(rawSpec, scope, false, { workspaceRoot: wsCtx.workspaceRoot, stateDir: wsCtx.stateDir });
  assertNotReplayQuantWrite(rawSpec, '历史回溯模式下禁止发起 Walk-Forward 滚动验证写入任务');
  const workspaceId = resolveQuantJobWorkspaceId(rawSpec);
  const env = detectQuantEnv();
  if (!env.available) {
    throw new Error(env.reason || 'Python 量化环境未就绪，请先完成一键初始化。');
  }

  const ed = getEditionInfo();
  const market = String(rawSpec.market || 'CN').trim().toUpperCase();
  const symbols = Array.isArray(rawSpec.symbols)
    ? rawSpec.symbols.map((s) => String(s).trim()).filter(Boolean)
    : [];
  const pf = extractPrivateFundSpecFields(rawSpec);
  const universeId = validateUniverseId(scope.universeId, { allowDuckdbAll: true });
  if (universeId !== 'duckdb_all' && UNIVERSE_MARKET_MAP[universeId] !== market) {
    throw new Error(`股票池 ${universeId} 与目标市场 ${market} 不匹配`);
  }

  const checkSyms = [...symbols];
  if (rawSpec.benchmark) checkSyms.push(rawSpec.benchmark);
  if (pf.defensiveSymbol) checkSyms.push(pf.defensiveSymbol);
  assertSupportedQuantInputs(checkSyms, market);

  const dataDir = rawSpec.dataDir ? path.resolve(String(rawSpec.dataDir)) : getDataDir();
  const runsBase = getRunsDir();
  fs.mkdirSync(runsBase, { recursive: true });

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const wfId = `wf_${stamp}_${crypto.randomBytes(2).toString('hex')}`;
  const outDir = path.join(runsBase, wfId);
  fs.mkdirSync(outDir, { recursive: true });

  const spec = {
    edition: ed.edition,
    dataDir,
    market,
    universeMode: 'panel_quant',
    strategyMode: 'quant_multi_factor',
    symbols,
    startDate: String(rawSpec.startDate || '2024-01-01').slice(0, 10),
    endDate: String(rawSpec.endDate || new Date().toISOString().slice(0, 10)).slice(0, 10),
    freq: '1d',
    adjust: rawSpec.adjust || 'hfq',
    matchMode: rawSpec.matchMode === 'close' ? 'close' : 'next_open',
    initialCash: Math.max(1000, Number(rawSpec.initialCash) || 1000000),
    benchmark: rawSpec.benchmark || '',
    strategyId: rawSpec.strategyId || '',
    strategyName: String(rawSpec.strategyName || '多因子样本外验证').trim(),
    feeOverrides: submittedFeeOverrides(rawSpec, market, universeId, pf.defensiveSymbol),
    ...pf,
    universeId,
    filters: buildScreenerFiltersFromParams(pf),
    walkForward: (() => {
      const baseWf =
        pf.walkForward && typeof pf.walkForward === 'object'
          ? { ...pf.walkForward }
          : {
              trainDays: Number(rawSpec.trainDays) || 126,
              testDays: Number(rawSpec.testDays) || 63,
              stepDays: Number(rawSpec.stepDays) || Number(rawSpec.testDays) || 63,
              objective: rawSpec.objective || 'sharpe',
            };
      if (rawSpec.minTrades !== undefined && baseWf.minTrades === undefined) {
        baseWf.minTrades = Math.max(0, Math.trunc(Number(rawSpec.minTrades) || 0));
      }
      if (rawSpec.maxTrainDrawdownPct !== undefined && baseWf.maxTrainDrawdownPct === undefined) {
        baseWf.maxTrainDrawdownPct = Number(rawSpec.maxTrainDrawdownPct) || undefined;
      }
      if (Array.isArray(rawSpec.paramConstraints) && !Array.isArray(baseWf.paramConstraints)) {
        baseWf.paramConstraints = rawSpec.paramConstraints;
      }
      if (rawSpec.foldTimeoutSec !== undefined && baseWf.foldTimeoutSec === undefined) {
        baseWf.foldTimeoutSec = Number(rawSpec.foldTimeoutSec) || 0;
      }
      if (baseWf.enableCheckpoint || rawSpec.enableCheckpoint || baseWf.checkpointDbPath) {
        baseWf.enableCheckpoint = true;
      }
      return baseWf;
    })(),
  };

  if (spec.walkForward.enableCheckpoint) {
    if (!spec.walkForward.checkpointDbPath) {
      spec.walkForward.checkpointDbPath = resolveWalkForwardCheckpointDbPath(runsBase, spec);
    }
    fs.mkdirSync(path.dirname(spec.walkForward.checkpointDbPath), { recursive: true });
  }

  const specPath = path.join(outDir, 'spec.json');
  fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), 'utf8');
  const retryPayload = { wfId, outDir, specPath, market, symbols, ...(workspaceId ? { workspaceId } : {}) };

  try {
    return startJob({
      kind: 'quant_walk_forward',
      title: `[${market}] Walk-Forward 滚动验证 · ${spec.strategyName} (${formatUniverseDisplayLabel(universeId)})`,
      meta: {
        wfId,
        market,
        universeId,
        strategyName: spec.strategyName,
        startDate: spec.startDate,
        endDate: spec.endDate,
        ...(workspaceId ? { workspaceId } : {}),
      },
      retryPayload,
      runner: (ctx) => executeWalkForward(retryPayload, ctx),
    });
  } catch (err) {
    try {
      fs.rmSync(outDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function getWalkForwardResult(wfId) {
  return readRunArchive(wfId, 'walk_forward.json')?.result ?? null;
}

// ============================================================================
// 3. 策略模板 & 用户策略 CRUD + 从《方法论卡片库》AI 生成策略
// ============================================================================

// Resolve external IDs only against templates shipped with this installation.
function readBuiltinBacktestCode(id) {
  const template = Object.values(BUILTIN_TEMPLATE_META).find(item => item.id === id);
  return template ? fs.readFileSync(path.join(TEMPLATES_DIR, template.file), 'utf8') : null;
}

function listStrategies() {
  const builtins = [];
  for (const [key, meta] of Object.entries(BUILTIN_TEMPLATE_META)) {
    const fp = path.join(TEMPLATES_DIR, meta.file);
    let code = '';
    try {
      code = fs.readFileSync(fp, 'utf8');
    } catch {
      code = '';
    }
    builtins.push({
      ...meta,
      key,
      mode: 'python',
      engineMode: 'python',
      isPrivateFundPreset: false,
      builtin: true,
      code,
      ruleConfig: null,
      updatedAt: null,
    });
  }

  const catalog = getQuantTemplatesAndFactors();
  const privateFundPresets = (catalog.templates || []).map((tpl) => ({
    id: tpl.id,
    key: tpl.id,
    name: tpl.name,
    description: tpl.description || '',
    mode: 'quant_multi_factor',
    engineMode: 'quant_multi_factor',
    isPrivateFundPreset: true,
    market: 'CN',
    builtin: true,
    code: '',
    ruleConfig: null,
    cardRefs: [],
    defaultParams: tpl.defaults?.CN || {},
    defaults: tpl.defaults || {},
    variants: tpl.variants || {},
    updatedAt: null,
  }));

  const userList = [];
  const dir = getStrategiesDirReadOnly();
  if (fs.existsSync(dir)) {
    for (const fname of fs.readdirSync(dir).filter((f) => f.endsWith('.json'))) {
      try {
        const item = JSON.parse(fs.readFileSync(path.join(dir, fname), 'utf8'));
        if (item && item.id) {
          userList.push({ ...item, builtin: false });
        }
      } catch {
        // ignore
      }
    }
  }
  userList.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return { ok: true, strategies: [...builtins, ...privateFundPresets, ...userList] };
}

function saveStrategy(payload = {}) {
  assertNotReplayQuantWrite(payload, '历史回溯模式下禁止保存或修改策略');
  const name = String(payload.name || '').trim();
  if (!name) throw new Error('策略名称不能为空');
  const rawId = String(payload.id || '').trim();
  const isNew = !rawId || rawId.startsWith('builtin_') || rawId.startsWith('pf_');
  const safeId = isNew
    ? `strat_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`
    : rawId.replace(/[^a-zA-Z0-9_\-]/g, '_');

  const mode =
    payload.mode === 'visual'
      ? 'visual'
      : payload.mode === 'quant_multi_factor'
      ? 'quant_multi_factor'
      : 'python';

  const record = {
    id: safeId,
    name,
    description: String(payload.description || '').trim(),
    mode,
    engineMode: mode,
    market: String(payload.market || 'CN').toUpperCase(),
    code: String(payload.code || ''),
    ruleConfig: payload.ruleConfig || null,
    quantConfig: payload.quantConfig && typeof payload.quantConfig === 'object' ? payload.quantConfig : null,
    cardRefs: Array.isArray(payload.cardRefs) ? payload.cardRefs.map(String) : [],
    defaultParams: payload.defaultParams && typeof payload.defaultParams === 'object' ? payload.defaultParams : {},
    updatedAt: new Date().toISOString(),
  };

  const target = path.join(getStrategiesDir(), `${safeId}.json`);
  fs.writeFileSync(target, JSON.stringify(record, null, 2) + '\n', 'utf8');
  return { ok: true, strategy: { ...record, builtin: false } };
}

function deleteStrategy(id, opts = {}) {
  assertNotReplayQuantWrite(opts, '历史回溯模式下禁止删除策略');
  const safeId = String(id || '').trim();
  if (!safeId || safeId.startsWith('builtin_') || safeId.startsWith('pf_') || !/^[a-zA-Z0-9_\-]+$/.test(safeId)) {
    throw new Error('内置策略模板不可删除或策略 ID 非法');
  }
  const target = path.join(getStrategiesDir(), `${safeId}.json`);
  if (!fs.existsSync(target)) {
    throw new Error('未找到指定策略');
  }
  fs.unlinkSync(target);
  return { ok: true, deletedId: safeId };
}

function normalizeAstValidationResult(raw, fallbackError = '') {
  if (!raw || typeof raw !== 'object') {
    const msg = fallbackError || 'AST 策略静态校验返回无效结果';
    return {
      ok: false,
      valid: false,
      issues: [{ code: 'VALIDATOR_ERROR', message: msg, line: null, severity: 'error' }],
    };
  }
  const issues = Array.isArray(raw.issues)
    ? raw.issues
        .filter((item) => item && typeof item === 'object')
        .map((item) => ({
          code: String(item.code || 'AST_ISSUE'),
          message: String(item.message || item.msg || ''),
          line: Number.isFinite(Number(item.line)) ? Math.trunc(Number(item.line)) : null,
          severity: String(item.severity || 'error').toLowerCase(),
        }))
    : [];
  const blockingIssues = issues.filter((item) => !['info', 'warning', 'warn'].includes(item.severity));
  const valid =
    typeof raw.valid === 'boolean'
      ? raw.valid && blockingIssues.length === 0
      : raw.ok === true && blockingIssues.length === 0;
  return {
    ok: raw.ok !== false && valid,
    valid,
    issues,
  };
}

/**
 * 调用 `python -m quant_engine validate-strategy`（或注入的 validator）校验策略代码 AST 安全与零未来函数约束。
 */
async function validateStrategyCode(code, { validator = null, timeoutMs = 15000, signal } = {}) {
  const source = String(code || '');
  if (!source.trim()) {
    return {
      ok: false,
      valid: false,
      issues: [{ code: 'EMPTY_STRATEGY_CODE', message: '策略代码不能为空', line: 1, severity: 'error' }],
    };
  }
  if (typeof validator === 'function') {
    const out = await validator(source, { timeoutMs, signal });
    return normalizeAstValidationResult(out);
  }
  const res = await runPythonJsonCommandAsync(['validate-strategy', '--code', '-'], {
    timeoutMs,
    signal,
    stdinData: source,
  });
  if (res.data && typeof res.data === 'object') {
    return normalizeAstValidationResult(res.data, res.error || '');
  }
  return {
    ok: false,
    valid: false,
    validatorUnavailable: Boolean(res.pythonUnavailable),
    issues: [
      {
        code: res.pythonUnavailable ? 'VALIDATOR_PYTHON_UNAVAILABLE' : 'VALIDATOR_EXECUTION_ERROR',
        message: res.error || '执行 quant_engine validate-strategy 失败',
        line: null,
        severity: 'error',
      },
    ],
  };
}

function formatAstDiagnosticsForPrompt(issues = []) {
  if (!Array.isArray(issues) || !issues.length) return '- 未知 AST 校验失败';
  return issues
    .map((issue, idx) => {
      const lineTag = issue.line != null ? `L${issue.line}` : '全局';
      return `${idx + 1}. [${String(issue.severity || 'error').toUpperCase()}] ${issue.code} (${lineTag}): ${issue.message}`;
    })
    .join('\n');
}

async function generateStrategyFromCards({
  cardIds = [],
  market = 'CN',
  strategyStyle = 'auto',
  extraRequirements = '',
  providerOverride = null,
  validateStrategy = null,
  invokeModelFn = null,
  loadWorkspaceFn = null,
}) {
  const loadWs = typeof loadWorkspaceFn === 'function' ? loadWorkspaceFn : require('./knowledge-store.cjs').loadWorkspace;
  const ws = loadWs();
  const allCards = ws?.methodology?.cards || [];
  const wanted = new Set((Array.isArray(cardIds) ? cardIds : []).map((x) => String(x).trim().padStart(3, '0')));
  const picked = allCards.filter((c) => wanted.has(String(c.id || '').padStart(3, '0')) || wanted.has(String(c.id || '')));
  if (!picked.length) {
    throw new Error('请至少选择 1 张有效的方法论卡片');
  }

  const cardText = picked
    .map(
      (c) =>
        `【卡片 ${c.id} | ${c.title}】\n- 核心论断：${c.coreThesis || c.coreClaim || ''}\n- 逻辑链条：${c.logicChain || ''}\n- 适用条件：${c.applicableConditions || c.conditions || ''}\n- 失效信号：${c.invalidationSignals || c.invalidation || ''}`
    )
    .join('\n\n');

  const skillCtx = buildQuantSkillPromptContext({
    strategyStyle,
    market,
    cardText,
    extraRequirements,
  });

  const systemPrompt = `你是二级投研量化策略工程师。请根据用户选中的方法论卡片与下方渐进式加载的 quant-workbench Skill 规范，生成一份可直接在本系统 quant_engine 中运行的原创 Python 回测策略脚本。

严格遵守以下硬性契约：
1. 必须定义模块级常量：
   STRATEGY_NAME = "策略名称"
   CARD_REFS = [${picked.map((c) => `"${c.id}"`).join(', ')}]
   WARMUP_PERIOD = <最小指标窗口整数，例如 25>
2. 必须定义 ` + '`def init(ctx):`' + ` 与 ` + '`def on_bar(ctx, bar_dt):`' + `，严格遵守 AST 安全沙箱（禁止 import os/sys/subprocess/requests/open 等）与零未来函数铁律。
3. 严禁硬编码未来切片（如 shift(-1)）、全序列预计算或跳过 NaN/长度检查；基于已截断历史 ctx.history(sym, n).iloc[-1] / max() 计算合法信号；横截面或多标的策略需先卖后买并跳过停牌/缺数标的。
4. 只输出合法 JSON 对象，格式如下：
{
  "name": "策略中文名",
  "description": "简述本策略如何落地所选卡片的逻辑、预热期与风控规则",
  "cardRefs": ["053"],
  "defaultParams": { "weight": 0.45 },
  "code": "完整可执行的 Python 代码字符串"
}

=== 渐进式加载的 quant-workbench Skill 规范（范式：${skillCtx.resolvedStyleLabel}） ===
${skillCtx.promptBlock}`;

  const userPrompt = `目标市场：${String(market || 'CN').toUpperCase()}
目标策略范式：${skillCtx.resolvedStyleLabel} (${skillCtx.resolvedStyle})
用户补充要求：${extraRequirements || '保持逻辑清晰、带止损纪律与中文注释，说明对应方法论卡号。'}

所选方法论卡片内容：
${cardText}`;

  const aiProvider = require('./ai-provider.cjs');
  const callModel = typeof invokeModelFn === 'function' ? invokeModelFn : aiProvider.invokeModel;
  const parseJson = aiProvider.parseJsonFromModelOutput;

  const buildDraftObj = (parsedObj, fallbackDraft = null) => ({
    name: String(
      parsedObj?.name || fallbackDraft?.name || `卡片${picked.map((c) => c.id).join('+')}量化策略`
    ),
    description: String(parsedObj?.description ?? fallbackDraft?.description ?? '').trim(),
    cardRefs:
      Array.isArray(parsedObj?.cardRefs) && parsedObj.cardRefs.length
        ? parsedObj.cardRefs.map(String)
        : fallbackDraft?.cardRefs || picked.map((c) => String(c.id)),
    defaultParams:
      parsedObj?.defaultParams && typeof parsedObj.defaultParams === 'object'
        ? parsedObj.defaultParams
        : fallbackDraft?.defaultParams || {},
    code: typeof parsedObj?.code === 'string' ? parsedObj.code : fallbackDraft?.code || '',
  });

  const skillContextMeta = {
    skillName: skillCtx.skillName,
    requestedStyle: skillCtx.requestedStyle,
    resolvedStyle: skillCtx.resolvedStyle,
    resolvedStyleLabel: skillCtx.resolvedStyleLabel,
    loadedRefs: skillCtx.loadedRefs,
    charCount: skillCtx.charCount,
  };

  const res = await callModel({
    providerOverride,
    systemPrompt,
    userPrompt,
    expectJson: true,
    timeoutMs: 120000,
  });

  const parsed = parseJson(res.rawText);
  if (!parsed || typeof parsed.code !== 'string' || !parsed.code.includes('def on_bar')) {
    throw new Error('AI 返回结果未包含合法的 `def on_bar(ctx, bar_dt):` 策略代码，请重试。');
  }

  const initialDraft = buildDraftObj(parsed);
  const firstValidation = await validateStrategyCode(initialDraft.code, { validator: validateStrategy });

  if (firstValidation.valid) {
    return {
      ok: true,
      provider: res.provider,
      model: res.model,
      latencyMs: res.latencyMs,
      skillContextMeta,
      repaired: false,
      repairAttempted: false,
      attempts: 1,
      validation: {
        ok: true,
        valid: true,
        repaired: false,
        attempts: 1,
        issues: firstValidation.issues,
        initialIssues: firstValidation.issues,
      },
      draft: initialDraft,
    };
  }

  // Trigger at most 1 automated AST self-repair pass feeding exact diagnostics back
  const repairUserPrompt = `你上一轮生成的 Python 策略代码未通过 quant_engine AST 安全沙箱与零未来函数静态校验。
请严格根据下方 AST 诊断逐条修复代码，保留原有方法论逻辑、STRATEGY_NAME / CARD_REFS / WARMUP_PERIOD 与 def init(ctx) / def on_bar(ctx, bar_dt) 契约。
注意：合法的已截断历史读取（如 ctx.history(sym, n).iloc[-1] / 窗口 max()）允许使用，严禁 shift(-k)、未来切片、全区间预计算及禁止导入模块。

=== AST 静态校验诊断 ===
${formatAstDiagnosticsForPrompt(firstValidation.issues)}

=== 待修复原始代码 ===
\`\`\`python
${initialDraft.code}
\`\`\`

请仅输出修复后的合法 JSON 对象（保持 name/description/cardRefs/defaultParams/code 字段）。`;

  let repairRes = null;
  let repairedDraft = initialDraft;
  let secondValidation = firstValidation;
  let repairError = '';

  try {
    repairRes = await callModel({
      providerOverride,
      systemPrompt,
      userPrompt: repairUserPrompt,
      expectJson: true,
      timeoutMs: 120000,
    });
    const repairedParsed = parseJson(repairRes.rawText);
    if (repairedParsed && typeof repairedParsed.code === 'string' && repairedParsed.code.includes('def on_bar')) {
      repairedDraft = buildDraftObj(repairedParsed, initialDraft);
      secondValidation = await validateStrategyCode(repairedDraft.code, { validator: validateStrategy });
    } else {
      repairError = '自修复返回结果未包含合法的 `def on_bar(ctx, bar_dt):` 策略代码';
      secondValidation = {
        ok: false,
        valid: false,
        issues: [
          ...firstValidation.issues,
          { code: 'REPAIR_INVALID_OUTPUT', message: repairError, line: null, severity: 'error' },
        ],
      };
    }
  } catch (err) {
    repairError = err?.message || String(err);
    secondValidation = {
      ok: false,
      valid: false,
      issues: [
        ...firstValidation.issues,
        { code: 'REPAIR_CALL_FAILED', message: repairError, line: null, severity: 'error' },
      ],
    };
  }

  const totalLatencyMs = (Number(res.latencyMs) || 0) + (Number(repairRes?.latencyMs) || 0);

  if (secondValidation.valid) {
    return {
      ok: true,
      provider: repairRes?.provider || res.provider,
      model: repairRes?.model || res.model,
      latencyMs: totalLatencyMs,
      skillContextMeta,
      repaired: true,
      repairAttempted: true,
      attempts: 2,
      validation: {
        ok: true,
        valid: true,
        repaired: true,
        attempts: 2,
        issues: secondValidation.issues,
        initialIssues: firstValidation.issues,
      },
      draft: repairedDraft,
    };
  }

  const issueSummary = secondValidation.issues
    .slice(0, 5)
    .map((i) => `${i.code}${i.line != null ? `@L${i.line}` : ''}: ${i.message}`)
    .join('；');

  return {
    ok: false,
    errorCode: 'STRATEGY_AST_VALIDATION_FAILED',
    error: `策略代码未通过 AST 安全与防未来函数校验（已自动修复 1 次仍未通过）：${issueSummary || repairError || '存在阻断级缺陷'}`,
    provider: repairRes?.provider || res.provider,
    model: repairRes?.model || res.model,
    latencyMs: totalLatencyMs,
    skillContextMeta,
    repaired: false,
    repairAttempted: true,
    attempts: 2,
    validation: {
      ok: false,
      valid: false,
      repaired: false,
      attempts: 2,
      issues: secondValidation.issues,
      initialIssues: firstValidation.issues,
    },
    diagnostics: secondValidation.issues,
    draft: {
      ...repairedDraft,
      valid: false,
    },
  };
}

// ============================================================================
// 4. 启动多市场回测任务 + 历史回测归档查询/删除
// ============================================================================

function buildSentimentExposureCaps() {
  const caps = {};
  try {
    const { loadSentimentChain } = require('./technical-engine.cjs');
    const chain = loadSentimentChain();
    const list = Array.isArray(chain?.snapshots) ? chain.snapshots : Array.isArray(chain) ? chain : [];
    for (const snap of list) {
      const d = String(snap.date || snap.tradeDate || '').slice(0, 10);
      const score = Number(snap.sentimentScore ?? snap.score ?? snap.temperature);
      if (!d || !Number.isFinite(score)) continue;
      if (score <= 28) caps[d] = 0.35;       // 冰点退潮：控仓防御
      else if (score <= 45) caps[d] = 0.6;   // 分歧弱势：半仓精选
      else if (score >= 82) caps[d] = 0.8;   // 一致高潮：防次日大面
      else caps[d] = 0.95;
    }
  } catch {
    // non-fatal
  }
  return caps;
}

function buildRegulatoryBlacklistForBacktest() {
  try {
    const { loadRegulatoryWatchlist } = require('./reconcile-service.cjs');
    const wl = loadRegulatoryWatchlist();
    return (wl.items || [])
      .filter((x) => x && x.active !== false && x.code)
      .map((x) => ({
        code: String(x.code || '').trim(),
        name: String(x.name || '').trim(),
        level: x.level || 'ban',
        startDate: x.startDate || '',
        endDate: x.endDate || '',
        reason: x.reason || '卡片174重点监管红线',
      }));
  } catch {
    return [];
  }
}

async function executeBacktest(payload, ctx, finalSlot) {
  try {
    const result = await runArchivedBacktest(payload, ctx, finalSlot);
    if (finalSlot) {
      if (ctx.isCancelled()) throw new Error('终审任务已取消');
      const evidence = getBacktestLedgerEvidence(payload.runId, {
        runsDir: path.dirname(payload.outDir),
        ...(finalSlot.opts || {}),
      });
      const family = ledger.getFamily(finalSlot.familyId, finalSlot.opts);
      verifyHoldoutEvidence(family, evidence);
      ledger.recordFinalHoldoutRunOutcome({...finalSlot, status:'completed', dataDigest:evidence.dataDigest,
        manifestStrategyDigest:evidence.strategyDigest, manifestParamsDigest:evidence.paramsDigest, manifestSpecDigest:evidence.manifestSpecDigest,
        metrics:evidence.metrics}, finalSlot.opts);
    }
    return result;
  } catch (err) {
    if (finalSlot) ledger.recordFinalHoldoutRunOutcome({...finalSlot, status:'failed', error:err.message}, finalSlot.opts);
    throw err;
  }
}

async function runArchivedBacktest(payload, ctx, finalSlot) {
  const origSpecPath = String(payload?.specPath || '').trim();
  let outDir = String(payload?.outDir || '').trim();
  let runId = String(payload?.runId || '').trim();
  const isPanelQuant = Boolean(payload?.isPanelQuant);
  if (!origSpecPath || !outDir || !fs.existsSync(origSpecPath)) {
    throw new Error('回测任务规格文件不存在，无法重试');
  }
  let specPath = origSpecPath;
  if (ctx?.retriedFromJobId) {
    if (JSON.parse(fs.readFileSync(origSpecPath, 'utf8')).isFinalHoldoutUnseal)
      throw holdoutError('HOLDOUT_ALREADY_RESERVED', '唯一终审任务不可重试', 409);
    const fresh = createFreshRunTarget('bt');
    runId = fresh.id;
    outDir = fresh.outDir;
    const specObj = JSON.parse(fs.readFileSync(origSpecPath, 'utf8'));
    specObj.runId = runId;
    specPath = path.join(outDir, 'spec.json');
    fs.writeFileSync(specPath, JSON.stringify(specObj, null, 2), 'utf8');
    try {
      const retryWs = resolveBacktestWorkspaceTarget({
        ...(payload.ledgerOpts || {}),
        ...(specObj.workspaceRoot ? { workspaceRoot: specObj.workspaceRoot } : {}),
      });
      writeBacktestWorkspaceOwnerMarker(outDir, retryWs);
    } catch {
      // best-effort marker on retried run
    }
    ctx?.update?.({ meta: { runId, outDir } });
  } else {
    fs.mkdirSync(outDir, { recursive: true });
  }
  let specDataDir = getDataDirReadOnly();
  try {
    const specForLock = JSON.parse(fs.readFileSync(specPath, 'utf8'));
    if (specForLock?.dataDir) specDataDir = path.resolve(String(specForLock.dataDir));
  } catch {
    // fallback to default dataDir
  }
  specDataDir = canonicalizePathPreserveCase(specDataDir);
  const done = await withDbHandoffLock(
    getDataDirDuckDbPaths(specDataDir),
    { mode: 'read', owner: `Backtest ${runId}` },
    async ({ handoffEnv }) => {
      if (ctx.isCancelled()) throw new Error('任务已取消');
      const spec = JSON.parse(fs.readFileSync(specPath, 'utf8'));
      if (payload.strategyFamilyId || spec.strategyFamilyId || finalSlot) {
        const runLedgerOpts =
          finalSlot?.opts ||
          payload.ledgerOpts ||
          (spec.workspaceRoot ? { workspaceRoot: spec.workspaceRoot, ...(payload.stateDir ? { stateDir: payload.stateDir } : {}) } : undefined);
        const family = ledger.getFamily(finalSlot?.familyId || payload.strategyFamilyId || spec.strategyFamilyId, runLedgerOpts);
        if (spec.strategyFamilyId !== family.strategyFamilyId) throw holdoutError('FAMILY_SCOPE_MISMATCH', '归档家族已改变', 409);
        const proof = validateExecutableFamilyScope(spec, family, handoffEnv);
        const target = finalSlot ? family.unsealReservation : spec;
        if (!isDeepStrictEqual(proof, ledger.verifiedSymbolScope(target, family.universeId)))
          throw holdoutError('FAMILY_SCOPE_MISMATCH', '运行前实际标的与已核验范围不符', 409);
      }
      if (finalSlot) {
        const r = ledger.getFamily(finalSlot.familyId, finalSlot.opts).unsealReservation;
        ledger.assertRunMatchesFamilyScope(r, ledger.extractSpecFamilyScope(spec));
        if (r.status !== 'reserved' || spec.unsealReservationToken !== r.reservationToken ||
            spec.runId !== r.runId || specDataDir !== canonicalizePathPreserveCase(r.sourceDataDir) ||
            !isDeepStrictEqual(spec.holdoutBinding, reservationBinding(r)) ||
            !isDeepStrictEqual(holdoutInputVersion(specDataDir), r.inputVersion) ||
            Object.entries(computeHoldoutBindingDigests(spec)).some(([k,v]) => r[k] !== v))
          throw holdoutError('UNVERIFIED_HOLDOUT_RUN', '运行前规格或数据版本已改变', 409);
      }
      // Allow warm panel cache / MarketFabric for strategyFamilyId dev-window runs;
      // keep strict cold/formal isolation strictly on final holdout unseal or pinned snapshot replay.
      const allowWarmBacktest =
        !finalSlot &&
        !spec.snapshotManifestPath &&
        !spec.isFinalHoldoutUnseal;
      if (allowWarmBacktest) {
        const warmDone = await tryWarmStreamOp('backtest', { specPath, outDir }, ctx, 15 * 60 * 1000, {
          extraEnv: handoffEnv,
        });
        if (warmDone) return warmDone;
      }
      return runPythonStreamCommand(['backtest', '--spec', specPath, '--out', outDir], ctx, 15 * 60 * 1000, 'progress', {
        extraEnv: handoffEnv,
      });
    }
  );
  if (isPanelQuant) {
    const hasMetaAlready = Boolean(done?.meta?.universeSnapshotMode && done?.meta?.survivorshipNote);
    if (!hasMetaAlready) {
      const resultPath = path.join(outDir, 'result.json');
      const result = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
      result.meta = { ...SNAPSHOT_METADATA, ...result.meta };
      writeArchiveJson(resultPath, result);
    }
  }
  return {
    ok: true,
    runId,
    outDir,
    summary: done.summary || {},
    meta: isPanelQuant ? { ...SNAPSHOT_METADATA, ...done.meta } : done.meta || {},
  };
}

function holdoutError(code, message, statusCode = 400) {
  return Object.assign(new Error(message), { code, statusCode });
}

function computeHoldoutBindingDigests(fullSpec) {
  // Hash the JSON representation actually handed to Python, including nested panel options.
  const { holdoutBinding, unsealReservationToken, runId, dataDir, sourceDataDir, ...spec } = JSON.parse(JSON.stringify(fullSpec));
  const { strategyMode, code, ruleConfig, strategyId, ...params } = spec;
  function digest(value) {
    const canonical = JSON.stringify(value, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
    return 'sha256:' + crypto.createHash('sha256').update(canonical).digest('hex');
  }
  return { strategyDigest: digest({strategyMode, code, ruleConfig, strategyId}), paramsDigest: digest(params),
    specDigest: digest(spec) };
}

function readFamilyScope(request, dataDir, normalizeOnly, extraEnv) {
  const dbPaths = normalizeOnly || extraEnv ? [] : getDataDirDuckDbPaths(dataDir).filter(f => fs.existsSync(f));
  const result = runPythonJsonCommand(['validate-family-scope','--data-dir',dataDir, ...(normalizeOnly ? ['--normalize-only'] : [])],
    60000, null, {input:JSON.stringify(request), dbPaths, extraEnv, lockMode:'read'});
  if (!result.ok) throw Object.assign(holdoutError(result.data?.code || 'FAMILY_SCOPE_MISMATCH', result.error, 409),
    {outOfUniverseSymbols:result.data?.outOfUniverseSymbols || []});
  const {actualSymbols, actualSymbolsDigest, universeResolutionMode} = result.data;
  return {actualSymbols, actualSymbolsDigest, universeResolutionMode};
}

function normalizeFamilySymbols(market, symbols) {
  return readFamilyScope({market, symbols}, '.', true);
}

function validateExecutableFamilyScope(spec, family, extraEnv) {
  const scope = ledger.assertRunMatchesFamilyScope(family, ledger.extractSpecFamilyScope(spec));
  const asOf = spec.asOfDate || spec.portfolio?.asOfDate || spec.screener?.asOfDate;
  const end = spec.universeMode === 'panel_quant' && asOf ? asOf : spec.endDate;
  if (end !== spec.endDate) {
    if (spec.isFinalHoldoutUnseal) throw holdoutError('FAMILY_SCOPE_MISMATCH', '终审面板实际止日与登记日期不符', 409);
    ledger.validateDevWindow(spec.startDate, end, family.holdoutStartDate);
  }
  const panel = {...spec.screener, ...spec.portfolio, ...spec};
  return readFamilyScope({market:scope.market, universe_id:scope.universeId, universe_mode:spec.universeMode,
    engine_type:spec.universeMode === 'panel_quant' ? 'panel_quant' : 'event_driven',
    symbols:spec.symbols, start_date:spec.startDate, end_date:end, freq:spec.freq,
    panel_lookbacks:{volLookback:panel.volLookback, regimeMaWindow:panel.regimeMaWindow},
    benchmark:spec.benchmark, defensive:spec.defensiveSymbol, expected_symbols:family.symbolsDigest}, spec.dataDir, false, extraEnv);
}

function holdoutInputVersion(dataDir) {
  return getDataDirDuckDbPaths(dataDir).flatMap(file => {
    const stat = fs.statSync(file, {throwIfNoEntry:false, bigint:true});
    return stat ? [{name:path.basename(file), bytes:String(stat.size), mtimeNs:String(stat.mtimeNs)}] : [];
  });
}

function panelResearchScope(rawSpec) {
  const options = extractPrivateFundSpecFields(rawSpec);
  const scope = ledger.extractSpecFamilyScope({...rawSpec, market:rawSpec.market || 'CN',
    universeMode:'panel_quant', universeId:options.universeId});
  if (scope.universeId === 'all') scope.universeId = 'duckdb_all';
  return scope;
}

function validateResearchWindow(rawSpec, scope, allowFinal = false, ledgerOpts = undefined) {
  const final = rawSpec.isFinalHoldoutUnseal === true;
  if (final && !allowFinal)
    throw holdoutError('HOLDOUT_UNSEAL_BACKTEST_ONLY', '仅正式终审回测可使用留出集');
  if (final && !String(rawSpec.strategyFamilyId || '').trim())
    throw holdoutError('INVALID_RECORD', '终审回测必须指定策略家族');
  let holdout = rawSpec.holdoutStartDate;
  if (rawSpec.strategyFamilyId) {
    const family = ledger.getFamily(rawSpec.strategyFamilyId, ledgerOpts);
    if (family.unsealHistory) throw holdoutError('HOLDOUT_ALREADY_UNSEALED', '该家族已完成终审', 409);
    if (family.unsealReservation) throw holdoutError('HOLDOUT_ALREADY_RESERVED', '该家族已占用终审名额', 409);
    if (!final && family.stopRecommended) throw holdoutError('ITERATION_STOPPED', '策略家族已停止开发', 409);
    ledger.assertRunMatchesFamilyScope(family, scope);
    holdout = family.holdoutStartDate;
  }
  if (final) ledger.validateFinalWindow(rawSpec.startDate, rawSpec.endDate, holdout);
  else if (holdout) ledger.validateDevWindow(rawSpec.startDate, rawSpec.endDate, holdout);
  return holdout;
}

function normalizeBacktestScopeSpec(rawSpec) {
  const mode = String(rawSpec.strategyMode || '').trim().toLowerCase();
  const poolMode = String(rawSpec.universeMode || '').trim().toLowerCase();
  const panel = mode === 'quant_multi_factor' || poolMode === 'panel_quant';
  const universeMode = panel ? 'panel_quant' : poolMode || 'explicit';
  const scope = panel ? panelResearchScope(rawSpec) :
    ledger.extractSpecFamilyScope({...rawSpec, market:rawSpec.market || 'CN', universeMode});
  const symbols = Array.isArray(rawSpec.symbols) ? rawSpec.symbols.map(s => String(s).trim()).filter(Boolean)
    : String(rawSpec.symbols || '').split(/[\s,，;；]+/).filter(Boolean);
  return {
    ...(panel && extractPrivateFundSpecFields(rawSpec)), ...scope, universeMode, symbols,
    strategyMode:panel ? 'quant_multi_factor' : mode === 'visual' ? 'visual' : 'python',
    freq:panel ? '1d' : rawSpec.freq || '1d', benchmark:rawSpec.benchmark || '',
    startDate:rawSpec.startDate, endDate:rawSpec.endDate,
    screener:rawSpec.screener && typeof rawSpec.screener === 'object' ? rawSpec.screener : null,
  };
}

function startBacktestJob(rawSpec = {}, jobOpts = {}) {
  assertNotReplayQuantWrite(rawSpec, '历史回溯模式下禁止发起回测任务');
  const options = jobOpts && typeof jobOpts === 'object' ? jobOpts : {};
  const authoritativeCtx =
    (options.workspaceContext && typeof options.workspaceContext === 'object' && options.workspaceContext.workspaceId
      ? options.workspaceContext
      : null) ||
    (options.workspace && typeof options.workspace === 'object' && options.workspace.workspaceId ? options.workspace : null);
  if (authoritativeCtx) {
    const claimedTargets = [];
    for (const candidateObj of [rawSpec.workspaceContext, rawSpec.workspace]) {
      if (typeof candidateObj === 'string' && candidateObj.trim()) {
        claimedTargets.push(candidateObj.trim());
      } else if (candidateObj && typeof candidateObj === 'object') {
        if (candidateObj.workspaceId) claimedTargets.push(candidateObj.workspaceId);
        if (candidateObj.workspaceHash) claimedTargets.push(candidateObj.workspaceHash);
        if (candidateObj.workspaceRoot) claimedTargets.push(candidateObj.workspaceRoot);
      }
    }
    if (rawSpec.workspaceId) claimedTargets.push(rawSpec.workspaceId);
    if (rawSpec.workspaceHash) claimedTargets.push(rawSpec.workspaceHash);
    if (rawSpec.workspaceRoot) claimedTargets.push(rawSpec.workspaceRoot);
    for (const claimed of claimedTargets) {
      assertWorkspaceHeaderOrTargetMatches(claimed, authoritativeCtx);
    }
  }
  const explicitCtx =
    authoritativeCtx ||
    (rawSpec.workspaceContext && typeof rawSpec.workspaceContext === 'object' && rawSpec.workspaceContext.workspaceId
      ? rawSpec.workspaceContext
      : null) ||
    (rawSpec.workspace && typeof rawSpec.workspace === 'object' && rawSpec.workspace.workspaceId ? rawSpec.workspace : null);
  const wsCtx = explicitCtx || resolveBacktestWorkspaceTarget({ ...rawSpec, ...options });
  const ledgerOpts = { workspaceRoot: wsCtx.workspaceRoot, stateDir: wsCtx.stateDir };
  const workspaceId = resolveQuantJobWorkspaceId({ workspaceRoot: wsCtx.workspaceRoot });
  const normalized = normalizeBacktestScopeSpec(rawSpec);
  const {universeMode, strategyMode, symbols} = normalized;
  const isPanelQuant = universeMode === 'panel_quant';
  const scope = {market:normalized.market, universeId:normalized.universeId};
  const holdoutStartDate = validateResearchWindow(rawSpec, scope, true, ledgerOpts);

  if (!isPanelQuant && !symbols.length && universeMode === 'explicit' && ['explicit','custom'].includes(scope.universeId)) {
    throw new Error('请至少选择 1 个回测标的，或切换到「本地特征库全库自动选股轮动」模式');
  }

  const market = scope.market;
  const ed = getEditionInfo();
  const pf = isPanelQuant ? extractPrivateFundSpecFields(normalized) : {};
  let validatedUniverseId;
  if (isPanelQuant) {
    validatedUniverseId = rawSpec.strategyFamilyId ? scope.universeId : validateUniverseId(scope.universeId, { allowDuckdbAll: true });
    if (UNIVERSE_MARKET_MAP[validatedUniverseId] && UNIVERSE_MARKET_MAP[validatedUniverseId] !== market) {
      throw new Error(`股票池 ${validatedUniverseId} 与回测市场 ${market} 不匹配`);
    }
  }

  const checkSymbols = [...symbols];
  if (rawSpec.benchmark) checkSymbols.push(rawSpec.benchmark);
  if (pf.defensiveSymbol) checkSymbols.push(pf.defensiveSymbol);
  assertSupportedQuantInputs(checkSymbols, market);

  if (!isPanelQuant && strategyMode === 'python' && !String(rawSpec.code || '').trim()) {
    throw new Error('Python 策略代码不能为空');
  }

  const explicitDataDir =
    (typeof options.dataDir === 'string' && options.dataDir.trim()) ||
    rawSpec.dataDir;
  const dataDir = canonicalizePathPreserveCase(getDataDirReadOnly(explicitDataDir));
  const runsBase =
    typeof options.runsDir === 'string' && options.runsDir.trim()
      ? path.resolve(options.runsDir.trim())
      : typeof rawSpec.runsDir === 'string' && rawSpec.runsDir.trim()
      ? path.resolve(rawSpec.runsDir.trim())
      : getRunsDirReadOnly();

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const runId = `bt_${stamp}_${crypto.randomBytes(8).toString('hex')}`;
  const outDir = path.join(runsBase, runId);
  const presetRisk = isPanelQuant && rawSpec.strategyId === 'main_wave_trailing_hold'
    ? getQuantTemplatesAndFactors().templates.find(t => t.id === rawSpec.strategyId)?.defaults?.[market]?.risk
    : undefined;
  const risk = { ...presetRisk, ...(pf.risk || rawSpec.risk || {}) };
  if (presetRisk) {
    for (const [field, riskField] of [['maxPositionPct', 'maxPositionPct'], ['maxSectorPct', 'maxSectorPct'], ['maxGrossExposure', 'maxTotalExposurePct']]) {
      if (pf[field] != null && pf.risk?.[riskField] == null) risk[riskField] = pf[field];
    }
  }
  if (risk.enableCard174Guard && (!Array.isArray(risk.regulatoryBlacklist) || !risk.regulatoryBlacklist.length)) {
    risk.regulatoryBlacklist = buildRegulatoryBlacklistForBacktest();
  }
  if (risk.enableSentimentCap && (!risk.sentimentCaps || !Object.keys(risk.sentimentCaps).length)) {
    risk.sentimentCaps = buildSentimentExposureCaps();
  }

  const industryRiskFields = extractIndustryRiskSpecFields(rawSpec);

  const spec = {
    runId,
    edition: ed.edition,
    dataDir,
    market,
    universeMode,
    universeId: scope.universeId,
    screener: rawSpec.screener && typeof rawSpec.screener === 'object' ? rawSpec.screener : null,
    symbols,
    startDate: String(rawSpec.startDate || '2025-01-01').slice(0, 10),
    endDate: String(rawSpec.endDate || new Date().toISOString().slice(0, 10)).slice(0, 10),
    freq: normalized.freq,
    adjust: rawSpec.adjust || (isPanelQuant ? 'hfq' : 'qfq'),
    matchMode: rawSpec.matchMode === 'close' ? 'close' : 'next_open',
    initialCash: Math.max(1000, Number(rawSpec.initialCash) || 1000000),
    benchmark: rawSpec.benchmark || '',
    strategyId: rawSpec.strategyId || '',
    strategyName: String(rawSpec.strategyName || (isPanelQuant ? '私募多因子动态组合' : '未命名策略')).trim(),
    strategyMode,
    code: isPanelQuant ? '' : rawSpec.code || '',
    ruleConfig: isPanelQuant ? null : rawSpec.ruleConfig || null,
    cardRefs: Array.isArray(rawSpec.cardRefs) ? rawSpec.cardRefs : [],
    params: rawSpec.params && typeof rawSpec.params === 'object' ? rawSpec.params : {},
    risk,
    ...industryRiskFields,
    ...(Number.isFinite(Number(rawSpec.maxSymbolsQuota)) && Number(rawSpec.maxSymbolsQuota) > 0
      ? { maxSymbolsQuota: Math.trunc(Number(rawSpec.maxSymbolsQuota)) }
      : {}),
    feeOverrides: submittedFeeOverrides(rawSpec, market, scope.universeId, pf.defensiveSymbol),
    ...(holdoutStartDate ? {holdoutStartDate, strategyFamilyId: rawSpec.strategyFamilyId,
        isFinalHoldoutUnseal: rawSpec.isFinalHoldoutUnseal === true} : {}),
    ...(isPanelQuant
      ? {
          ...pf,
          risk,
          ...industryRiskFields,
          universeId: validatedUniverseId,
          ...(pf.filters ? { filters: buildScreenerFiltersFromParams(pf) } : {}),
          ...(!rawSpec.isFinalHoldoutUnseal ? { metaDefaults: SNAPSHOT_METADATA } : {}),
        }
      : {}),
    ...(rawSpec.snapshotMode && !rawSpec.isFinalHoldoutUnseal ? { snapshotMode: String(rawSpec.snapshotMode) } : {}),
  };

  Object.assign(
    spec,
    bindBacktestSpecWorkspace(
      {
        ...spec,
        ...(rawSpec.workspaceId ? { workspaceId: rawSpec.workspaceId } : {}),
        ...(rawSpec.workspaceRoot ? { workspaceRoot: rawSpec.workspaceRoot } : {}),
      },
      wsCtx
    )
  );

  const specPath = path.join(outDir, 'spec.json');
  let finalSlot;
  if (spec.isFinalHoldoutUnseal) {
    const wf = spec.walkForward ?? spec.screener?.walkForward;
    if (isPanelQuant && (wf === true || (wf && typeof wf === 'object' && wf.enabled !== false)))
      throw holdoutError('HOLDOUT_UNSEAL_BACKTEST_ONLY', '请关闭 Walk-Forward 调参后启动唯一终审');
  }
  const inputVersion = spec.isFinalHoldoutUnseal ? holdoutInputVersion(dataDir) : null;
  let proof;
  if (spec.strategyFamilyId) {
    proof = validateExecutableFamilyScope(spec, ledger.getFamily(spec.strategyFamilyId, ledgerOpts));
    Object.assign(spec, proof);
  }
  if (spec.isFinalHoldoutUnseal) {
    if (!isDeepStrictEqual(inputVersion, holdoutInputVersion(dataDir)))
      throw holdoutError('FAMILY_SCOPE_MISMATCH', '成分校验期间输入版本已改变，请重新提交', 409);
    spec.holdoutBinding = { ...computeHoldoutBindingDigests(spec), ...proof, holdoutStartDate, holdoutEndDate: spec.endDate, inputVersion };
    const { reservation } = ledger.reserveFinalHoldoutUnseal({ familyId: spec.strategyFamilyId, runId,
      ...spec.holdoutBinding, ...ledger.extractSpecFamilyScope(spec), sourceDataDir: dataDir, requestedBy: rawSpec.requestedBy }, ledgerOpts);
    spec.unsealReservationToken = reservation.reservationToken;
    finalSlot = { familyId: spec.strategyFamilyId, reservationToken: reservation.reservationToken, runId, opts: ledgerOpts };
  }

  const titleTarget = isPanelQuant
    ? `${formatUniverseDisplayLabel(validatedUniverseId)} · Top${spec.buyTopN || 15}`
    : symbols.length
    ? `${symbols.slice(0, 2).join(',')}${symbols.length > 2 ? ` 等${symbols.length}只` : ''}`
    : universeMode === 'screener'
    ? `全库动态选股Top${spec.screener?.topK || 5}`
    : '全库多标的';

  const retryPayload = { runId, outDir, specPath, isPanelQuant, strategyFamilyId: spec.strategyFamilyId, ledgerOpts, ...(workspaceId ? { workspaceId } : {}) };
  let created = false;
  try {
    const env = detectQuantEnv();
    if (!env.available) throw new Error(env.reason || 'Python 量化环境未就绪，请先完成一键初始化。');
    fs.mkdirSync(runsBase, {recursive:true});
    fs.mkdirSync(outDir);
    created = true;
    fs.writeFileSync(specPath, JSON.stringify(spec, null, 2), { encoding:'utf8', flag:'wx' });
    writeBacktestWorkspaceOwnerMarker(outDir, wsCtx);
    let started = false;
    const job = startJob({
      kind: 'quant_backtest',
      title: `[${market}] ${spec.strategyName} (${titleTarget})`,
      meta: {
        runId,
        market,
        strategyName: spec.strategyName,
        strategyMode,
        universeMode,
        universeId: validatedUniverseId || undefined,
        symbols,
        startDate: spec.startDate,
        endDate: spec.endDate,
        outDir,
        workspaceHash: wsCtx.workspaceId,
        workspaceRoot: wsCtx.workspaceRoot,
        ...(workspaceId ? { workspaceId } : {}),
      },
      retryPayload,
      retryable: finalSlot ? false : undefined,
      runner: (ctx) => { started = true; return executeBacktest(retryPayload, ctx, finalSlot); },
    });
    // A synchronous cancellation can precede job-runner's first microtask.
    if (finalSlot) queueMicrotask(() => {
      if (!started && getJob(job.id)?.status === 'cancelled')
        ledger.recordFinalHoldoutRunOutcome({...finalSlot, status:'failed', error:'任务已取消'}, finalSlot.opts);
    });
    return job;
  } catch (err) {
    if (finalSlot) ledger.recordFinalHoldoutRunOutcome({...finalSlot, status:'failed', error:err.message}, finalSlot.opts);
    else if (created) fs.rmSync(outDir, {recursive:true, force:true});
    throw err;
  }
}

registerRetryHandler('quant_setup', (_payload, ctx) => executeQuantEnvSetup(ctx));
registerRetryHandler('quant_sync', (payload, ctx) => executeDataSync(payload, ctx));
registerRetryHandler('quant_universe_sync', (payload, ctx) => executeUniverseSync(payload, ctx));
registerRetryHandler('quant_fundamentals_sync', (payload, ctx) => executeFundamentalsSync(payload, ctx));
registerRetryHandler('quant_walk_forward', (payload, ctx) => executeWalkForward(payload, ctx));
registerRetryHandler('quant_backtest', (payload, ctx) => executeBacktest(payload, ctx));

function isCryptoTokenSymbol(sym) {
  const s = String(sym || '').trim().toUpperCase();
  return s.endsWith('.CRYPTO') || s.startsWith('CRYPTO.') || /_USDT\b/.test(s);
}

/**
 * 合规掩蔽守卫（CN/Partner/OSS 禁加密版）：
 * 当发行版关闭 `features.crypto` 时，加密资产回测归档在 `readRunArchive` 阶段主动返回 `null`
 * （对外表现为 HTTP 404 ARCHIVE_NOT_FOUND，避免泄露磁盘上是否存有历史加密回测）；
 * 该 404 语义为刻意合规掩蔽，区别于 P0-6c 跨工作区访问合法归档时的 HTTP 403 WORKSPACE_ISOLATION_DENIED。
 */
function isRunBlockedByEdition(parsedRun) {
  const ed = getEditionInfo();
  if (ed.features.crypto) return false;
  if (!parsedRun || typeof parsedRun !== 'object') return false;
  const meta = parsedRun.meta && typeof parsedRun.meta === 'object' ? parsedRun.meta : parsedRun;
  if (String(meta.market || '').toUpperCase() === 'CRYPTO') return true;
  const syms = Array.isArray(meta.symbols) ? meta.symbols : [];
  if (syms.some((s) => isCryptoTokenSymbol(s))) return true;
  const trades = Array.isArray(parsedRun.trades) ? parsedRun.trades : [];
  if (trades.some((t) => isCryptoTokenSymbol(t?.symbol))) return true;
  return false;
}

function writeArchiveJson(file, value) {
  const tempFile = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(value, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tempFile, file);
  } finally {
    try {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    } catch {
      // ignore cleanup race
    }
  }
}

function readRunArchive(id, filename, runsDir = getRunsDirReadOnly()) {
  const safeId = String(id || '').trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(safeId)) {
    throw Object.assign(new Error('非法的量化归档 ID'), { statusCode: 400 });
  }
  try {
    const realpath = fs.realpathSync.native || fs.realpathSync;
    const samePath = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
    const base = resolveTrustedRunsDir({ create: false, runsDir });
    if (!base) return null;
    const candidate = path.join(base, safeId);
    const candStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (!candStat?.isDirectory() || candStat.isSymbolicLink()) return null;
    const directory = realpath(candidate);
    if (!samePath(directory, candidate)) return null;
    const inspectLocalFile = (name) => {
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat) return { status: 'missing', filePath: null };
      if (!stat.isFile() || stat.isSymbolicLink() || (typeof stat.nlink === 'number' && stat.nlink > 1)) {
        return { status: 'invalid', filePath: null };
      }
      const realFile = realpath(file);
      if (!samePath(realFile, file)) return { status: 'invalid', filePath: null };
      return { status: 'ok', filePath: realFile };
    };
    const localFile = (name) => {
      const checked = inspectLocalFile(name);
      return checked.status === 'ok' ? checked.filePath : null;
    };

    const mainCheck = inspectLocalFile(filename);
    if (mainCheck.status !== 'ok') return null;
    const file = mainCheck.filePath;
    const result = JSON.parse(fs.readFileSync(file, 'utf8'));
    const isWalkForward = filename === 'walk_forward.json';
    const validType = isWalkForward
      ? Array.isArray(result?.folds) && result.oosMetrics && (!result.wfId || result.wfId === safeId)
      : result?.meta &&
        result?.metrics &&
        (Array.isArray(result.equityCurve) || Array.isArray(result.trades)) &&
        (!result.runId || result.runId === safeId);
    if (!validType || isRunBlockedByEdition(result)) return null;
    const specCheck = inspectLocalFile('spec.json');
    if (specCheck.status === 'invalid') return null;
    const specPath = specCheck.filePath;
    if (specPath && isRunBlockedByEdition(JSON.parse(fs.readFileSync(specPath, 'utf8')))) return null;
    if (isWalkForward && !getEditionInfo().features.crypto && !specPath && !result.meta?.market) return null;
    if (isWalkForward || result.meta.strategyMode === 'quant_multi_factor') {
      result.meta = { ...SNAPSHOT_METADATA, ...result.meta };
    }
    return { safeId, directory, result, localFile };
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

function isParsedBacktestRunAtOrBeforeCutoff(parsed, cutoff) {
  if (!parsed || typeof parsed !== 'object') return false;
  const candidate = parsed.asOfDate || parsed.createdAt;
  const d = normalizeStrictPitIsoDate(candidate);
  if (!d || d > cutoff) return false;
  if (hasValue(parsed.meta?.endDate)) {
    const endDate = normalizeStrictPitIsoDate(parsed.meta.endDate);
    if (!endDate || endDate > cutoff) return false;
  }
  if (Array.isArray(parsed.equityCurve)) {
    for (const pt of parsed.equityCurve) {
      if (!pt || typeof pt !== 'object') continue;
      for (const field of ['date', 'tradeDate']) {
        const raw = pt[field];
        if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
          const ptDate = normalizeStrictPitIsoDate(raw);
          if (!ptDate || ptDate > cutoff) return false;
        }
      }
    }
  }
  if (Array.isArray(parsed.trades)) {
    for (const tr of parsed.trades) {
      if (!tr || typeof tr !== 'object') continue;
      for (const field of ['date', 'entryDate', 'exitDate', 'tradeDate']) {
        const raw = tr[field];
        if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
          const trDate = normalizeStrictPitIsoDate(raw);
          if (!trDate || trDate > cutoff) return false;
        }
      }
    }
  }
  return true;
}

function listBacktestRuns(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasAsOf = hasValue(opts.asOfDate);
  const cutoff = hasAsOf ? normalizeStrictPitIsoDate(opts.asOfDate) : null;
  if (hasAsOf && !cutoff) {
    return {
      ok: false,
      errorCode: 'INVALID_ASOF_DATE',
      error: '无效的截面日期 asOfDate，需为有效日历日期 YYYY-MM-DD',
      runs: [],
    };
  }
  const { strictWorkspaceIsolation, allowLegacyShared, targetWorkspace } = resolveBacktestIsolationConfig(opts);
  const requestedRunsDir =
    typeof opts.runsDir === 'string' && opts.runsDir.trim() ? path.resolve(opts.runsDir.trim()) : null;
  const dir = resolveTrustedRunsDir({ create: false, runsDir: requestedRunsDir }) || '';
  if (!dir || !fs.existsSync(dir)) return { ok: true, runs: [], ...(cutoff ? { asOfDate: cutoff } : {}) };
  let runs = [];
  for (const name of fs.readdirSync(dir)) {
    try {
      const archive = readRunArchive(name, 'result.json', dir);
      const parsed = archive?.result;
      if (!parsed) continue;
      if (strictWorkspaceIsolation && !isBacktestArchiveOwnedByWorkspace(archive, targetWorkspace, { allowLegacyShared })) {
        continue;
      }
      if (cutoff && !isParsedBacktestRunAtOrBeforeCutoff(parsed, cutoff)) continue;
      runs.push({
        runId: parsed.runId || name,
        createdAt: parsed.createdAt || null,
        ...(parsed.asOfDate ? { asOfDate: parsed.asOfDate } : {}),
        meta: parsed.meta || {},
        metrics: parsed.metrics || {},
        tradeCount: Array.isArray(parsed.trades) ? parsed.trades.length : 0,
        rejectCount: Array.isArray(parsed.rejects) ? parsed.rejects.length : 0,
      });
    } catch {
      // ignore corrupted
    }
  }
  runs.sort((a, b) => String(b.createdAt || b.runId).localeCompare(String(a.createdAt || a.runId)));
  const rawLimit = opts.limit;
  const hasExplicitLimit =
    rawLimit !== undefined &&
    rawLimit !== null &&
    rawLimit !== '' &&
    rawLimit !== 'all' &&
    rawLimit !== 0 &&
    rawLimit !== Infinity;
  const finalRuns = hasExplicitLimit && Number.isFinite(Number(rawLimit)) && Number(rawLimit) > 0
    ? runs.slice(0, Math.trunc(Number(rawLimit)))
    : runs;
  return {
    ok: true,
    runs: finalRuns,
    ...(cutoff ? { asOfDate: cutoff } : {}),
  };
}

function getBacktestRun(runId, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const dir = typeof options.runsDir === 'string' && options.runsDir.trim() ? path.resolve(options.runsDir.trim()) : getRunsDirReadOnly();
  const archive = readRunArchive(runId, 'result.json', dir);
  if (!archive) return null;
  const { strictWorkspaceIsolation, allowLegacyShared, targetWorkspace } = resolveBacktestIsolationConfig(options);
  if (strictWorkspaceIsolation) {
    assertBacktestArchiveWorkspaceOwnership(archive, targetWorkspace, { allowLegacyShared });
  }
  const ledgerOpts = { workspaceRoot: targetWorkspace.workspaceRoot, stateDir: targetWorkspace.stateDir };
  if (isFinalHoldoutArchive(archive, ledgerOpts)) archive.result.meta.isFinalHoldoutUnseal = true;
  return archive.result;
}

function deleteBacktestRun(runId, opts = {}) {
  assertNotReplayQuantWrite(opts, '历史回溯模式下禁止删除回测归档');
  const options = opts && typeof opts === 'object' ? opts : {};
  const dir = typeof options.runsDir === 'string' && options.runsDir.trim() ? path.resolve(options.runsDir.trim()) : getRunsDirReadOnly();
  const archive = readRunArchive(runId, 'result.json', dir);
  if (!archive) throw Object.assign(new Error('未找到可删除的回测归档'), { statusCode: 404 });
  const { strictWorkspaceIsolation, allowLegacyShared, targetWorkspace } = resolveBacktestIsolationConfig(options);
  if (strictWorkspaceIsolation) {
    assertBacktestArchiveWorkspaceOwnership(archive, targetWorkspace, { allowLegacyShared });
  }
  fs.rmSync(archive.directory, { recursive: true, force: true });
  return { ok: true, deletedRunId: archive.safeId };
}

function getRunCsvContent(runId, kind = 'trades', opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const dir = typeof options.runsDir === 'string' && options.runsDir.trim() ? path.resolve(options.runsDir.trim()) : getRunsDirReadOnly();
  const archive = readRunArchive(runId, 'result.json', dir);
  if (!archive) return null;
  const { strictWorkspaceIsolation, allowLegacyShared, targetWorkspace } = resolveBacktestIsolationConfig(options);
  if (strictWorkspaceIsolation) {
    assertBacktestArchiveWorkspaceOwnership(archive, targetWorkspace, { allowLegacyShared });
  }
  const fileName = kind === 'equity' ? 'equity.csv' : 'trades.csv';
  const file = archive.localFile(fileName);
  return file ? { fileName: archive.safeId + '_' + fileName, content: fs.readFileSync(file, 'utf8') } : null;
}

function v2Archive(id, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const runs = options.runsDir || getRunsDirReadOnly();
  const archive = readRunArchive(id, 'result.json', runs) || (options.dataDir &&
    readRunArchive(id, 'result.json', path.join(getDataDirReadOnly(options.dataDir), 'runs')));
  if (!archive) throw Object.assign(new Error('归档不存在'), { statusCode: 404, code: 'ARCHIVE_NOT_FOUND' });
  const { strictWorkspaceIsolation, allowLegacyShared, targetWorkspace } = resolveBacktestIsolationConfig(options);
  let ownerWorkspace = targetWorkspace;
  if (strictWorkspaceIsolation) {
    const ownership = assertBacktestArchiveWorkspaceOwnership(archive, targetWorkspace, { allowLegacyShared });
    if (ownership && ownership.workspaceId) {
      ownerWorkspace = {
        stateDir: targetWorkspace.stateDir,
        workspaceId: ownership.workspaceId,
        derivedWorkspaceId: ownership.workspaceId,
        workspaceRoot: ownership.workspaceRoot || targetWorkspace.workspaceRoot,
      };
    }
  }
  return { ...archive, ownerWorkspace };
}

function isFinalHoldoutArchive(archive, ledgerOpts) {
  const records = [archive.result.meta];
  for (const name of ['spec.json', 'data_manifest.json']) {
    const file = archive.localFile(name);
    if (file) {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      records.push(name === 'spec.json' ? record : record.scope || {});
    }
  }
  const ends = records.map(r => String(r.endDate || '').slice(0,10));
  return records.some(r => r.isFinalHoldoutUnseal === true || r.holdoutBinding != null || String(r.unsealReservationToken || '').trim() ||
    (r.holdoutStartDate && ends.some(day => day >= r.holdoutStartDate))) ||
    ledger.listFamilies(ledgerOpts).some(f => f.unsealReservation?.runId === archive.safeId || f.unsealHistory?.runId === archive.safeId);
}

function resolveRunDataDir(archive, opts) {
  for (const [name, key] of [['data_manifest.json','sourceDataDir'], ['spec.json','dataDir']]) {
    const file = archive.localFile(name);
    const dir = file && JSON.parse(fs.readFileSync(file, 'utf8'))[key];
    if (typeof dir === 'string' && dir.trim()) return canonicalizePathPreserveCase(dir);
  }
  return canonicalizePathPreserveCase(getDataDirReadOnly(archive.result.meta?.dataDir || opts.dataDir));
}

// CAS fingerprints serialize JSON numbers as Python float64 values (including the
// decimal point on integral floats and two-digit exponents).
function logicalSpecJson(value) {
  if (Array.isArray(value)) return '[' + value.map(logicalSpecJson).join(',') + ']';
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort((a,b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
    return '{' + keys.map(k => JSON.stringify(k) + ':' + logicalSpecJson(value[k])).join(',') + '}';
  }
  if (typeof value !== 'number') return JSON.stringify(value);
  if (value && (Math.abs(value) < .0001 || Math.abs(value) >= 1e16)) {
    const [mantissa, exponent] = value.toExponential().split('e');
    return mantissa + 'e' + (Number(exponent) < 0 ? '-' : '+') + String(Math.abs(Number(exponent))).padStart(2, '0');
  }
  return Number.isInteger(value) ? value.toString() + '.0' : value.toString();
}

function archiveFingerprints(spec, engine) {
  const options = {...spec.screener, ...spec.portfolio, ...spec};
  const runtime = ['runId','dataDir','sourceDataDir','holdoutBinding','unsealReservationToken','snapshotManifestPath'];
  const paramsExcluded = new Set([...runtime,'startDate','endDate','asOfDate','strategyId','strategyName','strategyMode',
    'code','ruleConfig','cardRefs','symbols','benchmark','universeMode','universeId','portfolio','feeOverrides']);
  const costs = new Set(['market','feeOverrides','maxAdvParticipation','impactCoeffBps','shortBorrowAnnualRate','short_borrow_annual_rate']);
  const hash = value => 'sha256:' + crypto.createHash('sha256').update(logicalSpecJson(value)).digest('hex');
  const select = (object, predicate) => Object.fromEntries(Object.entries(object).filter(([k]) => predicate(k)));
  return {specDigest:hash(select(spec,k=>!runtime.includes(k))),
    strategyDigest:hash([engine,spec.strategyMode ?? null,spec.code ?? null,spec.ruleConfig ?? null]),
    paramsDigest:hash(select(options,k=>!paramsExcluded.has(k))), costDigest:hash(select(options,k=>costs.has(k)))};
}

function assertFrozenArchiveSpecIntact(archive, opts) {
  try {
    const spec = JSON.parse(fs.readFileSync(archive.localFile('spec.json'), 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(archive.localFile('data_manifest.json'), 'utf8'));
    const final = isFinalHoldoutArchive(archive, opts);
    const matches = candidate => Object.entries(archiveFingerprints(candidate, manifest.engineType))
      .every(([key, value]) => manifest[key] === value);
    let fingerprintsMatch = matches(spec);
    if (!fingerprintsMatch && !final && manifest.engineType === 'panel_quant' &&
        archive.result.meta?.calcEngineVersion === 'v2.1-strict-pit') {
      // Legacy cache hits recorded fingerprints just before attaching the resolved pool.
      const proof = ledger.verifiedSymbolScope(manifest.scope, manifest.scope.universeId);
      if (Object.entries(proof).every(([key, value]) =>
        isDeepStrictEqual(spec[key], value) && isDeepStrictEqual(archive.result.meta[key], value))) {
        const originalRequest = { ...spec };
        for (const key of Object.keys(proof)) delete originalRequest[key];
        fingerprintsMatch = matches(originalRequest);
      }
    }
    const cfg = manifest.engineType === 'panel_quant' ? {...spec.screener, ...spec.portfolio, ...spec} : spec;
    const end = (manifest.engineType === 'panel_quant' && cfg.asOfDate) || cfg.endDate;
    if (!fingerprintsMatch || (cfg.startDate && cfg.startDate.slice(0,10) !== manifest.scope.startDate) ||
        (end && end.slice(0,10) !== manifest.scope.endDate) || (cfg.market && cfg.market.toUpperCase() !== manifest.scope.market) ||
        (cfg.universeId && cfg.universeId.trim().toLowerCase() !== manifest.scope.universeId))
      throw new Error('归档规格与快照清单不符');
    if (final) {
      const family = ledger.listFamilies(opts).find(f => f.unsealReservation?.runId === archive.safeId || f.unsealHistory?.runId === archive.safeId);
      const history = family?.unsealHistory;
      const frozen = family?.unsealReservation || (history && {...history, status:'completed'});
      if (frozen?.status !== 'completed') throw new Error('缺少已完成的冻结终审记录');
      const evidence = getBacktestLedgerEvidence(archive.safeId, opts);
      verifyHoldoutEvidence({...family, unsealReservation:frozen}, evidence);
      if (history && family.unsealReservation)
        verifyHoldoutEvidence({...family, unsealReservation:{...history, status:'completed'}}, evidence);
      // Pass the trusted digests across the process boundary in case the archive changes after this read.
      return ['--frozen-spec-digest', frozen.manifestSpecDigest, '--frozen-strategy-digest', frozen.manifestStrategyDigest,
        '--frozen-params-digest', frozen.manifestParamsDigest, '--frozen-data-digest', frozen.dataDigest];
    }
    return [];
  } catch (err) {
    throw holdoutError('SPEC_INTEGRITY_MISMATCH', '冻结回测规格校验失败：' + err.message, 409);
  }
}

async function v2Command(cmd, runId, opts, args = [], readsLive = false) {
  const archive = runId ? v2Archive(runId, opts) : null;
  // P0-1: 首次鉴权通过时同步快照锁定源归档归属工作区，杜绝异步等待期间切工作区污染升格产物归属
  const pinnedOwnerWs = archive?.ownerWorkspace || resolveBacktestWorkspaceTarget(opts);
  const pinnedLedgerOpts = {
    ...(opts && typeof opts === 'object' ? opts : {}),
    workspace: pinnedOwnerWs,
    workspaceRoot: pinnedOwnerWs.workspaceRoot,
    stateDir: pinnedOwnerWs.stateDir,
  };
  if ((cmd === 'backtest-promote' || (cmd === 'backtest-compare' && args.includes('compare_current'))) &&
      isFinalHoldoutArchive(archive, pinnedLedgerOpts))
    throw holdoutError('HOLDOUT_COMPARE_CURRENT_FORBIDDEN', '终审留出集归档已冻结，禁止当前库对照或升格', 409);
  const hasManifest = archive?.localFile('data_manifest.json');
  const frozen =
    cmd === 'verify-lookahead' ||
    cmd === 'backtest-cost-sensitivity' ||
    (cmd === 'backtest-compare' && args.includes('replay_original'));
  if (archive && !hasManifest && cmd !== 'backtest-check-drift') {
    if (frozen && isFinalHoldoutArchive(archive, pinnedLedgerOpts))
      throw holdoutError('SPEC_INTEGRITY_MISMATCH', '终审归档缺少冻结清单', 409);
    throw holdoutError('NO_MANIFEST', '原始数据版本未留存', 409);
  }
  if (frozen) args = [...args, ...assertFrozenArchiveSpecIntact(archive, pinnedLedgerOpts)];
  const data = archive ? resolveRunDataDir(archive, opts) : getDataDirReadOnly(opts.dataDir);
  const runs = archive ? path.dirname(archive.directory) : opts.runsDir || path.join(data, 'runs');
  const dbPaths = readsLive && hasManifest ? getDataDirDuckDbPaths(data).filter(f => fs.existsSync(f)) : [];
  const result = await runPythonJsonCommandAsync([cmd, '--data-dir', data,
    ...(archive ? ['--run-dir', archive.directory] : []),
    ...(['snapshot-stats','snapshot-gc','backtest-promote'].includes(cmd) ? ['--runs-dir', runs] : []), ...args],
    { dbPaths, lockMode: 'read', timeoutMs: 600000, lockOwner: cmd });
  if (!result.ok) throw Object.assign(new Error(result.error), { statusCode: result.data?.statusCode || 400,
    code: result.data?.code || 'QUANT_COMMAND_FAILED' });
  if (cmd === 'backtest-promote' && result.data?.newRunId) {
    const promotedDir = path.join(runs, result.data.newRunId);
    try {
      const marker = writeBacktestWorkspaceOwnerMarker(promotedDir, pinnedOwnerWs);
      if (!marker || marker.workspaceId !== pinnedOwnerWs.workspaceId) {
        throw new Error('升格归档工作空间归属标记写入失败');
      }
    } catch (markerErr) {
      try { fs.rmSync(promotedDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw Object.assign(new Error(`升格归档工作区归属锁定失败：${markerErr?.message || markerErr}`), {
        statusCode: 500,
        code: 'PROMOTE_OWNER_BIND_FAILED',
      });
    }
  }
  return result.data;
}
function checkBacktestDataDrift(id, opts = {}) { return v2Command('backtest-check-drift', id, opts, [], true); }
function replayBacktestOriginal(id, opts = {}) {
  assertNotReplayQuantWrite(opts);
  return v2Command('backtest-compare', id, opts, ['--mode', 'replay_original', ...(opts.summaryOnly ? ['--summary'] : [])]);
}
function compareBacktestCurrent(id, opts = {}) {
  assertNotReplayQuantWrite(opts);
  return v2Command('backtest-compare', id, opts, ['--mode', 'compare_current', ...(opts.summaryOnly ? ['--summary'] : [])], true);
}
function verifyBacktestLookahead(id, opts = {}) {
  assertNotReplayQuantWrite(opts);
  return v2Command('verify-lookahead', id, opts, [...(opts.seed == null ? [] : ['--seed', String(opts.seed)]),
    ...(opts.cutoffs ? ['--cutoffs', opts.cutoffs.join(',')] : [])]);
}
function runBacktestCostSensitivity(id, opts = {}) {
  assertNotReplayQuantWrite(opts);
  const args = [];
  if (Array.isArray(opts.feeMultipliers) && opts.feeMultipliers.length) {
    args.push('--fee-multipliers', opts.feeMultipliers.map(String).join(','));
  } else if (typeof opts.feeMultipliers === 'string' && opts.feeMultipliers.trim()) {
    args.push('--fee-multipliers', opts.feeMultipliers.trim());
  }
  if (Array.isArray(opts.slippageBps) && opts.slippageBps.length) {
    args.push('--slippage-bps', opts.slippageBps.map(String).join(','));
  } else if (typeof opts.slippageBps === 'string' && opts.slippageBps.trim()) {
    args.push('--slippage-bps', opts.slippageBps.trim());
  }
  return v2Command('backtest-cost-sensitivity', id, opts, args);
}
async function getKronosStatus(opts = {}) {
  const data = getDataDirReadOnly(opts.dataDir);
  const warm = await tryWarmJsonOp('kronos-status', { dataDir: data }, { timeoutMs: 30000 });
  if (warm?.ok && warm.data && warm.data.ok !== false) {
    return warm.data;
  }
  const result = await runPythonJsonCommandAsync(['kronos-status', '--data-dir', data], {
    timeoutMs: 30000,
    lockOwner: 'kronos-status',
  });
  if (!result.ok) throw Object.assign(new Error(result.error || 'Kronos 状态探测失败'), { statusCode: 400 });
  return result.data;
}
async function runKronosPredict(body = {}, opts = {}) {
  // Strip untrusted client body.dataDir: only accept trusted server/test opts.dataDir
  const data = getDataDirReadOnly(opts?.dataDir);
  const syms = Array.isArray(body.symbols)
    ? body.symbols.map((s) => String(s || '').trim()).filter(Boolean)
    : String(body.symbols || '').split(/[,\s;]+/).map((s) => s.trim()).filter(Boolean);
  if (!syms.length) throw Object.assign(new Error('请提供至少 1 个标的代码'), { statusCode: 400 });
  if (syms.length > 50) throw Object.assign(new Error('单次 Kronos 预测最多支持 50 只标的'), { statusCode: 400 });
  const market = String(body.market || 'CN').toUpperCase();

  // Edition compliance check (blocks CRYPTO market / crypto symbols on restricted editions)
  try {
    assertSupportedQuantInputs(syms, market);
  } catch (err) {
    throw Object.assign(new Error(sanitizeQuantDisplayText(err.message || '当前版本不支持该资产类型')), {
      statusCode: 400,
      code: 'EDITION_FEATURE_DISABLED',
    });
  }

  const download = body.download === true || body.autoDownload === true;
  const isReplay = Boolean(
    opts?.isReplaying === true ||
      opts?.isReplaying === 'true' ||
      opts?.replay === true ||
      opts?.replay === 'true' ||
      opts?.replayActive === true ||
      opts?.replayActive === 'true' ||
      hasValue(opts?.replayAsOfDate) ||
      body.isReplaying === true ||
      body.isReplaying === 'true' ||
      body.replay === true ||
      body.replay === 'true' ||
      body.replayActive === true ||
      body.replayActive === 'true' ||
      hasValue(body.replayAsOfDate)
  );
  if (download && isReplay) {
    throw Object.assign(new Error('历史回溯模式下禁止在线下载 Kronos 模型权重'), {
      statusCode: 403,
      code: 'REPLAY_ACTION_BLOCKED',
      blocked: true,
      replayMuted: true,
    });
  }

  const rawReplayCutoff = hasValue(opts?.replayAsOfDate)
    ? opts.replayAsOfDate
    : hasValue(opts?.asOfDate)
    ? opts.asOfDate
    : hasValue(body.replayAsOfDate)
    ? body.replayAsOfDate
    : undefined;
  const hasReplayCutoff = hasValue(rawReplayCutoff);
  const replayCutoff = hasReplayCutoff ? normalizeStrictPitIsoDate(rawReplayCutoff) : null;
  if (hasReplayCutoff && !replayCutoff) {
    throw Object.assign(new Error('无效的回放截面日期 replayAsOfDate，需为有效日历日期 YYYY-MM-DD'), {
      statusCode: 400,
      code: 'INVALID_ASOF_DATE',
    });
  }

  const hasBodyAsOf = hasValue(body.asOfDate);
  const bodyAsOf = hasBodyAsOf ? normalizeStrictPitIsoDate(body.asOfDate) : null;
  if (hasBodyAsOf && !bodyAsOf) {
    throw Object.assign(new Error('无效的截面日期 asOfDate，需为有效日历日期 YYYY-MM-DD'), {
      statusCode: 400,
      code: 'INVALID_ASOF_DATE',
    });
  }

  // Strictly truncate requested asOfDate to <= replayCutoff when replay is active
  const asOfDate =
    replayCutoff && bodyAsOf
      ? bodyAsOf > replayCutoff
        ? replayCutoff
        : bodyAsOf
      : bodyAsOf || replayCutoff || undefined;
  if (isReplay && !asOfDate) {
    throw Object.assign(new Error('历史回溯模式下必须提供有效截面日期 asOfDate，禁止执行无截止日 Kronos 预测'), {
      statusCode: 400,
      code: 'REPLAY_ASOF_REQUIRED',
    });
  }

  const model = String(body.modelName || body.model || 'kronos-mini');
  const lookback = Math.max(20, Math.min(512, Number(body.lookback || 90)));
  const predLen = Math.max(1, Math.min(30, Number(body.predLen || 5)));
  const dbPaths = getDataDirDuckDbPaths(data).filter((f) => fs.existsSync(f));

  const assertKronosPitOutput = (payload) => {
    if (!asOfDate || !payload || typeof payload !== 'object') return payload;
    const candidates = [payload.asOfDate, payload.lastBarDate];
    for (const list of [payload.predictions, payload.items, payload.results]) {
      if (!Array.isArray(list)) continue;
      for (const row of list) {
        if (row && typeof row === 'object') {
          candidates.push(row.asOfDate, row.lastBarDate, row.lastDate);
        }
      }
    }
    for (const c of candidates) {
      if (!hasValue(c)) continue;
      const norm = normalizeStrictPitIsoDate(c);
      if (norm && norm > asOfDate) {
        throw Object.assign(
          new Error(`Kronos 推理实际输入截面 (${norm}) 晚于请求截止日 (${asOfDate})，已拦截以防未来数据泄漏`),
          { statusCode: 502, code: 'PIT_FUTURE_LEAK_BLOCKED' }
        );
      }
    }
    return payload;
  };

  const warm = await tryWarmJsonOp(
    'kronos-predict',
    {
      dataDir: data,
      symbols: syms,
      market,
      model,
      lookback,
      predLen,
      ...(asOfDate ? { asOfDate } : {}),
      ...(download ? { download: true } : {}),
      ...(body.stochastic !== undefined ? { stochastic: Boolean(body.stochastic) } : {}),
    },
    { dbPaths, lockMode: 'read', timeoutMs: 300000 }
  );
  if (warm?.ok && warm.data && warm.data.ok !== false) {
    return assertKronosPitOutput(warm.data);
  }

  const args = [
    'kronos-predict',
    '--data-dir', data,
    '--symbols', syms.join(','),
    '--market', market,
    '--model', model,
    '--lookback', String(lookback),
    '--pred-len', String(predLen),
  ];
  if (asOfDate) args.push('--as-of-date', asOfDate);
  if (download) args.push('--download');
  const result = await runPythonJsonCommandAsync(args, {
    dbPaths,
    lockMode: 'read',
    timeoutMs: 300000,
    lockOwner: 'kronos-predict',
  });
  if (!result.ok) {
    throw Object.assign(new Error(result.data?.error || result.error || 'Kronos 推理失败'), {
      statusCode: 400,
      code: result.data?.code || 'KRONOS_PREDICT_FAILED',
    });
  }
  return assertKronosPitOutput(result.data);
}
function getSnapshotPoolStats(opts = {}) { return v2Command('snapshot-stats', null, opts); }
function runSnapshotPoolGc(opts = {}) {
  assertNotReplayQuantWrite(opts);
  return v2Command('snapshot-gc', null, opts, opts.dryRun ? ['--dry-run'] : []);
}
function promoteBacktestComparison(id, cmpId, opts = {}) {
  assertNotReplayQuantWrite(opts);
  return v2Command('backtest-promote', id, opts, ['--cmp-id', cmpId]);
}
function listBacktestComparisons(id, opts = {}) {
  const dir = path.join(v2Archive(id, opts).directory, 'comparisons');
  if (opts.comparisonId && !/^cmp_[a-zA-Z0-9_]+$/.test(opts.comparisonId))
    throw Object.assign(new Error('无效的对照 ID'), {statusCode:400});
  if (!fs.existsSync(dir) && !opts.comparisonId) return { ok: true, comparisons: [] };
  if (!fs.existsSync(dir)) throw Object.assign(new Error('对照记录不存在'), {statusCode:404});
  if (!fs.lstatSync(dir).isDirectory()) throw new Error('无效的对照目录');
  if (opts.comparisonId) {
    const p = path.join(dir, opts.comparisonId + '.json');
    if (!fs.existsSync(p) || !fs.lstatSync(p).isFile()) throw Object.assign(new Error('对照记录不存在'), {statusCode:404});
    return {ok:true, dataDiff:JSON.parse(fs.readFileSync(p,'utf8')).dataDiff};
  }
  const comparisons = fs.readdirSync(dir, {withFileTypes:true}).filter(e => e.isFile() && /^cmp_[a-zA-Z0-9_]+\.json$/.test(e.name))
    .map(e => {
      const record = JSON.parse(fs.readFileSync(path.join(dir, e.name), 'utf8'));
      if (!opts.summaryOnly) return record;
      const {originalManifest, currentManifest, currentResultSnapshot, currentSpec, dataDiff, ...rest} = record;
      const {fieldChanges, addedDates, removedDates, ...preview} = dataDiff;
      return {...rest, dataDiff:preview};
    }).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
  return { ok: true, comparisons };
}
function getBacktestLedgerEvidence(id, opts = {}) {
  const archive = v2Archive(id, opts);
  const file = archive.localFile('data_manifest.json');
  if (!file) throw Object.assign(new Error('回测缺少快照'), { statusCode: 409, code: 'NO_MANIFEST' });
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const specFile = archive.localFile('spec.json');
  const spec = specFile && JSON.parse(fs.readFileSync(specFile, 'utf8'));
  const meta = archive.result.meta;
  const scope = ledger.extractSpecFamilyScope(spec || {});
  ledger.assertRunMatchesFamilyScope(scope, ledger.extractSpecFamilyScope(meta));
  // Earlier event archives always wrote duckdb_all in the manifest when the spec
  // had no named universe. Both other archive records must confirm the legacy form.
  const legacyUniverse = !meta.universeId && !spec?.universeId && manifest.engineType === 'event_driven'
    && manifest.scope.universeId === 'duckdb_all' && !spec?.isFinalHoldoutUnseal;
  ledger.assertRunMatchesFamilyScope(scope, ledger.extractSpecFamilyScope(legacyUniverse
    ? {...manifest.scope, universeId:undefined} : manifest.scope));
  let proof;
  const named = !['custom','explicit','duckdb_all','cn_all','all','screener'].includes(scope.universeId);
  if (named || spec?.strategyFamilyId || spec?.isFinalHoldoutUnseal || [spec, meta, manifest.scope].some(record => record?.actualSymbolsDigest)) {
    proof = ledger.verifiedSymbolScope(spec, scope.universeId);
    for (const record of [meta, manifest.scope]) {
      if (!isDeepStrictEqual(proof, ledger.verifiedSymbolScope(record, scope.universeId)))
        throw holdoutError('FAMILY_SCOPE_MISMATCH', '归档中的实际标的范围不一致', 409);
    }
    if (manifest.engineType === 'event_driven' &&
        (!Array.isArray(meta.symbols) || ledger.symbolsDigest(meta.symbols) !== proof.actualSymbolsDigest))
      throw holdoutError('FAMILY_SCOPE_MISMATCH', '实际回测标的与归档证据不符', 409);
    if (!Array.isArray(manifest.scope.poolSymbols) || ledger.symbolsDigest(manifest.scope.poolSymbols) !== proof.actualSymbolsDigest)
      throw holdoutError('FAMILY_SCOPE_MISMATCH', '快照实际股票池与冻结范围不符', 409);
  }
  const sourceDataDir = canonicalizePathPreserveCase(manifest.sourceDataDir);
  const archiveBound = spec?.isFinalHoldoutUnseal === true && spec.runId === id && manifest.runId === id &&
    archive.result.runId === id && spec.unsealReservationToken === meta.unsealReservationToken &&
    spec.strategyFamilyId === meta.strategyFamilyId && isDeepStrictEqual(spec.holdoutBinding, meta.holdoutBinding) &&
    isDeepStrictEqual(spec.holdoutBinding, manifest.scope.holdoutBinding) &&
    ['strategyFamilyId','unsealReservationToken','isFinalHoldoutUnseal','holdoutStartDate'].every(k =>
      spec[k] === meta[k] && spec[k] === manifest.scope[k]) &&
    sourceDataDir !== null && canonicalizePathPreserveCase(spec.dataDir) === sourceDataDir &&
    canonicalizePathPreserveCase(meta.dataDir) === sourceDataDir &&
    manifest.scope.startDate === spec.startDate && manifest.scope.endDate === spec.endDate &&
    spec.holdoutStartDate === spec.holdoutBinding?.holdoutStartDate && meta.dataVersionSummary?.dataDigest === manifest.dataDigest;
  return {...scope, ...proof, manifestSpecDigest:manifest.specDigest, runId:id, archiveBound, unsealReservationToken:spec?.unsealReservationToken, strategyFamilyId:spec?.strategyFamilyId,
    holdoutBinding:spec?.holdoutBinding, bindingDigests:spec && computeHoldoutBindingDigests(spec), sourceDataDir,
    strategyDigest:manifest.strategyDigest, codeDigest:manifest.strategyDigest, paramsDigest:manifest.paramsDigest,
    dataDigest:manifest.dataDigest, metrics:archive.result.metrics, devStartDate:manifest.scope.startDate, devEndDate:manifest.scope.endDate};
}

function reservationBinding(r) {
  const {strategyDigest, paramsDigest, specDigest, holdoutStartDate, holdoutEndDate, inputVersion} = r;
  return {strategyDigest, paramsDigest, specDigest, holdoutStartDate, holdoutEndDate, inputVersion,
    ...ledger.verifiedSymbolScope(r, r.universeId)};
}

function verifyHoldoutEvidence(family, e) {
  const {strategyFamilyId:familyId, unsealReservation:r} = family;
  ledger.assertRunMatchesFamilyScope(family, e);
  if (r) ledger.assertRunMatchesFamilyScope(r, e);
  if (!r || !e.archiveBound || e.strategyFamilyId !== familyId || e.runId !== r.runId ||
      e.unsealReservationToken !== r.reservationToken || e.sourceDataDir !== canonicalizePathPreserveCase(r.sourceDataDir) ||
      e.devStartDate < r.holdoutStartDate || e.devEndDate !== r.holdoutEndDate ||
      !isDeepStrictEqual(ledger.verifiedSymbolScope(r, r.universeId), ledger.verifiedSymbolScope(e, r.universeId)) ||
      !isDeepStrictEqual(e.holdoutBinding, reservationBinding(r)) ||
      Object.entries(e.bindingDigests).some(([k,v]) => r[k] !== v) ||
      (r.status === 'completed' && (r.manifestStrategyDigest !== e.strategyDigest || r.manifestParamsDigest !== e.paramsDigest ||
        r.dataDigest !== e.dataDigest || r.manifestSpecDigest !== e.manifestSpecDigest)))
    throw holdoutError('UNVERIFIED_HOLDOUT_RUN', '归档与冻结终审记录不符', 409);
}

module.exports = {
  readBuiltinBacktestCode,
  computeHoldoutBindingDigests, verifyHoldoutEvidence, normalizeFamilySymbols,
  checkBacktestDataDrift, replayBacktestOriginal, compareBacktestCurrent, listBacktestComparisons,
  promoteBacktestComparison, verifyBacktestLookahead, runBacktestCostSensitivity, getKronosStatus, runKronosPredict, getSnapshotPoolStats, runSnapshotPoolGc, getBacktestLedgerEvidence,
  detectQuantEnv,
  detectQuantEnvAsync,
  resolvePythonExecutable,
  resolvePythonExecutableDetailedAsync,
  validateQuantPythonPath,
  validateQuantDataDir,
  getActiveQuantChildCount,
  writeArchiveJson,
  watchPythonChild,
  sanitizeQuantDisplayText,
  runPythonStreamCommand,
  runPythonJsonCommandAsync,
  loadQuantConfig,
  saveQuantConfig,
  buildSecUserAgent,
  validateSecContactEmail,
  getRunsDir,
  getQuantAccelStatus,
  clearQuantWorkerCache,
  releaseQuantFabric,
  runQuantParamSweep,
  cancelWarmRequest,
  runQuantHardwareBenchmark,
  shutdownWarmWorker,
  startQuantEnvSetupJob,
  getDataSummary,
  getQuantDataSummary: getDataSummary,
  getQuantDataSummaryAsync,
  getUniverseDayCoverage,
  getDataSummaryAsync: getQuantDataSummaryAsync,
  getSymbolBars,
  getQuantDataBars: getSymbolBars,
  getQuantDataBarsAsync,
  getSymbolBarsAsync: getQuantDataBarsAsync,
  startDataSyncJob,
  buildPaidSourceTempConfig,
  importCsvHistory,
  getQuantTemplatesAndFactors,
  executeUniverseSync,
  startUniverseSyncJob,
  startFundamentalsSyncJob,
  screenFullMarketStocks,
  runFactorIcAnalysis,
  startWalkForwardJob,
  getWalkForwardResult,
  computeWalkForwardCheckpointSignature,
  resolveWalkForwardCheckpointDbPath,
  listStrategies,
  saveStrategy,
  deleteStrategy,
  validateStrategyCode,
  generateStrategyFromCards,
  getQuantSkillManifest,
  getDataDirReadOnly,
  getMarketDuckDbPath,
  getFundamentalsDuckDbPath,
  startBacktestJob,
  normalizeBacktestScopeSpec,
  listBacktestRuns,
  getBacktestRun,
  deleteBacktestRun,
  getRunCsvContent,
  assertNotReplayQuantWrite,
  getDuckWriteQueueStatus,
  UNIVERSE_MARKET_MAP,
  ...require('./quant-phase2-bridge.cjs'),
};
