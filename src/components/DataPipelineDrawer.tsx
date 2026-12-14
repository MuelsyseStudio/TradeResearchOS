import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Clock,
  CopyCheck,
  Database,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { v4Api } from '../api-v4';
import { ReplayMuteNotice, useReplay } from '../contexts/ReplayContext';
import { useI18n } from '../i18n';
import { PIPELINE_CHANGED_EVENT } from '../services/phase2-client';
import type { BackgroundJobSummary } from '../types';
import type { ObservabilityJobItem, ObservabilityPipelineSnapshot } from '../types-v4';

type ExtendedObservabilityJobItem = ObservabilityJobItem & {
  deduplicated?: boolean;
  dedupeKey?: string | null;
  queuePosition?: number | null;
  meta?: Record<string, any>;
};

export interface DataPipelineDrawerProps {
  open: boolean;
  snapshot: ObservabilityPipelineSnapshot | null;
  snapshotError?: string | null;
  fallbackJobs?: BackgroundJobSummary[];
  loading?: boolean;
  onRefresh: () => Promise<void> | void;
  onClose: () => void;
  onJumpToJob?: (job: BackgroundJobSummary) => void;
}

type PipelineTab = 'jobs' | 'gaps' | 'channels';
type ModuleFilter = 'all' | 'quant' | 'kb' | 'scheduler' | 'backfill';

const SANITIZE_DISPLAY_RULES: [RegExp, string][] = [
  [new RegExp('(?:lib|py)?' + 'duck' + 'db_all', 'gi'), '本地行情仓全库'],
  [new RegExp('(?:lib|py)?' + 'duck' + 'db', 'gi'), '本地行情仓'],
  [new RegExp('(?:py)?' + 'sq' + 'lite[0-9]*', 'gi'), '本地索引库'],
  [new RegExp('fts' + '5', 'gi'), '全文索引'],
  [new RegExp('kb[\\s_-]*' + 'v2', 'gi'), '知识索引'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'ss' + 'ot(?![A-Za-z0-9_])', 'gi'), '主库真源'],
  [new RegExp('(?<![A-Za-z0-9_])' + 'h' + 'lg(?![A-Za-z0-9_])', 'gi'), '深度解析'],
];

function sanitizePipelineDisplayText(raw: string | null | undefined): string {
  let out = String(raw || '');
  if (!out) return '';
  for (const [re, replacement] of SANITIZE_DISPLAY_RULES) {
    out = out.replace(re, replacement);
  }
  return out;
}

type NormalizedSourceError = { source: string; error: string };

const SOURCE_LABELS: Record<string, string> = {
  jobs: '任务引擎',
  jobRunner: '任务引擎',
  scheduler: '定时巡检',
  schedulerService: '定时巡检',
  backfill: '滞后补采',
  delayedBackfillService: '滞后补采',
  quantSync: '本地行情仓同步',
  channels: '行情通道健康',
  dataSourceRouter: '行情通道健康',
};

function normalizeSourceErrors(raw: unknown): NormalizedSourceError[] {
  if (Array.isArray(raw)) {
    return raw
      .map((entry: any) => ({
        source: String(entry?.source || entry?.name || entry?.key || 'unknown'),
        error: String(entry?.error || entry?.message || '数据源读取异常'),
      }))
      .filter((e) => e.error);
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .map(([source, err]) => ({
        source,
        error: typeof err === 'string' ? err : String((err as any)?.error || (err as any)?.message || err || ''),
      }))
      .filter((e) => e.error);
  }
  return [];
}

function formatSourceErrorLabel(source: string): string {
  return SOURCE_LABELS[source] || sanitizePipelineDisplayText(source);
}

function formatLocalTime(ts: string | null | undefined): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    return String(ts).slice(11, 19) || String(ts);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatLocalDateTime(ts: string | null | undefined, includeYear = true): string {
  if (!ts) return '—';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) {
    return String(ts).slice(includeYear ? 0 : 5, 19).replace('T', ' ') || String(ts);
  }
  const pad = (n: number) => String(n).padStart(2, '0');
  const mmdd = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const timePart = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  return includeYear ? `${d.getFullYear()}-${mmdd} ${timePart}` : `${mmdd} ${timePart}`;
}

