import React, { useEffect, useMemo, useState } from 'react';
import {
  Bell,
  BellOff,
  CheckCheck,
  CheckCircle2,
  ClipboardPlus,
  ExternalLink,
  Loader2,
  Pin,
  PinOff,
  RefreshCw,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { useAlertStream } from '../contexts/AlertStreamContext';
import { StockHoverTrigger } from '../contexts/HoverKlineContext';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import type { EntityRef } from '../types';
import type { AlertTriggerRecord } from '../types-v4';
import type { AttachedAlertEvidence, FullscreenStockOpenOptions } from '../types/phase1-evidence';
import { alertTriggerRecordToEvidence, formatAlertConditionSummary } from '../services/phase1-client';
import { AttachAlertToPlanModal } from './AttachAlertToPlanModal';
import { formatQuotePctCell } from './CustomizableQuoteTable';

type AlertTriggerRecordExtended = AlertTriggerRecord & {
  ruleCondition?: string | null;
  threshold?: number | string | null;
  closePrice?: number | null;
  reason?: string | null;
  note?: string | null;
};

export interface SignalStreamDrawerProps {
  onOpenFullscreenStock?: (
    secidOrQuery: string,
    name?: string,
    options?: FullscreenStockOpenOptions
  ) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onOpenSignalMatrix?: () => void;
}

type SourceFilter = 'all' | 'live' | 'post_close' | 'price_alert';

function formatTimeframeLabel(tf: string): string {
  if (tf === 'day') return '日K';
  if (tf === 'week') return '周K';
  return tf;
}

function formatSourceBadge(source: string): { label: string; tone: 'navy' | 'teal' | 'amber' | 'muted' } {
  if (source === 'live') return { label: '实时信号', tone: 'navy' };
  if (source === 'post_close') return { label: '盘后归档', tone: 'teal' };
  if (source === 'price_alert') return { label: '价格画线', tone: 'amber' };
  if (source === 'technical_rule') return { label: '技术规则', tone: 'amber' };
  if (source === 'anomaly_redline') return { label: '异动红线', tone: 'amber' };
  if (source === 'replay') return { label: '历史回放', tone: 'muted' };
  return { label: source || '信号', tone: 'muted' };
}

function formatTriggerTimestamp(ts: string | null | undefined): string {
  if (!ts) return '—';
  const str = String(ts).trim();
  if (/^\d{4}-\d{2}-\d{2}T/.test(str)) {
    const d = new Date(str);
    if (!Number.isNaN(d.getTime())) {
      const pad = (n: number) => String(n).padStart(2, '0');
      return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    }
  }
  return str.slice(5, 16).replace('T', ' ') || str;
}

function normalizeMethodCardId(raw: string): string {
  return String(raw || '').replace(/^M:/i, '').trim();
}

export const SignalStreamDrawer: React.FC<SignalStreamDrawerProps> = ({
  onOpenFullscreenStock,
  onOpenEntity,
  onOpenSignalMatrix,
}) => {
  const { t } = useI18n();
  const { isReplaying } = useReplay();
  const {
    items,
    total,
    hasMore,
    unreadCount,
    drawerOpen,
    drawerPinned,
    loading,
    loadingMore,
    error,
    prefs,
    permissionState,
    setDrawerOpen,
    setDrawerPinned,
    updatePrefs,
    requestDesktopPermission,
    refreshStream,
    loadMoreStream,
    markRead,
  } = useAlertStream();

  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('all');
  const [unreadOnly, setUnreadOnly] = useState<boolean>(false);
  const [attachModalAlert, setAttachModalAlert] = useState<AttachedAlertEvidence | null>(null);
  const [attachedHypoByAlertId, setAttachedHypoByAlertId] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !drawerPinned && !attachModalAlert) {
        setDrawerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [drawerOpen, drawerPinned, attachModalAlert, setDrawerOpen]);

  const filteredItems = useMemo(() => {
    return items.filter((item) => {
      if (sourceFilter === 'price_alert') {
        if (item.source !== 'price_alert' && item.source !== 'technical_rule' && item.source !== 'anomaly_redline') {
          return false;
        }
      } else if (sourceFilter !== 'all' && item.source !== sourceFilter) {
        return false;
      }
      if (unreadOnly && item.read) return false;
      return true;
    });
  }, [items, sourceFilter, unreadOnly]);

  if (!drawerOpen) return null;

  const handleRowClick = (rec: AlertTriggerRecordExtended) => {
    if (!rec.read) {
      void markRead([rec.id]);
    }
    if (!isReplaying && rec.secid && onOpenFullscreenStock) {
      onOpenFullscreenStock(rec.secid, rec.name, {
        alertContext: alertTriggerRecordToEvidence(rec),
      });
    }
  };

  return (
    <aside
      className="signal-stream-drawer no-print"
      role="dialog"
      aria-label={t('实时预警信号流', 'Signal Alert Stream')}
    >
      {/* Header */}
      <div className="ssd-header">
        <div className="ssd-title-wrap">
          <Bell size={14} color="var(--crimson)" />
          <strong style={{ fontSize: 13 }}>{t('实时预警信号流', 'Signal Alert Stream')}</strong>
          {!isReplaying && unreadCount > 0 && (
            <span className="tsb-dot-pill is-err mono">{unreadCount > 99 ? '99+' : unreadCount}</span>
          )}
        </div>
        <div className="ssd-head-actions">
          <button
            type="button"
            className={`ssd-icon-btn ${drawerPinned ? 'active' : ''}`}
            onClick={() => setDrawerPinned(!drawerPinned)}
            title={drawerPinned ? t('取消固定（允许 Esc 关闭）', 'Unpin drawer') : t('固定抽屉（Esc 不自动关闭）', 'Pin drawer')}
          >
            {drawerPinned ? <Pin size={12} /> : <PinOff size={12} />}
            <span>{drawerPinned ? t('已固定', 'Pinned') : t('固定', 'Pin')}</span>
          </button>
          <button
            type="button"
            className={`ssd-icon-btn ${!prefs.autoOpenDrawerOnTrigger ? 'active' : ''}`}
            onClick={() => updatePrefs({ autoOpenDrawerOnTrigger: !prefs.autoOpenDrawerOnTrigger })}
            title={t('新预警触发时是否自动弹出此抽屉', 'Toggle auto-open on new signal')}
          >
            <span>{prefs.autoOpenDrawerOnTrigger ? t('自动弹', 'Auto') : t('禁自动弹出', 'No Auto')}</span>
          </button>
          <button
            type="button"
            className="ssd-icon-btn"
            onClick={() => void refreshStream()}
            disabled={loading || isReplaying}
            title={t('立即刷新信号流', 'Refresh')}
          >
            {loading ? <Loader2 size={12} className="spin" /> : <RefreshCw size={12} />}
          </button>
          <button
            type="button"
            className="ssd-close-btn"
            onClick={() => setDrawerOpen(false)}
            aria-label={t('关闭信号流抽屉', 'Close signal drawer')}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Preferences & Batch Bar */}
      <div className="ssd-prefs-bar">
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <button
            type="button"
            className={`ssd-chip-btn ${prefs.doNotDisturb ? 'is-warn' : ''}`}
            onClick={() => updatePrefs({ doNotDisturb: !prefs.doNotDisturb })}
            title={t('开启勿扰后暂停桌面通知、提示音与自动弹出', 'Do Not Disturb')}
          >
            {prefs.doNotDisturb ? <BellOff size={11} /> : <Bell size={11} />}
            <span>{prefs.doNotDisturb ? t('勿扰中', 'Quiet On') : t('勿扰', 'Quiet')}</span>
          </button>
          <button
            type="button"
            className={`ssd-chip-btn ${prefs.desktopNotifyEnabled && !prefs.doNotDisturb ? 'active' : ''}`}
            onClick={() => {
              if (permissionState === 'default') {
                void requestDesktopPermission().then((perm) => {
                  if (perm === 'granted') updatePrefs({ desktopNotifyEnabled: true });
                });
              } else {
                updatePrefs({ desktopNotifyEnabled: !prefs.desktopNotifyEnabled });
              }
            }}
            title={
              permissionState === 'denied'
                ? t('浏览器桌面通知权限已被拒绝，请在浏览器地址栏重置权限', 'Notification permission denied in browser')
                : permissionState === 'default'
                ? t('点击申请浏览器桌面通知权限', 'Request browser notification permission')
                : t('开关浏览器桌面通知', 'Toggle desktop notification')
            }
          >
            <span>
              {permissionState === 'default'
                ? t('授权桌面通知', 'Enable Notify')
                : permissionState === 'denied'
                ? t('通知被拒', 'Denied')
                : permissionState === 'unsupported'
                ? t('不支持通知', 'Unsupported')
                : prefs.desktopNotifyEnabled
                ? t('桌面通知开', 'Notify On')
                : t('桌面通知关', 'Notify Off')}
            </span>
          </button>
          <button
            type="button"
            className={`ssd-chip-btn ${prefs.soundEnabled && !prefs.doNotDisturb ? 'active' : ''}`}
            onClick={() => updatePrefs({ soundEnabled: !prefs.soundEnabled })}
            title={t('开关触发提示音', 'Toggle alert chime')}
          >
            {prefs.soundEnabled ? <Volume2 size={11} /> : <VolumeX size={11} />}
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {onOpenSignalMatrix && (
            <button
              type="button"
              className="cockpit-link-btn"
              style={{ fontSize: 11 }}
              onClick={() => {
                onOpenSignalMatrix();
              }}
            >
              {t('配置矩阵', 'Matrix')} <ExternalLink size={10} />
            </button>
          )}
          <button
            type="button"
            className="ssd-chip-btn"
            disabled={isReplaying || unreadCount === 0}
            onClick={() => void markRead()}
            title={t('将全部未读信号标记为已读', 'Mark all read')}
          >
            <CheckCheck size={11} />
            <span>{t('全部已读', 'Mark All')}</span>
          </button>
        </div>
      </div>

      {/* Filter Strip */}
      <div className="ssd-filter-bar">
        <div className="ssd-source-tabs">
          {(
            [
              { id: 'all', label: t('全部', 'All') },
              { id: 'live', label: t('实时信号', 'Live') },
              { id: 'post_close', label: t('盘后归档', 'Post-Close') },
              { id: 'price_alert', label: t('价格画线', 'Price') },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              className={`ssd-filter-btn ${sourceFilter === tab.id ? 'active' : ''}`}
              onClick={() => setSourceFilter(tab.id)}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <label className="ssd-unread-toggle">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(e) => setUnreadOnly(e.target.checked)}
          />
          <span>{t('只看未读', 'Unread')}</span>
        </label>
      </div>

      {/* Body */}
      <div className="ssd-body">
        {isReplaying ? (
          <div style={{ padding: 12 }}>
            <ReplayMuteNotice
              moduleName={t('实时预警信号流', 'Live Signal Stream')}
              reason={t(
                '历史回溯态下实时信号流轮询与桌面提醒已静默。如需验证历史信号触发及次日/次5日表现，请打开「技术流派与预警实验室 → 历史预警回放」。',
                'Live signal stream polling and desktop alerts are muted during replay. Use Signal Replay in Technical Lab.'
              )}
            />
          </div>
        ) : (
          <>
            {error && (
              <div className="ssd-error-banner" role="alert">
                {error}
              </div>
            )}
            {filteredItems.length === 0 ? (
              <div className="ssd-empty">
                {loading
                  ? t('正在加载预警信号流...', 'Loading signal stream...')
                  : t('当前筛选下暂无触发信号记录', 'No matching alert triggers yet')}
              </div>
            ) : (
              <div className="ssd-list">
                {filteredItems.map((rawRec) => {
                  const rec = rawRec as AlertTriggerRecordExtended;
                  const srcMeta = formatSourceBadge(rec.source);
                  const pricePrefix = rec.market === 'US' ? '$' : rec.market === 'HK' ? 'HK$' : '¥';
                  const condSummary = formatAlertConditionSummary({
                    ruleCondition: rec.ruleCondition ?? rec.reason ?? rec.note ?? null,
                    threshold: rec.threshold ?? null,
                  });
                  const attachedHypoId = attachedHypoByAlertId[rec.id];
                  return (
                    <div
                      key={rec.id}
                      className={`ssd-item ${!rec.read ? 'is-unread' : ''}`}
                      onClick={() => handleRowClick(rec)}
                    >
                      <div className="ssd-item-top">
                        <div className="ssd-item-stock">
                          {!rec.read && <span className="ssd-unread-dot" aria-label={t('未读', 'Unread')} />}
                          <StockHoverTrigger
                            secid={rec.secid}
                            code={rec.code}
                            name={rec.name}
                            market={rec.market}
                            price={rec.triggerPrice}
                            changePct={rec.triggerPct}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRowClick(rec);
                            }}
                          >
                            <span style={{ fontWeight: 700, color: 'var(--text)' }}>{rec.name}</span>{' '}
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {rec.code}
                            </span>
                          </StockHoverTrigger>
                        </div>
                        <div className="ssd-item-price mono num">
                          <span>
                            {rec.triggerPrice != null && Number.isFinite(rec.triggerPrice)
                              ? `${pricePrefix}${rec.triggerPrice.toFixed(2)}`
                              : '—'}
                          </span>
                          {formatQuotePctCell(rec.triggerPct, t('触发时涨幅缺失', 'Missing trigger change%'))}
                        </div>
                      </div>

                      <div className="ssd-item-mid">
                        <span className="ssd-signal-name">{rec.signalLabel}</span>
                        <span className="ssd-tag mono">{formatTimeframeLabel(rec.timeframe)}</span>
                        <span className="ssd-tag">
                          {rec.barMode === 'realtime' ? t('实时K', 'Live Bar') : t('收盘K', 'Close Bar')}
                        </span>
                        <span className={`ssd-tag is-${srcMeta.tone}`}>{srcMeta.label}</span>
                      </div>

                      {condSummary && (
                        <div
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            color: 'var(--text-secondary)',
                            marginTop: 3,
                            overflowWrap: 'anywhere',
                          }}
                        >
                          {t('条件：', 'Rule: ')}
                          {condSummary}
                        </div>
                      )}

                      <div className="ssd-item-bottom">
                        <div className="ssd-card-chips" onClick={(e) => e.stopPropagation()}>
                          {(rec.methodCardIds || []).map((rawId) => {
                            const cleanId = normalizeMethodCardId(rawId);
                            if (!cleanId) return null;
                            return (
                              <button
                                key={rawId}
                                type="button"
                                className="ref-chip ref-chip-method"
                                style={{ fontSize: 10.5, padding: '1px 5px' }}
                                onClick={() => onOpenEntity?.({ kind: 'methodology', id: cleanId })}
                                title={t(`打开方法论卡片 ${cleanId}`, `Open methodology card ${cleanId}`)}
                              >
                                M:{cleanId}
                              </button>
                            );
                          })}
                          {attachedHypoId ? (
                            <span
                              className="badge badge-emerald mono"
                              style={{ fontSize: 10, padding: '1px 5px', display: 'inline-flex', alignItems: 'center', gap: 3 }}
                              title={t(`已附入今日预案 ${attachedHypoId}`, `Attached to ${attachedHypoId}`)}
                            >
                              <CheckCircle2 size={10} /> {t('已附预案', 'Attached')} {attachedHypoId}
                            </span>
                          ) : (
                            <button
                              type="button"
                              className="ssd-chip-btn"
                              style={{ fontSize: 10.5, padding: '1px 6px' }}
                              onClick={() => {
                                if (!rec.read) void markRead([rec.id]);
                                setAttachModalAlert(alertTriggerRecordToEvidence(rec));
                              }}
                              title={t('将该预警四时间戳证据附入今日分时预案', 'Attach alert evidence to today plan')}
                            >
                              <ClipboardPlus size={10} />
                              <span>{t('附到今日预案', 'Attach Plan')}</span>
                            </button>
                          )}
                        </div>
                        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {formatTriggerTimestamp(rec.barTime || rec.triggeredAt)}
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            {hasMore && (
              <div style={{ padding: '10px 12px', display: 'flex', justifyContent: 'center' }}>
                <button
                  type="button"
                  className="ssd-chip-btn"
                  disabled={loadingMore || loading}
                  onClick={() => void loadMoreStream()}
                >
                  {loadingMore ? <Loader2 size={12} className="spin" /> : null}
                  <span>
                    {loadingMore
                      ? t('加载中...', 'Loading...')
                      : t(`加载更多历史流水 (${items.length}/${total})`, `Load more (${items.length}/${total})`)}
                  </span>
                </button>
              </div>
            )}
          </>
        )}
      </div>

      <AttachAlertToPlanModal
        open={Boolean(attachModalAlert)}
        alert={attachModalAlert}
        onClose={() => setAttachModalAlert(null)}
        onAttached={(res, attachedAlert) => {
          const hypoId =
            res.hypothesisId ||
            (res.hypothesis && typeof res.hypothesis.hypothesisId === 'string'
              ? res.hypothesis.hypothesisId
              : '已附入');
          setAttachedHypoByAlertId((prev) => ({ ...prev, [attachedAlert.alertId]: hypoId }));
        }}
      />
    </aside>
  );
};
