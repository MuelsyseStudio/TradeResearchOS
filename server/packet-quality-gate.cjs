'use strict';

const { resolvePacketReplayCutoff } = require('./phase3-intel-bridge.cjs');
const { equitySession } = require('./equity-session-calendar.cjs');

/**
 * 投委会前置数据质量门控（仅依据结构化采集状态评分，不扫描公告/新闻正文关键词防误杀）
 *
 * - 检查数据包结构完整性、目标解析状态、行情快照存在性与新鲜度；
 * - 检查核心领域结构化状态（财报、公告、新闻、股东筹码/限售解禁）及结构化采集错误 errors[]；
 * - 级别为 D 或 F 时默认硬阻断（blocked: true），使投委会/研判主流程 LLM 调用次数严格为 0；
 * - 若显式传 allowDegradedDraft: true，则放行但强制标记 degradedDraft: true，自动排除出正式研判绩效统计分母。
 */

const QUALITY_GRADES = Object.freeze(['A', 'B', 'C', 'D', 'F']);
const BLOCKING_GRADES = new Set(['D', 'F']);

function todayShanghaiISO(now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(now);
}

function isValidIsoDate(str) {
  if (typeof str !== 'string') return false;
  const m = str.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function calendarDaysBetween(fromIso, toIso) {
  if (!isValidIsoDate(fromIso) || !isValidIsoDate(toIso)) return null;
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86400000);
}

function tradingDaysBetween(fromIso, toIso, market = 'CN') {
  if (!isValidIsoDate(fromIso) || !isValidIsoDate(toIso)) return null;
  if (fromIso >= toIso) return 0;
  const calDiff = calendarDaysBetween(fromIso, toIso);
  if (calDiff == null || calDiff > 60) return null;
  const cursor = new Date(`${fromIso}T00:00:00Z`);
  let tradingDays = 0;
  for (let i = 0; i < calDiff; i++) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const open = equitySession(cursor.toISOString().slice(0, 10), market);
    if (open === null) return null;
    if (open) tradingDays += 1;
  }
  return tradingDays;
}

function scoreToGrade(score) {
  if (score >= 85) return 'A';
  if (score >= 75) return 'B';
  if (score >= 60) return 'C';
  if (score >= 40) return 'D';
  return 'F';
}

function hasUsableShareholders(shareholders) {
  if (!shareholders || typeof shareholders !== 'object') return false;
  if (Array.isArray(shareholders)) return shareholders.length > 0;
  return Object.keys(shareholders).some((k) => {
    const v = shareholders[k];
    if (Array.isArray(v)) return v.length > 0;
    if (v && typeof v === 'object') return Object.keys(v).length > 0;
    return v !== null && v !== undefined && String(v).trim() !== '';
  });
}

function parseStrictAllowDegradedDraft(raw, opts = {}) {
  if (raw === undefined || raw === null) return false;
  if (typeof raw === 'boolean') return raw === true;
  if (opts && opts.throwOnInvalid === true) {
    throw Object.assign(
      new Error('allowDegradedDraft 仅接受 JSON 布尔值 true 或 false（INVALID_ALLOW_DEGRADED_DRAFT）'),
      { code: 'INVALID_ALLOW_DEGRADED_DRAFT', statusCode: 400, receivedType: typeof raw }
    );
  }
  return false;
}

