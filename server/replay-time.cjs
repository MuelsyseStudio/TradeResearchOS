'use strict';

// Shared by the local workbench and Free Core. No market data or provider dependency.
// Match the Python CLI's Shanghai date-only cutoff, retaining microseconds for competing signals.
function parseIntelCutoff(raw) {
  if (typeof raw !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(raw.trim());
  if (!match) return null;
  const [, date, hm, sec, fraction, zone] = match;
  const midnight = Date.parse(date);
  if (date.startsWith('0000') || !Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== date) return null;
  if (hm && (hm.slice(0, 2) > '23' || hm.slice(3) > '59' || (sec && sec > '59'))) return null;
  const micros = hm ? (fraction || '').padEnd(6, '0').slice(0, 6) : '999999';
  const time = hm ? hm + ':' + (sec || '00') : '23:59:59';
  const ms = Date.parse(date + 'T' + time + (zone || '+08:00'));
  if (!Number.isFinite(ms)) return null;
  const day = new Date(ms + 8 * 3600000).toISOString().split('T')[0];
  if (day.length !== 10 || day.startsWith('0000')) return null;
  return {instant: BigInt(ms) * 1000n + BigInt(micros), day};
}

function resolvePacketReplayCutoff(options, packet = null, strictRequest = false) {
  const dates = [options.asOfDate, options.replayAsOfDate];
  if (strictRequest && options.replayActive && !dates.some(v => v != null && v !== '')) {
    return {replay:true, asOfDate:null, cutoff:null};
  }
  // A merged request with an explicitly unresolved cutoff must stay closed.
  if (packet?.replayActive && !(options.replayActive && options.asOfDate === null)) {
    dates.push(packet.asOfDate, packet.replayAsOfDate);
  }
  return resolveReplayDates(dates, options.replayActive === true || Boolean(packet?.replayActive), strictRequest);
}

function resolveReplayDates(dates, active, requireAgreement = false) {
  const cutoffs = dates.filter(v => v != null && v !== '');
  const replay = active || cutoffs.length > 0;
  if (!replay) return {replay: false, asOfDate: null, cutoff: null};
  let asOfDate = null;
  let cutoff = null;
  for (const value of cutoffs) {
    const parsed = parseIntelCutoff(value);
    if (!parsed || (requireAgreement && cutoff && parsed.instant !== cutoff.instant)) {
      return {replay: true, asOfDate: null, cutoff: null};
    }
    if (!cutoff || parsed.instant < cutoff.instant) {
      cutoff = parsed;
      asOfDate = value;
    }
  }
  return {replay: true, asOfDate, cutoff};
}

function visibleByCutoff(cutoff, ...values) {
  const timestamps = values.filter(value => value != null && value !== '');
  return Boolean(cutoff && timestamps.length && timestamps.every(value => {
    const parsed = parseIntelCutoff(value);
    return parsed && parsed.instant <= cutoff.instant;
  }));
}

module.exports = { parseIntelCutoff, resolvePacketReplayCutoff, resolveReplayDates, visibleByCutoff };
