'use strict';

/**
 * P0-1：研判假设自动 T+5/T+20/T+60 绩效追踪 + 否决观察池（Veto Ledger）+ 盘前预检收件箱（Preflight Inbox）
 * - 借鉴 ai-mock-trade journal.ts / review-guide.md / preflight.ts：
 *   1) 自动拉取台账每份研判（#001–#015...）自研判日至今的真实价格走势与评分校准曲线；
 *   2) 记录被否决/放弃的候选标的（Veto Ledger），自动对比「看多研判 vs 否决标的」T+5/T+20 表现，防标准过严踏空；
 *   3) 零 Token 生成「今日盘前预检收件箱」：到期假设、卡片-规则漂移、未归档复盘、监管红线、待拍板建议一网打尽。
 */

const fs = require('node:fs');
const { equitySession, marketForSymbol } = require('./equity-session-calendar.cjs');
const path = require('node:path');
const { resolveStockQuery } = require('./stock-researcher.cjs');
const { fetchDailyKlinesRobust } = require('./watchlist-service.cjs');
const { loadRegulatoryWatchlist } = require('./reconcile-service.cjs');

const { stateFile, workspaceStateFile, workspaceStateFileReadOnly } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const CACHE_PATH = stateFile('judgment-prices.cache.json');

function getVetoReadPath() {
  return workspaceStateFileReadOnly('veto-ledger.local.json');
}

function getVetoWritePath() {
  return workspaceStateFile('veto-ledger.local.json');
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round1(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(1)) : null;
}

/**
 * 严格解析有限数值：null / undefined / '' / boolean / 非数值严格返回 null，绝不隐式转成 0
 */
function parseFiniteNumberOrNull(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/%$/, '').trim();
    if (!cleaned) return null;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  return null;
}

const MIN_MEANINGFUL_SAMPLE = 20;

function normalizeJudgmentDirection(recordOrRaw, fallbackScore = null) {
  const raw =
    recordOrRaw && typeof recordOrRaw === 'object'
      ? recordOrRaw.direction ?? recordOrRaw.stance ?? recordOrRaw.directionLabel ?? ''
      : recordOrRaw;
  const s = String(raw || '').trim().toLowerCase();
  if (s) {
    if (/^(?:bull|bullish|long|buy|positive)$/.test(s) || /看多|偏多|积极|多头/.test(s)) return 'bullish';
    if (/^(?:bear|bearish|short|sell|cautious|avoid|negative)$/.test(s) || /看空|偏空|谨慎|空头|回避/.test(s)) return 'bearish';
    if (/^(?:neutral|hold|wait|watch|flat)$/.test(s) || /中性|观望|观察/.test(s)) return 'neutral';
  }
  const rawMarkdown = recordOrRaw && typeof recordOrRaw === 'object' ? String(recordOrRaw.rawMarkdown || '') : '';
  if (rawMarkdown) {
    const m = rawMarkdown.match(/-\s*研判方向[：:]\s*([^\n]+)/);
    if (m) return normalizeJudgmentDirection(m[1], null);
  }
  const score = parseFiniteNumberOrNull(
    recordOrRaw && typeof recordOrRaw === 'object' ? recordOrRaw.score : fallbackScore
  );
  if (score !== null) {
    if (score >= 7.0) return 'bullish';
    if (score < 6.0) return 'bearish';
    return 'neutral';
  }
  return 'neutral';
}

function directionLabelZh(dir) {
  if (dir === 'bullish') return '看多';
  if (dir === 'bearish') return '谨慎/看空';
  return '中性观望';
}

const EVIDENCE_STATUS_FAILED_EXACT = new Set([
  'failed',
  'fail',
  'false',
  'rejected',
  'verified_fail',
  '未通过',
  '不通过',
  '核验未通过',
  '已核验未通过',
  '验证未通过',
  '失败',
  '核验失败',
  '验证失败',
  '证伪',
  '已证伪',
  '驳回',
  '否决',
]);

const EVIDENCE_STATUS_PENDING_EXACT = new Set([
  'pending',
  'unverified',
  'waiting',
  'unknown',
  'inconclusive',
  '待核',
  '待核验',
  '待验证',
  '未核',
  '未核验',
  '未验证',
  '待定',
  '未知',
]);

const EVIDENCE_STATUS_PASSED_EXACT = new Set([
  'verified',
  'passed',
  'pass',
  'ok',
  'true',
  'verified_pass',
  '通过',
  '已通过',
  '核验通过',
  '已核验通过',
  '验证通过',
  '已验证通过',
  '已核验',
  '已验证',
  '成立',
]);

function normalizeEvidenceStatus(recordOrRaw) {
  const raw =
    recordOrRaw && typeof recordOrRaw === 'object'
      ? recordOrRaw.evidenceStatus ?? recordOrRaw.evidenceCheck ?? recordOrRaw.verificationStatus ?? ''
      : recordOrRaw;
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'pending';
  if (EVIDENCE_STATUS_FAILED_EXACT.has(s)) return 'failed';
  if (EVIDENCE_STATUS_PENDING_EXACT.has(s)) return 'pending';
  if (EVIDENCE_STATUS_PASSED_EXACT.has(s)) return 'passed';
  return 'pending';
}

function isJudgmentExcludedFromStats(record) {
  if (!record || typeof record !== 'object') return { excluded: true, isSimulation: false, degradedDraft: false };
  const rawMd = String(record.rawMarkdown || '');
  const isSimulation = Boolean(
    record.isSimulation === true ||
      String(record.accountType || '').toLowerCase() === 'sim' ||
      /isSimulation\s*[:=]\s*true|模拟盘研判/i.test(rawMd)
  );
  const degradedDraft = Boolean(
    record.degradedDraft === true ||
      record.qualityGate?.degradedDraft === true ||
      /degradedDraft\s*[:=]\s*true|降级草稿标记/i.test(rawMd)
  );
  const isLegacyRef = Boolean(record.isLegacyRef === true);
  return {
    excluded: isSimulation || degradedDraft || isLegacyRef,
    isSimulation,
    degradedDraft,
    isLegacyRef,
  };
}

function normalizeTargetGroupKey(record) {
  const code = String(record?.stockCode || record?.code || '')
    .trim()
    .toUpperCase()
    .replace(/\.(SH|SZ|BJ|HK|US)$/i, '');
  if (code) return `code:${code}`;
  const secid = String(record?.secid || '').trim().toUpperCase();
  if (secid) return `secid:${secid}`;
  const name = String(record?.stockName || record?.target || '')
    .replace(/[（(][^）)]*[）)]/g, '')
    .trim()
    .toUpperCase();
  return name ? `name:${name}` : `id:${record?.id || record?.recordKey || 'unknown'}`;
}

/**
 * 研判版本留痕与同标的反向研判自动失效截尾（保留完整旧历史，严禁覆盖销毁）
 */
