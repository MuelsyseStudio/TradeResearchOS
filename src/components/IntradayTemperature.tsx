import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { useI18n } from '../i18n';
import type { IntradayTemperaturePool, IntradayTemperatureSnapshot } from '../types';

const clock = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const time = (stamp?: string | null) => stamp && Number.isFinite(Date.parse(stamp)) ? clock.format(new Date(stamp)) : '—';
const score = (value?: number | null) => value == null ? '—' : value.toFixed(2);

export function useIntradayTemperature(enabled: boolean) {
  const [snapshot, setSnapshot] = useState<IntradayTemperatureSnapshot | null>(null);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(n => n + 1), []);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let busy = false;
    const controller = new AbortController();
    async function read() {
      if (stopped || busy || document.hidden) return;
      busy = true;
      try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
        const value = await api.getIntradayTemperature(signal);
        if (!stopped) { setSnapshot(value); setError(''); }
      } catch {
        if (!stopped) setError('盘中行情连接中断');
      } finally { busy = false; }
    }
    void read();
    const timer = window.setInterval(read, 10_000);
    document.addEventListener('visibilitychange', read);
    return () => {
      stopped = true;
      controller.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', read);
    };
  }, [enabled, revision]);
  const beijingDay = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  const relevant = snapshot?.available === false || snapshot?.day === beijingDay;
  return { snapshot: enabled && relevant ? snapshot : null, error, refresh };
}

export function poolReading(snapshot: IntradayTemperatureSnapshot | null, id: string, error: string): IntradayTemperaturePool {
  const pool = snapshot?.pools[id];
  if (!pool) return {
    status: 'partial', p: null, b: null, f: null, t: null, sourceStart: null, sourceEnd: null, indexAt: null,
    nBreadth: 0, nFlow: 0, members: 0, amountCoverage: null,
    reason: error || snapshot?.reason || (snapshot?.collecting ? '正在采集本轮报价' : '等待当日有效报价'),
  };
  const expired = snapshot?.phase === 'trading' && pool.status === 'live' &&
    (!snapshot.completedAt || Date.now() - Date.parse(snapshot.completedAt) >= 75_000);
  if (!error && !expired) return pool;
  return {
    ...pool, status: 'delayed', p: null, b: null, f: null, t: null, price: null,
    lastValid: pool.t != null && pool.sourceEnd ? { t: pool.t, at: pool.sourceEnd } : pool.lastValid,
    reason: error || '本轮已过期，等待下一批报价',
  };
}

export function intradayLabel(row: IntradayTemperaturePool, phase?: string) {
  if (row.setupRequired === 'missing_python') return '待初始化环境';
  if (row.setupRequired === 'missing_database') return '待同步行情库';
  if (phase === 'closed') return '休市';
  if (phase === 'preopen') return '开盘前';
  return { live: '盘中估算', delayed: '行情延迟', partial: '数据待齐', lunch: '午间休市',
    pending_close: '待收盘核验', confirmed: '收盘确认' }[row.status];
}

export function IntradayReading({ name, row, snapshot, detail = false, previousT }: {
  name: string; row: IntradayTemperaturePool; snapshot: IntradayTemperatureSnapshot | null;
  detail?: boolean; previousT?: { date: string; value: number } | null;
}) {
  const { t, lang } = useI18n();
  const rawLabel = snapshot?.available === false ? '版本未启用' : intradayLabel(row, snapshot?.phase);
  const label = lang === 'en' ? ({
    休市: 'Closed', 开盘前: 'Pre-Open', 盘中估算: 'Intraday Est.', 行情延迟: 'Delayed',
    数据待齐: 'Pending', 午间休市: 'Midday', 待收盘核验: 'Pending Close', 收盘确认: 'Close Confirmed',
    待初始化环境: 'Init Quant Env', 待同步行情库: 'Sync Market DB',
    版本未启用: 'Unavailable in this edition',
  }[rawLabel] || rawLabel) : rawLabel;
  const coverage = (count: number) => row.members > 0 ? count + '/' + row.members : '—';
  const range = row.sourceEnd && row.sourceStart ? time(row.sourceStart) + ' – ' + time(row.sourceEnd) : null;
  const previous = previousT || (row.previous?.t != null ? { date: row.previous.date, value: row.previous.t } : null);
  const weight = row.amountCoverage == null ? '—' : row.amountCoverage < 1 && row.amountCoverage >= 0.99995
    ? '>99.99%' : (100 * row.amountCoverage).toFixed(2) + '%';
  return <div className="mt-live-reading">
    <div className="mt-live-head">
      <strong>{name}</strong><span className="badge">{label}</span>
    </div>
    <div className="mt-live-main"><span>{t('综合温度 T', 'Composite T')}</span><strong className="mono num">{score(row.t)}{row.t != null && '°'}</strong></div>
    <div className="mt-live-scores">
      <span title={t('指数报价时间 ', 'Index quote time ') + time(row.indexAt)}>{t('P 价格', 'P Price')} <b>{score(row.p)}</b></span>
      <span>{t('B 广度', 'B Breadth')} <b>{score(row.b)}</b></span><span>{t('F 成交', 'F Flow')} <b>{score(row.f)}</b></span>
    </div>
    {range && <small>{t(`报价 ${range} 北京时间`, `Quotes ${range} CST`)}</small>}
    <small>B {coverage(row.nBreadth)}　F {coverage(row.nFlow)}</small>
    {row.reason && <small className="mt-live-reason">{row.reason}</small>}
    {row.t == null && row.lastValid && <small>{t('上次有效 T ', 'Last valid T ')}{score(row.lastValid.t)}° · {time(row.lastValid.at)}</small>}
    {detail && <>
      <small>{snapshot?.day}　{t('指数', 'Index')} {row.price == null ? '—' : row.price.toFixed(2)} {t('点', 'pts')} · {time(row.indexAt)}</small>
      <small>{t('成交额覆盖代理', 'Turnover Weight Proxy')} {weight}</small>
      <small>{t('代理按近 20 日成交额估算。P / B / F 权重为 45% / 35% / 20%。', 'Estimated via trailing 20D turnover. Weights: P 45% / B 35% / F 20%.')}</small>
      {previous && <small>{t('最近收盘 T ', 'Last close T ')}{score(previous.value)}° · {previous.date}</small>}
    </>}
  </div>;
}
