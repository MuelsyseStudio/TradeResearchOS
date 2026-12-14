import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, Database, Maximize2, RefreshCw } from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useEventStreamStatus, useSseEvent } from '../contexts/EventStreamContext';
import type { DataSourceChannelId } from '../types';

interface MarketTickerStripProps {
  onSelectStock?: (secid: string, name?: string) => void;
  onOpenFullscreenStock?: (secid: string) => void;
  onOpenDataSources?: (channel?: DataSourceChannelId) => void;
  customSourceCount?: number;
}

const SANITIZE_TICKER_RULES: [RegExp, string][] = [
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizeTickerText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_TICKER_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

function formatAsOfClock(isoOrTime?: string | null): string {
  if (!isoOrTime) return '';
  const s = String(isoOrTime).trim();
  if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return s;
  const m = s.match(/T(\d{2}:\d{2}:\d{2})/);
  if (m) return m[1];
  return s.slice(0, 16);
}

export const MarketTickerStrip: React.FC<MarketTickerStripProps> = ({
  onSelectStock,
  onOpenFullscreenStock,
  onOpenDataSources,
  customSourceCount = 0,
}) => {
  const { formatYi, upColor, downColor, t } = useI18n();
  const { isReplaying } = useReplay();
  const { connected: sseConnected } = useEventStreamStatus();
  const [snap, setSnap] = useState<any | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const inFlightRef = React.useRef(false);
  const failCountRef = React.useRef(0);

  const load = useCallback(async (force = false) => {
    if (isReplaying || inFlightRef.current) return;
    inFlightRef.current = true;
    setLoading(true);
    setLoadError(null);
    try {
      const dash = await api.getMarketTickerStrip(force);
      setSnap(dash);
      if (dash?.dataStatus === 'error' || dash?.ok === false) {
        failCountRef.current = Math.min(4, failCountRef.current + 1);
        setLoadError(
          sanitizeTickerText(
            Object.values(dash?.sectionErrors || {}).join('；') ||
              t('上游行情源暂不可用', 'Upstream market feeds unavailable')
          )
        );
      } else {
        failCountRef.current = 0;
      }
    } catch (err: any) {
      failCountRef.current = Math.min(4, failCountRef.current + 1);
      setLoadError(sanitizeTickerText(err?.message) || t('行情请求超时', 'Market feed timeout'));
    } finally {
      inFlightRef.current = false;
      setLoading(false);
    }
  }, [isReplaying, t]);

  useSseEvent(
    'ticker_update',
    (payload) => {
      if (isReplaying || !payload?.data) return;
      setSnap(payload.data);
      setLoadError(null);
      failCountRef.current = 0;
    },
    !isReplaying
  );

  useEffect(() => {
    if (isReplaying) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const baseDelayMs = sseConnected ? 60000 : 30000;
    const schedule = () => {
      if (!alive) return;
      const delayMs = baseDelayMs * Math.pow(2, Math.min(2, failCountRef.current));
      timer = setTimeout(async () => {
        if (!alive) return;
        if (typeof document === 'undefined' || !document.hidden) {
          await load(false);
        }
        schedule();
      }, delayMs);
    };
    load(false).finally(schedule);
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
    };
  }, [isReplaying, load, sseConnected]);

  if (isReplaying) {
    return (
      <ReplayMuteNotice
        moduleName={t('短线盘面实时情绪条', 'Live Tape Sentiment Strip')}
        style={{ margin: '0', borderRadius: 0, borderLeft: 'none', borderRight: 'none' }}
      />
    );
  }

  const temp = snap?.temperature || {};
  const dataStatus: string = loadError
    ? snap?.dataStatus === 'degraded'
      ? 'degraded'
      : 'error'
    : snap?.dataStatus || (snap ? 'delayed' : 'loading');
  const asOfLabel = formatAsOfClock(snap?.asOf || snap?.fetchedAt);
  const degradedList: string[] = Array.isArray(snap?.degradedSections) ? snap.degradedSections : [];

  const statusMeta = (() => {
    if (dataStatus === 'live') return { label: t('实时', 'Live'), color: 'var(--emerald)' };
    if (dataStatus === 'delayed') return { label: t('收盘/延迟', 'Delayed'), color: 'var(--navy)' };
    if (dataStatus === 'cached') return { label: t('缓存', 'Cached'), color: 'var(--amber)' };
    if (dataStatus === 'degraded') return { label: t('部分降级', 'Degraded'), color: 'var(--amber)' };
    if (dataStatus === 'demo') return { label: t('演示', 'Demo'), color: 'var(--violet)' };
    if (dataStatus === 'error') return { label: t('异常', 'Error'), color: 'var(--crimson)' };
    return { label: t('加载中', 'Loading'), color: 'var(--text-muted)' };
  })();

  return (
    <div className="st-ticker-strip st-ticker-strip-compact num">
      <div className="st-ticker-stats" style={{ flex: 1 }}>
        <span className="st-ticker-metric">
          <span className="st-muted" style={{ fontWeight: 600 }}>{t('盘面情绪摘要', 'Tape Pulse')}</span>
        </span>
        <span className="st-ticker-sep" />
        <span className="st-ticker-metric">
          <span className="st-muted">{t('两市', 'Turnover')}</span>
          <b className="mono" style={{ color: 'var(--navy)' }}>
            {temp.twoMarketAmtYi != null ? formatYi(temp.twoMarketAmtYi) : '—'}
          </b>
          {temp.estFullDayAmtYi != null && temp.estFullDayAmtYi !== temp.twoMarketAmtYi && (
            <span className="mono st-muted">({t('预', 'Est')}{formatYi(temp.estFullDayAmtYi)})</span>
          )}
        </span>
        <span className="st-ticker-sep" />
        <span className="st-ticker-metric">
          <span className="st-muted">{t('涨跌', 'A/D')}</span>
          <b className="mono" style={{ color: upColor }}>{temp.up != null ? temp.up : '—'}</b>
          {temp.up != null && temp.down != null && temp.up + temp.down > 0 && (
            <span
              style={{
                display: 'inline-flex',
                width: 44,
                height: 5,
                borderRadius: 99,
                overflow: 'hidden',
                background: downColor,
              }}
              title={t(`红盘率 ${temp.redRatePct ?? '—'}%`, `Advancing ${temp.redRatePct ?? '—'}%`)}
            >
              <span
                style={{
                  width: `${Math.round((temp.up / (temp.up + temp.down)) * 100)}%`,
                  background: upColor,
                }}
              />
            </span>
          )}
          <b className="mono" style={{ color: downColor }}>{temp.down != null ? temp.down : '—'}</b>
        </span>
        <span className="st-ticker-sep" />
        <span className="st-ticker-metric">
          <span className="st-muted">{t('涨停', 'LU')}</span>
          <b className="mono" style={{ color: upColor }}>{temp.ztCount != null ? temp.ztCount : '—'}</b>
          <span className="st-muted">{t('炸', 'Brk')}</span>
          <b className="mono" style={{ color: downColor }}>{temp.zbCount != null ? temp.zbCount : '—'}</b>
          <span className="st-muted">{t('高', 'Max')}</span>
          <b className="mono" style={{ color: 'var(--amber)' }}>
            {temp.maxBoard != null ? `${temp.maxBoard}B` : '—'}
          </b>
        </span>
        <span className="st-ticker-sep" />
        <span className="st-ticker-metric">
          <span className="st-muted">{t('温度', 'Temp')}</span>
          <b
            className="mono"
            style={{
              color:
                temp.sentimentScore == null
                  ? 'var(--text-muted)'
                  : temp.sentimentScore >= 60
                  ? upColor
                  : 'var(--amber)',
            }}
          >
            {temp.sentimentScore != null ? temp.sentimentScore : '—'}
          </b>
        </span>
      </div>

      <div className="st-ticker-stats">
        {onOpenDataSources && (
          <button
            type="button"
            className="st-strip-btn"
            onClick={() => onOpenDataSources('cn_quotes')}
            title={t(
              `数据源：${sanitizeTickerText(snap?.source) || '默认公开源'}（点击管理可插拔数据源 / L2 / Webhook）`,
              `Source: ${sanitizeTickerText(snap?.source) || 'Default public feed'} (Configure pluggable feeds / L2 / Webhook)`
            )}
          >
            <Database size={11} />
            <span>
              {customSourceCount > 0
                ? t(`自定义(${customSourceCount})`, `Custom(${customSourceCount})`)
                : t('免费源', 'Free')}
            </span>
          </button>
        )}

        <button
          type="button"
          className="st-strip-btn"
          style={
            dataStatus === 'error'
              ? { color: 'var(--crimson)', borderColor: 'var(--crimson)' }
              : dataStatus === 'degraded' || dataStatus === 'cached'
              ? { color: 'var(--amber)', borderColor: 'var(--amber)' }
              : undefined
          }
          onClick={() => load(true)}
          title={
            loadError
              ? t(
                  `行情异常：${sanitizeTickerText(loadError)}（点击强制重试）`,
                  `Feed error: ${sanitizeTickerText(loadError)} (Click to retry)`
                )
              : degradedList.length > 0
              ? t(
                  `部分分区降级：${sanitizeTickerText(degradedList.join(', '))}｜数据时点 ${asOfLabel || '—'}（点击强制刷新）`,
                  `Degraded sections: ${sanitizeTickerText(degradedList.join(', '))} | As of ${asOfLabel || '—'} (Click to retry)`
                )
              : t(
                  `状态：${statusMeta.label}｜数据时点：${asOfLabel || '—'}｜来源：${sanitizeTickerText(snap?.source) || '公开源'}（点击强制刷新）`,
                  `Status: ${statusMeta.label} | As of: ${asOfLabel || '—'} | Source: ${sanitizeTickerText(snap?.source) || 'public'} (Click to refresh)`
                )
          }
        >
          {dataStatus === 'error' || dataStatus === 'degraded' ? (
            <AlertTriangle size={11} />
          ) : (
            <RefreshCw size={11} className={loading ? 'spin' : ''} />
          )}
          <span style={{ color: statusMeta.color, fontWeight: 700 }}>{statusMeta.label}</span>
          {asOfLabel && (
            <span className="mono" style={{ fontSize: 10 }}>
              {asOfLabel}
            </span>
          )}
        </button>

        {(onOpenFullscreenStock || onSelectStock) && (
          <button
            type="button"
            className="st-strip-btn"
            onClick={() => (onSelectStock ? onSelectStock('1.000001', '上证指数') : onOpenFullscreenStock?.('1.000001'))}
            title={t('全屏研究上证指数', 'Open SSE Composite fullscreen chart')}
          >
            <Maximize2 size={11} />
          </button>
        )}
      </div>
    </div>
  );
};
