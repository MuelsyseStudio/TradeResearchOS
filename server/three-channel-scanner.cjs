'use strict';

/**
 * 方向 1 · 三通道选股引擎 + 链内分歧双向检验 + 独立催化两段式硬闸门（server/three-channel-scanner.cjs）
 *
 * 核心原则：
 * 1. 链内分歧双向检验（evaluateThemeChainDivergence）：
 *    - mainline          : ztCount >= 3 且 sectorPct > -0.5% 且非崩塌子链
 *    - divergent_demoted : ztCount >= 3 但 sectorPct <= -1.5% 或 subBranch <= -2.5% 或 redRatio < 0.35（整链降权）
 *    - collapsed_excluded: sectorPct <= -3.5% 或 dtCount >= 3（崩塌链硬剔除）
 * 2. 三通道严格分离，漏斗严禁合并（funnel: { launch, ambush, independent }）：
 *    - 通道① 启动池（右侧确认）：近3日涨停并集 ∪ 当日准涨停 -> A35/B35/C30 精算 + 认知库背书 + 完整一票否决集
 *    - 通道② 蓄势池（左侧埋伏）：MA5/10/20 粘合 <=3.5%、缩量收红(volRatio<=0.85)、MA20上行、MA60/±3%豁免；
 *      一律 executable: false 并显式输出 triggerCondition，绝不计入当日建议买入仓位
 *    - 通道③ 独立强度池（五条件合取零折算）：5项入口条件（含启动后流动性口径）+ 两段式零幻觉催化闸门
 *      （Stage 1 交易所公告白名单正则 -> confirmed / rumor_pending；Stage 2 人工公告链接留痕放行 + 按需单票 AI 核查）
 *      + 五条件合取硬闸门：noVeto && A>=0.85 && breakoutValid && catalystStatus==='confirmed' && score>=0.60
 * 3. 严禁静态查表概率算 EV：历史样本不足 20 笔时显式标注「历史样本不足，不估期望值」。
 */

const fs = require('node:fs');
const path = require('node:path');
const { workspaceStateFile, workspaceStateFileReadOnly } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const {
  computeTradeAnchorsFromKlines,
} = require('./trade-anchor-engine.cjs');
const {
  classifyCnCode,
  getCnBoardPriceLimitPct,
  isStStockName,
  toEmSecid,
} = require('./cn-board-rules.cjs');
const { getLocalClockParts } = require('./equity-session-calendar.cjs');

// 纯函数 code -> secid，委托 cn-board-rules.cjs 统一沪深北板块契约（920xxx 归 0.920xxx），避免顶层触发状态目录创建
function codeToSecid(raw) {
  return toEmSecid(raw);
}

function inferBoardType(codeOrSecid) {
  const info = classifyCnCode(codeOrSecid);
  if (!info) return '10cm';
  if (info.is30cm || info.isBse) return '30cm';
  if (info.is20cm || info.isStar || info.isChiNext) return '20cm';
  return '10cm';
}

const CATALYST_OVERRIDES_FILE = 'three-channel-catalyst-overrides.local.json';
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ANNOUNCEMENT_CACHE_TTL_MS = 5 * 60 * 1000;
const SCAN_CACHE_TTL_MS = 45 * 1000;

const _announcementCache = new LruTtlCache({ maxEntries: 512, defaultTtlMs: ANNOUNCEMENT_CACHE_TTL_MS });
const _scanCache = new LruTtlCache({ maxEntries: 32, defaultTtlMs: SCAN_CACHE_TTL_MS });
const _depRefIds = new WeakMap();
let _nextDepRefId = 1;

function getDepRefTag(ref, fallback = 'default') {
  if (!ref || (typeof ref !== 'object' && typeof ref !== 'function')) return fallback;
  let id = _depRefIds.get(ref);
  if (!id) {
    id = `ref_${_nextDepRefId++}`;
    _depRefIds.set(ref, id);
  }
  return id;
}

function clearThreeChannelCaches() {
  _announcementCache.clear();
  _scanCache.clear();
}

// ============================================================================
// 通用数值/日期工具
// ============================================================================

function toNum(v) {
  if (v === null || v === undefined || v === '' || v === '-' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(2)) : null;
}

function round4(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(4)) : null;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function mean(arr) {
  const clean = (arr || []).map(toNum).filter((v) => v != null);
  if (!clean.length) return null;
  return clean.reduce((a, b) => a + b, 0) / clean.length;
}

function stdDev(arr) {
  const clean = (arr || []).map(toNum).filter((v) => v != null);
  if (clean.length < 2) return null;
  const m = mean(clean);
  const variance = clean.reduce((acc, x) => acc + (x - m) ** 2, 0) / clean.length;
  return Math.sqrt(variance);
}

