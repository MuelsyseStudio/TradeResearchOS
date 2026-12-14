'use strict';

/**
 * Classified Statutory Equity Market Session Calendar (Phase 0.3)
 *
 * Single source of truth for CN / HK / US / GLOBAL market calendars, local-timezone clocks
 * (including authentic US DST via America/New_York), statutory holidays, half-day sessions,
 * settlement day awareness, `unknown_calendar` guard for unpublished years, and the 4 task
 * migration categories defined in Blueprint §三 契约 1:
 *   1. `trading_session`: intraday polling / live alerts (blocks on `unknown_calendar` with `calendar_unpublished_guard`)
 *   2. `trading_day_post_close`: post-close snapshots / delayed backfill / anchors (blocks on `unknown_calendar` with `calendar_unpublished_manual_verify`)
 *   3. `calendar_weekday`: ordinary custom reminders (Mon-Fri local calendar, unaffected by stock market holidays)
 *   4. Shared helpers: `evaluateMarketSession`, `getPreviousTradingDay`, `getNextTradingDay`,
 *      `isMarketTradingDay`, `buildTaskDedupeKey`, `getTradingPeriodEndDate`, plus backwards-compatible
 *      `equitySession(date, market)` and `marketForSymbol(value, defaultMarket)`.
 */

// Full weekday closures only. Half days count as trading sessions with shortened hours.
// SSE annual closure notices c_20241223_10767108 and c_20251222_10802507.
// HKEX https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/SEHK/2025/ce_SEHK_CT_075_2025.pdf
// https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/SEHK/2026/cc_SEHK_CT_077_2026.pdf
// https://www.hkex.com.hk/-/media/HKEX-Market/Services/Circulars-and-Notices/Participant-and-Members-Circulars/SEHK/2026/ce_SEHK_CT_191_2026.pdf
// NYSE https://www.nyse.com/trade/hours-calendars
// Python's live-freeze validator reads these same closures and half-day sessions.
const {closures, halfDays: HALF_DAY_SESSIONS, sessions: MARKET_SESSIONS} = require('./equity-session-dates.json');
const calendars = {CN: require('./cn-session-closures.json'), ...closures};

// Equity trading days that are bank/clearing non-settlement days:
// - HK: 2026 half-day eves (LNY Eve, Christmas Eve, NYE) suspend CCASS settlement per HKEX CT/077/26.
//       Effective 2027-01-29 per HKEX CT/191/26, 2027 half-day eves (02-05, 12-24, 12-31) are normal
//       CCASS settlement days (`isSettlementDay: true`) while remaining morning-only half-days.
// - US: Bank/Fedwire holidays when equity markets remain open (Columbus Day & Veterans Day).
const NON_SETTLEMENT_TRADING_DAYS = {
  CN: {},
  HK: {
    2026: '02-16 12-24 12-31',
  },
  US: {
    2026: '10-12 11-11',
    2027: '10-11 11-11',
    2028: '10-09 11-10',
  },
};

const MARKET_TIMEZONES = {
  CN: 'Asia/Shanghai',
  HK: 'Asia/Hong_Kong',
  US: 'America/New_York',
  GLOBAL: 'Asia/Shanghai',
};

const SETTLEMENT_CYCLES = {
  CN: 'T+1',
  HK: 'T+2',
  US: 'T+1',
};

const WEEKDAY_MAP = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const dtfCache = new Map();
function getFormatter(timeZone) {
  let fmt = dtfCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, fmt);
  }
  return fmt;
}

function normalizeMarket(market, defaultMarket = 'CN') {
  const m = String(market || '').trim().toUpperCase();
  if (m === 'CN' || m === 'HK' || m === 'US' || m === 'GLOBAL') return m;
  if (m === 'SH' || m === 'SZ' || m === 'BJ' || m === 'A' || m === 'CN_A') return 'CN';
  return defaultMarket;
}

