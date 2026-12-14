'use strict';

/**
 * P2-3：交互 K 线手动自定义画线持久化 + 自定义画线突破/破位实时预警检测
 * 支持三类专业画线：
 * - trendline：两点斜率趋势线（支持向右自动射线延展，实时检测收盘价突破/跌破斜线！）
 * - hline：水平支撑/压力预警线（支持上穿/下破/双向实时触发！）
 * - note：K 线关键节点文字批注
 */

const fs = require('node:fs');
const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');

const { stateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const DRAWINGS_PATH = stateFile('chart-drawings.local.json');

const ALLOWED_DRAWING_TYPES = new Set([
  'hline',
  'trendline',
  'note',
  'rayLine',
  'straightLine',
  'segment',
  'parallelStraightLine',
  'priceChannelLine',
  'fibonacciLine',
  'measure',
  'priceLine',
  'rect',
  'text',
]);

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function loadAllDrawingsStore() {
  let raw;
  try {
    raw = fs.readFileSync(DRAWINGS_PATH, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { updatedAt: null, byKey: Object.create(null), versions: Object.create(null) };
  }
  const store = JSON.parse(raw);
  if (!store?.byKey || typeof store.byKey !== 'object' || Array.isArray(store.byKey)) {
    throw new Error('无效的画线存储文件');
  }
  return {
    updatedAt: store.updatedAt || null,
    byKey: Object.assign(Object.create(null), store.byKey),
    versions: Object.assign(Object.create(null), store.versions),
  };
}

function saveAllDrawingsStore(store) {
  const payload = { ...store, updatedAt: nowOffsetISO() };
  atomicWriteFileSync(DRAWINGS_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function normalizePoint(pt) {
  if (!pt || typeof pt !== 'object' || pt.timestamp == null || pt.value == null) return null;
  const timestamp = Number(pt.timestamp);
  const value = Number(pt.value);
  if (!Number.isFinite(timestamp) || !Number.isFinite(value)) return null;
  const out = { timestamp, value };
  if (pt.dataIndex != null && Number.isFinite(Number(pt.dataIndex))) {
    out.dataIndex = Math.max(0, Math.floor(Number(pt.dataIndex)));
  }
  return out;
}

function normalizeDrawing(d, idx) {
  if (!d || !ALLOWED_DRAWING_TYPES.has(d.type)) return null;
  const base = {
    id: String(d.id || `drw-${Date.now()}-${idx}`),
    type: String(d.type),
    color: String(d.color || (d.type === 'hline' ? '#d97706' : '#2563eb')),
    label: d.label != null ? String(d.label).trim() : '',
    createdAt: d.createdAt || nowOffsetISO(),
    updatedAt: d.updatedAt || d.createdAt || nowOffsetISO(),
  };
  if (d.kind) base.kind = String(d.kind);
  if (d.rawOverlayName) base.rawOverlayName = String(d.rawOverlayName);
  if (d.styles && typeof d.styles === 'object') base.styles = d.styles;
  const points = Array.isArray(d.points) ? d.points.map(normalizePoint).filter(Boolean) : [];
  if (points.length > 0) base.points = points;
  if (d.alertEnabled === false) base.alertEnabled = false;
  else if (d.alertEnabled !== undefined || d.type === 'hline' || d.type === 'trendline') base.alertEnabled = true;
  if (['above', 'below', 'both'].includes(d.alertDirection)) {
    base.alertDirection = d.alertDirection;
  } else if (d.type === 'hline' || d.type === 'trendline') {
    base.alertDirection = 'both';
  }

  if (d.type === 'hline' || d.type === 'priceLine') {
    if (d.price != null && Number.isFinite(Number(d.price))) base.price = d.type === 'hline' ? round2(d.price) : Number(d.price);
    if (d.date) base.date = String(d.date);
  } else if (d.type === 'note' || d.type === 'text') {
    if (d.date) base.date = String(d.date);
    if (d.price != null && Number.isFinite(Number(d.price))) base.price = d.type === 'note' ? round2(d.price) : Number(d.price);
    if (d.text) base.text = String(d.text).trim();
  } else if (d.type === 'trendline') {
    if (d.date1) base.date1 = String(d.date1);
    if (d.date2) base.date2 = String(d.date2);
    if (Number.isFinite(Number(d.price1))) base.price1 = round2(d.price1);
    if (Number.isFinite(Number(d.price2))) base.price2 = round2(d.price2);
    if (d.extendRight !== false) base.extendRight = true;
    else base.extendRight = false;
  } else {
    if (d.price != null && Number.isFinite(Number(d.price))) base.price = Number(d.price);
  }
  return base;
}

function makeKey(secid, timeframe = 'day') {
  return `${String(secid || '').trim()}::${String(timeframe || 'day').trim()}`;
}

function drawingVersion(store, key) {
  const version = store.versions[key];
  return Number.isSafeInteger(version) && version >= 0 ? version : 0;
}

function getChartDrawings(secid, timeframe = 'day') {
  const store = loadAllDrawingsStore();
  const key = makeKey(secid, timeframe);
  return {
    ok: true,
    secid,
    timeframe,
    drawings: Array.isArray(store.byKey[key]) ? store.byKey[key] : [],
    version: drawingVersion(store, key),
    updatedAt: store.updatedAt,
  };
}

function saveChartDrawings(secid, timeframe = 'day', drawings = [], baseVersion) {
  if (!secid) throw new Error('缺少 secid');
  const store = loadAllDrawingsStore();
  const key = makeKey(secid, timeframe);
  const currentVersion = drawingVersion(store, key);
  if (baseVersion !== undefined && baseVersion !== currentVersion) {
    throw Object.assign(new Error('画线已更新，请重新加载'), { statusCode: 409 });
  }
  const cleaned = (Array.isArray(drawings) ? drawings : [])
    .map((d, idx) => normalizeDrawing(d, idx))
    .filter(Boolean);
  store.byKey[key] = cleaned;
  const version = currentVersion + 1;
  store.versions[key] = version;
  const saved = saveAllDrawingsStore(store);
  return { ok: true, secid, timeframe, drawings: cleaned, version, updatedAt: saved.updatedAt };
}

/**
 * 评估某标的当前 K 线是否触发了用户手动画出的趋势线或水平预警线
 */
function evaluateDrawingsOnKlines(secid, stockName, drawings, klines) {
  if (!Array.isArray(drawings) || drawings.length === 0 || !Array.isArray(klines) || klines.length < 2) {
    return [];
  }
  const latest = klines[klines.length - 1];
  const prev = klines[klines.length - 2];
  const lastIdx = klines.length - 1;
  const prevIdx = klines.length - 2;
  const alerts = [];

  for (const d of drawings) {
    if (d.alertEnabled === false) continue;

    if (d.type === 'hline' && Number.isFinite(d.price) && d.price > 0) {
      const crossedUp = prev.close < d.price && latest.close >= d.price;
      const crossedDown = prev.close > d.price && latest.close <= d.price;
      if (crossedUp && (d.alertDirection === 'above' || d.alertDirection === 'both')) {
        alerts.push({
          id: `drw-alert-${d.id}`,
          ruleId: `drawing-${d.id}`,
          secid,
          stockName: stockName || secid,
          ruleName: `手动水平线向上突破（${d.label || d.price}）`,
          actualValue: round2(latest.close),
          ruleCondition: 'price_above',
          threshold: d.price,
          severity: 'high',
          actionAdvice: `收盘价 ${latest.close} 站上你手动画出的水平线 ${d.price}，关注放量突破确认！`,
        });
      } else if (crossedDown && (d.alertDirection === 'below' || d.alertDirection === 'both')) {
        alerts.push({
          id: `drw-alert-${d.id}`,
          ruleId: `drawing-${d.id}`,
          secid,
          stockName: stockName || secid,
          ruleName: `手动水平线向下跌破（${d.label || d.price}）`,
          actualValue: round2(latest.close),
          ruleCondition: 'price_below',
          threshold: d.price,
          severity: 'high',
          actionAdvice: `收盘价 ${latest.close} 跌破你手动画出的支撑/防守线 ${d.price}，严守止损或防守纪律！`,
        });
      }
    }

    if (d.type === 'trendline' && d.date1 && d.date2 && Number.isFinite(d.price1) && Number.isFinite(d.price2)) {
      const i1 = klines.findIndex((k) => k.date === d.date1);
      const i2 = klines.findIndex((k) => k.date === d.date2);
      if (i1 >= 0 && i2 >= 0 && i1 !== i2) {
        const slope = (d.price2 - d.price1) / (i2 - i1);
        const lineAtPrev = d.price1 + slope * (prevIdx - i1);
        const lineAtLast = d.price1 + slope * (lastIdx - i1);
        const isUpSlope = slope >= 0;
        // Drop binary rounding noise at exact trigger prices (e.g. 10 × 1.005 = 10.05).
        const lowerTrigger = Number((lineAtLast * 0.995).toPrecision(15));
        const upperTrigger = Number((lineAtLast * 1.005).toPrecision(15));
        const brokeDown = prev.close >= lineAtPrev * 0.998 && latest.close < lowerTrigger;
        const brokeUp = prev.close <= lineAtPrev * 1.002 && latest.close > upperTrigger;

        if (brokeDown && (d.alertDirection === 'below' || d.alertDirection === 'both')) {
          alerts.push({
            id: `drw-alert-${d.id}`,
            ruleId: `drawing-${d.id}`,
            secid,
            stockName: stockName || secid,
            ruleName: `手动${isUpSlope ? '上升' : ''}趋势线跌破（${d.label || '自绘斜线'} @ ${round2(lineAtLast)}）`,
            actualValue: round2(latest.close),
            threshold: round2(lineAtLast),
            ruleCondition: 'price_lt',
            triggerThreshold: lowerTrigger,
            severity: 'high',
            actionAdvice: `现价 ${latest.close} 有效跌破你手绘趋势线映射位 ${round2(lineAtLast)}，警惕趋势转弱！`,
          });
        } else if (brokeUp && (d.alertDirection === 'above' || d.alertDirection === 'both')) {
          alerts.push({
            id: `drw-alert-${d.id}`,
            ruleId: `drawing-${d.id}`,
            secid,
            stockName: stockName || secid,
            ruleName: `手动${!isUpSlope ? '下降压制' : ''}趋势线突破（${d.label || '自绘斜线'} @ ${round2(lineAtLast)}）`,
            actualValue: round2(latest.close),
            threshold: round2(lineAtLast),
            ruleCondition: 'price_gt',
            triggerThreshold: upperTrigger,
            severity: 'medium',
            actionAdvice: `现价 ${latest.close} 向上突破你手绘趋势线映射位 ${round2(lineAtLast)}，观察量能配合确认！`,
          });
        }
      }
    }
  }
  return alerts.map(alert => ({ ...alert, price: latest.close, barTime: latest.date ?? null }));
}

/**
 * 定时巡检用：扫描所有已存日线画线标的
 */
async function evaluateAllDrawingAlerts(stockScans = []) {
  const store = loadAllDrawingsStore();
  const scanNameMap = new Map(stockScans.map((s) => [s.secid, s.name]));
  const allAlerts = [];
  for (const [key, list] of Object.entries(store.byKey || {})) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const [secid, tf] = key.split('::');
    if (!secid || tf !== 'day') continue;
    const hasAlertable = list.some((d) => d.alertEnabled !== false && (d.type === 'hline' || d.type === 'trendline'));
    if (!hasAlertable) continue;
    try {
      const marketKind = secid.startsWith('105.') || secid.startsWith('106.') || secid.startsWith('107.') ? 'US' : secid.startsWith('116.') ? 'HK' : 'CN';
      const klines = await fetchMultiTimeframeKlines(secid, marketKind, 'day');
      const hits = evaluateDrawingsOnKlines(secid, scanNameMap.get(secid) || secid, list, klines);
      allAlerts.push(...hits);
    } catch {
      // ignore single symbol failure
    }
  }
  return allAlerts;
}

module.exports = {
  getChartDrawings,
  saveChartDrawings,
  evaluateDrawingsOnKlines,
  evaluateAllDrawingAlerts,
};