function resolveJudgmentVersionLifecycle(judgments = []) {
  const list = Array.isArray(judgments) ? judgments : [];
  const annotated = list.map((item, idx) => {
    const excl = isJudgmentExcludedFromStats(item);
    const direction = normalizeJudgmentDirection(item);
    return {
      ...item,
      _origIdx: idx,
      direction,
      directionLabel: directionLabelZh(direction),
      isSimulation: excl.isSimulation,
      degradedDraft: excl.degradedDraft,
      lifecycleStatus: excl.isSimulation
        ? 'simulation'
        : excl.degradedDraft
        ? 'degraded_draft'
        : item.lifecycleStatus || 'active',
      versionNo: Number.isInteger(item.versionNo) ? item.versionNo : 1,
      versionCount: 1,
      supersedesId: item.supersedesId || null,
      supersededById: item.supersededById || null,
      invalidatedAt: item.invalidatedAt || null,
      truncatedAt: item.truncatedAt || item.windowTruncatedAt || item.invalidatedAt || null,
      windowTruncatedAt: item.windowTruncatedAt || item.truncatedAt || item.invalidatedAt || null,
      invalidatedById: item.invalidatedById || item.invalidatedBy || null,
      invalidationReason: item.invalidationReason || null,
    };
  });

  const groups = new Map();
  for (const item of annotated) {
    const key = normalizeTargetGroupKey(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  for (const group of groups.values()) {
    group.sort((a, b) => {
      const da = String(a.date || '');
      const db = String(b.date || '');
      if (da !== db) return da.localeCompare(db);
      const ca = String(a.createdAt || '');
      const cb = String(b.createdAt || '');
      if (ca !== cb) return ca.localeCompare(cb);
      return a._origIdx - b._origIdx;
    });

    const formalItems = group.filter((x) => !x.isSimulation && !x.degradedDraft && !x.isLegacyRef);
    const totalVersions = formalItems.length;
    const openDirectional = [];
    let prevFormal = null;

    for (let i = 0; i < formalItems.length; i++) {
      const cur = formalItems[i];
      cur.versionNo = i + 1;
      cur.versionCount = totalVersions;
      if (prevFormal && !cur.supersedesId) {
        cur.supersedesId = prevFormal.id || prevFormal.recordKey || `v${i}`;
      }
      if (prevFormal && !prevFormal.supersededById) {
        prevFormal.supersededById = cur.id || cur.recordKey || `v${i + 1}`;
      }

      if (cur.direction === 'bullish' || cur.direction === 'bearish') {
        const oppositeDir = cur.direction === 'bullish' ? 'bearish' : 'bullish';
        const cutoffDate = cur.date || cur.createdAt || null;
        const curRefId = cur.id || cur.recordKey || null;
        for (let k = openDirectional.length - 1; k >= 0; k--) {
          const openItem = openDirectional[k];
          if (openItem.direction === oppositeDir && openItem.lifecycleStatus === 'active') {
            openItem.lifecycleStatus = 'invalidated';
            openItem.invalidatedAt = cutoffDate;
            openItem.truncatedAt = cutoffDate;
            openItem.windowTruncatedAt = cutoffDate;
            openItem.invalidatedById = curRefId;
            openItem.invalidationReason = 'opposite_judgment';
            if (!openItem.supersededById) {
              openItem.supersededById = curRefId;
            }
            openDirectional.splice(k, 1);
          }
        }
        if (cur.lifecycleStatus === 'active') {
          openDirectional.push(cur);
        }
      }
      prevFormal = cur;
    }
  }

  return annotated
    .sort((a, b) => a._origIdx - b._origIdx)
    .map(({ _origIdx, ...rest }) => rest);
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

// ============================================================================
// 1. 轻量 K 线缓存（避免重复拉取历史价格导致页面变慢，TTL 15 分钟）
// ============================================================================

let memKlineCache = null;
let memKlineCacheSig = null;

function loadKlineCache() {
  try {
    if (fs.existsSync(CACHE_PATH)) {
      const st = fs.statSync(CACHE_PATH);
      const sig = `${st.mtimeMs}:${st.size}`;
      if (memKlineCache && memKlineCacheSig === sig) return memKlineCache;
      memKlineCache = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8')) || {};
      memKlineCacheSig = sig;
      return memKlineCache;
    }
  } catch {
    // ignore
  }
  if (memKlineCache) return memKlineCache;
  memKlineCache = {};
  memKlineCacheSig = null;
  return memKlineCache;
}

function saveKlineCache(cache) {
  try {
    atomicWriteFileSync(CACHE_PATH, JSON.stringify(cache), 'utf8');
    const st = fs.statSync(CACHE_PATH);
    memKlineCache = cache;
    memKlineCacheSig = `${st.mtimeMs}:${st.size}`;
  } catch {
    // non-fatal
  }
}

async function getDailySeriesForQuery(queryKey, forceRefresh = false) {
  const cleanKey = String(queryKey || '').trim();
  if (!cleanKey) return null;
  const cache = loadKlineCache();
  const hit = cache[cleanKey];
  const now = Date.now();
  if (!forceRefresh && hit && now - (hit.ts || 0) < 15 * 60 * 1000 && Array.isArray(hit.klines) && hit.klines.length > 0) {
    return {
      ...hit,
      isStaleFallback: false,
      fetchedAt: hit.fetchedAt || (hit.ts ? new Date(hit.ts).toISOString() : null),
    };
  }

  try {
    const resolved = await resolveStockQuery(cleanKey);
    if (!resolved || !resolved.secid) return null;
    const klines = await fetchDailyKlinesRobust(resolved.secid, resolved.marketKind || 'CN', 260);
    if (!Array.isArray(klines) || klines.length === 0) return null;
    const rec = {
      ts: now,
      fetchedAt: nowOffsetISO(),
      isStaleFallback: false,
      secid: resolved.secid,
      code: resolved.code,
      secuCode: resolved.secuCode,
      name: resolved.name,
      marketKind: resolved.marketKind || 'CN',
      currency: resolved.currency || 'CNY',
      klines: klines.map((k) => ({ date: k.date, close: k.close, high: k.high, low: k.low })),
    };
    cache[cleanKey] = rec;
    saveKlineCache(cache);
    return rec;
  } catch (err) {
    if (hit && Array.isArray(hit.klines) && hit.klines.length > 0) {
      return {
        ...hit,
        isStaleFallback: true,
        staleError: err?.message || '行情刷新失败，回退至历史缓存',
        fetchedAt: hit.fetchedAt || (hit.ts ? new Date(hit.ts).toISOString() : null),
      };
    }
    return null;
  }
}

/**
 * 基于日 K 序列计算某起始日期后的 T+1 / T+5 / T+20 / T+60 / 至今收益、最大涨幅、最大回撤、
 * 失效截尾窗口与按方向/可观测窗 MAE（看多取最大不利下撤，看空取最大不利上冲，无有效路径为 null）
 */
function computeForwardPerformance(klines, baseDate, options = {}) {
  const truncateAt = typeof options.truncateAt === 'string' && options.truncateAt.trim()
    ? options.truncateAt.trim()
    : typeof options.endDate === 'string' && options.endDate.trim()
    ? options.endDate.trim()
    : null;
  const rawDir = options.direction ? normalizeJudgmentDirection(options.direction, null) : null;

  if (!Array.isArray(klines) || klines.length === 0 || !baseDate) {
    return {
      matched: false,
      entryDate: null,
      entryPrice: null,
      latestDate: null,
      latestPrice: null,
      tradingDaysElapsed: 0,
      observableWindowDays: 0,
      truncated: Boolean(truncateAt),
      windowEndDate: truncateAt,
      retT1Pct: null,
      retT5Pct: null,
      retT20Pct: null,
      retT60Pct: null,
      retSincePct: null,
      maxGainPct: null,
      maxDrawdownPct: null,
      maxAdverseFromEntryPct: null,
      maePct: null,
      maeDetail: null,
    };
  }

  const effectiveKlines = truncateAt ? klines.filter((k) => k && k.date <= truncateAt) : klines;
  if (effectiveKlines.length === 0) {
    return { matched: false, truncated: Boolean(truncateAt), windowEndDate: truncateAt, maePct: null, maeDetail: null };
  }
  if (baseDate < effectiveKlines[0].date || baseDate > effectiveKlines[effectiveKlines.length - 1].date) {
    return { matched: false, truncated: Boolean(truncateAt), windowEndDate: truncateAt, maePct: null, maeDetail: null };
  }
  const startIdx = effectiveKlines.findIndex((k) => k.date >= baseDate);
  const entry = effectiveKlines[startIdx];
  const latest = effectiveKlines[effectiveKlines.length - 1];
  if (!entry || !entry.close || entry.close <= 0) {
    return { matched: false, truncated: Boolean(truncateAt), windowEndDate: truncateAt, maePct: null, maeDetail: null };
  }

  const pctAt = (offset) => {
    const idx = startIdx + offset;
    if (idx >= effectiveKlines.length) return null;
    const close = effectiveKlines[idx].close;
    return close > 0 ? round2(((close - entry.close) / entry.close) * 100) : null;
  };

  let maxHigh = entry.close;
  let minLow = entry.close;
  let postEntryMaxHigh = -Infinity;
  let postEntryMinLow = Infinity;
  let postEntryCount = 0;
  let peakClose = entry.close;
  let worstDrawdown = 0;
  let validCloses = true, validHighs = true, validLows = true;
  for (let i = startIdx + 1; i < effectiveKlines.length; i++) {
    postEntryCount += 1;
    const close = effectiveKlines[i].close;
    if (close > 0) {
      peakClose = Math.max(peakClose, close);
      worstDrawdown = Math.min(worstDrawdown, (close / peakClose - 1) * 100);
    } else validCloses = false;
    if (effectiveKlines[i].high > 0) {
      maxHigh = Math.max(maxHigh, effectiveKlines[i].high);
      postEntryMaxHigh = Math.max(postEntryMaxHigh, effectiveKlines[i].high);
    } else validHighs = false;
    if (effectiveKlines[i].low > 0) {
      minLow = Math.min(minLow, effectiveKlines[i].low);
      postEntryMinLow = Math.min(postEntryMinLow, effectiveKlines[i].low);
    } else validLows = false;
  }

  // 按方向与实际可观测窗口计算 MAE（看多取最大不利下撤 <= 0，看空取最大不利上冲 <= 0，无有效路径/中性为 null）
  let maePct = null;
  let maeDetail = null;
  if (postEntryCount > 0) {
    if (rawDir === 'bullish' && validLows && Number.isFinite(postEntryMinLow)) {
      const rawMove = ((postEntryMinLow - entry.close) / entry.close) * 100;
      maePct = Math.min(0, round2(rawMove));
      maeDetail = {
        direction: 'bullish',
        entryPrice: round2(entry.close),
        worstPrice: round2(postEntryMinLow),
        adverseExcursionPct: round2(Math.abs(maePct)),
        observableBars: postEntryCount,
        windowStartDate: entry.date,
        windowEndDate: latest.date,
        truncated: Boolean(truncateAt),
      };
    } else if (rawDir === 'bearish' && validHighs && Number.isFinite(postEntryMaxHigh)) {
      const rawMove = ((entry.close - postEntryMaxHigh) / entry.close) * 100;
      maePct = Math.min(0, round2(rawMove));
      maeDetail = {
        direction: 'bearish',
        entryPrice: round2(entry.close),
        worstPrice: round2(postEntryMaxHigh),
        adverseExcursionPct: round2(Math.abs(maePct)),
        observableBars: postEntryCount,
        windowStartDate: entry.date,
        windowEndDate: latest.date,
        truncated: Boolean(truncateAt),
      };
    }
  }

  return {
    matched: true,
    entryDate: entry.date,
    entryPrice: round2(entry.close),
    latestDate: latest.date,
    latestPrice: latest.close > 0 ? round2(latest.close) : null,
    tradingDaysElapsed: Math.max(0, effectiveKlines.length - 1 - startIdx),
    observableWindowDays: postEntryCount,
    truncated: Boolean(truncateAt),
    windowEndDate: latest.date,
    retT1Pct: pctAt(1),
    retT5Pct: pctAt(5),
    retT20Pct: pctAt(20),
    endT5: effectiveKlines[startIdx + 5]?.date ?? null,
    endT20: effectiveKlines[startIdx + 20]?.date ?? null,
    retT60Pct: pctAt(60),
    retSincePct: pctAt(effectiveKlines.length - 1 - startIdx),
    maxGainPct: validHighs ? round2(((maxHigh - entry.close) / entry.close) * 100) : null,
    maxDrawdownPct: validCloses ? round2(worstDrawdown) : null,
    maxAdverseFromEntryPct: validLows ? round2(((minLow - entry.close) / entry.close) * 100) : null,
    maePct,
    maeDetail,
  };
}

function computeDirectionalMae(klines, baseDate, direction, options = {}) {
  const perf = computeForwardPerformance(klines, baseDate, { ...options, direction });
  return {
    matched: Boolean(perf.matched),
    maePct: perf.maePct ?? null,
    maeDetail: perf.maeDetail ?? null,
    observableWindowDays: perf.observableWindowDays ?? 0,
    windowEndDate: perf.windowEndDate ?? null,
    truncated: Boolean(perf.truncated),
  };
}

/**
 * 研判双口径基准统计核心纯函数（严格对齐 01 §6.4 固定公式、排除规则与小样本护栏）：
 * 1) 严格排除所有 isSimulation === true 与 degradedDraft === true 记录（不入任何分母）；
 * 2) 并列输出 4 项独立口径与精确分子/分母：
 *    - evidencePassRatePct（证据核验通过率：仅计 passed/failed，pending 单列 pendingEvidenceCount）
 *    - positiveReturnRatePct（绝对正收益占比：仅计有标的收益记录）
 *    - outperformRatePct（相对基准胜出占比：标的+基准双齐分母，含中性观望，缺基准排除绝不填 0%）
 *    - directionAccuracyPct（Alpha 方向正确率：标的+基准双齐且方向非中性分母，看多跑赢/看空跑输为对）
 * 3) 双口径小样本噪音护栏（MIN_MEANINGFUL_SAMPLE = 20）：总样本与方向双齐样本独立计数判断；
 * 4) ratingMonotonicity 仅在三档（高/中/低）均非空时输出结论，有空档输出 null + status='insufficient_buckets'。
 */
function computeJudgmentDualMetricStats(records = [], options = {}) {
  const minSample = Number.isInteger(options.minMeaningfulSample) && options.minMeaningfulSample > 0
    ? options.minMeaningfulSample
    : MIN_MEANINGFUL_SAMPLE;
  const list = Array.isArray(records) ? records : [];

  let excludedSimulationCount = 0;
  let excludedDegradedDraftCount = 0;
  let excludedLegacyCount = 0;
  const formal = [];

  for (const r of list) {
    const excl = isJudgmentExcludedFromStats(r);
    if (excl.excluded) {
      if (excl.isSimulation) excludedSimulationCount += 1;
      if (excl.degradedDraft) excludedDegradedDraftCount += 1;
      if (excl.isLegacyRef) excludedLegacyCount += 1;
      continue;
    }
    formal.push(r);
  }

  let evidencePassed = 0;
  let evidenceVerifiedDenom = 0;
  let pendingEvidenceCount = 0;

  let positiveReturnNum = 0;
  let positiveReturnDenom = 0;
  let missingStockReturnCount = 0;

  let outperformNum = 0;
  let outperformDenom = 0;
  let missingPairCount = 0;

  let directionCorrectNum = 0;
  let directionDenom = 0;
  let excludedNeutralCount = 0;

  const bucketMap = {
    high: { key: 'high', label: '高分看多 (≥7.0分)', alphas: [], returns: [] },
    mid: { key: 'mid', label: '中性偏多/观望 (6.0–6.9分)', alphas: [], returns: [] },
    low: { key: 'low', label: '谨慎/偏空 (<6.0分)', alphas: [], returns: [] },
  };

  const allMaes = [];
  const bullishMaes = [];
  const bearishMaes = [];
  let invalidatedCount = 0;

  for (const item of formal) {
    if (item.lifecycleStatus === 'invalidated') invalidatedCount += 1;

    const dir = normalizeJudgmentDirection(item);
    const evStatus = normalizeEvidenceStatus(item);
    if (evStatus === 'passed') {
      evidencePassed += 1;
      evidenceVerifiedDenom += 1;
    } else if (evStatus === 'failed') {
      evidenceVerifiedDenom += 1;
    } else {
      pendingEvidenceCount += 1;
    }

    const stockRet = parseFiniteNumberOrNull(
      item.stockReturnPct ?? item.retSincePct ?? item.returnPct ?? item.perf?.retSincePct
    );
    const benchRet = parseFiniteNumberOrNull(
      item.benchmarkReturnPct ?? item.benchmarkRetPct ?? item.benchmarkRetSincePct
    );

    if (stockRet !== null) {
      positiveReturnDenom += 1;
      if (stockRet > 0) positiveReturnNum += 1;
    } else {
      missingStockReturnCount += 1;
    }

    if (stockRet !== null && benchRet !== null) {
      outperformDenom += 1;
      const excess = stockRet - benchRet;
      if (excess > 0) outperformNum += 1;

      if (dir === 'bullish' || dir === 'bearish') {
        directionDenom += 1;
        const isCorrect = dir === 'bullish' ? excess > 0 : excess < 0;
        if (isCorrect) directionCorrectNum += 1;
      } else {
        excludedNeutralCount += 1;
      }

      // 评级分档单调性桶（优先使用显式 ratingBucket / 数值 score，其次按方向映射）
      let bucketKey = null;
      if (item.ratingBucket && bucketMap[item.ratingBucket]) {
        bucketKey = item.ratingBucket;
      } else {
        const sc = parseFiniteNumberOrNull(item.score);
        if (sc !== null) {
          bucketKey = sc >= 7.0 ? 'high' : sc >= 6.0 ? 'mid' : 'low';
        } else {
          bucketKey = dir === 'bullish' ? 'high' : dir === 'bearish' ? 'low' : 'mid';
        }
      }
      bucketMap[bucketKey].alphas.push(excess);
      bucketMap[bucketKey].returns.push(stockRet);
    } else {
      missingPairCount += 1;
    }

    const maeVal = parseFiniteNumberOrNull(item.maePct ?? item.perf?.maePct);
    if (maeVal !== null) {
      allMaes.push(maeVal);
      if (dir === 'bullish') bullishMaes.push(maeVal);
      else if (dir === 'bearish') bearishMaes.push(maeVal);
    }
  }

  const evidencePassRatePct = evidenceVerifiedDenom > 0 ? round1((evidencePassed / evidenceVerifiedDenom) * 100) : null;
  const positiveReturnRatePct = positiveReturnDenom > 0 ? round1((positiveReturnNum / positiveReturnDenom) * 100) : null;
  const outperformRatePct = outperformDenom > 0 ? round1((outperformNum / outperformDenom) * 100) : null;
  const directionAccuracyPct = directionDenom > 0 ? round1((directionCorrectNum / directionDenom) * 100) : null;

  const totalFormalCount = formal.length;
  const totalSampleNoiseWarning = totalFormalCount < minSample;
  const directionNoiseWarning = directionDenom < minSample;

  const mean2 = (arr) => (arr.length > 0 ? round2(arr.reduce((a, b) => a + b, 0) / arr.length) : null);
  const monoBuckets = ['high', 'mid', 'low'].map((k) => {
    const b = bucketMap[k];
    return {
      key: b.key,
      label: b.label,
      count: b.alphas.length,
      avgAlphaPct: mean2(b.alphas),
      avgReturnPct: mean2(b.returns),
    };
  });
  const allBucketsNonEmpty = monoBuckets.every((b) => b.count > 0 && b.avgAlphaPct !== null);
  let ratingMonotonicity = null;
  let ratingMonotonicityStatus = 'insufficient_buckets';
  if (allBucketsNonEmpty) {
    const [hi, mid, lo] = monoBuckets;
    const isMono = hi.avgAlphaPct >= mid.avgAlphaPct && mid.avgAlphaPct >= lo.avgAlphaPct;
    const spread = round2(hi.avgAlphaPct - lo.avgAlphaPct);
    ratingMonotonicityStatus = isMono ? 'monotonic' : 'non_monotonic';
    ratingMonotonicity = {
      monotonic: isMono,
      isMonotonic: isMono,
      status: ratingMonotonicityStatus,
      highMinusLowAlphaPp: spread,
      buckets: monoBuckets,
      summary: isMono
        ? `三档平均超额收益单调递减（高分 ${hi.avgAlphaPct}% ≥ 中性 ${mid.avgAlphaPct}% ≥ 谨慎 ${lo.avgAlphaPct}%，首尾差 ${spread >= 0 ? '+' : ''}${spread}pp）`
        : `三档平均超额收益未呈单调递减（高分 ${hi.avgAlphaPct}% / 中性 ${mid.avgAlphaPct}% / 谨慎 ${lo.avgAlphaPct}%），建议复盘评分校准标准`,
    };
  }

  return {
    minMeaningfulSample: minSample,
    totalFormalCount,
    totalSampleNoiseWarning,
    excludedCount: excludedSimulationCount + excludedDegradedDraftCount + excludedLegacyCount,
    excludedSimulationCount,
    excludedDegradedDraftCount,
    pendingEvidenceCount,
    invalidatedCount,

    evidencePassRatePct,
    evidencePass: {
      ratePct: evidencePassRatePct,
      numerator: evidencePassed,
      denominator: evidenceVerifiedDenom,
      pendingCount: pendingEvidenceCount,
      isNoiseWarning: evidenceVerifiedDenom < minSample,
      minSampleSize: minSample,
    },

    positiveReturnRatePct,
    positiveReturn: {
      ratePct: positiveReturnRatePct,
      numerator: positiveReturnNum,
      denominator: positiveReturnDenom,
      excludedMissingCount: missingStockReturnCount,
      isNoiseWarning: positiveReturnDenom < minSample,
      minSampleSize: minSample,
    },

    outperformRatePct,
    outperform: {
      ratePct: outperformRatePct,
      numerator: outperformNum,
      denominator: outperformDenom,
      excludedMissingCount: missingPairCount,
      isNoiseWarning: outperformDenom < minSample,
      minSampleSize: minSample,
    },

    directionAccuracyPct,
    directionAccuracy: {
      ratePct: directionAccuracyPct,
      numerator: directionCorrectNum,
      denominator: directionDenom,
      excludedMissingCount: missingPairCount,
      excludedNeutralCount,
      isNoiseWarning: directionNoiseWarning,
      minSampleSize: minSample,
    },

    ratingMonotonicity,
    ratingMonotonicityStatus,
    ratingMonotonicityBuckets: monoBuckets,

    avgMaePct: mean2(allMaes),
    avgBullishMaePct: mean2(bullishMaes),
    avgBearishMaePct: mean2(bearishMaes),
  };
}

// ============================================================================
// 2. 研判假设到期解析（支持 YYYY-MM-DD、YYYY-MM、相对交易日/自然日、中文日期、季度与财报季）
// ============================================================================

function lastDayOfMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function formatYmd(year, month, day) {
  const y = Number(year);
  const m = Number(month);
  if (!Number.isInteger(y) || y < 2000 || y > 2100 || !Number.isInteger(m) || m < 1 || m > 12) return null;
  const maxD = lastDayOfMonth(y, m);
  const d = day == null ? maxD : Number(day);
  if (!Number.isInteger(d) || d < 1 || d > maxD) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function isValidCalendarDate(value) {
  if (typeof value !== 'string') return false;
  const parts = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return Boolean(parts && formatYmd(parts[1], parts[2], parts[3]) === value);
}

function addCalendarDaysISO(isoDate, days) {
  if (!isValidCalendarDate(isoDate)) return null;
  const base = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return null;
  base.setUTCDate(base.getUTCDate() + Math.max(0, Number(days) || 0));
  return base.toISOString().slice(0, 10);
}

function addTradingDaysISO(isoDate, tradingDays, market = 'CN') {
  if (!isValidCalendarDate(isoDate)) return null;
  const base = new Date(`${isoDate}T00:00:00Z`);
  if (Number.isNaN(base.getTime())) return null;
  let remaining = Math.max(0, Math.round(Number(tradingDays) || 0));
  while (remaining > 0) {
    base.setUTCDate(base.getUTCDate() + 1);
    const open = equitySession(base.toISOString().slice(0, 10), market);
    if (open === null) return null;
    if (open) remaining--;
  }
  return base.toISOString().slice(0, 10);
}

function extractDueDateFromSegment(segment, fallbackBaseDate, market) {
  const clean = String(segment || '').replace(/\*\*/g, '').replace(/`/g, '').trim();
  if (!clean) return null;

  // 1) 相对窗口（含可选显式起始日，如 "自2026年11月24日起未来20个交易日" / "2026年11月24日之后60个自然日" / "第10个交易日" / "未来5个交易日"）
  const explicitStartRelRe =
    /(?:自|于)?\s*(20\d{2})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})\s*日?\s*(?:起|之后|后)[^。\n]{0,36}?(?:未来|近|最迟于第?|第)?\s*(\d{1,3})\s*(个?交易日|个?自然日|天|日)/;
  const mStartRel = clean.match(explicitStartRelRe);
  if (mStartRel) {
    const startIso = formatYmd(mStartRel[1], mStartRel[2], mStartRel[3]);
    const count = Number(mStartRel[4]);
    const unit = mStartRel[5];
    if (startIso && Number.isFinite(count) && count > 0) {
      return {
        dueDate: /交易日/.test(unit) ? addTradingDaysISO(startIso, count, market) : addCalendarDaysISO(startIso, count),
        matchedPhrase: mStartRel[0].trim(),
      };
    }
    return null;
  }

  // 纯相对天数（依赖研判日期）
  const relMatch =
    clean.match(/(?:未来|近)\s*(\d{1,3})\s*(个?交易日|个?自然日|天|日)/) ||
    clean.match(/(?:最迟于第?|第)\s*(\d{1,3})\s*(个?交易日|个?自然日)/);
  if (relMatch && isValidCalendarDate(fallbackBaseDate)) {
    const count = Number(relMatch[1]);
    const unit = relMatch[2];
    if (Number.isFinite(count) && count > 0) {
      return {
        dueDate: /交易日/.test(unit) ? addTradingDaysISO(fallbackBaseDate, count, market) : addCalendarDaysISO(fallbackBaseDate, count),
        matchedPhrase: relMatch[0].trim(),
      };
    }
  }

  // 收集该段内所有候选绝对日期/月份/季度/财报季，取最早的合理核验点
  const candidates = [];
  const pushCand = (dueDate, matchedPhrase, priority) => {
    if (!dueDate) return;
    candidates.push({ dueDate, matchedPhrase, priority });
  };

  // 2) 完整年月日：YYYY-MM-DD / YYYY/M/D / YYYY年M月D日（排除紧跟“起/之后”的纯起始日）
  const fullDateRe = /(自|于)?\s*(20\d{2})\s*[-年/.]\s*(\d{1,2})\s*[-月/.]\s*(\d{1,2})\s*日?(起|之后)?/g;
  for (const m of clean.matchAll(fullDateRe)) {
    if (m[1] === '自' && m[5]) continue;
    const iso = formatYmd(m[2], m[3], m[4]);
    pushCand(iso, m[0].trim(), 1);
  }

  // 3) 年月（含财报季标注，如 "2027年4月年报季" / "2027年8月" / "2026-12"）
  const ymZhRe = /(20\d{2})\s*年\s*(\d{1,2})\s*月(?:\s*(?:年报季|中报季|半年报季|三季报季|一季报季|季报季|底|末))?/g;
  for (const m of clean.matchAll(ymZhRe)) {
    // 若紧跟着 "D日" 则已被 fullDateRe 覆盖，跳过避免重复
    const afterChar = clean.slice((m.index || 0) + m[0].length, (m.index || 0) + m[0].length + 4);
    if (/^\s*\d{1,2}\s*日/.test(afterChar)) continue;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) {
      pushCand(formatYmd(y, mo, lastDayOfMonth(y, mo)), m[0].trim(), 2);
    }
  }
  const ymIsoRe = /\b(20\d{2})-(\d{2})\b(?!-\d)/g;
  for (const m of clean.matchAll(ymIsoRe)) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    if (mo >= 1 && mo <= 12) {
      pushCand(formatYmd(y, mo, lastDayOfMonth(y, mo)), m[0].trim(), 2);
    }
  }

  // 4) 季度 / 半年度：2026年Q4 / 2026Q4 / 2026年四季度 / 2026H1 / 2026上半年
  const qRe = /(20\d{2})\s*年?\s*(?:Q([1-4])|第?([一二三四1-4])季度|H([12])|(上|下)半年)/gi;
  const zhQMap = { 一: 1, 二: 2, 三: 3, 四: 4, '1': 1, '2': 2, '3': 3, '4': 4 };
  for (const m of clean.matchAll(qRe)) {
    const y = Number(m[1]);
    let mo = null;
    if (m[2]) mo = Number(m[2]) * 3;
    else if (m[3]) mo = (zhQMap[m[3]] || 4) * 3;
    else if (m[4]) mo = m[4] === '1' ? 6 : 12;
    else if (m[5]) mo = m[5] === '上' ? 6 : 12;
    if (mo) {
      pushCand(formatYmd(y, mo, lastDayOfMonth(y, mo)), m[0].trim(), 3);
    }
  }

  // 5) 财报季（无显式月份）：YYYY年报 -> (Y+1)-04-30，YYYY中报/半年报 -> Y-08-31，YYYY三季报 -> Y-10-31，YYYY一季报 -> Y-04-30
  const earnRe = /(20\d{2})\s*年?\s*(年报|中报|半年报|三季报|一季报)季?/g;
  for (const m of clean.matchAll(earnRe)) {
    const y = Number(m[1]);
    const kind = m[2];
    if (kind === '年报') pushCand(formatYmd(y + 1, 4, 30), m[0].trim(), 4);
    else if (kind === '中报' || kind === '半年报') pushCand(formatYmd(y, 8, 31), m[0].trim(), 4);
    else if (kind === '三季报') pushCand(formatYmd(y, 10, 31), m[0].trim(), 4);
    else if (kind === '一季报') pushCand(formatYmd(y, 4, 30), m[0].trim(), 4);
  }

  if (candidates.length === 0) return null;
  // 若有基线研判日，优先选取 >= 基线日的最近里程碑；否则按日期升序取最早一个
  const validFuture = fallbackBaseDate
    ? candidates.filter((c) => c.dueDate >= fallbackBaseDate)
    : candidates;
  const pool = validFuture.length > 0 ? validFuture : candidates;
  pool.sort((a, b) => a.dueDate.localeCompare(b.dueDate) || a.priority - b.priority);
  return { dueDate: pool[0].dueDate, matchedPhrase: pool[0].matchedPhrase };
}

function parseHypothesisDueStatus(hypContent, judgmentDate, todayStr, market = 'CN') {
  const text = String(hypContent || '');
  const refToday = todayStr || todayISO();
  if (!isValidCalendarDate(refToday)) throw Object.assign(new Error('无效的核验基准日期'), { statusCode: 400 });

  // 优先解析显式 "验证时点：..." / "到期：..." 子句，避免正文里的历史年份干扰
  const explicitClause =
    text.match(/(?:验证时点|核验时点|检验窗口与到期日|到期日?)[：:]\s*([^｜|\n]+)/)?.[1] || '';

  const hit =
    extractDueDateFromSegment(explicitClause || text, judgmentDate, market);

  if (!hit || !hit.dueDate) {
    return { dueDate: null, daysLeft: null, status: 'unscheduled', matchedPhrase: hit?.matchedPhrase || null,
      calendarPending: Boolean(hit && !hit.dueDate) };
  }

  const diffMs = new Date(`${hit.dueDate}T00:00:00Z`).getTime() - new Date(`${refToday}T00:00:00Z`).getTime();
  const daysLeft = Math.round(diffMs / 86400000);
  let status = 'upcoming';
  if (daysLeft <= 0) status = 'due';
  else if (daysLeft <= 14) status = 'soon';
  return { dueDate: hit.dueDate, daysLeft, status, matchedPhrase: hit.matchedPhrase || null };
}

// ============================================================================
// 3. 否决 / 放弃观察池（Veto Ledger）CRUD
// ============================================================================

function loadVetoLedger() {
  try {
    const vetoPath = getVetoReadPath();
    if (fs.existsSync(vetoPath)) {
      const raw = JSON.parse(fs.readFileSync(vetoPath, 'utf8'));
      if (Array.isArray(raw.items)) {
        return { items: raw.items, updatedAt: raw.updatedAt || null };
      }
    }
  } catch {
    // fallback
  }
  return { items: [], updatedAt: null };
}

function saveVetoLedgerData(items) {
  const payload = { updatedAt: nowOffsetISO(), items };
  atomicWriteFileSync(getVetoWritePath(), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function addVetoEntry(entry) {
  const { items } = loadVetoLedger();
  const item = {
    id: `veto-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    date: String(entry.date || todayISO()).trim(),
    code: String(entry.code || '').trim().toUpperCase(),
    name: String(entry.name || '').trim(),
    marketKind: ['CN', 'US', 'HK'].includes(entry.marketKind) ? entry.marketKind : 'CN',
    vetoType: ['veto', 'watch_pass', 'missed'].includes(entry.vetoType) ? entry.vetoType : 'veto',
    priceAtVeto: Number.isFinite(Number(entry.priceAtVeto)) && Number(entry.priceAtVeto) > 0 ? Number(entry.priceAtVeto) : null,
    reason: String(entry.reason || '').trim(),
    cardIds: Array.isArray(entry.cardIds)
      ? entry.cardIds.map((c) => String(c).trim()).filter(Boolean)
      : String(entry.cardIds || '')
          .split(/[,，/\s]+/)
          .map((c) => c.trim())
          .filter(Boolean),
    direction: String(entry.direction || '').trim(),
    createdAt: nowOffsetISO(),
  };
  if (!item.code && !item.name) {
    throw new Error('请填写标的名称或代码');
  }
  if (!item.reason) {
    throw new Error('按否决留痕纪律，必须填写放弃/否决原因（禁止静默放弃）');
  }
  items.unshift(item);
  saveVetoLedgerData(items);
  return item;
}

function deleteVetoEntry(id) {
  const { items } = loadVetoLedger();
  const next = items.filter((x) => x.id !== id);
  saveVetoLedgerData(next);
  return { deleted: next.length !== items.length, count: next.length };
}

// ============================================================================
// 4. 研判全量 T+N 自动追踪 + 否决 vs 看多对照审计
// ============================================================================

const COMPARISON_BENCHMARKS = { CN: '510300', HK: '02800', US: 'SPY' };

function vetoOutcome(retT20Pct) {
  if (!Number.isFinite(retT20Pct)) return '待验证';
  if (retT20Pct <= -5) return '精准排雷';
  if (retT20Pct >= 10) return '严重踏空/误杀';
  return retT20Pct <= 2 ? '合理规避' : '小幅踏空';
}

function compareDecisionWindows(judgments, vetos, benchmarkCloses) {
  const bullish = judgments.filter((j) => j.score != null && j.score >= 6.5);
  const mean = (values) => values.length ? round2(values.reduce((sum, x) => sum + x, 0) / values.length) : null;
  const summarize = (records, days) => {
    const returns = [], benchmarkReturns = [], excessReturns = [];
    for (const { perf, marketKind } of records) {
      const ret = perf?.[`retT${days}Pct`];
      if (!perf?.matched || !Number.isFinite(ret)) continue;
      returns.push(ret);
      const prices = benchmarkCloses.get(marketKind);
      const first = prices?.get(perf.entryDate), last = prices?.get(perf[`endT${days}`]);
      if (!(first > 0 && last > 0)) continue;
      const baseline = 100 * (last / first - 1);
      benchmarkReturns.push(baseline);
      excessReturns.push(ret - baseline);
    }
    return { total: records.length, mature: returns.length, meanReturnPct: mean(returns),
      winRatePct: returns.length ? round2(100 * returns.filter((r) => r > 0).length / returns.length) : null,
      benchmarkCount: benchmarkReturns.length, benchmarkReturnPct: mean(benchmarkReturns), excessReturnPct: mean(excessReturns) };
  };
  return [5, 20].map((days) => {
    const buy = summarize(bullish, days), veto = summarize(vetos, days);
    return { days, buy, veto, spreadPp: buy.mature && veto.mature ? round2(buy.meanReturnPct - veto.meanReturnPct) : null };
  });
}

function inferEvidenceStatusFromWorkspace(judgment, workspaceBackfills = []) {
  if (judgment.evidenceStatus || judgment.evidenceCheck || judgment.verificationStatus) {
    return normalizeEvidenceStatus(judgment);
  }
  const key = String(judgment.recordKey || '').trim();
  if (key && Array.isArray(workspaceBackfills) && workspaceBackfills.length > 0) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const titleBoundaryRe = new RegExp(`(?:^|[^\\w#])${escapedKey}(?=$|[^\\w])`);
    const matched = workspaceBackfills.filter((bf) => {
      if (!bf || typeof bf !== 'object') return false;
      const bfKey = String(bf.recordKey || '').trim();
      if (bfKey) return bfKey === key;
      return titleBoundaryRe.test(String(bf.title || ''));
    });
    if (matched.some((bf) => bf.verdict === 'verified_fail')) return 'failed';
    if (matched.some((bf) => bf.verdict === 'verified_pass')) return 'passed';
  }
  return 'pending';
}

async function trackJudgmentsAndVetos(workspace, forceRefresh = false) {
  const todayStr = todayISO();
  const rawJudgments = (workspace?.ledger?.judgments || []).filter((j) => !j.isLegacyRef);
  const judgments = resolveJudgmentVersionLifecycle(rawJudgments);
  const workspaceBackfills = Array.isArray(workspace?.ledger?.backfills) ? workspace.ledger.backfills : [];
  const vetoData = loadVetoLedger();

  // 收集去重查询键，限量并发 4 防止接口限流
  const queryMap = new Map();
  for (const j of judgments) {
    const q = j.stockCode || j.stockName || j.target;
    if (q) queryMap.set(`j:${j.id}`, q);
  }
  for (const v of vetoData.items) {
    const q = v.code || v.name;
    if (q) queryMap.set(`v:${v.id}`, q);
  }

  const uniqueQueries = [...new Set(queryMap.values())];
  const resolvedSeries = new Map();
  const CONCURRENCY = 4;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(CONCURRENCY, uniqueQueries.length) }, async () => {
    while (cursor < uniqueQueries.length) {
      const q = uniqueQueries[cursor++];
      const series = await getDailySeriesForQuery(q, forceRefresh);
      if (series) resolvedSeries.set(q, series);
    }
  });
  await Promise.all(workers);

  const benchmarkCloses = new Map();
  const markets = new Set([...resolvedSeries.values()].map((series) => series.marketKind));
  await Promise.all([...markets].map(async (marketKind) => {
    const code = COMPARISON_BENCHMARKS[marketKind];
    if (!code) return;
    const series = resolvedSeries.get(code) || await getDailySeriesForQuery(code, forceRefresh);
    if (series?.marketKind !== marketKind || series.code !== code || series.isStaleFallback) return;
    benchmarkCloses.set(marketKind, new Map(series.klines.map((k) => [k.date, k.close])));
  }));

  // 1) 组装正式研判绩效追踪（带版本链、反向截尾、按方向 MAE 及精确基准配对）
  const trackedJudgments = judgments.map((j) => {
    const q = queryMap.get(`j:${j.id}`);
    const series = q ? resolvedSeries.get(q) : null;
    const perf = series
      ? computeForwardPerformance(series.klines, j.date, {
          direction: j.direction,
          truncateAt: j.truncatedAt || j.windowTruncatedAt || null,
        })
      : { matched: false, maePct: null, observableWindowDays: 0 };

    const marketKind = series?.marketKind || 'CN';
    let benchmarkRetPct = parseFiniteNumberOrNull(j.benchmarkReturnPct ?? j.benchmarkRetPct);
    if (benchmarkRetPct === null && perf?.matched && perf.entryDate && perf.latestDate) {
      const benchPrices = benchmarkCloses.get(marketKind);
      const first = benchPrices?.get(perf.entryDate);
      const last = benchPrices?.get(perf.latestDate);
      if (first > 0 && last > 0) {
        benchmarkRetPct = round2(100 * (last / first - 1));
      }
    }

    const stockRetSince = parseFiniteNumberOrNull(j.stockReturnPct ?? perf?.retSincePct);
    const alphaRetPct =
      stockRetSince !== null && benchmarkRetPct !== null ? round2(stockRetSince - benchmarkRetPct) : null;
    const outperformedBenchmark = alphaRetPct !== null ? alphaRetPct > 0 : null;
    const directionCorrect =
      alphaRetPct !== null && (j.direction === 'bullish' || j.direction === 'bearish')
        ? j.direction === 'bullish'
          ? alphaRetPct > 0
          : alphaRetPct < 0
        : null;
    const evidenceStatus = inferEvidenceStatusFromWorkspace(j, workspaceBackfills);

    const hypothesisAlerts = (j.hypotheses || []).map((h) => ({
      id: h.id,
      content: h.content,
      ...parseHypothesisDueStatus(h.content, j.date, todayStr, series?.marketKind || marketForSymbol(j.stockCode || j.target)),
    }));

    return {
      id: j.id,
      recordKey: j.recordKey,
      evidenceSnapshotId: j.evidenceSnapshotId || null,
      target: j.target,
      stockCode: series?.secuCode || j.stockCode || '',
      stockName: series?.name || j.stockName || j.target,
      secid: series?.secid || '',
      marketKind,
      currency: series?.currency || 'CNY',
      date: j.date,
      score: j.score,
      direction: j.direction,
      directionLabel: j.directionLabel,
      evidenceStatus,
      isSimulation: Boolean(j.isSimulation),
      degradedDraft: Boolean(j.degradedDraft),
      lifecycleStatus: j.lifecycleStatus,
      versionNo: j.versionNo,
      versionCount: j.versionCount,
      supersedesId: j.supersedesId,
      supersededById: j.supersededById,
      invalidatedAt: j.invalidatedAt,
      truncatedAt: j.truncatedAt,
      windowTruncatedAt: j.windowTruncatedAt,
      invalidatedById: j.invalidatedById,
      invalidationReason: j.invalidationReason,
      maePct: perf?.maePct ?? null,
      observableWindowDays: perf?.observableWindowDays ?? 0,
      benchmarkRetPct,
      alphaRetPct,
      outperformedBenchmark,
      directionCorrect,
      conclusion: j.conclusion,
      methodIds: j.references?.methodIds || [],
      perf,
      hypothesisAlerts,
      dueCount: hypothesisAlerts.filter((h) => h.status === 'due').length,
      soonCount: hypothesisAlerts.filter((h) => h.status === 'soon').length,
    };
  });

  const formalTrackedJudgments = trackedJudgments.filter((x) => !x.isSimulation && !x.degradedDraft);

  // 2) 评分校准曲线分桶（严格排除模拟盘与降级草稿）
  const bucketsDef = [
    { key: 'high', label: '高分看多 (≥7.0分)', filter: (x) => x.score != null && x.score >= 7.0 },
    { key: 'mid', label: '中性偏多 (6.0–6.9分)', filter: (x) => x.score != null && x.score >= 6.0 && x.score < 7.0 },
    { key: 'low', label: '谨慎/偏空 (<6.0分)', filter: (x) => x.score != null && x.score < 6.0 },
  ];
  const calibrationBuckets = bucketsDef.map((b) => {
    const list = formalTrackedJudgments.filter((x) => b.filter(x) && x.perf?.matched);
    const retsSince = list.map((x) => x.perf.retSincePct).filter((v) => Number.isFinite(v));
    const retsT5 = list.map((x) => x.perf.retT5Pct).filter((v) => Number.isFinite(v));
    const retsT20 = list.map((x) => x.perf.retT20Pct).filter((v) => Number.isFinite(v));
    const alphas = list.map((x) => x.alphaRetPct).filter((v) => Number.isFinite(v));
    const wins = retsSince.filter((r) => r > 0).length;
    return {
      key: b.key,
      label: b.label,
      count: list.length,
      winRatePct: retsSince.length ? round2((wins / retsSince.length) * 100) : null,
      avgRetT5Pct: retsT5.length ? round2(retsT5.reduce((a, c) => a + c, 0) / retsT5.length) : null,
      avgRetT20Pct: retsT20.length ? round2(retsT20.reduce((a, c) => a + c, 0) / retsT20.length) : null,
      avgRetSincePct: retsSince.length ? round2(retsSince.reduce((a, c) => a + c, 0) / retsSince.length) : null,
      avgAlphaPct: alphas.length ? round2(alphas.reduce((a, c) => a + c, 0) / alphas.length) : null,
    };
  });

  // 2.5) 双口径基准统计与小样本噪音护栏
  const dualMetricStats = computeJudgmentDualMetricStats(trackedJudgments);

  // 3) 组装否决池绩效追踪
  const trackedVetos = vetoData.items.map((v) => {
    const q = queryMap.get(`v:${v.id}`);
    const series = q ? resolvedSeries.get(q) : null;
    const perf = series ? computeForwardPerformance(series.klines, v.date) : { matched: false };
    const qualityLabel = vetoOutcome(perf.retT20Pct);
    return {
      ...v,
      secid: series?.secid || '',
      resolvedName: series?.name || v.name,
      marketKind: series?.marketKind || v.marketKind,
      perf,
      qualityLabel,
    };
  });

  const windows = compareDecisionWindows(formalTrackedJudgments, trackedVetos, benchmarkCloses);
  const primary = windows[1];

  return {
    ok: true,
    updatedAt: nowOffsetISO(),
    judgments: trackedJudgments,
    calibrationBuckets,
    dualMetricStats,
    performanceStats: dualMetricStats,
    vetos: trackedVetos,
    buyVsVetoAudit: {
      windows,
      bullishCount: primary.buy.mature,
      vetoCount: primary.veto.mature,
      avgBullishRetPct: primary.buy.meanReturnPct,
      avgVetoRetPct: primary.veto.meanReturnPct,
      alphaSpreadPct: null,
      dodgeCrashCount: trackedVetos.filter((v) => v.qualityLabel === '精准排雷').length,
      missedBigWinCount: trackedVetos.filter((v) => v.qualityLabel === '严重踏空/误杀').length,
      overTighteningWarning: false,
      verdict: '按相同交易日窗口比较；差值为样本的观察收益差。',
    },
  };
}

// ============================================================================
// 5. 零 Token 每日盘前预检与 Attention 问题收件箱（Preflight Inbox）
// ============================================================================

function buildPreflightReport(workspace, extraDeps = {}) {
  const anchorSvc = require('./observation-anchor-service.cjs');
  const context = extraDeps.context || anchorSvc.pinAnchorWorkspace(workspace);
  workspace ||= require('./knowledge-store.cjs').loadWorkspace({ readOnly: true, context });
  const todayStr = extraDeps.asOfDate || todayISO();
  const inbox = [];

  // 0) 加载统一 4 类观察锚、待审 AI 核验提案与认知卡保鲜期报告
  let anchorScan = null;
  let pendingProposals = [];
  let staleCognitionSummary = null;
  try {
    anchorScan = anchorSvc.scanAllObservationAnchors(workspace, { asOfDate: todayStr, context });
    pendingProposals = anchorSvc.listAnchorProposals({ status: 'pending' }, context);
  } catch {
    // non-fatal fallback
  }

  if (anchorScan) {
    const dueCognition = anchorScan.anchors.filter((anchor) => anchor.sourceType === 'cognition' && anchor.urgency === 'due');
    const expired = dueCognition.filter((anchor) => anchor.sourceSubtype === 'cognition_expiry');
    staleCognitionSummary = {
      asOfDate: todayStr,
      activeTotal: (workspace.cognition?.cards || []).filter((card) =>
        !card.isArchived && (!card.v2Meta?.status || card.v2Meta.status === 'active')
      ).length,
      expiredCount: expired.length,
      checkDueCount: dueCognition.length - expired.length,
      expiredSample: expired.slice(0, 5).map((anchor) => ({
        id: anchor.sourceRef,
        legacyId: anchor.entityRef.id,
        title: anchor.title,
        validUntil: anchor.originalDueDate,
      })),
    };
  }

  // 待拍板 AI 核验提案优先置顶（必须经人类 DiffConfirmModal 拍板）
  const pendingAnchorProposalsCount = pendingProposals.length;
  if (pendingAnchorProposalsCount > 0) {
    const previewTitles = pendingProposals
      .slice(0, 3)
      .map((p) => `${p.anchorTitle || p.anchorId}(${p.verdict || 'pending'})`)
      .join('；');
    inbox.push({
      id: 'proposal-pending-inbox',
      severity: 'high',
      category: '观察锚待拍板',
      title: `有 ${pendingAnchorProposalsCount} 份 AI 观察锚核验/演化提案待您拍板确认`,
      detail: `${previewTitles}（仅 pending 草案，需审阅 Diff 确认门后才会入库）`,
      actionTab: 'ledger',
      actionEntity: null,
    });
  }

  // 1) 检查研判假设到期情况（若已通过 observation-anchors.local.json 闭环或延期，则不再卡在 due）
  const anchorById = new Map((anchorScan?.anchors || []).map((a) => [a.anchorId, a]));
  const judgments = workspace?.ledger?.judgments || [];
  let dueHypCount = 0;
  let soonHypCount = 0;
  for (const j of judgments) {
    for (const h of j.hypotheses || []) {
      const anchorId = `judgment:${j.recordKey}:${h.id}`;
      const unified = anchorById.get(anchorId);
      if (unified && (unified.urgency === 'resolved' || unified.urgency === 'deferred')) {
        continue;
      }
      const parsed = unified
        ? { dueDate: unified.dueDate, daysLeft: unified.daysLeft, status: unified.urgency }
        : parseHypothesisDueStatus(h.content, j.date, todayStr, marketForSymbol(j.stockCode || j.target));
      if (parsed.status === 'due') {
        dueHypCount += 1;
        inbox.push({
          id: `hyp-due-${j.id}-${h.id}`,
          severity: 'high',
          category: '假设到期核验',
          title: `${j.recordKey} ${j.stockName || j.target} · ${h.id} 已到验证时点（${parsed.dueDate}）`,
          detail: h.content.slice(0, 120),
          actionTab: 'ledger',
          actionEntity: { kind: 'judgment', id: j.id },
        });
      } else if (parsed.status === 'soon') {
        soonHypCount += 1;
        inbox.push({
          id: `hyp-soon-${j.id}-${h.id}`,
          severity: 'medium',
          category: '假设临期提醒',
          title: `${j.recordKey} ${j.stockName || j.target} · ${h.id} 将在 ${parsed.daysLeft} 天后到期（${parsed.dueDate}）`,
          detail: h.content.slice(0, 120),
          actionTab: 'ledger',
          actionEntity: { kind: 'judgment', id: j.id },
        });
      }
    }
  }

  // 1b) 汇总非研判假设类的到期观察锚（#S01-F 前瞻信号、方法论定时锚、认知卡过期/到期复核）
  const dueObservationAnchors = (anchorScan?.anchors || []).filter(
    (a) => a.urgency === 'due' || a.urgency === 'soon'
  );
  const dueForwardAnchors = dueObservationAnchors.filter(
    (a) => a.sourceType === 'forward_signal' && a.sourceSubtype === 's01_forward' && a.urgency === 'due'
  );
  for (const fa of dueForwardAnchors.slice(0, 4)) {
    inbox.push({
      id: `anchor-due-${fa.anchorId}`,
      severity: 'high',
      category: '#S01-F前瞻到期',
      title: `${fa.title} 已到销项验证日（${fa.dueDate}）`,
      detail: (fa.passCriteria || fa.description || '').slice(0, 120),
      actionTab: 'ledger',
      actionEntity: null,
    });
  }
  const dueMethodAnchors = dueObservationAnchors.filter(
    (a) => a.sourceType === 'methodology' && a.urgency === 'due'
  );
  for (const ma of dueMethodAnchors.slice(0, 3)) {
    inbox.push({
      id: `anchor-due-${ma.anchorId}`,
      severity: 'high',
      category: '方法论观察锚到期',
      title: `${ma.sourceRef} · ${ma.title}（${ma.dueDate}）`,
      detail: (ma.passCriteria || ma.failCriteria || ma.description || '').slice(0, 120),
      actionTab: 'ledger',
      actionEntity: null,
    });
  }
  if (staleCognitionSummary && (staleCognitionSummary.expiredCount > 0 || staleCognitionSummary.checkDueCount > 0)) {
    inbox.push({
      id: 'anchor-stale-cognition',
      severity: staleCognitionSummary.expiredCount > 0 ? 'medium' : 'info',
      category: '认知卡保鲜期',
      title: `认知库 ${staleCognitionSummary.expiredCount} 张已过期 / ${staleCognitionSummary.checkDueCount} 张到复核日`,
      detail:
        staleCognitionSummary.expiredSample.map((c) => `${c.id} ${c.title}`).join('；') ||
        '建议进入观察锚核验收件箱批量复核并延期或归档',
      actionTab: 'ledger',
      actionEntity: null,
    });
  }

  // 2) 检查方法论卡片与技术预警规则漂移（由 technical-engine 注入）
  const driftedRules = Array.isArray(extraDeps.driftedRules) ? extraDeps.driftedRules : [];
  for (const dr of driftedRules) {
    inbox.push({
      id: `drift-${dr.ruleId}`,
      severity: 'medium',
      category: '规则-卡片漂移',
      title: `预警规则「${dr.ruleName}」对应卡片 ${dr.sourceCardId} 已更新`,
      detail: `《方法论卡片库》中卡片 ${dr.sourceCardId} 正文已变更，请核对技术预警阈值是否需要同步。`,
      actionTab: 'technical',
      actionEntity: null,
    });
  }

  // 3) 检查最新每日复盘的未闭环缺口与昨日归档状态
  const latestDaily = workspace?.ledger?.latestDailySummary || null;
  if (latestDaily) {
    if (latestDaily.date < todayStr) {
      const dayOfWeek = new Date().getDay();
      if (dayOfWeek >= 1 && dayOfWeek <= 5) {
        inbox.push({
          id: 'daily-gap-today',
          severity: 'info',
          category: '复盘进度',
          title: `最新已归档复盘为 ${latestDaily.date}（评分 ${latestDaily.score ?? '-'}）`,
          detail: `上期预留 ${latestDaily.nextAnchors.length} 条今日跟踪锚，收盘后别忘拉取 1 分钟实盘包完成复盘。`,
          actionTab: 'ledger',
          actionEntity: null,
        });
      }
    }
    if (Array.isArray(latestDaily.gaps) && latestDaily.gaps.length > 0) {
      inbox.push({
        id: 'daily-open-gaps',
        severity: 'medium',
        category: '上期复盘缺口',
        title: `${latestDaily.date} 复盘存在 ${latestDaily.gaps.length} 项待补事实缺口`,
        detail: latestDaily.gaps.slice(0, 2).join('；'),
        actionTab: 'ledger',
        actionEntity: null,
      });
    }
  }

  // 4) 待拍板优化建议 & 待验/待退卡片
  const pendingSugs = workspace?.ledger?.pendingSuggestions || [];
  if (pendingSugs.length > 0) {
    inbox.push({
      id: 'pending-suggestions',
      severity: 'info',
      category: '待拍板建议',
      title: `台账中有 ${pendingSugs.length} 项待拍板方法论优化建议`,
      detail: pendingSugs.slice(0, 3).map((s) => `${s.num} ${s.name}`).join('；'),
      actionTab: 'ledger',
      actionEntity: null,
    });
  }

  const pendingRetire = (workspace?.methodology?.cards || []).filter((c) => !c.isRevoked && c.isPendingRetire);
  if (pendingRetire.length > 0) {
    inbox.push({
      id: 'cards-pending-retire',
      severity: 'medium',
      category: '卡片治理',
      title: `${pendingRetire.length} 张方法论卡片处于“待退/观察”状态`,
      detail: pendingRetire.slice(0, 4).map((c) => `${c.id} ${c.title}`).join('；'),
      actionTab: 'methodology',
      actionEntity: { kind: 'methodology', id: pendingRetire[0].id },
    });
  }

  // 5) 重点监管异动红线（卡片174）
  const regList = loadRegulatoryWatchlist().items.filter((x) => x.active !== false);
  if (regList.length > 0) {
    inbox.push({
      id: 'regulatory-redline',
      severity: 'high',
      category: '监管红线(卡174)',
      title: `当前有 ${regList.length} 只标的处于交易所重点监管/异动监控名单`,
      detail: regList.slice(0, 4).map((r) => `${r.name || r.code}(${r.reason})`).join('；'),
      actionTab: 'technical',
      actionEntity: null,
    });
  }

  // 6) 持仓触发止损提醒 & 未核验止损提醒（严禁将未获取现价的持仓伪装为健康清零）
  const stopAlerts = Array.isArray(extraDeps.holdingStopAlerts) ? extraDeps.holdingStopAlerts : [];
  for (const sa of stopAlerts) {
    inbox.push({
      id: `hold-stop-${sa.code}${sa.accountType === 'sim' ? '-sim' : ''}`,
      severity: 'high',
      category: '持仓止损红线',
      title: `持仓 ${sa.name}（${sa.code}）触及预设止损计划`,
      detail: sa.detail,
      actionTab: 'trades',
      actionEntity: null,
    });
  }
  const stopUnverified = Array.isArray(extraDeps.holdingStopUnverified) ? extraDeps.holdingStopUnverified : [];
  for (const su of stopUnverified) {
    inbox.push({
      id: `hold-stop-unverified-${su.code}${su.accountType === 'sim' ? '-sim' : ''}`,
      severity: 'medium',
      category: '持仓止损待核验',
      title: `持仓 ${su.name}（${su.code}）缺少有效现价，止损待核验`,
      detail: su.detail,
      actionTab: 'trades',
      actionEntity: null,
    });
  }
  const stopLossCoverage = extraDeps.stopLossCoverage || {
    withMarketData: false,
    openHoldingsCount: 0,
    trackedStopCount: stopAlerts.length + stopUnverified.length,
    verifiedCount: stopAlerts.length,
    unverifiedCount: stopUnverified.length,
    triggeredCount: stopAlerts.length,
    quoteAsOf: null,
    status: stopAlerts.length > 0 ? 'triggered' : stopUnverified.length > 0 ? 'unverified' : 'no_stop_holdings',
    error: null,
  };
  if (stopLossCoverage.error && stopUnverified.length === 0) {
    inbox.push({
      id: 'hold-stop-check-error',
      severity: 'medium',
      category: '持仓止损待核验',
      title: '持仓止损实时行情核验未完成',
      detail: stopLossCoverage.error,
      actionTab: 'trades',
      actionEntity: null,
    });
  }

  const order = { high: 0, medium: 1, info: 2 };
  const priority = (item) => item.category === '持仓止损红线' ? -1 : (order[item.severity] ?? 9);
  inbox.sort((a, b) => priority(a) - priority(b));

  return {
    ok: true,
    checkedAt: nowOffsetISO(),
    today: todayStr,
    stopLossCoverage,
    staleCognitionSummary,
    dueObservationAnchors: dueObservationAnchors.slice(0, 40),
    pendingAnchorProposalsCount,
    summary: {
      totalItems: inbox.length,
      highCount: inbox.filter((x) => x.severity === 'high').length,
      mediumCount: inbox.filter((x) => x.severity === 'medium').length,
      dueHypCount,
      soonHypCount,
      dueAnchorCount: anchorScan?.stats?.dueCount || dueObservationAnchors.filter((a) => a.urgency === 'due').length,
      soonAnchorCount: anchorScan?.stats?.soonCount || dueObservationAnchors.filter((a) => a.urgency === 'soon').length,
      pendingAnchorProposalsCount,
      staleCognitionCount:
        (staleCognitionSummary?.expiredCount || 0) + (staleCognitionSummary?.checkDueCount || 0),
      driftedRuleCount: driftedRules.length,
      regulatoryCount: regList.length,
      vetoCount: loadVetoLedger().items.length,
      unverifiedStopCount: stopLossCoverage.unverifiedCount || 0,
      triggeredStopCount: stopLossCoverage.triggeredCount || 0,
    },
    items: inbox,
  };
}

module.exports = {
  MIN_MEANINGFUL_SAMPLE,
  isValidCalendarDate,
  parseFiniteNumberOrNull,
  normalizeJudgmentDirection,
  normalizeEvidenceStatus,
  isJudgmentExcludedFromStats,
  resolveJudgmentVersionLifecycle,
  computeDirectionalMae,
  computeJudgmentDualMetricStats,
  loadVetoLedger,
  addVetoEntry,
  deleteVetoEntry,
  trackJudgmentsAndVetos,
  buildPreflightReport,
  computeForwardPerformance,
  compareDecisionWindows,
  vetoOutcome,
  getDailySeriesForQuery,
  parseHypothesisDueStatus,
  addTradingDaysISO,
  addCalendarDaysISO,
};