function isValidIsoDate(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function shiftIsoDate(dateStr, deltaDays) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function getLocalClockParts(now = new Date(), marketOrTz = 'CN') {
  const dateObj = now instanceof Date ? now : new Date(now);
  const timeZone = MARKET_TIMEZONES[String(marketOrTz || '').toUpperCase()] || String(marketOrTz || 'Asia/Shanghai');
  const parts = getFormatter(timeZone).formatToParts(dateObj);
  const byType = {};
  for (const p of parts) {
    if (p.type !== 'literal') byType[p.type] = p.value;
  }
  const year = byType.year;
  const month = byType.month;
  const day = byType.day;
  const hour = Number(byType.hour === '24' ? 0 : byType.hour);
  const minute = Number(byType.minute);
  const second = Number(byType.second);
  const dayOfWeek = WEEKDAY_MAP[byType.weekday] ?? new Date(`${year}-${month}-${day}T00:00:00Z`).getUTCDay();
  const pad2 = (n) => String(n).padStart(2, '0');
  const dateStr = `${year}-${month}-${day}`;
  const hhmm = `${pad2(hour)}:${pad2(minute)}`;
  const hhmmss = `${hhmm}:${pad2(second)}`;
  return {
    timeZone,
    year: Number(year),
    dateStr,
    monthDay: `${month}-${day}`,
    dayOfWeek,
    hour,
    minute,
    second,
    hhmm,
    hhmmss,
    minutesOfDay: hour * 60 + minute,
    isCalendarWeekday: dayOfWeek >= 1 && dayOfWeek <= 5,
  };
}

function parseHolidayList(entry) {
  if (!entry || typeof entry !== 'string') return [];
  return entry.trim().split(/\s+/).filter(Boolean);
}

function marketForSymbol(value, defaultMarket = null) {
  const s = String(value || '').trim().toUpperCase();
  if (/^(?:CN|HK|US)$/.test(s)) return s;
  if (/\b\d{1,5}\.HK\b|^116\.\d+$|^\d{5}$/.test(s)) return 'HK';
  if (/\b\d{6}\b|\.(SH|SZ|BJ)\b|^CSIALL$/.test(s)) return 'CN';
  if (/\b[A-Z][A-Z0-9.-]*\.(US|O|N|NYSE|NASDAQ)\b|^10[567]\.[A-Z]|^[A-Z]{1,6}(?:[.-][A-Z])?$/.test(s)) return 'US';
  const labels = [
    ['CN', /A股|沪深|上证|创业板|科创板|中证/],
    ['HK', /港股|恒生/],
    ['US', /美股|纳斯达克|标普|道琼斯/],
  ].filter(([, pattern]) => pattern.test(s));
  return labels.length === 1 ? labels[0][0] : labels.length ? null : defaultMarket;
}

/**
 * Legacy helper preserved for backwards compatibility with existing callers:
 * returns true (open session), false (weekend/holiday), or null (unpublished calendar year).
 */
function equitySession(date, market) {
  const dateStr = date instanceof Date ? getLocalClockParts(date, market).dateStr : String(date || '').slice(0, 10);
  if (!isValidIsoDate(dateStr)) return null;
  const mkt = normalizeMarket(market, null);
  const holidays = calendars[mkt]?.[dateStr.slice(0, 4)];
  if (!holidays) return null;
  const day = new Date(dateStr + 'T00:00:00Z').getUTCDay();
  return day !== 0 && day !== 6 && !parseHolidayList(holidays).includes(dateStr.slice(5));
}

function getPublishedCalendarYears(market = 'CN') {
  const mkt = normalizeMarket(market, 'CN');
  const map = calendars[mkt];
  if (!map) return [];
  return Object.keys(map)
    .map((y) => Number(y))
    .filter((y) => Number.isInteger(y))
    .sort((a, b) => a - b);
}

/**
 * Structured trading-day check with explicit `unknown_calendar`, half-day, and settlement-day metadata.
 */
function isMarketTradingDay(input = {}) {
  const market = normalizeMarket(typeof input === 'string' ? 'CN' : input.market, 'CN');
  const rawDate = typeof input === 'string' ? input : input.date ?? new Date();
  const dateStr = rawDate instanceof Date || typeof rawDate === 'number'
    ? getLocalClockParts(rawDate, market).dateStr
    : String(rawDate || '').trim().replace(/\//g, '-').slice(0, 10);

  if (!isValidIsoDate(dateStr)) {
    return {
      market,
      date: dateStr,
      status: 'unknown_calendar',
      isTradingDay: null,
      isHalfDay: false,
      isSettlementDay: null,
      settlementCycle: SETTLEMENT_CYCLES[market] || null,
      calendarPublished: false,
      reason: 'invalid_date',
    };
  }

  const year = dateStr.slice(0, 4);
  const mmdd = dateStr.slice(5);
  const dow = new Date(`${dateStr}T00:00:00Z`).getUTCDay();
  const holidaysStr = calendars[market]?.[year];

  // Equities never open on Saturday/Sunday (even on CN makeup workdays). Checking weekend first
  // prevents cross-year weeks (e.g. Dec 28..Jan 3) from failing on an unpublished future Sunday.
  if (dow === 0 || dow === 6) {
    return {
      market,
      date: dateStr,
      status: 'weekend',
      isTradingDay: false,
      isHalfDay: false,
      isSettlementDay: false,
      settlementCycle: SETTLEMENT_CYCLES[market] || null,
      calendarPublished: Boolean(holidaysStr),
      reason: 'weekend',
    };
  }

  if (!holidaysStr) {
    return {
      market,
      date: dateStr,
      status: 'unknown_calendar',
      isTradingDay: null,
      isHalfDay: false,
      isSettlementDay: null,
      settlementCycle: SETTLEMENT_CYCLES[market] || null,
      calendarPublished: false,
      reason: 'calendar_unpublished',
    };
  }

  const holidays = parseHolidayList(holidaysStr);
  if (holidays.includes(mmdd)) {
    return {
      market,
      date: dateStr,
      status: 'holiday',
      isTradingDay: false,
      isHalfDay: false,
      isSettlementDay: false,
      settlementCycle: SETTLEMENT_CYCLES[market] || null,
      calendarPublished: true,
      reason: 'statutory_holiday',
    };
  }

  const halfDays = parseHolidayList(HALF_DAY_SESSIONS[market]?.[year]);
  const isHalfDay = halfDays.includes(mmdd);
  const nonSettlement = parseHolidayList(NON_SETTLEMENT_TRADING_DAYS[market]?.[year]);
  const isSettlementDay = !nonSettlement.includes(mmdd);

  return {
    market,
    date: dateStr,
    status: 'trading_day',
    isTradingDay: true,
    isHalfDay,
    isSettlementDay,
    settlementCycle: SETTLEMENT_CYCLES[market] || null,
    calendarPublished: true,
    reason: isHalfDay ? 'half_day_trading_day' : 'open_trading_day',
  };
}

function buildTaskDedupeKey({
  taskCategory = 'trading_session',
  market = 'CN',
  localDate,
  slotOrRuleId = '',
  jobType = '',
  reminderId = '',
} = {}) {
  const datePart = String(localDate || '').slice(0, 10);
  if (taskCategory === 'calendar_weekday') {
    const id = String(reminderId || slotOrRuleId || jobType || 'reminder').trim();
    return `CAL:${datePart}:${id}`;
  }
  const mkt = normalizeMarket(market, 'CN');
  if (taskCategory === 'trading_day_post_close') {
    const id = String(jobType || slotOrRuleId || 'post_close').trim();
    return `${mkt}:${datePart}:${id}`;
  }
  const id = String(slotOrRuleId || jobType || 'session').trim();
  return `${mkt}:${datePart}:${id}`;
}

function evaluateSingleEquityMarket({
  market = 'CN',
  now = new Date(),
  taskCategory = 'trading_session',
  slotOrRuleId = '',
  jobType = '',
  preBufferMin = 0,
  postBufferMin = 0,
  targetMinuteOfDay = null,
} = {}) {
  const mkt = normalizeMarket(market, 'CN');
  const clock = getLocalClockParts(now, mkt);
  const dayInfo = isMarketTradingDay({ market: mkt, date: clock.dateStr });
  const spec = MARKET_SESSIONS[mkt] || MARKET_SESSIONS.CN;
  const dedupeKey = buildTaskDedupeKey({
    taskCategory,
    market: mkt,
    localDate: clock.dateStr,
    slotOrRuleId,
    jobType,
  });

  if (dayInfo.status === 'unknown_calendar') {
    const reason =
      taskCategory === 'trading_day_post_close'
        ? 'calendar_unpublished_manual_verify'
        : 'calendar_unpublished_guard';
    return {
      allowed: false,
      status: 'unknown_calendar',
      phase: 'unknown_calendar',
      reason,
      taskCategory,
      market: mkt,
      timezone: clock.timeZone,
      localDate: clock.dateStr,
      localHHMM: clock.hhmm,
      localHHMMSS: clock.hhmmss,
      minutesOfDay: clock.minutesOfDay,
      isTradingDay: null,
      isHalfDay: false,
      isSettlementDay: null,
      calendarPublished: false,
      dedupeKey,
    };
  }

  if (!dayInfo.isTradingDay) {
    return {
      allowed: false,
      status: 'closed',
      phase: 'closed',
      reason: dayInfo.reason,
      taskCategory,
      market: mkt,
      timezone: clock.timeZone,
      localDate: clock.dateStr,
      localHHMM: clock.hhmm,
      localHHMMSS: clock.hhmmss,
      minutesOfDay: clock.minutesOfDay,
      isTradingDay: false,
      isHalfDay: false,
      isSettlementDay: false,
      calendarPublished: true,
      dedupeKey,
    };
  }

  const windows = dayInfo.isHalfDay ? spec.half : spec.full;
  const openMin = spec.openMin;
  const closeMin = dayInfo.isHalfDay ? spec.halfCloseMin : spec.closeMin;
  const finalCloseMin = dayInfo.isHalfDay ? spec.halfFinalCloseMin : spec.finalCloseMin;
  const hm = clock.minutesOfDay;

  let phase = 'trading';
  if (hm < openMin) {
    phase = 'preopen';
  } else if (hm >= closeMin && hm < finalCloseMin) {
    phase = 'trading'; // Closing auction. Continuous-session candle windows still end at closeMin.
  } else if (hm >= closeMin && (hm > closeMin || clock.second > 0 || taskCategory === 'trading_day_post_close')) {
    phase = 'after_close';
  } else if (!dayInfo.isHalfDay && spec.lunch && hm > spec.lunch[0] && hm < spec.lunch[1]) {
    phase = 'lunch';
  } else {
    // Check exact window membership (e.g. 15:00:00 on CN is after_close for intraday-temperature, trading for inclusive close minute)
    const inExact = windows.some(([start, end]) => hm >= start && hm <= end);
    if (!inExact) {
      phase = hm >= closeMin ? 'after_close' : hm < openMin ? 'preopen' : 'lunch';
    }
  }

  if (taskCategory === 'trading_day_post_close') {
    const effectiveTarget = targetMinuteOfDay != null && Number.isFinite(Number(targetMinuteOfDay))
      ? Number(targetMinuteOfDay)
      : finalCloseMin;
    const allowed = hm >= (effectiveTarget >= closeMin ? Math.max(effectiveTarget, finalCloseMin) : effectiveTarget);
    return {
      allowed,
      status: allowed ? 'post_close_ready' : 'before_target_window',
      phase,
      reason: allowed ? 'trading_day_window_open' : 'before_target_time',
      taskCategory,
      market: mkt,
      timezone: clock.timeZone,
      localDate: clock.dateStr,
      localHHMM: clock.hhmm,
      localHHMMSS: clock.hhmmss,
      minutesOfDay: hm,
      isTradingDay: true,
      isHalfDay: dayInfo.isHalfDay,
      isSettlementDay: dayInfo.isSettlementDay,
      calendarPublished: true,
      dedupeKey,
    };
  }

  // `trading_session`: honor optional pre/post buffers around each session window
  const preB = Math.max(0, Number(preBufferMin) || 0);
  const postB = Math.max(0, Number(postBufferMin) || 0);
  const inBufferedSession = windows.some(([start, end]) => hm >= start - preB && hm <= end + postB);

  return {
    allowed: inBufferedSession,
    status: inBufferedSession ? 'open' : 'closed_intraday',
    phase,
    reason: inBufferedSession
      ? (dayInfo.isHalfDay ? 'half_day_session_open' : 'trading_session_open')
      : phase,
    taskCategory,
    market: mkt,
    timezone: clock.timeZone,
    localDate: clock.dateStr,
    localHHMM: clock.hhmm,
    localHHMMSS: clock.hhmmss,
    minutesOfDay: hm,
    isTradingDay: true,
    isHalfDay: dayInfo.isHalfDay,
    isSettlementDay: dayInfo.isSettlementDay,
    calendarPublished: true,
    dedupeKey,
  };
}

/**
 * Evaluate market session & task gating across all 4 classified task categories.
 */
function evaluateMarketSession({
  market = 'CN',
  now = new Date(),
  taskCategory = 'trading_session',
  slotOrRuleId = '',
  jobType = '',
  reminderId = '',
  timezone = null,
  preBufferMin = 0,
  postBufferMin = 0,
  targetMinuteOfDay = null,
  globalMarkets = null,
} = {}) {
  // Category 3: ordinary local calendar weekday reminders — completely unaffected by stock holidays
  if (taskCategory === 'calendar_weekday') {
    const clock = getLocalClockParts(now, timezone || 'Asia/Shanghai');
    const dedupeKey = buildTaskDedupeKey({
      taskCategory: 'calendar_weekday',
      localDate: clock.dateStr,
      reminderId: reminderId || slotOrRuleId,
    });
    return {
      allowed: clock.isCalendarWeekday,
      status: clock.isCalendarWeekday ? 'weekday' : 'weekend',
      phase: clock.isCalendarWeekday ? 'weekday' : 'weekend',
      reason: clock.isCalendarWeekday ? 'calendar_weekday' : 'calendar_weekend',
      taskCategory: 'calendar_weekday',
      market: 'CAL',
      timezone: clock.timeZone,
      localDate: clock.dateStr,
      localHHMM: clock.hhmm,
      localHHMMSS: clock.hhmmss,
      minutesOfDay: clock.minutesOfDay,
      isTradingDay: null,
      isHalfDay: false,
      isSettlementDay: null,
      calendarPublished: true,
      dedupeKey,
    };
  }

  const mkt = normalizeMarket(market, 'CN');

  // Multi-market GLOBAL session evaluation
  if (mkt === 'GLOBAL') {
    const targets = Array.isArray(globalMarkets) && globalMarkets.length
      ? globalMarkets.map((m) => normalizeMarket(m, 'US'))
      : ['CN', 'HK', 'US'];
    const subs = targets.map((m) =>
      evaluateSingleEquityMarket({
        market: m,
        now,
        taskCategory,
        slotOrRuleId,
        jobType,
        preBufferMin,
        postBufferMin,
        targetMinuteOfDay,
      })
    );
    const openSub = subs.find((s) => s.allowed);
    const unknownSubs = subs.filter((s) => s.status === 'unknown_calendar');
    const shClock = getLocalClockParts(now, 'Asia/Shanghai');
    const dedupeKey = buildTaskDedupeKey({
      taskCategory,
      market: 'GLOBAL',
      localDate: openSub ? openSub.localDate : shClock.dateStr,
      slotOrRuleId,
      jobType,
    });
    if (openSub) {
      return {
        ...openSub,
        market: 'GLOBAL',
        activeMarkets: subs.filter((s) => s.allowed).map((s) => s.market),
        subMarkets: subs,
        dedupeKey,
      };
    }
    if (unknownSubs.length > 0 && unknownSubs.length === subs.length) {
      return {
        allowed: false,
        status: 'unknown_calendar',
        phase: 'unknown_calendar',
        reason:
          taskCategory === 'trading_day_post_close'
            ? 'calendar_unpublished_manual_verify'
            : 'calendar_unpublished_guard',
        taskCategory,
        market: 'GLOBAL',
        timezone: shClock.timeZone,
        localDate: shClock.dateStr,
        localHHMM: shClock.hhmm,
        localHHMMSS: shClock.hhmmss,
        minutesOfDay: shClock.minutesOfDay,
        isTradingDay: null,
        isHalfDay: false,
        isSettlementDay: null,
        calendarPublished: false,
        activeMarkets: [],
        subMarkets: subs,
        dedupeKey,
      };
    }
    const preB = Math.max(0, Number(preBufferMin) || 0);
    const postB = Math.max(0, Number(postBufferMin) || 0);
    const activeUnknownSubs = unknownSubs.filter((s) => {
      if (taskCategory === 'trading_day_post_close') return true;
      const spec = MARKET_SESSIONS[s.market] || MARKET_SESSIONS.CN;
      return spec.full.some(([start, end]) => s.minutesOfDay >= start - preB && s.minutesOfDay <= end + postB);
    });
    const propagateUnknown = activeUnknownSubs.length > 0;
    return {
      allowed: false,
      status: propagateUnknown ? 'unknown_calendar' : 'closed',
      phase: propagateUnknown ? 'unknown_calendar' : 'closed',
      reason:
        propagateUnknown
          ? (taskCategory === 'trading_day_post_close'
              ? 'calendar_unpublished_manual_verify'
              : 'calendar_unpublished_guard')
          : 'all_markets_closed',
      taskCategory,
      market: 'GLOBAL',
      timezone: shClock.timeZone,
      localDate: shClock.dateStr,
      localHHMM: shClock.hhmm,
      localHHMMSS: shClock.hhmmss,
      minutesOfDay: shClock.minutesOfDay,
      isTradingDay: propagateUnknown ? null : false,
      isHalfDay: false,
      isSettlementDay: null,
      calendarPublished: unknownSubs.length === 0,
      activeMarkets: [],
      subMarkets: subs,
      dedupeKey,
    };
  }

  return evaluateSingleEquityMarket({
    market: mkt,
    now,
    taskCategory,
    slotOrRuleId,
    jobType,
    preBufferMin,
    postBufferMin,
    targetMinuteOfDay,
  });
}

function getPreviousTradingDay({ market = 'CN', date = new Date(), maxLookbackDays = 30 } = {}) {
  const mkt = normalizeMarket(market, 'CN');
  const baseDate = date instanceof Date || typeof date === 'number'
    ? getLocalClockParts(date, mkt).dateStr
    : String(date || '').trim().replace(/\//g, '-').slice(0, 10);

  if (!isValidIsoDate(baseDate)) {
    return { ok: false, market: mkt, status: 'unknown_calendar', date: null, reason: 'invalid_date' };
  }

  for (let step = 1; step <= maxLookbackDays; step++) {
    const candidate = shiftIsoDate(baseDate, -step);
    const info = isMarketTradingDay({ market: mkt, date: candidate });
    if (info.status === 'unknown_calendar') {
      return {
        ok: false,
        market: mkt,
        status: 'unknown_calendar',
        date: null,
        reason: 'calendar_unpublished',
      };
    }
    if (info.isTradingDay) {
      return {
        ok: true,
        market: mkt,
        status: 'trading_day',
        date: candidate,
        isHalfDay: info.isHalfDay,
        isSettlementDay: info.isSettlementDay,
        reason: info.reason,
      };
    }
  }
  return { ok: false, market: mkt, status: 'not_found', date: null, reason: 'lookback_exhausted' };
}

function getNextTradingDay({ market = 'CN', date = new Date(), inclusive = false, maxLookaheadDays = 30 } = {}) {
  const mkt = normalizeMarket(market, 'CN');
  const baseDate = date instanceof Date || typeof date === 'number'
    ? getLocalClockParts(date, mkt).dateStr
    : String(date || '').trim().replace(/\//g, '-').slice(0, 10);

  if (!isValidIsoDate(baseDate)) {
    return { ok: false, market: mkt, status: 'unknown_calendar', date: null, reason: 'invalid_date' };
  }

  const startStep = inclusive ? 0 : 1;
  for (let step = startStep; step <= maxLookaheadDays; step++) {
    const candidate = shiftIsoDate(baseDate, step);
    const info = isMarketTradingDay({ market: mkt, date: candidate });
    if (info.status === 'unknown_calendar') {
      return {
        ok: false,
        market: mkt,
        status: 'unknown_calendar',
        date: null,
        reason: 'calendar_unpublished',
      };
    }
    if (info.isTradingDay) {
      return {
        ok: true,
        market: mkt,
        status: 'trading_day',
        date: candidate,
        isHalfDay: info.isHalfDay,
        isSettlementDay: info.isSettlementDay,
        reason: info.reason,
      };
    }
  }
  return { ok: false, market: mkt, status: 'not_found', date: null, reason: 'lookahead_exhausted' };
}

/**
 * Compute the last trading day of the calendar week or month containing `dateStr`.
 * Uses statutory holidays when published; returns `{ status: 'unknown_calendar', date: null }`
 * when calendar is unpublished (never assumes open on unknown future holidays).
 */
function getTradingPeriodEndDate({ market = 'CN', date, tf = 'week' } = {}) {
  const mkt = normalizeMarket(market, 'CN');
  const dateStr = String(date || '').trim().replace(/\//g, '-').slice(0, 10);
  if (!isValidIsoDate(dateStr)) {
    return { ok: false, market: mkt, status: 'unknown_calendar', date: null };
  }
  if (tf !== 'week' && tf !== 'month') {
    return { ok: true, market: mkt, status: 'trading_day', date: dateStr };
  }

  const [y, m, d] = dateStr.split('-').map(Number);
  let startBound;
  let endBound;
  if (tf === 'month') {
    startBound = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-01`;
    endBound = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  } else {
    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay();
    const daysFromMon = dow === 0 ? 6 : dow - 1;
    startBound = shiftIsoDate(dateStr, -daysFromMon);
    endBound = shiftIsoDate(startBound, 6);
  }

  let cursor = endBound;
  while (cursor >= startBound) {
    const info = isMarketTradingDay({ market: mkt, date: cursor });
    if (info.status === 'unknown_calendar') {
      return { ok: false, market: mkt, status: 'unknown_calendar', date: null };
    }
    if (info.isTradingDay) {
      return { ok: true, market: mkt, status: 'trading_day', date: cursor, isHalfDay: info.isHalfDay };
    }
    cursor = shiftIsoDate(cursor, -1);
  }
  // Entire week/month closed (e.g. Golden Week full closure): return null trading end
  return { ok: false, market: mkt, status: 'closed', date: null };
}

/**
 * Non-blocking operational check: warns when a market's published statutory calendar is within
 * `warnThresholdDays` of expiring (or already expired) so operators can update closures before year-end.
 */
function getCalendarExpiryWarning({ market = 'CN', now = new Date(), warnThresholdDays = 35 } = {}) {
  const mkt = normalizeMarket(market, 'CN');
  const years = getPublishedCalendarYears(mkt);
  const clock = getLocalClockParts(now, mkt);
  if (!years.length) {
    return {
      market: mkt,
      lastPublishedYear: null,
      daysRemaining: -1,
      message: `${mkt} 交易日历尚未配置任何已发布年份`,
    };
  }
  const maxYear = years[years.length - 1];
  const endMs = Date.parse(`${maxYear}-12-31T00:00:00Z`);
  const curMs = Date.parse(`${clock.dateStr}T00:00:00Z`);
  const daysRemaining = Math.round((endMs - curMs) / 86400000);
  if (daysRemaining <= warnThresholdDays) {
    return {
      market: mkt,
      lastPublishedYear: maxYear,
      daysRemaining,
      message:
        daysRemaining < 0
          ? `${mkt} 法定休市日历已过期（仅覆盖至 ${maxYear} 年），请尽快补充 ${clock.year} 年休市安排`
          : `${mkt} 法定休市日历仅覆盖至 ${maxYear}-12-31（剩余 ${daysRemaining} 天），请提前补充 ${maxYear + 1} 年休市安排`,
    };
  }
  return null;
}

module.exports = {
  // Backwards-compatible exports
  equitySession,
  marketForSymbol,
  // Phase 0.3 classified calendar exports
  MARKET_TIMEZONES,
  MARKET_SESSIONS,
  HALF_DAY_SESSIONS,
  NON_SETTLEMENT_TRADING_DAYS,
  SETTLEMENT_CYCLES,
  getPublishedCalendarYears,
  getCalendarExpiryWarning,
  getLocalClockParts,
  isMarketTradingDay,
  evaluateMarketSession,
  getPreviousTradingDay,
  getNextTradingDay,
  getTradingPeriodEndDate,
  buildTaskDedupeKey,
};