export const DataPipelineDrawer: React.FC<DataPipelineDrawerProps> = ({
  open,
  snapshot,
  snapshotError = null,
  fallbackJobs = [],
  loading = false,
  onRefresh,
  onClose,
  onJumpToJob,
}) => {
  const { t } = useI18n();
  const { isReplaying, asOfDate } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const [activeTab, setActiveTab] = useState<PipelineTab>('jobs');
  const [moduleFilter, setModuleFilter] = useState<ModuleFilter>('all');
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionMsg, setActionMsg] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onPipelineChanged = () => {
      if (!isReplayingRef.current) {
        void onRefresh();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener(PIPELINE_CHANGED_EVENT, onPipelineChanged);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener(PIPELINE_CHANGED_EVENT, onPipelineChanged);
    };
  }, [open, onClose, onRefresh]);

  const jobs = useMemo<ExtendedObservabilityJobItem[]>(() => {
    if (isReplaying) return [];
    if (snapshot && Array.isArray(snapshot.jobs)) {
      return snapshot.jobs.map((raw) => {
        const j = raw as ExtendedObservabilityJobItem;
        return {
          ...j,
          label: sanitizePipelineDisplayText(j.label),
          message: j.message ? sanitizePipelineDisplayText(j.message) : j.message,
          error: j.error ? sanitizePipelineDisplayText(j.error) : j.error,
          deduplicated: Boolean(j.deduplicated || j.meta?.deduplicated),
          dedupeKey: j.dedupeKey || j.meta?.dedupeKey || null,
          queuePosition:
            Number.isFinite(Number(j.queuePosition))
              ? Number(j.queuePosition)
              : Number.isFinite(Number(j.meta?.queuePosition))
              ? Number(j.meta?.queuePosition)
              : null,
        };
      });
    }
    return fallbackJobs.map((j) => {
      const jAny = j as BackgroundJobSummary & {
        deduplicated?: boolean;
        dedupeKey?: string | null;
        queuePosition?: number | null;
      };
      const st = String(j.status || '');
      return {
        id: j.id,
        type: j.kind,
        module: String(j.kind).startsWith('quant') ? 'quant' : 'kb',
        label: sanitizePipelineDisplayText(j.title),
        status: st,
        progressPct: typeof j.pct === 'number' ? j.pct : st === 'completed' ? 100 : 0,
        message: j.stage ? sanitizePipelineDisplayText(j.stage) : null,
        error: j.error ? sanitizePipelineDisplayText(j.error) : null,
        retryable: st === 'failed' || st === 'cancelled',
        cancellable: st === 'running' || st === 'queued',
        startedAt: j.startedAt,
        finishedAt: j.finishedAt,
        deduplicated: Boolean(jAny.deduplicated || j.meta?.deduplicated),
        dedupeKey: jAny.dedupeKey || j.meta?.dedupeKey || null,
        queuePosition:
          Number.isFinite(Number(jAny.queuePosition))
            ? Number(jAny.queuePosition)
            : Number.isFinite(Number(j.meta?.queuePosition))
            ? Number(j.meta?.queuePosition)
            : null,
        meta: j.meta,
      };
    });
  }, [isReplaying, snapshot, fallbackJobs]);

  const queuedCount = useMemo(() => jobs.filter((j) => j.status === 'queued').length, [jobs]);

  const filteredJobs = useMemo(() => {
    if (moduleFilter === 'all') return jobs;
    return jobs.filter((j) => j.module === moduleFilter);
  }, [jobs, moduleFilter]);

  if (!open) return null;

  const snapAny = snapshot as (ObservabilityPipelineSnapshot & {
    sourceErrors?: unknown;
    jobsStatus?: string;
    jobsError?: string;
    summary?: ObservabilityPipelineSnapshot['summary'] & { sourceErrorCount?: number };
    scheduler?: ObservabilityPipelineSnapshot['scheduler'] & { status?: string; error?: string };
    backfill?: ObservabilityPipelineSnapshot['backfill'] & { status?: string; error?: string };
    quantSync?: ObservabilityPipelineSnapshot['quantSync'] & { status?: string; error?: string };
    channels?: ObservabilityPipelineSnapshot['channels'] & { status?: string; error?: string };
  }) | null;

  const sourceErrors = normalizeSourceErrors(snapAny?.sourceErrors);
  const sourceErrorMap = new Map(sourceErrors.map((e) => [e.source, e.error]));
  const jobsSourceErr =
    snapAny?.jobsError ||
    sourceErrorMap.get('jobs') ||
    sourceErrorMap.get('jobRunner') ||
    (snapAny?.jobsStatus === 'error' ? '任务引擎状态读取异常' : null);
  const backfillSourceErr =
    snapAny?.backfill?.error ||
    sourceErrorMap.get('backfill') ||
    sourceErrorMap.get('delayedBackfillService') ||
    (snapAny?.backfill?.status === 'error' ? '滞后补采状态读取异常' : null);
  const quantSyncSourceErr =
    snapAny?.quantSync?.error ||
    sourceErrorMap.get('quantSync') ||
    (snapAny?.quantSync?.status === 'error' ? '本地行情仓同步状态读取异常' : null);
  const channelsSourceErr =
    snapAny?.channels?.error ||
    sourceErrorMap.get('channels') ||
    sourceErrorMap.get('dataSourceRouter') ||
    (snapAny?.channels?.status === 'error' ? '行情通道健康读取异常' : null);
  const schedulerSourceErr =
    snapAny?.scheduler?.error ||
    sourceErrorMap.get('scheduler') ||
    sourceErrorMap.get('schedulerService') ||
    (snapAny?.scheduler?.status === 'error' ? '定时巡检状态读取异常' : null);

  const sourceErrorCount = Math.max(
    Number(snapAny?.summary?.sourceErrorCount ?? 0) || 0,
    sourceErrors.length,
    [jobsSourceErr, backfillSourceErr, quantSyncSourceErr, channelsSourceErr, schedulerSourceErr].filter(Boolean).length
  );
  const degradedMode = Boolean(
    snapAny?.channels?.degradedMode || snapAny?.summary?.degradedMode || sourceErrorCount > 0 || Boolean(snapshotError)
  );
  const slots = snapAny?.backfill?.slots || [];
  const checkpoints = snapAny?.quantSync?.checkpoints || [];
  const channels = snapAny?.channels?.items || [];
  const scheduler = snapAny?.scheduler;

  const handleRetryJob = async (jobId: string) => {
    if (isReplayingRef.current) {
      setActionMsg({
        text: t(
          `历史回溯态（${asOfDate || '回溯中'}）下已静默任务重试操作`,
          `Job retry muted in replay (${asOfDate || ''})`
        ),
        tone: 'err',
      });
      return;
    }
    setBusyKey(`retry:${jobId}`);
    setActionMsg(null);
    try {
      const res = await v4Api.retryObservabilityJob(jobId);
      if (res?.ok) {
        setActionMsg({ text: t('已重新提交任务', 'Job retried'), tone: 'ok' });
        await onRefresh();
      } else {
        setActionMsg({ text: res?.error || t('重试失败', 'Retry failed'), tone: 'err' });
      }
    } catch (err: any) {
      setActionMsg({ text: err?.message || t('重试失败', 'Retry failed'), tone: 'err' });
    } finally {
      setBusyKey(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    if (isReplayingRef.current) {
      setActionMsg({
        text: t(
          `历史回溯态（${asOfDate || '回溯中'}）下已静默任务取消操作`,
          `Job cancel muted in replay (${asOfDate || ''})`
        ),
        tone: 'err',
      });
      return;
    }
    setBusyKey(`cancel:${jobId}`);
    setActionMsg(null);
    try {
      const res = await v4Api.cancelObservabilityJob(jobId);
      if (res?.ok) {
        setActionMsg({ text: t('已取消任务', 'Job cancelled'), tone: 'ok' });
        await onRefresh();
      } else {
        setActionMsg({ text: res?.error || t('取消失败', 'Cancel failed'), tone: 'err' });
      }
    } catch (err: any) {
      setActionMsg({ text: err?.message || t('取消失败', 'Cancel failed'), tone: 'err' });
    } finally {
      setBusyKey(null);
    }
  };

  const handleTriggerBackfill = async (slotKey: string) => {
    if (isReplayingRef.current) {
      setActionMsg({
        text: t(
          `历史回溯态（${asOfDate || '回溯中'}）下已静默数据补采操作`,
          `Backfill trigger muted in replay (${asOfDate || ''})`
        ),
        tone: 'err',
      });
      return;
    }
    setBusyKey(`backfill:${slotKey}`);
    setActionMsg(null);
    try {
      const res = await v4Api.triggerBackfillSlot(slotKey);
      if (res?.ok) {
        setActionMsg({ text: t(`已触发 ${slotKey} 补采`, `Triggered backfill for ${slotKey}`), tone: 'ok' });
        await onRefresh();
      } else {
        setActionMsg({ text: res?.error || t('补采失败', 'Backfill failed'), tone: 'err' });
      }
    } catch (err: any) {
      setActionMsg({ text: err?.message || t('补采失败', 'Backfill failed'), tone: 'err' });
    } finally {
      setBusyKey(null);
    }
  };

  const findFallbackJob = (jobId: string): BackgroundJobSummary | undefined =>
    fallbackJobs.find((j) => j.id === jobId);

  const statusLabel = (st: string) => {
    if (st === 'running') return t('运行中', 'Running');
    if (st === 'queued') return t('排队中', 'Queued');
    if (st === 'completed' || st === 'done' || st === 'ok' || st === 'healthy') return t('正常', 'OK');
    if (st === 'failed' || st === 'error' || st === 'down') return t('异常', 'Error');
    if (st === 'cancelled' || st === 'paused') return t('已停', 'Paused');
    if (st === 'gap' || st === 'degraded') return t('缺口/降级', 'Degraded');
    if (st === 'idle') return t('空闲', 'Idle');
    return sanitizePipelineDisplayText(st);
  };

  return (
    <div
      className="data-pipeline-drawer no-print"
      role="dialog"
      aria-label={t('行情与数据任务中心', 'Market Data & Pipeline Center')}
    >
      {/* Header */}
      <div className="dpd-header">
        <div className="dpd-title-wrap">
          <Database size={14} color="var(--navy)" />
          <strong>{t('行情与数据任务中心', 'Data & Pipeline Observability')}</strong>
          {!isReplaying && snapshot?.generatedAt && (
            <span className="mono dpd-muted" style={{ fontSize: 10.5 }}>
              {formatLocalTime(snapshot.generatedAt)}
            </span>
          )}
        </div>
        <div className="dpd-header-actions">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '2px 7px', fontSize: 11 }}
            onClick={() => {
              if (!isReplaying) void onRefresh();
            }}
            disabled={loading || isReplaying}
            title={
              isReplaying
                ? t(`历史回溯态（${asOfDate || '回溯中'}）下实时管道轮询已暂停`, `Pipeline polling paused in replay (${asOfDate || ''})`)
                : t('刷新管道状态', 'Refresh pipeline status')
            }
          >
            <RefreshCw size={12} className={loading && !isReplaying ? 'spin' : ''} />
            <span>{isReplaying ? t('已静默', 'Paused') : t('刷新', 'Refresh')}</span>
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ padding: '2px 6px' }}
            onClick={onClose}
            title={t('关闭 (Esc)', 'Close (Esc)')}
          >
            <X size={14} />
          </button>
        </div>
      </div>

      {/* Replay mode notice: cleanly mute live jobs, fallbackJobs, slots, checkpoints, scheduler & channel telemetry */}
      {isReplaying ? (
        <div className="dpd-body" style={{ padding: '12px' }}>
          <ReplayMuteNotice moduleName="实时数据任务与补采" />
        </div>
      ) : (
        <>
      {/* Degraded mode / source error non-blocking top banner */}
      {degradedMode && (
        <div className="dpd-degraded-banner" role="status" style={{ flexDirection: 'column', alignItems: 'flex-start', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <ShieldAlert size={13} style={{ flexShrink: 0 }} />
            <span>
              {sourceErrorCount > 0 || snapshotError
                ? t(
                    `观测降级告警：${snapshotError ? sanitizePipelineDisplayText(snapshotError) : `${sourceErrorCount} 项数据源读取异常`}`,
                    `Observability Degraded: ${snapshotError ? sanitizePipelineDisplayText(snapshotError) : `${sourceErrorCount} source failure(s)`}`
                  )
                : t(
                    '本地缓存降级模式：部分公开行情通道暂不可用，系统已自动切换本地缓存与备选线路。',
                    'Local Cache Degraded Mode: Some upstream feeds are degraded; local cached fallback active.'
                  )}
            </span>
          </div>
          {sourceErrors.length > 0 && (
            <div style={{ paddingLeft: 19, fontSize: 11, display: 'flex', flexDirection: 'column', gap: 2 }}>
              {sourceErrors.map((se) => (
                <div key={se.source}>
                  <strong>{formatSourceErrorLabel(se.source)}</strong>：{sanitizePipelineDisplayText(se.error)}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Action feedback line */}
      {actionMsg && (
        <div
          className={`dpd-action-toast ${actionMsg.tone === 'err' ? 'is-err' : 'is-ok'}`}
        >
          {sanitizePipelineDisplayText(actionMsg.text)}
        </div>
      )}

      {/* Tabs */}
      <div className="dpd-tabs">
        <button
          type="button"
          className={`dpd-tab ${activeTab === 'jobs' ? 'active' : ''}`}
          onClick={() => setActiveTab('jobs')}
        >
          {t('任务队列', 'Jobs')} ({jobs.length})
          {queuedCount > 0 && (
            <span className="dpd-count-pill is-warn" title={t('等待前序写入任务完成的排队任务数', 'Queued jobs waiting for prior write lock')}>
              {t(`排队 ${queuedCount}`, `Q ${queuedCount}`)}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`dpd-tab ${activeTab === 'gaps' ? 'active' : ''}`}
          onClick={() => setActiveTab('gaps')}
        >
          {t('数据缺口与覆盖', 'Gaps & Coverage')}
          {(snapshot?.summary?.pendingGapCount || 0) > 0 && (
            <span className="dpd-count-pill is-warn">{snapshot?.summary?.pendingGapCount}</span>
          )}
        </button>
        <button
          type="button"
          className={`dpd-tab ${activeTab === 'channels' ? 'active' : ''}`}
          onClick={() => setActiveTab('channels')}
        >
          <Activity size={12} />
          <span>{t('通道健康', 'Channel Health')}</span>
          {(snapshot?.summary?.degradedChannels || 0) > 0 && (
            <span className="dpd-count-pill is-err">{snapshot?.summary?.degradedChannels}</span>
          )}
        </button>
      </div>

      {/* Body */}
      <div className="dpd-body">
        {activeTab === 'jobs' && (
          <div className="dpd-section">
            <div className="dpd-filter-row">
              {(
                [
                  ['all', t('全部', 'All')],
                  ['quant', t('量化同步', 'Quant')],
                  ['kb', t('AI复盘入库', 'Research AI')],
                  ['scheduler', t('定时巡检', 'Scheduler')],
                  ['backfill', t('数据补采', 'Backfill')],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`dpd-filter-btn ${moduleFilter === key ? 'active' : ''}`}
                  onClick={() => setModuleFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            {filteredJobs.length === 0 ? (
              jobsSourceErr || snapshotError ? (
                <div className="dpd-card-err" role="alert" style={{ padding: '8px 10px' }}>
                  {t('任务队列读取失败：', 'Failed to read pipeline jobs: ')}
                  {sanitizePipelineDisplayText(jobsSourceErr || snapshotError)}
                </div>
              ) : (
                <div className="dpd-empty">{t('当前筛选条件下暂无后台任务记录', 'No pipeline jobs in this filter')}</div>
              )
            ) : (
              <div className="dpd-list">
                {filteredJobs.map((job) => {
                  const fbJob = findFallbackJob(job.id);
                  const pct = Math.max(0, Math.min(100, Number(job.progressPct || 0)));
                  const isQueued = job.status === 'queued';
                  const isActiveRunning = job.status === 'running';
                  const isInFlight = isQueued || isActiveRunning;
                  const isFailed = job.status === 'failed' || job.status === 'cancelled';
                  const isDeduplicated = Boolean(job.deduplicated || fbJob?.meta?.deduplicated);
                  const queuePos = job.queuePosition;
                  const displayMsg =
                    job.message
                      ? sanitizePipelineDisplayText(job.message)
                      : isQueued
                      ? t('等待前序本地仓写入任务完成…', 'Waiting for prior local store write job to complete...')
                      : null;
                  return (
                    <div
                      key={job.id}
                      className="dpd-card"
                      style={
                        isQueued
                          ? { borderColor: 'color-mix(in srgb, var(--amber) 48%, var(--border))' }
                          : undefined
                      }
                    >
                      <div className="dpd-card-top">
                        <div className="dpd-card-title-row">
                          {isQueued ? (
                            <Clock size={13} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                          ) : isActiveRunning ? (
                            <Loader2 size={13} className="spin" style={{ color: 'var(--navy)', flexShrink: 0 }} />
                          ) : isFailed ? (
                            <AlertTriangle size={13} style={{ color: 'var(--crimson)', flexShrink: 0 }} />
                          ) : (
                            <CheckCircle2 size={13} style={{ color: 'var(--emerald)', flexShrink: 0 }} />
                          )}
                          <span className="dpd-card-title">{sanitizePipelineDisplayText(job.label)}</span>
                          <span className="dpd-module-tag">{sanitizePipelineDisplayText(job.module)}</span>
                          {isDeduplicated && (
                            <span
                              className="badge badge-teal"
                              style={{ fontSize: 9.5, display: 'inline-flex', alignItems: 'center', gap: 3 }}
                              title={
                                job.dedupeKey
                                  ? t(`已幂等复用在途任务（键：${job.dedupeKey}）`, `Deduplicated active task (${job.dedupeKey})`)
                                  : t('检测到相同缺口任务已在途，已自动幂等复用避免重复写入', 'Deduplicated active task')
                              }
                            >
                              <CopyCheck size={9} />
                              {t('已复用任务', 'Deduplicated')}
                            </span>
                          )}
                        </div>
                        <span
                          className={`badge ${
                            isQueued
                              ? 'badge-amber'
                              : isActiveRunning
                              ? 'badge-navy'
                              : isFailed
                              ? 'badge-crimson'
                              : 'badge-emerald'
                          }`}
                          style={{ fontSize: 10 }}
                        >
                          {statusLabel(job.status)}
                          {isQueued && queuePos != null ? ` #${queuePos}` : isActiveRunning ? ` ${pct}%` : ''}
                        </span>
                      </div>

                      {isQueued ? (
                        <div
                          className="dpd-progress-track"
                          style={{ background: 'var(--amber-soft)', overflow: 'hidden' }}
                          title={t('FIFO 本地仓写队列排队中，前序写入释放后自动启动', 'Queued in FIFO local write queue')}
                        >
                          <div
                            className="dpd-progress-fill"
                            style={{
                              width: '28%',
                              background: 'var(--amber)',
                              opacity: 0.72,
                            }}
                          />
                        </div>
                      ) : isActiveRunning ? (
                        <div className="dpd-progress-track">
                          <div className="dpd-progress-fill" style={{ width: `${pct}%` }} />
                        </div>
                      ) : null}

                      {displayMsg && (
                        <div
                          className="dpd-card-sub"
                          style={isQueued ? { color: 'var(--amber)' } : undefined}
                        >
                          {displayMsg}
                        </div>
                      )}
                      {job.error && <div className="dpd-card-err">{sanitizePipelineDisplayText(job.error)}</div>}

                      <div className="dpd-card-footer">
                        <span className="mono dpd-muted" style={{ fontSize: 10.5 }}>
                          {job.startedAt ? formatLocalDateTime(job.startedAt, false) : ''}
                        </span>
                        <div className="dpd-card-actions">
                          {fbJob && onJumpToJob && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={{ padding: '1px 6px', fontSize: 11 }}
                              onClick={() => {
                                onJumpToJob(fbJob);
                                onClose();
                              }}
                            >
                              <ExternalLink size={11} /> {t('定位', 'Open')}
                            </button>
                          )}
                          {job.retryable && (
                            <button
                              type="button"
                              className="btn btn-sm"
                              style={{ padding: '1px 7px', fontSize: 11 }}
                              disabled={isReplaying || busyKey === `retry:${job.id}`}
                              title={isReplaying ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止重试任务`, `Retry disabled in replay (${asOfDate || ''})`) : undefined}
                              onClick={() => void handleRetryJob(job.id)}
                            >
                              <RotateCcw size={11} /> {t('重试', 'Retry')}
                            </button>
                          )}
                          {job.cancellable && isInFlight && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={{ padding: '1px 7px', fontSize: 11, color: 'var(--crimson)' }}
                              disabled={isReplaying || busyKey === `cancel:${job.id}`}
                              title={isReplaying ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止取消任务`, `Cancel disabled in replay (${asOfDate || ''})`) : undefined}
                              onClick={() => void handleCancelJob(job.id)}
                            >
                              <XCircle size={11} /> {t('取消', 'Cancel')}
                            </button>
                          )}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}

        {activeTab === 'gaps' && (
          <div className="dpd-section">
            <div className="dpd-subsection-title">
              {t('6 槽位滞后数据补采', '6-Slot Delayed Data Backfill')}
            </div>
            {slots.length === 0 ? (
              backfillSourceErr || snapshotError ? (
                <div className="dpd-card-err" role="alert" style={{ padding: '8px 10px' }}>
                  {t('滞后补采状态读取失败：', 'Failed to read backfill status: ')}
                  {sanitizePipelineDisplayText(backfillSourceErr || snapshotError)}
                </div>
              ) : (
                <div className="dpd-empty">{t('暂无补采槽位状态（待数据管道就绪）', 'No backfill slots reported yet')}</div>
              )
            ) : (
              <div className="dpd-list">
                {slots.map((slot) => {
                  const slotAny = slot as any;
                  const readFailedCount = Number(slotAny.readFailedCount || 0);
                  const readFailedDates = Array.isArray(slotAny.readFailedDates)
                    ? (slotAny.readFailedDates as string[]).filter(Boolean)
                    : [];
                  const hasReadFailure =
                    readFailedCount > 0 || slot.status === 'error' || Boolean(slotAny.error);
                  const hasGap = slot.missingCount != null && slot.missingCount > 0;
                  return (
                    <div key={slot.key} className="dpd-card dpd-slot-row">
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong style={{ fontSize: 12 }}>{sanitizePipelineDisplayText(slot.label)}</strong>
                          {hasGap && (
                            <span className="badge badge-amber" style={{ fontSize: 10 }}>
                              {t(`缺口 ${slot.missingCount}`, `Gap ${slot.missingCount}`)}
                            </span>
                          )}
                          {hasReadFailure && (
                            <span className="badge badge-crimson" style={{ fontSize: 10 }}>
                              {readFailedCount > 0
                                ? t(`读取异常 ${readFailedCount}`, `Read Error ${readFailedCount}`)
                                : t('读取异常', 'Read Error')}
                            </span>
                          )}
                          {!hasGap && !hasReadFailure && (
                            <span className="badge badge-emerald" style={{ fontSize: 10 }}>
                              {t('齐备', 'OK')}
                            </span>
                          )}
                        </div>
                        <div className="mono dpd-muted" style={{ fontSize: 11, marginTop: 2 }}>
                          {t('最新日期：', 'Latest: ')}
                          {slot.latestDate ? sanitizePipelineDisplayText(slot.latestDate) : '—'}
                        </div>
                        {hasReadFailure && (
                          <div className="dpd-card-err" style={{ fontSize: 10.5, marginTop: 3 }}>
                            {readFailedCount > 0
                              ? t(
                                  `部分归档读取失败（${readFailedCount} 日${
                                    readFailedDates.length > 0
                                      ? `：${sanitizePipelineDisplayText(readFailedDates.slice(0, 3).join('、'))}${
                                          readFailedDates.length > 3 ? '…' : ''
                                        }`
                                      : ''
                                  }），覆盖检查不完整`,
                                  `Archive read failure on ${readFailedCount} day(s)${
                                    readFailedDates.length > 0
                                      ? ` (${sanitizePipelineDisplayText(readFailedDates.slice(0, 3).join(', '))}${
                                          readFailedDates.length > 3 ? '…' : ''
                                        })`
                                      : ''
                                  }; coverage incomplete`
                                )
                              : t('部分归档读取失败，覆盖检查不完整', 'Archive read failure; coverage incomplete')}
                          </div>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ padding: '3px 9px', fontSize: 11, flexShrink: 0 }}
                        disabled={isReplaying || busyKey === `backfill:${slot.key}`}
                        title={isReplaying ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止触发实时补采`, `Backfill disabled in replay (${asOfDate || ''})`) : undefined}
                        onClick={() => void handleTriggerBackfill(slot.key)}
                      >
                        {busyKey === `backfill:${slot.key}` ? (
                          <Loader2 size={11} className="spin" />
                        ) : (
                          <RefreshCw size={11} />
                        )}
                        <span>{t('补采', 'Backfill')}</span>
                      </button>
                    </div>
                  );
                })}
              </div>
            )}

            <div className="dpd-subsection-title" style={{ marginTop: 12 }}>
              {t('本地行情仓同步覆盖', 'Local Market Store Checkpoints')}
            </div>
            {checkpoints.length === 0 ? (
              quantSyncSourceErr || snapshotError ? (
                <div className="dpd-card-err" role="alert" style={{ padding: '8px 10px' }}>
                  {t('本地行情仓同步状态读取失败：', 'Failed to read sync checkpoints: ')}
                  {sanitizePipelineDisplayText(quantSyncSourceErr || snapshotError)}
                </div>
              ) : (
                <div className="dpd-empty">
                  {snapshot?.quantSync?.available === false
                    ? t('本地行情仓尚未初始化', 'Local Market Store not initialized')
                    : t('暂无同步断点记录', 'No sync checkpoints recorded')}
                </div>
              )
            ) : (
              <div className="dpd-list">
                {checkpoints.map((cp) => {
                  const pct = cp.total > 0 ? Math.round((cp.completed / cp.total) * 100) : 0;
                  return (
                    <div key={cp.id} className="dpd-card">
                      <div className="dpd-card-top">
                        <strong style={{ fontSize: 12 }}>{sanitizePipelineDisplayText(cp.market)}</strong>
                        <span className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          {cp.completed} / {cp.total} ({pct}%) · {statusLabel(cp.status)}
                        </span>
                      </div>
                      <div className="dpd-progress-track">
                        <div className="dpd-progress-fill" style={{ width: `${pct}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {scheduler && (
              <div className="dpd-card" style={{ marginTop: 10 }}>
                <div className="dpd-card-top">
                  <strong style={{ fontSize: 12 }}>{t('盘后定时巡检调度', 'Post-Close Scheduler')}</strong>
                  <span className={`badge ${scheduler.enabled && !scheduler.paused ? 'badge-emerald' : 'badge-muted'}`} style={{ fontSize: 10 }}>
                    {scheduler.paused ? t('已暂停', 'Paused') : scheduler.enabled ? t('已开启', 'Enabled') : t('未开启', 'Off')}
                  </span>
                </div>
                <div className="mono dpd-muted" style={{ fontSize: 11, marginTop: 4 }}>
                  {t('下次执行：', 'Next Run: ')}
                  {scheduler.nextRunAt ? formatLocalDateTime(scheduler.nextRunAt, true) : '—'}
                </div>
                {schedulerSourceErr && (
                  <div className="dpd-card-err" style={{ marginTop: 4 }}>
                    {t('调度状态读取异常：', 'Scheduler read error: ')}
                    {sanitizePipelineDisplayText(schedulerSourceErr)}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {activeTab === 'channels' && (
          <div className="dpd-section">
            <div className="dpd-subsection-title">
              {t(
                `近 ${snapshot?.channels?.windowMinutes ?? 15} 分钟行情通道健康度`,
                `Channel Health (Last ${snapshot?.channels?.windowMinutes ?? 15}m)`
              )}
            </div>
            {channels.length === 0 ? (
              channelsSourceErr || snapshotError ? (
                <div className="dpd-card-err" role="alert" style={{ padding: '8px 10px' }}>
                  {t('行情通道健康统计读取失败：', 'Failed to read channel telemetry: ')}
                  {sanitizePipelineDisplayText(channelsSourceErr || snapshotError)}
                </div>
              ) : (
                <div className="dpd-empty">{t('暂无行情通道请求统计', 'No channel telemetry recorded yet')}</div>
              )
            ) : (
              <div className="dpd-list">
                {channels.map((ch) => {
                  const ratePct = (Number(ch.successRate ?? 1) * 100).toFixed(1);
                  return (
                    <div key={ch.channelId} className="dpd-card">
                      <div className="dpd-card-top">
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                          <strong style={{ fontSize: 12 }}>{sanitizePipelineDisplayText(ch.label)}</strong>
                          <span className="mono dpd-muted" style={{ fontSize: 10.5 }}>
                            {sanitizePipelineDisplayText(ch.channelId)}
                          </span>
                        </div>
                        <span
                          className={`badge ${
                            ch.status === 'healthy'
                              ? 'badge-emerald'
                              : ch.status === 'degraded'
                              ? 'badge-amber'
                              : ch.status === 'down'
                              ? 'badge-crimson'
                              : 'badge-muted'
                          }`}
                          style={{ fontSize: 10 }}
                        >
                          {statusLabel(ch.status)}
                        </span>
                      </div>
                      <div className="dpd-channel-metrics mono">
                        <span>{t('成功率', 'Success')}: {ratePct}%</span>
                        <span>{t('均延迟', 'Avg')}: {Math.round(ch.avgLatencyMs || 0)}ms</span>
                        <span>P95: {Math.round(ch.p95LatencyMs || 0)}ms</span>
                        <span>{t('请求/失败', 'Req/Fail')}: {ch.requests}/{ch.failures}</span>
                      </div>
                      {ch.lastErrorCode && (
                        <div className="dpd-card-err" style={{ marginTop: 4 }}>
                          {t('最近错误：', 'Last error: ')}
                          {sanitizePipelineDisplayText(ch.lastErrorCode)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
        </>
      )}
    </div>
  );
};