function isValidCalendarIso(iso) {
  if (!ISO_DATE_RE.test(iso)) return false;
  const [y, m, d] = iso.split('-').map(Number);
  if (y < 1990 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeIsoDate(raw) {
  if (raw === null || raw === undefined || typeof raw === 'boolean') return null;
  const s = String(raw).trim().replace(/\//g, '-');
  if (!s) return null;
  let candidate = null;
  if (ISO_DATE_RE.test(s)) {
    candidate = s;
  } else if (/^\d{8}$/.test(s)) {
    candidate = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  } else if (/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?.*)?$/.test(s)) {
    candidate = s.slice(0, 10);
  }
  return candidate && isValidCalendarIso(candidate) ? candidate : null;
}

function parseExplicitAsOfDate(raw, paramName = 'asOfDate') {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') {
    throw Object.assign(new Error(`无效的 ${paramName} 参数类型，须为 YYYY-MM-DD 日期字符串`), {
      statusCode: 400,
      code: 'INVALID_AS_OF_DATE',
    });
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = normalizeIsoDate(trimmed);
  if (!normalized || (!ISO_DATE_RE.test(trimmed.replace(/\//g, '-')) && !/^\d{8}$/.test(trimmed))) {
    throw Object.assign(new Error(`无效的 ${paramName} 日期格式 "${trimmed}"，须为合法的 YYYY-MM-DD 日期`), {
      statusCode: 400,
      code: 'INVALID_AS_OF_DATE',
    });
  }
  return normalized;
}

function todayLocalIso(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

function nowOffsetISO(now = new Date()) {
  const parts = getLocalClockParts(now, 'CN');
  return `${parts.dateStr}T${parts.hhmmss}+08:00`;
}

function calendarDaysDiff(fromIso, toIso) {
  const a = Date.parse(`${fromIso}T12:00:00Z`);
  const b = Date.parse(`${toIso}T12:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

function cleanCode(raw) {
  const info = classifyCnCode(raw);
  if (info) return info.code;
  const s = String(raw || '').trim();
  const mDot = s.match(/^[01]\.(\d{6})$/);
  if (mDot) return mDot[1];
  const mSuf = s.match(/^(\d{6})\.(SH|SZ|BJ|SS)$/i);
  if (mSuf) return mSuf[1];
  const mPref = s.match(/^(?:sh|sz|bj)(\d{6})$/i);
  if (mPref) return mPref[1];
  return /^\d{6}$/.test(s) ? s : '';
}

function isStOrDelisting(name) {
  const s = String(name || '').trim();
  return isStStockName(s) || /退市|退$/.test(s);
}

function isBseCode(code) {
  return Boolean(classifyCnCode(code)?.isBse);
}

async function mapWithConcurrency(items, limit, fn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const cap = Math.max(1, Math.min(limit, items.length));
  const out = new Array(items.length);
  let idx = 0;
  await Promise.all(
    Array.from({ length: cap }, async () => {
      while (idx < items.length) {
        const cur = idx++;
        try {
          out[cur] = await fn(items[cur], cur);
        } catch {
          out[cur] = null;
        }
      }
    })
  );
  return out;
}

// ============================================================================
// 1.1 链内分歧双向检验与崩塌链硬剔除（共享内核）
// ============================================================================

function normalizeSectorQuoteEntries(sectorQuoteMap) {
  const entries = [];
  if (!sectorQuoteMap) return entries;
  if (sectorQuoteMap instanceof Map) {
    for (const [k, v] of sectorQuoteMap.entries()) {
      const key = String(k || '').trim();
      if (!key) continue;
      entries.push([key, typeof v === 'number' ? { pct: v } : v && typeof v === 'object' ? v : null]);
    }
  } else if (typeof sectorQuoteMap === 'object') {
    for (const [k, v] of Object.entries(sectorQuoteMap)) {
      const key = String(k || '').trim();
      if (!key) continue;
      entries.push([key, typeof v === 'number' ? { pct: v } : v && typeof v === 'object' ? v : null]);
    }
  }
  return entries.filter(([, v]) => v != null);
}

function stripBoardSuffix(name) {
  return String(name || '')
    .trim()
    .replace(/(?:行业|板块|概念|[ⅠⅡⅢ]+)$/u, '')
    .trim();
}

function lookupSectorQuote(entries, themeKey, themeLabel, fallbackAliases = []) {
  if (!entries.length) return null;
  const matchCandidates = (candidates) => {
    if (!candidates.length) return null;
    // 1) Exact match (case-insensitive)
    for (const c of candidates) {
      const exact = entries.find(([k]) => k === c || k.toLowerCase() === c.toLowerCase());
      if (exact) return exact[1];
    }
    // 1b) Canonical suffix-stripped exact match (e.g. "房地产" <-> "房地产行业")
    for (const c of candidates) {
      const canonC = stripBoardSuffix(c).toLowerCase();
      if (canonC.length < 2) continue;
      const canonHits = entries.filter(([k]) => stripBoardSuffix(k).toLowerCase() === canonC);
      if (canonHits.length === 1) return canonHits[0][1];
    }
    // 2) Unambiguous 4-char hybk truncation prefix match ONLY when one side is an exact 4-char truncation
    //    (prevents >4-char sibling themes like "智能驾驶芯片" vs "智能驾驶座舱" from colliding on 4-char prefix!)
    for (const c of candidates) {
      const cLower = c.toLowerCase();
      const truncHits = entries.filter(([k]) => {
        const kLower = k.toLowerCase();
        if (c.length === 4 && k.length > 4 && k.length <= 9) {
          return kLower.startsWith(cLower);
        }
        if (k.length === 4 && c.length > 4 && c.length <= 9) {
          return cLower.startsWith(kLower);
        }
        return false;
      });
      if (truncHits.length === 1) return truncHits[0][1];
    }
    // 3) Tightened prefix-containment match (minLen >= 3, length ratio >= 0.6, unambiguous best match)
    let bestLenDiff = Infinity;
    let bestHits = [];
    for (const c of candidates) {
      if (c.length < 3) continue;
      const cLower = c.toLowerCase();
      for (const [k, v] of entries) {
        if (k.length < 3) continue;
        const kLower = k.toLowerCase();
        const minLen = Math.min(c.length, k.length);
        const maxLen = Math.max(c.length, k.length);
        if (minLen / maxLen < 0.6) continue;
        if (kLower.startsWith(cLower) || cLower.startsWith(kLower)) {
          const diff = maxLen - minLen;
          if (diff < bestLenDiff) {
            bestLenDiff = diff;
            bestHits = [v];
          } else if (diff === bestLenDiff && !bestHits.includes(v)) {
            bestHits.push(v);
          }
        }
      }
    }
    return bestHits.length === 1 ? bestHits[0] : null;
  };

  const primary = [...new Set([String(themeKey || '').trim(), String(themeLabel || '').trim()].filter(Boolean))];
  const directHit = matchCandidates(primary);
  if (directHit) return directHit;

  if (Array.isArray(fallbackAliases) && fallbackAliases.length > 0) {
    const aliases = [
      ...new Set(
        fallbackAliases
          .map((x) => String(x || '').trim())
          .filter((x) => x && !primary.includes(x) && x !== '未分类' && x !== '其他')
      ),
    ];
    if (aliases.length > 0) return matchCandidates(aliases);
  }
  return null;
}

function normalizeRedRatio(raw, redCount, totalCount) {
  const n = toNum(raw);
  if (n != null) {
    if (n > 1 && n <= 100) return round4(n / 100);
    if (n >= 0 && n <= 1) return round4(n);
  }
  const rc = toNum(redCount);
  const tc = toNum(totalCount);
  if (rc != null && tc != null && tc > 0) {
    return round4(clamp(rc / tc, 0, 1));
  }
  return null;
}

function resolveSubBranchPct(group, quote) {
  const direct = [
    toNum(group?.subBranchMinPct),
    toNum(group?.subBranchAvgPct),
    toNum(group?.subBranchPct),
    toNum(quote?.subBranchMinPct),
    toNum(quote?.subBranchAvgPct),
    toNum(quote?.subBranchPct),
  ].filter((v) => v != null);

  const arrCandidates = [
    ...(Array.isArray(group?.subBranchPcts) ? group.subBranchPcts : []),
    ...(Array.isArray(quote?.subBranchPcts) ? quote.subBranchPcts : []),
  ]
    .map(toNum)
    .filter((v) => v != null);

  const combined = [...direct, ...arrCandidates];
  if (!combined.length) return null;
  return round2(Math.min(...combined));
}

function normalizeThemeGroupArray(themeGroups) {
  if (Array.isArray(themeGroups)) return themeGroups;
  if (themeGroups instanceof Map) {
    return [...themeGroups.entries()].map(([key, val]) =>
      val && typeof val === 'object' ? { key, ...val } : { key, ztCount: Number(val) || 0 }
    );
  }
  if (themeGroups && typeof themeGroups === 'object') {
    return Object.entries(themeGroups).map(([key, val]) =>
      val && typeof val === 'object' ? { key, ...val } : { key, ztCount: Number(val) || 0 }
    );
  }
  return [];
}

/**
 * 链内分歧双向检验纯函数（共享内核，接入三通道扫描、题材猎手与赚钱效应/趋势高标）
 *
 * 规则：
 * - collapsed_excluded : sectorPct <= -3.5% || dtCount >= 3（硬剔除）
 * - divergent_demoted  : ztCount >= 3 && (sectorPct <= -1.5% || subBranch <= -2.5% || redRatio < 0.35)（整链降权）
 * - mainline           : ztCount >= 3 && (sectorPct == null || sectorPct > -0.5%)（主线成立）
 * - weak_watch         : ztCount >= 3 && -1.5% < sectorPct <= -0.5%（弱主线分化观察）
 * - non_mainline       : ztCount < 3
 */
function evaluateThemeChainDivergence(themeGroups, sectorQuoteMap = null) {
  const groups = normalizeThemeGroupArray(themeGroups);
  const quoteEntries = normalizeSectorQuoteEntries(sectorQuoteMap);

  const items = [];
  const byTheme = {};
  const mainlineThemes = [];
  const divergentThemes = [];
  const collapsedThemes = [];

  for (const g of groups) {
    if (!g || typeof g !== 'object') continue;
    const key = String(g.key || g.theme || g.concept || g.name || g.label || '').trim();
    if (!key) continue;
    const label = String(g.label || g.theme || g.concept || g.name || key).trim();
    const fallbackAliases = [
      ...(Array.isArray(g.sectorAliases) ? g.sectorAliases : []),
      ...(Array.isArray(g.rawIndustries) ? g.rawIndustries : []),
      ...(g.industryRaw ? [g.industryRaw] : []),
    ];
    const quote = lookupSectorQuote(quoteEntries, key, label, fallbackAliases);

    const ztCount = Math.max(0, Math.round(toNum(g.ztCount ?? g.count ?? g.latestCount) ?? 0));
    const lianbanCount = Math.max(0, Math.round(toNum(g.lianbanCount) ?? 0));
    const dtCount = Math.max(
      0,
      Math.round(toNum(g.dtCount) ?? 0),
      Math.round(toNum(quote?.dtCount) ?? 0)
    );
    const sectorPct = round2(toNum(g.sectorPct) ?? toNum(quote?.pct ?? quote?.sectorPct));
    const subBranchPct = resolveSubBranchPct(g, quote);
    const redRatio = normalizeRedRatio(
      g.redRatio ?? quote?.redRatio ?? g.overallWinRatePct ?? quote?.redRatePct,
      g.redCount ?? quote?.redCount,
      g.totalCount ?? quote?.totalCount
    );

    let chainStatus = 'non_mainline';
    let chainBadge = '非主线';
    let chainNote = '';
    let hardExcluded = false;
    let demoted = false;
    const reasons = [];

    if ((sectorPct != null && sectorPct <= -3.5) || dtCount >= 3) {
      chainStatus = 'collapsed_excluded';
      chainBadge = '崩塌链';
      hardExcluded = true;
      demoted = true;
      if (sectorPct != null && sectorPct <= -3.5) reasons.push(`板块指数 ${sectorPct}% ≤ -3.5%`);
      if (dtCount >= 3) reasons.push(`板块内跌停 ${dtCount} 家 ≥ 3`);
      chainNote = `崩塌链硬剔除（${reasons.join('，')}），三通道与趋势高标均强制过滤`;
    } else if (
      ztCount >= 3 &&
      ((sectorPct != null && sectorPct <= -1.5) ||
        (subBranchPct != null && subBranchPct <= -2.5) ||
        (redRatio != null && redRatio < 0.35))
    ) {
      chainStatus = 'divergent_demoted';
      chainBadge = '链内分歧降权';
      hardExcluded = false;
      demoted = true;
      if (sectorPct != null && sectorPct <= -1.5) reasons.push(`板块指数 ${sectorPct}% ≤ -1.5%`);
      if (subBranchPct != null && subBranchPct <= -2.5) reasons.push(`核心子分支 ${subBranchPct}% ≤ -2.5%`);
      if (redRatio != null && redRatio < 0.35) reasons.push(`桶内红盘率 ${round2(redRatio * 100)}% < 35%`);
      chainNote = `链内严重分歧整链降权（涨停 ${ztCount} 家但 ${reasons.join('，')}），不得列为主线`;
    } else if (ztCount >= 3 && (sectorPct == null || sectorPct > -0.5)) {
      chainStatus = 'mainline';
      chainBadge = '主线';
      chainNote =
        sectorPct != null
          ? `主线成立（涨停 ${ztCount} 家 · 板块 ${sectorPct >= 0 ? '+' : ''}${sectorPct}%）`
          : `主线成立（涨停 ${ztCount} 家）`;
    } else if (ztCount >= 3) {
      chainStatus = 'weak_watch';
      chainBadge = '分化观察';
      chainNote = `弱主线观察（涨停 ${ztCount} 家，但板块 ${sectorPct}% 处于 -1.5% ~ -0.5% 偏弱区间）`;
    } else {
      chainStatus = 'non_mainline';
      chainBadge = '非主线';
      chainNote = sectorPct != null ? `涨停 ${ztCount} 家 · 板块 ${sectorPct >= 0 ? '+' : ''}${sectorPct}%` : '';
    }

    const themeName = label || key;
    const record = {
      key,
      label,
      theme: themeName,
      name: themeName,
      ztCount,
      lianbanCount,
      dtCount,
      sectorPct,
      subBranchPct,
      redRatio,
      chainStatus,
      chainBadge,
      chainNote,
      hardExcluded,
      demoted,
      reasons,
    };
    items.push(record);
    byTheme[key] = record;
    if (label && label !== key) byTheme[label] = record;
    if (chainStatus === 'mainline') mainlineThemes.push(record);
    else if (chainStatus === 'divergent_demoted') divergentThemes.push(record);
    else if (chainStatus === 'collapsed_excluded') collapsedThemes.push(record);
  }

  return {
    items,
    byTheme,
    mainlineThemes,
    divergentThemes,
    collapsedThemes,
    mainline: mainlineThemes,
    divergentDemoted: divergentThemes,
    collapsedExcluded: collapsedThemes,
    summary: {
      total: items.length,
      mainlineCount: mainlineThemes.length,
      divergentCount: divergentThemes.length,
      collapsedCount: collapsedThemes.length,
    },
  };
}

// ============================================================================
// 1.2(3) 通道③ 独立催化两段式闸门（白名单正则 + 人工留痕覆盖 + 单票 AI 核查）
// ============================================================================

const CATALYST_WHITELIST_RULES = [
  {
    ruleId: 'earnings_preannounce',
    category: '业绩预增/扭亏',
    positiveRe: /(业绩预告|业绩快报|扭亏|同比预增|大幅增长|净利润预增|净利润同比增长|盈喜)/,
    negativeRe: /(预亏|首亏|续亏|预减|同比下降|净利润下降|业绩亏损|由盈转亏)/,
    allowOverrideOnNegativeRe: /扭亏/,
  },
  {
    ruleId: 'major_contract',
    category: '中标/重大合同',
    positiveRe: /(中标|重大合同|签署战略.*协议|战略合作协议|定点通知|定点开发|重大订单|采购框架协议)/,
    negativeRe: /(终止.*合同|解除.*协议|取消中标|未能中标)/,
  },
  {
    ruleId: 'ma_restructure',
    category: '重大资产重组/收购',
    positiveRe: /(重大资产重组|收购.*股权|股权转让|资产注入|发行股份购买资产|控制权变更|筹划.*收购)/,
    negativeRe: /(终止.*重大资产重组|终止.*收购|取消.*重组|撤回.*重组)/,
  },
  {
    ruleId: 'buyback_incentive',
    category: '股份回购/增持/股权激励',
    positiveRe: /(股份回购|回购.*股份|增持计划|拟增持|控股股东增持|股权激励|限制性股票激励)/,
    negativeRe: /(终止.*激励|取消.*回购|终止.*增持)/,
  },
  {
    ruleId: 'price_capacity_approval',
    category: '产品提价/产能投产/获批注册证',
    positiveRe: /(产品提价|提价函|涨价函|调价函|重大产能投产|项目投产|产线投产|获批.*注册证|药品注册证书|医疗器械注册证|临床试验批准)/,
    negativeRe: /(未获批准|不予批准|退回申请|停产)/,
  },
];

function matchAnnouncementWhitelist(announcements, asOfDate = null, windowDays = 10) {
  const list = Array.isArray(announcements) ? announcements : [];
  const cutoffIso = normalizeIsoDate(asOfDate);
  let checkedCount = 0;

  for (const ann of list) {
    if (!ann || typeof ann !== 'object') continue;
    const title = String(ann.title || '').trim();
    if (!title) continue;
    const annDate = normalizeIsoDate(ann.date || ann.noticeDate || ann.notice_date || ann.display_time);

    if (cutoffIso && annDate) {
      if (annDate > cutoffIso) continue; // 防未来公告泄露
      const age = calendarDaysDiff(annDate, cutoffIso);
      if (age > windowDays) continue;
    }
    checkedCount += 1;

    for (const rule of CATALYST_WHITELIST_RULES) {
      if (!rule.positiveRe.test(title)) continue;
      if (rule.negativeRe && rule.negativeRe.test(title)) {
        if (!rule.allowOverrideOnNegativeRe || !rule.allowOverrideOnNegativeRe.test(title)) {
          continue;
        }
      }
      return {
        matched: true,
        ruleId: rule.ruleId,
        category: rule.category,
        title,
        date: annDate || cutoffIso || '',
        url: String(ann.url || '').trim(),
        checkedCount,
        windowDays,
      };
    }
  }

  return {
    matched: false,
    ruleId: null,
    category: null,
    title: null,
    date: null,
    url: null,
    checkedCount,
    windowDays,
  };
}

function resolveOverridesPath(deps = {}, readOnly = false) {
  if (deps.overridesFilePath) return path.resolve(String(deps.overridesFilePath));
  return readOnly
    ? workspaceStateFileReadOnly(CATALYST_OVERRIDES_FILE)
    : workspaceStateFile(CATALYST_OVERRIDES_FILE);
}

function readOverridesStore(deps = {}, readOnly = true) {
  const filePath = resolveOverridesPath(deps, readOnly);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.byDate && typeof parsed.byDate === 'object') {
        return { filePath, version: 1, updatedAt: parsed.updatedAt || null, byDate: parsed.byDate };
      }
    }
  } catch {
    // ignore corrupt local override file
  }
  return { filePath, version: 1, updatedAt: null, byDate: {} };
}

function writeOverridesStore(store) {
  const payload = {
    version: 1,
    updatedAt: nowOffsetISO(),
    byDate: store.byDate || {},
  };
  atomicWriteFileSync(store.filePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function loadCatalystOverrides(date = null, deps = {}) {
  const store = readOverridesStore(deps, true);
  if (date) {
    const iso = normalizeIsoDate(date);
    if (!iso) {
      return { ok: true, date: String(date), items: [], byCode: {} };
    }
    const bucket = store.byDate[iso] && typeof store.byDate[iso] === 'object' ? store.byDate[iso] : {};
    return {
      ok: true,
      date: iso,
      items: Object.values(bucket),
      byCode: { ...bucket },
    };
  }
  const allItems = [];
  for (const [d, bucket] of Object.entries(store.byDate)) {
    if (!bucket || typeof bucket !== 'object') continue;
    for (const entry of Object.values(bucket)) {
      if (entry && typeof entry === 'object') allItems.push({ date: d, ...entry });
    }
  }
  return {
    ok: true,
    byDate: store.byDate,
    items: allItems,
  };
}

function saveCatalystOverride({ date, code, url, note = '', title = '' } = {}, deps = {}) {
  const iso = normalizeIsoDate(date) || todayLocalIso(deps?.now);
  const c = cleanCode(code);
  if (!c) {
    throw Object.assign(new Error('请提供有效的 6 位 A 股代码 code'), { statusCode: 400 });
  }
  const cleanUrl = String(url || '').trim();
  if (!cleanUrl || !/^https?:\/\/\S+/i.test(cleanUrl)) {
    throw Object.assign(new Error('请提供有效的交易所或巨潮公告链接 url（须以 http:// 或 https:// 开头）'), {
      statusCode: 400,
    });
  }
  const cleanNote = String(note || '').trim().slice(0, 400);
  const cleanTitle = String(title || cleanNote || '人工公告实证放行').trim().slice(0, 160);

  const store = readOverridesStore(deps, false);
  if (!store.byDate[iso] || typeof store.byDate[iso] !== 'object') {
    store.byDate[iso] = {};
  }
  const prev = store.byDate[iso][c];
  const now = nowOffsetISO();
  const override = {
    date: iso,
    code: c,
    secid: codeToSecid(c),
    url: cleanUrl,
    title: cleanTitle,
    note: cleanNote,
    source: 'manual_override',
    createdAt: prev?.createdAt || now,
    updatedAt: now,
  };
  store.byDate[iso][c] = override;
  writeOverridesStore(store);
  _scanCache.clear();

  return {
    ok: true,
    date: iso,
    override,
    items: Object.values(store.byDate[iso]),
  };
}

function removeCatalystOverride({ date, code } = {}, deps = {}) {
  const iso = normalizeIsoDate(date);
  const c = cleanCode(code);
  if (!iso || !c) {
    throw Object.assign(new Error('删除催化放行记录需要提供有效的 date 和 code'), { statusCode: 400 });
  }
  const store = readOverridesStore(deps, false);
  const bucket = store.byDate[iso];
  let removed = false;
  if (bucket && typeof bucket === 'object' && Object.prototype.hasOwnProperty.call(bucket, c)) {
    delete bucket[c];
    if (Object.keys(bucket).length === 0) {
      delete store.byDate[iso];
    }
    writeOverridesStore(store);
    _scanCache.clear();
    removed = true;
  }
  return {
    ok: true,
    removed,
    date: iso,
    code: c,
  };
}

async function fetchAnnouncementsForCode(code, limit = 15, deps = {}, options = {}) {
  const clean = cleanCode(code) || String(code || '').trim();
  if (!clean) return [];
  if (deps.announcementsByCode && typeof deps.announcementsByCode === 'object' && typeof deps.fetchStockAnnouncementsQuick !== 'function') {
    const hit = deps.announcementsByCode instanceof Map
      ? deps.announcementsByCode.get(clean) ?? deps.announcementsByCode.get(code)
      : deps.announcementsByCode[clean] ?? deps.announcementsByCode[code];
    return Array.isArray(hit) ? hit : [];
  }

  const forceRefresh = Boolean(options.forceRefresh || deps.forceRefresh);
  const providerTag =
    typeof deps.fetchStockAnnouncementsQuick === 'function'
      ? getDepRefTag(deps.fetchStockAnnouncementsQuick, 'custom_ann')
      : 'live_ann';
  const cacheKey = `${providerTag}::${clean}::${limit}`;
  if (!forceRefresh) {
    const cached = _announcementCache.get(cacheKey, ANNOUNCEMENT_CACHE_TTL_MS);
    if (Array.isArray(cached)) return cached;
  }

  if (typeof deps.fetchStockAnnouncementsQuick === 'function') {
    const res = await deps.fetchStockAnnouncementsQuick(clean, limit, { forceRefresh });
    const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
    _announcementCache.set(cacheKey, list);
    return list;
  }
  try {
    const researcher = require('./stock-researcher.cjs');
    if (typeof researcher.fetchStockAnnouncementsQuick === 'function') {
      const res = await researcher.fetchStockAnnouncementsQuick(clean, limit, { forceRefresh });
      const list = Array.isArray(res) ? res : Array.isArray(res?.items) ? res.items : [];
      _announcementCache.set(cacheKey, list);
      return list;
    }
  } catch {
    // fallback below
  }
  // Safe direct EastMoney announcement fallback when researcher helper isn't loaded yet
  try {
    const { fetchEastmoneyJson } = require('./eastmoney-rate-limiter.cjs');
    const json = await fetchEastmoneyJson(
      `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${limit}&page_index=1&ann_type=A&client_source=web&stock_list=${encodeURIComponent(clean)}&f_node=0&s_node=0`,
      { timeoutMs: 6000 }
    );
    const list = Array.isArray(json?.data?.list) ? json.data.list : [];
    const mapped = list.slice(0, limit).map((a) => ({
      date: String(a.notice_date || a.display_time || '').slice(0, 10),
      category: a.columns?.[0]?.column_name || '公司公告',
      title: String(a.title || '').trim(),
      url: a.art_code ? `https://data.eastmoney.com/notices/detail/${clean}/${a.art_code}.html` : '',
      grade: 'A',
    }));
    _announcementCache.set(cacheKey, mapped);
    return mapped;
  } catch {
    return [];
  }
}

/**
 * 通道③ Stage 2 辅助：按需单票 AI 核查近 10 日公告与新闻（只给结构化证据与判断，绝不自动绕过人工留痕放行）
 */
async function runCatalystAiCheck(
  { code, name = '', date = null, providerOverride = null, forceRefresh = false } = {},
  deps = {}
) {
  const c = cleanCode(code);
  if (!c) {
    throw Object.assign(new Error('请提供有效的 6 位 A 股代码 code'), { statusCode: 400 });
  }
  const explicitIso = parseExplicitAsOfDate(date, 'date');
  const todayIso = todayLocalIso(deps?.now);
  const iso = explicitIso || todayIso;
  const isHistoricalDate = iso < todayIso;
  const effectiveForceRefresh = Boolean(forceRefresh || deps.forceRefresh);
  const announcements = await fetchAnnouncementsForCode(c, 15, deps, { forceRefresh: effectiveForceRefresh });
  const whitelistMatch = matchAnnouncementWhitelist(announcements, iso, 10);

  let news = [];
  if (typeof deps.fetchEastMoneyNews === 'function') {
    news = await deps.fetchEastMoneyNews(name || c, c, 8).catch(() => []);
  } else {
    try {
      const researcher = require('./stock-researcher.cjs');
      if (typeof researcher.fetchEastMoneyNews === 'function') {
        news = await researcher.fetchEastMoneyNews(name || c, c, 8).catch(() => []);
      }
    } catch {
      news = [];
    }
  }

  const recentAnnouncements = announcements.filter((a) => {
    const d = normalizeIsoDate(a?.date || a?.noticeDate || a?.notice_date || a?.display_time);
    if (!d) return !isHistoricalDate;
    return d <= iso && calendarDaysDiff(d, iso) <= 15;
  });

  const recentNews = (Array.isArray(news) ? news : []).filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const d = normalizeIsoDate(
      item.date || item.publishDate || item.pubDate || item.showTime || item.time || item.notice_date || item.createdAt
    );
    if (!d) return !isHistoricalDate;
    return d <= iso && calendarDaysDiff(d, iso) <= 15;
  });

  const invokeFn =
    typeof deps.invokeModel === 'function'
      ? deps.invokeModel
      : require('./ai-provider.cjs').invokeModel;

  const systemPrompt = [
    '你是严谨的二级市场交易所公告核查助手（零幻觉门控模式）。',
    '任务：仅基于用户提供的交易所公告和财经新闻列表，核验该标的在近 10 个自然日内是否存在真实、可核验的硬基本面/产业催化（业绩预增扭亏、重大中标合同、并购重组资产注入、回购增持股权激励、产品提价/产能投产/获批注册证）。',
    '硬纪律：严禁编造任何未出现在输入列表中的公告、日期或链接；若无硬公告证据，必须判定 verdict 为 "rumor_or_weak" 或 "unclear"。',
    '只输出严格 JSON：{"verdict":"confirmed_candidate|rumor_or_weak|unclear","confidence":"high|medium|low","summary":"1-2句客观结论","citedEvidence":[{"title":"","date":"","url":"","reason":""}],"recommendation":"建议人工确认的动作"}',
  ].join('\n');

  const userPrompt = JSON.stringify(
    {
      code: c,
      name: name || c,
      asOfDate: iso,
      deterministicWhitelistHit: whitelistMatch.matched ? whitelistMatch : null,
      announcements: recentAnnouncements.slice(0, 12),
      news: recentNews.slice(0, 8),
    },
    null,
    2
  );

  const llmRes = await invokeFn({
    providerOverride: providerOverride || undefined,
    systemPrompt,
    userPrompt,
    expectJson: true,
    nodeName: 'three_channel_catalyst_ai_check',
  });

  const parsed =
    llmRes?.json && typeof llmRes.json === 'object'
      ? llmRes.json
      : llmRes?.parsed && typeof llmRes.parsed === 'object'
      ? llmRes.parsed
      : (() => {
          try {
            const { parseJsonFromModelOutput } = require('./ai-provider.cjs');
            return parseJsonFromModelOutput(llmRes?.text || llmRes?.rawText || '{}');
          } catch {
            return {
              verdict: whitelistMatch.matched ? 'confirmed_candidate' : 'unclear',
              confidence: 'low',
              summary: String(llmRes?.text || '未能解析结构化核查结果，请人工核对交易所原文').slice(0, 300),
              citedEvidence: [],
              recommendation: '请查阅原文链接后再决定是否人工公告留痕放行',
            };
          }
        })();

  const allowedVerdicts = new Set(['confirmed_candidate', 'rumor_or_weak', 'unclear']);
  const verdict = allowedVerdicts.has(parsed?.verdict) ? parsed.verdict : 'unclear';
  const citedEvidence = Array.isArray(parsed?.citedEvidence)
    ? parsed.citedEvidence
        .filter((e) => e && typeof e === 'object' && e.title)
        .slice(0, 5)
        .map((e) => ({
          title: String(e.title).trim(),
          date: normalizeIsoDate(e.date) || String(e.date || '').slice(0, 10),
          url: String(e.url || '').trim(),
          reason: String(e.reason || '').trim(),
        }))
    : [];

  const topEvidence = citedEvidence[0] || (whitelistMatch.matched ? whitelistMatch : null);
  const aiSummary = String(parsed?.summary || '').trim();
  const aiRecommendation =
    String(parsed?.recommendation || '').trim() ||
    'AI 核查仅作 Stage 2 复核参考，不会自动放行；若确认存在真实公告催化，请点击「人工公告实证放行」贴入原文 URL 留痕。';

  return {
    ok: true,
    code: c,
    secid: codeToSecid(c),
    name: name || c,
    date: iso,
    // 严禁 AI 自动绕过闸门，必须经白名单命中或人工留痕放行
    autoBypassed: false,
    verdict,
    summary: aiSummary,
    suggestedUrl: topEvidence?.url || null,
    suggestedTitle: topEvidence?.title || null,
    disclaimer: 'AI 核查仅作辅助复核参考，不会自动放行催化闸门，需人工核验公告原文链接后留痕确认。',
    whitelistMatch,
    announcements: recentAnnouncements.slice(0, 12),
    newsCount: recentNews.length,
    aiAssessment: {
      verdict,
      confidence: ['high', 'medium', 'low'].includes(parsed?.confidence) ? parsed.confidence : 'medium',
      summary: aiSummary,
      citedEvidence,
      recommendation: aiRecommendation,
    },
    provider: llmRes?.provider || providerOverride || null,
    model: llmRes?.model || null,
    checkedAt: nowOffsetISO(),
  };
}

// ============================================================================
// 1.2 三通道 K 线特征精算、一票否决集与三通道独立评估纯函数
// ============================================================================

function normalizeBarsAsOf(klines, asOfDate = null) {
  if (!Array.isArray(klines)) return [];
  const cutoff = normalizeIsoDate(asOfDate);
  const out = [];
  for (let i = 0; i < klines.length; i++) {
    const raw = klines[i];
    if (!raw || typeof raw !== 'object') continue;
    const date = normalizeIsoDate(raw.date || raw.tradeDate) || '';
    if (cutoff && date && date > cutoff) continue;
    const close = toNum(raw.close);
    if (close == null || close <= 0) continue;
    const open = toNum(raw.open) ?? close;
    const high = Math.max(toNum(raw.high) ?? close, open, close);
    const low = Math.min(toNum(raw.low) ?? close, open, close);
    const vol = toNum(raw.vol ?? raw.volume);
    const amt = toNum(raw.amt ?? raw.amount);
    const turnoverPct = toNum(raw.turnoverPct ?? raw.hs);
    const pct = toNum(raw.pct);
    out.push({
      _idx: i,
      date,
      open,
      high,
      low,
      close,
      vol: vol != null && vol >= 0 ? vol : null,
      volumeUnit: raw.volumeUnit ? String(raw.volumeUnit).toLowerCase() : null,
      amt: amt != null && amt >= 0 ? amt : null,
      turnoverPct,
      pct,
    });
  }
  if (out.length > 1 && out.every((b) => ISO_DATE_RE.test(b.date))) {
    out.sort((a, b) => a.date.localeCompare(b.date) || a._idx - b._idx);
  }
  return out;
}

function barPctAt(bars, idx) {
  const b = bars[idx];
  if (!b) return null;
  if (idx > 0 && bars[idx - 1].close > 0) {
    return ((b.close - bars[idx - 1].close) / bars[idx - 1].close) * 100;
  }
  return b.pct;
}

function barVolRatioAt(bars, idx) {
  const b = bars[idx];
  if (!b || idx < 3) return null;
  const ref = bars.slice(Math.max(0, idx - 20), idx);
  if (b.vol != null && b.vol > 0) {
    const vols = ref.map((x) => x.vol).filter((v) => v != null && v > 0);
    if (vols.length >= 3) {
      const m = mean(vols);
      if (m > 0) return b.vol / m;
    }
  }
  if (b.amt != null && b.amt > 0) {
    const amts = ref.map((x) => x.amt).filter((v) => v != null && v > 0);
    if (amts.length >= 3) {
      const m = mean(amts);
      if (m > 0) return b.amt / m;
    }
  }
  return null;
}

function computeBarAmtYi(bar) {
  if (!bar) return null;
  if (bar.amt != null && bar.amt > 0) return bar.amt / 1e8;
  if (bar.vol != null && bar.vol > 0 && bar.close > 0) {
    const mult = bar.volumeUnit === 'share' ? 1 : 100;
    return (bar.vol * mult * bar.close) / 1e8;
  }
  return null;
}

function extractTechnicalFeatures(klines, stock = {}, asOfDate = null, opts = {}) {
  const bars = normalizeBarsAsOf(klines, asOfDate);
  const code = cleanCode(stock.code || stock.secid);
  const secid = stock.secid || (code ? codeToSecid(code) : '');
  const name = String(stock.name || code || secid).trim();
  const boardType = inferBoardType(code || secid);

  if (bars.length < 2) {
    return { valid: false, bars, code, secid, name, boardType };
  }

  const n = bars.length;
  const last = bars[n - 1];
  const prev = bars[n - 2];
  const normCutoff = normalizeIsoDate(asOfDate);
  const isHistorical = Boolean(normCutoff && normCutoff < todayLocalIso(opts?.now));
  const barDerivedPct = round2(barPctAt(bars, n - 1));
  const barDerivedAmtYi = round2(computeBarAmtYi(last));
  const close = isHistorical ? last.close : (toNum(stock.price) ?? last.close);
  const open = isHistorical ? last.open : (toNum(stock.open) ?? last.open);
  const high = isHistorical ? last.high : (toNum(stock.high) ?? last.high);
  const low = isHistorical ? last.low : (toNum(stock.low) ?? last.low);
  const pct = isHistorical ? barDerivedPct : (toNum(stock.pct) ?? barDerivedPct);
  const turnoverPct = isHistorical ? (last.turnoverPct ?? null) : (toNum(stock.turnoverPct) ?? last.turnoverPct);
  const amountYi = isHistorical ? barDerivedAmtYi : (toNum(stock.amountYi) ?? barDerivedAmtYi);
  const floatCapYi = toNum(stock.floatCapYi);

  const closes = bars.map((b) => b.close);
  const ma5 = n >= 5 ? mean(closes.slice(-5)) : null;
  const ma10 = n >= 10 ? mean(closes.slice(-10)) : null;
  const ma20 = n >= 20 ? mean(closes.slice(-20)) : null;
  const ma20Prev5 = n >= 25 ? mean(closes.slice(-25, -5)) : null;
  const ma60 = n >= 60 ? mean(closes.slice(-60)) : null;
  const prevMa60 = n >= 61 ? mean(closes.slice(-61, -1)) : null;
  const ma20Slope5d = ma20 != null && ma20Prev5 != null ? ma20 - ma20Prev5 : null;
  const ma20Rising = ma20Slope5d != null ? ma20Slope5d > 0 : false;
  const ma20BiasPct = ma20 != null && ma20 > 0 ? round2(((close - ma20) / ma20) * 100) : null;
  const maConvergencePct =
    ma5 != null && ma10 != null && ma20 != null && ma20 > 0
      ? round2(((Math.max(ma5, ma10, ma20) - Math.min(ma5, ma10, ma20)) / ma20) * 100)
      : null;

  const std20 = n >= 20 ? stdDev(closes.slice(-20)) : null;
  const bollUpper20 = ma20 != null && std20 != null ? round2(ma20 + 2 * std20) : null;

  const barDerivedVolRatio = round2(barVolRatioAt(bars, n - 1));
  const lastVolRatio = isHistorical
    ? barDerivedVolRatio
    : (toNum(stock.volRatio ?? stock.volumeRatio) ?? barDerivedVolRatio);

  // Recent 3d & 15d volume ratios and launch bars
  const launchPctFloor = boardType === '10cm' ? 7.0 : 12.0;
  let recent3dMaxVolRatio = lastVolRatio ?? 0;
  let recent3dHasLaunchBar = false;
  let launchBarIdx = -1;
  for (let i = Math.max(0, n - 3); i < n; i++) {
    const vr = i === n - 1 ? lastVolRatio : barVolRatioAt(bars, i);
    const bp = i === n - 1 ? pct : barPctAt(bars, i);
    if (vr != null && vr > recent3dMaxVolRatio) recent3dMaxVolRatio = vr;
    if (bp != null && bp >= launchPctFloor) {
      recent3dHasLaunchBar = true;
      launchBarIdx = i;
    }
  }

  let maxVolRatio15d = 0;
  let maxVolBarIdx15d = -1;
  for (let i = Math.max(1, n - 15); i < n; i++) {
    const vr = i === n - 1 ? lastVolRatio : barVolRatioAt(bars, i);
    if (vr != null && vr > maxVolRatio15d) {
      maxVolRatio15d = vr;
      maxVolBarIdx15d = i;
    }
  }

  // 20d avg amount & turnover
  const amt20Vals = bars.slice(-20).map(computeBarAmtYi).filter((v) => v != null && v > 0);
  const avgAmt20dYi = amt20Vals.length > 0 ? round2(mean(amt20Vals)) : amountYi;
  const turn20Vals = bars.slice(-20).map((b) => b.turnoverPct).filter((v) => v != null && v >= 0);
  const avgTurnover20dPct = turn20Vals.length > 0 ? round2(mean(turn20Vals)) : turnoverPct;

  // Post-launch avg amount (from launch/surge bar in last 5 days through today, inclusive)
  let postLaunchStartIdx = launchBarIdx >= 0 ? launchBarIdx : n - 1;
  if (launchBarIdx < 0) {
    // Check if there was a >= 2.0x surge bar in the last 5 trading days
    for (let i = Math.max(1, n - 5); i < n; i++) {
      const vr = barVolRatioAt(bars, i);
      const bp = barPctAt(bars, i);
      if (vr != null && vr >= 2.0 && bp != null && bp >= 5.0) {
        postLaunchStartIdx = i;
        break;
      }
    }
  }
  const postLaunchSlice = bars.slice(postLaunchStartIdx);
  const postLaunchAmts = postLaunchSlice.map((b, k) =>
    k === postLaunchSlice.length - 1 && amountYi != null ? amountYi : computeBarAmtYi(b)
  ).filter((v) => v != null && v > 0);
  const postLaunchAvgAmtYi = postLaunchAmts.length > 0 ? round2(mean(postLaunchAmts)) : amountYi;

  // 5-day objective up-volume-amount ratio (替代易失真的东财主力净流入单指标)
  const last5 = bars.slice(-5);
  let totalAmt5 = 0;
  let upAmt5 = 0;
  for (let i = 0; i < last5.length; i++) {
    const b = last5[i];
    const origIdx = n - last5.length + i;
    const bp = origIdx === n - 1 ? pct : barPctAt(bars, origIdx);
    const a = computeBarAmtYi(b) ?? 1;
    totalAmt5 += a;
    if (b.close >= b.open && (bp == null || bp >= 0)) {
      upAmt5 += a;
    }
  }
  const upVolAmtRatio5d = totalAmt5 > 0 ? round4(upAmt5 / totalAmt5) : 0.5;

  const gain5dPct = n >= 6 && bars[n - 6].close > 0 ? round2(((close - bars[n - 6].close) / bars[n - 6].close) * 100) : null;
  const high60 = Math.max(...bars.slice(-60).map((b) => b.high));
  const low60 = Math.min(...bars.slice(-60).map((b) => b.low));
  const isNewHigh60d = n >= 40 && high60 > 0 && Math.max(high, close) >= high60 * 0.998;
  const volumeCrossMa60 = Boolean(
    ma60 != null &&
      prevMa60 != null &&
      close >= ma60 &&
      prev.close < prevMa60 &&
      (lastVolRatio == null || lastVolRatio >= 1.5)
  );
  const breakBollUpper20 = Boolean(bollUpper20 != null && close > bollUpper20);
  const closePosInRange = high > low ? round2((close - low) / (high - low)) : 1;

  const tradeAnchors = computeTradeAnchorsFromKlines(bars, {
    secid,
    code,
    name,
    boardType,
    asOfDate,
  });

  // Platform breakout validity: 放量 >= 1.8x 站上箱体上沿且未跌破
  const platformUpper = tradeAnchors.platformUpper;
  const breakoutValid = Boolean(
    platformUpper != null &&
      close >= platformUpper * 0.995 &&
      Math.max(lastVolRatio || 0, recent3dMaxVolRatio || 0) >= 1.8
  );

  const preSurgeClose =
    maxVolBarIdx15d > 0
      ? bars[maxVolBarIdx15d - 1].close
      : maxVolBarIdx15d === 0
      ? bars[0].open
      : bars[Math.max(0, n - 2)].close;
  const surgePos60 = high60 > low60 ? clamp((preSurgeClose - low60) / (high60 - low60), 0, 1) : 0.5;
  const holdingSurgeLow =
    tradeAnchors.surgeDayLow != null ? close >= tradeAnchors.surgeDayLow * 0.995 : true;

  return {
    valid: true,
    bars,
    barCount: n,
    code,
    secid,
    name,
    boardType,
    close: round2(close),
    open: round2(open),
    high: round2(high),
    low: round2(low),
    pct: round2(pct),
    turnoverPct: round2(turnoverPct),
    amountYi: round2(amountYi),
    floatCapYi: round2(floatCapYi),
    ma5: round2(ma5),
    ma10: round2(ma10),
    ma20: round2(ma20),
    ma60: round2(ma60),
    ma20Slope5d: round4(ma20Slope5d),
    ma20Rising,
    ma20BiasPct,
    maConvergencePct,
    bollUpper20,
    volRatio: round2(lastVolRatio),
    recent3dMaxVolRatio: round2(recent3dMaxVolRatio),
    recent3dHasLaunchBar,
    maxVolRatio15d: round2(maxVolRatio15d),
    surgePos60: round4(surgePos60),
    holdingSurgeLow,
    upVolAmtRatio5d,
    avgAmt20dYi,
    avgTurnover20dPct,
    postLaunchAvgAmtYi,
    gain5dPct,
    high60: round2(high60),
    low60: round2(low60),
    isNewHigh60d,
    volumeCrossMa60,
    breakBollUpper20,
    closePosInRange,
    platformUpper,
    breakoutValid,
    tradeAnchors,
  };
}

/**
 * A/B/C 三层精算（0-1 标准化，总分 = 0.35*A + 0.35*B + 0.30*C）
 */
function computeThreeLayerScores(feat, ctx = {}) {
  const {
    themeZtCount = 0,
    lbc = 0,
    leaderRank = null,
    kbGrade = null,
    mainNetYi = null,
    independentMode = false,
  } = ctx;

  // Layer A: 主力入场 (35%)
  const vr15 = feat.maxVolRatio15d ?? feat.volRatio ?? 0;
  const volScore =
    vr15 >= 3.0 ? 1.0 : vr15 >= 2.0 ? 0.75 + ((vr15 - 2.0) / 1.0) * 0.25 : clamp(vr15 / 2.5, 0, 0.75);
  const posScore =
    feat.surgePos60 <= 0.45
      ? 1.0
      : feat.surgePos60 <= 0.65
      ? 0.8
      : feat.surgePos60 <= 0.85
      ? 0.55
      : 0.35;
  const holdScore = feat.holdingSurgeLow ? 1.0 : 0.2;
  const upBarScore = clamp(feat.upVolAmtRatio5d ?? 0.5, 0, 1);
  const flowAuxBonus = mainNetYi != null && mainNetYi > 0.5 ? 0.04 : 0;
  const A = round4(clamp(0.32 * volScore + 0.23 * posScore + 0.20 * holdScore + 0.25 * upBarScore + flowAuxBonus, 0, 1));

  // Layer B: 形态结构 (35%)
  let breakoutScore = 0.25;
  if (feat.breakoutValid) breakoutScore = 1.0;
  else if (feat.platformUpper != null && feat.close >= feat.platformUpper * 0.96) breakoutScore = 0.6;
  else if (feat.isNewHigh60d || feat.breakBollUpper20) breakoutScore = 0.75;

  let maScore = 0.3;
  if (feat.ma5 != null && feat.ma10 != null && feat.ma20 != null) {
    const bullOrder = feat.close >= feat.ma5 && feat.ma5 >= feat.ma10 && feat.ma10 >= feat.ma20;
    if (bullOrder && feat.ma20Rising) maScore = 1.0;
    else if (bullOrder || (feat.close >= feat.ma20 && feat.ma20Rising)) maScore = 0.75;
    else if (feat.close >= feat.ma20) maScore = 0.55;
  }

  let healthScore = 0.6;
  if (feat.ma20BiasPct != null) {
    if (feat.ma20BiasPct >= 0 && feat.ma20BiasPct <= 18) healthScore = 1.0;
    else if (feat.ma20BiasPct > 18 && feat.ma20BiasPct <= 28) healthScore = 0.65;
    else if (feat.ma20BiasPct < 0 && feat.ma20BiasPct >= -5) healthScore = 0.55;
    else healthScore = 0.2;
  }
  const B = round4(clamp(0.45 * breakoutScore + 0.30 * maScore + 0.25 * healthScore, 0, 1));

  // Layer C: 题材辨识 (30%)
  let themeScore = 0.15;
  if (independentMode) {
    // 独立强度池按自身爆发辨识度与突破硬信号计分，不因非主线题材直接归零
    themeScore = feat.isNewHigh60d ? 0.85 : feat.volumeCrossMa60 || feat.breakBollUpper20 ? 0.7 : 0.45;
  } else {
    if (themeZtCount >= 8) themeScore = 1.0;
    else if (themeZtCount >= 5) themeScore = 0.85;
    else if (themeZtCount >= 3) themeScore = 0.68;
    else if (themeZtCount >= 1) themeScore = 0.35;
  }

  let roleScore = 0.3;
  const isMidArmy = (feat.amountYi ?? 0) >= 12 && (feat.floatCapYi ?? 0) >= 100;
  if (lbc >= 3 || leaderRank === 1) roleScore = 1.0;
  else if (lbc === 2 || (leaderRank != null && leaderRank <= 3) || isMidArmy) roleScore = 0.82;
  else if ((feat.amountYi ?? 0) >= 6) roleScore = 0.62;
  else if ((feat.amountYi ?? 0) >= 2.5) roleScore = 0.45;

  const kbScore = kbGrade === 'A' ? 1.0 : kbGrade === 'B' ? 0.75 : 0.25;
  const C = round4(clamp(0.40 * themeScore + 0.40 * roleScore + 0.20 * kbScore, 0, 1));

  const composite = round4(0.35 * A + 0.35 * B + 0.30 * C);
  return {
    A,
    B,
    C,
    composite,
    compositePct: round2(composite * 100),
  };
}

/**
 * 完整一票否决集评估（触发任一打入 reject，原分保留供冻结台账追踪误杀率）
 */
function evaluateVetos(feat, ctx = {}) {
  const {
    anomaly = null,
    kbEndorsed = false,
    lbc = 0,
    leaderRank = null,
    firstSealTime = '',
    openCount = 0,
    isZt = false,
    recent3dHasZt = false,
    lateSneak = false,
    usePostLaunchLiquidity = false,
  } = ctx;

  const vetoReasons = [];
  const vetoDetails = [];
  let ma60Exemption = false;
  let positionStrictNote = null;

  // 1) below_ma60（带底部爆量收复在即豁免）
  if (feat.ma60 != null && feat.close < feat.ma60) {
    const canExempt =
      (feat.recent3dMaxVolRatio ?? 0) >= 2.5 &&
      (feat.recent3dHasLaunchBar || recent3dHasZt || (feat.pct != null && feat.pct >= 5)) &&
      feat.close >= feat.ma60 * 0.95;
    if (canExempt) {
      ma60Exemption = true;
      positionStrictNote = 'MA60 待收复·仓位从严';
    } else {
      vetoReasons.push('below_ma60');
      vetoDetails.push({
        rule: 'below_ma60',
        label: '跌破MA60',
        detail: `收盘 ¥${feat.close} 低于 MA60(¥${feat.ma60}) 且不满足近3日底部≥2.5x爆量收复豁免`,
      });
    }
  }

  // 2) ma20_overextended（主板 > 30%，20cm/30cm > 40%）
  const maxBias = feat.boardType === '10cm' ? 30 : 40;
  if (feat.ma20BiasPct != null && feat.ma20BiasPct > maxBias) {
    vetoReasons.push('ma20_overextended');
    vetoDetails.push({
      rule: 'ma20_overextended',
      label: 'MA20乖离过大',
      detail: `乖离 MA20 达 +${feat.ma20BiasPct}% > ${maxBias}%（${feat.boardType}上限）`,
    });
  }

  // 3) one_word_untradable（一字板买不进：开盘=涨停=最低且换手 < 1.5%）
  const limitFloor = getCnBoardPriceLimitPct(feat.code || feat.secid, feat.name) * 0.95;
  const flatLimitBar =
    feat.open != null &&
    feat.low != null &&
    feat.high != null &&
    Math.abs(feat.open - feat.low) < 1e-6 &&
    Math.abs(feat.open - feat.high) < 1e-6 &&
    Math.abs(feat.close - feat.high) < 1e-6 &&
    (feat.pct == null || feat.pct >= limitFloor);
  const seal0925NoOpen = String(firstSealTime || '').startsWith('09:25') && Number(openCount || 0) === 0;
  if ((flatLimitBar || seal0925NoOpen) && feat.turnoverPct != null && feat.turnoverPct < 1.5) {
    vetoReasons.push('one_word_untradable');
    vetoDetails.push({
      rule: 'one_word_untradable',
      label: '一字板买不进',
      detail: `一字涨停封死且换手仅 ${feat.turnoverPct}% < 1.5%，缺乏可交易换手买点`,
    });
  }

  // 4) low_liquidity（通道①按流通市值分档20日均额+换手<0.8%；通道③改用启动后日均成交额）
  const cap = feat.floatCapYi;
  const minAmtYi = cap == null || cap < 50 ? 1.0 : cap <= 200 ? 1.5 : 2.0;
  if (usePostLaunchLiquidity) {
    if (feat.postLaunchAvgAmtYi != null && feat.postLaunchAvgAmtYi < 1.0) {
      vetoReasons.push('low_liquidity');
      vetoDetails.push({
        rule: 'low_liquidity',
        label: '启动后流动性不足',
        detail: `启动以来日均成交额 ${feat.postLaunchAvgAmtYi}亿 < 1.0亿`,
      });
    }
  } else {
    const amtTooLow = feat.avgAmt20dYi != null && feat.avgAmt20dYi < minAmtYi;
    const turnTooLow = feat.avgTurnover20dPct != null ? feat.avgTurnover20dPct < 0.8 : feat.avgAmt20dYi != null && feat.avgAmt20dYi < minAmtYi * 0.5;
    if (amtTooLow && turnTooLow) {
      vetoReasons.push('low_liquidity');
      vetoDetails.push({
        rule: 'low_liquidity',
        label: '流动性不足',
        detail: `20日均额 ${feat.avgAmt20dYi}亿 < 分档门槛 ${minAmtYi}亿 且日均换手 ${feat.avgTurnover20dPct ?? '—'}% < 0.8%`,
      });
    }
  }

  // 5) copycat_noise（跟风杂毛：非龙头/非中军 + 无认知库背书 + 小市值低成交尾盘偷袭）
  const isLeaderOrMidArmy =
    (leaderRank != null && leaderRank <= 3) ||
    lbc >= 2 ||
    ((feat.amountYi ?? 0) >= 12 && (feat.floatCapYi ?? 0) >= 100);
  const isLateSeal = lateSneak === true || (String(firstSealTime || '') >= '14:25' && String(firstSealTime || '') <= '15:00');
  const isSmallLowAmt =
    (feat.floatCapYi != null && feat.floatCapYi < 45) &&
    (feat.amountYi != null && feat.amountYi < 2.2);
  if (!isLeaderOrMidArmy && !kbEndorsed && isSmallLowAmt && (isLateSeal || (!isZt && feat.closePosInRange >= 0.85 && (feat.pct ?? 0) >= 5 && (feat.amountYi ?? 0) < 1.5))) {
    vetoReasons.push('copycat_noise');
    vetoDetails.push({
      rule: 'copycat_noise',
      label: '跟风杂毛',
      detail: `非龙头/非中军、无认知库背书，小流通市值(${feat.floatCapYi}亿)低成交(${feat.amountYi}亿)尾盘偷袭`,
    });
  }

  // 6) anomaly_redline（严重异动红线或列入卡片 174 监控）
  if (anomaly && (anomaly.riskLevel === 'triggered' || anomaly.isManualRedline || anomaly.inCard174)) {
    vetoReasons.push('anomaly_redline');
    vetoDetails.push({
      rule: 'anomaly_redline',
      label: '严重异动红线',
      detail: anomaly.statusText || '已触及交易所严重异动红线或列入卡片174重点监控',
    });
  }

  return {
    vetoReasons,
    vetoDetails,
    ma60Exemption,
    positionStrictNote,
  };
}

/**
 * 通道①（启动池）单标评估
 */
function evaluateChannel1Candidate(stock, klines, ctx = {}) {
  const feat = extractTechnicalFeatures(klines, stock, ctx.asOfDate);
  if (!feat.valid || feat.barCount < 55) {
    return { skipped: true, reason: feat.valid ? 'new_listing_lt_55d' : 'insufficient_klines' };
  }

  const scores = computeThreeLayerScores(feat, {
    themeZtCount: ctx.themeZtCount ?? 0,
    lbc: stock.lbc ?? 0,
    leaderRank: stock.leaderRank ?? null,
    kbGrade: ctx.kbGrade ?? null,
    mainNetYi: stock.mainNetYi ?? null,
    independentMode: false,
  });

  const veto = evaluateVetos(feat, {
    anomaly: ctx.anomaly ?? null,
    kbEndorsed: Boolean(ctx.kbGrade),
    lbc: stock.lbc ?? 0,
    leaderRank: stock.leaderRank ?? null,
    firstSealTime: stock.firstSealTime || '',
    openCount: stock.openCount ?? 0,
    isZt: Boolean(stock.isZt),
    recent3dHasZt: Boolean(stock.recent3dHasZt || stock.isZt),
    lateSneak: Boolean(stock.lateSneak),
    usePostLaunchLiquidity: false,
  });

  const hasVeto = veto.vetoReasons.length > 0;
  const tier = hasVeto ? 'reject' : scores.composite >= 0.6 ? 'core' : 'watch';
  const executable = tier === 'core';

  return {
    skipped: false,
    secid: feat.secid,
    code: feat.code,
    name: feat.name,
    theme: stock.theme || stock.industry || '其他',
    industry: stock.industry || stock.theme || '',
    boardType: feat.boardType,
    channel: 'launch',
    channelLabel: '通道① · 启动池',
    tier,
    executable,
    price: feat.close,
    close: feat.close,
    pct: feat.pct,
    amountYi: feat.amountYi,
    avgAmt20dYi: feat.avgAmt20dYi,
    floatCapYi: feat.floatCapYi,
    turnoverPct: feat.turnoverPct,
    volRatio: feat.volRatio,
    gain5dPct: feat.gain5dPct,
    pct5d: feat.gain5dPct,
    ma20BiasPct: feat.ma20BiasPct,
    lbc: stock.lbc ?? 0,
    leaderRank: stock.leaderRank ?? null,
    leaderBadge: stock.leaderBadge ?? null,
    role: stock.leaderBadge || ((feat.amountYi ?? 0) >= 12 && (feat.floatCapYi ?? 0) >= 100 ? '中军' : null),
    sourceTag: stock.sourceTag || (stock.isZt ? '近3日涨停池' : '当日准涨停'),
    breakoutValid: feat.breakoutValid,
    scores,
    scoreA: scores.A,
    scoreB: scores.B,
    scoreC: scores.C,
    score: scores.composite,
    compositeScore: scores.composite,
    scorePct: scores.compositePct,
    vetoReasons: veto.vetoReasons,
    vetoDetails: veto.vetoDetails,
    ma60Exemption: veto.ma60Exemption,
    ma60Exempt: veto.ma60Exemption,
    ma60ExemptionNote: veto.positionStrictNote,
    positionStrictNote: veto.positionStrictNote,
    kbEndorsed: Boolean(ctx.kbGrade),
    kbGrade: ctx.kbGrade || null,
    kbCards: Array.isArray(ctx.kbCards) ? ctx.kbCards : [],
    kbCardIds: Array.isArray(ctx.kbCards) ? ctx.kbCards.map((c) => c.id).filter(Boolean) : [],
    chainStatus: ctx.chainInfo?.chainStatus || 'mainline',
    chainBadge: ctx.chainInfo?.chainBadge || '主线',
    chainNote: ctx.chainInfo?.chainNote || '',
    sectorPct: ctx.chainInfo?.sectorPct ?? null,
    triggerCondition: null,
    catalystStatus: 'not_required',
    catalystSource: 'not_required',
    catalystEvidence: null,
    catalystInfo: null,
    catalystOverride: null,
    independentGate: null,
    anomaly: ctx.anomaly
      ? {
          riskLevel: ctx.anomaly.riskLevel || 'safe',
          dev10dPct: ctx.anomaly.dev10dPct ?? null,
          dev30dPct: ctx.anomaly.dev30dPct ?? null,
          isManualRedline: Boolean(ctx.anomaly.isManualRedline || ctx.anomaly.inCard174),
          statusText: ctx.anomaly.statusText || '',
        }
      : null,
    tradeAnchors: feat.tradeAnchors,
    anchors: feat.tradeAnchors,
    entryAnchor: feat.tradeAnchors?.recommendedPullbackEntry ?? feat.close,
    defenseAnchor: feat.tradeAnchors?.recommendedDefense ?? null,
  };
}

/**
 * 通道②（蓄势池）单标评估（强纪律：一律 executable: false，绝不计入当日建议买入仓位）
 */
function evaluateChannel2Candidate(stock, klines, ctx = {}) {
  const feat = extractTechnicalFeatures(klines, stock, ctx.asOfDate);
  if (!feat.valid || feat.barCount < 55) {
    return { matched: false, reason: feat.valid ? 'new_listing_lt_55d' : 'insufficient_klines' };
  }

  // 初筛条件
  if (feat.avgAmt20dYi == null || feat.avgAmt20dYi < 0.6) {
    return { matched: false, reason: 'avg_amt_lt_0_6yi' };
  }
  if (feat.pct == null || feat.pct < -2.0 || feat.pct > 4.5) {
    return { matched: false, reason: 'pct_out_of_ambush_band' };
  }
  if (feat.turnoverPct != null && (feat.turnoverPct < 0.25 || feat.turnoverPct > 6.0)) {
    return { matched: false, reason: 'turnover_out_of_ambush_band' };
  }

  // 形态精算
  if (feat.maConvergencePct == null || feat.maConvergencePct > 3.5) {
    return { matched: false, reason: 'ma_not_converged' };
  }
  if (feat.volRatio == null || feat.volRatio > 0.85) {
    return { matched: false, reason: 'volume_not_shrunk' };
  }
  if (feat.close < feat.open) {
    return { matched: false, reason: 'not_red_close' };
  }
  if (!feat.ma20Rising) {
    return { matched: false, reason: 'ma20_not_rising' };
  }

  // 趋势过滤：收盘 >= MA60 或蓄势豁免（三线粘合<=3.5% + MA20上行 + 距MA60 ±3%以内）
  let ma60AmbushExempt = false;
  if (feat.ma60 != null && feat.close < feat.ma60) {
    const distToMa60 = Math.abs((feat.close - feat.ma60) / feat.ma60);
    if (distToMa60 <= 0.03) {
      ma60AmbushExempt = true;
    } else {
      return { matched: false, reason: 'below_ma60_no_ambush_exempt' };
    }
  }

  // 蓄势质量分（仅用于池内排序，绝不转化为当日买入执行权）
  const convScore = clamp(1 - feat.maConvergencePct / 3.5, 0, 1);
  const shrinkScore = clamp(1 - feat.volRatio / 0.85, 0, 1);
  const nearPlatScore =
    feat.platformUpper != null && feat.platformUpper > 0
      ? clamp(1 - Math.abs(feat.platformUpper - feat.close) / feat.platformUpper / 0.1, 0, 1)
      : 0.5;
  const themeZtCount = ctx.themeZtCount ?? 0;
  const themeBonus = themeZtCount >= 3 ? 0.9 : themeZtCount >= 1 ? 0.6 : 0.3;
  const composite = round4(clamp(0.35 * convScore + 0.30 * shrinkScore + 0.20 * nearPlatScore + 0.15 * themeBonus, 0, 1));

  const themeName = stock.theme || stock.industry || '同题材';
  const platText = feat.platformUpper != null ? `¥${feat.platformUpper}` : '箱体上沿';
  const triggerCondition = `放量≥1.5x站上平台上沿 ${platText}，或同题材「${themeName}」出现首板≥2家`;

  return {
    matched: true,
    secid: feat.secid,
    code: feat.code,
    name: feat.name,
    theme: themeName,
    industry: stock.industry || themeName,
    boardType: feat.boardType,
    channel: 'ambush',
    channelLabel: '通道② · 蓄势池',
    tier: 'ambush',
    // 强纪律：蓄势未触发绝不买入！
    executable: false,
    triggered: false,
    positionQuotaPct: 0,
    price: feat.close,
    close: feat.close,
    pct: feat.pct,
    amountYi: feat.amountYi,
    avgAmt20dYi: feat.avgAmt20dYi,
    floatCapYi: feat.floatCapYi,
    turnoverPct: feat.turnoverPct,
    volRatio: feat.volRatio,
    gain5dPct: feat.gain5dPct,
    pct5d: feat.gain5dPct,
    ma20BiasPct: feat.ma20BiasPct,
    maConvergencePct: feat.maConvergencePct,
    ma60AmbushExempt,
    breakoutValid: false,
    scores: {
      A: round4(shrinkScore),
      B: round4(convScore),
      C: round4(themeBonus),
      composite,
      compositePct: round2(composite * 100),
    },
    scoreA: round4(shrinkScore),
    scoreB: round4(convScore),
    scoreC: round4(themeBonus),
    score: composite,
    compositeScore: composite,
    scorePct: round2(composite * 100),
    vetoReasons: [],
    vetoDetails: [],
    ma60Exemption: ma60AmbushExempt,
    ma60Exempt: ma60AmbushExempt,
    ma60ExemptionNote: ma60AmbushExempt ? '距MA60 ±3%内蓄势豁免·未触发绝不买入' : '蓄势未触发·严禁提前建仓',
    positionStrictNote: ma60AmbushExempt ? '距MA60 ±3%内蓄势豁免·未触发绝不买入' : '蓄势未触发·严禁提前建仓',
    kbEndorsed: Boolean(ctx.kbGrade),
    kbGrade: ctx.kbGrade || null,
    kbCards: Array.isArray(ctx.kbCards) ? ctx.kbCards : [],
    kbCardIds: Array.isArray(ctx.kbCards) ? ctx.kbCards.map((c) => c.id).filter(Boolean) : [],
    chainStatus: ctx.chainInfo?.chainStatus || 'non_mainline',
    chainBadge: ctx.chainInfo?.chainBadge || '蓄势待发',
    chainNote: ctx.chainInfo?.chainNote || '',
    sectorPct: ctx.chainInfo?.sectorPct ?? null,
    ambushWithoutResonance: themeZtCount < 3,
    triggerCondition,
    catalystStatus: 'not_required',
    catalystSource: 'not_required',
    catalystEvidence: null,
    catalystInfo: null,
    catalystOverride: null,
    independentGate: null,
    anomaly: null,
    tradeAnchors: feat.tradeAnchors,
    anchors: feat.tradeAnchors,
    entryAnchor: feat.platformUpper ?? feat.tradeAnchors?.recommendedPullbackEntry ?? feat.close,
    defenseAnchor: feat.tradeAnchors?.recommendedDefense ?? null,
  };
}

/**
 * 通道③（独立强度池）单标评估（5 入口条件 + 两段式催化闸门 + 五条件合取零折算）
 */
function evaluateChannel3Candidate(stock, klines, ctx = {}) {
  const feat = extractTechnicalFeatures(klines, stock, ctx.asOfDate);
  if (!feat.valid || feat.barCount < 55) {
    return { entryMatched: false, reason: feat.valid ? 'new_listing_lt_55d' : 'insufficient_klines' };
  }

  // 入口条件 1：近 3 日出现启动大阳（主板 >= 7% / 20cm >= 12%）或涨停
  const cond1LaunchBar = Boolean(feat.recent3dHasLaunchBar || stock.recent3dHasZt || stock.isZt);
  // 入口条件 2：硬形态信号三居其一（60日新高 / 放量上穿MA60 / 突破20日布林上轨）
  const hardSignals = [];
  if (feat.isNewHigh60d) hardSignals.push('new_high_60d');
  if (feat.volumeCrossMa60) hardSignals.push('volume_cross_ma60');
  if (feat.breakBollUpper20) hardSignals.push('break_boll_upper_20');
  const cond2HardSignal = hardSignals.length > 0;
  // 入口条件 3：启动后流动性口径（自爆量启动日含当日以来日均成交额 >= 1.0亿）
  const cond3PostLaunchLiq = feat.postLaunchAvgAmtYi != null && feat.postLaunchAvgAmtYi >= 1.0;
  // 入口条件 4：启动新鲜度（当日涨幅 >= +3% 且近 5 日累计涨幅 <= +25%）
  const cond4Freshness = feat.pct != null && feat.pct >= 3.0 && (feat.gain5dPct == null || feat.gain5dPct <= 25.0);

  if (!cond1LaunchBar || !cond2HardSignal || !cond3PostLaunchLiq || !cond4Freshness) {
    return {
      entryMatched: false,
      reason: !cond1LaunchBar
        ? 'no_recent_3d_launch'
        : !cond2HardSignal
        ? 'no_hard_pattern_signal'
        : !cond3PostLaunchLiq
        ? 'post_launch_liquidity_lt_1yi'
        : 'freshness_out_of_range',
    };
  }

  const scores = computeThreeLayerScores(feat, {
    themeZtCount: ctx.themeZtCount ?? 0,
    lbc: stock.lbc ?? 0,
    leaderRank: stock.leaderRank ?? null,
    kbGrade: ctx.kbGrade ?? null,
    mainNetYi: stock.mainNetYi ?? null,
    independentMode: true,
  });

  // 通道③采用启动后流动性口径进行否决检验，防止误杀刚放量的独立大牛
  const veto = evaluateVetos(feat, {
    anomaly: ctx.anomaly ?? null,
    kbEndorsed: Boolean(ctx.kbGrade),
    lbc: stock.lbc ?? 0,
    leaderRank: stock.leaderRank ?? null,
    firstSealTime: stock.firstSealTime || '',
    openCount: stock.openCount ?? 0,
    isZt: Boolean(stock.isZt),
    recent3dHasZt: Boolean(stock.recent3dHasZt || stock.isZt),
    lateSneak: Boolean(stock.lateSneak),
    usePostLaunchLiquidity: true,
  });

  // 两段式催化实证闸门：Stage 1 确定性白名单正则 + Stage 2 人工留痕覆盖
  const whitelistMatch = matchAnnouncementWhitelist(ctx.announcements || [], ctx.asOfDate, 10);
  const manualOverride = ctx.manualOverride || null;

  let catalystStatus = 'rumor_pending';
  let catalystSource = 'none';
  let catalystEvidence = null;

  if (whitelistMatch.matched) {
    catalystStatus = 'confirmed';
    catalystSource = 'exchange_whitelist';
    catalystEvidence = {
      title: whitelistMatch.title,
      date: whitelistMatch.date,
      category: whitelistMatch.category,
      ruleId: whitelistMatch.ruleId,
      url: whitelistMatch.url,
    };
  } else if (manualOverride && manualOverride.url) {
    catalystStatus = 'confirmed';
    catalystSource = 'manual_override';
    catalystEvidence = {
      title: manualOverride.title || '人工公告实证放行',
      date: manualOverride.date || ctx.asOfDate || '',
      category: '人工公告实证放行',
      url: manualOverride.url,
      note: manualOverride.note || '',
      confirmedAt: manualOverride.updatedAt || manualOverride.createdAt || null,
    };
  }

  // 五项合取硬闸门（缺一不可，零折算）
  const gateChecks = {
    noVeto: veto.vetoReasons.length === 0,
    strongMainForce: scores.A >= 0.85,
    breakoutValid: feat.breakoutValid,
    catalystConfirmed: catalystStatus === 'confirmed',
    scorePassed: scores.composite >= 0.6,
  };
  const failureReasons = [];
  if (!gateChecks.noVeto) failureReasons.push(`veto:${veto.vetoReasons.join(',')}`);
  if (!gateChecks.strongMainForce) failureReasons.push(`layerA_${scores.A}_lt_0.85`);
  if (!gateChecks.breakoutValid) failureReasons.push('breakout_invalid');
  if (!gateChecks.catalystConfirmed) failureReasons.push('catalyst_rumor_pending');
  if (!gateChecks.scorePassed) failureReasons.push(`score_${scores.composite}_lt_0.60`);

  const allPassed =
    gateChecks.noVeto &&
    gateChecks.strongMainForce &&
    gateChecks.breakoutValid &&
    gateChecks.catalystConfirmed &&
    gateChecks.scorePassed;

  let tier = 'independent_watch';
  let executable = false;
  if (!gateChecks.noVeto) {
    tier = 'reject';
    executable = false;
  } else if (allPassed) {
    tier = 'independent';
    executable = true;
  } else {
    tier = 'independent_watch';
    executable = false;
  }

  const blockedByCatalystOnly =
    gateChecks.noVeto &&
    gateChecks.strongMainForce &&
    gateChecks.breakoutValid &&
    gateChecks.scorePassed &&
    !gateChecks.catalystConfirmed;

  return {
    entryMatched: true,
    secid: feat.secid,
    code: feat.code,
    name: feat.name,
    theme: stock.theme || stock.industry || '独立逻辑',
    industry: stock.industry || stock.theme || '',
    boardType: feat.boardType,
    channel: 'independent',
    channelLabel: '通道③ · 独立强度池',
    tier,
    executable,
    price: feat.close,
    close: feat.close,
    pct: feat.pct,
    amountYi: feat.amountYi,
    avgAmt20dYi: feat.avgAmt20dYi,
    postLaunchAvgAmtYi: feat.postLaunchAvgAmtYi,
    floatCapYi: feat.floatCapYi,
    turnoverPct: feat.turnoverPct,
    volRatio: feat.volRatio,
    gain5dPct: feat.gain5dPct,
    pct5d: feat.gain5dPct,
    ma20BiasPct: feat.ma20BiasPct,
    hardSignals,
    breakoutValid: feat.breakoutValid,
    scores,
    scoreA: scores.A,
    scoreB: scores.B,
    scoreC: scores.C,
    score: scores.composite,
    compositeScore: scores.composite,
    scorePct: scores.compositePct,
    vetoReasons: veto.vetoReasons,
    vetoDetails: veto.vetoDetails,
    ma60Exemption: veto.ma60Exemption,
    ma60Exempt: veto.ma60Exemption,
    ma60ExemptionNote: veto.positionStrictNote,
    positionStrictNote: veto.positionStrictNote,
    kbEndorsed: Boolean(ctx.kbGrade),
    kbGrade: ctx.kbGrade || null,
    kbCards: Array.isArray(ctx.kbCards) ? ctx.kbCards : [],
    kbCardIds: Array.isArray(ctx.kbCards) ? ctx.kbCards.map((c) => c.id).filter(Boolean) : [],
    chainStatus: ctx.chainInfo?.chainStatus || 'non_mainline',
    chainBadge: ctx.chainInfo?.chainBadge || '独立强度',
    chainNote: ctx.chainInfo?.chainNote || '',
    sectorPct: ctx.chainInfo?.sectorPct ?? null,
    triggerCondition:
      catalystStatus === 'rumor_pending'
        ? '卡在 Stage 1 催化实证闸门（rumor_pending）：请点击「一键 AI 核查」或「人工公告实证放行」贴入交易所链接后晋级'
        : null,
    catalystStatus,
    catalystSource,
    catalystEvidence,
    catalystInfo: catalystEvidence,
    catalystOverride: manualOverride || null,
    blockedByCatalystOnly,
    recentAnnouncements: (ctx.announcements || []).slice(0, 6),
    independentGate: {
      ...gateChecks,
      allPassed,
      failureReasons,
    },
    independentGates: {
      noVeto: gateChecks.noVeto,
      scoreAOk: gateChecks.strongMainForce,
      breakoutValid: gateChecks.breakoutValid,
      catalystConfirmed: gateChecks.catalystConfirmed,
      scoreOk: gateChecks.scorePassed,
      allPassed,
    },
    anomaly: ctx.anomaly
      ? {
          riskLevel: ctx.anomaly.riskLevel || 'safe',
          dev10dPct: ctx.anomaly.dev10dPct ?? null,
          dev30dPct: ctx.anomaly.dev30dPct ?? null,
          isManualRedline: Boolean(ctx.anomaly.isManualRedline || ctx.anomaly.inCard174),
          statusText: ctx.anomaly.statusText || '',
        }
      : null,
    tradeAnchors: feat.tradeAnchors,
    anchors: feat.tradeAnchors,
    entryAnchor: feat.tradeAnchors?.recommendedPullbackEntry ?? feat.close,
    defenseAnchor: feat.tradeAnchors?.recommendedDefense ?? null,
  };
}

// ============================================================================
// 1.3 完整三通道扫描编排（scanThreeChannels）
// ============================================================================

function loadZtDaysFromLocalArchive(asOfDate, deps = {}) {
  const filePath = deps.archiveFilePath
    ? path.resolve(String(deps.archiveFilePath))
    : workspaceStateFileReadOnly('theme-cycle-archive.local.json');
  try {
    if (!fs.existsSync(filePath)) return [];
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const daysObj = parsed?.days && typeof parsed.days === 'object' ? parsed.days : {};
    const cutoff = normalizeIsoDate(asOfDate) || todayLocalIso(deps?.now);
    const dates = Object.keys(daysObj)
      .filter((d) => ISO_DATE_RE.test(d) && d <= cutoff)
      .sort((a, b) => a.localeCompare(b))
      .slice(-3);
    return dates.map((d) => ({
      date: d,
      stocks: Array.isArray(daysObj[d]?.stocks) ? daysObj[d].stocks : [],
      themes: Array.isArray(daysObj[d]?.themes) ? daysObj[d].themes : [],
    }));
  } catch {
    return [];
  }
}

function defaultKbCognitionLookup(theme, stockName, asOfDate) {
  const q = [theme, stockName].filter(Boolean).join(' ').trim();
  if (!q) return { grade: null, cards: [] };
  try {
    const ks = require('./knowledge-store.cjs');
    if (typeof ks.getKbSearch !== 'function') return { grade: null, cards: [] };
    const res = ks.getKbSearch({
      query: q,
      kinds: ['cognition'],
      limit: 5,
      asOfDate,
    });
    const hits = Array.isArray(res?.items) ? res.items : Array.isArray(res?.results) ? res.results : [];
    const valid = hits
      .map((h) => {
        const g = String(h.grade || h.rating || h.confidence || '').trim().toUpperCase();
        const normGrade = g === 'A' || g === 'S' || g === 'HIGH' ? 'A' : g === 'B' || g === 'MEDIUM' ? 'B' : null;
        return {
          id: h.id || h.cardId || '',
          title: h.title || h.name || '',
          grade: normGrade,
          score: h.score ?? null,
        };
      })
      .filter((h) => h.grade === 'A' || h.grade === 'B');
    const bestGrade = valid.some((c) => c.grade === 'A') ? 'A' : valid.some((c) => c.grade === 'B') ? 'B' : null;
    return { grade: bestGrade, cards: valid.slice(0, 3) };
  } catch {
    return { grade: null, cards: [] };
  }
}

function applyMarketCapContractLazy(quotes, sourceTag) {
  const rows = Array.isArray(quotes) ? quotes : [];
  let capContract = null;
  try {
    capContract = require('./cn-market-cap-contract.cjs');
  } catch {
    capContract = null;
  }
  if (!capContract || typeof capContract.verifyAndNormalizeCapYi !== 'function') {
    return {
      rows,
      capUnitAudit: {
        unitStatus: 'fallback_passthrough',
        scaleApplied: 1,
        sampleCount: 0,
        sourceTag,
        note: 'cn-market-cap-contract 尚未加载，沿用上游原始市值口径',
      },
    };
  }
  if (!rows.length) {
    return {
      rows,
      capUnitAudit: {
        unitStatus: 'empty_universe',
        scaleApplied: 1,
        sampleCount: 0,
        sourceTag,
      },
    };
  }
  try {
    const res = capContract.verifyAndNormalizeCapYi(rows, sourceTag);
    if (res && Array.isArray(res.rows)) {
      return {
        rows: res.rows,
        capUnitAudit: res.capUnitAudit || { unitStatus: 'verified_yi', scaleApplied: 1, sampleCount: rows.length, sourceTag },
      };
    }
  } catch {
    // safe fallback
  }
  return {
    rows,
    capUnitAudit: {
      unitStatus: 'fallback_passthrough',
      scaleApplied: 1,
      sampleCount: 0,
      sourceTag,
      note: '市值单位反算校验回退原始口径',
    },
  };
}

function pickCnTempSummaryItem(summary) {
  const list = Array.isArray(summary?.indices) ? summary.indices : [];
  if (!list.length) return null;
  return (
    list.find((x) => x?.id === 'cn_all') ||
    list.find((x) => x?.id === 'hs300') ||
    list.find((x) => x?.id === 'sh') ||
    list.find((x) => String(x?.market || '').toUpperCase() === 'CN') ||
    list[0]
  );
}

async function resolveDefaultPositionCap(totalCapPctOverride, asOfDate = null, deps = {}) {
  const override = toNum(totalCapPctOverride);
  let positionV2 = null;
  let marketContext = null;
  let formalCap = null;

  // 即使手工覆写仓位上限，也尝试读取正式温度/positionV2 上下文供看板与配额引擎参考（离线跳过网络）
  const fetchSummaryFn =
    typeof deps.getMarketTempSummary === 'function'
      ? deps.getMarketTempSummary
      : !deps.skipLiveFetch
      ? (() => {
          try {
            const tempEngine = require('./market-temperature-engine.cjs');
            return typeof tempEngine.getMarketTempSummary === 'function' ? tempEngine.getMarketTempSummary : null;
          } catch {
            return null;
          }
        })()
      : null;

  if (typeof fetchSummaryFn === 'function') {
    const queryParams = {
      indexCode: 'cn_all',
      readOnly: true,
      ...(asOfDate ? { asOfDate } : {}),
    };
    const summary = await fetchSummaryFn(queryParams).catch(() => null);
    const cnItem = pickCnTempSummaryItem(summary);
    if (cnItem && typeof cnItem === 'object') {
      const posObj = cnItem.position && typeof cnItem.position === 'object' ? cnItem.position : null;
      positionV2 = posObj;
      const posCap = toNum(
        posObj?.executedPosPct ??
          posObj?.finalPosPct ??
          posObj?.theoreticalPosPct ??
          posObj?.hardCapPct
      );
      if (posCap != null) formalCap = round2(posCap);
      marketContext = {
        indexId: cnItem.id || 'cn_all',
        temperatureT: toNum(cnItem.temperature),
        temperatureZone: cnItem.tempZoneLabel || cnItem.state || null,
        formalPositionCapPct: formalCap,
        effectivePositionCapPct: override != null ? round2(override) : formalCap,
        positionCapOverridden: override != null,
      };
    }
  }

  if (override != null && override >= 0 && override <= 100) {
    return {
      totalPositionCapPct: round2(override),
      capSource: 'manual_override',
      positionV2,
      marketContext: marketContext || {
        indexId: 'cn_all',
        temperatureT: null,
        temperatureZone: null,
        formalPositionCapPct: formalCap,
        effectivePositionCapPct: round2(override),
        positionCapOverridden: true,
      },
    };
  }

  if (typeof deps.getPositionCapPct === 'function') {
    const cap = toNum(await deps.getPositionCapPct().catch(() => null));
    if (cap != null) {
      return {
        totalPositionCapPct: round2(cap),
        capSource: 'computePositionV2',
        positionV2,
        marketContext: marketContext || {
          indexId: 'cn_all',
          temperatureT: null,
          temperatureZone: null,
          formalPositionCapPct: round2(cap),
          effectivePositionCapPct: round2(cap),
          positionCapOverridden: false,
        },
      };
    }
  }

  if (formalCap != null) {
    return {
      totalPositionCapPct: formalCap,
      capSource: 'computePositionV2',
      positionV2,
      marketContext,
    };
  }

  return {
    totalPositionCapPct: 50,
    capSource: 'default_fallback',
    positionV2,
    marketContext,
  };
}

function normalizeHistoricalChannelStats(rawStats) {
  const mk = (raw) => {
    const n = Math.max(0, Math.round(toNum(raw?.sampleN ?? raw?.n) ?? 0));
    if (n < 20) {
      return {
        available: false,
        sampleN: n,
        minRequiredN: 20,
        t5: null,
        t20: null,
        note: '历史样本不足，不估期望值',
      };
    }
    return {
      available: true,
      sampleN: n,
      minRequiredN: 20,
      t5: raw.t5 || null,
      t20: raw.t20 || null,
      note: `基于 ${n} 笔已成熟历史样本的经验分位分布（非静态拍脑袋概率）`,
    };
  };
  return {
    launch: mk(rawStats?.launch),
    ambush: mk(rawStats?.ambush),
    independent: mk(rawStats?.independent),
  };
}

function buildScanCacheKey({ cutoffIso, normalizedMode, capOverride, deps = {} }) {
  const wsKey = String(deps.workspaceId || process.env.SRW_STATE_DIR || process.env.SRW_DATA_DIR || 'default_ws');
  const capKey = capOverride != null ? String(round2(capOverride)) : 'auto';
  const depSig = [
    getDepRefTag(deps.ztDays, 'live_zt'),
    getDepRefTag(deps.universeQuotes, 'live_univ'),
    getDepRefTag(deps.klinesBySecid || deps.fetchKlines, 'live_kl'),
    getDepRefTag(deps.sectorQuoteMap, 'live_sec'),
    getDepRefTag(deps.announcementsByCode || deps.fetchStockAnnouncementsQuick, 'live_ann'),
    getDepRefTag(deps.getMarketTempSummary || deps.getPositionCapPct, 'live_cap'),
    deps.archiveFilePath ? String(deps.archiveFilePath) : '',
    deps.overridesFilePath ? String(deps.overridesFilePath) : '',
  ].join('|');
  return `${wsKey}::${cutoffIso}::${normalizedMode}::${capKey}::${depSig}`;
}

async function scanThreeChannels(
  { asOfDate = null, totalCapPctOverride = null, portfolioMode = 'incremental_real', forceRefresh = false } = {},
  deps = {}
) {
  const explicitAsOf = parseExplicitAsOfDate(asOfDate, 'asOfDate');
  const todayIso = todayLocalIso(deps?.now);
  const cutoffIso = explicitAsOf || todayIso;
  const isHistorical = Boolean(explicitAsOf && explicitAsOf < todayIso);
  const normalizedMode = portfolioMode === 'standalone_sim' ? 'standalone_sim' : 'incremental_real';
  const numericCapOverride = toNum(totalCapPctOverride);
  const effectiveForceRefresh = Boolean(forceRefresh || deps.forceRefresh);
  const scanCacheKey = buildScanCacheKey({
    cutoffIso,
    normalizedMode,
    capOverride: numericCapOverride,
    deps,
  });

  if (!effectiveForceRefresh) {
    const cachedScan = _scanCache.get(scanCacheKey, SCAN_CACHE_TTL_MS);
    if (cachedScan && typeof cachedScan === 'object') {
      return {
        ...cachedScan,
        meta: {
          ...(cachedScan.meta || {}),
          fromCache: true,
        },
      };
    }
  }

  const degradedReasons = [];

  // 1) 获取近 3 日涨停池
  let ztDays = Array.isArray(deps.ztDays) ? deps.ztDays : loadZtDaysFromLocalArchive(cutoffIso, deps);
  if (ztDays.length === 0 && !deps.ztDays && !deps.skipLiveFetch && !isHistorical) {
    try {
      const hunter = require('./market-hunter-engine.cjs');
      await hunter.archiveDailyThemeCycle({ asOfDate: cutoffIso, backfillDays: 5 }, deps).catch(() => null);
      ztDays = loadZtDaysFromLocalArchive(cutoffIso, deps);
    } catch {
      degradedReasons.push('zt_archive_unavailable');
    }
  }

  // 2) 获取当日跌停池（用于崩塌链 dtCount >= 3 检验）
  let todayDtPool = Array.isArray(deps.todayDtPool) ? deps.todayDtPool : [];
  if (!deps.todayDtPool && !deps.skipLiveFetch && !isHistorical) {
    try {
      const { fetchTopicPoolAll } = require('./market-fetcher.cjs');
      const ymd = cutoffIso.replace(/-/g, '');
      const dtRes = await fetchTopicPoolAll('getTopicDTPool', ymd, 'fund:asc', 500, { timeoutMs: 6000 }).catch(() => null);
      if (dtRes && !dtRes.failed && Array.isArray(dtRes.pool)) {
        todayDtPool = dtRes.pool;
      }
    } catch {
      // non-fatal
    }
  }

  // 3) 获取板块行情映射（用于链内分歧双向检验）
  let sectorQuoteMap = deps.sectorQuoteMap || null;
  if (!sectorQuoteMap && !deps.skipLiveFetch && !isHistorical) {
    try {
      const st = require('./short-term-engine.cjs');
      const cat = await st.fetchFullThemeCatalog(false).catch(() => null);
      if (cat && (Array.isArray(cat.concepts) || Array.isArray(cat.industries))) {
        const m = new Map();
        for (const b of [...(cat.industries || []), ...(cat.concepts || [])]) {
          if (b?.name && b.pct != null) {
            m.set(b.name, { pct: b.pct, code: b.code, kind: b.kind });
          }
        }
        sectorQuoteMap = m;
      }
    } catch {
      degradedReasons.push('sector_catalog_unavailable');
    }
  }

  // 4) 获取全 A / 活跃股报价池 + 市值单位反算校验（历史回溯严禁拉取当日实时 Top500 宇宙）
  let rawUniverse = Array.isArray(deps.universeQuotes) ? deps.universeQuotes : [];
  let universeSourceTag = deps.universeSourceTag || 'injected-quotes';
  if (!deps.universeQuotes && !deps.skipLiveFetch && !isHistorical) {
    try {
      const pe = require('./profit-effect-engine.cjs');
      const top500 = await pe.fetchLiquidUniverseTop500({ expectedTradeYMD: cutoffIso.replace(/-/g, '') }).catch(() => []);
      if (Array.isArray(top500) && top500.length > 0) {
        rawUniverse = top500;
        universeSourceTag = 'eastmoney-top500-liquid';
      }
    } catch {
      degradedReasons.push('universe_quotes_unavailable');
    }
  }

  const { rows: universeQuotes, capUnitAudit } = applyMarketCapContractLazy(rawUniverse, universeSourceTag);
  const quoteByCode = new Map();
  for (const q of universeQuotes) {
    const c = cleanCode(q?.code || q?.secid || q?.f12);
    if (!c) continue;
    quoteByCode.set(c, {
      ...q,
      code: c,
      secid: q.secid || codeToSecid(c),
      name: String(q.name || q.f14 || c).trim(),
      price: toNum(q.price ?? q.f2),
      pct: toNum(q.pct ?? q.f3),
      amountYi: toNum(q.amountYi) ?? (toNum(q.f6) != null ? round2(toNum(q.f6) / 1e8) : null),
      turnoverPct: toNum(q.turnoverPct ?? q.f8),
      volRatio: toNum(q.volRatio ?? q.volumeRatio ?? q.f10),
      floatCapYi: toNum(q.floatCapYi),
      industry: String(q.industry || q.theme || q.f100 || '').trim(),
      theme: String(q.theme || q.industry || q.f100 || '').trim(),
    });
  }

  // 5) 汇总当日题材统计并执行链内分歧双向检验
  const latestZtDay = ztDays.length > 0 ? ztDays[ztDays.length - 1] : { date: cutoffIso, stocks: [] };
  const themeAgg = new Map();
  const dtByTheme = new Map();
  for (const s of todayDtPool) {
    const th = String(s?.theme || s?.hybk || s?.industry || '').trim();
    if (th) dtByTheme.set(th, (dtByTheme.get(th) || 0) + 1);
  }
  const redStatsByTheme = new Map();
  for (const q of quoteByCode.values()) {
    const th = String(q.theme || q.industry || '').trim();
    if (!th || q.pct == null) continue;
    const st = redStatsByTheme.get(th) || { redCount: 0, totalCount: 0 };
    st.totalCount += 1;
    if (q.pct > 0) st.redCount += 1;
    redStatsByTheme.set(th, st);
  }

  for (const s of latestZtDay.stocks || []) {
    const name = String(s?.name || s?.n || '');
    if (isStOrDelisting(name)) continue;
    const th = String(s?.theme || s?.hybk || '其他').trim() || '其他';
    const rawInd = String(s?.industryRaw || s?.hybk || s?.industry || '').trim();
    if (!themeAgg.has(th)) {
      themeAgg.set(th, {
        key: th,
        label: th,
        ztCount: 0,
        lianbanCount: 0,
        dtCount: dtByTheme.get(th) || 0,
        sectorAliases: [],
      });
    }
    const row = themeAgg.get(th);
    if (rawInd && rawInd !== th && !row.sectorAliases.includes(rawInd)) {
      row.sectorAliases.push(rawInd);
    }
    row.ztCount += 1;
    if (Number(s.lbc || 1) >= 2) row.lianbanCount += 1;
  }
  // 补充仅出现跌停或仅在 sectorQuoteMap 中的题材
  for (const [th, dtc] of dtByTheme.entries()) {
    if (!themeAgg.has(th)) {
      themeAgg.set(th, { key: th, label: th, ztCount: 0, lianbanCount: 0, dtCount: dtc });
    }
  }
  for (const [th, row] of themeAgg.entries()) {
    const rs = redStatsByTheme.get(th);
    if (rs && rs.totalCount >= 3) {
      row.redCount = rs.redCount;
      row.totalCount = rs.totalCount;
    }
  }
  const chainDivergence = evaluateThemeChainDivergence([...themeAgg.values()], sectorQuoteMap);
  const lookupChainInfo = (theme, industry) =>
    chainDivergence.byTheme[theme] ||
    chainDivergence.byTheme[industry] ||
    null;

  // 6) 准备依赖解析器（K 线 / 异动 / 认知库 / 公告 / 人工催化覆盖）
  const fetchKlines = async (secid, code) => {
    if (typeof deps.fetchKlines === 'function') {
      return deps.fetchKlines(secid, code, cutoffIso);
    }
    if (deps.klinesBySecid) {
      const m = deps.klinesBySecid;
      const hit = m instanceof Map ? m.get(secid) || m.get(code) : m[secid] || m[code];
      if (Array.isArray(hit)) return hit;
    }
    if (deps.skipLiveFetch) return [];
    const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
    const klineOpts = isHistorical ? { asOfDate: cutoffIso, replayOnly: true } : {};
    return fetchMultiTimeframeKlines(secid, 'CN', 'day', 260, klineOpts).catch(() => []);
  };

  const fetchAnomaly = async (secid, code, name, lbc) => {
    if (typeof deps.computeAnomaly === 'function') {
      return deps.computeAnomaly(secid, code, name, lbc);
    }
    if (deps.anomalyByCode) {
      const m = deps.anomalyByCode;
      return m instanceof Map ? m.get(code) || m.get(secid) || null : m[code] || m[secid] || null;
    }
    if (deps.skipLiveFetch || isHistorical) return null;
    try {
      const { computeSingleStockAnomaly } = require('./short-term-engine.cjs');
      return await computeSingleStockAnomaly(secid, name, lbc || 0).catch(() => null);
    } catch {
      return null;
    }
  };

  const kbCache = new Map();
  const checkKbCognition = async (theme, stockName, code) => {
    const cacheKey = `${theme || ''}|${code || ''}`;
    if (kbCache.has(cacheKey)) return kbCache.get(cacheKey);
    let res = { grade: null, cards: [] };
    if (typeof deps.kbCognitionCheck === 'function') {
      const raw = await deps.kbCognitionCheck({ theme, name: stockName, code, asOfDate: cutoffIso });
      if (typeof raw === 'string') res = { grade: raw, cards: [] };
      else if (raw && typeof raw === 'object') res = { grade: raw.grade || null, cards: raw.cards || [] };
    } else if (!deps.skipKbLookup) {
      res = defaultKbCognitionLookup(theme, stockName, cutoffIso);
    }
    kbCache.set(cacheKey, res);
    return res;
  };

  const overridesRes = loadCatalystOverrides(cutoffIso, deps);
  const overridesByCode = overridesRes.byCode || {};

  // ========================================================================
  // 通道① · 启动池（近3日涨停池并集 ∪ 当日主线准涨停，剔除 ST / 崩塌链 / 降权分歧链）
  // ========================================================================
  const launchRawMap = new Map();
  const todayZtCodeSet = new Set();
  const recent3dZtCodeSet = new Set();
  const hasAnyMultiStockTheme = [...themeAgg.values()].some((t) => (t.ztCount || 0) >= 2);

  for (let dIdx = 0; dIdx < ztDays.length; dIdx++) {
    const day = ztDays[dIdx];
    const isLatest = dIdx === ztDays.length - 1;
    for (const s of day.stocks || []) {
      const c = cleanCode(s?.code || s?.c || s?.secid);
      if (!c) continue;
      const name = String(s?.name || s?.n || c).trim();
      if (isStOrDelisting(name) || isBseCode(c)) continue;
      recent3dZtCodeSet.add(c);
      if (isLatest) todayZtCodeSet.add(c);

      const liveQ = quoteByCode.get(c);
      const prev = launchRawMap.get(c);
      const themeName = String(s.theme || s.hybk || liveQ?.theme || liveQ?.industry || '其他').trim() || '其他';
      const themeCnt = themeAgg.get(themeName)?.ztCount || 0;
      const lbcVal = Math.max(Number(prev?.lbc || 0), Number(s.lbc || 1));
      // 存在明确主线题材时，冷门孤立首板（同题材仅1家且非连板）留给通道③独立强度池审核催化，不被通道①吞并
      if (hasAnyMultiStockTheme && themeCnt <= 1 && lbcVal <= 1 && !prev) {
        if (!quoteByCode.has(c)) {
          quoteByCode.set(c, {
            secid: s.secid || codeToSecid(c),
            code: c,
            name,
            theme: themeName,
            industry: String(s.hybk || themeName),
            price: toNum(s.price),
            pct: toNum(s.pct),
            amountYi: toNum(s.amountYi),
            floatCapYi: toNum(s.floatCapYi),
            turnoverPct: toNum(s.turnoverPct),
            volRatio: toNum(s.volRatio),
          });
        }
        continue;
      }

      const merged = {
        ...(liveQ || {}),
        secid: s.secid || liveQ?.secid || codeToSecid(c),
        code: c,
        name: liveQ?.name || name,
        theme: themeName,
        industry: String(liveQ?.industry || s.hybk || s.theme || '').trim(),
        price: liveQ?.price ?? toNum(s.price),
        pct: liveQ?.pct ?? toNum(s.pct),
        amountYi: liveQ?.amountYi ?? toNum(s.amountYi),
        floatCapYi: liveQ?.floatCapYi ?? toNum(s.floatCapYi),
        turnoverPct: liveQ?.turnoverPct ?? toNum(s.turnoverPct),
        volRatio: liveQ?.volRatio ?? toNum(s.volRatio),
        lbc: lbcVal,
        leaderRank:
          prev?.leaderRank && s.leaderRank
            ? Math.min(prev.leaderRank, s.leaderRank)
            : s.leaderRank ?? prev?.leaderRank ?? null,
        leaderBadge: s.leaderBadge || prev?.leaderBadge || null,
        firstSealTime: s.firstSealTime || prev?.firstSealTime || '',
        openCount: s.openCount ?? prev?.openCount ?? 0,
        isZt: isLatest || Boolean(prev?.isZt),
        recent3dHasZt: true,
        lateSneak: Boolean(s.lateSneak || prev?.lateSneak),
        sourceTag: isLatest ? '当日涨停' : '近3日涨停',
      };
      launchRawMap.set(c, merged);
    }
  }

  // 当日主线准涨停（20cm >= +12% / 主板 >= +7% 且量比 >= 1.8，非主线孤立突破留给通道③）
  for (const q of quoteByCode.values()) {
    if (launchRawMap.has(q.code)) continue;
    if (isStOrDelisting(q.name) || isBseCode(q.code)) continue;
    const ch = lookupChainInfo(q.theme, q.industry);
    const themeCnt = ch?.ztCount ?? themeAgg.get(q.theme)?.ztCount ?? 0;
    if (hasAnyMultiStockTheme && themeCnt < 2 && ch?.chainStatus !== 'mainline') continue;
    const bt = inferBoardType(q.code);
    const pctFloor = bt === '10cm' ? 7.0 : 12.0;
    if (q.pct != null && q.pct >= pctFloor && (q.volRatio == null || q.volRatio >= 1.8)) {
      launchRawMap.set(q.code, {
        ...q,
        isZt: false,
        recent3dHasZt: false,
        lbc: 0,
        leaderRank: null,
        leaderBadge: null,
        sourceTag: '当日准涨停',
      });
    }
  }

  const launchUniverseCount = launchRawMap.size;
  const launchFiltered = [];
  const launchChainFilteredCodes = new Set();
  for (const cand of launchRawMap.values()) {
    const ch = lookupChainInfo(cand.theme, cand.industry);
    if (ch && (ch.chainStatus === 'collapsed_excluded' || ch.chainStatus === 'divergent_demoted')) {
      launchChainFilteredCodes.add(cand.code);
      continue;
    }
    launchFiltered.push({ cand, chainInfo: ch });
  }

  const maxLaunchEval = Number(deps.maxLaunchEval) || 50;
  const launchToEval = launchFiltered
    .sort((a, b) => (b.cand.lbc || 0) - (a.cand.lbc || 0) || (b.cand.amountYi || 0) - (a.cand.amountYi || 0))
    .slice(0, maxLaunchEval);

  const launchEvaluatedRaw = await mapWithConcurrency(launchToEval, 8, async ({ cand, chainInfo }) => {
    const klines = await fetchKlines(cand.secid, cand.code);
    if (!Array.isArray(klines) || klines.length < 2) return null;
    const [anomaly, kb] = await Promise.all([
      fetchAnomaly(cand.secid, cand.code, cand.name, cand.lbc),
      checkKbCognition(cand.theme, cand.name, cand.code),
    ]);
    const res = evaluateChannel1Candidate(cand, klines, {
      asOfDate: cutoffIso,
      themeZtCount: chainInfo?.ztCount ?? themeAgg.get(cand.theme)?.ztCount ?? 0,
      chainInfo,
      anomaly,
      kbGrade: kb.grade,
      kbCards: kb.cards,
    });
    return res.skipped ? null : res;
  });

  const launchAll = launchEvaluatedRaw
    .filter(Boolean)
    .sort((a, b) => b.compositeScore - a.compositeScore || (b.amountYi || 0) - (a.amountYi || 0));
  const launchCore = launchAll.filter((x) => x.tier === 'core');
  const launchWatch = launchAll.filter((x) => x.tier === 'watch');
  const launchReject = launchAll.filter((x) => x.tier === 'reject');
  const launchEvaluatedCodes = new Set(launchAll.map((x) => x.code));

  // ========================================================================
  // 通道② · 蓄势池（左侧埋伏，严守 executable: false）
  // ========================================================================
  const ambushPrefiltered = [];
  for (const q of quoteByCode.values()) {
    if (isStOrDelisting(q.name) || isBseCode(q.code)) continue;
    if (todayZtCodeSet.has(q.code)) continue;
    const ch = lookupChainInfo(q.theme, q.industry);
    if (ch && ch.chainStatus === 'collapsed_excluded') continue;
    if (q.pct == null || q.pct < -2.0 || q.pct > 4.5) continue;
    if (q.turnoverPct != null && (q.turnoverPct < 0.25 || q.turnoverPct > 6.0)) continue;
    if (q.volRatio != null && q.volRatio > 1.05) continue; // 初筛放宽少许，精算按 K 线严格校验 <= 0.85
    ambushPrefiltered.push({ cand: q, chainInfo: ch });
  }

  const maxAmbushEval = Number(deps.maxAmbushEval) || 40;
  const ambushToEval = ambushPrefiltered
    .sort((a, b) => (b.cand.amountYi || 0) - (a.cand.amountYi || 0))
    .slice(0, maxAmbushEval);

  const ambushEvaluatedRaw = await mapWithConcurrency(ambushToEval, 8, async ({ cand, chainInfo }) => {
    const klines = await fetchKlines(cand.secid, cand.code);
    if (!Array.isArray(klines) || klines.length < 2) return null;
    const kb = await checkKbCognition(cand.theme, cand.name, cand.code);
    const res = evaluateChannel2Candidate(cand, klines, {
      asOfDate: cutoffIso,
      themeZtCount: chainInfo?.ztCount ?? themeAgg.get(cand.theme)?.ztCount ?? 0,
      chainInfo,
      kbGrade: kb.grade,
      kbCards: kb.cards,
    });
    return res.matched ? res : null;
  });

  const ambushCandidates = ambushEvaluatedRaw
    .filter(Boolean)
    .sort((a, b) => b.compositeScore - a.compositeScore || (b.amountYi || 0) - (a.amountYi || 0));

  // ========================================================================
  // 通道③ · 独立强度池（排除 ST / 崩塌链 / 已进入通道①主线精算池）
  // ========================================================================
  const indepPrefiltered = [];
  for (const q of quoteByCode.values()) {
    if (isStOrDelisting(q.name) || isBseCode(q.code)) continue;
    if (launchEvaluatedCodes.has(q.code)) continue; // 排除已进入通道①主线精算池
    const ch = lookupChainInfo(q.theme, q.industry);
    if (ch && ch.chainStatus === 'collapsed_excluded') continue;
    if (q.pct == null || q.pct < 3.0) continue; // 入口新鲜度：当日 >= +3%
    indepPrefiltered.push({
      cand: { ...q, isZt: todayZtCodeSet.has(q.code), recent3dHasZt: recent3dZtCodeSet.has(q.code) },
      chainInfo: ch,
    });
  }

  const maxIndepEval = Number(deps.maxIndepEval) || 35;
  const indepToEval = indepPrefiltered
    .sort((a, b) => (b.cand.pct || 0) - (a.cand.pct || 0) || (b.cand.amountYi || 0) - (a.cand.amountYi || 0))
    .slice(0, maxIndepEval);

  const indepEvaluatedRaw = await mapWithConcurrency(indepToEval, 6, async ({ cand, chainInfo }) => {
    const klines = await fetchKlines(cand.secid, cand.code);
    if (!Array.isArray(klines) || klines.length < 55) return null;
    // 先做无网络入口预判（避免对非启动票浪费公告/异动请求）
    const preFeat = extractTechnicalFeatures(klines, cand, cutoffIso);
    if (!preFeat.valid) return null;
    const hasLaunch = Boolean(preFeat.recent3dHasLaunchBar || cand.recent3dHasZt || cand.isZt);
    const hasHard = preFeat.isNewHigh60d || preFeat.volumeCrossMa60 || preFeat.breakBollUpper20;
    const hasLiq = preFeat.postLaunchAvgAmtYi != null && preFeat.postLaunchAvgAmtYi >= 1.0;
    const hasFresh = preFeat.pct != null && preFeat.pct >= 3.0 && (preFeat.gain5dPct == null || preFeat.gain5dPct <= 25.0);
    if (!hasLaunch || !hasHard || !hasLiq || !hasFresh) return null;

    const [anomaly, kb, announcements] = await Promise.all([
      fetchAnomaly(cand.secid, cand.code, cand.name, 0),
      checkKbCognition(cand.theme, cand.name, cand.code),
      fetchAnnouncementsForCode(cand.code, 15, deps, { forceRefresh: effectiveForceRefresh }),
    ]);
    const res = evaluateChannel3Candidate(cand, klines, {
      asOfDate: cutoffIso,
      themeZtCount: chainInfo?.ztCount ?? themeAgg.get(cand.theme)?.ztCount ?? 0,
      chainInfo,
      anomaly,
      kbGrade: kb.grade,
      kbCards: kb.cards,
      announcements,
      manualOverride: overridesByCode[cand.code] || null,
    });
    return res.entryMatched ? res : null;
  });

  const indepAll = indepEvaluatedRaw
    .filter(Boolean)
    .sort((a, b) => b.compositeScore - a.compositeScore || (b.amountYi || 0) - (a.amountYi || 0));
  const indepConfirmed = indepAll.filter((x) => x.tier === 'independent');
  const indepWatch = indepAll.filter((x) => x.tier === 'independent_watch');
  const indepReject = indepAll.filter((x) => x.tier === 'reject');

  // 7) 仓位上限与历史分布（严禁静态查表概率算 EV）
  const { totalPositionCapPct, capSource, positionV2, marketContext } = await resolveDefaultPositionCap(
    totalCapPctOverride,
    isHistorical ? cutoffIso : null,
    deps
  );
  const historicalStats = normalizeHistoricalChannelStats(deps.historicalStatsByChannel);

  // 8) 严格分离的三通道漏斗（绝不合并为统一漏斗总数）
  const indepRumorPendingCount = indepWatch.filter((x) => x.catalystStatus === 'rumor_pending').length;
  const funnel = {
    launch: {
      channel: 'launch',
      label: '通道① · 启动池（右侧确认）',
      rawCount: launchUniverseCount,
      universeCount: launchUniverseCount,
      chainFilteredCount: launchChainFilteredCodes.size,
      filteredCount: launchFiltered.length,
      afterChainFilterCount: launchFiltered.length,
      evaluatedCount: launchAll.length,
      coreCount: launchCore.length,
      watchCount: launchWatch.length,
      rejectCount: launchReject.length,
      rejectedCount: launchReject.length,
      stages: [
        { key: 'raw', label: '3日涨停∪准涨停', count: launchUniverseCount },
        { key: 'filtered', label: '去崩塌/分歧链', count: launchFiltered.length },
        { key: 'core', label: '核心入选', count: launchCore.length },
        { key: 'watch', label: '观察档', count: launchWatch.length },
        { key: 'reject', label: '一票否决', count: launchReject.length },
      ],
    },
    ambush: {
      channel: 'ambush',
      label: '通道② · 蓄势池（左侧埋伏·未触发不买）',
      rawCount: quoteByCode.size,
      universeCount: quoteByCode.size,
      prefilteredCount: ambushPrefiltered.length,
      patternPassedCount: ambushCandidates.length,
      evaluatedCount: ambushToEval.length,
      ambushCount: ambushCandidates.length,
      executableCount: 0, // 恒为 0
      rejectCount: 0,
      rejectedCount: 0,
      stages: [
        { key: 'raw', label: '全A初筛', count: quoteByCode.size },
        { key: 'prefiltered', label: '振幅/换手初筛', count: ambushPrefiltered.length },
        { key: 'ambush', label: '蓄势待触发(0%仓)', count: ambushCandidates.length },
      ],
    },
    independent: {
      channel: 'independent',
      label: '通道③ · 独立强度池（五条件合取·催化闸门）',
      rawCount: indepAll.length,
      universeCount: quoteByCode.size,
      prefilteredCount: indepPrefiltered.length,
      patternPassedCount: indepAll.length,
      entryMatchedCount: indepAll.length,
      evaluatedCount: indepAll.length,
      confirmedCount: indepConfirmed.length,
      rumorPendingCount: indepRumorPendingCount,
      pendingCount: indepRumorPendingCount,
      watchCount: indepWatch.length,
      rejectCount: indepReject.length,
      rejectedCount: indepReject.length,
      stages: [
        { key: 'entry', label: '五条件形态命中', count: indepAll.length },
        { key: 'confirmed', label: '公告白名单实证', count: indepConfirmed.length },
        { key: 'pending', label: 'rumor_pending 待核', count: indepRumorPendingCount },
        { key: 'reject', label: '一票否决', count: indepReject.length },
      ],
    },
  };

  // 回避清单（一票否决，与候选表同权呈现，附通道列 + 原总分 + 否决原因清单）
  const avoidList = [...launchReject, ...indepReject].sort(
    (a, b) => b.compositeScore - a.compositeScore
  );

  // 全量评估扁平列表（供 Direction 3 冻结台账 frozen_ranking_ledger 留痕结算）
  const allEvaluated = [...launchAll, ...ambushCandidates, ...indepAll];
  const scannedAt = nowOffsetISO();

  const resultPayload = {
    ok: true,
    asOfDate: cutoffIso,
    tradeDate: cutoffIso,
    scannedAt,
    generatedAt: scannedAt,
    portfolioMode: normalizedMode,
    totalPositionCapPct,
    capSource,
    positionV2,
    marketContext,
    capUnitAudit,
    chainDivergence,
    funnel,
    channels: {
      launch: {
        core: launchCore,
        watch: launchWatch,
        reject: launchReject,
        rejected: launchReject,
        items: [...launchCore, ...launchWatch],
        all: launchAll,
      },
      ambush: {
        candidates: ambushCandidates,
        items: ambushCandidates,
        reject: [],
        rejected: [],
        all: ambushCandidates,
      },
      independent: {
        confirmed: indepConfirmed,
        watch: indepWatch,
        reject: indepReject,
        rejected: indepReject,
        items: [...indepConfirmed, ...indepWatch],
        all: indepAll,
      },
    },
    candidates: allEvaluated,
    avoidList,
    rejected: avoidList,
    allEvaluated,
    catalystOverrides: overridesRes.items || [],
    historicalStats,
    meta: {
      noStaticEvUsed: true,
      strictChannelSeparation: true,
      isHistorical,
      fromCache: false,
      degradedReasons,
    },
  };

  _scanCache.set(scanCacheKey, resultPayload);
  return { ...resultPayload };
}

module.exports = {
  CATALYST_WHITELIST_RULES,
  isStOrDelisting,
  lookupSectorQuote,
  extractTechnicalFeatures,
  parseExplicitAsOfDate,
  todayLocalIso,
  clearThreeChannelCaches,
  fetchAnnouncementsForCode,
  evaluateThemeChainDivergence,
  matchAnnouncementWhitelist,
  evaluateChannel1Candidate,
  evaluateChannel2Candidate,
  evaluateChannel3Candidate,
  scanThreeChannels,
  saveCatalystOverride,
  loadCatalystOverrides,
  removeCatalystOverride,
  runCatalystAiCheck,
};
