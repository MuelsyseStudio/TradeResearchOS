import { useEffect, useState } from 'react';
import { api } from '../api';
import { useI18n } from '../i18n';
import type { PostCloseProgress } from '../types';

export function PostCloseStatus({ workspaceId, isActive = true }: { workspaceId: string; isActive?: boolean }) {
  const { t } = useI18n();
  const [data, setData] = useState<PostCloseProgress | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!isActive) return;
    let active = true;
    let busy = false;
    const refresh = async () => {
      if (document.hidden || busy) return;
      busy = true;
      try {
        const next = await api.getPostCloseProgress();
        if (active && next.workspaceId === workspaceId) {
          setData(next);
          setFailed(false);
        }
      } catch { if (active) setFailed(true); }
      finally { busy = false; }
    };
    void refresh();
    const timer = window.setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', refresh);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [workspaceId, isActive]);
  if (failed) return <span>{t('盘后登记状态读取失败', 'Post-close records unavailable')}</span>;
  if (!data?.connected) return null;
  const stages: Record<string, string> = { '休市': 'Market closed', '已完成': 'Complete', '全市场行情入库': 'Market data import',
    '政策影子盘登记': 'Policy observation', '行情温度登记': 'Market temperature observation' };
  const closes = data.temperatureClose;
  return <div className="cockpit-meta-strip post-close-status">
    <span>{t('沪深完整行情日', 'CN market data complete through')} <strong>{data.marketDay || '—'}</strong></span>
    <span>{t('前瞻登记完成日', 'Forward observations complete through')} <strong>{data.registrationError ? t('凭证读取失败', 'Evidence unavailable') : data.registrationDay || '—'}</strong></span>
    {closes && data.marketDay === closes.day && <span title={closes.pools.filter(pool => !pool.confirmed).map(pool => pool.name).join('、')}>
      {t('收盘温度归档', 'Temperature closes archived')} <strong>{closes.confirmedCount}/{closes.total}</strong>
    </span>}
    {data.stage && <span>{data.today} · {t(data.stage, stages[data.stage] || data.stage)}{data.issue && ' · ' + data.issue}</span>}
    {data.nextSlot && <span>{t('下次计划检查', 'Next scheduled check')} {data.nextSlot.slice(11, 16)} (UTC+8)</span>}
    {data.lastCheck && <time dateTime={data.lastCheck}>{t('最近检查', 'Last check')} {data.lastCheck.slice(0, 16).replace('T', ' ')}</time>}
  </div>;
}
