'use strict';

const METRICS_DEF = Object.freeze([
  ['revenue', '营收', 'amount'],
  ['gross_margin_pct', '毛利率', 'ratio'],
  ['ocf', '经营现金流', 'amount'],
  ['net_profit_parent', '归母净利润', 'amount'],
  ['fcf', '自由现金流', 'amount'],
  ['net_margin_pct', '净利率', 'ratio'],
  ['roe_pct', '净资产收益率', 'ratio'],
  ['rd_intensity_pct', '研发费用率', 'ratio'],
].map(([key, label, kind]) => Object.freeze({ key, label, kind, unitHint: kind === 'amount' ? '亿原币' : '%' })));
const QUARTERS = new Set(['Q', 'Q1', 'Q2', 'Q3', 'Q4']);
const DAY = 86_400_000;
const number = value => Number.isFinite(value) ? value : null;
const valuesFor = fn => Object.fromEntries(METRICS_DEF.map(metric => [metric.key, fn(metric)]));
const hasMetrics = row => METRICS_DEF.some(({ key }) => Number.isFinite(row[key]));
const rows = value => Array.isArray(value) ? value : [];
const currency = value => typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null;

function calendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

const dayGap = (left, right) => (Date.parse(right) - Date.parse(left)) / DAY;
const nextDay = value => new Date(Date.parse(value) + DAY).toISOString().slice(0, 10);

function cleanText(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return value.trim().replace(/\b(?:HLG|DuckDB|SQLite|SSOT|FTS5)\b|KB\s*v2|禁止只报胜率/gi, '资料')
    .replace(/(?:买卖评级|目标价|下单指令|强烈买入|建议买入|建议卖出|立即买入|立即卖出|\b(?:strong buy|strong sell|buy rating|sell rating|price target|target price|place (?:a|an) order)\b)[^；。\n]*/gi, '（略）');
}

