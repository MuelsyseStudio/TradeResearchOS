'use strict';

/**
 * 三库工作台 v4 · 白盒信号矩阵引擎、永久预警流水与历史预警回放 (Wave 2 F11)
 *
 * 核心能力：
 * 1. 白盒「方法论 + 6流派技术 + 策略」二维信号目录（全量语义化中文命名，一键穿透 M:NNN 原卡）；
 * 2. 多周期（15m / 60m / day / week）扫描引擎：15m/60m 严格限定活跃池 <= 120 只 + 3 分钟结果缓存 + 并发<=4；
 * 3. 永久追加写预警流水（alert-triggers.jsonl + 原生内置索引库，支持优雅降级至纯日志模式）；
 * 4. 历史预警回放引擎（严格无未来函数切片 + 联动事后回验引擎计算次日/次5日收益）；
 * 5. 保存的监控任务配置（signal-matrix-config.local.json）。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  getActiveProjectRootReadOnly,
  getStateDir,
  hasThreeLibraries,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { inferMarketMetaFromSecid } = require('./global-markets.cjs');

const SUPPORTED_TIMEFRAMES = ['15m', '60m', 'day', 'week'];
const INTRADAY_TIMEFRAMES = new Set(['15m', '60m']);
const INTRADAY_POOL_CAP = 120;
const SCAN_CACHE_TTL_MS = 180 * 1000; // 3 分钟结果缓存
const SCAN_CONCURRENCY = 4;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const scanResultCache = new Map();
const sqliteHandles = new Map();
const syncedJsonlFingerprints = new Map();

function loadParserModule() {
  try {
    return require('./parser.cjs');
  } catch {
    return null;
  }
}

function loadStrategySignalEngine() {
  try {
    return require('./strategy-signal-engine.cjs');
  } catch {
    return null;
  }
}

function loadTechnicalEngine() {
  try {
    return require('./technical-engine.cjs');
  } catch {
    return null;
  }
}

function loadMarketHunterEngine() {
  try {
    return require('./market-hunter-engine.cjs');
  } catch {
    return null;
  }
}

function loadWatchlistService() {
  try {
    return require('./watchlist-service.cjs');
  } catch {
    return null;
  }
}

function loadForwardReturnEngine() {
  try {
    return require('./forward-return-engine.cjs');
  } catch {
    return null;
  }
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round3(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(3)) : null;
}

function avg(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return null;
  return arr.reduce((a, b) => a + b, 0) / arr.length;
}

function stdDev(arr) {
  if (!Array.isArray(arr) || arr.length < 2) return 0;
  const mean = avg(arr);
  const variance = avg(arr.map((x) => (x - mean) ** 2));
  return Math.sqrt(variance || 0);
}

function isValidCalendarDate(str) {
  if (typeof str !== 'string' || !ISO_DATE_RE.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeTimeframe(raw) {
  const s = String(raw || 'day').trim().toLowerCase();
  if (s === '15m' || s === '15min') return '15m';
  if (s === '60m' || s === '60min' || s === '1h') return '60m';
  if (s === 'week' || s === '1w' || s === 'w') return 'week';
  if (s === 'day' || s === '1d' || s === 'd') return 'day';
  return 'day';
}

function resolveWorkspaceFileForId(workspaceId, fileName, readOnly = false) {
  if (typeof workspaceId !== 'string' || !workspaceId.trim()) {
    return readOnly ? workspaceStateFileReadOnly(fileName) : workspaceStateFile(fileName);
  }
  const targetResolved = path.resolve(workspaceId.trim());
  const currentActive = path.resolve(getActiveProjectRootReadOnly());
  if (targetResolved.toLowerCase() === currentActive.toLowerCase()) {
    return readOnly ? workspaceStateFileReadOnly(fileName) : workspaceStateFile(fileName);
  }
  const baseDir = getStateDir();
  const defRoot = process.env.SRW_DATA_DIR
    ? path.resolve(process.env.SRW_DATA_DIR)
    : hasThreeLibraries(path.resolve(APP_ROOT, '..'))
    ? path.resolve(APP_ROOT, '..')
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(baseDir, fileName);
  }
  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portableFile = path.join(baseDir, `ws-sub-${portableHash}-${fileName}`);
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyFile = path.join(baseDir, `ws-${legacyHash}-${fileName}`);
    return fs.existsSync(portableFile) || !fs.existsSync(legacyFile) ? portableFile : legacyFile;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-${hash}-${fileName}`);
}

function getAlertJsonlPath(opts = {}, readOnly = false) {
  if (typeof opts.jsonlPath === 'string' && opts.jsonlPath.trim()) {
    return path.resolve(opts.jsonlPath.trim());
  }
  return resolveWorkspaceFileForId(opts.workspaceId, 'alert-triggers.jsonl', readOnly);
}

function getAlertSqlitePath(opts = {}, readOnly = false) {
  if (typeof opts.sqlitePath === 'string' && opts.sqlitePath.trim()) {
    return path.resolve(opts.sqlitePath.trim());
  }
  return resolveWorkspaceFileForId(opts.workspaceId, 'signal-alerts.sqlite', readOnly);
}

function getSignalConfigPath(opts = {}, readOnly = false) {
  if (typeof opts.configPath === 'string' && opts.configPath.trim()) {
    return path.resolve(opts.configPath.trim());
  }
  return resolveWorkspaceFileForId(opts.workspaceId, 'signal-matrix-config.local.json', readOnly);
}

// ============================================================================
// 1. 白盒信号目录（语义化中文命名 + 真实核验方法论卡号，零内部黑话）
// ============================================================================

// 2026-11-27 SQL regression uses adjusted OHLC, includes 688 and excludes 689.
const poolRegexNote = 'SQL 基线含 688 不含 689，与 689009.SH 成交量单位修复分开登记；仅作规则回归。';
const baselineMeta = {
  source: 'InStock与go-stock复用评估_2026-12-03/01_日线信号交集只读复算.sql',
  date: '2026-11-27', listed: 5223, traded: 5218, comparable: 5201, hit_60: 70, tie_60: 4,
  hit_20: 108, both: 44, only_60: 26, only_20: 64, neither: 5067, poolRegexNote,
  poolRegex: /^(?:(?:60[0-9]{4}|688[0-9]{3})\.SH|(?:00[0-9]{4}|30[0-9]{4})\.SZ)$/.source,
};
const BASE_SIGNAL_CATALOG = [
  { signalId: 'sig_close_high_60d', label: '60日收盘新高', category: 'technical', school: '关键位与通道',
    direction: 'bullish', supportedTimeframes: ['day','week'], methodCardIds: [], baselineMeta,
    logicHint: '当根收盘达到或超过前59根有效K线最高收盘，平前高计入。' },
  {
    signalId: 'sig_2b_false_breakout',
    label: '2B 假突破见顶',
    category: 'methodology',
    school: '维克多价格行为',
    methodCardIds: ['M:061'],
    logicHint: '盘中创近20根K线新高后收盘跌回前高下方，警惕多头陷阱与假突破回落；若放量重新站稳前高之上则信号失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_victor_down_breakout',
    label: '维克多下降趋势线突破',
    category: 'technical',
    school: '维克多趋势线',
    methodCardIds: ['M:061'],
    logicHint: '收盘有效向上突破不穿透K线的维克多下降压制趋势线，确认右侧结构转强；若重新跌破切线下方则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_victor_up_breakdown',
    label: '维克多上升趋势线跌破',
    category: 'technical',
    school: '维克多趋势线',
    methodCardIds: ['M:061'],
    logicHint: '收盘跌破严格维克多上升支撑线，符合1-2-3趋势反转第一步；若迅速反包收复支撑线则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_ma20_pullback_stabilize',
    label: '均线回踩企稳',
    category: 'methodology',
    school: '均线生命线',
    methodCardIds: ['M:053', 'M:170', 'M:265'],
    logicHint: '20周期生命线保持上行或走平，回踩触及生命线附近后收阳站稳，贴合支撑阻力互换与三类买点；跌破生命线则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_ma20_lifeline_break',
    label: '跌破均线生命线',
    category: 'technical',
    school: '均线生命线',
    methodCardIds: ['M:053', 'M:170', 'M:265'],
    logicHint: '前一周期尚在20周期生命线之上，当前收盘有效跌破生命线1.5%以上，触发右侧防守减仓纪律。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_wyckoff_high_vol_stall',
    label: '威科夫放量滞涨',
    category: 'methodology',
    school: '威科夫量价',
    methodCardIds: ['M:282', 'M:054'],
    logicHint: '处于近20周期高位区间且量能放大至5日均量1.8倍以上，但涨幅收敛或留长上影，提示主力派发或筹码换手受阻。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_wyckoff_volume_surge',
    label: '放量突破启动',
    category: 'technical',
    school: '威科夫量价',
    methodCardIds: ['M:282', 'M:054'],
    logicHint: '量比放大至1.8倍以上且涨幅达3%以上，伴随价格逼近或突破前20周期高点，确认需求主导突破。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_chan_top_divergence',
    label: '缠论顶背驰',
    category: 'methodology',
    school: '缠论结构',
    methodCardIds: ['M:055', 'M:241'],
    logicHint: '价格创出或逼近20周期新高，但MACD快慢线或红柱峰值较前波显著走弱，动能衰竭；若放量加速拉出新高柱峰则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_chan_bottom_divergence',
    label: '缠论底背驰',
    category: 'methodology',
    school: '缠论结构',
    methodCardIds: ['M:055', 'M:241'],
    logicHint: '价格回踩或刷新20周期低点，但MACD绿柱与快慢线跌幅明显收敛，空头动能衰竭；若放量破位大阴则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_poc_breakout',
    label: '筹码密集峰突破',
    category: 'methodology',
    school: '筹码与订单流',
    methodCardIds: ['M:056', 'M:282'],
    logicHint: '价格自下方有效放量突破近60根K线成交密集核心峰位（POC），上方套牢阻力转化为成交支撑；跌回峰位下方则失效。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_sentiment_double_turn',
    label: '情绪双拐点风险',
    category: 'methodology',
    school: '情绪周期',
    methodCardIds: ['M:294', 'M:067'],
    logicHint: '短期连涨加速（5日涨幅>=18%或RSI6>=82）后出现长上影或单日回撤>=2%，警示投机情绪由一致转向分歧拐点。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_donchian_key_breakout',
    label: '关键位突破',
    category: 'technical',
    school: '关键位与通道',
    methodCardIds: ['M:060', 'M:063', 'M:065'],
    logicHint: '收盘价向上突破前20周期最高阻力位，贴合最小阻力线与通道突破法则；若次日快速跌回箱体内则防假突破。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_td_supply_breakout',
    label: '德马克供给线突破',
    category: 'technical',
    school: '德马克TD线',
    methodCardIds: ['M:060', 'M:065'],
    logicHint: '收盘突破右侧最近两个分形高点连成的供给压力线，表明上方抛压已被消化，进入右侧强弱转换观察窗口。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_td_demand_breakdown',
    label: '德马克需求线跌破',
    category: 'technical',
    school: '德马克TD线',
    methodCardIds: ['M:053', 'M:065'],
    logicHint: '收盘跌破右侧最近两个分形低点连成的需求支撑线，提示波段承接失守，需严格按破位止损纪律应对。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_reg_channel_upper',
    label: '回归通道上轨超买',
    category: 'technical',
    school: '线性回归通道',
    methodCardIds: ['M:065'],
    logicHint: '价格位于90周期线性回归标准差上轨（>=96%通道分位），短期情绪偏离均值过远，禁止追高新仓。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_reg_channel_lower',
    label: '回归通道下轨支撑',
    category: 'technical',
    school: '线性回归通道',
    methodCardIds: ['M:053', 'M:065'],
    logicHint: '价格触及90周期线性回归标准差下轨附近（<=4%通道分位），可结合止跌K线观察超跌均值回归买点。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_smc_liquidity_sweep',
    label: '流动性扫荡回拉',
    category: 'methodology',
    school: '微观流动性结构',
    methodCardIds: ['M:295', 'M:296'],
    logicHint: '盘中向下刺破前20周期低点扫除止损流动性后迅速拉起并收阳站回前低之上，构成典型的下影流动性回收结构。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
  {
    signalId: 'sig_candle_upper_shadow_overheat',
    label: '长上影与乖离过热',
    category: 'technical',
    school: '蜡烛图与乖离',
    methodCardIds: ['M:178', 'M:058'],
    logicHint: '上影线幅度>=3.5%或5周期均线正乖离>=8%，反映短线获利盘抛压加大，次日需检验承接消化能力。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bearish',
  },
  {
    signalId: 'sig_four_gap_breakout',
    label: '跳空缺口突破确认',
    category: 'methodology',
    school: '缺口理论',
    methodCardIds: ['M:239'],
    logicHint: '向上跳空形成有效缺口且放量收阳，缺口中点或下沿构成强弱防守锚；若当日或次日完全回补则转为震荡。',
    supportedTimeframes: ['15m', '60m', 'day', 'week'],
    direction: 'bullish',
  },
];

const STRATEGY_PRESET_CARDS = {
  preset_dual_ma_5_20: ['M:052', 'M:053'],
  preset_bias_2n: ['M:063', 'M:170'],
  preset_rsi_rebound: ['M:053'],
};

function sanitizeCardRefs(rawIds) {
  if (!Array.isArray(rawIds)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of rawIds) {
    const s = String(raw || '').trim().toUpperCase();
    const m = s.match(/^(?:M[:\-])?(\d{1,3})$/);
    if (!m) continue;
    const norm = `M:${m[1].padStart(3, '0')}`;
    if (!seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function loadValidMethodologyCardIds(opts = {}) {
  if (opts.validCardIds instanceof Set) {
    const out = new Set();
    for (const x of opts.validCardIds) {
      for (const norm of sanitizeCardRefs([x])) out.add(norm);
    }
    return out.size > 0 ? out : null;
  }
  if (Array.isArray(opts.validCardIds)) {
    const out = new Set(sanitizeCardRefs(opts.validCardIds));
    return out.size > 0 ? out : null;
  }
  if (Array.isArray(opts.methodologyCards)) {
    const out = new Set();
    for (const c of opts.methodologyCards) {
      if (!c || c.isRevoked) continue;
      for (const norm of sanitizeCardRefs([typeof c === 'string' ? c : c.id])) {
        out.add(norm);
      }
    }
    return out.size > 0 ? out : null;
  }
  try {
    const wsRoot =
      typeof opts.workspaceId === 'string' && opts.workspaceId.trim()
        ? path.resolve(opts.workspaceId.trim())
        : path.resolve(getActiveProjectRootReadOnly());
    const methPath = path.join(wsRoot, '现行三库', '方法论卡片库.md');
    if (!fs.existsSync(methPath)) return null;
    const raw = fs.readFileSync(methPath, 'utf8');
    const parser = loadParserModule();
    if (parser && typeof parser.parseMethodology === 'function') {
      const parsed = parser.parseMethodology(raw);
      const cards = Array.isArray(parsed?.cards) ? parsed.cards : [];
      if (cards.length === 0) return null;
      const out = new Set();
      for (const c of cards) {
        if (!c || c.isRevoked) continue;
        for (const norm of sanitizeCardRefs([c.id])) {
          out.add(norm);
        }
      }
      return out.size > 0 ? out : null;
    }
    const out = new Set();
    for (const m of raw.matchAll(/^## 卡片 (\d{3})\b/gm)) {
      out.add(`M:${m[1]}`);
    }
    return out.size > 0 ? out : null;
  } catch {
    return null;
  }
}

function getWhiteBoxSignalCatalog(opts = {}) {
  const strategyEngine = opts.strategyEngine || loadStrategySignalEngine();
  const validCardIds = loadValidMethodologyCardIds(opts);
  const dynamicStrategies = [];
  if (strategyEngine && typeof strategyEngine.loadPublishedStrategiesStore === 'function') {
    try {
      const store = strategyEngine.loadPublishedStrategiesStore();
      const all = Array.isArray(store?.allStrategies) ? store.allStrategies : [];
      for (const st of all) {
        if (!st || !st.id) continue;
        let cardRefs = sanitizeCardRefs(st.methodCardIds || STRATEGY_PRESET_CARDS[st.id] || []);
        if (validCardIds && validCardIds.size > 0) {
          cardRefs = cardRefs.filter((cid) => validCardIds.has(cid));
        }
        dynamicStrategies.push({
          signalId: `strategy:${st.id}`,
          strategyId: st.id,
          label: String(st.name || st.id),
          category: 'strategy',
          school: st.builtinPreset ? '内置量化策略' : '自定义策略信号',
          methodCardIds: cardRefs,
          logicHint: String(st.description || '已发布量化策略的买卖触发信号，支持多周期同步扫描与历史回放。'),
          supportedTimeframes: [...SUPPORTED_TIMEFRAMES],
          direction: 'neutral',
        });
      }
    } catch {
      // non-fatal
    }
  }

  return [...BASE_SIGNAL_CATALOG.map((item) => ({ ...item, methodCardIds: [...item.methodCardIds], supportedTimeframes: [...item.supportedTimeframes] })), ...dynamicStrategies];
}

// ============================================================================
// 2. 指标、筹码分布与信号规则计算内核（100% 无未来函数切片计算）
// ============================================================================

function computeEMA(values, period) {
  const k = 2 / (period + 1);
  const out = [];
  let ema = values[0];
  out.push(ema);
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    out.push(ema);
  }
  return out;
}

function computeRSI(closes, period = 14) {
  if (!Array.isArray(closes) || closes.length <= period) return null;
  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gainSum += diff;
    else lossSum -= diff;
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return round2(100 - 100 / (1 + rs));
}

function computeATR(bars, period = 14) {
  if (bars.length < 2) return null;
  const trs = [];
  for (let i = 1; i < bars.length; i++) {
    const cur = bars[i];
    const prevClose = bars[i - 1].close;
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prevClose),
      Math.abs(cur.low - prevClose)
    );
    trs.push(tr);
  }
  const slice = trs.slice(-period);
  return slice.length ? round3(avg(slice)) : null;
}

function computeLocalVolumeProfile(bars, bucketCount = 24) {
  if (!Array.isArray(bars) || bars.length < 5) return { poc: null, vah: null, val: null };
  const minP = Math.min(...bars.map((b) => Number(b.low)));
  const maxP = Math.max(...bars.map((b) => Number(b.high)));
  if (!Number.isFinite(minP) || !Number.isFinite(maxP) || maxP <= minP) {
    return { poc: null, vah: null, val: null };
  }
  const step = (maxP - minP) / bucketCount;
  const bins = Array.from({ length: bucketCount }, (_, i) => ({
    priceLow: minP + i * step,
    priceHigh: minP + (i + 1) * step,
    priceMid: minP + (i + 0.5) * step,
    volume: 0,
  }));
  for (const b of bars) {
    const v = Number(b.vol ?? b.volume) || 1;
    const typical = (Number(b.high) + Number(b.low) + Number(b.close) * 2) / 4;
    const lowIdx = Math.max(0, Math.min(bucketCount - 1, Math.floor((Number(b.low) - minP) / step)));
    const highIdx = Math.max(0, Math.min(bucketCount - 1, Math.floor((Number(b.high) - minP) / step)));
    const typIdx = Math.max(0, Math.min(bucketCount - 1, Math.floor((typical - minP) / step)));
    bins[typIdx].volume += v * 0.6;
    const span = highIdx - lowIdx + 1;
    for (let j = lowIdx; j <= highIdx; j++) {
      bins[j].volume += (v * 0.4) / span;
    }
  }
  let pocIdx = 0;
  for (let i = 1; i < bins.length; i++) {
    if (bins[i].volume > bins[pocIdx].volume) pocIdx = i;
  }
  return {
    poc: round2(bins[pocIdx].priceMid),
  };
}

function normalizeBars(rawBars) {
  if (!Array.isArray(rawBars)) return [];
  return rawBars
    .map((b) => {
      const dateStr = String(b?.date || b?.time || b?.barTime || '')
        .trim()
        .replace(/\//g, '-')
        .replace('T', ' ');
      const close = Number(b?.close);
      const open = Number.isFinite(Number(b?.open)) ? Number(b.open) : close;
      const high = Number.isFinite(Number(b?.high)) ? Number(b.high) : Math.max(open, close);
      const low = Number.isFinite(Number(b?.low)) ? Number(b.low) : Math.min(open, close);
      const vol = Number(b?.vol ?? b?.volume ?? 0) || 0;
      if (!dateStr || !Number.isFinite(close) || close <= 0) return null;
      return {
        ...b,
        date: dateStr,
        open,
        close,
        high,
        low,
        vol,
        isPartial: Boolean(b?.isPartial),
      };
    })
    .filter(Boolean);
}

function tradedBar(bar) {
  if (!bar || bar.is_suspended || bar.isSuspended || bar.suspended) return false;
  return [bar.volume ?? bar.vol, bar.amount ?? bar.amt].every(value => Number.isFinite(Number(value)) && Number(value) > 0);
}

function closeHighWindow(bars) {
  const last = bars.at(-1);
  if (!tradedBar(last)) return null;
  const recent = bars.filter(tradedBar).slice(-60);
  const close = b => Number(b.adj_close === undefined ? b.close : b.adj_close);
  if (recent.length < 60 || recent.some(b => !Number.isFinite(close(b)) || close(b) <= 0)) return null;
  const prior59CloseMax = Math.max(...recent.slice(0,-1).map(close));
  const highs = recent.slice(-21,-1).map(b => Number(b.adj_high === undefined ? b.high : b.adj_high));
  const prior20 = Math.max(...highs);
  return { hit60: close(last) >= prior59CloseMax, tie60: close(last) === prior59CloseMax, prior59CloseMax,
    hit20: highs.every(n => n > 0 && Number.isFinite(n)) ? close(recent.at(-2)) <= prior20 && close(last) > prior20 : null };
}

// Inputs are ordered, comparable price-basis series. SQL replay passes HFQ adj_close and adj_high.
function evaluateCloseHigh60Vs20Intersection(seriesBySymbol, options = {}) {
  const result = {listed:0,traded:0,comparable:0,hit_60:0,tie_60:0,hit_20:0,both:0,only_60:0,only_20:0,neither:0,poolRegexNote};
  const pool = new RegExp(baselineMeta.poolRegex);
  for (const [symbol,source] of seriesBySymbol instanceof Map ? seriesBySymbol : Object.entries(seriesBySymbol)) {
    if (options.sqlBaselineRegex && !pool.test(symbol)) continue;
    result.listed++;
    const bars = options.targetDate ? source.filter(b => b.date <= options.targetDate) : source;
    if (!tradedBar(bars.at(-1)) || (options.targetDate && bars.at(-1).date !== options.targetDate)) continue;
    result.traded++;
    const window = closeHighWindow(bars);
    if (!window || window.hit20 === null) continue;
    result.comparable++;
    result.hit_60 += Number(window.hit60);
    result.tie_60 += Number(window.tie60);
    result.hit_20 += Number(window.hit20);
    const group = window.hit60 ? (window.hit20 ? 'both' : 'only_60') : (window.hit20 ? 'only_20' : 'neither');
    result[group]++;
  }
  return result;
}

function computeCausalIndicators(bars) {
  if (!Array.isArray(bars) || bars.length < 5) return null;
  const last = bars[bars.length - 1];
  const prev = bars[bars.length - 2];
  const closes = bars.map((b) => b.close);
  const vols = bars.map((b) => b.vol || 0);
  const price = last.close;
  const preClose = prev ? prev.close : last.open;

  const ma5 = closes.length >= 5 ? round2(avg(closes.slice(-5))) : null;
  const ma10 = closes.length >= 10 ? round2(avg(closes.slice(-10))) : null;
  const ma20 = closes.length >= 20 ? round2(avg(closes.slice(-20))) : null;
  const prevMa20 = closes.length >= 21 ? round2(avg(closes.slice(-21, -1))) : null;

  const ma5BiasPct = ma5 ? round2(((price - ma5) / ma5) * 100) : null;
  const ma20BiasPct = ma20 ? round2(((price - ma20) / ma20) * 100) : null;

  const ema12 = computeEMA(closes, 12);
  const ema26 = computeEMA(closes, 26);
  const difSeries = ema12.map((v, i) => v - ema26[i]);
  const deaSeries = computeEMA(difSeries, 9);
  const histSeries = difSeries.map((v, i) => (v - deaSeries[i]) * 2);

  let macdTopDivergence = 0;
  let macdBottomDivergence = 0;
  if (bars.length >= 25) {
    const recent5 = bars.slice(-5);
    const prior20 = bars.slice(-25, -5);
    const recentHigh = Math.max(...recent5.map((b) => b.high));
    const priorHigh = Math.max(...prior20.map((b) => b.high));
    const recentMaxDif = Math.max(...difSeries.slice(-5));
    const priorMaxDif = Math.max(...difSeries.slice(-25, -5));
    const recentMaxHist = Math.max(...histSeries.slice(-5));
    const priorMaxHist = Math.max(...histSeries.slice(-25, -5));
    if (
      recentHigh >= priorHigh * 0.992 &&
      priorMaxDif > 0 &&
      (recentMaxDif < priorMaxDif * 0.88 || (priorMaxHist > 0 && recentMaxHist < priorMaxHist * 0.72))
    ) {
      macdTopDivergence = 1;
    }

    const recentLow = Math.min(...recent5.map((b) => b.low));
    const priorLow = Math.min(...prior20.map((b) => b.low));
    const recentMinDif = Math.min(...difSeries.slice(-5));
    const priorMinDif = Math.min(...difSeries.slice(-25, -5));
    const recentMinHist = Math.min(...histSeries.slice(-5));
    const priorMinHist = Math.min(...histSeries.slice(-25, -5));
    if (
      recentLow <= priorLow * 1.008 &&
      priorMinDif < 0 &&
      (recentMinDif > priorMinDif * 0.88 || (priorMinHist < 0 && recentMinHist > priorMinHist * 0.72))
    ) {
      macdBottomDivergence = 1;
    }
  }

  const rsi6 = computeRSI(closes, 6);
  const rsi14 = computeRSI(closes, 14);
  const atr14 = computeATR(bars, 14);

  const prev5Vols = vols.slice(-6, -1).filter((v) => v > 0);
  const avgVol5d = prev5Vols.length ? avg(prev5Vols) : null;
  const curVol = last.vol || 0;
  const volRatio5d = avgVol5d && curVol > 0 ? round2(curVol / avgVol5d) : null;

  const bodyTop = Math.max(last.open, last.close);
  const upperShadowPct = preClose > 0 ? round2(((last.high - bodyTop) / preClose) * 100) : 0;
  const pct = preClose > 0 ? round2(((price - preClose) / preClose) * 100) : 0;

  const prior20High = bars.length >= 21 ? Math.max(...bars.slice(-21, -1).map((b) => b.high)) : null;
  const prior20Low = bars.length >= 21 ? Math.min(...bars.slice(-21, -1).map((b) => b.low)) : null;

  const is2BTopSignal =
    prior20High != null && last.high > prior20High * 1.003 && price < prior20High ? 1 : 0;

  const high20 = Math.max(...bars.slice(-20).map((b) => b.high));
  const near20High = high20 > 0 && price >= high20 * 0.92;
  const isHighVolStall =
    near20High &&
    ((volRatio5d != null && volRatio5d >= 1.8 && pct < 1.5) ||
      (volRatio5d != null && volRatio5d >= 1.5 && upperShadowPct >= 3.2))
      ? 1
      : 0;

  const ret5dPct =
    closes.length >= 6 && closes[closes.length - 6] > 0
      ? round2(((price - closes[closes.length - 6]) / closes[closes.length - 6]) * 100)
      : null;

  return {
    closeHigh60: closeHighWindow(bars),
    price: round2(price),
    preClose: round2(preClose),
    pct,
    ma5,
    ma10,
    ma20,
    prevMa20,
    ma5BiasPct,
    ma20BiasPct,
    rsi6,
    rsi14,
    atr14,
    volRatio5d,
    upperShadowPct,
    prior20High: prior20High != null ? round2(prior20High) : null,
    prior20Low: prior20Low != null ? round2(prior20Low) : null,
    is2BTopSignal,
    isHighVolStall,
    macdTopDivergence,
    macdBottomDivergence,
    ret5dPct,
  };
}

function evaluateSingleSignalOnCausalSlice(signalId, barsSlice, ctx = {}) {
  if (!Array.isArray(barsSlice) || barsSlice.length < 5) {
    return { matched: false, reason: '样本K线不足' };
  }
  const technicalEngine = ctx.technicalEngine || loadTechnicalEngine();
  const strategyEngine = ctx.strategyEngine || loadStrategySignalEngine();

  if (!ctx.indicators) {
    ctx.indicators = computeCausalIndicators(barsSlice);
  }
  const ind = ctx.indicators;
  if (!ind) return { matched: false };

  const last = barsSlice[barsSlice.length - 1];
  const prev = barsSlice[barsSlice.length - 2];

  const getTrendlines = () => {
    if (!ctx.trendlines && technicalEngine && typeof technicalEngine.computeTrendlines === 'function') {
      ctx.trendlines = technicalEngine.computeTrendlines(barsSlice, 90);
    }
    return ctx.trendlines || null;
  };

  if (signalId.startsWith('strategy:')) {
    const stratId = signalId.slice('strategy:'.length);
    if (!ctx.strategyMap) {
      const store = strategyEngine?.loadPublishedStrategiesStore?.();
      ctx.strategyMap = new Map((store?.allStrategies || []).map((s) => [s.id, s]));
    }
    const strategy = ctx.strategyMap.get(stratId);
    if (!strategy || typeof strategyEngine?.evaluateStrategyOnKlines !== 'function') {
      return { matched: false };
    }
    const evalRes = strategyEngine.evaluateStrategyOnKlines(strategy, barsSlice);
    const latest = evalRes?.latestSignal;
    if (latest && latest.barIndex === barsSlice.length - 1) {
      return {
        matched: true,
        reason: `${latest.side === 'BUY' ? '买点' : '卖点'}：${latest.reason || strategy.name}`,
      };
    }
    return { matched: false };
  }

  switch (signalId) {
    case 'sig_close_high_60d':
      return { matched: ind.closeHigh60?.hit60 === true, tie60: ind.closeHigh60?.tie60 === true,
        prior59CloseMax: ind.closeHigh60?.prior59CloseMax ?? null };
    case 'sig_2b_false_breakout':
      return {
        matched: ind.is2BTopSignal === 1,
        reason: ind.is2BTopSignal === 1 ? `盘中冲高突破前20日高点(${ind.prior20High})后回落跌回下方` : null,
      };

    case 'sig_victor_down_breakout': {
      const tl = getTrendlines();
      const hit = tl?.signals?.vicDownBreakout === 1;
      return { matched: hit, reason: hit ? '收盘有效向上突破维克多下降压制趋势线' : null };
    }

    case 'sig_victor_up_breakdown': {
      const tl = getTrendlines();
      const hit = tl?.signals?.vicUpBreakdown === 1;
      return { matched: hit, reason: hit ? '收盘跌破维克多上升支撑趋势线' : null };
    }

    case 'sig_ma20_pullback_stabilize': {
      if (barsSlice.length < 22 || !ind.ma20 || !ind.prevMa20) return { matched: false };
      const maRising = ind.ma20 >= ind.prevMa20 * 0.998;
      const touchedMa = last.low <= ind.ma20 * 1.012 && last.low >= ind.ma20 * 0.965;
      const stabilized = last.close >= ind.ma20 && last.close >= last.open;
      const hit = maRising && touchedMa && stabilized;
      return {
        matched: hit,
        reason: hit ? `回踩MA20(${ind.ma20})附近止跌收阳企稳` : null,
      };
    }

    case 'sig_ma20_lifeline_break': {
      if (barsSlice.length < 21 || !ind.ma20 || !ind.prevMa20) return { matched: false };
      const hit = prev.close >= ind.prevMa20 && last.close < ind.ma20 * 0.985;
      return {
        matched: hit,
        reason: hit ? `收盘(${last.close})跌破MA20生命线(${ind.ma20})` : null,
      };
    }

    case 'sig_wyckoff_high_vol_stall':
      return {
        matched: ind.isHighVolStall === 1,
        reason: ind.isHighVolStall === 1 ? `高位放量(${ind.volRatio5d ?? '-'}x)滞涨或长上影(${ind.upperShadowPct}%)` : null,
      };

    case 'sig_wyckoff_volume_surge': {
      if (barsSlice.length < 21 || ind.prior20High == null) return { matched: false };
      const hit =
        ind.volRatio5d != null &&
        ind.volRatio5d >= 1.8 &&
        ind.pct >= 3.0 &&
        last.close >= ind.prior20High * 0.995;
      return {
        matched: hit,
        reason: hit ? `放量${ind.volRatio5d}倍启动并突破前高区间(+${ind.pct}%)` : null,
      };
    }

    case 'sig_chan_top_divergence':
      return {
        matched: ind.macdTopDivergence === 1,
        reason: ind.macdTopDivergence === 1 ? '价格逼近/创20周期新高而MACD动能顶背驰' : null,
      };

    case 'sig_chan_bottom_divergence':
      return {
        matched: ind.macdBottomDivergence === 1,
        reason: ind.macdBottomDivergence === 1 ? '价格逼近/创20周期新低而MACD绿柱底背驰' : null,
      };

    case 'sig_poc_breakout': {
      if (barsSlice.length < 30) return { matched: false };
      const vp = computeLocalVolumeProfile(barsSlice.slice(-60, -1), 24);
      if (!vp.poc) return { matched: false };
      const hit =
        prev.close <= vp.poc * 1.005 &&
        last.close > vp.poc * 1.01 &&
        (ind.volRatio5d == null || ind.volRatio5d >= 1.2);
      return {
        matched: hit,
        reason: hit ? `突破近60周期筹码密集峰POC(${vp.poc})` : null,
      };
    }

    case 'sig_sentiment_double_turn': {
      if (barsSlice.length < 20) return { matched: false };
      const overheated = (ind.ret5dPct != null && ind.ret5dPct >= 18) || (ind.rsi6 != null && ind.rsi6 >= 82);
      const turning = ind.upperShadowPct >= 3.0 || ind.pct <= -2.0;
      const hit = overheated && turning;
      return {
        matched: hit,
        reason: hit ? `短线过热后转弱分歧(5日${ind.ret5dPct ?? '-'}%/上影${ind.upperShadowPct}%)` : null,
      };
    }

    case 'sig_donchian_key_breakout': {
      if (barsSlice.length < 21 || ind.prior20High == null) return { matched: false };
      const hit = prev.close <= ind.prior20High && last.close > ind.prior20High;
      return {
        matched: hit,
        reason: hit ? `收盘(${last.close})有效突破前20周期高点(${ind.prior20High})` : null,
      };
    }

    case 'sig_td_supply_breakout': {
      const tl = getTrendlines();
      const hit = tl?.signals?.tdSupplyBreakout === 1;
      return { matched: hit, reason: hit ? '突破德马克TD供给压力线' : null };
    }

    case 'sig_td_demand_breakdown': {
      const tl = getTrendlines();
      const hit = tl?.signals?.tdDemandBreakdown === 1;
      return { matched: hit, reason: hit ? '跌破德马克TD需求支撑线' : null };
    }

    case 'sig_reg_channel_upper': {
      const tl = getTrendlines();
      const pos = tl?.signals?.regChannelPosPct;
      const hit = pos != null && pos >= 96;
      return { matched: hit, reason: hit ? `触及线性回归通道上轨(${pos}%)` : null };
    }

    case 'sig_reg_channel_lower': {
      const tl = getTrendlines();
      const pos = tl?.signals?.regChannelPosPct;
      const hit = pos != null && pos <= 4;
      return { matched: hit, reason: hit ? `触及线性回归通道下轨(${pos}%)` : null };
    }

    case 'sig_smc_liquidity_sweep': {
      if (barsSlice.length < 21 || ind.prior20Low == null) return { matched: false };
      const hit = last.low < ind.prior20Low * 0.997 && last.close > ind.prior20Low && last.close > last.open;
      return {
        matched: hit,
        reason: hit ? `向下刺破前低(${ind.prior20Low})扫除流动性后拉起收阳` : null,
      };
    }

    case 'sig_candle_upper_shadow_overheat': {
      const hit = ind.upperShadowPct >= 3.5 || (ind.ma5BiasPct != null && ind.ma5BiasPct >= 8.0);
      return {
        matched: hit,
        reason: hit ? `上影线(${ind.upperShadowPct}%)或MA5乖离(${ind.ma5BiasPct ?? '-'}%)短线过热` : null,
      };
    }

    case 'sig_four_gap_breakout': {
      if (barsSlice.length < 10) return { matched: false };
      const hit =
        last.low > prev.high * 1.003 &&
        last.close >= last.open &&
        (ind.volRatio5d == null || ind.volRatio5d >= 1.2);
      return {
        matched: hit,
        reason: hit ? `向上跳空缺口确认(前高${prev.high} -> 今低${last.low})` : null,
      };
    }

    default:
      return { matched: false };
  }
}

// ============================================================================
// 3. 永久预警流水（alert-triggers.jsonl + 原生内置索引库）
// ============================================================================

function getSqliteMod() {
  try {
    const mod = require('node:sqlite');
    if (mod && typeof mod.DatabaseSync === 'function') return mod;
  } catch {
    // fallback to JSONL-only mode
  }
  return null;
}

const ALERT_SQL_SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA wal_autocheckpoint = 100;
PRAGMA busy_timeout = 3000;

CREATE TABLE IF NOT EXISTS alert_triggers (
  id TEXT PRIMARY KEY,
  dedupe_key TEXT UNIQUE,
  triggered_at TEXT NOT NULL,
  date_key TEXT NOT NULL,
  bar_time TEXT,
  market TEXT NOT NULL,
  secid TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  signal_id TEXT NOT NULL,
  signal_label TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  bar_mode TEXT NOT NULL,
  trigger_price REAL,
  trigger_pct REAL,
  method_card_ids_json TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL,
  task_id TEXT,
  note TEXT DEFAULT '',
  rule_condition TEXT,
  threshold
);

CREATE TABLE IF NOT EXISTS alert_sync_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alert_triggered_at ON alert_triggers(triggered_at DESC);
CREATE INDEX IF NOT EXISTS idx_alert_date_mkt ON alert_triggers(date_key, market, timeframe);
CREATE INDEX IF NOT EXISTS idx_alert_signal_source ON alert_triggers(signal_id, source, read);
`;

const alertWriteOpsByDb = new Map();

function maybeCheckpointAlertWal(db, sqlitePath, force = false) {
  if (!db || !sqlitePath) return;
  const key = path.resolve(sqlitePath);
  const count = (alertWriteOpsByDb.get(key) || 0) + 1;
  let walTooBig = false;
  try {
    const walPath = `${key}-wal`;
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 64 * 1024) {
      walTooBig = true;
    }
  } catch {
    // ignore
  }
  if (force || count >= 8 || walTooBig) {
    alertWriteOpsByDb.set(key, 0);
    try {
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    } catch {
      // non-fatal if concurrent reader active
    }
  } else {
    alertWriteOpsByDb.set(key, count);
  }
}

function getJsonlFingerprint(jsonlPath) {
  if (!jsonlPath || !fs.existsSync(jsonlPath)) return 'missing';
  try {
    const st = fs.statSync(jsonlPath);
    return `${st.size}:${Math.floor(st.mtimeMs)}`;
  } catch {
    return 'missing';
  }
}

function recordJsonlSyncedSig(db, jsonlPath) {
  const fp = getJsonlFingerprint(jsonlPath);
  syncedJsonlFingerprints.set(`${jsonlPath}::db`, fp);
  try {
    db.prepare("INSERT OR REPLACE INTO alert_sync_meta (key, value) VALUES ('jsonl_sig', ?)").run(fp);
  } catch {
    // non-fatal
  }
}

function emitAlertBusSafe(payload) {
  try {
    const { emitAlertNew } = require('./event-bus.cjs');
    emitAlertNew(payload);
  } catch {
    // non-fatal
  }
}

function openAlertSqliteHandle(dbPath) {
  const mod = getSqliteMod();
  if (!mod) return null;
  const resolved = path.resolve(dbPath);
  const existing = sqliteHandles.get(resolved);
  if (existing) return existing;
  try {
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const db = new mod.DatabaseSync(resolved);
    db.exec(ALERT_SQL_SCHEMA);
    // 向后兼容旧版 SQLite 索引表：自动补齐 rule_condition / threshold 列
    try {
      const cols = new Set(db.prepare('PRAGMA table_info(alert_triggers)').all().map((c) => c.name));
      if (!cols.has('rule_condition')) {
        db.exec('ALTER TABLE alert_triggers ADD COLUMN rule_condition TEXT');
      }
      if (!cols.has('threshold')) {
        db.exec('ALTER TABLE alert_triggers ADD COLUMN threshold');
      }
    } catch {
      // ignore if already migrated
    }
    sqliteHandles.set(resolved, db);
    return db;
  } catch {
    return null;
  }
}

function closeAlertIndexHandles() {
  for (const [, db] of sqliteHandles.entries()) {
    try {
      if (typeof db.close === 'function') db.close();
    } catch {
      // ignore
    }
  }
  sqliteHandles.clear();
  syncedJsonlFingerprints.clear();
}

function makeAlertDedupeKey(rec) {
  const timePart = rec.barTime ? String(rec.barTime) : `no_bar:${String(rec.triggeredAt || rec.date || '')}`;
  return [
    String(rec.secid || ''),
    String(rec.signalId || ''),
    String(rec.timeframe || 'day'),
    timePart,
    String(rec.source || 'live'),
  ].join('::');
}

function normalizeAlertRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const secid = String(raw.secid || '').trim();
  const signalId = String(raw.signalId || '').trim();
  if (!secid || !signalId) return null;
  const meta = inferMarketMetaFromSecid(secid);
  const triggeredAt = String(raw.triggeredAt || nowOffsetISO()).trim();
  // 严禁把 triggeredAt 伪造成 barTime：仅保留来源确认的 barTime，缺失时严格保持 null
  const barTime =
    raw.barTime != null && String(raw.barTime).trim() !== ''
      ? String(raw.barTime).trim()
      : null;
  const dateKey = isValidCalendarDate(raw.date)
    ? raw.date
    : barTime && isValidCalendarDate(barTime.slice(0, 10))
    ? barTime.slice(0, 10)
    : triggeredAt.slice(0, 10);
  const timeframe = String(raw.timeframe || 'day').trim();
  const barMode = raw.barMode === 'realtime' ? 'realtime' : 'close';
  const source = String(raw.source || 'live').trim();
  const dedupeKey = makeAlertDedupeKey({ secid, signalId, timeframe, barTime, triggeredAt, date: dateKey, source });
  const id =
    String(raw.id || '').trim() ||
    `alt_${crypto.createHash('sha1').update(dedupeKey).digest('hex').slice(0, 16)}`;

  const ruleCondition =
    raw.ruleCondition != null && String(raw.ruleCondition).trim() !== ''
      ? String(raw.ruleCondition).trim()
      : null;
  let threshold = null;
  if (raw.threshold !== null && raw.threshold !== undefined && raw.threshold !== '') {
    if (typeof raw.threshold === 'number' && Number.isFinite(raw.threshold)) {
      threshold = raw.threshold;
    } else if (typeof raw.threshold === 'string') {
      const trimmed = raw.threshold.trim();
      threshold = trimmed ? trimmed : null;
    }
  }

  return {
    id,
    dedupeKey,
    triggeredAt,
    date: dateKey,
    barTime,
    market: String(raw.market || meta.marketKind || 'CN').toUpperCase(),
    secid,
    code: String(raw.code || meta.code || secid.split('.').slice(1).join('.')),
    name: String(raw.name || meta.name || meta.code || secid),
    signalId,
    signalLabel: String(raw.signalLabel || signalId),
    timeframe,
    barMode,
    triggerPrice: raw.triggerPrice != null && Number.isFinite(Number(raw.triggerPrice)) ? round2(raw.triggerPrice) : null,
    triggerPct: raw.triggerPct != null && Number.isFinite(Number(raw.triggerPct)) ? round2(raw.triggerPct) : null,
    ruleCondition,
    threshold,
    methodCardIds: sanitizeCardRefs(raw.methodCardIds || []),
    read: Boolean(raw.read),
    source,
    taskId: raw.taskId ? String(raw.taskId) : null,
    note: raw.note ? String(raw.note) : '',
  };
}

function readAlertJsonlRecords(jsonlPath) {
  if (!fs.existsSync(jsonlPath)) return [];
  const rawText = fs.readFileSync(jsonlPath, 'utf8');
  if (!rawText.trim()) return [];
  const lines = rawText.split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      const norm = normalizeAlertRecord(parsed);
      if (norm) items.push(norm);
    } catch {
      // skip malformed line
    }
  }
  return items;
}

function syncJsonlToSqlite(db, jsonlPath, sqlitePath = null) {
  if (!db) return;
  const fingerprint = getJsonlFingerprint(jsonlPath);
  const cacheKey = `${jsonlPath}::db`;
  if (syncedJsonlFingerprints.get(cacheKey) === fingerprint) return;

  // SQLite is authoritative: check persistent sync_meta first so restarts & pure reads never re-UPSERT the whole JSONL
  try {
    const metaRow = db.prepare("SELECT value FROM alert_sync_meta WHERE key = 'jsonl_sig'").get();
    if (metaRow && metaRow.value === fingerprint) {
      syncedJsonlFingerprints.set(cacheKey, fingerprint);
      return;
    }
  } catch {
    // ignore if table not initialized yet
  }

  if (fingerprint === 'missing') {
    recordJsonlSyncedSig(db, jsonlPath);
    return;
  }

  const records = readAlertJsonlRecords(jsonlPath);
  if (records.length > 0) {
    const insertStmt = db.prepare(`
      INSERT INTO alert_triggers (
        id, dedupe_key, triggered_at, date_key, bar_time, market, secid, code, name,
        signal_id, signal_label, timeframe, bar_mode, trigger_price, trigger_pct,
        method_card_ids_json, read, source, task_id, note, rule_condition, threshold
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        read = CASE WHEN excluded.read = 1 THEN 1 ELSE alert_triggers.read END,
        rule_condition = COALESCE(alert_triggers.rule_condition, excluded.rule_condition),
        threshold = COALESCE(alert_triggers.threshold, excluded.threshold)
    `);
    db.exec('BEGIN');
    try {
      for (const r of records) {
        insertStmt.run(
          r.id,
          r.dedupeKey,
          r.triggeredAt,
          r.date,
          r.barTime ?? '',
          r.market,
          r.secid,
          r.code,
          r.name,
          r.signalId,
          r.signalLabel,
          r.timeframe,
          r.barMode,
          r.triggerPrice,
          r.triggerPct,
          JSON.stringify(r.methodCardIds || []),
          r.read ? 1 : 0,
          r.source,
          r.taskId,
          r.note || '',
          r.ruleCondition ?? null,
          r.threshold ?? null
        );
      }
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore
      }
      throw err;
    }
    maybeCheckpointAlertWal(db, sqlitePath, true);
  }
  recordJsonlSyncedSig(db, jsonlPath);
}

function appendAlertTriggers(records, opts = {}) {
  const list = (Array.isArray(records) ? records : [records]).map(normalizeAlertRecord).filter(Boolean);
  if (list.length === 0) {
    return { ok: true, appendedCount: 0, skippedDuplicateCount: 0, items: [] };
  }

  const jsonlPath = getAlertJsonlPath(opts, false);
  const sqlitePath = getAlertSqlitePath(opts, false);
  fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });

  const db = openAlertSqliteHandle(sqlitePath);
  const existingDedupeKeys = new Set();

  if (db) {
    syncJsonlToSqlite(db, jsonlPath, sqlitePath);
    const checkStmt = db.prepare('SELECT 1 FROM alert_triggers WHERE dedupe_key = ? LIMIT 1');
    for (const r of list) {
      if (checkStmt.get(r.dedupeKey)) {
        existingDedupeKeys.add(r.dedupeKey);
      }
    }
  } else {
    for (const existing of readAlertJsonlRecords(jsonlPath)) {
      existingDedupeKeys.add(existing.dedupeKey);
    }
  }

  const toAppend = [];
  let skippedDuplicateCount = 0;
  for (const r of list) {
    if (existingDedupeKeys.has(r.dedupeKey)) {
      skippedDuplicateCount += 1;
      continue;
    }
    existingDedupeKeys.add(r.dedupeKey);
    toAppend.push(r);
  }

  if (toAppend.length > 0) {
    // 1. Authoritative SQLite write first
    if (db) {
      const insertStmt = db.prepare(`
        INSERT OR IGNORE INTO alert_triggers (
          id, dedupe_key, triggered_at, date_key, bar_time, market, secid, code, name,
          signal_id, signal_label, timeframe, bar_mode, trigger_price, trigger_pct,
          method_card_ids_json, read, source, task_id, note, rule_condition, threshold
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      db.exec('BEGIN');
      try {
        for (const r of toAppend) {
          insertStmt.run(
            r.id,
            r.dedupeKey,
            r.triggeredAt,
            r.date,
            r.barTime ?? '',
            r.market,
            r.secid,
            r.code,
            r.name,
            r.signalId,
            r.signalLabel,
            r.timeframe,
            r.barMode,
            r.triggerPrice,
            r.triggerPct,
            JSON.stringify(r.methodCardIds || []),
            r.read ? 1 : 0,
            r.source,
            r.taskId,
            r.note || '',
            r.ruleCondition ?? null,
            r.threshold ?? null
          );
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // ignore
        }
        throw err;
      }
    }

    // 2. Append-only JSONL audit mirror (only new triggers, never rewriting whole file)
    const payload = toAppend.map((r) => JSON.stringify(r)).join('\n') + '\n';
    fs.appendFileSync(jsonlPath, payload, 'utf8');

    if (db) {
      recordJsonlSyncedSig(db, jsonlPath);
      maybeCheckpointAlertWal(db, sqlitePath, false);
      try {
        const unreadRow = db.prepare('SELECT COUNT(*) AS cnt FROM alert_triggers WHERE read = 0').get();
        const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM alert_triggers').get();
        emitAlertBusSafe({
          items: toAppend,
          unreadCount: Number(unreadRow?.cnt || 0),
          total: Number(totalRow?.cnt || 0),
        });
      } catch {
        // non-fatal
      }
    } else {
      emitAlertBusSafe({ items: toAppend, unreadCount: toAppend.filter((x) => !x.read).length, total: toAppend.length });
    }
  }

  return {
    ok: true,
    appendedCount: toAppend.length,
    skippedDuplicateCount,
    items: toAppend,
  };
}

function rowToAlertRecord(row) {
  let methodCardIds = [];
  try {
    const parsed = JSON.parse(row.method_card_ids_json || '[]');
    if (Array.isArray(parsed)) methodCardIds = parsed;
  } catch {
    methodCardIds = [];
  }
  return {
    id: row.id,
    triggeredAt: row.triggered_at,
    date: row.date_key,
    barTime: row.bar_time != null && String(row.bar_time).trim() !== '' ? String(row.bar_time).trim() : null,
    market: row.market,
    secid: row.secid,
    code: row.code,
    name: row.name,
    signalId: row.signal_id,
    signalLabel: row.signal_label,
    timeframe: row.timeframe,
    barMode: row.bar_mode,
    triggerPrice: row.trigger_price,
    triggerPct: row.trigger_pct,
    ruleCondition: row.rule_condition != null && String(row.rule_condition).trim() !== '' ? String(row.rule_condition) : null,
    threshold: row.threshold === undefined || row.threshold === null || row.threshold === '' ? null : row.threshold,
    methodCardIds,
    read: Boolean(row.read),
    source: row.source,
    taskId: row.task_id || null,
    note: row.note || '',
  };
}

function queryAlertStream(filters = {}, opts = {}) {
  const jsonlPath = getAlertJsonlPath(opts, true);
  const sqlitePath = getAlertSqlitePath(opts, true);
  const limit = Math.max(1, Math.min(500, Math.trunc(Number(filters.limit) || 50)));
  const offset = Math.max(0, Math.trunc(Number(filters.offset) || 0));

  const since = filters.since ? String(filters.since).trim() : '';
  const date = filters.date ? String(filters.date).trim() : '';
  const market = filters.market && String(filters.market).toUpperCase() !== 'ALL' ? String(filters.market).trim().toUpperCase() : '';
  const timeframe = filters.timeframe && String(filters.timeframe).toLowerCase() !== 'all' ? String(filters.timeframe).trim() : '';
  const signalId = filters.signalId ? String(filters.signalId).trim() : '';
  const source = filters.source && String(filters.source).toLowerCase() !== 'all' ? String(filters.source).trim() : '';
  const taskId = filters.taskId ? String(filters.taskId).trim() : '';
  const unreadOnly = filters.unreadOnly === true || filters.unreadOnly === 'true' || filters.unreadOnly === '1';

  const db = fs.existsSync(jsonlPath) || fs.existsSync(sqlitePath) ? openAlertSqliteHandle(sqlitePath) : null;
  if (db) {
    syncJsonlToSqlite(db, jsonlPath, sqlitePath);
    const where = [];
    const params = [];
    if (since) {
      where.push('triggered_at > ?');
      params.push(since);
    }
    if (date) {
      where.push('date_key = ?');
      params.push(date);
    }
    if (market) {
      where.push('UPPER(market) = ?');
      params.push(market);
    }
    if (timeframe) {
      where.push('timeframe = ?');
      params.push(timeframe);
    }
    if (signalId) {
      where.push('signal_id = ?');
      params.push(signalId);
    }
    if (source) {
      where.push('source = ?');
      params.push(source);
    }
    if (taskId) {
      where.push('task_id = ?');
      params.push(taskId);
    }
    if (unreadOnly) {
      where.push('read = 0');
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = db.prepare(`SELECT COUNT(*) AS cnt FROM alert_triggers ${whereSql}`).get(...params);
    const unreadRow = db.prepare('SELECT COUNT(*) AS cnt FROM alert_triggers WHERE read = 0').get();
    const rows = db
      .prepare(`SELECT * FROM alert_triggers ${whereSql} ORDER BY triggered_at DESC, rowid DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);
    return {
      ok: true,
      total: Number(totalRow?.cnt || 0),
      unreadCount: Number(unreadRow?.cnt || 0),
      limit,
      offset,
      storageMode: 'indexed',
      items: rows.map(rowToAlertRecord),
    };
  }

  // JSONL fallback
  const all = readAlertJsonlRecords(jsonlPath);
  const unreadCount = all.filter((r) => !r.read).length;
  const filtered = all.filter((r) => {
    if (since && r.triggeredAt <= since) return false;
    if (date && r.date !== date) return false;
    if (market && String(r.market).toUpperCase() !== market) return false;
    if (timeframe && r.timeframe !== timeframe) return false;
    if (signalId && r.signalId !== signalId) return false;
    if (source && r.source !== source) return false;
    if (taskId && r.taskId !== taskId) return false;
    if (unreadOnly && r.read) return false;
    return true;
  });
  filtered.sort((a, b) => String(b.triggeredAt).localeCompare(String(a.triggeredAt)));
  return {
    ok: true,
    total: filtered.length,
    unreadCount,
    limit,
    offset,
    storageMode: 'log_only',
    items: filtered.slice(offset, offset + limit),
  };
}

function markAlertStreamRead(payload = {}, opts = {}) {
  const jsonlPath = getAlertJsonlPath(opts, false);
  const sqlitePath = getAlertSqlitePath(opts, false);
  const markAll = Boolean(payload?.all);
  const ids = Array.isArray(payload?.ids) ? payload.ids.map((x) => String(x || '').trim()).filter(Boolean) : [];
  if (!markAll && ids.length === 0) {
    return { ok: true, updatedCount: 0, unreadCount: queryAlertStream({}, opts).unreadCount };
  }

  const idSet = new Set(ids);
  let updatedCount = 0;

  // Authoritative SQLite update first (avoids re-UPSERTing full JSONL on read-state mutation)
  const db = fs.existsSync(jsonlPath) || fs.existsSync(sqlitePath) ? openAlertSqliteHandle(sqlitePath) : null;
  if (db) {
    syncJsonlToSqlite(db, jsonlPath, sqlitePath);
    if (markAll) {
      const info = db.prepare('UPDATE alert_triggers SET read = 1 WHERE read = 0').run();
      updatedCount = Math.max(updatedCount, Number(info?.changes || 0));
    } else if (ids.length > 0) {
      const placeholders = ids.map(() => '?').join(',');
      const info = db.prepare(`UPDATE alert_triggers SET read = 1 WHERE read = 0 AND id IN (${placeholders})`).run(...ids);
      updatedCount = Math.max(updatedCount, Number(info?.changes || 0));
    }
  }

  if (updatedCount > 0 || !db) {
    if (fs.existsSync(jsonlPath)) {
      const records = readAlertJsonlRecords(jsonlPath);
      let dirty = false;
      for (const r of records) {
        if (!r.read && (markAll || idSet.has(r.id))) {
          r.read = true;
          if (!db) updatedCount += 1;
          dirty = true;
        }
      }
      if (dirty) {
        atomicWriteFileSync(
          jsonlPath,
          records.map((r) => JSON.stringify(r)).join('\n') + (records.length ? '\n' : ''),
          'utf8'
        );
      }
    }
  }

  if (db) {
    recordJsonlSyncedSig(db, jsonlPath);
    if (updatedCount > 0) {
      maybeCheckpointAlertWal(db, sqlitePath, false);
    }
  }

  const streamStats = queryAlertStream({ limit: 1 }, opts);
  const unreadCount = streamStats.unreadCount;
  if (updatedCount > 0) {
    emitAlertBusSafe({ items: [], unreadCount, total: streamStats.total });
  }
  return { ok: true, updatedCount, unreadCount };
}

// ============================================================================
// 4. 保存的信号监控任务配置（signal-matrix-config.local.json）
// ============================================================================

function normalizeSelections(selections) {
  if (!Array.isArray(selections)) return [];
  const out = [];
  const seen = new Set();
  for (const s of selections) {
    if (!s || typeof s !== 'object') continue;
    const signalId = String(s.signalId || '').trim();
    const timeframe = normalizeTimeframe(s.timeframe || 'day');
    if (!signalId) continue;
    if (signalId === 'sig_close_high_60d' && !['day','week'].includes(timeframe))
      throw new Error('60日收盘新高仅支持日线与周线');
    const key = `${signalId}::${timeframe}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ signalId, timeframe });
  }
  return out;
}

function normalizePoolScope(raw) {
  const s = String(raw || '').trim();
  if (s === 'hunter_active') return 'hunter';
  return ['watchlist', 'hunter', 'watchlist_and_hunter', 'custom'].includes(s)
    ? s
    : 'watchlist_and_hunter';
}

function listSignalTasks(opts = {}) {
  const cfgPath = getSignalConfigPath(opts, true);
  if (!fs.existsSync(cfgPath)) {
    return { ok: true, tasks: [], updatedAt: null };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const tasks = Array.isArray(raw?.tasks) ? raw.tasks : [];
    return { ok: true, tasks, updatedAt: raw?.updatedAt || null };
  } catch {
    return { ok: true, tasks: [], updatedAt: null };
  }
}

function saveSignalTask(payload = {}, opts = {}) {
  const cfgPath = getSignalConfigPath(opts, false);
  const current = listSignalTasks(opts);
  const tasks = Array.isArray(current.tasks) ? [...current.tasks] : [];

  const selections = normalizeSelections(payload.selections);
  if (selections.length === 0) {
    throw Object.assign(new Error('请至少选择 1 个「信号 × 周期」组合条件'), { statusCode: 400 });
  }
  const name = String(payload.name || '').trim() || `白盒信号任务 (${selections.length}项)`;
  const schedule = payload.schedule === 'post_close' ? 'post_close' : 'realtime';
  const combineMode = String(payload.combineMode || 'OR').toUpperCase() === 'AND' ? 'AND' : 'OR';
  const barMode = payload.barMode === 'realtime' ? 'realtime' : 'close';
  const poolScope = normalizePoolScope(payload.poolScope);
  const secids = Array.isArray(payload.secids)
    ? [...new Set(payload.secids.map((x) => String(x || '').trim()).filter(Boolean))]
    : [];
  const market = payload.market ? String(payload.market).trim().toUpperCase() : 'ALL';
  const nowIso = nowOffsetISO();

  const existingIdx = payload.id ? tasks.findIndex((t) => t.id === payload.id) : -1;
  const task = {
    id: existingIdx >= 0 ? tasks[existingIdx].id : `sigtask_${Date.now().toString(36)}_${crypto.randomBytes(2).toString('hex')}`,
    name: name.slice(0, 60),
    schedule,
    enabled: payload.enabled !== undefined ? Boolean(payload.enabled) : true,
    selections,
    combineMode,
    barMode,
    poolScope,
    market,
    secids,
    lastRunAt: existingIdx >= 0 ? tasks[existingIdx].lastRunAt || null : null,
    lastTriggeredCount: existingIdx >= 0 ? tasks[existingIdx].lastTriggeredCount || 0 : 0,
    createdAt: existingIdx >= 0 ? tasks[existingIdx].createdAt || nowIso : nowIso,
    updatedAt: nowIso,
  };

  if (existingIdx >= 0) tasks[existingIdx] = task;
  else tasks.unshift(task);

  const nextStore = {
    updatedAt: nowIso,
    tasks: tasks.slice(0, 40),
  };
  atomicWriteFileSync(cfgPath, JSON.stringify(nextStore, null, 2) + '\n', 'utf8');
  return { ok: true, task, tasks: nextStore.tasks };
}

// ============================================================================
// 5. 多周期股票池组装、限流扫描与 3 分钟缓存
// ============================================================================

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      try {
        results[current] = await fn(items[current], current);
      } catch (err) {
        results[current] = { error: err?.message || String(err) };
      }
    }
  }
  const workers = Array.from({ length: Math.min(Math.max(1, limit), Math.max(1, items.length)) }, () => worker());
  await Promise.all(workers);
  return results;
}

function isHunterRowEligibleAtDate(row, targetDate) {
  if (!row || !isValidCalendarDate(targetDate)) return Boolean(row);
  if (typeof row !== 'object') return true;
  const rawDates = [];
  if (Array.isArray(row.hitDates)) rawDates.push(...row.hitDates);
  if (Array.isArray(row.appearDates)) rawDates.push(...row.appearDates);
  const validDates = rawDates
    .map((x) => String(x || '').trim().slice(0, 10))
    .filter((s) => isValidCalendarDate(s));
  if (validDates.length > 0) {
    return validDates.some((hd) => hd <= targetDate);
  }
  const singleDate = String(row.date || row.appearDate || '').trim().slice(0, 10);
  if (isValidCalendarDate(singleDate) && singleDate > targetDate) {
    return false;
  }
  return true;
}

async function fetchHunterRowsForDate(payload = {}, deps = {}, targetAsOfDate = null) {
  const hunterEngine = deps.marketHunterEngine || loadMarketHunterEngine();
  const getHunterPool = deps.getActiveHunterPool || hunterEngine?.getActiveHunterPool;
  if (typeof getHunterPool !== 'function') return [];
  const marketFilter = payload.market && String(payload.market).toUpperCase() !== 'ALL' ? String(payload.market).toUpperCase() : null;
  const hunterDays = Number(payload.hunterDays) > 0 ? Math.trunc(Number(payload.hunterDays)) : 10;
  const workspaceId = optsWorkspace(payload, deps);
  const hunterDeps = {
    workspaceId,
    ...(deps.marketHunterDeps && typeof deps.marketHunterDeps === 'object' ? deps.marketHunterDeps : {}),
  };
  const hunterParams = {
    market: marketFilter || 'ALL',
    days: hunterDays,
    limit: INTRADAY_POOL_CAP,
    ...(targetAsOfDate ? { asOfDate: targetAsOfDate } : {}),
  };
  let hunterRows = (await getHunterPool(hunterParams, hunterDeps)) || [];
  // Defensive fallback if an adapter returns empty for 'ALL' without aggregating CN+US
  if (
    !marketFilter &&
    Array.isArray(hunterRows) &&
    hunterRows.length === 0 &&
    typeof deps.getActiveHunterPool !== 'function'
  ) {
    const [cnRows, usRows] = await Promise.all([
      getHunterPool({ ...hunterParams, market: 'CN' }, hunterDeps).catch(() => []),
      getHunterPool({ ...hunterParams, market: 'US' }, hunterDeps).catch(() => []),
    ]);
    const cnList = Array.isArray(cnRows) ? cnRows : cnRows?.items || [];
    const usList = Array.isArray(usRows) ? usRows : usRows?.items || [];
    const merged = [];
    const maxLen = Math.max(cnList.length, usList.length);
    for (let k = 0; k < maxLen && merged.length < INTRADAY_POOL_CAP; k++) {
      if (k < cnList.length) merged.push(cnList[k]);
      if (k < usList.length && merged.length < INTRADAY_POOL_CAP) merged.push(usList[k]);
    }
    hunterRows = merged;
  }
  const list = Array.isArray(hunterRows) ? hunterRows : hunterRows?.items || [];
  if (targetAsOfDate) {
    return list.filter((row) => isHunterRowEligibleAtDate(row, targetAsOfDate));
  }
  return list;
}

async function resolvePoolItems(payload = {}, deps = {}) {
  const watchlistService = deps.watchlistService || loadWatchlistService();
  const poolScope = normalizePoolScope(payload.poolScope);
  const marketFilter = payload.market && String(payload.market).toUpperCase() !== 'ALL' ? String(payload.market).toUpperCase() : null;
  const rawAsOf = String(payload.asOfDate || payload.endDate || '').trim().slice(0, 10);
  const asOfDate = isValidCalendarDate(rawAsOf) ? rawAsOf : null;
  const workspaceId = optsWorkspace(payload, deps);

  const bySecid = new Map();
  const pushStock = (item, srcTag = 'custom') => {
    if (!item) return;
    const secid = typeof item === 'string' ? item.trim() : String(item.secid || '').trim();
    if (!secid) return;
    const meta = inferMarketMetaFromSecid(secid);
    const rawMkt = typeof item === 'object' ? item.marketKind || item.market : '';
    const mkt = String(
      rawMkt || (/\.US$/i.test(secid) ? 'US' : meta.marketKind) || 'CN'
    ).toUpperCase();
    if (marketFilter && mkt !== marketFilter) return;
    const itemDates = [];
    if (typeof item === 'object') {
      if (Array.isArray(item.hitDates)) {
        for (const hd of item.hitDates) {
          const s = String(hd || '').trim().slice(0, 10);
          if (isValidCalendarDate(s)) itemDates.push(s);
        }
      }
      if (Array.isArray(item.appearDates)) {
        for (const hd of item.appearDates) {
          const s = String(hd || '').trim().slice(0, 10);
          if (isValidCalendarDate(s)) itemDates.push(s);
        }
      }
      const singleDate = String(item.date || item.appearDate || '').trim().slice(0, 10);
      if (isValidCalendarDate(singleDate)) itemDates.push(singleDate);
    }
    const existing = bySecid.get(secid);
    if (!existing) {
      bySecid.set(secid, {
        secid,
        code: (typeof item === 'object' && item.code) || meta.code || secid.split('.').slice(1).join('.'),
        name: (typeof item === 'object' && item.name) || meta.name || meta.code || secid,
        marketKind: mkt,
        source: srcTag,
        inWatchlist: srcTag === 'watchlist',
        inHunter: srcTag === 'hunter',
        inCustom: srcTag === 'custom',
        hitDates: [...new Set(itemDates)],
      });
    } else {
      if (srcTag === 'watchlist') existing.inWatchlist = true;
      if (srcTag === 'hunter') existing.inHunter = true;
      if (srcTag === 'custom') existing.inCustom = true;
      for (const d of itemDates) {
        if (!existing.hitDates.includes(d)) existing.hitDates.push(d);
      }
    }
  };

  if (Array.isArray(payload.secids) && payload.secids.length > 0 && (poolScope === 'custom' || payload.poolScope === undefined)) {
    for (const s of payload.secids) pushStock(s, 'custom');
  } else {
    if (poolScope === 'watchlist' || poolScope === 'watchlist_and_hunter') {
      try {
        const wl = watchlistService?.loadWatchlistConfig?.({ workspaceId });
        for (const it of wl?.items || []) pushStock(it, 'watchlist');
      } catch {
        // non-fatal
      }
    }
    if (poolScope === 'hunter' || poolScope === 'watchlist_and_hunter') {
      try {
        const hunterRows =
          typeof deps._getHunterRowsForDate === 'function'
            ? await deps._getHunterRowsForDate(asOfDate)
            : await fetchHunterRowsForDate(payload, { ...deps, workspaceId }, asOfDate);
        for (const it of hunterRows) pushStock(it, 'hunter');
      } catch {
        // non-fatal
      }
    }
    if (Array.isArray(payload.secids)) {
      for (const s of payload.secids) pushStock(s, 'custom');
    }
  }

  return [...bySecid.values()];
}

function optsWorkspace(payload, deps) {
  return deps?.workspaceId || payload?.workspaceId || undefined;
}

async function scanSignalMatrix(payload = {}, deps = {}) {
  const selections = normalizeSelections(payload.selections);
  if (selections.length === 0) {
    throw Object.assign(new Error('请至少选择 1 个「信号 × 周期」组合条件'), { statusCode: 400 });
  }
  const combineMode = String(payload.combineMode || 'OR').toUpperCase() === 'AND' ? 'AND' : 'OR';
  const barMode = payload.barMode === 'realtime' ? 'realtime' : 'close';
  const workspaceId = optsWorkspace(payload, deps);
  const catalog = getWhiteBoxSignalCatalog({ ...deps, workspaceId });
  const catalogById = new Map(catalog.map((c) => [c.signalId, c]));

  const hasIntraday = selections.some((s) => INTRADAY_TIMEFRAMES.has(s.timeframe));
  const rawPool = await resolvePoolItems(payload, { ...deps, workspaceId });
  const originalPoolCount = rawPool.length;
  const effectiveCap = hasIntraday
    ? Math.min(INTRADAY_POOL_CAP, Number(payload.limitStocks) > 0 ? Math.trunc(Number(payload.limitStocks)) : INTRADAY_POOL_CAP)
    : Number(payload.limitStocks) > 0
    ? Math.trunc(Number(payload.limitStocks))
    : rawPool.length;
  const cappedPool = hasIntraday && originalPoolCount > INTRADAY_POOL_CAP;
  const pool = rawPool.slice(0, effectiveCap);

  const cacheKey = JSON.stringify({
    workspaceId: workspaceId || '',
    selections: [...selections].sort((a, b) => `${a.signalId}:${a.timeframe}`.localeCompare(`${b.signalId}:${b.timeframe}`)),
    combineMode,
    barMode,
    poolScope: normalizePoolScope(payload.poolScope),
    market: payload.market || 'ALL',
    secids: pool.map((s) => s.secid),
    ...(deps.now != null ? { now: String(deps.now) } : {}),
  });

  if (!payload.forceRefresh) {
    const cached = scanResultCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < SCAN_CACHE_TTL_MS) {
      return {
        ...cached.value,
        cacheHit: true,
      };
    }
  }

  const watchlistService = deps.watchlistService || loadWatchlistService();
  const fetchKlines = deps.fetchMultiTimeframeKlines || watchlistService?.fetchMultiTimeframeKlines;
  if (typeof fetchKlines !== 'function') {
    throw new Error('行情K线拉取服务暂不可用');
  }

  const distinctTimeframes = [...new Set(selections.map((s) => s.timeframe))].sort(
    (a, b) => (TF_ORDER[a] || 9) - (TF_ORDER[b] || 9)
  );
  const triggers = [];
  const matchedStocks = [];
  const nowIso = nowOffsetISO();
  const source = payload.source === 'post_close' ? 'post_close' : 'live';
  const benchDayDatesByMarketPromise = new Map();
  const getBenchDayDates = (mkt) => {
    const key = String(mkt || 'CN').toUpperCase();
    if (!benchDayDatesByMarketPromise.has(key)) {
      benchDayDatesByMarketPromise.set(
        key,
        resolveMarketBenchmarkDailyDates(key, fetchKlines, deps).catch(() => [])
      );
    }
    return benchDayDatesByMarketPromise.get(key);
  };

  await mapWithConcurrency(pool, SCAN_CONCURRENCY, async (stock) => {
    const barsByTf = new Map();
    const evalCtxByTf = new Map();
    let stockDayDates = [];
    for (const tf of distinctTimeframes) {
      try {
        const rawBars = await fetchKlines(stock.secid, stock.marketKind, tf, tf === 'day' || tf === 'week' ? 160 : 120, {});
        let normBars = normalizeBars(rawBars);
        if (tf === 'day') {
          stockDayDates = extractVerifiedDailyDates(normBars);
        }
        let contextDayDates = null;
        if (tf === 'week' && barMode === 'close' && normBars.some((b) => !b.periodEndDate && !b.endDate)) {
          const benchDates = await getBenchDayDates(stock.marketKind);
          contextDayDates = mergeUniqueSortedDates(stockDayDates, benchDates);
        }
        if (barMode === 'close') {
          normBars = stripUnclosedBarsForCloseMode(normBars, tf, stock.marketKind, deps.now, contextDayDates);
        }
        barsByTf.set(tf, normBars);
      } catch {
        barsByTf.set(tf, []);
      }
      evalCtxByTf.set(tf, {
        technicalEngine: deps.technicalEngine,
        strategyEngine: deps.strategyEngine,
      });
    }

    const perSelectionHits = [];
    for (const sel of selections) {
      const bars = barsByTf.get(sel.timeframe) || [];
      if (bars.length < 5) continue;
      const res = evaluateSingleSignalOnCausalSlice(sel.signalId, bars, evalCtxByTf.get(sel.timeframe));
      if (res.matched) {
        const lastBar = bars[bars.length - 1];
        const prevBar = bars.length >= 2 ? bars[bars.length - 2] : lastBar;
        const pct = prevBar && prevBar.close > 0 ? round2(((lastBar.close - prevBar.close) / prevBar.close) * 100) : null;
        const meta = catalogById.get(sel.signalId);
        perSelectionHits.push({
          signalId: sel.signalId,
          signalLabel: meta?.label || sel.signalId,
          timeframe: sel.timeframe,
          barTime: lastBar.date,
          triggerPrice: round2(lastBar.close),
          triggerPct: pct,
          methodCardIds: meta?.methodCardIds || [],
          reason: res.reason || meta?.logicHint || '',
        });
      }
    }

    const stockMatched = combineMode === 'AND' ? perSelectionHits.length === selections.length : perSelectionHits.length > 0;
    if (!stockMatched) return;

    matchedStocks.push({
      secid: stock.secid,
      code: stock.code,
      name: stock.name,
      market: stock.marketKind,
      matchedSignals: perSelectionHits,
    });

    for (const hit of perSelectionHits) {
      triggers.push({
        triggeredAt: nowIso,
        barTime: hit.barTime,
        date: hit.barTime.slice(0, 10),
        market: stock.marketKind,
        secid: stock.secid,
        code: stock.code,
        name: stock.name,
        signalId: hit.signalId,
        signalLabel: hit.signalLabel,
        timeframe: hit.timeframe,
        barMode,
        triggerPrice: hit.triggerPrice,
        triggerPct: hit.triggerPct,
        methodCardIds: hit.methodCardIds,
        read: false,
        source,
        taskId: payload.taskId || null,
        note: hit.reason || '',
      });
    }
  });

  let streamAppendResult = { appendedCount: 0, skippedDuplicateCount: 0, items: [] };
  if (payload.recordToStream !== false && triggers.length > 0) {
    streamAppendResult = appendAlertTriggers(triggers, {
      workspaceId,
      jsonlPath: deps.jsonlPath,
      sqlitePath: deps.sqlitePath,
    });
  }

  const out = {
    ok: true,
    scannedAt: nowIso,
    cacheHit: false,
    cacheTtlMs: SCAN_CACHE_TTL_MS,
    hasIntraday,
    intradayPoolCap: hasIntraday ? INTRADAY_POOL_CAP : null,
    originalPoolCount,
    scannedPoolCount: pool.length,
    cappedPool,
    combineMode,
    barMode,
    matchedStockCount: matchedStocks.length,
    triggerCount: triggers.length,
    appendedCount: streamAppendResult.appendedCount,
    matchedStocks,
    triggers: streamAppendResult.items.length > 0 ? streamAppendResult.items : triggers.map(normalizeAlertRecord),
  };

  scanResultCache.set(cacheKey, { ts: Date.now(), value: out });
  return out;
}

// ============================================================================
// 6. 历史预警回放引擎（严格无未来函数 + 事后回验收益联动）
// ============================================================================

const TF_ORDER = { '15m': 1, '60m': 2, day: 3, week: 4 };

function getMarketTimeZone(marketKind) {
  const mkt = String(marketKind || 'CN').toUpperCase();
  if (mkt === 'US') return 'America/New_York';
  if (mkt === 'HK') return 'Asia/Hong_Kong';
  return 'Asia/Shanghai';
}

function getMarketCloseCutoffHhmm(marketKind) {
  const mkt = String(marketKind || 'CN').toUpperCase();
  if (mkt === 'US') return '16:05';
  if (mkt === 'HK') return '16:10';
  return '15:05';
}

function getMarketClock(marketKind, nowInput = null) {
  const dt =
    nowInput instanceof Date
      ? nowInput
      : typeof nowInput === 'number' || typeof nowInput === 'string'
      ? new Date(nowInput)
      : new Date();
  const safeDt = Number.isNaN(dt.getTime()) ? new Date() : dt;
  const tz = getMarketTimeZone(marketKind);
  try {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    const parts = fmt.formatToParts(safeDt);
    const get = (type) => parts.find((p) => p.type === type)?.value || '00';
    const hour = get('hour') === '24' ? '00' : get('hour');
    const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
    const hhmm = `${hour}:${get('minute')}`;
    return {
      dateStr,
      hhmm,
      isClosedToday: hhmm >= getMarketCloseCutoffHhmm(marketKind),
    };
  } catch {
    const iso = safeDt.toISOString();
    const hhmm = iso.slice(11, 16);
    return {
      dateStr: iso.slice(0, 10),
      hhmm,
      isClosedToday: hhmm >= getMarketCloseCutoffHhmm(marketKind),
    };
  }
}

function getPreviousWeekday(dateStr) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  do {
    dt.setUTCDate(dt.getUTCDate() - 1);
  } while (dt.getUTCDay() === 0 || dt.getUTCDay() === 6);
  return dt.toISOString().slice(0, 10);
}

function getWeekTradingPeriodStart(dateStr) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  const deltaToMon = day === 0 ? -6 : 1 - day;
  dt.setUTCDate(dt.getUTCDate() + deltaToMon);
  return dt.toISOString().slice(0, 10);
}

function getWeekTradingPeriodEnd(dateStr) {
  if (!isValidCalendarDate(dateStr)) return null;
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  const deltaToFri = day === 0 ? -2 : 5 - day;
  dt.setUTCDate(dt.getUTCDate() + deltaToFri);
  return dt.toISOString().slice(0, 10);
}

function extractVerifiedDailyDates(rawDayBars) {
  if (!Array.isArray(rawDayBars) || rawDayBars.length === 0) return [];
  const dates = [
    ...new Set(
      rawDayBars
        .map((b) => String(typeof b === 'string' ? b : b?.date || '').slice(0, 10))
        .filter((d) => isValidCalendarDate(d))
    ),
  ].sort();
  if (dates.length < 2) return [];
  for (let i = 1; i < dates.length; i++) {
    const dtPrev = Date.parse(`${dates[i - 1]}T00:00:00Z`);
    const dtCurr = Date.parse(`${dates[i]}T00:00:00Z`);
    const diffDays = (dtCurr - dtPrev) / 86400000;
    if (diffDays >= 1 && diffDays <= 4) {
      return dates;
    }
  }
  return [];
}

function mergeUniqueSortedDates(a, b) {
  const s = new Set();
  if (Array.isArray(a)) {
    for (const d of a) {
      if (isValidCalendarDate(d)) s.add(d);
    }
  }
  if (Array.isArray(b)) {
    for (const d of b) {
      if (isValidCalendarDate(d)) s.add(d);
    }
  }
  return [...s].sort();
}

function getMarketBenchmarkSecid(marketKind) {
  const mkt = String(marketKind || 'CN').toUpperCase();
  if (mkt === 'US') return '107.SPY';
  if (mkt === 'HK') return '116.00700';
  return '1.000001';
}

async function resolveMarketBenchmarkDailyDates(marketKind, fetchKlines, deps = {}) {
  const mkt = String(marketKind || 'CN').toUpperCase();
  if (deps?.marketCalendarDates) {
    const rawList = Array.isArray(deps.marketCalendarDates)
      ? deps.marketCalendarDates
      : deps.marketCalendarDates[mkt];
    const verified = extractVerifiedDailyDates(rawList);
    if (verified.length > 0) return verified;
  }
  if (typeof fetchKlines !== 'function') return [];
  try {
    const benchBars = await fetchKlines(getMarketBenchmarkSecid(mkt), mkt, 'day', 250, {});
    return extractVerifiedDailyDates(benchBars);
  } catch {
    return [];
  }
}

function resolveWeekBarTradingEnd(bar, contextDayDates = null, opts = {}) {
  const bdDate = String(bar?.date || '').slice(0, 10);
  if (!isValidCalendarDate(bdDate)) return null;
  const rawPe = String(bar?.periodEndDate || bar?.endDate || '').trim().slice(0, 10);
  if (isValidCalendarDate(rawPe) && rawPe >= bdDate) {
    return rawPe;
  }
  const weekFri = getWeekTradingPeriodEnd(bdDate);
  const weekMon = getWeekTradingPeriodStart(bdDate);
  if (contextDayDates && weekMon && weekFri) {
    const dayList = Array.isArray(contextDayDates)
      ? contextDayDates
      : contextDayDates instanceof Set
      ? [...contextDayDates].sort()
      : [];
    if (dayList.length > 0) {
      const inWeek = [];
      let hasDateAfterWeek = false;
      for (const d of dayList) {
        if (!isValidCalendarDate(d)) continue;
        if (d > weekFri) {
          hasDateAfterWeek = true;
        } else if (d >= weekMon && d <= weekFri) {
          inWeek.push(d);
        }
      }
      if (inWeek.length > 0) {
        const lastInWeek = inWeek[inWeek.length - 1];
        if (lastInWeek === weekFri) return weekFri;
        const refDate = isValidCalendarDate(opts?.referenceDate) ? opts.referenceDate : null;
        if (hasDateAfterWeek || (refDate && refDate >= weekFri)) {
          return lastInWeek >= bdDate ? lastInWeek : bdDate;
        }
      }
    }
  }
  return weekFri;
}

function stripUnclosedBarsForCloseMode(bars, tf, marketKind = 'CN', nowInput = null, contextDayDates = null) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const normTf = normalizeTimeframe(tf);
  const clock = getMarketClock(marketKind, nowInput);
  return bars.filter((b) => {
    if (!b || b.isPartial === true) return false;
    const rawDate = String(b.date || '').trim();
    const bdDate = rawDate.slice(0, 10);
    if (!isValidCalendarDate(bdDate)) return false;
    if (normTf === 'day') {
      return bdDate < clock.dateStr || (bdDate === clock.dateStr && clock.isClosedToday);
    }
    if (normTf === 'week') {
      const wkEnd = resolveWeekBarTradingEnd(b, contextDayDates, { referenceDate: clock.dateStr });
      if (!wkEnd) return false;
      return wkEnd < clock.dateStr || (wkEnd === clock.dateStr && clock.isClosedToday);
    }
    if (bdDate > clock.dateStr) return false;
    if (bdDate < clock.dateStr) return true;
    if (clock.isClosedToday) return true;
    const norm = rawDate.replace('T', ' ');
    if (norm.length >= 16) {
      const hhmm = norm.slice(11, 16);
      if (/^\d{2}:\d{2}$/.test(hhmm)) {
        return hhmm <= clock.hhmm;
      }
    }
    return false;
  });
}

function isAtOrAfterMarketClose(cutoffFullTime, marketKind) {
  const norm = String(cutoffFullTime || '').trim().replace('T', ' ');
  if (norm.length < 16) return false;
  const hhmm = norm.slice(11, 16);
  if (!/^\d{2}:\d{2}$/.test(hhmm)) return false;
  const mkt = String(marketKind || 'CN').toUpperCase();
  const closeHhmm = mkt === 'US' || mkt === 'HK' ? '16:00' : '15:00';
  return hhmm >= closeHhmm;
}

function normalizeBarTimeKey(rawDate) {
  const s = String(rawDate || '').trim().replace(/\//g, '-').replace('T', ' ');
  if (s.length === 10) return `${s} 00:00:00`;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(s)) return `${s}:00`;
  return s.slice(0, 19);
}

function clipBarsCausal(
  bars,
  cutoffDateStr,
  targetTimeframe,
  isPrimaryMinute,
  cutoffFullTime,
  marketKind = 'CN',
  contextDayDates = null,
  weekResolveOpts = null
) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const targetTf = normalizeTimeframe(targetTimeframe);
  const closedToday = isPrimaryMinute ? isAtOrAfterMarketClose(cutoffFullTime, marketKind) : true;

  if (targetTf === 'week') {
    const refDate = weekResolveOpts?.referenceDate || cutoffDateStr;
    return bars.filter((b) => {
      if (!b || b.isPartial === true) return false;
      const wkEnd = resolveWeekBarTradingEnd(b, contextDayDates, { referenceDate: refDate });
      if (!wkEnd) return false;
      return closedToday ? wkEnd <= cutoffDateStr : wkEnd < cutoffDateStr;
    });
  }

  if (targetTf === 'day') {
    return bars.filter((b) => {
      const bdDate = String(b?.date || '').slice(0, 10);
      if (!isValidCalendarDate(bdDate)) return false;
      return closedToday ? bdDate <= cutoffDateStr : bdDate < cutoffDateStr;
    });
  }

  if (isPrimaryMinute && cutoffFullTime) {
    const cutoffKey = normalizeBarTimeKey(cutoffFullTime);
    return bars.filter((b) => {
      const bd = String(b?.date || '').trim();
      if (bd.length > 10) {
        return normalizeBarTimeKey(bd) <= cutoffKey;
      }
      return bd.slice(0, 10) < cutoffDateStr;
    });
  }

  return bars.filter((b) => String(b?.date || '').slice(0, 10) <= cutoffDateStr);
}

function listHunterDiscoveryDates(startDate, endDate, hunterDays = 10, options = {}) {
  const out = [endDate];
  const seen = new Set(out);
  if (options?.includePriorWeekday) {
    const prior = getPreviousWeekday(startDate);
    if (prior && !seen.has(prior)) {
      seen.add(prior);
      out.push(prior);
    }
  }
  if (startDate === endDate) return out;
  const weekdays = [];
  const [sy, sm, sd] = startDate.split('-').map(Number);
  const [ey, em, ed] = endDate.split('-').map(Number);
  const cur = new Date(Date.UTC(sy, sm - 1, sd));
  const endDt = new Date(Date.UTC(ey, em - 1, ed));
  while (cur <= endDt) {
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      weekdays.push(cur.toISOString().slice(0, 10));
    }
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  const cleanDays = Math.max(1, Number(hunterDays) || 10);
  const step = cleanDays <= 3 ? 1 : Math.max(1, Math.min(5, Math.floor(cleanDays / 2)));
  for (let i = weekdays.length - 1; i >= 0; i -= step) {
    const d = weekdays[i];
    if (!seen.has(d)) {
      seen.add(d);
      out.push(d);
    }
  }
  if (!seen.has(startDate)) {
    seen.add(startDate);
    out.push(startDate);
  }
  return out;
}

async function replaySignalMatrix(payload = {}, deps = {}) {
  const selections = normalizeSelections(payload.selections);
  if (selections.length === 0) {
    throw Object.assign(new Error('请至少选择 1 个「信号 × 周期」组合条件'), { statusCode: 400 });
  }

  const startDate = String(payload.startDate || '').trim();
  const endDate = String(payload.endDate || '').trim();
  if (!isValidCalendarDate(startDate) || !isValidCalendarDate(endDate)) {
    throw Object.assign(new Error('startDate 与 endDate 必须为有效的 YYYY-MM-DD 日历日期'), { statusCode: 400 });
  }
  if (startDate > endDate) {
    throw Object.assign(new Error('回放起始日期 startDate 不能晚于结束日期 endDate'), { statusCode: 400 });
  }

  const combineMode = String(payload.combineMode || 'OR').toUpperCase() === 'AND' ? 'AND' : 'OR';
  const barMode = payload.barMode === 'realtime' ? 'realtime' : 'close';
  const workspaceId = optsWorkspace(payload, deps);
  const catalog = getWhiteBoxSignalCatalog({ ...deps, workspaceId });
  const catalogById = new Map(catalog.map((c) => [c.signalId, c]));

  const hasIntraday = selections.some((s) => INTRADAY_TIMEFRAMES.has(s.timeframe));
  const poolScope = normalizePoolScope(payload.poolScope);
  const marketFilter = payload.market && String(payload.market).toUpperCase() !== 'ALL' ? String(payload.market).toUpperCase() : null;
  const hunterDays = Number(payload.hunterDays) > 0 ? Math.trunc(Number(payload.hunterDays)) : 10;
  const customOverride = Array.isArray(payload.secids) && payload.secids.length > 0 && (poolScope === 'custom' || payload.poolScope === undefined);
  const usesHunterPool = !customOverride && (poolScope === 'hunter' || poolScope === 'watchlist_and_hunter');

  const hunterSnapshotByDatePromise = new Map();
  const getHunterSnapshotAtDate = (dateStr) => {
    const key = String(dateStr || '').slice(0, 10);
    if (!hunterSnapshotByDatePromise.has(key)) {
      hunterSnapshotByDatePromise.set(
        key,
        (async () => {
          const rows = await fetchHunterRowsForDate(
            { ...payload, market: marketFilter || 'ALL', hunterDays },
            { ...deps, workspaceId },
            key
          );
          const secids = new Set();
          const eligibleRows = [];
          for (const row of rows) {
            const secid = typeof row === 'string' ? row.trim() : String(row?.secid || '').trim();
            if (!secid) continue;
            const meta = inferMarketMetaFromSecid(secid);
            const rawMkt = typeof row === 'object' ? row.marketKind || row.market : '';
            const mkt = String(rawMkt || (/\.US$/i.test(secid) ? 'US' : meta.marketKind) || 'CN').toUpperCase();
            if (marketFilter && mkt !== marketFilter) continue;
            if (!isHunterRowEligibleAtDate(row, key)) continue;
            secids.add(secid);
            eligibleRows.push(row);
          }
          return { secids, rows: eligibleRows };
        })().catch(() => ({ secids: new Set(), rows: [] }))
      );
    }
    return hunterSnapshotByDatePromise.get(key);
  };

  const distinctTimeframes = [...new Set(selections.map((s) => s.timeframe))].sort(
    (a, b) => (TF_ORDER[a] || 9) - (TF_ORDER[b] || 9)
  );
  const primaryTf = distinctTimeframes[0];
  const primaryIsMinute = INTRADAY_TIMEFRAMES.has(primaryTf);

  const rawPool = await resolvePoolItems(
    { ...payload, asOfDate: endDate },
    {
      ...deps,
      workspaceId,
      ...(usesHunterPool ? { _getHunterRowsForDate: (d) => getHunterSnapshotAtDate(d || endDate).then((s) => s.rows) } : {}),
    }
  );
  if (usesHunterPool) {
    const seenSecids = new Set(rawPool.map((x) => x.secid));
    const discoveryDates = listHunterDiscoveryDates(startDate, endDate, hunterDays, {
      includePriorWeekday: primaryIsMinute,
    });
    for (const d of discoveryDates) {
      if (d === endDate) continue;
      const snap = await getHunterSnapshotAtDate(d);
      for (const item of snap.rows) {
        const secid = typeof item === 'string' ? item.trim() : String(item?.secid || '').trim();
        if (!secid || seenSecids.has(secid)) continue;
        const meta = inferMarketMetaFromSecid(secid);
        const rawMkt = typeof item === 'object' ? item.marketKind || item.market : '';
        const mkt = String(rawMkt || (/\.US$/i.test(secid) ? 'US' : meta.marketKind) || 'CN').toUpperCase();
        if (marketFilter && mkt !== marketFilter) continue;
        seenSecids.add(secid);
        rawPool.push({
          secid,
          code: (typeof item === 'object' && item.code) || meta.code || secid.split('.').slice(1).join('.'),
          name: (typeof item === 'object' && item.name) || meta.name || meta.code || secid,
          marketKind: mkt,
          source: 'hunter',
          inWatchlist: false,
          inHunter: true,
          inCustom: false,
          hitDates: [],
        });
      }
    }
  }

  const originalPoolCount = rawPool.length;
  const effectiveCap = hasIntraday
    ? Math.min(INTRADAY_POOL_CAP, Number(payload.limitStocks) > 0 ? Math.trunc(Number(payload.limitStocks)) : INTRADAY_POOL_CAP)
    : Number(payload.limitStocks) > 0
    ? Math.trunc(Number(payload.limitStocks))
    : rawPool.length;
  const cappedPool = hasIntraday && originalPoolCount > INTRADAY_POOL_CAP;
  const pool = rawPool.slice(0, effectiveCap);

  const watchlistService = deps.watchlistService || loadWatchlistService();
  const fetchKlines = deps.fetchMultiTimeframeKlines || watchlistService?.fetchMultiTimeframeKlines;
  if (typeof fetchKlines !== 'function') {
    throw new Error('行情K线拉取服务暂不可用');
  }

  const benchDayDatesByMarketPromise = new Map();
  const getBenchDayDates = (mkt) => {
    const key = String(mkt || 'CN').toUpperCase();
    if (!benchDayDatesByMarketPromise.has(key)) {
      benchDayDatesByMarketPromise.set(
        key,
        resolveMarketBenchmarkDailyDates(key, fetchKlines, deps).catch(() => [])
      );
    }
    return benchDayDatesByMarketPromise.get(key);
  };

  const rawTriggers = [];

  await mapWithConcurrency(pool, SCAN_CONCURRENCY, async (stock) => {
    const barsByTf = new Map();
    let stockDayDates = [];
    let hasFetchedStockDay = false;
    let weekContextDayDates = null;

    for (const tf of distinctTimeframes) {
      try {
        const limit = tf === 'day' ? 500 : tf === 'week' ? 200 : 320;
        const rawBars = await fetchKlines(stock.secid, stock.marketKind, tf, limit, {
          asOfDate: endDate,
          replayOnly: true,
        });
        const normalized = normalizeBars(rawBars);
        if (tf === 'day') {
          hasFetchedStockDay = true;
          stockDayDates = extractVerifiedDailyDates(normalized);
        }
        if (tf === 'week' && normalized.some((b) => !b.periodEndDate && !b.endDate)) {
          if (!hasFetchedStockDay) {
            hasFetchedStockDay = true;
            try {
              const dayBarsForWeek = await fetchKlines(stock.secid, stock.marketKind, 'day', 500, {
                asOfDate: endDate,
                replayOnly: true,
              });
              stockDayDates = extractVerifiedDailyDates(normalizeBars(dayBarsForWeek));
            } catch {
              stockDayDates = [];
            }
          }
          const benchDates = await getBenchDayDates(stock.marketKind);
          weekContextDayDates = mergeUniqueSortedDates(stockDayDates, benchDates);
        }
        // 严格截断至 endDate（week 周期同时剔除未收盘周线；close 模式剔除未收盘 K 线），绝不读取 endDate 之后的K线
        let clipped = normalized.filter((b) => {
          if (barMode === 'close' && b.isPartial === true) return false;
          const bdDate = b.date.slice(0, 10);
          if (bdDate > endDate) return false;
          if (tf === 'week') {
            if (b.isPartial === true) return false;
            const wkEnd = resolveWeekBarTradingEnd(b, weekContextDayDates, { referenceDate: endDate });
            return Boolean(wkEnd && wkEnd <= endDate);
          }
          return true;
        });
        if (barMode === 'close') {
          clipped = stripUnclosedBarsForCloseMode(clipped, tf, stock.marketKind, deps.now, weekContextDayDates);
        }
        barsByTf.set(tf, clipped);
      } catch {
        barsByTf.set(tf, []);
      }
    }

    const primaryBars = barsByTf.get(primaryTf) || [];
    if (primaryBars.length < 6) return;

    const requiresPerDateHunterCheck = usesHunterPool && !stock.inWatchlist && !stock.inCustom && stock.inHunter;

    for (let i = 5; i < primaryBars.length; i++) {
      const bar = primaryBars[i];
      const barDate = bar.date.slice(0, 10);
      const triggerDate =
        primaryTf === 'week'
          ? resolveWeekBarTradingEnd(bar, weekContextDayDates, { referenceDate: endDate }) || barDate
          : barDate;
      if (triggerDate < startDate || triggerDate > endDate) continue;

      const sliceCtxByTf = new Map();
      const matchedThisBar = [];

      for (const sel of selections) {
        let causalSlice;
        if (sel.timeframe === primaryTf) {
          causalSlice = primaryBars.slice(0, i + 1);
        } else {
          causalSlice = clipBarsCausal(
            barsByTf.get(sel.timeframe) || [],
            triggerDate,
            sel.timeframe,
            primaryIsMinute,
            bar.date,
            stock.marketKind,
            sel.timeframe === 'week' ? weekContextDayDates : null,
            sel.timeframe === 'week' ? { referenceDate: endDate } : null
          );
        }
        if (causalSlice.length < 5) continue;
        if (!sliceCtxByTf.has(sel.timeframe)) {
          sliceCtxByTf.set(sel.timeframe, {
            technicalEngine: deps.technicalEngine,
            strategyEngine: deps.strategyEngine,
          });
        }
        const evalRes = evaluateSingleSignalOnCausalSlice(
          sel.signalId,
          causalSlice,
          sliceCtxByTf.get(sel.timeframe)
        );
        if (evalRes.matched) {
          matchedThisBar.push({
            selection: sel,
            reason: evalRes.reason || '',
          });
        }
      }

      const barMatched =
        combineMode === 'AND' ? matchedThisBar.length === selections.length : matchedThisBar.length > 0;
      if (!barMatched) continue;

      if (requiresPerDateHunterCheck) {
        const qualAsOfDate =
          primaryIsMinute && !isAtOrAfterMarketClose(bar.date, stock.marketKind)
            ? getPreviousWeekday(barDate)
            : triggerDate;
        if (!qualAsOfDate) continue;
        const snap = await getHunterSnapshotAtDate(qualAsOfDate);
        if (!snap.secids.has(stock.secid)) continue;
      }

      const prevBar = primaryBars[i - 1];
      const baseRefPrice = prevBar && prevBar.close > 0 ? prevBar.close : bar.open;
      const triggerPct = baseRefPrice > 0 ? round2(((bar.close - baseRefPrice) / baseRefPrice) * 100) : null;
      const sameDayHighPct = baseRefPrice > 0 ? round2(((bar.high - baseRefPrice) / baseRefPrice) * 100) : null;
      const effectiveBarTime = primaryTf === 'week' ? triggerDate : bar.date;

      for (const hit of matchedThisBar) {
        const meta = catalogById.get(hit.selection.signalId);
        rawTriggers.push({
          id: `rpl_${crypto
            .createHash('sha1')
            .update(`${stock.secid}:${hit.selection.signalId}:${hit.selection.timeframe}:${effectiveBarTime}`)
            .digest('hex')
            .slice(0, 14)}`,
          triggeredAt: effectiveBarTime.length > 10 ? `${effectiveBarTime.replace(' ', 'T')}:00+08:00` : `${triggerDate}T15:00:00+08:00`,
          date: triggerDate,
          barTime: effectiveBarTime,
          market: stock.marketKind,
          secid: stock.secid,
          code: stock.code,
          name: stock.name,
          signalId: hit.selection.signalId,
          signalLabel: meta?.label || hit.selection.signalId,
          timeframe: hit.selection.timeframe,
          barMode,
          triggerPrice: round2(bar.close),
          triggerPct,
          sameDayHighPct,
          methodCardIds: meta?.methodCardIds || [],
          source: 'replay',
          note: hit.reason || meta?.logicHint || '',
        });
      }
    }
  });

  // 按触发日期分组调用事后回验引擎
  const fwdEngine = deps.forwardReturnEngine || loadForwardReturnEngine();
  const computeForwardReturns =
    typeof deps.computeForwardReturns === 'function'
      ? deps.computeForwardReturns
      : typeof fwdEngine?.computeForwardReturns === 'function'
      ? fwdEngine.computeForwardReturns
      : null;

  const triggersByDate = new Map();
  for (const t of rawTriggers) {
    if (!triggersByDate.has(t.date)) triggersByDate.set(t.date, []);
    triggersByDate.get(t.date).push(t);
  }

  const forwardResultsByDateSecid = new Map();
  if (computeForwardReturns) {
    for (const [dateKey, dateTriggers] of triggersByDate.entries()) {
      const uniqueItems = [];
      const seenSecids = new Set();
      for (const t of dateTriggers) {
        if (seenSecids.has(t.secid)) continue;
        seenSecids.add(t.secid);
        uniqueItems.push({
          secid: t.secid,
          market: t.market,
          baseClose: t.triggerPrice,
        });
      }
      try {
        const res = await computeForwardReturns({
          asOfDate: dateKey,
          horizons: [1, 3, 5, 10],
          items: uniqueItems,
        });
        const resultMap = res?.results || res || {};
        forwardResultsByDateSecid.set(dateKey, resultMap);
      } catch {
        forwardResultsByDateSecid.set(dateKey, {});
      }
    }
  }

  const enrichedItems = rawTriggers.map((t) => {
    const fwdMap = forwardResultsByDateSecid.get(t.date) || {};
    const fwd = fwdMap[t.secid] || null;
    const forwardReturn = fwd
      ? {
          asOfClose: fwd.asOfClose ?? t.triggerPrice ?? null,
          next1ClosePct: fwd.next1ClosePct ?? null,
          next1HighPct: fwd.next1HighPct ?? null,
          next3ClosePct: fwd.next3ClosePct ?? null,
          next3HighPct: fwd.next3HighPct ?? null,
          next5ClosePct: fwd.next5ClosePct ?? null,
          next5HighPct: fwd.next5HighPct ?? null,
          next10ClosePct: fwd.next10ClosePct ?? null,
          next10HighPct: fwd.next10HighPct ?? null,
          actualTradingDays: fwd.actualTradingDays ?? 0,
          dataSource: fwd.dataSource || 'local_cache',
          status: fwd.status || 'ok',
          statusReason: fwd.statusReason ?? null,
        }
      : {
          asOfClose: t.triggerPrice ?? null,
          next1ClosePct: null,
          next1HighPct: null,
          next3ClosePct: null,
          next3HighPct: null,
          next5ClosePct: null,
          next5HighPct: null,
          next10ClosePct: null,
          next10HighPct: null,
          actualTradingDays: 0,
          dataSource: 'unavailable',
          status: 'no_data',
          statusReason: '事后回验数据暂缺',
        };
    return {
      ...t,
      forwardReturn,
    };
  });

  enrichedItems.sort((a, b) => String(b.barTime).localeCompare(String(a.barTime)) || String(a.secid).localeCompare(String(b.secid)));

  const validNext1 = enrichedItems.map((x) => x.forwardReturn?.next1ClosePct).filter((v) => v != null && Number.isFinite(v));
  const validNext5 = enrichedItems.map((x) => x.forwardReturn?.next5ClosePct).filter((v) => v != null && Number.isFinite(v));

  return {
    ok: true,
    startDate,
    endDate,
    combineMode,
    barMode,
    hasIntraday,
    intradayPoolCap: hasIntraday ? INTRADAY_POOL_CAP : null,
    originalPoolCount,
    scannedPoolCount: pool.length,
    cappedPool,
    totalTriggers: enrichedItems.length,
    uniqueStocks: new Set(enrichedItems.map((x) => x.secid)).size,
    summary: {
      validNext1Count: validNext1.length,
      validNext5Count: validNext5.length,
      avgNext1ClosePct: validNext1.length ? round2(avg(validNext1)) : null,
      avgNext5ClosePct: validNext5.length ? round2(avg(validNext5)) : null,
      winRateNext1Pct: validNext1.length
        ? round2((validNext1.filter((v) => v > 0).length / validNext1.length) * 100)
        : null,
      winRateNext5Pct: validNext5.length
        ? round2((validNext5.filter((v) => v > 0).length / validNext5.length) * 100)
        : null,
    },
    items: enrichedItems,
  };
}

async function runScheduledSignalTasks(scheduleType = 'realtime', opts = {}) {
  const cfgPath = getSignalConfigPath(opts, false);
  const store = listSignalTasks(opts);
  const tasks = (store.tasks || []).filter((t) => t && t.enabled !== false && t.schedule === scheduleType);
  if (tasks.length === 0) {
    return { ok: true, schedule: scheduleType, taskCount: 0, totalTriggers: 0, appendedCount: 0 };
  }

  let totalTriggers = 0;
  let appendedCount = 0;
  const taskResults = [];
  const executedUpdates = new Map();

  for (const task of tasks) {
    try {
      const scanRes = await scanSignalMatrix(
        {
          selections: task.selections,
          combineMode: task.combineMode,
          barMode: task.barMode,
          poolScope: task.poolScope,
          market: task.market,
          secids: task.secids,
          taskId: task.id,
          source: scheduleType === 'post_close' ? 'post_close' : 'live',
          recordToStream: true,
          workspaceId: opts.workspaceId,
        },
        opts
      );
      totalTriggers += scanRes.triggerCount || 0;
      appendedCount += scanRes.appendedCount || 0;
      executedUpdates.set(task.id, {
        lastRunAt: nowOffsetISO(),
        lastTriggeredCount: scanRes.triggerCount || 0,
      });
      taskResults.push({ taskId: task.id, ok: true, triggerCount: scanRes.triggerCount || 0 });
    } catch (err) {
      taskResults.push({ taskId: task.id, ok: false, error: err?.message || '扫描失败' });
    }
  }

  if (executedUpdates.size > 0) {
    try {
      const latestStore = listSignalTasks(opts);
      const mergedTasks = (Array.isArray(latestStore.tasks) ? latestStore.tasks : []).map((t) => {
        if (!t || !t.id) return t;
        const upd = executedUpdates.get(t.id);
        if (!upd) return t;
        return {
          ...t,
          lastRunAt: upd.lastRunAt,
          lastTriggeredCount: upd.lastTriggeredCount,
        };
      });
      atomicWriteFileSync(
        cfgPath,
        JSON.stringify({ updatedAt: nowOffsetISO(), tasks: mergedTasks.slice(0, 40) }, null, 2) + '\n',
        'utf8'
      );
    } catch {
      // non-fatal
    }
  }

  return {
    ok: true,
    schedule: scheduleType,
    taskCount: tasks.length,
    totalTriggers,
    appendedCount,
    taskResults,
  };
}

function clearSignalScanCache() {
  scanResultCache.clear();
}

const US_ETF_SECID_PREFIX = new Set([
  'SPY', 'QQQ', 'DIA', 'IWM', 'VTI', 'VOO', 'XLK', 'SMH', 'SOXX',
  'XBI', 'IBB', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP', 'XLU',
  'XLB', 'XLRE', 'XLC', 'GLD', 'TLT', 'HYG', 'ARKK',
]);

function toUsFetchSecid(secidOrTicker) {
  const s = String(secidOrTicker || '').trim();
  if (/^(105|106|107|153)\./.test(s)) return s;
  const clean = s.replace(/\.US$/i, '').toUpperCase();
  const prefix = US_ETF_SECID_PREFIX.has(clean) ? '107' : '105';
  return `${prefix}.${clean}`;
}

async function matchPoolSignals(params = {}, deps = {}) {
  const items = Array.isArray(params.items) ? params.items : [];
  const signalIds = Array.isArray(params.signalIds)
    ? [...new Set(params.signalIds.map((s) => String(s || '').trim()).filter(Boolean))]
    : [];
  if (items.length === 0 || signalIds.length === 0) {
    return items;
  }

  const tf = normalizeTimeframe(params.timeframe || 'day');
  const combineMode = String(params.combineMode || 'OR').toUpperCase() === 'AND' ? 'AND' : 'OR';
  const rawAsOf = String(params.asOfDate || '').trim().slice(0, 10);
  const cleanAsOf = isValidCalendarDate(rawAsOf) ? rawAsOf : null;
  const defaultMarket = params.market ? String(params.market).trim().toUpperCase() : null;

  const catalog = getWhiteBoxSignalCatalog({ ...deps, workspaceId: optsWorkspace(params, deps) });
  const catalogById = new Map(catalog.map((c) => [c.signalId, c]));

  const watchlistService = deps.watchlistService || loadWatchlistService();
  const fetchKlines =
    deps.fetchMultiTimeframeKlines ||
    params.fetchMultiTimeframeKlines ||
    watchlistService?.fetchMultiTimeframeKlines;
  const barsBySecid = params.barsBySecid || deps.barsBySecid || null;
  const barsBySymbol = params.barsBySymbol || deps.barsBySymbol || null;

  const barLimit = tf === 'day' ? 160 : tf === 'week' ? 160 : 120;
  const nowInput = deps.now ?? params.now ?? null;
  const benchDayDatesByMarketPromise = new Map();
  const getBenchDayDates = (mkt) => {
    const key = String(mkt || 'CN').toUpperCase();
    if (!benchDayDatesByMarketPromise.has(key)) {
      benchDayDatesByMarketPromise.set(
        key,
        resolveMarketBenchmarkDailyDates(key, fetchKlines, deps).catch(() => [])
      );
    }
    return benchDayDatesByMarketPromise.get(key);
  };

  const evaluated = await mapWithConcurrency(items, SCAN_CONCURRENCY, async (item) => {
    if (!item || typeof item !== 'object') return null;
    const rawSecid = String(item.secid || item.symbol || '').trim();
    if (!rawSecid) return null;
    const meta = inferMarketMetaFromSecid(rawSecid);
    const isUs =
      /\.US$/i.test(rawSecid) ||
      /^(105|106|107|153)\./.test(rawSecid) ||
      String(item.marketKind || item.market || defaultMarket || '').toUpperCase() === 'US';
    const marketKind = isUs
      ? 'US'
      : String(item.marketKind || item.market || defaultMarket || meta.marketKind || 'CN').toUpperCase();
    const fetchSecid = marketKind === 'US' ? toUsFetchSecid(rawSecid) : rawSecid;
    const codeKey = String(
      item.code || meta.code || rawSecid.replace(/\.US$/i, '').split('.').slice(-1)[0]
    ).toUpperCase();

    let rawBars =
      (barsBySecid &&
        (Array.isArray(barsBySecid[rawSecid])
          ? barsBySecid[rawSecid]
          : Array.isArray(barsBySecid[fetchSecid])
          ? barsBySecid[fetchSecid]
          : Array.isArray(barsBySecid[item.symbol])
          ? barsBySecid[item.symbol]
          : Array.isArray(barsBySecid[codeKey])
          ? barsBySecid[codeKey]
          : null)) ||
      (barsBySymbol &&
        (Array.isArray(barsBySymbol[codeKey])
          ? barsBySymbol[codeKey]
          : Array.isArray(barsBySymbol[item.symbol])
          ? barsBySymbol[item.symbol]
          : Array.isArray(barsBySymbol[rawSecid])
          ? barsBySymbol[rawSecid]
          : null));

    if (!rawBars) {
      if (typeof fetchKlines !== 'function') return null;
      try {
        rawBars = await fetchKlines(
          fetchSecid,
          marketKind,
          tf,
          barLimit,
          cleanAsOf ? { asOfDate: cleanAsOf, replayOnly: Boolean(params.isReplay ?? true) } : {}
        );
      } catch {
        return null;
      }
    }

    const barMode = params.barMode === 'realtime' ? 'realtime' : 'close';
    let bars = normalizeBars(rawBars);
    let weekContextDayDates = null;
    if (tf === 'week' && (barMode === 'close' || cleanAsOf) && bars.some((b) => !b.periodEndDate && !b.endDate)) {
      const benchDates = await getBenchDayDates(marketKind);
      weekContextDayDates = benchDates.length > 0 ? benchDates : null;
    }
    if (barMode === 'close') {
      bars = stripUnclosedBarsForCloseMode(bars, tf, marketKind, nowInput, weekContextDayDates);
    }
    if (cleanAsOf) {
      bars = bars.filter((b) => {
        const bdDate = b.date.slice(0, 10);
        if (bdDate > cleanAsOf) return false;
        if (tf === 'week') {
          if (b.isPartial === true) return false;
          const wkEnd = resolveWeekBarTradingEnd(b, weekContextDayDates, { referenceDate: cleanAsOf });
          return Boolean(wkEnd && wkEnd <= cleanAsOf);
        }
        return true;
      });
    }
    if (bars.length < 5) return null;

    const evalCtx = {
      technicalEngine: deps.technicalEngine,
      strategyEngine: deps.strategyEngine,
    };
    const lastBar = bars[bars.length - 1];
    const matchedList = [];

    for (const sigId of signalIds) {
      const res = evaluateSingleSignalOnCausalSlice(sigId, bars, evalCtx);
      if (res.matched) {
        const sigMeta = catalogById.get(sigId);
        matchedList.push({
          signalId: sigId,
          label: sigMeta?.label || sigId,
          signalLabel: sigMeta?.label || sigId,
          timeframe: tf,
          methodCardIds: [...(sigMeta?.methodCardIds || [])],
          tone: sigMeta?.direction === 'bearish' ? 'crimson' : sigMeta?.direction === 'bullish' ? 'teal' : 'navy',
          reason: res.reason || sigMeta?.logicHint || '',
          barTime: lastBar?.date || null,
        });
      }
    }

    const isHit =
      combineMode === 'AND' ? matchedList.length === signalIds.length : matchedList.length > 0;
    if (!isHit) return null;

    return {
      ...item,
      signals: matchedList,
      matchedSignals: matchedList,
    };
  });

  return evaluated.filter((x) => x && !x.error);
}

module.exports = {
  SUPPORTED_TIMEFRAMES,
  INTRADAY_POOL_CAP,
  SCAN_CACHE_TTL_MS,
  getWhiteBoxSignalCatalog,
  evaluateCloseHigh60Vs20Intersection,
  evaluateSingleSignalOnCausalSlice,
  computeRSI,
  computeCausalIndicators,
  scanSignalMatrix,
  replaySignalMatrix,
  matchPoolSignals,
  appendAlertTriggers,
  queryAlertStream,
  markAlertStreamRead,
  listSignalTasks,
  saveSignalTask,
  runScheduledSignalTasks,
  closeAlertIndexHandles,
  clearSignalScanCache,
};
