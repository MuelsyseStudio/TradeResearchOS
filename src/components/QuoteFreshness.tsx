import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { MarketTempMarket, MarketTempQuoteMeta } from '../types';
import { formatQuoteTime, quoteFreshness } from '../utils/quoteFreshness';

const Clock = createContext<number | null>(null);

export function QuoteClock({ children, active }: { children: ReactNode; active: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    const tick = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      setNow(Date.now());
    };
    tick();
    const timer = window.setInterval(tick, 15000);
    document.addEventListener('visibilitychange', tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [active]);
  return <Clock.Provider value={now}>{children}</Clock.Provider>;
}

export function QuoteFreshness({ market, date, meta, historical = false, replay = false, tf = 'day' }: {
  market: MarketTempMarket; date?: string | null; meta?: MarketTempQuoteMeta | null;
  historical?: boolean; replay?: boolean; tf?: 'day' | 'week';
}) {
  const now = useContext(Clock) ?? Date.now();
  const { status, note } = quoteFreshness(market, date, meta, historical, tf, now);
  const updated = formatQuoteTime(meta?.barFetchedAt);
  const quoteTime = !historical && formatQuoteTime(meta?.barVerifiedQuoteAt);
  return (
    <span style={{ display: 'inline-flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '2px 6px', fontSize: 10, lineHeight: 1.45 }}>
      <span className="badge" title="标明计算升降温所用行情的收盘状态。采集时间记录工作台读取这批行情的时刻。"
        style={{ color: status === '收盘确认' ? 'var(--teal)' : 'var(--amber)', fontSize: 10 }}>{status}</span>
      {(note || replay) && <strong>{replay ? '历史截面' : note}</strong>}
      <span style={{ color: 'var(--text-muted)' }}>
        {tf === 'week' ? '周K日期' : '行情日期'} {date || '—'} · {historical ? '序列采集' : '行情采集更新'} {updated ? updated + ' 北京时间' : '时间未提供'}
        {quoteTime && <> · 收盘报价 {quoteTime} 北京时间</>}
      </span>
    </span>
  );
}
