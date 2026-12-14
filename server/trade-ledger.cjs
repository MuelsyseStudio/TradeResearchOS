'use strict';

/**
 * P1-1：实盘 / 模拟交易账本与交割单归因引擎
 * 融合 TradeZella + Edgewonk + Journedge + eJournal + A股 trade-journal + ai-mock-trade 精华：
 * - 手动快录 / 券商 CSV 交割单导入 / AI 识别交割单截图一键入账；
 * - A 股精确费率（佣金万2.5最低5元 + 卖出印花税0.05% + 过户费0.001%）& 美股/港股支持；
 * - FIFO 先进先出精确盈亏配对 + 盘中「做T」自动识别配对；
 * - 持仓实时盈亏 + 同方向多标签集中度红线校验（源自 ai-mock-trade 五重钳制）；
 * - 卖后 T+1 / T+5 / T+20「卖飞 vs 逃顶」择时审计 + 持仓区间 MFE/MAE 买卖点效率；
 * - Playbook 方法论卡片实盘胜率矩阵 + Edgewonk 风格「坏习惯亏钱榜（Mistake Cost）」；
 * - 为 InteractiveKlineChart 提供精准的 B/S 买卖点箭头与成本/止损线数据。
 */

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { invokeModel, parseJsonFromModelOutput } = require('./ai-provider.cjs');
const { getDailySeriesForQuery } = require('./judgment-tracker.cjs');
const { fetchHistoricalSecurityChart } = require('./watchlist-service.cjs');

const { workspaceStateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
function getLedgerFile() {
  return workspaceStateFile('trade-ledger.local.json');
}

const EMOTION_TAGS = [
  '按计划执行',
  'FOMO追高',
  '扛单不止损',
  '过早止盈卖飞',
  '逆势盲目补仓',
  '违背红线/情绪化',
  '试错按纪律止损',
];

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round2OrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function todayISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function inferMarketKind(code) {
  const c = String(code || '').trim().toUpperCase();
  if (/^\d{6}(\.(SH|SZ|BJ))?$/.test(c)) return 'CN';
  if (/^\d{5}(\.HK)?$/.test(c)) return 'HK';
  if (/^[A-Z]{1,6}(\.(US|O|N|NASDAQ|NYSE))?$/.test(c)) return 'US';
  return 'CN';
}

function normalizeCode(code) {
  return String(code || '').trim().toUpperCase().replace(/\.(SH|SZ|BJ|US|HK|O|N)$/i, '');
}

function computeTradeFee(side, price, quantity, marketKind, commissionRate = 0.00025) {
  const amount = Math.abs(Number(price) * Number(quantity));
  if (!Number.isFinite(amount) || amount <= 0) return 0;
  if (marketKind === 'CN') {
    const commission = Math.max(5, amount * commissionRate);
    const stampDuty = side === 'SELL' ? amount * 0.0005 : 0;
    const transferFee = amount * 0.00001;
    return round2(commission + stampDuty + transferFee);
  }
  if (marketKind === 'HK') {
    return round2(Math.max(15, amount * 0.0013));
  }
  // 美股默认零佣或极低平台费
  return round2(Math.max(1, Number(quantity) * 0.005));
}

function loadRawTradeLedger() {
  try {
    const ledgerPath = getLedgerFile();
    if (fs.existsSync(ledgerPath)) {
      const raw = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
      return {
        accountCapital: Number(raw.accountCapital) > 0 ? Number(raw.accountCapital) : 500000,
        commissionRate: Number(raw.commissionRate) > 0 ? Number(raw.commissionRate) : 0.00025,
        maxSinglePct: Number(raw.maxSinglePct) > 0 ? Number(raw.maxSinglePct) : 25,
        maxThemePct: Number(raw.maxThemePct) > 0 ? Number(raw.maxThemePct) : 45,
        updatedAt: raw.updatedAt || null,
        trades: Array.isArray(raw.trades) ? raw.trades : [],
      };
    }
  } catch {
    // fallback
  }
  return {
    accountCapital: 500000,
    commissionRate: 0.00025,
    maxSinglePct: 25,
    maxThemePct: 45,
    updatedAt: null,
    trades: [],
  };
}

function saveRawTradeLedger(data) {
  const next = {
    accountCapital: Number(data.accountCapital) > 0 ? Number(data.accountCapital) : 500000,
    commissionRate: Number(data.commissionRate) > 0 ? Number(data.commissionRate) : 0.00025,
    maxSinglePct: Number(data.maxSinglePct) > 0 ? Number(data.maxSinglePct) : 25,
    maxThemePct: Number(data.maxThemePct) > 0 ? Number(data.maxThemePct) : 45,
    updatedAt: nowOffsetISO(),
    trades: Array.isArray(data.trades) ? data.trades : [],
  };
  atomicWriteFileSync(getLedgerFile(), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function sanitizeTradeInput(raw, defaultCommRate = 0.00025) {
  const code = normalizeCode(raw.code);
  const name = String(raw.name || code).trim();
  const marketKind = ['CN', 'US', 'HK'].includes(raw.marketKind) ? raw.marketKind : inferMarketKind(code);
  const side = String(raw.side || 'BUY').toUpperCase().includes('S') || String(raw.side || '').includes('卖') ? 'SELL' : 'BUY';
  const price = Number(raw.price);
  const quantity = Math.abs(Number(raw.quantity));
  if (!code || !Number.isFinite(price) || price <= 0 || !Number.isFinite(quantity) || quantity <= 0) {
    throw new Error(`交易记录字段非法（代码=${code || '空'} 价格=${raw.price} 数量=${raw.quantity}）`);
  }
  const dateStr = String(raw.date || todayISO()).trim().replace(/\//g, '-').slice(0, 10);
  const timeStr = String(raw.time || (side === 'BUY' ? '10:00' : '14:30')).trim().slice(0, 8);
  const feeNum = Number(raw.fee);
  const fee = Number.isFinite(feeNum) && feeNum >= 0 ? round2(feeNum) : computeTradeFee(side, price, quantity, marketKind, defaultCommRate);
  const stopLossPrice = Number.isFinite(Number(raw.stopLossPrice)) && Number(raw.stopLossPrice) > 0 ? round2(raw.stopLossPrice) : null;
  const targetPrice = Number.isFinite(Number(raw.targetPrice)) && Number(raw.targetPrice) > 0 ? round2(raw.targetPrice) : null;

  const cardIds = Array.isArray(raw.cardIds)
    ? raw.cardIds.map((c) => String(c).replace(/[^\d]/g, '').padStart(3, '0')).filter((c) => c.length === 3)
    : String(raw.cardIds || '')
        .split(/[,，/\s]+/)
        .map((c) => c.replace(/[^\d]/g, ''))
        .filter(Boolean)
        .map((c) => c.padStart(3, '0'));

  const themes = Array.isArray(raw.themes)
    ? raw.themes.map((t) => String(t).trim()).filter(Boolean)
    : String(raw.themes || raw.direction || '')
        .split(/[,，/、\s]+/)
        .map((t) => t.trim())
        .filter(Boolean);

  return {
    id: String(raw.id || `tr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`),
    ...(/^(?:broker|batch):[a-f0-9]{64}$/.test(raw.csvImportKey) ? {
      csvImportKey: raw.csvImportKey,
      csvScope: /^[a-f0-9]{64}$/.test(raw.csvScope) ? raw.csvScope : null,
      csvTimeMissing: raw.csvTimeMissing === true,
    } : {}),
    accountType: raw.accountType === 'sim' ? 'sim' : 'real',
    date: dateStr,
    time: timeStr,
    timeUnverified: raw.csvTimeMissing === true || raw.timeUnverified === true || !/^([01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(String(raw.time || '').trim()),
    code,
    name,
    marketKind,
    currency: marketKind === 'US' ? 'USD' : marketKind === 'HK' ? 'HKD' : 'CNY',
    side,
    price,
    quantity,
    fee,
    stopLossPrice,
    targetPrice,
    cardIds: [...new Set(cardIds)],
    themes: [...new Set(themes)],
    emotionTag: String(raw.emotionTag || '按计划执行').trim(),
    planScore: Number.isFinite(Number(raw.planScore)) ? Math.max(1, Math.min(10, Number(raw.planScore))) : 8,
    note: String(raw.note || '').trim(),
    createdAt: raw.createdAt || nowOffsetISO(),
  };
}

function importDigest(parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function fillSignature(t) {
  return JSON.stringify([t.accountType || 'real', t.marketKind || inferMarketKind(t.code),
    normalizeCode(t.code), t.date, t.side, Number(t.price), Number(t.quantity)]);
}

function csvImportIndex(trades) {
  const keys = new Set(), fills = new Map();
  function remember(t) {
    if (t.csvImportKey) keys.add(t.csvImportKey);
    const signature = fillSignature(t);
    if (!fills.has(signature)) fills.set(signature, []);
    fills.get(signature).push(t);
  }
  for (const trade of trades) remember(trade);
  function classify(t) {
    if (!t.csvImportKey) return 'new';
    if (keys.has(t.csvImportKey)) return 'duplicate';
    const similar = fills.get(fillSignature(t)) || [];
    const timeOf = (value) => {
      const normalized = String(value || '').replace(/^(\d):/, '0$1:');
      return /^\d{2}:\d{2}$/.test(normalized) ? normalized + ':00' : normalized;
    };
    const suspect = similar.some((old) => {
      if (t.csvScope && old.csvScope && t.csvScope !== old.csvScope) return false;
      if (t.csvImportKey.startsWith('broker:') && old.csvImportKey?.startsWith('broker:')) return false;
      return t.csvTimeMissing || old.csvTimeMissing || timeOf(t.time) === timeOf(old.time);
    });
    return suspect ? 'suspect' : 'new';
  }
  return { classify, remember };
}

function addTrades(entries) {
  const data = loadRawTradeLedger();
  const list = Array.isArray(entries) ? entries : [entries];
  const added = [];
  const index = csvImportIndex(data.trades);
  let duplicates = 0, unconfirmed = 0;
  for (const item of list) {
    const clean = sanitizeTradeInput(item, data.commissionRate);
    const status = index.classify(clean);
    if (status === 'duplicate') { duplicates++; continue; }
    if ((status === 'suspect' || item.importStatus === 'suspect') && item.confirmSeparateFill !== true) { unconfirmed++; continue; }
    index.remember(clean);
    data.trades.push(clean);
    added.push(clean);
  }
  if (added.length) {
    data.trades.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
    saveRawTradeLedger(data);
  }
  return { added, duplicates, unconfirmed, total: data.trades.length };
}

function updateTrade(id, patch) {
  const data = loadRawTradeLedger();
  const idx = data.trades.findIndex((t) => t.id === id);
  if (idx === -1) throw new Error('未找到指定交易记录');
  const prior = data.trades[idx];
  const correction = patch.time && patch.time !== prior.time ? { timeUnverified: false, csvTimeMissing: false } : {};
  const merged = sanitizeTradeInput({ ...prior, ...patch, ...correction, id }, data.commissionRate);
  data.trades[idx] = merged;
  data.trades.sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
  saveRawTradeLedger(data);
  return merged;
}

function deleteTrade(id) {
  const data = loadRawTradeLedger();
  const before = data.trades.length;
  data.trades = data.trades.filter((t) => t.id !== id);
  saveRawTradeLedger(data);
  return { deleted: data.trades.length !== before, total: data.trades.length };
}

function updateTradeSettings(patch) {
  const data = loadRawTradeLedger();
  return saveRawTradeLedger({ ...data, ...patch });
}

// ============================================================================
// 券商交割单 CSV / 制表符文本智能解析器（支持同花顺/东财/华泰/中信/富途/IBKR）
// ============================================================================

function splitBrokerRow(line, separator) {
  const columns = [];
  let field = '', quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"' && quoted && line[i + 1] === '"') { field += '"'; i++; }
    else if (ch === '"') quoted = !quoted;
    else if (ch === separator && !quoted) { columns.push(field.trim()); field = ''; }
    else field += ch;
  }
  if (quoted) throw new Error('CSV 引号未闭合');
  columns.push(field.trim());
  return columns;
}

function parseBrokerTradeDate(rawDate) {
  const raw = String(rawDate || '').trim();
  const parts = raw.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?)?$/)
    || raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!parts) throw new Error('请填写成交日期（YYYY-MM-DD）');
  const day = `${parts[1]}-${parts[2].padStart(2, '0')}-${parts[3].padStart(2, '0')}`;
  const stamp = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(stamp.getTime()) || stamp.toISOString().slice(0,10) !== day) {
    throw new Error('成交日期无效');
  }
  return day;
}

function parseBrokerCsvText(csvText, { accountType = 'real', brokerAccount = '' } = {}) {
  const lines = String(csvText || '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) {
    throw new Error('交割单文本至少需包含表头行与 1 条成交记录');
  }
  const sep = lines[0].includes('\t') ? '\t' : ',';
  const headers = splitBrokerRow(lines[0], sep);
  const batchId = importDigest(lines);
  const ledger = loadRawTradeLedger();
  const index = csvImportIndex(ledger.trades);

  const findCol = (patterns) =>
    headers.findIndex((h) => patterns.some((p) => p.test(h)));

  const colDate = findCol([/日期|成交日期|发生日期|date/i]);
  const colTime = findCol([/时间|成交时间|time/i]);
  const colCode = findCol([/代码|^code$|symbol|ticker/i]);
  const colName = findCol([/名称|简称|证券名称|name/i]);
  const colSide = findCol([/买卖|方向|操作|业务名称|side|action/i]);
  const colPrice = findCol([/成交均?价|价格|price/i]);
  const colQty = findCol([/成交数量|数量|股数|qty|quantity|volume/i]);
  const colFee = findCol([/手续费|佣金|总费用|fee|commission/i]);
  const colTax = findCol([/印花税|税费|tax/i]);
  const colNote = findCol([/备注|理由|note/i]);
  const colBroker = findCol([/^券商$|^broker(age)?$/i]);
  const colAccount = findCol([/资金账[户号]|证券账[户号]|^账户$|^账号$|^account(?:\s*(?:id|no\.?|number))?$/i]);
  const colExec = findCol([/成交编号|成交序号|成交单号|^(?:exec(?:ution)?|trade|fill)[\s_-]*(?:id|no\.?|number)$/i]);

  const missing = [[colDate, '成交日期'], [colCode, '证券代码'], [colSide, '买卖方向'],
    [colPrice, '成交价'], [colQty, '成交数量']].filter(([index]) => index < 0).map(([, name]) => name);
  if (missing.length) {
    throw Object.assign(new Error(`缺少必要列 ${missing.join('、')}。请按示例补齐表头`), { statusCode: 400 });
  }

  const parsed = [];
  const errors = [];
  for (let i = 1; i < lines.length; i++) {
    try {
      const cols = splitBrokerRow(lines[i], sep);
      const rawSide = String(cols[colSide] || '').trim();
      if (/红利|利息|转账|申购|配号|逆回购/.test(rawSide)) continue;
      const buy = /^b(?:uy)?$/i.test(rawSide) || rawSide.includes('买');
      const sell = /^s(?:ell)?$/i.test(rawSide) || rawSide.includes('卖');
      if (buy === sell) throw new Error('请填写明确的买卖方向（买入/卖出或 BUY/SELL）');
      const side = sell ? 'SELL' : 'BUY';
      const sourceDate = String(cols[colDate] || '').trim();
      const tradeDate = parseBrokerTradeDate(sourceDate);
      const fees = [colFee, colTax].map((idx) => String(cols[idx] ?? '').trim()).filter(Boolean).map(Number);
      if (fees.some((value) => !Number.isFinite(value) || value < 0)) {
        throw new Error('手续费或税费无效');
      }
      const feeTotal = fees.length ? round2(fees.reduce((total, value) => total + value, 0)) : undefined;
      const account = [colBroker >= 0 ? cols[colBroker] : '', (colAccount >= 0 && cols[colAccount]) || brokerAccount];
      const csvScope = account.some(Boolean) ? importDigest(account) : null;
      const exec = colExec >= 0 ? cols[colExec] : '';
      const reportedDate = /^\d{8}$/.test(sourceDate) ? tradeDate : sourceDate.replace(/\//g, '-');
      const csvImportKey = exec
        ? 'broker:' + importDigest([accountType, csvScope, reportedDate, exec])
        : 'batch:' + importDigest([accountType, csvScope, batchId, i]);
      const trade = sanitizeTradeInput({
        id: 'csv-' + csvImportKey.replace(':', '-'), csvImportKey, csvScope,
        csvTimeMissing: colTime < 0 || !cols[colTime], accountType,
        date: tradeDate,
        time: colTime >= 0 ? cols[colTime] : undefined,
        code: cols[colCode],
        name: colName >= 0 ? cols[colName] : cols[colCode],
        side,
        price: Number(cols[colPrice]),
        quantity: Math.abs(Number(cols[colQty])),
        fee: feeTotal,
        note: colNote >= 0 ? cols[colNote] : '交割单CSV导入',
      }, ledger.commissionRate);
      const importStatus = index.classify(trade);
      parsed.push({ ...trade, importStatus });
      index.remember(trade);
    } catch (err) {
      errors.push(`第 ${i + 1} 行跳过：${err.message}`);
    }
  }
  return { trades: parsed, errors };
}

// ============================================================================
// AI 识别交割单截图 / 成交短信文本一键入账
// ============================================================================

async function parseTradesWithAi({ text = '', imageBase64 = '', imageMimeType = 'image/png', providerOverride }) {
  if (!text.trim() && !imageBase64) {
    throw new Error('请上传券商交割单/成交截图，或粘贴成交短信/流水文本');
  }

  const systemPrompt = `你是专业二级投研交割单数据提取引擎。请从用户提供的券商成交截图或文本流水中，精准提取每一笔股票买入/卖出成交记录，输出单个合法 JSON 对象：
{"trades":[{"date":"YYYY-MM-DD","time":"HH:MM","code":"6位A股代码或美股Ticker如NVDA","name":"标的中文名","marketKind":"CN|US|HK","side":"BUY|SELL","price":0,"quantity":0,"fee":0,"note":"如有补充可写"}]}
严格禁止编造未出现在图片或文本中的成交记录；若未标明日期则填今日 ${todayISO()}；若未标明手续费则 fee 填 -1（由后端按精确费率自动核算）。`;

  const userPrompt = text.trim()
    ? `请提取以下成交记录文本中的全部股票买卖记录：\n\n${text.trim()}`
    : '请仔细识别附带图片中的全部股票买入/卖出成交记录（包含日期、代码、名称、方向、成交价、成交数量、费用），以 JSON 输出。';

  const res = await invokeModel({
    providerOverride,
    systemPrompt,
    userPrompt,
    expectJson: true,
    timeoutMs: 120000,
    imageInput: imageBase64 ? { base64: imageBase64, mimeType: imageMimeType } : null,
  });

  const parsed = parseJsonFromModelOutput(res.rawText);
  const rawArr = Array.isArray(parsed?.trades) ? parsed.trades : Array.isArray(parsed) ? parsed : [];
  const data = loadRawTradeLedger();
  const cleaned = [];
  for (const r of rawArr) {
    try {
      cleaned.push(
        sanitizeTradeInput(
          {
            ...r,
            fee: Number(r.fee) >= 0 ? Number(r.fee) : undefined,
            note: r.note || 'AI截图/文本识别导入',
          },
          data.commissionRate
        )
      );
    } catch {
      // skip invalid row
    }
  }
  return {
    ok: true,
    provider: res.provider,
    model: res.model,
    latencyMs: res.latencyMs,
    trades: cleaned,
  };
}

// ============================================================================
// 核心 FIFO 撮合 + 盘中做T识别 + 卖飞/逃顶审计 + MFE/MAE + 卡片与错因归因
// ============================================================================

function inferMarketFromSecid(secid) {
  const m = String(secid || '').trim().match(/^(\d+)\./);
  if (!m) return null;
  const pfx = m[1];
  if (pfx === '0' || pfx === '1') return 'CN';
  if (pfx === '116') return 'HK';
  if (pfx === '105' || pfx === '106' || pfx === '107') return 'US';
  return null;
}

function buildCanonicalQuoteQuery(code, marketKind) {
  const clean = String(code || '').trim().toUpperCase();
  if (marketKind === 'CN' && /^\d{6}$/.test(clean)) {
    return clean.startsWith('6') || clean.startsWith('5') ? `1.${clean}` : `0.${clean}`;
  }
  if (marketKind === 'HK' && /^\d{4,5}$/.test(clean)) {
    return `116.${clean.padStart(5, '0')}`;
  }
  return clean;
}

function isStrictIsoDate(str) {
  const m = String(str || '').trim().slice(0, 10).match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

async function holdingExcursions(lots, sale, series, opts) {
  if (!lots.length) return { mfePct: null, maePct: null, observedMfePct: null, observedMaePct: null, excursionBasis: null };
  // Fill prices and fully interior bars give observable bounds. The entry/exit minutes
  // themselves may contain prints on the wrong side of the fill and are excluded.
  let daily = series?.verifiedUnadjusted ? series.klines || [] : [];
  const minutes = [];
  if (opts.excursionTradeId === sale.id && opts.withMarketData !== false && series?.secid &&
      series.marketKind === sale.marketKind && normalizeCode(series.code) === normalizeCode(sale.code)) {
    const fetchChart = opts.fetchExcursionChart || fetchHistoricalSecurityChart;
    const dates = [...new Set([sale.date, ...lots.map((l) => l.trade.date)])];
    const read = async (timeframe, date) => {
      try {
        const chart = await fetchChart(series.secid, timeframe, date, { limit: timeframe === 'day' ? 2000 : 1000 });
        if (chart?.secid !== series.secid || chart.timeframe !== timeframe || !chart.quoteMeta?.verified ||
          chart.quoteMeta.adjustMode !== 'unadjusted_asof') return [];
        return chart.klines || [];
      } catch { return []; }
    };
    daily = await read('day', sale.date);
    for (const date of dates) {
      const rows = await read('1m', date);
      minutes.push(...rows.filter((bar) => String(bar.date).slice(0, 10) === date));
    }
  }
  let maxProfit = 0, maxLoss = 0, cost = 0, basis = 'fills';
  for (const { trade, qty } of lots) {
    let high = Math.max(trade.price, sale.price), low = Math.min(trade.price, sale.price);
    const check = (bar) => {
      if (!(bar.high > 0 && bar.low > 0 && bar.high >= bar.low)) return false;
      high = Math.max(high, bar.high);
      low = Math.min(low, bar.low);
      return true;
    };
    for (const bar of daily) {
      if (bar.date > trade.date && bar.date < sale.date && check(bar) && basis === 'fills') basis = 'daily';
    }
    const start = trade.date + ' ' + String(trade.time || '').slice(0, 5);
    const end = sale.date + ' ' + String(sale.time || '').slice(0, 5);
    for (const bar of minutes) {
      const timestamp = String(bar.date).replace('T', ' ').slice(0, 16);
      if (timestamp.length !== 16 || ![trade.date, sale.date].includes(timestamp.slice(0, 10))) continue;
      if ((timestamp.startsWith(trade.date) && (trade.timeUnverified || trade.csvTimeMissing || !trade.time)) ||
          (timestamp.startsWith(sale.date) && (sale.timeUnverified || sale.csvTimeMissing || !sale.time))) continue;
      if (timestamp > start && timestamp < end && check(bar)) basis = 'minute';
    }
    cost += qty * trade.price;
    maxProfit += qty * (high - trade.price);
    maxLoss += qty * (low - trade.price);
  }
  // Exact extrema need the complete holding interval, including prints on both sides of the fill minute.
  return { mfePct: null, maePct: null, observedMfePct: round2(100 * maxProfit / cost),
    observedMaePct: round2(100 * maxLoss / cost), excursionBasis: basis };
}

async function computeTradeLedgerAnalytics(workspace, opts = {}) {
  const data = loadRawTradeLedger();
  const accountBaseCurrency = data.baseCurrency || 'CNY';
  const accountFilter = ['real', 'sim', 'all'].includes(opts.accountFilter) ? opts.accountFilter : 'all';
  const rawSorted = [...data.trades].sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`));
  const trades =
    accountFilter === 'all'
      ? rawSorted
      : rawSorted.filter((t) => (t.accountType === 'sim' ? 'sim' : 'real') === accountFilter);

  // 1) 为所有涉及标的并发拉取日K序列（传规范 secid 并按 marketKind::code 索引，防止跨市场同代码碰撞）
  const seriesKeyOf = (tr) => `${tr.marketKind || inferMarketKind(tr.code)}::${tr.code}`;
  const uniqueSeriesTargets = new Map();
  for (const tr of trades) {
    const sk = seriesKeyOf(tr);
    if (!uniqueSeriesTargets.has(sk)) {
      const mk = tr.marketKind || inferMarketKind(tr.code);
      uniqueSeriesTargets.set(sk, { code: tr.code, marketKind: mk, query: buildCanonicalQuoteQuery(tr.code, mk) });
    }
  }
  const uniqueTargetsList = [...uniqueSeriesTargets.entries()];
  const seriesMap = new Map();
  const seriesErrors = [];
  const fetchSeriesFn = typeof opts.fetchDailySeries === 'function' ? opts.fetchDailySeries : getDailySeriesForQuery;
  if (opts.withMarketData !== false && uniqueTargetsList.length > 0) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(4, uniqueTargetsList.length) }, async () => {
      while (cursor < uniqueTargetsList.length) {
        const [sk, target] = uniqueTargetsList[cursor++];
        try {
          const s = await fetchSeriesFn(target.query, Boolean(opts.forceRefresh), target);
          if (s) seriesMap.set(sk, s);
        } catch (err) {
          seriesErrors.push(`${target.code}: ${err?.message || '行情获取失败'}`);
        }
      }
    });
    await Promise.all(workers);
  }

  // 2) FIFO 撮合 + 日内做T自动识别（严格按 账户类型 × 市场 × 标的代码 分账，防止实盘与模拟盘跨账混配）
  const positionKeyOf = (tr) => `${tr.accountType === 'sim' ? 'sim' : 'real'}::${tr.marketKind || inferMarketKind(tr.code)}::${tr.code}`;
  const lotsByCode = new Map();
  const closedMatches = []; // 每笔有真实配对股数的卖出归因记录
  const unmatchedSells = []; // 未配平/缺买入批次的卖出对账队列
  const enrichedTrades = [];
  const currencyExposureMap = new Map();
  const ensureCurrencyBucket = (cur) => {
    const k = cur || 'CNY';
    if (!currencyExposureMap.has(k)) {
      currencyExposureMap.set(k, {
        currency: k,
        marketValue: 0,
        costBasisValue: 0,
        unrealizedPnl: 0,
        realizedPnl: 0,
        holdingsCount: 0,
        valuedHoldingsCount: 0,
        closedCount: 0,
      });
    }
    return currencyExposureMap.get(k);
  };

  // 预检同日同账户同标的既有 BUY 又有 SELL（同日双向标志；真正做 T 须满足同日产生回转配对）
  const daySideMap = new Map();
  for (const t of trades) {
    const k = `${t.date}::${positionKeyOf(t)}`;
    if (!daySideMap.has(k)) daySideMap.set(k, { buy: 0, sell: 0 });
    const entry = daySideMap.get(k);
    if (t.side === 'BUY') entry.buy += 1;
    else entry.sell += 1;
  }

  for (const t of trades) {
    const posKey = positionKeyOf(t);
    const sk = seriesKeyOf(t);
    const dayPair = daySideMap.get(`${t.date}::${posKey}`);
    const isSameDayTwoWay = Boolean(dayPair && dayPair.buy > 0 && dayPair.sell > 0);
    const series = seriesMap.get(sk);
    ensureCurrencyBucket(t.currency || 'CNY');

    if (t.side === 'BUY') {
      if (!lotsByCode.has(posKey)) lotsByCode.set(posKey, []);
      lotsByCode.get(posKey).push({ trade: t, remainingQty: t.quantity });
      enrichedTrades.push({
        ...t,
        isDayT: false,
        isSameDayTwoWay,
        matchedQty: 0,
        unmatchedQty: 0,
        reconciliationStatus: 'open_lot',
        realizedPnl: null,
        returnPct: null,
        rMultiple: null,
        holdingDays: null,
        mfePct: null,
        maePct: null,
        exitAudit: null,
      });
    } else {
      // SELL：同账户 FIFO 消耗买入批次
      let remainSell = t.quantity;
      const lots = lotsByCode.get(posKey) || [];
      let matchedCost = 0;
      let matchedBuyFees = 0;
      let matchedQty = 0;
      let sameDayMatchedQty = 0;
      let sameDayMatchedCost = 0;
      let sameDayMatchedBuyFees = 0;
      let weightedRiskR = 0, riskCoveredQty = 0, coveredProfit = 0;
      const matchedLots = [];
      let firstEntryDate = null;
      let entryStopLoss = null;
      const mergedCardIds = new Set(t.cardIds || []);
      const mergedThemes = new Set(t.themes || []);
      let entryEmotion = t.emotionTag;

      while (remainSell > 0 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remainSell, lot.remainingQty);
        if (!firstEntryDate) firstEntryDate = lot.trade.date;
        if (!entryStopLoss && lot.trade.stopLossPrice) entryStopLoss = lot.trade.stopLossPrice;
        (lot.trade.cardIds || []).forEach((cid) => mergedCardIds.add(cid));
        (lot.trade.themes || []).forEach((th) => mergedThemes.add(th));
        if (lot.trade.emotionTag && lot.trade.emotionTag !== '按计划执行' && entryEmotion === '按计划执行') {
          entryEmotion = lot.trade.emotionTag;
        }

        const ratio = take / lot.trade.quantity;
        const takeCost = take * lot.trade.price;
        const takeBuyFee = lot.trade.fee * ratio;
        matchedCost += takeCost;
        matchedBuyFees += takeBuyFee;
        if (lot.trade.stopLossPrice && lot.trade.price > lot.trade.stopLossPrice) {
          weightedRiskR += take * (lot.trade.price - lot.trade.stopLossPrice);
          riskCoveredQty += take;
          coveredProfit += take * (t.price - lot.trade.price) - takeBuyFee - (t.fee * take / t.quantity);
        }
        matchedLots.push({ trade: lot.trade, qty: take });
        matchedQty += take;
        if (lot.trade.date === t.date) {
          sameDayMatchedQty += take;
          sameDayMatchedCost += takeCost;
          sameDayMatchedBuyFees += takeBuyFee;
        }
        lot.remainingQty -= take;
        remainSell -= take;
        if (lot.remainingQty <= 0.0001) lots.shift();
      }

      const unmatchedQty = round2(Math.max(0, remainSell)) || 0;
      const reconciliationStatus =
        matchedQty <= 0 ? 'unmatched' : unmatchedQty > 0.0001 ? 'partial_unmatched' : 'matched';
      const isRoundTripDayT = sameDayMatchedQty > 0;
      const sellProceeds = matchedQty > 0 ? matchedQty * t.price : 0;
      const sellFeePortion = matchedQty > 0 && t.quantity > 0 ? t.fee * (matchedQty / t.quantity) : 0;
      const realizedPnl = matchedQty > 0 ? round2(sellProceeds - matchedCost - matchedBuyFees - sellFeePortion) : null;
      // 真做 T 盈亏严格只计同日回转配对数量及对应比例费用，绝不把隔夜仓位盈亏算入日内做 T
      const sameDaySellFee = sameDayMatchedQty > 0 && t.quantity > 0 ? t.fee * (sameDayMatchedQty / t.quantity) : 0;
      const sameDayRealizedPnl =
        sameDayMatchedQty > 0
          ? round2(sameDayMatchedQty * t.price - sameDayMatchedCost - sameDayMatchedBuyFees - sameDaySellFee)
          : null;
      const returnPct = matchedCost > 0 && realizedPnl != null ? round2((realizedPnl / matchedCost) * 100) : null;
      const riskCoveragePct = t.quantity > 0 ? round2(100 * riskCoveredQty / t.quantity) : null;
      const coveredRMultiple = weightedRiskR > 0 ? round2(coveredProfit / weightedRiskR) : null;
      const rMultiple = Math.abs(riskCoveredQty - t.quantity) < 1e-8 ? coveredRMultiple : null;
      const holdingDays = firstEntryDate
        ? Math.max(0, Math.round((new Date(`${t.date}T00:00:00Z`) - new Date(`${firstEntryDate}T00:00:00Z`)) / 86400000))
        : null;

      if (matchedQty > 0 && realizedPnl != null) {
        const cb = ensureCurrencyBucket(t.currency || 'CNY');
        cb.realizedPnl = round2(cb.realizedPnl + realizedPnl);
        cb.closedCount += 1;
      }

      // MFE / MAE（买入日→卖出日之间的最大浮盈/最大浮亏%）
      const excursion = await holdingExcursions(matchedLots, t, series, opts);
      let exitAudit = null;
      if (series && Array.isArray(series.klines) && series.klines.length > 0) {
        const klines = series.klines;
        // 卖后 T+1 / T+5 / T+20 卖飞 vs 逃顶审计
        const sellIdx = klines.findIndex((k) => k.date >= t.date);
        if (sellIdx >= 0 && t.price > 0) {
          const afterPct = (offset) => {
            const idx = sellIdx + offset;
            if (idx >= klines.length) return null;
            return round2(((klines[idx].close - t.price) / t.price) * 100);
          };
          const t1 = afterPct(1);
          const t5 = afterPct(5);
          const t20 = afterPct(20);
          const refPct = t5 ?? t1;
          let verdict = '跟踪中';
          if (refPct != null) {
            if (refPct <= -6) verdict = '神级逃顶';
            else if (refPct <= -1.5) verdict = '有效止盈/避险';
            else if (refPct <= 3.5) verdict = '合理落袋';
            else if (refPct <= 10) verdict = '小幅卖飞';
            else verdict = '严重卖飞';
          }
          exitAudit = { afterT1Pct: t1, afterT5Pct: t5, afterT20Pct: t20, verdict };
        }
      }

      const enriched = {
        ...t,
        isDayT: isRoundTripDayT,
        isSameDayTwoWay,
        sameDayMatchedQty: round2(sameDayMatchedQty) || 0,
        sameDayRealizedPnl,
        matchedQty: round2(matchedQty) || 0,
        unmatchedQty,
        reconciliationStatus,
        realizedPnl,
        returnPct,
        rMultiple, riskCoveragePct, coveredRMultiple,
        holdingDays,
        ...excursion,
        exitAudit,
        matchedEntryDate: firstEntryDate,
        cardIds: [...mergedCardIds],
        themes: [...mergedThemes],
        effectiveEmotionTag: entryEmotion,
      };
      enrichedTrades.push(enriched);
      if (matchedQty > 0) closedMatches.push(enriched);
      if (unmatchedQty > 0.0001) {
        unmatchedSells.push({
          id: t.id,
          date: t.date,
          code: t.code,
          name: t.name,
          accountType: t.accountType === 'sim' ? 'sim' : 'real',
          matchedQty: round2(matchedQty) || 0,
          unmatchedQty,
          reconciliationStatus,
        });
      }
    }
  }

  // 3) 当前在途持仓 + 实时浮盈 + 止损距离 + 同方向集中度暴露
  const holdings = [];
  const holdingStopAlerts = [];
  const holdingStopUnverified = [];
  const themeExposureMap = new Map();
  const quoteDates = [];
  const refTodayISO = typeof opts.asOfDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOfDate) ? opts.asOfDate : todayISO();
  // 默认容忍 3 个自然日（周一对照上周五收盘），超过 3 日（如 11-23 对 11-27）一律判为陈旧待核验！
  const maxQuoteAgeDays = Number.isFinite(Number(opts.maxQuoteAgeDays)) ? Number(opts.maxQuoteAgeDays) : 3;
  let totalMarketValue = 0;
  let totalUnrealizedPnl = 0;
  let valuedHoldingsCount = 0;
  let verifiedStopCount = 0;
  let unverifiedStopCount = 0;

  for (const [posKey, lots] of lotsByCode.entries()) {
    const qty = lots.reduce((s, l) => s + l.remainingQty, 0);
    if (qty <= 0.0001) continue;
    const costAmt = lots.reduce((s, l) => s + l.remainingQty * l.trade.price, 0);
    const avgCost = costAmt / qty;
    const latestLot = lots[lots.length - 1].trade;
    const code = latestLot.code;
    const marketKind = latestLot.marketKind || inferMarketKind(code);
    const accountType = latestLot.accountType === 'sim' ? 'sim' : 'real';
    const series = seriesMap.get(`${marketKind}::${code}`);
    const lastBar = series?.klines?.[series.klines.length - 1];
    const rawQuoteDate = lastBar && lastBar.date ? String(lastBar.date).slice(0, 10) : null;
    const validQuoteDate = Boolean(rawQuoteDate && isStrictIsoDate(rawQuoteDate));
    // 严格交叉核验行情身份：必须具备合法可解析的 canonical secid（含已知市场前缀与代码），且任何显式 marketKind/code 均不得与之或持仓冲突！
    const explicitMarket = series?.marketKind ? String(series.marketKind).trim().toUpperCase() : null;
    const secidMarket = series?.secid ? inferMarketFromSecid(series.secid) : null;
    const explicitCode = series?.code ? normalizeCode(series.code) : '';
    const secidCode = series?.secid && String(series.secid).includes('.') ? normalizeCode(String(series.secid).replace(/^\d+\./, '')) : '';
    const normHoldingCode = normalizeCode(code);
    const identityMissing = Boolean(
      series &&
        (!series.secid ||
          !secidMarket ||
          !secidCode ||
          (series.marketKind != null && !['CN', 'US', 'HK'].includes(explicitMarket)))
    );
    const marketMismatch = Boolean(
      series &&
        ((explicitMarket && explicitMarket !== marketKind) ||
          (secidMarket && secidMarket !== marketKind) ||
          (explicitMarket && secidMarket && explicitMarket !== secidMarket))
    );
    const symbolMismatch = Boolean(
      series &&
        ((explicitCode && explicitCode !== normHoldingCode) ||
          (secidCode && secidCode !== normHoldingCode) ||
          (explicitCode && secidCode && explicitCode !== secidCode))
    );
    const isDisplayName = name => typeof name === 'string' && name.trim() && normalizeCode(name) !== normHoldingCode && name !== series?.secid;
    const quoteName = !identityMissing && !marketMismatch && !symbolMismatch && isDisplayName(series?.name) ? series.name : null;
    const holdingName = quoteName || lots.findLast(lot => isDisplayName(lot.trade.name))?.trade.name || latestLot.name || code;
    const isFutureQuote = Boolean(validQuoteDate && rawQuoteDate > refTodayISO);
    const quoteAgeDays = validQuoteDate
      ? Math.round((new Date(`${refTodayISO}T00:00:00Z`) - new Date(`${rawQuoteDate}T00:00:00Z`)) / 86400000)
      : null;
    const isStaleQuote = Boolean(
      series?.isStaleFallback ||
        identityMissing ||
        marketMismatch ||
        symbolMismatch ||
        !validQuoteDate ||
        isFutureQuote ||
        rawQuoteDate < latestLot.date ||
        (quoteAgeDays != null && quoteAgeDays > maxQuoteAgeDays)
    );
    const hasLiveQuote = Boolean(
      opts.withMarketData !== false &&
        lastBar &&
        Number.isFinite(Number(lastBar.close)) &&
        Number(lastBar.close) > 0 &&
        !isStaleQuote
    );
    const quoteDate = validQuoteDate ? rawQuoteDate : null;
    if (hasLiveQuote && quoteDate) quoteDates.push(quoteDate);
    // 严格核验纪律：报价缺失/陈旧/错市场/未来日期/降级时，绝不把成本价冒充现价或将浮盈填 0！
    const currentPrice = hasLiveQuote ? round2(lastBar.close) : null;
    const costBasisValue = round2(costAmt);
    const marketValue = hasLiveQuote && currentPrice != null ? round2(currentPrice * qty) : null;
    const valuationBasis = hasLiveQuote ? 'live_quote' : 'unverified_cost_only';
    const exposureRefValue = marketValue != null ? marketValue : costBasisValue;
    const unrealizedPnl = hasLiveQuote && currentPrice != null ? round2((currentPrice - avgCost) * qty) : null;
    const unrealizedPct = hasLiveQuote && currentPrice != null && avgCost > 0 ? round2(((currentPrice - avgCost) / avgCost) * 100) : null;
    // 取所有剩余批次中最严格（最高）的有效硬止损价，防止早批次紧止损被后批次掩盖
    const lotStops = lots.map((l) => Number(l.trade.stopLossPrice)).filter((v) => Number.isFinite(v) && v > 0);
    const stopLossPrice = lotStops.length > 0 ? round2(Math.max(...lotStops)) : null;
    const stopDistPct =
      hasLiveQuote && stopLossPrice && currentPrice && currentPrice > 0 ? round2(((currentPrice - stopLossPrice) / currentPrice) * 100) : null;
    const allThemes = [...new Set(lots.flatMap((l) => l.trade.themes || []))];
    const allCards = [...new Set(lots.flatMap((l) => l.trade.cardIds || []))];
    const curKey = latestLot.currency || 'CNY';
    // 无换汇口径时，严禁把 USD/HKD 市值直接除以本位币（CNY）本金触发或放行红线
    const canComputeBaseWeight = curKey === accountBaseCurrency && data.accountCapital > 0;
    const weightPct = canComputeBaseWeight ? round2((exposureRefValue / data.accountCapital) * 100) : null;

    if (hasLiveQuote) {
      valuedHoldingsCount += 1;
      totalMarketValue += marketValue || 0;
      totalUnrealizedPnl += unrealizedPnl || 0;
    }

    const curBucket = ensureCurrencyBucket(curKey);
    curBucket.costBasisValue = round2(curBucket.costBasisValue + costBasisValue);
    curBucket.holdingsCount += 1;
    if (hasLiveQuote && marketValue != null) {
      curBucket.marketValue = round2(curBucket.marketValue + marketValue);
      curBucket.unrealizedPnl = round2(curBucket.unrealizedPnl + (unrealizedPnl || 0));
      curBucket.valuedHoldingsCount += 1;
    }

    for (const th of allThemes.length ? allThemes : ['未分组']) {
      if (!themeExposureMap.has(th)) themeExposureMap.set(th, { byCurrency: {}, currencies: new Set(), baseSum: 0 });
      const te = themeExposureMap.get(th);
      te.currencies.add(curKey);
      te.byCurrency[curKey] = round2((te.byCurrency[curKey] || 0) + exposureRefValue);
      if (curKey === accountBaseCurrency) te.baseSum += exposureRefValue;
    }

    let hitStop = false;
    let stopCheckStatus = 'no_stop';
    if (stopLossPrice != null) {
      if (hasLiveQuote) {
        verifiedStopCount += 1;
        hitStop = currentPrice <= stopLossPrice;
        stopCheckStatus = hitStop ? 'triggered' : 'verified_ok';
        if (hitStop) {
          holdingStopAlerts.push({
            code,
            accountType,
            name: holdingName,
            currentPrice,
            stopLossPrice,
            quoteDate,
            detail: `[${accountType === 'sim' ? '模拟' : '实盘'}] 现价 ${currentPrice}（行情 ${quoteDate || '最新'}）已触破入场预设止损价 ${stopLossPrice}（浮盈 ${unrealizedPct}%），请严格执行离场纪律！`,
          });
        }
      } else {
        unverifiedStopCount += 1;
        stopCheckStatus = 'unverified';
        const unverifiedReason =
          opts.withMarketData === false
            ? `未开启实时行情校验，无法核验预设止损价 ${stopLossPrice}（严禁以成本价 ${avgCost} 替代现价）。`
            : identityMissing
            ? `返回行情缺少可核验的市场或代码身份字段，拒绝触发止损并标为待核验。`
            : marketMismatch
            ? `返回行情市场（${secidMarket || explicitMarket}）与持仓市场（${marketKind}）不匹配或 secid/marketKind 内部冲突，已标为待核验。`
            : symbolMismatch
            ? `返回行情代码（${secidCode || explicitCode}）与持仓代码（${code}）不一致，已标为待核验。`
            : isFutureQuote
            ? `行情日期（${rawQuoteDate}）晚于核验日（${refTodayISO}），属异常未来日期，已标为待核验。`
            : series?.isStaleFallback
            ? `上游实时行情刷新失败（回退至旧缓存 ${quoteDate || '未知'}），预设止损价 ${stopLossPrice} 标为待核验。`
            : rawQuoteDate && validQuoteDate && rawQuoteDate < latestLot.date
            ? `行情日期（${rawQuoteDate}）早于最近建仓日（${latestLot.date}），预设止损价 ${stopLossPrice} 标为待核验。`
            : quoteAgeDays != null && quoteAgeDays > maxQuoteAgeDays
            ? `行情日期（${rawQuoteDate}）已过期 ${quoteAgeDays} 天，预设止损价 ${stopLossPrice} 标为待核验。`
            : `未能拉取有效最新报价，预设止损价 ${stopLossPrice} 处于待核验状态（未用成本价 ${avgCost} 代替现价）。`;
        holdingStopUnverified.push({
          code,
          accountType,
          name: holdingName,
          avgCost,
          stopLossPrice,
          quoteDate,
          detail: `[${accountType === 'sim' ? '模拟' : '实盘'}] ${unverifiedReason}`,
        });
      }
    }

    holdings.push({
      positionKey: posKey,
      accountType,
      code,
      secid: (!identityMissing && !marketMismatch && !symbolMismatch && series?.secid) || buildCanonicalQuoteQuery(code, marketKind),
      name: holdingName,
      marketKind,
      currency: curKey,
      quantity: qty,
      avgCost,
      currentPrice,
      costBasisValue,
      valuationBasis,
      quoteVerified: hasLiveQuote,
      quoteStale: isStaleQuote,
      quoteDate,
      marketValue,
      weightPct,
      weightStatus: canComputeBaseWeight ? 'ok' : 'unverified_fx',
      unrealizedPnl,
      unrealizedPct,
      stopLossPrice,
      lotStopCount: lotStops.length,
      stopDistPct,
      hitStop,
      stopCheckStatus,
      exceedsSingleCap: weightPct != null && weightPct > data.maxSinglePct,
      themes: allThemes,
      cardIds: allCards,
      firstEntryDate: lots[0].trade.date,
    });
  }

  const trackedStopCount = verifiedStopCount + unverifiedStopCount;
  const quoteAsOf = quoteDates.length ? [...quoteDates].sort().slice(-1)[0] : null;
  const stopLossCoverage = {
    withMarketData: opts.withMarketData !== false,
    openHoldingsCount: holdings.length,
    trackedStopCount,
    verifiedCount: verifiedStopCount,
    unverifiedCount: unverifiedStopCount,
    triggeredCount: holdingStopAlerts.length,
    quoteAsOf,
    status:
      trackedStopCount === 0
        ? 'no_stop_holdings'
        : holdingStopAlerts.length > 0
        ? 'triggered'
        : unverifiedStopCount > 0
        ? 'unverified'
        : 'verified_ok',
    error: seriesErrors.length > 0 ? seriesErrors.slice(0, 3).join('；') : null,
  };

  const hasMixedCurrencies = currencyExposureMap.size > 1;
  const singleCurrency = currencyExposureMap.size === 1 ? [...currencyExposureMap.keys()][0] : null;
  const singleMatchesBase = Boolean(singleCurrency && singleCurrency === accountBaseCurrency);

  const themeExposure = [...themeExposureMap.entries()]
    .map(([theme, entry]) => {
      const onlyBase = entry.currencies.size === 1 && entry.currencies.has(accountBaseCurrency) && data.accountCapital > 0;
      const pct = onlyBase ? round2((entry.baseSum / data.accountCapital) * 100) : null;
      return {
        theme,
        marketValue: onlyBase ? round2(entry.baseSum) : null,
        byCurrency: entry.byCurrency,
        currencies: [...entry.currencies],
        weightPct: pct,
        weightStatus: onlyBase ? 'ok' : 'unverified_fx',
        exceedsThemeCap: pct != null && pct > data.maxThemePct,
      };
    })
    .sort((a, b) => (b.weightPct ?? -1) - (a.weightPct ?? -1));

  // 4) 汇总核心 KPI + 月度盈亏热力日历（多币种缺换汇时绝不混加 CNY + USD，货币指标置 null 交由分币桶展示）
  const wins = closedMatches.filter((m) => m.realizedPnl > 0);
  const losses = closedMatches.filter((m) => m.realizedPnl < 0);
  const totalRealizedPnl = hasMixedCurrencies ? null : round2(closedMatches.reduce((s, m) => s + m.realizedPnl, 0));
  const grossWin = hasMixedCurrencies ? null : wins.reduce((s, m) => s + m.realizedPnl, 0);
  const grossLoss = hasMixedCurrencies ? null : Math.abs(losses.reduce((s, m) => s + m.realizedPnl, 0));
  const winRatePct = closedMatches.length ? round2((wins.length / closedMatches.length) * 100) : null;
  const profitFactor = hasMixedCurrencies ? null : grossLoss > 0 ? round2(grossWin / grossLoss) : grossWin > 0 ? 9.99 : null;
  const rVals = closedMatches.map((m) => m.rMultiple).filter((v) => v != null);
  const avgR = rVals.length ? round2(rVals.reduce((a, b) => a + b, 0) / rVals.length) : null;
  const avgWin = hasMixedCurrencies ? null : wins.length ? round2(grossWin / wins.length) : 0;
  const avgLoss = hasMixedCurrencies ? null : losses.length ? round2(grossLoss / losses.length) : 0;
  const dayTTrades = closedMatches.filter((m) => m.isDayT);
  const dayTPnl = hasMixedCurrencies
    ? null
    : round2(dayTTrades.reduce((s, m) => s + (m.sameDayRealizedPnl ?? 0), 0));

  // Edge Score (0-100)：综合无量纲指标（胜率、均值R/单币PF、计划执行分），多币种时不用混币 PF
  const avgPlanScore = trades.length ? round2(trades.reduce((s, t) => s + (t.planScore || 7), 0) / trades.length) : 7;
  let edgeScore = 50;
  if (closedMatches.length > 0) {
    const wrPart = Math.min(35, ((winRatePct || 0) / 100) * 50);
    const pfOrRPart = hasMixedCurrencies
      ? Math.min(35, Math.max(0, ((avgR ?? 0) + 1) / 3) * 35)
      : Math.min(35, (Math.min(profitFactor || 0, 3) / 3) * 35);
    const discPart = (avgPlanScore / 10) * 30;
    edgeScore = Math.round(Math.max(5, Math.min(100, wrPart + pfOrRPart + discPart)));
  }

  // 月度盈亏日历（同日多币种时 pnl 置 null 并输出 byCurrency，绝不混加）
  const calMap = new Map();
  for (const m of closedMatches) {
    const ccy = m.currency || 'CNY';
    if (!calMap.has(m.date)) {
      calMap.set(m.date, { date: m.date, pnl: 0, byCurrency: {}, currencies: new Set(), count: 0, wins: 0, losses: 0, dayTCount: 0 });
    }
    const c = calMap.get(m.date);
    c.currencies.add(ccy);
    c.byCurrency[ccy] = round2((c.byCurrency[ccy] || 0) + m.realizedPnl);
    c.pnl = round2(c.pnl + m.realizedPnl);
    c.count += 1;
    if (m.realizedPnl > 0) c.wins += 1;
    if (m.realizedPnl < 0) c.losses += 1;
    if (m.isDayT) c.dayTCount += 1;
  }
  const pnlCalendar = [...calMap.values()]
    .map((c) => {
      const mixed = c.currencies.size > 1;
      return {
        date: c.date,
        pnl: mixed ? null : c.pnl,
        currency: mixed ? null : [...c.currencies][0] || 'CNY',
        mixedCurrency: mixed,
        byCurrency: c.byCurrency,
        count: c.count,
        wins: c.wins,
        losses: c.losses,
        dayTCount: c.dayTCount,
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date));

  // 5) Playbook 方法论卡片归因矩阵（跨币种行 totalPnl 置 null 并输出 byCurrency，绝不把 100 CNY + 10 USD 算成 110）
  const cardTitleMap = new Map((workspace?.methodology?.cards || []).map((c) => [c.id, c.title]));
  const cardMap = new Map();
  const range = opts.attributionRange;
  const attributionMatches = range ? closedMatches.filter((m) => m.date >= range.start && m.date <= range.end) : closedMatches;
  for (const m of attributionMatches) {
    const ccy = m.currency || 'CNY';
    const ids = m.cardIds && m.cardIds.length ? m.cardIds : ['未标卡'];
    for (const cid of ids) {
      if (!cardMap.has(cid)) {
        cardMap.set(cid, {
          cardId: cid,
          cardTitle: cardTitleMap.get(cid) || (cid === '未标卡' ? '未关联方法论卡片' : `卡片 ${cid}`),
          count: 0,
          wins: 0,
          totalPnl: 0,
          byCurrency: {},
          currencies: new Set(),
          rSum: 0,
          rCount: 0,
        });
      }
      const row = cardMap.get(cid);
      row.count += 1;
      if (m.realizedPnl > 0) row.wins += 1;
      row.currencies.add(ccy);
      row.byCurrency[ccy] = round2((row.byCurrency[ccy] || 0) + m.realizedPnl);
      row.totalPnl = round2(row.totalPnl + m.realizedPnl);
      if (m.rMultiple != null) {
        row.rSum += m.rMultiple;
        row.rCount += 1;
      }
    }
  }
  const cardAttribution = [...cardMap.values()]
    .map((r) => {
      const mixed = r.currencies.size > 1;
      return {
        cardId: r.cardId,
        cardTitle: r.cardTitle,
        count: r.count,
        winRatePct: r.count ? round2((r.wins / r.count) * 100) : 0,
        avgR: r.rCount ? round2(r.rSum / r.rCount) : null,
        totalPnl: mixed ? null : r.totalPnl,
        currency: mixed ? null : [...r.currencies][0] || 'CNY',
        mixedCurrency: mixed,
        byCurrency: r.byCurrency,
      };
    })
    .sort((a, b) =>
      hasMixedCurrencies
        ? b.winRatePct - a.winRatePct || (b.avgR ?? -Infinity) - (a.avgR ?? -Infinity) || b.count - a.count || a.cardId.localeCompare(b.cardId)
        : (b.totalPnl ?? -Infinity) - (a.totalPnl ?? -Infinity) || b.winRatePct - a.winRatePct
    );

  // 6) Edgewonk 行为错因成本榜（Mistake Cost，多币种时 totalPnl/lossCost 置 null 并输出 byCurrency）
  const mistakeMap = new Map();
  let totalMistakeCostRaw = 0;
  for (const m of attributionMatches) {
    const ccy = m.currency || 'CNY';
    const tag = m.effectiveEmotionTag || m.emotionTag || '按计划执行';
    if (!mistakeMap.has(tag)) {
      mistakeMap.set(tag, { tag, count: 0, wins: 0, totalPnl: 0, lossOnly: 0, byCurrency: {}, lossByCurrency: {}, currencies: new Set() });
    }
    const row = mistakeMap.get(tag);
    row.count += 1;
    if (m.realizedPnl > 0) row.wins += 1;
    row.currencies.add(ccy);
    row.byCurrency[ccy] = round2((row.byCurrency[ccy] || 0) + m.realizedPnl);
    row.totalPnl = round2(row.totalPnl + m.realizedPnl);
    if (m.realizedPnl < 0) {
      row.lossOnly = round2(row.lossOnly + Math.abs(m.realizedPnl));
      row.lossByCurrency[ccy] = round2((row.lossByCurrency[ccy] || 0) + Math.abs(m.realizedPnl));
    }
    if (tag !== '按计划执行' && tag !== '试错按纪律止损' && m.realizedPnl < 0) {
      totalMistakeCostRaw = round2(totalMistakeCostRaw + Math.abs(m.realizedPnl));
    }
  }
  const totalMistakeCost = hasMixedCurrencies ? null : totalMistakeCostRaw;
  const mistakeAttribution = [...mistakeMap.values()]
    .map((r) => {
      const mixed = r.currencies.size > 1;
      return {
        tag: r.tag,
        count: r.count,
        winRatePct: r.count ? round2((r.wins / r.count) * 100) : 0,
        totalPnl: mixed ? null : r.totalPnl,
        lossCost: mixed ? null : r.lossOnly,
        currency: mixed ? null : [...r.currencies][0] || 'CNY',
        mixedCurrency: mixed,
        byCurrency: r.byCurrency,
        lossByCurrency: r.lossByCurrency,
        isDiscipline: r.tag === '按计划执行' || r.tag === '试错按纪律止损',
      };
    })
    .sort((a, b) =>
      hasMixedCurrencies
        ? b.count - a.count || a.winRatePct - b.winRatePct || a.tag.localeCompare(b.tag)
        : (a.totalPnl ?? Infinity) - (b.totalPnl ?? Infinity) || b.count - a.count
    );

  const fullyValued = valuedHoldingsCount === holdings.length;
  const safeUnrealized = hasMixedCurrencies || !fullyValued ? null : round2(totalUnrealizedPnl);
  const safeTotalMarketValue = hasMixedCurrencies || !fullyValued ? null : round2(totalMarketValue);
  const safePositionRatioPct =
    fullyValued && !hasMixedCurrencies && singleMatchesBase && data.accountCapital > 0
      ? round2((totalMarketValue / data.accountCapital) * 100)
      : null;

  return {
    ok: true,
    accountFilter,
    baseCurrency: accountBaseCurrency,
    singleCurrency,
    updatedAt: data.updatedAt,
    settings: {
      accountCapital: data.accountCapital,
      baseCurrency: accountBaseCurrency,
      commissionRate: data.commissionRate,
      maxSinglePct: data.maxSinglePct,
      maxThemePct: data.maxThemePct,
    },
    emotionTagOptions: EMOTION_TAGS,
    kpi: {
      totalTrades: trades.length,
      closedCount: closedMatches.length,
      unmatchedSellsCount: unmatchedSells.length,
      openHoldingsCount: holdings.length,
      valuedHoldingsCount,
      totalRealizedPnl,
      totalUnrealizedPnl: safeUnrealized,
      knownUnrealizedPnl: hasMixedCurrencies ? null : round2(totalUnrealizedPnl),
      totalPnl: safeUnrealized == null ? null : round2((totalRealizedPnl || 0) + safeUnrealized),
      totalMarketValue: safeTotalMarketValue,
      positionRatioPct: safePositionRatioPct,
      winRatePct,
      profitFactor,
      avgR,
      avgWin,
      avgLoss,
      avgPlanScore,
      edgeScore,
      dayTCount: dayTTrades.length,
      dayTPnl,
      totalMistakeCost,
      mixedCurrencyWarning: hasMixedCurrencies,
    },
    holdings,
    holdingStopAlerts,
    holdingStopUnverified,
    unmatchedSells,
    stopLossCoverage: {
      ...stopLossCoverage,
      valuedHoldingsCount,
    },
    themeExposure,
    themeExposureOverlapping: true,
    currencyExposure: [...currencyExposureMap.values()].map((b) => ({
      ...b, knownUnrealizedPnl: b.unrealizedPnl, knownMarketValue: b.marketValue,
      marketValue: b.valuedHoldingsCount === b.holdingsCount ? b.marketValue : null,
      unrealizedPnl: b.valuedHoldingsCount === b.holdingsCount ? b.unrealizedPnl : null,
    })),
    hasMixedCurrencies,
    trades: [...enrichedTrades].reverse(),
    pnlCalendar,
    cardAttribution,
    mistakeAttribution,
  };
}

function normalizeReplayCutoffDate(raw) {
  const s = String(raw || '').trim().replace(/\//g, '-');
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  return m ? m[1] : null;
}

/**
 * 为 K 线图返回某标的的全部 B/S 买卖点标记与在途均价/止损线
 * 严格按账户（默认实盘 real）与市场分账投影；即使 accountType='all' 也绝不将实盘与模拟盘混入同一 FIFO 队列！
 * 历史回放态（replayActive / replayMode / asOfDate）下严格仅保留 date <= cutoffDate 的交易记录用于标记与持仓计算。
 */
function getTradeMarkersForSymbol(codeOrSecid, accountType = 'real', options = {}) {
  const raw = String(codeOrSecid || '').trim();
  const expectedMarket = inferMarketFromSecid(raw);
  const norm = normalizeCode(raw.replace(/^\d+\./, ''));
  const opts = options && typeof options === 'object' ? options : {};
  const cutoffDate = normalizeReplayCutoffDate(opts.asOfDate || opts.replayAsOfDate || opts.cutoffDate);
  const replayActive = Boolean(opts.replayActive || opts.replayMode || opts.isReplaying || cutoffDate);
  if (!norm) {
    return {
      markers: [],
      avgCostPrice: null,
      stopLossPrice: null,
      holdingQty: 0,
      accountType,
      ...(replayActive ? { replayMode: true, asOfDate: cutoffDate } : {}),
    };
  }
  const data = loadRawTradeLedger();
  const acctFilter = ['real', 'sim', 'all'].includes(accountType) ? accountType : 'real';
  const matched = [...data.trades]
    .sort((a, b) => `${a.date} ${a.time}`.localeCompare(`${b.date} ${b.time}`))
    .filter((t) => {
      if (normalizeCode(t.code) !== norm) return false;
      if (expectedMarket && (t.marketKind || inferMarketKind(t.code)) !== expectedMarket) return false;
      if (replayActive) {
        if (!cutoffDate) return false;
        const tradeDate = normalizeReplayCutoffDate(t.date);
        if (!tradeDate || tradeDate > cutoffDate) return false;
      }
      const trAcct = t.accountType === 'sim' ? 'sim' : 'real';
      return acctFilter === 'all' ? true : trAcct === acctFilter;
    });

  const runFifoForAccount = (arr) => {
    const lots = [];
    for (const t of arr) {
      if (t.side === 'BUY') {
        lots.push({ remainingQty: t.quantity, price: t.price, stopLossPrice: t.stopLossPrice });
      } else {
        let rem = t.quantity;
        while (rem > 0 && lots.length > 0) {
          const take = Math.min(rem, lots[0].remainingQty);
          lots[0].remainingQty -= take;
          rem -= take;
          if (lots[0].remainingQty <= 0.0001) lots.shift();
        }
      }
    }
    const qty = round2(lots.reduce((s, l) => s + l.remainingQty, 0)) || 0;
    const cost = lots.reduce((s, l) => s + l.remainingQty * l.price, 0);
    const stops = lots.map((l) => Number(l.stopLossPrice)).filter((v) => Number.isFinite(v) && v > 0);
    return {
      holdingQty: qty,
      avgCostPrice: qty > 0 ? cost / qty : null,
      stopLossPrice: qty > 0 && stops.length > 0 ? round2(Math.max(...stops)) : null,
    };
  };

  const realSummary = runFifoForAccount(matched.filter((t) => (t.accountType === 'sim' ? 'sim' : 'real') === 'real'));
  const simSummary = runFifoForAccount(matched.filter((t) => (t.accountType === 'sim' ? 'sim' : 'real') === 'sim'));

  let holdingQty = 0;
  let avgCostPrice = null;
  let stopLossPrice = null;
  let multiAccountConflict = false;

  if (acctFilter === 'real') {
    ({ holdingQty, avgCostPrice, stopLossPrice } = realSummary);
  } else if (acctFilter === 'sim') {
    ({ holdingQty, avgCostPrice, stopLossPrice } = simSummary);
  } else {
    // all 模式：严禁实盘与模拟跨账撮合；两账户均有持仓时置 multiAccountConflict 提示按单账户查看成本/止损线
    holdingQty = round2(realSummary.holdingQty + simSummary.holdingQty) || 0;
    if (realSummary.holdingQty > 0 && simSummary.holdingQty > 0) {
      multiAccountConflict = true;
      avgCostPrice = null;
      stopLossPrice = null;
    } else if (realSummary.holdingQty > 0) {
      avgCostPrice = realSummary.avgCostPrice;
      stopLossPrice = realSummary.stopLossPrice;
    } else if (simSummary.holdingQty > 0) {
      avgCostPrice = simSummary.avgCostPrice;
      stopLossPrice = simSummary.stopLossPrice;
    }
  }

  return {
    code: norm,
    accountType: acctFilter,
    multiAccountConflict,
    accounts: { real: realSummary, sim: simSummary },
    markers: matched.map((t) => ({
      id: t.id,
      date: t.date,
      time: t.time,
      side: t.side,
      accountType: t.accountType === 'sim' ? 'sim' : 'real',
      price: t.price,
      quantity: t.quantity,
      emotionTag: t.emotionTag,
      cardIds: t.cardIds,
      note: t.note,
    })),
    holdingQty,
    avgCostPrice,
    stopLossPrice,
    ...(replayActive ? { replayMode: true, asOfDate: cutoffDate } : {}),
  };
}

module.exports = {
  EMOTION_TAGS,
  loadRawTradeLedger,
  addTrades,
  updateTrade,
  deleteTrade,
  updateTradeSettings,
  parseBrokerCsvText,
  parseTradesWithAi,
  computeTradeLedgerAnalytics,
  getTradeMarkersForSymbol,
};
