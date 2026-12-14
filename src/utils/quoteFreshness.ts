import type { MarketTempMarket, MarketTempQuoteMeta } from '../types';

const zones = { CN: 'Asia/Shanghai', HK: 'Asia/Hong_Kong', US: 'America/New_York' };
const clocks = Object.fromEntries(Object.entries(zones).map(([market, timeZone]) => [
  market, new Intl.DateTimeFormat('sv-SE', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }),
]));

export function formatQuoteTime(iso?: string | null) {
  const ms = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(ms) ? clocks.CN.format(ms) : null;
}

export function quoteFreshness(market: MarketTempMarket, date: string | null | undefined,
  meta: MarketTempQuoteMeta | null | undefined, historical: boolean, tf: 'day' | 'week', now: number) {
  if (!date || !/^\d{4}-\d\d-\d\d$/.test(date)) return { status: '行情日期待核', note: '' };
  const local = clocks[market].format(now);
  const today = local.slice(0, 10);
  const yesterday = new Date(Date.parse(today + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
  const time = local.slice(11, 16);
  const old = date < today;
  const note = historical ? '历史回放' : old ? (date === yesterday ? '昨日行情 · 非今日信号' : '最近行情 · 非今日信号') : '';
  if (historical || meta?.historicalBarClosed || meta?.barCloseVerified) return { status: '收盘确认', note };
  if (tf === 'week') {
    // A weekly vendor may stamp the bar with Friday even on Monday.
    const weekday = new Date(today + 'T00:00:00Z').getUTCDay();
    const monday = new Date(Date.parse(today + 'T00:00:00Z') - ((weekday + 6) % 7) * 86400000).toISOString().slice(0, 10);
    const friday = new Date(Date.parse(monday + 'T00:00:00Z') + 4 * 86400000).toISOString().slice(0, 10);
    if (date >= monday && date <= friday && weekday >= 1 && weekday <= 5 &&
      (weekday < 5 || time < (market === 'CN' ? '15:00' : '16:00'))) {
      return { status: '本周预估', note: '周线尚未确认' };
    }
    return { status: '收盘待核', note: '周线终值待核' };
  }
  if (old) return { status: '收盘待核', note };
  if (date > today) return { status: '行情日期待核', note: '' };
  if (time < '09:30') return { status: '开盘待核', note: '' };
  if (time < (market === 'CN' ? '15:00' : '16:00')) return { status: '盘中预估', note: '' };
  return { status: '收盘待核', note: '待核对收盘行情' };
}
