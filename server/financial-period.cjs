'use strict';

const { parseIntelCutoff } = require('./phase3-intel-bridge.cjs');

const REPORT_PERIOD = /(?:FY[ \t]*)?((?:19|20)\d{2})[ \t]*年?[ \t]*(Q[1-4]|H[12]|9M|FY|(?:第|前)?[一二三四]季(?:报|度)?|中报|半年度(?:报告|累计)?|半年(?:报|累计)?|上半年(?:累计)?|下半年|年报|年度(?:报告)?|全年|财年|(?<!\d)0?1[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*(?:0?[369]|12)[ \t]*月)|FY[ \t]*((?:19|20)\d{2})(?!\d)|(?<!\d)((?:19|20)\d{2})[ \t]*年(?![ \t]*(?:\d{1,2}[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*\d{1,2}[ \t]*月|\d{1,2}[ \t]*月|Q[1-4]|H[12]|9M|(?:第|前)?[一二三四]季|中报|半年|上半年|下半年|年报|年度|全年|财年|以[来前后]|初|至今))/gi;

function parseYearlessPeriodKind(raw) {
  const s = String(raw || '').normalize('NFKC').trim();
  const code = /(?:^|[^A-Za-z0-9])(Q[1-4]|H[12]|9M)(?![A-Za-z0-9])/i.exec(s);
  if (code) return code[1].toUpperCase();
  const months = /(?<!\d)0?1[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*(0?3|0?6|0?9|12)[ \t]*月/.exec(s);
  if (months) return { 3: 'Q1', 6: 'H1', 9: '9M', 12: 'FY' }[Number(months[1])];
  if (/下半年/.test(s)) return 'H2';
  if (/中报|半年|前二季/.test(s)) return 'H1';
  if (/前三季|(?<!第)三季报/.test(s)) return '9M';
  const quarter = /([一二三四])季/.exec(s);
  if (quarter) return 'Q' + ('一二三四'.indexOf(quarter[1]) + 1);
  if (/年报|年度|全年|财年|annual|^FY$/i.test(s)) return 'FY';
  return null;
}

const cumulativeQualifier = /本年累计|年初至今|今年以来|年累计|半年累计|前三季累计|累计|YTD|year[- ‐‑–]?to[- ‐‑–]?date|cumulative/i;
const PERIOD_QUALIFIER = new RegExp('单季(?:度)?|quarter(?:ly)?|' + cumulativeQualifier.source, 'i');
const qualifierSeparators = /[（）()，,、/／ \t\u3000]*/.source;
const followingQualifier = new RegExp('^' + qualifierSeparators + '(' + PERIOD_QUALIFIER.source + ')', 'i');
const precedingQualifier = new RegExp('(' + PERIOD_QUALIFIER.source + ')' + qualifierSeparators + '$', 'i');

function reportPeriodMentions(text) {
  const input = String(text || '').normalize('NFKC');
  return Array.from(input.matchAll(REPORT_PERIOD), (match) => {
    let kind = parseYearlessPeriodKind(match[2]) || 'FY';
    const qualifier =
      followingQualifier.exec(input.slice(match.index + match[0].length)) ||
      precedingQualifier.exec(input.slice(0, match.index));
    if (qualifier && cumulativeQualifier.test(qualifier[1])) kind = { Q2: 'H1', Q3: '9M', Q4: 'FY' }[kind] || kind;
    if (qualifier && match[2] === '三季报' && /单季|quarter/i.test(qualifier[1])) kind = 'Q3';
    return { key: (match[1] || match[3] || match[4]) + kind, label: match[0] };
  });
}

function reportPeriods(text) {
  return reportPeriodMentions(text).map((m) => m.key);
}

function inferPeriodEndDay(periodKey) {
  const m = /^((?:19|20)\d{2})(Q1|H1|Q2|Q3|9M|H2|Q4|FY)$/.exec(String(periodKey || ''));
  if (!m) return null;
  const suffix = { Q1: '-03-31', H1: '-06-30', Q2: '-06-30', Q3: '-09-30', '9M': '-09-30', H2: '-12-31', Q4: '-12-31', FY: '-12-31' }[m[2]];
  return m[1] + suffix;
}

function explicitPeriodDates(label) {
  const input = String(label || '').normalize('NFKC');
  const datePattern = /(?<!\d)(?:(\d{4})(?:[ \t]*([-/.])[ \t]*(\d{1,2})[ \t]*\2[ \t]*(\d{1,2})(?![ \t]*月|\d)|[ \t]*年[ \t]*(\d{1,2})[ \t]*月[ \t]*(\d{1,2})[ \t]*[日号])|((?:19|20)\d{2})(\d{2})(\d{2})(?!\d))(?:(?:T|[ \t]+|(?<=[日号]))(\d{1,2})(?:[ \t]*:[ \t]*(\d+)(?:[ \t]*:[ \t]*(\d+(?:\.\d+)?))?|[ \t]*[时点][ \t]*(?:(\d+)[ \t]*分?(?:[ \t]*(\d+)[ \t]*秒)?)?|(?=$|[ \t,，;；)）Z+-]))(?:[ \t]*(Z|[+-]\d{2}:?\d{2}))?)?/gi;
  const results = [];
  const covered = [];
  for (const m of input.matchAll(datePattern)) {
    const [raw, year, , month, day, cnMonth, cnDay, shortYear, shortMonth, shortDay, hour, minute, second, cnMinute, cnSecond, zone] = m;
    const isoDay = (year || shortYear) + '-' + (month || cnMonth || shortMonth).padStart(2, '0') + '-' + (day || cnDay || shortDay).padStart(2, '0');
    const time = hour
      ? 'T' + hour.padStart(2, '0') + ':' + (minute || (cnMinute || '0').padStart(2, '0')) + ':' + (second || (cnSecond || '0').padStart(2, '0')) + (zone || '').toUpperCase()
      : '';
    results.push({ raw, parsed: parseIntelCutoff(isoDay + time), hasTime: Boolean(time), isYearMonth: false });
    covered.push([m.index, m.index + raw.length]);
  }
  const ymPattern = /(?<!\d)((?:19|20)\d{2})(?:(?:[ \t]*(?:年|[-/.–\u2013\u2014])|[ \t]+)[ \t]*(?:(\d{1,2})[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*)?(\d{1,2})[ \t]*月(?![ \t]*\d{1,2}[ \t]*[日号])|[ \t]*[-/.–\u2013\u2014][ \t]*(?:(\d{1,2})[ \t]*[-~～\u2013\u2014至到][ \t]*)?(\d{1,2})(?![ \t]*[-/.][ \t]*\d|[ \t]*月|\d|[A-Za-z])|(\d{2})(?!\d|[A-Za-z]|亿|万|元|%|倍))/gi;
  for (const m of input.matchAll(ymPattern)) {
    const [raw, year, rsStr, cnMonth, delimRsStr, delimMonth, compactMonth] = m;
    const start = m.index;
    const end = start + raw.length;
    if (covered.some(([s, e]) => start < e && s < end)) continue;
    const rs = rsStr != null ? Number(rsStr) : delimRsStr != null ? Number(delimRsStr) : null;
    const mo = Number(cnMonth || delimMonth || compactMonth);
    const hasDelimAfterYear = /^((?:19|20)\d{2})[ \t]*[-/.–\u2013\u2014]/.test(raw);
    if (!hasDelimAfterYear && cnMonth != null && rs === 1 && (mo === 3 || mo === 6 || mo === 9 || mo === 12)) continue;
    const valid = mo >= 1 && mo <= 12 && (rs == null || (rs >= 1 && rs <= mo));
    const parsed = valid
      ? parseIntelCutoff(`${year}-${String(mo).padStart(2, '0')}-${String(new Date(Date.UTC(Number(year), mo, 0)).getUTCDate()).padStart(2, '0')}`)
      : null;
    results.push({ raw, parsed, hasTime: false, isYearMonth: true });
  }
  return results;
}

const ROW_PERIOD_DATE_FIELDS = Object.freeze([
  'fiscalYearEnd', 'fiscal_year_end', 'periodEnd', 'period_end', 'reportDate', 'report_date', 'endDate', 'end_date',
]);

function periodCutoffViolation(row, cutoff, fallbackKey) {
  const labels = [row.period, row.periodType, row.period_type];
  let unanchoredMonthRaw = null;
  for (const label of labels) {
    const norm = String(label || '').normalize('NFKC');
    let rest = norm;
    for (const { raw, parsed, hasTime } of explicitPeriodDates(norm)) {
      if (!parsed || (hasTime ? parsed.instant > cutoff.instant : parsed.day > cutoff.day)) return raw;
      rest = rest.replace(raw, ' ');
    }
    const bareYm = /(?<!\d)(?:(\d{1,2})[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*)?(\d{1,2})[ \t]*月(?![ \t]*\d{1,2}[ \t]*[日号])/.exec(rest);
    if (bareYm && !reportPeriods(norm).length && !parseYearlessPeriodKind(norm)) {
      const rs = bareYm[1] != null ? Number(bareYm[1]) : null;
      const mo = Number(bareYm[2]);
      if (mo < 1 || mo > 12 || (rs != null && (rs < 1 || rs > mo))) return bareYm[0];
      unanchoredMonthRaw = unanchoredMonthRaw || { raw: bareYm[0], month: mo };
    }
  }
  const ends = ROW_PERIOD_DATE_FIELDS.filter((field) => Object.hasOwn(row, field));
  for (const field of ends) {
    const raw = String(row[field] ?? '').trim();
    const parsed = parseIntelCutoff(raw);
    if (!parsed || (/[T ]\d{1,2}:/.test(raw) ? parsed.instant > cutoff.instant : parsed.day > cutoff.day)) {
      return raw || field + '为空';
    }
  }
  if (ends.length) return null;

  const periods = new Set(labels.flatMap(reportPeriods));
  const fiscalYear = row.fiscalYear ?? row.fiscal_year;
  if (fiscalYear != null && String(fiscalYear).trim() !== '') {
    const fyStr = String(fiscalYear).trim();
    const kinds = new Set([...periods].map((p) => p.slice(4)));
    for (const label of labels) {
      const kind = parseYearlessPeriodKind(label);
      if (kind) kinds.add(kind);
    }
    if (!kinds.size) kinds.add('FY');
    for (const kind of kinds) periods.add(fyStr + kind);
  }
  if (fallbackKey) periods.add(fallbackKey);
  if (unanchoredMonthRaw) {
    if (fiscalYear != null && String(fiscalYear).trim() !== '') {
      const fyNum = Number(String(fiscalYear).trim());
      const mo = unanchoredMonthRaw.month;
      const endDay = `${fyNum}-${String(mo).padStart(2, '0')}-${String(new Date(Date.UTC(fyNum, mo, 0)).getUTCDate()).padStart(2, '0')}`;
      if (endDay > cutoff.day) return unanchoredMonthRaw.raw;
    } else if (!periods.size) {
      return unanchoredMonthRaw.raw;
    }
  }
  for (const period of periods) {
    const end = inferPeriodEndDay(period);
    if (end && end > cutoff.day) return end;
  }
  return null;
}

const qualifierToken = '(?:' + PERIOD_QUALIFIER.source + ')';
const qualifiedPeriod = '(?:' + qualifierToken + qualifierSeparators + ')?(?:' + REPORT_PERIOD.source + ')(?:' + qualifierSeparators + qualifierToken + ')*';
const trailingPeriod = new RegExp('[的：:（( \\t\\u3000]*' + qualifiedPeriod + '[）)：:的 \\t\\u3000]*$', 'i');
const wholePeriod = new RegExp('^(?:' + qualifiedPeriod + '[）)]*|' + PERIOD_QUALIFIER.source + ')$', 'i');

module.exports = {
  reportPeriodMentions,
  reportPeriods,
  parseYearlessPeriodKind,
  inferPeriodEndDay,
  explicitPeriodDates,
  periodCutoffViolation,
  ROW_PERIOD_DATE_FIELDS,
  trailingPeriod,
  wholePeriod,
  cumulativeQualifier,
};