function evaluatePacketQualityGate(packet, options = {}) {
  const allowDegradedDraft = parseStrictAllowDegradedDraft(options.allowDegradedDraft, { throwOnInvalid: false });
  const { cutoff } = resolvePacketReplayCutoff(options, packet);
  const today = cutoff?.day ?? (isValidIsoDate(options.today) ? options.today : todayShanghaiISO());
  const maxStaleTradingDays = Number.isFinite(Number(options.maxStaleTradingDays))
    ? Math.max(1, Number(options.maxStaleTradingDays))
    : 3;
  const maxStaleCalendarDays = Number.isFinite(Number(options.maxStaleCalendarDays))
    ? Math.max(3, Number(options.maxStaleCalendarDays))
    : 7;

  const reasons = [];
  const missingDomains = [];

  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) {
    const grade = 'F';
    const blocked = !allowDegradedDraft;
    const degradedDraft = allowDegradedDraft;
    const allMissing = ['packet', 'quote', 'financials', 'announcements', 'news', 'shareholders_lockups'];
    reasons.push('市场数据包为空或结构无效，缺乏任何可验证行情与基本面依据');
    return {
      grade,
      score: 0,
      blocked,
      degradedDraft,
      allowDegradedDraft,
      reasons,
      missingDomains: allMissing,
      warningBanner: degradedDraft
        ? '⚠️ 降级草稿模式（数据包质量评级 F，得分 0/100）：当前无有效市场数据包，本草稿已标记 degradedDraft=true，自动排除出所有正式研判绩效统计分母。'
        : '数据包质量评级为 F（得分 0/100），已触发投委会前置质量门控硬阻断（LLM 调用 0 次）。请检查行情与财报数据源，或显式开启降级草稿模式。',
      metrics: {
        hasPacket: false,
        hasTarget: false,
        hasQuote: false,
        quoteTradeDate: null,
        quoteAgeDays: null,
        quoteStale: true,
        hasFinancials: false,
        hasAnnouncements: false,
        hasNews: false,
        hasShareholdersLockups: false,
        errorCount: 0,
        failureKeywordCount: 0,
        failureKeywords: [],
        missingTagCount: 0,
      },
      evaluatedAt: new Date().toISOString(),
    };
  }

  let score = 100;
  const marketKind = String(packet.target?.marketKind || packet.snapshot?.marketKind || 'CN').toUpperCase();
  const isNonCnEquity = marketKind === 'US' || marketKind === 'HK';

  const hasTarget = Boolean(
    packet.target &&
      typeof packet.target === 'object' &&
      (packet.target.resolved === true || String(packet.target.code || '').trim() || String(packet.target.name || '').trim())
  );
  if (!hasTarget) {
    score -= 18;
    missingDomains.push('target');
    reasons.push('数据包缺少已解析的标的元信息（target 缺失或未解析）');
  }
  if (packet.ok === false) {
    score -= 35;
    reasons.push('数据包采集标记为失败（packet.ok === false）');
  }

  const snap = packet.snapshot && typeof packet.snapshot === 'object' ? packet.snapshot : null;
  const rawPrice = snap ? (snap.close ?? snap.price ?? snap.latestPrice) : null;
  const numericPrice = rawPrice === null || rawPrice === undefined || rawPrice === '' ? NaN : Number(rawPrice);
  const hasQuote = Boolean(snap && snap.ok !== false && Number.isFinite(numericPrice) && numericPrice > 0);
  const quoteTradeDate = snap && typeof snap.tradeDate === 'string' && snap.tradeDate.trim() ? snap.tradeDate.trim() : null;
  let quoteAgeDays = null;
  let quoteStale = false;

  if (!hasQuote) {
    score -= 32;
    missingDomains.push('quote');
    reasons.push('核心行情快照缺失或无有效收盘/现价');
    quoteStale = true;
  } else {
    if (!quoteTradeDate || !isValidIsoDate(quoteTradeDate)) {
      score -= 10;
      quoteStale = true;
      reasons.push('行情快照缺少有效交易日期（tradeDate）');
    } else if (quoteTradeDate > today) {
      score -= 22;
      quoteStale = true;
      reasons.push(`行情快照交易日（${quoteTradeDate}）晚于当前基准日（${today}），存在异常未来日期`);
    } else {
      const calAge = calendarDaysBetween(quoteTradeDate, today);
      const trdAge = tradingDaysBetween(quoteTradeDate, today, ['CN', 'HK', 'US'].includes(marketKind) ? marketKind : 'CN');
      quoteAgeDays = calAge;
      const isTooOld = trdAge !== null ? trdAge > maxStaleTradingDays : calAge !== null && calAge > maxStaleCalendarDays;
      if (isTooOld) {
        quoteStale = true;
        const severe = (trdAge !== null && trdAge > maxStaleTradingDays * 3) || (calAge !== null && calAge > 14);
        score -= severe ? 24 : 15;
        reasons.push(
          trdAge !== null
            ? `行情快照已陈旧（最新交易日 ${quoteTradeDate}，落后 ${trdAge} 个交易日）`
            : `行情快照已陈旧（最新交易日 ${quoteTradeDate}，距今 ${calAge} 天）`
        );
      }
    }
    if (snap.stale === true || snap.isStaleFallback === true || snap.dataStatus === 'degraded') {
      quoteStale = true;
      score -= 14;
      reasons.push('行情快照来自降级/过期缓存（stale/degraded）');
    }
  }

  const hasFinancials = Boolean(
    (Array.isArray(packet.financials) && packet.financials.length > 0) ||
      (Array.isArray(packet.companyAnnualUnified?.annual5Y) && packet.companyAnnualUnified.annual5Y.length > 0) ||
      (Array.isArray(packet.companyAnnualUnified?.quarterlyRecent) && packet.companyAnnualUnified.quarterlyRecent.length > 0)
  );
  if (!hasFinancials) {
    score -= 18;
    missingDomains.push('financials');
    reasons.push('核心财报数据（F10/GAAP/统一年报）缺失');
  } else if (packet.companyAnnualUnified?.freshness?.stale === true) {
    score -= 6;
    reasons.push('统一年报财报缓存已过期或刷新失败');
  }

  const hasAnnouncements = Boolean(Array.isArray(packet.announcements) && packet.announcements.length > 0);
  if (!hasAnnouncements) {
    score -= isNonCnEquity ? 5 : 12;
    missingDomains.push('announcements');
    reasons.push('交易所最新公告列表为空');
  }

  const hasNews = Boolean(Array.isArray(packet.news) && packet.news.length > 0);
  if (!hasNews) {
    score -= 10;
    missingDomains.push('news');
    reasons.push('实时财经新闻资讯缺失');
  }

  const hasShareholdersLockups = hasUsableShareholders(packet.shareholders);
  if (!hasShareholdersLockups) {
    score -= isNonCnEquity ? 5 : 10;
    missingDomains.push('shareholders_lockups');
    reasons.push('股东筹码与限售解禁数据缺失');
  }

  const rawErrors = Array.isArray(packet.errors)
    ? packet.errors.map((e) => String(e || '').trim()).filter(Boolean)
    : [];
  if (rawErrors.length > 0) {
    score -= Math.min(25, rawErrors.length * 5);
    reasons.push(`数据包包含 ${rawErrors.length} 条采集错误：${rawErrors.slice(0, 3).join('；')}`);
  }

  if (!hasQuote && !hasFinancials) {
    score = Math.min(score, 35);
    if (!reasons.some((r) => r.includes('行情与财报双缺失'))) {
      reasons.push('行情与财报双缺失，缺乏基础定量研判前提');
    }
  }
  if (packet.ok === false && !hasQuote && !hasFinancials && !hasNews) {
    score = Math.min(score, 20);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  const grade = scoreToGrade(score);
  const isBlockingGrade = BLOCKING_GRADES.has(grade);
  const blocked = isBlockingGrade && !allowDegradedDraft;
  const degradedDraft = isBlockingGrade && allowDegradedDraft;

  let warningBanner = null;
  if (blocked) {
    warningBanner = `数据包质量评级为 ${grade}（得分 ${score}/100），已触发投委会前置质量门控硬阻断（LLM 调用 0 次）。请补齐缺失数据源后重试，或显式开启降级草稿模式（将排除出正式研判绩效统计）。`;
  } else if (degradedDraft) {
    warningBanner = `⚠️ 降级草稿模式（数据包质量评级 ${grade}，得分 ${score}/100）：本草稿已标记 degradedDraft=true，自动排除出所有正式研判绩效统计分母！`;
  } else if (grade === 'C') {
    warningBanner = `数据包质量评级为 C（得分 ${score}/100）：存在部分信息域缺失或数据偏旧，请重点核对缺口项后再落库。`;
  } else if (grade === 'B' && reasons.length > 0) {
    warningBanner = `数据包质量评级为 B（得分 ${score}/100）：存在轻微缺口（${reasons[0]}）。`;
  }

  return {
    grade,
    score,
    blocked,
    degradedDraft,
    allowDegradedDraft,
    reasons,
    missingDomains,
    warningBanner,
    metrics: {
      hasPacket: true,
      hasTarget,
      hasQuote,
      quoteTradeDate,
      quoteAgeDays,
      quoteStale,
      hasFinancials,
      hasAnnouncements,
      hasNews,
      hasShareholdersLockups,
      errorCount: rawErrors.length,
      failureKeywordCount: 0,
      failureKeywords: [],
      missingTagCount: 0,
    },
    evaluatedAt: new Date().toISOString(),
  };
}

module.exports = {
  QUALITY_GRADES,
  BLOCKING_GRADES,
  parseStrictAllowDegradedDraft,
  evaluatePacketQualityGate,
};