function originalUrl(value) {
  const link = typeof value === 'string' && value.match(/https?:\/\/[^\s<>"'；，。！？、：）】》]+/i)?.[0]?.replace(/[),.;!?]+$/, '');
  return link && cleanText(link) === link ? link : null;
}

function sourcePeriod(row, end) {
  const match = row?.source_ref?.match(/(\d{4}-\d{2}-\d{2})\s*至\s*(\d{4}-\d{2}-\d{2})/);
  return match?.[2] === end && calendarDate(match[1]) && match[1] <= end ? match[1] : null;
}

function disclosureDatesInRef(ref) {
  if (typeof ref !== 'string' || !ref) return [];
  const dates = new Set();
  const patterns = [
    /\bfiled\s+(\d{4}-\d{2}-\d{2})/gi,
    /(?:原)?公告\s*[：:]?\s*(\d{4}-\d{2}-\d{2})/g,
    /(?:更新|当前版本可用日)\s*[：:]?\s*(\d{4}-\d{2}-\d{2})/g,
  ];
  for (const re of patterns) {
    for (const m of ref.matchAll(re)) {
      const d = calendarDate(m[1]);
      if (d) dates.add(d);
    }
  }
  return [...dates].sort();
}

function isRestatedRow(row) {
  if (!row || typeof row !== 'object') return false;
  return Boolean(row.restated_flag) || /重述|追溯调整|restated/i.test(`${row.source_ref || ''} ${row.report_version || ''}`);
}

function isDerivedOrSupplementedRow(row) {
  if (!row || typeof row !== 'object') return false;
  const text = `${row.source_ref || ''} ${row.source_name || ''}`;
  return /减\s*9M|差额|倒算|补充|补表|现金流[\s\S]*公告\s*\d{4}-\d{2}-\d{2}|公告\s*\d{4}-\d{2}-\d{2}[\s\S]*现金流|RPT_DMSK_FN_CASHFLOW|F10\s*单季度|单季度.*F10|ZYZBAjaxNew/i.test(text);
}

function accountingStandard(basis, market) {
  const text = cleanText(basis) || '';
  if (/\bUS\s*GAAP\b/i.test(text)) return 'US GAAP';
  if (/\bIFRS\b|国际财务报告准则/i.test(text)) return 'IFRS';
  if (/\bHKFRS\b|香港财务报告准则/i.test(text)) return 'HKFRS';
  if (/\bCAS\b|中国企业会计准则|中国会计准则/i.test(text)) return 'CAS';
  if (market === 'CN' && /合并报表/.test(text)) return 'CAS';
  return null;
}

function reportingScope(basis) {
  const text = basis || '';
  const separate = /单体|个别|单独|母公司(?:财务)?报表|\b(?:parent[- ](?:company[- ])?only|stand[- ]?alone|separate|unconsolidated|non[- ]?consolidated)\b/i.test(text);
  const consolidated = /合并|\bconsolidated\b/i.test(text.replace(/非合并|\bnon[- ]consolidated\b/gi, ''));
  if (separate && consolidated) return null;
  if (separate || /非合并/.test(text)) return '单体';
  return consolidated ? '合并' : null;
}

function annualFilingInRef(ref) {
  if (typeof ref !== 'string' || !/\b(?:10-K|20-F|40-F|annual report)\b|年报|年度报告/i.test(ref)) return null;
  // The importers separate the annual filing notice from cash-flow notices and subsequent updates.
  const clauses = ref.split(/[;；]/);
  for (const clause of clauses) {
    const filed = clause.match(/^\s*(?:filed|(?:年报|年度报告)?(?:原?公告|披露日))\s*[：:]?\s*(\d{4}-\d{2}-\d{2})\b/i);
    if (filed && calendarDate(filed[1])) return filed[1];
  }
  return null;
}

function secAccession(url) {
  const match = url?.match(/^https?:\/\/(?:www\.)?sec\.gov\/Archives\/edgar\/data\/\d+\/(\d{18})\//i);
  return match ? match[1] : null;
}

function matchReportForAnnual(row, end, reports, annualDate) {
  const versionTail = typeof row.report_version === 'string' && row.report_version.includes('/')
    ? row.report_version.split('/').at(-1).trim()
    : (typeof row.report_version === 'string' ? row.report_version.trim() : '');
  const ref = typeof row.source_ref === 'string' ? row.source_ref : '';
  const validReports = reports.filter(entry => {
    const fd = calendarDate(entry?.filing_date);
    return fd && fd > end;
  });
  const citedUrl = originalUrl(ref);
  const accessions = (versionTail + ' ' + ref).match(/\b\d{10}-\d{2}-\d{6}\b/g) || [];
  const accessionIds = new Set(accessions.map(id => id.replaceAll('-', '')));
  if (secAccession(citedUrl)) accessionIds.add(secAccession(citedUrl));
  if (accessionIds.size > 1) return { conflict: true };
  const byVersion = validReports.find(entry => entry.report_version &&
    (entry.report_version === versionTail || accessions.includes(entry.report_version)));
  const byUrl = citedUrl && validReports.find(entry => entry.source_url === citedUrl);
  const matched = byVersion || byUrl;
  if (matched) {
    if (byVersion && citedUrl && matched.source_url && matched.source_url !== citedUrl) return { conflict: true };
    if (/^\d{10}-\d{2}-\d{6}$/.test(matched.report_version)) accessionIds.add(matched.report_version.replaceAll('-', ''));
    const indexedAccession = secAccession(matched.source_url);
    if (indexedAccession) accessionIds.add(indexedAccession);
    return accessionIds.size > 1 ? { conflict: true } : matched;
  }
  // A known identifier must not borrow the link from a different filing made on the same day.
  if (citedUrl || accessionIds.size || !annualDate) return null;
  const dated = validReports.filter(entry => annualDate === entry.filing_date);
  return dated.length === 1 ? dated[0] : null;
}

function annualRecords(company) {
  return rows(company.annual).filter(row => Number.isInteger(row?.fiscal_year) && calendarDate(row.fiscal_year_end))
    .map(row => {
      const year = row.fiscal_year;
      const end = row.fiscal_year_end;
      const refDates = disclosureDatesInRef(row.source_ref).filter(d => d > end);
      const rawVersionDate = calendarDate(row.report_version?.slice(0, 10));
      // Version date is NEVER accepted as a standalone filing date and period-end placeholders (<= end) are ignored.
      const effectiveVersionDate = rawVersionDate && rawVersionDate > end ? rawVersionDate : null;
      const reports = rows(company.reports).filter(report => report?.fiscal_year === year)
        .sort((a, b) => (calendarDate(b.filing_date) || '').localeCompare(calendarDate(a.filing_date) || ''));
      const refFiling = annualFilingInRef(row.source_ref);
      const annualDate = refFiling && refFiling > end ? refFiling : null;
      const matchedReport = matchReportForAnnual(row, end, reports, annualDate);
      const conflict = matchedReport?.conflict === true;
      // A Q4 results notice may precede the annual filing and cannot date the annual figures.
      const filingDate = conflict ? null : matchedReport?.filing_date || annualDate;
      const availableOn = filingDate
        ? [end, filingDate, ...refDates, effectiveVersionDate].filter(Boolean).sort().at(-1)
        : null;
      const restated = isRestatedRow(row);
      const derivedRef = isDerivedOrSupplementedRow(row);
      return { year, row, end, report: conflict ? null : matchedReport, conflict, filingDate, availableOn, restated, derivedRef };
    }).sort((a, b) => b.year - a.year || (b.availableOn || '').localeCompare(a.availableOn || ''));
}

function verifySegmentDisclosureAsOf(segment, company, asOfDate) {
  if (!asOfDate) return { ok: true, reason: null };
  const explicitDates = [];
  if (segment?.filing_date != null) {
    const fd = calendarDate(segment.filing_date);
    if (!fd) return { ok: false, reason: 'missing' };
    explicitDates.push(fd);
  }
  if (segment?.notice_date != null) {
    const nd = calendarDate(segment.notice_date);
    if (!nd) return { ok: false, reason: 'missing' };
    explicitDates.push(nd);
  }
  const ref = typeof segment?.source_ref === 'string' ? segment.source_ref : '';
  const sourceDates = [];
  for (const d of disclosureDatesInRef(ref)) sourceDates.push(d);
  if (ref) {
    for (const report of rows(company.reports)) {
      const rUrl = typeof report?.source_url === 'string' && report.source_url.trim() ? report.source_url.trim() : null;
      const rVer = typeof report?.report_version === 'string' && report.report_version.trim() ? report.report_version.trim() : null;
      if ((rUrl && ref.includes(rUrl)) || (rVer && ref.includes(rVer))) {
        const fd = calendarDate(report.filing_date);
        if (!fd) return { ok: false, reason: 'missing' };
        sourceDates.push(fd);
      }
    }
  }
  const allDates = [...explicitDates, ...sourceDates];
  if (!allDates.length) return { ok: false, reason: 'missing' };
  // Joint check: reject if ANY explicit or source disclosure date is after asOfDate,
  // or if an explicit date claims earlier availability than its matched filing/source disclosure date.
  if (allDates.some(d => d > asOfDate)) {
    return {
      ok: false,
      reason: explicitDates.length && sourceDates.some(d => d > asOfDate) ? 'conflict' : 'late',
    };
  }
  if (explicitDates.length && sourceDates.length) {
    const minExplicit = [...explicitDates].sort()[0];
    const maxSource = [...sourceDates].sort().at(-1);
    if (minExplicit < maxSource) return { ok: false, reason: 'conflict' };
  }
  return { ok: true, reason: null };
}

function emptyColumn(company, periodLabel, status, statusReason) {
  return {
    symbol: cleanText(company.symbol) || '未知标的',
    market: company.market,
    name: cleanText(company.name) || cleanText(company.symbol) || '未知标的',
    status, statusReason, periodLabel, periodStart: null, periodEnd: null, filingDate: null, filingDateNote: null, availableOn: null,
    reportingCurrency: null, tradingCurrency: currency(company.tradingCurrency),
    tradingCurrencySource: cleanText(company.tradingCurrencySource), accountingBasis: null, reportingScope: null,
    sourceName: null, sourceRef: null, sourceUrl: null, localReport: null,
    values: valuesFor(() => null), convertedValues: null, segments: [], segmentBoundaryNote: null,
  };
}

function annualColumn(company, records, year, asOfDate, { autoNoCommon = false } = {}) {
  if (autoNoCommon) {
    if (!records.length) {
      return emptyColumn(company, '无共同财年', 'missing_financials', '缺少年度财务数据。');
    }
    const latest = records.find(entry => hasMetrics(entry.row) &&
      (!asOfDate || (entry.availableOn && entry.availableOn <= asOfDate)));
    if (latest) return annualColumn(company, records, latest.year, asOfDate);
    const status = asOfDate && records.some(entry => !entry.availableOn || entry.availableOn > asOfDate)
      ? 'not_disclosed_as_of' : 'missing_period';
    return emptyColumn(company, '无共同财年', status, '组内标的缺少共同已披露财年，请手动指定财年或切换「近4季滚动(TTM)」。');
  }
  const periodLabel = year == null ? '共同财年' : 'FY' + year;
  const yearRecords = records.filter(entry => entry.year === year);
  const available = yearRecords.filter(entry => !asOfDate || (entry.filingDate !== null && entry.availableOn <= asOfDate));
  const selected = available.find(entry => hasMetrics(entry.row));
  if (!selected) {
    const rawSegCount = year != null ? rows(company.segments).filter(s => s?.fiscal_year === year).length : 0;
    const missingFilingInPit = Boolean(asOfDate && yearRecords.length && yearRecords.every(entry => entry.filingDate === null));
    if (available.length) return emptyColumn(company, periodLabel, 'missing_financials', '该财年缺少可对照的财务指标。');
    if (missingFilingInPit) {
      const col = emptyColumn(company, periodLabel, 'not_disclosed_as_of', '研究日模式下缺少可核验披露日，已拦截。');
      col.filingDateNote = '缺少可核验披露日（研究日模式已拦截）';
      if (rawSegCount) col.segmentBoundaryNote = '研究日下缺少早于截止日的分部披露证据，已拦截。';
      return col;
    }
    if (asOfDate && year != null && (yearRecords.length || (records.length && year > records[0].year))) {
      const col = emptyColumn(company, periodLabel, 'not_disclosed_as_of', '截至研究日未找到可用的该财年披露。');
      if (rawSegCount) col.segmentBoundaryNote = '研究日下缺少早于截止日的分部披露证据，已拦截。';
      return col;
    }
    return records.length
      ? emptyColumn(company, periodLabel, 'missing_period', '缺少该财年的财务数据。')
      : emptyColumn(company, periodLabel, 'missing_financials', '缺少年度财务数据。');
  }
  const { row, end, report, conflict, filingDate } = selected;
  const scale = row.unit_scale === undefined ? 1 : row.unit_scale;
  const values = valuesFor(({ key, kind }) => {
    const value = number(row[key]);
    if (kind !== 'amount' || value === null) return value;
    return Number.isSafeInteger(scale) && scale > 0 ? number(value * scale) : null;
  });
  const previous = records.find(entry => entry.year === year - 1 && entry.end < end &&
    (!asOfDate || (entry.filingDate !== null && entry.availableOn <= asOfDate)));
  const local = report?.availableLocally && (!asOfDate || report.filing_date <= asOfDate) ? report : null;
  const rawYearSegments = rows(company.segments).filter(segment => segment?.fiscal_year === year);
  const segChecks = rawYearSegments.map(segment => ({
    segment,
    verdict: verifySegmentDisclosureAsOf(segment, company, asOfDate),
  }));
  const verifiedSegments = segChecks.filter(x => x.verdict.ok).map(x => x.segment);
  const segConflict = segChecks.some(x => x.verdict.reason === 'conflict');
  const segmentsBlockedByPit = Boolean(asOfDate && rawYearSegments.length > 0 && verifiedSegments.length < rawYearSegments.length);
  const segments = verifiedSegments.map(segment => {
    const sourceUrl = originalUrl(segment.source_ref);
    const definition = segment.industry_metric_json;
    const verifiedScope = cleanText(definition?.comparison_scope);
    const scopeSource = originalUrl(definition?.comparison_scope_source);
    // Two listings can cite exactly the same segment in the same original filing.
    const originalName = cleanText(segment.segment_name);
    let comparisonKey = null;
    if (sourceUrl && !segment.change_event) {
      if (verifiedScope && scopeSource === sourceUrl) comparisonKey = verifiedScope;
      else if (originalName && originalUrl(report?.source_url) === sourceUrl.split('#')[0]) {
        comparisonKey = JSON.stringify([sourceUrl, year, originalName]);
      }
    }
    return {
      name: cleanText(segment.segment_name_zh || segment.segment_name) || '未命名分部',
      revenue: number(segment.revenue), sharePct: number(segment.revenue_share_pct),
      grossMarginPct: number(segment.gross_margin_pct), currency: currency(segment.currency),
      sourceRef: cleanText(segment.source_ref), sourceUrl,
      comparisonKey,
    };
  });
  const periodStart = sourcePeriod(row, end) || (previous ? nextDay(previous.end) : null);
  let segmentBoundaryNote = null;
  if (segmentsBlockedByPit) {
    segmentBoundaryNote = segConflict
      ? (segments.length ? '研究日下已剔除显式日期与原文披露日冲突或晚于截止日的部分分部记录。' : '研究日下分部日期与原文披露日冲突或晚于截止日，已拦截。')
      : (segments.length ? '研究日下已剔除缺少早于截止日披露证据的部分分部记录。' : '研究日下缺少早于截止日的分部披露证据，已拦截。');
  }
  return {
    ...emptyColumn(company, periodLabel, 'ok', null),
    periodStart,
    periodEnd: end,
    filingDate,
    availableOn: selected.availableOn,
    filingDateNote: conflict ? '年报编号与原文链接冲突' : filingDate ? null : '披露日待核',
    reportingCurrency: currency(row.currency),
    accountingBasis: cleanText(row.accounting_basis),
    reportingScope: reportingScope(row.accounting_basis),
    sourceName: cleanText(report?.source_name || row.source_name),
    sourceRef: cleanText(row.source_ref),
    sourceUrl: conflict ? null : originalUrl(report?.source_url) || originalUrl(row.source_ref),
    localReport: local ? {
      fiscalYear: year, version: cleanText(local.report_version) || '', title: cleanText(local.report_title) || '',
    } : null,
    values,
    segments,
    segmentBoundaryNote,
  };
}

function periodRows(company, asOfDate) {
  let missingNoticeBlocked = 0;
  const filtered = rows(company.quarterly).filter(row => {
    if (!calendarDate(row?.report_date)) return false;
    if (!asOfDate) return true;
    if (row.report_date > asOfDate) return false;
    const notice = calendarDate(row.notice_date);
    if (!notice || notice <= row.report_date) {
      missingNoticeBlocked++;
      return false;
    }
    if (notice > asOfDate) return false;
    const refDates = disclosureDatesInRef(row.source_ref);
    if (refDates.some(d => d > asOfDate)) return false;
    return true;
  }).sort((a, b) => (calendarDate(a.notice_date) || '').localeCompare(calendarDate(b.notice_date) || ''));
  return {
    missingNoticeBlocked,
    quarters: [...new Map(filtered.filter(row => QUARTERS.has(row.period_type)).map(row => [row.report_date, row])).values()]
      .sort((a, b) => a.report_date.localeCompare(b.report_date)),
    cumulative: new Map(filtered.filter(row => ['H1', '9M'].includes(row.period_type))
      .map(row => [row.report_date, row])),
  };
}

function hasValidQuarterSequence(window) {
  if (window.length !== 4) return false;
  let phase = null;
  for (let i = 0; i < 4; i++) {
    const match = /^Q([1-4])$/.exec(window[i].period_type);
    if (match) {
      const qPhase = ((Number(match[1]) - 1 - i) % 4 + 4) % 4;
      if (phase === null) phase = qPhase;
      else if (phase !== qPhase) return false;
    }
    const start = sourcePeriod(window[i], window[i].report_date);
    if (start) {
      const span = dayGap(start, window[i].report_date);
      if (span < 60 || span > 115) return false;
      if (i > 0) {
        // Explicit source start date must strictly follow prior quarter's end date (no overlap) and stay contiguous (<= 7d).
        const transitionGap = dayGap(window[i - 1].report_date, start);
        if (transitionGap < 1 || transitionGap > 7) return false;
      }
    }
    if (i > 0) {
      const gap = dayGap(window[i - 1].report_date, window[i].report_date);
      if (gap < 60 || gap > 125) return false;
    }
  }
  const totalSpan = dayGap(window[0].report_date, window[3].report_date);
  return totalSpan >= 250 && totalSpan <= 310;
}

function cashFlow(quarter, previous, cumulative) {
  if (number(quarter.ocf) !== null) return { value: quarter.ocf, evidence: [], derived: false };
  const current = cumulative.get(quarter.report_date);
  if (!current || !previous || dayGap(previous.report_date, quarter.report_date) < 60 ||
    dayGap(previous.report_date, quarter.report_date) > 125) return { value: null, evidence: [], derived: false };
  const priorCumulative = cumulative.get(previous.report_date);
  let base;
  if (current.period_type === 'H1' && ['Q', 'Q1'].includes(previous.period_type) && !priorCumulative) {
    base = previous;
  } else if (current.period_type === '9M' && priorCumulative?.period_type === 'H1') {
    base = priorCumulative;
  }
  const start = sourcePeriod(current, current.report_date);
  const baseStart = base && sourcePeriod(base, base.report_date);
  const sameYear = !(Number.isInteger(current.fiscal_year) && Number.isInteger(base?.fiscal_year) &&
    current.fiscal_year !== base.fiscal_year) && !(start && baseStart && start !== baseStart);
  if (!base || !sameYear || current.currency !== quarter.currency || base.currency !== quarter.currency ||
    number(current.ocf) === null || number(base.ocf) === null) return { value: null, evidence: [], derived: false };
  return { value: current.ocf - base.ocf, evidence: [current, base], derived: true };
}

function sum(values) {
  return values.every(Number.isFinite) ? number(values.reduce((total, value) => total + value, 0)) : null;
}

function ttmColumn(company, annualList, asOfDate) {
  const label = 'TTM (近4季)';
  const { quarters, cumulative, missingNoticeBlocked } = periodRows(company, asOfDate);
  const window = quarters.slice(-4);
  const firstIndex = quarters.length - window.length;
  const first = window[0];
  const last = window.at(-1);
  if (window.length !== 4) {
    const reason = asOfDate && missingNoticeBlocked > 0
      ? '研究日模式下季报缺少可核验披露日，无法构成连续 4 个单季度。'
      : '近4季需要连续、同报告币且各季营收为正且可核。';
    return { column: emptyColumn(company, label, 'ttm_incomplete', reason), derivedUsed: false, restatedUsed: false };
  }
  if (!currency(first.currency) || window.some(row => row.currency !== first.currency)) {
    return { column: emptyColumn(company, label, 'ttm_incomplete', '近4季报告币不一致或缺失，无法汇总。'), derivedUsed: false, restatedUsed: false };
  }
  if (!hasValidQuarterSequence(window)) {
    return { column: emptyColumn(company, label, 'ttm_incomplete', '近4季存在季度标签重复、期间重叠错位或非单季跨度，无法汇总。'), derivedUsed: false, restatedUsed: false };
  }
  if (window.some(row => !Number.isFinite(row.revenue) || row.revenue <= 0)) {
    return { column: emptyColumn(company, label, 'ttm_incomplete', '近4季存在缺失或非正营收，无法作为比率分母与汇总口径。'), derivedUsed: false, restatedUsed: false };
  }

  // Detect internal accounting-standard conflicts across the 4 quarters before falling back to annual basis.
  const qStandards = window.map(row => accountingStandard(row.accounting_basis, company.market));
  const distinctQStandards = [...new Set(qStandards.filter(Boolean))];
  const quarterScopes = window.map(row => reportingScope(row.accounting_basis));
  const knownScopes = new Set(quarterScopes.filter(Boolean));
  if (knownScopes.size > 1) {
    return { column: emptyColumn(company, label, 'ttm_incomplete', '近4季混有合并和单体报表，无法汇总。'), derivedUsed: false, restatedUsed: false };
  }
  if (distinctQStandards.length > 1) {
    return {
      column: emptyColumn(company, label, 'ttm_incomplete', '近4季内部会计准则口径不一致（' + distinctQStandards.join(' / ') + '），无法汇总。'),
      derivedUsed: false,
      restatedUsed: false,
    };
  }
  const hasPartialQBasis = distinctQStandards.length === 1 && qStandards.some(s => s === null);

  const revenue = sum(window.map(row => row.revenue));
  const netProfit = sum(window.map(row => row.net_profit_parent));
  const flows = window.map((row, i) => cashFlow(row, quarters[firstIndex + i - 1], cumulative));
  const ocf = sum(flows.map(flow => flow.value));
  const rd = sum(window.map(row => row.rd_expense));
  const missingCore = [];
  if (revenue === null || revenue <= 0) missingCore.push('营收');
  if (netProfit === null) missingCore.push('归母净利润');
  if (ocf === null) missingCore.push('经营现金流');
  if (rd === null) missingCore.push('研发费用');
  if (missingCore.length) {
    return {
      column: emptyColumn(company, label, 'ttm_incomplete', '近4季缺少核心财务指标（' + missingCore.join('、') + '），无法合成完整 TTM 口径。'),
      derivedUsed: false,
      restatedUsed: false,
    };
  }

  const grossProfit = sum(window.map(row => Number.isFinite(row.gross_margin_pct) ? row.revenue * (row.gross_margin_pct / 100) : null));
  const fcf = sum(window.map((row, i) => number(row.fcf) ??
    (Number.isFinite(flows[i].value) && Number.isFinite(row.capex) ? flows[i].value - row.capex : null)));
  const ratio = numerator => numerator !== null && revenue > 0 ? number(numerator / revenue * 100) : null;
  const evidence = [...new Set([...window, ...flows.flatMap(flow => flow.evidence)])];
  const filingDate = evidence.map(row => calendarDate(row.notice_date)).filter(Boolean).sort().at(-1) || null;
  const prev = quarters[firstIndex - 1];
  const prevGap = prev ? dayGap(prev.report_date, first.report_date) : 0;
  const periodStart = sourcePeriod(first, first.report_date) || (prevGap >= 60 && prevGap <= 125 ? nextDay(prev.report_date) : null);
  const annualBasis = annualList.find(entry => (!asOfDate || (entry.filingDate !== null && entry.availableOn <= asOfDate)) &&
    cleanText(entry.row.accounting_basis))?.row.accounting_basis || null;
  const resolvedAccountingBasis = distinctQStandards.length === 1
    ? (hasPartialQBasis ? null : cleanText(window.find(row => row.accounting_basis)?.accounting_basis))
    : cleanText(annualBasis);
  const derivedUsed = flows.some(flow => flow.derived) || evidence.some(isDerivedOrSupplementedRow);
  const restatedUsed = evidence.some(isRestatedRow);
  return {
    derivedUsed,
    restatedUsed,
    column: {
      ...emptyColumn(company, label, 'ok', null),
      periodStart,
      periodEnd: last.report_date,
      filingDate,
      filingDateNote: evidence.every(row => calendarDate(row.notice_date)) ? null : '披露日待核',
      reportingCurrency: first.currency,
      accountingBasis: resolvedAccountingBasis,
      reportingScope: quarterScopes.every(Boolean) ? quarterScopes[0] :
        window.every(row => !row.accounting_basis) ? reportingScope(annualBasis) : null,
      sourceName: cleanText([...new Set(evidence.map(row => row.source_name).filter(Boolean))].join(' / ')),
      sourceRef: cleanText([...new Set(evidence.map(row => row.source_ref).filter(Boolean))].join('\n')),
      sourceUrl: originalUrl(last.source_ref),
      values: {
        revenue, gross_margin_pct: ratio(grossProfit), ocf, net_profit_parent: netProfit, fcf,
        net_margin_pct: ratio(netProfit), roe_pct: null, rd_intensity_pct: ratio(rd),
      },
    },
  };
}

function applyFx(input, active, asOfDate) {
  const baseCurrency = currency(input?.baseCurrency);
  const rates = input?.rates;
  if (!baseCurrency || !rates || typeof rates !== 'object' || Array.isArray(rates) ||
    !Object.keys(rates).length || !active.length || active.some(col => !col.reportingCurrency)) return null;
  const validated = {};
  for (const [code, entry] of Object.entries(rates)) {
    const source = cleanText(entry?.source);
    const asOf = calendarDate(entry?.asOf);
    if (!currency(code) || !Number.isFinite(entry?.rate) || entry.rate <= 0 ||
      (code === baseCurrency && entry.rate !== 1) || !source || !asOf || (asOfDate && asOf > asOfDate)) return null;
    validated[code] = { rate: entry.rate, source, asOf };
  }
  for (const column of active) {
    const code = column.reportingCurrency;
    if (code !== baseCurrency && (!Object.hasOwn(validated, code) || METRICS_DEF.some(({ key, kind }) =>
      kind === 'amount' && column.values[key] !== null && !Number.isFinite(column.values[key] * validated[code].rate)))) return null;
  }
  return { baseCurrency, rates: validated };
}

function buildPeerComparison(companies, options = {}) {
  companies = rows(companies);
  const mode = options.mode === 'ttm' ? 'ttm' : 'common_fy';
  const asOfDate = calendarDate(options.asOfDate);
  if (options.asOfDate != null && !asOfDate) throw new RangeError('研究日须为有效日期。');
  const errors = rows(options.errors).map(item => ({
    query: cleanText(item?.query) || '未知标的', error: '该标的的财务数据暂不可用。',
  }));
  const expected = Number(options.expectedCompanyCount);
  const expectedCompanyCount = Math.max(companies.length + errors.length, Number.isFinite(expected) ? Math.ceil(expected) : 0);
  const annual = companies.map(annualRecords);
  const eligible = annual.map(group => group.filter(entry =>
    (!asOfDate || (entry.filingDate !== null && entry.availableOn <= asOfDate)) && hasMetrics(entry.row)));
  const yearSets = eligible.map(group => new Set(group.map(row => row.year)));
  const availableCommonYears = companies.length < expectedCompanyCount ? [] :
    [...(yearSets[0] || [])].filter(year => yearSets.every(set => set.has(year)));
  const explicitYear = options.fiscalYear != null;
  const commonFiscalYear = mode === 'common_fy'
    ? (explicitYear ? options.fiscalYear : (availableCommonYears[0] ?? null))
    : null;
  const autoNoCommon = mode === 'common_fy' && !explicitYear && commonFiscalYear === null && companies.length > 0;

  let ttmDerivedUsed = false;
  let ttmRestatedUsed = false;
  const columns = companies.map((company, i) => {
    if (mode === 'ttm') {
      const built = ttmColumn(company, annual[i], asOfDate);
      if (built.derivedUsed) ttmDerivedUsed = true;
      if (built.restatedUsed) ttmRestatedUsed = true;
      return built.column;
    }
    return annualColumn(company, annual[i], commonFiscalYear, asOfDate, { autoNoCommon });
  });
  const active = columns.filter(column => column.status === 'ok');
  const comparableCompanyCount = autoNoCommon ? 0 : active.length;
  const requiredEvidence = {
    periodStart: '期间起日', periodEnd: '期间止日', filingDate: '披露日',
    reportingCurrency: '报告币', tradingCurrency: '交易币', sourceUrl: '原文链接',
  };
  for (const column of columns) {
    column.metadataGaps = Object.entries(requiredEvidence)
      .filter(([key]) => !column[key] && !(key === 'sourceUrl' && column.localReport))
      .map(([, label]) => label);
  }
  const currencies = [...new Set(active.map(column => column.reportingCurrency).filter(Boolean))];
  const sameReportingCurrency = currencies.length === 1 && active.every(column => column.reportingCurrency !== null);
  const basisTokens = active.map(column => accountingStandard(column.accountingBasis, column.market));
  const distinctBases = [...new Set(basisTokens.filter(Boolean))];
  // Require ALL comparable columns to share one known accounting standard before enabling ratio sorting.
  const accountingBasisMismatch = distinctBases.length > 1;
  const accountingBasisMissing = comparableCompanyCount >= 2 && (distinctBases.length === 0 || basisTokens.some(token => token === null));
  const accountingBasisBlocked = accountingBasisMismatch || accountingBasisMissing;
  const reportScopes = new Set(active.map(col => col.reportingScope));
  const taxBases = new Set();
  for (const col of active) {
    const concepts = [...(col.sourceRef || '').matchAll(/\brevenue=RevenueFromContractWithCustomer(Including|Excluding)AssessedTax\b/g)];
    if (!concepts.length) taxBases.add('unknown');
    for (const match of concepts) taxBases.add(match[1]);
  }
  const revenueDependent = new Set(['revenue', 'gross_margin_pct', 'net_margin_pct', 'rd_intensity_pct']);

  const segmentComparisons = [];
  const scopeKeys = new Set(active.flatMap(col => col.segments.map(seg => seg.comparisonKey)).filter(Boolean));
  for (const key of scopeKeys) {
    const values = [];
    for (const col of active) {
      const matches = col.segments.filter(seg => seg.comparisonKey === key);
      if (matches.length !== 1) continue;
      const { name, revenue, currency: code, sourceUrl } = matches[0];
      values.push({ symbol: col.symbol, name, revenue, currency: code, sourceUrl });
    }
    if (values.length >= 2) segmentComparisons.push({ key, label: key.startsWith('[') ? values[0].name : key, values });
  }
  for (const col of active) {
    for (const seg of col.segments) {
      if (!segmentComparisons.some(group => group.key === seg.comparisonKey && group.values.some(v => v.symbol === col.symbol))) {
        seg.comparisonKey = null;
      }
    }
    if (columns.length >= 2 && col.segments.some(seg => !seg.comparisonKey)) {
      const note = '各公司披露的业务分部边界不同或缺少对应证据，相关分部按原值列示，暂停排序。';
      col.segmentBoundaryNote = [col.segmentBoundaryNote, note].filter(Boolean).join(' ');
    }
  }
  const ends = active.map(column => column.periodEnd).sort();
  const fiscalEndGapDays = ends.length >= 2 ? dayGap(ends[0], ends.at(-1)) : null;
  const fiscalEndGapWarning = fiscalEndGapDays > 0
    ? mode === 'common_fy'
      ? '财年结日相差 ' + fiscalEndGapDays + ' 天。研究观点：可切换「近4季滚动(TTM)」观察同期差异。'
      : '近4季窗口结束日相差 ' + fiscalEndGapDays + ' 天。研究观点：比较前宜核对覆盖时段。'
    : null;
  const fxApplied = options.fxRates == null ? null : applyFx(options.fxRates, active, asOfDate);
  if (fxApplied) {
    for (const column of active) {
      const rate = column.reportingCurrency === fxApplied.baseCurrency ? 1 : fxApplied.rates[column.reportingCurrency].rate;
      column.convertedValues = valuesFor(({ key, kind }) =>
        kind === 'amount' && column.values[key] !== null ? column.values[key] * rate : null);
    }
  }

  const warnings = columns.filter(column => column.status !== 'ok').map(column => column.symbol + ' ' + column.statusReason);
  if (autoNoCommon) {
    warnings.push('组内标的缺少共同已披露财年，按各自可用财年列示原值并暂停排序。可指定财年查看缺口。');
  }
  if (mode === 'common_fy' && asOfDate) {
    annual.forEach((group, i) => {
      const excludedLate = [...new Set(group.filter(entry => entry.availableOn && entry.availableOn > asOfDate).map(entry => 'FY' + entry.year))];
      if (excludedLate.length) warnings.push(columns[i].symbol + ' ' + excludedLate.join('、') + ' 的部分或全部披露晚于研究日，相关版本已排除。');
      const excludedUnknown = [...new Set(group.filter(entry => entry.filingDate === null).map(entry => 'FY' + entry.year))];
      if (excludedUnknown.length) warnings.push(columns[i].symbol + ' ' + excludedUnknown.join('、') + ' 缺少可核验披露日，研究日模式下已排除。');
    });
  }
  if (asOfDate && active.length > 0) {
    warnings.push('历史对照取研究日已披露且已收录的版本。缺少未重述历史初版时，相关财年可能留空。');
    const hasRestated = ttmRestatedUsed || (mode === 'common_fy' && annual.some(group =>
      group.some(entry => entry.year === commonFiscalYear && entry.restated)));
    if (hasRestated) warnings.push('部分财报或季报记录含重述标记，请结合对应版本的历史原文复核。');
    const hasDerived = ttmDerivedUsed || (mode === 'common_fy' && annual.some(group =>
      group.some(entry => entry.year === commonFiscalYear && entry.derivedRef)));
    if (hasDerived) warnings.push('部分单季、补表或现金流指标系由累计报表差额或 F10 补充口径推算，不同子表公告日可能存在差异，请结合原文复核。');
  }
  if (accountingBasisBlocked && comparableCompanyCount >= 2) {
    warnings.push(accountingBasisMismatch
      ? '可比标的会计准则口径不同（' + distinctBases.join(' / ') + '），暂停直接排序。'
      : '部分或全部可比标的缺少会计准则说明，暂停直接排序。');
  }
  if (active.some(column => column.periodStart === null)) {
    warnings.push('部分标的缺少上期报告结日或原文起止期，报告起点留空待核。');
  }
  if (mode === 'ttm' && active.some(column => column.values.fcf === null || column.values.roe_pct === null)) {
    warnings.push('近4季滚动口径缺少自由现金流或权益分母时，相关指标留空展示。');
  }
  if (options.fxRates != null && fxApplied === null) warnings.push('汇率折算未启用。请核对基准币、汇率、覆盖币种、来源与日期。');
  for (const col of active) {
    if (col.metadataGaps.length) warnings.push(col.symbol + ' 缺少可核对的' + col.metadataGaps.join('、') + '。');
  }
  if (active.some(column => column.filingDateNote)) warnings.push('部分财报披露日待核，请核对官方原文。');
  if (comparableCompanyCount < 2) warnings.push('可对照的标的不足两家。');
  if (expectedCompanyCount > companies.length) warnings.push('部分请求标的缺少可用结果。');
  const filledCells = active.filter(column => !column.metadataGaps.length)
    .reduce((count, column) => count + Object.values(column.values).filter(value => value !== null).length, 0);
  const totalCells = expectedCompanyCount * METRICS_DEF.length;
  if (filledCells < totalCells) warnings.push('部分指标缺少可核对的数据。');
  function sortReason(metric) {
    if (autoNoCommon) return '组内无共同已披露财年（暂停排序）';
    if (active.length < 2 || active.length < expectedCompanyCount ||
        active.some(col => col.values[metric.key] === null)) return '部分标的缺少可对照的该项数据。';
    if (metric.kind === 'amount' && !sameReportingCurrency && !fxApplied) {
      return currencies.length > 1 ? '报告币不同（暂停直接排序）' : '报告币待核（暂停直接排序）';
    }
    if (accountingBasisBlocked) return accountingBasisMismatch
      ? '会计准则口径不同（暂停直接排序）' : '缺少可核对的会计准则口径（暂停直接排序）';
    if (reportScopes.has(null)) return '报告主体待核，缺少合并或单体报表口径（暂停排序）';
    if (reportScopes.size > 1) return '报告主体不同，合并与单体报表分列（暂停排序）';
    if (revenueDependent.has(metric.key) && taxBases.size > 1) {
      return '营收含税口径不同或待核（暂停该项排序）';
    }
    if (fiscalEndGapDays > 0 || new Set(active.map(col => col.periodStart)).size > 1) return '覆盖期间错位（暂停直接排序）';
    if (active.some(col => col.metadataGaps.length)) return '列证据待核（暂停直接排序）';
    return null;
  }
  const metrics = METRICS_DEF.map(metric => {
    const sortDisabledReason = sortReason(metric);
    return { ...metric, sortable: !sortDisabledReason, sortDisabledReason };
  });
  return {
    ok: true, mode, asOfDate, commonFiscalYear, availableCommonYears, fiscalEndGapDays, fiscalEndGapWarning,
    currencies, sameReportingCurrency, fxApplied,
    completeness: {
      status: comparableCompanyCount < 2 ? 'insufficient' :
        filledCells === totalCells && active.every(col => !col.metadataGaps.length) ? 'ready' : 'partial',
      completenessPct: totalCells ? filledCells / totalCells * 100 : 0,
      comparableCompanyCount, expectedCompanyCount, filledCells, totalCells, warnings: [...new Set(warnings)],
    },
    metrics, columns, errors, segmentComparisons,
    disclaimer: '财报数据与临时汇率折算供研究对照。研究观点需结合报告覆盖期、披露时间和各公司会计口径核验。',
  };
}

module.exports = { buildPeerComparison, METRICS_DEF, calendarDate, cleanText, accountingStandard };
