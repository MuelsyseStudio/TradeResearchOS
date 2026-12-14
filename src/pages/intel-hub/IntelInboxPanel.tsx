import React from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Layers,
  Loader2,
  MessageSquareText,
  Radio,
  RefreshCw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { getClientWorkspaceRoot } from '../../api';
import { AiProviderPicker } from '../../components/AiProviderPicker';
import { VirtualList } from '../../components/VirtualList';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  AiProvider,
  AiSafeConfig,
  BackgroundJobSummary,
  IntelBatchRecord,
  IntelCandidateItem,
  IntelHubOverviewResponse,
  IntelRawItem,
} from '../../types';
import { buildDailyReviewIntelRef, saveDailyReviewIntelRef, type DailyReviewIntelRef } from '../../utils/dailyReviewIntelStore';
import { toSafeExternalHref } from '../../utils/safeUrl';
import { sanitizeDisplayText } from '../../utils/sanitizeDisplayText';
import {
  getChannelLabel,
  getExtractModeOptions,
  getRouteLabel,
  IS_PERSONAL_COMPANION_ENABLED,
  type ExtractMode,
} from './intelHubHelpers';

export interface IntelInboxPanelProps {
  overview: IntelHubOverviewResponse;
  visibleBatches: IntelBatchRecord[];
  visiblePendingCount: number;
  activeBatch: IntelBatchRecord | null;
  filteredCandidates: IntelCandidateItem[];
  filteredRawItems: IntelRawItem[];
  pendingInBatchCount: number;
  selectedCids: string[];
  onChangeSelectedCids: React.Dispatch<React.SetStateAction<string[]>>;
  showPendingQueue: boolean;
  onSelectBatchId: (id: string) => void;
  onSetCandFilter: (filter: 'all' | 'pending' | 'cognition' | 'methodology') => void;
  candFilter: 'all' | 'pending' | 'cognition' | 'methodology';
  candSearch: string;
  onChangeCandSearch: (val: string) => void;
  onFocusCandidate: (domId: string) => void;
  rawChannelFilter: string;
  onChangeRawChannelFilter: (ch: string) => void;
  showDiscarded: boolean;
  onToggleShowDiscarded: () => void;
  showRawItems: boolean;
  onToggleShowRawItems: () => void;
  batchDismissing: boolean;
  // Pipeline triggers
  lookbackDays: number;
  onChangeLookbackDays: (d: number) => void;
  ignoreWatermarks: boolean;
  onChangeIgnoreWatermarks: (v: boolean) => void;
  syncWechatFirst: boolean;
  onChangeSyncWechatFirst: (v: boolean) => void;
  intelExtractMode: ExtractMode;
  onChangeIntelExtractMode: (m: ExtractMode) => void;
  provider: AiProvider;
  aiConfig: AiSafeConfig | null;
  onChangeProvider: (p: AiProvider) => void;
  onOpenAiSettings: () => void;
  runningJob: BackgroundJobSummary | null;
  activeJobId: string | null;
  onStartPipeline: (runAi: boolean, extraItems?: IntelRawItem[]) => void;
  onSwitchToSources: () => void;
  // Candidate actions
  onCommitCandidate: (batch: IntelBatchRecord, cand: IntelCandidateItem) => void;
  onDismissCandidate: (batch: IntelBatchRecord, cand: IntelCandidateItem) => void;
  onBatchCommitSelected: (batch: IntelBatchRecord) => void;
  onBatchDismissSelected: (batch: IntelBatchRecord) => void;
  onImportToDailyReview?: (ref: DailyReviewIntelRef) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
  // Inline HLG Handoff state
  handoffTaskStateMap: Record<string, any>;
  expandedHandoffKey: string | null;
  onSetExpandedHandoffKey: (key: string | null) => void;
  handoffImportText: string;
  onChangeHandoffImportText: (val: string) => void;
  handoffSelectedBatchId: string;
  onChangeHandoffSelectedBatchId: (val: string) => void;
  handoffImportingKey: string | null;
  handoffCommittedKeys: Record<string, boolean>;
  onImportInlineHandoff: (taskKey: string, taskState: any) => void;
  onCommitInlineHandoffCard: (taskKey: string, targetLibrary: string, card: any, idx: number) => void;
  onCommitInlineHandoffConflict: (taskKey: string, cf: any, idx: number) => void;
  // Replay state
  isReplaying: boolean;
  asOfDate: string | null;
}

export const IntelInboxPanel: React.FC<IntelInboxPanelProps> = ({
  overview,
  visibleBatches,
  visiblePendingCount,
  activeBatch,
  filteredCandidates,
  filteredRawItems,
  pendingInBatchCount,
  selectedCids,
  onChangeSelectedCids,
  showPendingQueue,
  onSelectBatchId,
  onSetCandFilter,
  candFilter,
  candSearch,
  onChangeCandSearch,
  onFocusCandidate,
  rawChannelFilter,
  onChangeRawChannelFilter,
  showDiscarded,
  onToggleShowDiscarded,
  showRawItems,
  onToggleShowRawItems,
  batchDismissing,
  lookbackDays,
  onChangeLookbackDays,
  ignoreWatermarks,
  onChangeIgnoreWatermarks,
  syncWechatFirst,
  onChangeSyncWechatFirst,
  intelExtractMode,
  onChangeIntelExtractMode,
  provider,
  aiConfig,
  onChangeProvider,
  onOpenAiSettings,
  runningJob,
  activeJobId,
  onStartPipeline,
  onSwitchToSources,
  onCommitCandidate,
  onDismissCandidate,
  onBatchCommitSelected,
  onBatchDismissSelected,
  onImportToDailyReview,
  onToast,
  handoffTaskStateMap,
  expandedHandoffKey,
  onSetExpandedHandoffKey,
  handoffImportText,
  onChangeHandoffImportText,
  handoffSelectedBatchId,
  onChangeHandoffSelectedBatchId,
  handoffImportingKey,
  handoffCommittedKeys,
  onImportInlineHandoff,
  onCommitInlineHandoffCard,
  onCommitInlineHandoffConflict,
  isReplaying,
  asOfDate,
}) => {
  const { t } = useI18n();
  const extractOptions = getExtractModeOptions(t);
  const rawChannelKeys = IS_PERSONAL_COMPANION_ENABLED
    ? ['all', 'zsxq', 'wechat', 'xueqiu', 'local_folder', 'public_feed', 'rss', 'manual_url']
    : ['all', 'zsxq', 'xueqiu', 'local_folder', 'public_feed', 'rss', 'manual_url'];

  return (
    <div className="cockpit-stack" style={{ gap: 16 }}>
      {isReplaying && asOfDate && (
        <ReplayMuteNotice
          moduleName={t('多源情报收件箱与实时采集', 'Multi-Source Intel Inbox & Live Ingestion')}
          supportLevel="archived_packet"
          reason={t(
            `历史回溯模式（截面日 ${asOfDate}）：晚于 ${asOfDate} 的情报批次与原始消息已自动截断屏蔽，实时采集与入库入口已静默防前视泄露。`,
            `Historical Replay (As-Of ${asOfDate}): batches and raw items after ${asOfDate} are hidden; live scraping and commit actions are muted to prevent look-ahead leakage.`
          )}
        />
      )}

      {/* Pipeline Trigger Bar + Historical Batches */}
      <section className="cockpit-sheet">
        <div
          style={{
            padding: '10px 16px',
            display: 'flex',
            flexWrap: 'wrap',
            gap: 10,
            alignItems: 'center',
            justifyContent: 'space-between',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, alignItems: 'center' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)' }}>
                {t('回看窗口', 'Lookback')}
              </span>
              <select
                className="input"
                style={{ width: 118, height: 30, padding: '2px 8px', fontSize: 12 }}
                disabled={isReplaying}
                value={lookbackDays}
                onChange={(e) => onChangeLookbackDays(Number(e.target.value))}
              >
                <option value={1}>{t('今日（1天）', 'Today (1d)')}</option>
                <option value={2}>{t('近 2 天', 'Last 2d')}</option>
                <option value={3}>{t('近 3 天', 'Last 3d')}</option>
                <option value={7}>{t('近 7 天', 'Last 7d')}</option>
              </select>
            </div>

            <label style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: isReplaying ? 'not-allowed' : 'pointer', color: 'var(--text-secondary)', opacity: isReplaying ? 0.55 : 1 }}>
              <input
                type="checkbox"
                disabled={isReplaying}
                checked={ignoreWatermarks}
                onChange={(e) => onChangeIgnoreWatermarks(e.target.checked)}
              />
              <span>{t('重扫已读水印', 'Rescan Seen Watermarks')}</span>
            </label>

            {IS_PERSONAL_COMPANION_ENABLED && overview.wechatBridge.connected && (
              <label
                style={{ display: 'flex', alignItems: 'center', gap: 5, fontSize: 12, cursor: isReplaying ? 'not-allowed' : 'pointer', color: 'var(--text-secondary)', opacity: isReplaying ? 0.55 : 1 }}
                title={t(
                  '勾选后先调用本地配套文章清洗工具增量同步再入池；如近期刚批量拉取触发冷却请先不勾选',
                  'Sync local companion article cleaner first before ingestion; uncheck if rate-limited'
                )}
              >
                <input
                  type="checkbox"
                  disabled={isReplaying}
                  checked={syncWechatFirst}
                  onChange={(e) => onChangeSyncWechatFirst(e.target.checked)}
                />
                <span>{t('顺带触发本地配套归档增量同步', 'Sync Local Companion Archive First')}</span>
              </label>
            )}
          </div>

          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <div
              className="cockpit-seg-group"
              style={{ display: 'inline-flex', border: '1px solid var(--border)', borderRadius: 6, overflow: 'hidden', flexWrap: 'wrap', maxWidth: '100%' }}
              title={t('切换提炼模式：轻量快速 / 深度拆解 / 离线分析包', 'Extraction mode: Fast AI / Deep Parse / Offline Pack')}
            >
              {extractOptions.map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  className="cockpit-seg-btn"
                  title={opt.title}
                  disabled={isReplaying}
                  style={
                    intelExtractMode === opt.id
                      ? { background: 'var(--navy-soft)', color: 'var(--navy)', fontWeight: 700, padding: '3px 8px', fontSize: 11.5 }
                      : { padding: '3px 8px', fontSize: 11.5 }
                  }
                  onClick={() => onChangeIntelExtractMode(opt.id)}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            {intelExtractMode !== 'hlg_handoff' && (
              <AiProviderPicker
                value={provider}
                config={aiConfig}
                onChange={onChangeProvider}
                onOpenSettings={onOpenAiSettings}
              />
            )}
            <button
              type="button"
              className="btn btn-sm"
              disabled={Boolean(runningJob || activeJobId) || isReplaying}
              onClick={() => onStartPipeline(false)}
              title={
                isReplaying
                  ? t('历史回溯态下禁止拉取实时原文', 'Live fetching disabled during replay')
                  : t('仅拉取各信源最新原文与情绪词频，不消耗 AI Token', 'Fetch raw feeds & sentiment frequency without consuming AI tokens')
              }
            >
              <RefreshCw size={12} />
              <span>{t('仅拉取原文', 'Fetch Raw Only')}</span>
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={Boolean(runningJob || activeJobId) || isReplaying}
              onClick={() => onStartPipeline(true)}
            >
              <Sparkles size={13} />
              <span>
                {intelExtractMode === 'hlg_deep'
                  ? t('一键采集 + 深度提纯', 'Collect + Deep Parse')
                  : intelExtractMode === 'hlg_handoff'
                  ? t('一键采集 + 导出离线包', 'Collect + Export Pack')
                  : t('一键采集 + AI 双轨提纯', 'Collect + AI Dual-Track')}
              </span>
            </button>
          </div>
        </div>

        {showPendingQueue && (
          <section className="panel-pad" aria-label={t('跨批次待审候选', 'Cross-batch Pending Candidates')}>
            <strong>{t(`全部批次待审候选（${visiblePendingCount}）`, `All Pending Candidates (${visiblePendingCount})`)}</strong>
            <div style={{ maxHeight: 220, overflowY: 'auto' }}>
              {visibleBatches.flatMap((batch) =>
                (batch.candidates || [])
                  .filter((c) => c.status === 'pending')
                  .map((c) => (
                    <button
                      key={batch.id + c.cid}
                      className="cockpit-link-btn"
                      type="button"
                      style={{ display: 'block' }}
                      onClick={() => {
                        onSelectBatchId(batch.id);
                        onSetCandFilter('pending');
                        onFocusCandidate(`intel-candidate-${batch.id}-${c.cid}`);
                      }}
                    >
                      {batch.date} · {c.title}
                    </button>
                  ))
              )}
            </div>
          </section>
        )}

        {/* Historical Batch Selector Strip */}
        {visibleBatches.length > 0 && (
          <div
            style={{
              display: 'flex',
              gap: 5,
              flexWrap: 'wrap',
              alignItems: 'center',
              padding: '7px 16px',
              borderTop: '1px solid var(--border)',
            }}
          >
            <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)', marginRight: 2 }}>
              {t('采集批次：', 'Batches: ')}
            </span>
            {visibleBatches.length > 8 && (
              <select
                className="select"
                aria-label={t('全部采集批次', 'All Ingestion Batches')}
                value={activeBatch?.id || ''}
                onChange={(e) => onSelectBatchId(e.target.value)}
              >
                {visibleBatches.map((batch) => (
                  <option key={batch.id} value={batch.id}>
                    {batch.createdAt} · {(batch.candidates || []).filter((c) => c.status === 'pending').length}{' '}
                    {t('待审', 'pending')}
                  </option>
                ))}
              </select>
            )}
            {visibleBatches.slice(0, 8).map((b) => {
              const pCount = (b.candidates || []).filter((c) => c.status === 'pending').length;
              const active = activeBatch?.id === b.id;
              return (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => onSelectBatchId(b.id)}
                  className="mono"
                  style={{
                    display: 'inline-flex',
                    alignItems: 'center',
                    gap: 5,
                    fontSize: 11,
                    fontVariantNumeric: 'tabular-nums',
                    padding: '3px 8px',
                    borderRadius: 'var(--radius-xs)',
                    border: `1px solid ${active ? 'var(--navy)' : 'var(--border)'}`,
                    background: active ? 'var(--navy-soft)' : 'transparent',
                    color: active ? 'var(--navy)' : 'var(--text-secondary)',
                    fontWeight: active ? 700 : 500,
                    cursor: 'pointer',
                    transition: 'background 0.12s ease',
                  }}
                >
                  <span>{b.createdAt.slice(5, 16).replace('T', ' ')}</span>
                  <span style={{ opacity: 0.78 }}>
                    ({b.stats.totalFetched}
                    {t('条', ' items')}
                    {b.runAi ? t(`/${pCount}待审`, `/${pCount} pending`) : t('·原文', '·raw')})
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {!activeBatch ? (
        <section className="cockpit-sheet" style={{ textAlign: 'center', padding: '44px 24px' }}>
          <Radio size={26} color="var(--navy)" style={{ marginBottom: 10, opacity: 0.85 }} />
          <div style={{ fontSize: 15, fontWeight: 700, marginBottom: 6 }}>
            {isReplaying
              ? t(`截至 ${asOfDate} 暂无归档情报采集批次`, `No archived intel batches on or before ${asOfDate}`)
              : t('尚无情报采集批次', 'No Intel Ingestion Batches Yet')}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', maxWidth: 600, margin: '0 auto 16px', lineHeight: 1.55 }}>
            {isReplaying
              ? t(
                  '历史回溯模式下仅展示截面日及之前的历史批次。请切换回实时模式运行新采集。',
                  'Only batches on or before the replay snapshot date are shown. Exit replay mode to run live ingestion.'
                )
              : t(
                  '已默认开启免配置免费公开源（华尔街见闻 7×24、东方财富要闻/公告、Semiconductor Engineering RSS）。点击下方立即运行首次采集，或在「信源接入与三轨路由」挂载知识星球、本地研报文件夹或自定义 RSS。',
                  'Zero-config public wires and RSS presets are enabled by default. Click below to run your first ingestion or configure custom folders & RSS in Sources.'
                )}
          </div>
          {!isReplaying && (
            <div style={{ display: 'flex', justifyContent: 'center', gap: 10 }}>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => onStartPipeline(true)}>
                <Sparkles size={13} /> {t('立即采集并 AI 提纯', 'Collect & AI Distill Now')}
              </button>
              <button type="button" className="btn btn-sm" onClick={onSwitchToSources}>
                <Radio size={13} /> {t('配置专属信源', 'Configure Sources')}
              </button>
            </div>
          )}
        </section>
      ) : (
        <>
          {/* Unified Flat 6-Column KPI Ledger Band */}
          <section className="cockpit-sheet cockpit-grid-6 cockpit-hairline-grid">
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>{t('本批采集 / 新增', 'Fetched / Fresh')}</div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                {activeBatch.stats.totalFetched}
                <span style={{ fontSize: 12, color: 'var(--emerald)', marginLeft: 5 }}>+{activeBatch.stats.freshCount}</span>
              </div>
            </div>
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                {t('知识星球 / 本地日报', 'ZSXQ / Local Reports')}
              </div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                {activeBatch.stats.byChannel?.zsxq || 0} / {activeBatch.stats.byChannel?.local_folder || 0}
              </div>
            </div>
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                {IS_PERSONAL_COMPANION_ENABLED
                  ? t('本地配套归档文章', 'Companion Archive')
                  : t('雪球 / 单篇快采', 'Xueqiu / URL Fetch')}
              </div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                {IS_PERSONAL_COMPANION_ENABLED
                  ? activeBatch.stats.byChannel?.wechat || 0
                  : (activeBatch.stats.byChannel?.xueqiu || 0) + (activeBatch.stats.byChannel?.manual_url || 0)}
              </div>
            </div>
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>{t('公开电报 / RSS', 'Public Wire / RSS')}</div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                {(activeBatch.stats.byChannel?.public_feed || 0) + (activeBatch.stats.byChannel?.rss || 0)}
              </div>
            </div>
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>{t('行业认知候选', 'Cognition Candidates')}</div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, color: 'var(--navy)', fontVariantNumeric: 'tabular-nums' }}>
                {activeBatch.stats.cognitionCandidateCount}
              </div>
            </div>
            <div style={{ padding: '12px 15px', background: 'var(--bg-elev)' }}>
              <div style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                {t('方法论候选 / 弃废', 'Method / Filtered')}
              </div>
              <div className="mono" style={{ fontSize: 21, fontWeight: 700, marginTop: 4, fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ color: 'var(--emerald)' }}>{activeBatch.stats.methodologyCandidateCount}</span>
                <span style={{ fontSize: 12, color: 'var(--text-muted)', marginLeft: 5 }}>
                  / {t('滤', 'drop')} {activeBatch.stats.discardedCount}
                </span>
              </div>
            </div>
          </section>

          {/* Channel Errors / Warnings */}
          {activeBatch.errors.length > 0 && (
            <section className="cockpit-sheet" style={{ borderColor: 'var(--amber)' }}>
              <div className="cockpit-sheet-head">
                <span className="cockpit-status cockpit-status-amber">
                  <AlertTriangle size={14} />
                  {t(`本次采集通道提示（${activeBatch.errors.length} 条）`, `Channel Warnings (${activeBatch.errors.length})`)}
                </span>
              </div>
              <div>
                {activeBatch.errors.map((e, i) => (
                  <div
                    key={i}
                    className="cockpit-gap-row"
                    style={{ borderBottom: i === activeBatch.errors.length - 1 ? 'none' : '1px solid var(--border)' }}
                  >
                    <span className="cockpit-dot cockpit-dot-amber" style={{ marginTop: 6 }} />
                    <span>{sanitizeDisplayText(e)}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* Track 3: Sentiment & Theme Wind Vane */}
          {activeBatch.sentimentDigest && (
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title">
                    <MessageSquareText size={14} color="var(--navy)" />
                    {t('三轨分流 · 今日情绪与主线风向参考', 'Track 3 · Daily Sentiment & Theme Wind Vane')}
                  </h2>
                  <span className="cockpit-sheet-meta">
                    {t('仅用于日度复盘，不写入方法论库', 'For daily review only; never written to Methodology')}
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    style={{ fontSize: 11.5 }}
                    onClick={() => {
                      const sd = activeBatch.sentimentDigest!;
                      const ref = buildDailyReviewIntelRef({
                        workspaceRoot: getClientWorkspaceRoot(),
                        batchId: activeBatch.id,
                        date: activeBatch.date,
                        hotThemes: sd.hotThemes || [],
                        sourceHighlights: sd.sourceHighlights || [],
                      });
                      saveDailyReviewIntelRef(ref.workspaceRoot, ref.date, ref);
                      if (onImportToDailyReview) {
                        onImportToDailyReview(ref);
                      } else {
                        onToast(
                          t(
                            '已导入今日情报参考材料，请前往「研判与复盘台账 → 录入日度复盘」查看',
                            'Imported daily intel reference. Open Ledger → Daily Review to inspect.'
                          ),
                          'success'
                        );
                      }
                    }}
                    title={t(
                      '直接导入到「录入日度复盘」的当天参考材料区，并自动跳转（AI 生成每日复盘时自动带入）',
                      'Import directly into Daily Review reference materials for this date'
                    )}
                  >
                    <Sparkles size={12} /> {t('导入到每日复盘参考', 'Send to Daily Review')}
                  </button>
                </div>
              </div>

              {activeBatch.sentimentDigest.hotThemes.length > 0 && (
                <div
                  style={{
                    padding: '8px 16px',
                    borderBottom: '1px solid var(--border)',
                    display: 'flex',
                    gap: 6,
                    flexWrap: 'wrap',
                    alignItems: 'center',
                  }}
                >
                  <span style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--text-muted)' }}>
                    {t('高频共识：', 'Hot Consensus: ')}
                  </span>
                  {activeBatch.sentimentDigest.hotThemes.map((ht) => (
                    <span
                      key={ht.kw}
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        fontVariantNumeric: 'tabular-nums',
                        padding: '2px 7px',
                        borderRadius: 'var(--radius-xs)',
                        border: '1px solid var(--border)',
                        color: 'var(--navy)',
                        fontWeight: 600,
                      }}
                    >
                      {ht.kw} ×{ht.hits}
                    </span>
                  ))}
                </div>
              )}

              <div className="cockpit-autofit-grid">
                {activeBatch.sentimentDigest.sourceHighlights.map((h) => (
                  <div
                    key={h.sourceName}
                    style={{
                      padding: '10px 15px',
                      background: 'var(--bg-elev)',
                      fontSize: 12,
                      overflow: 'hidden',
                      overflowWrap: 'anywhere',
                      wordBreak: 'break-word',
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8, marginBottom: 4 }}>
                      <strong style={{ minWidth: 0, lineHeight: 1.35, color: 'var(--text)' }}>{h.sourceName}</strong>
                      <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, flexShrink: 0, whiteSpace: 'nowrap', fontVariantNumeric: 'tabular-nums' }}>
                        {t(`${h.count} 篇/条`, `${h.count} items`)}
                      </span>
                    </div>
                    <div style={{ fontWeight: 600, marginBottom: 4, lineHeight: 1.4, color: 'var(--text)' }}>{h.latestTitle}</div>
                    <div style={{ color: 'var(--text-muted)', fontSize: 11.5, lineHeight: 1.45 }}>
                      {h.excerpt}
                      {h.excerpt ? '...' : ''}
                    </div>
                  </div>
                ))}
              </div>
            </section>
          )}

          {/* AI Candidate Inbox */}
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  <Sparkles size={14} color="var(--navy)" />
                  {t('AI 提纯候选收件箱', 'AI Distilled Candidate Inbox')}
                </h2>
                <span className="cockpit-sheet-meta">
                  {t('确认后走 Diff 确认门与原子快照备份写入三库', 'Commits via Diff Confirmation Gate with atomic backup snapshot')}
                </span>
              </div>

              <div className="cockpit-sheet-right">
                <input
                  className="input"
                  style={{ width: 168, height: 26, fontSize: 11.5, padding: '2px 8px' }}
                  placeholder={t('筛选候选标题 / 来源...', 'Filter title / source...')}
                  value={candSearch}
                  onChange={(e) => onChangeCandSearch(e.target.value)}
                />
                {pendingInBatchCount > 0 && !isReplaying && (
                  <>
                    <button
                      type="button"
                      className="cockpit-util-btn"
                      onClick={() => {
                        const pendingIds = filteredCandidates.filter((c) => c.status === 'pending').map((c) => c.cid);
                        const allSelected = pendingIds.length > 0 && pendingIds.every((id) => selectedCids.includes(id));
                        onChangeSelectedCids(allSelected ? [] : pendingIds);
                      }}
                    >
                      {selectedCids.length > 0
                        ? t(`取消已选 (${selectedCids.length})`, `Clear (${selectedCids.length})`)
                        : t('全选待审', 'Select All Pending')}
                    </button>
                    {selectedCids.length > 0 && (
                      <>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() => onBatchCommitSelected(activeBatch)}
                        >
                          <Layers size={12} />
                          <span>{t(`一键合并 Diff 入库 (${selectedCids.length})`, `Batch Diff Commit (${selectedCids.length})`)}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={batchDismissing}
                          onClick={() => onBatchDismissSelected(activeBatch)}
                        >
                          <XCircle size={12} />
                          <span>{t(`批量忽略 (${selectedCids.length})`, `Dismiss (${selectedCids.length})`)}</span>
                        </button>
                      </>
                    )}
                  </>
                )}

                <div className="cockpit-action-group">
                  {(
                    [
                      ['all', t(`全部 ${activeBatch.candidates.length}`, `All ${activeBatch.candidates.length}`)],
                      ['pending', t(`待审 ${pendingInBatchCount}`, `Pending ${pendingInBatchCount}`)],
                      ['cognition', t(`认知 ${activeBatch.stats.cognitionCandidateCount}`, `Cognition ${activeBatch.stats.cognitionCandidateCount}`)],
                      ['methodology', t(`方法论 ${activeBatch.stats.methodologyCandidateCount}`, `Method ${activeBatch.stats.methodologyCandidateCount}`)],
                    ] as const
                  ).map(([k, label]) => (
                    <button
                      key={k}
                      type="button"
                      className="cockpit-seg-btn"
                      style={candFilter === k ? { background: 'var(--bg-hover)', color: 'var(--navy)', fontWeight: 700 } : undefined}
                      onClick={() => onSetCandFilter(k)}
                    >
                      <span style={{ fontVariantNumeric: 'tabular-nums' }}>{label}</span>
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* AI Track Summaries */}
            {(activeBatch.aiSummaries.cognition || activeBatch.aiSummaries.methodology) && (
              <div
                className={
                  activeBatch.aiSummaries.cognition && activeBatch.aiSummaries.methodology
                    ? 'cockpit-grid-2 cockpit-hairline-grid'
                    : undefined
                }
                style={{ borderBottom: '1px solid var(--border)' }}
              >
                {activeBatch.aiSummaries.cognition && (
                  <div style={{ padding: '10px 16px', background: 'var(--bg-soft)', fontSize: 12.5 }}>
                    <div className="cockpit-status cockpit-status-navy" style={{ marginBottom: 4 }}>
                      <span className="cockpit-dot cockpit-dot-navy" />
                      {t('行业前沿认知库 · AI 提纯总结', 'Industry Cognition · AI Distillation Summary')}
                    </div>
                    <div style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                      {sanitizeDisplayText(activeBatch.aiSummaries.cognition)}
                    </div>
                  </div>
                )}
                {activeBatch.aiSummaries.methodology && (
                  <div style={{ padding: '10px 16px', background: 'var(--bg-soft)', fontSize: 12.5 }}>
                    <div className="cockpit-status cockpit-status-emerald" style={{ marginBottom: 4 }}>
                      <span className="cockpit-dot cockpit-dot-emerald" />
                      {t('方法论卡片库 · AI 提纯总结', 'Methodology Cards · AI Distillation Summary')}
                    </div>
                    <div style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                      {sanitizeDisplayText(activeBatch.aiSummaries.methodology)}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* HLG Offline Handoff Exported Tasks Strip + Inline JSON Import */}
            {Array.isArray((activeBatch.aiMeta as any)?.handoffTasks) &&
              (activeBatch.aiMeta as any).handoffTasks.length > 0 && (
                <div
                  style={{
                    padding: '10px 16px',
                    background: 'var(--bg-soft)',
                    borderBottom: '1px solid var(--border)',
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 700, color: 'var(--amber)', marginBottom: 6 }}>
                    {t(
                      `已导出离线分析包（${(activeBatch.aiMeta as any).handoffTasks.length} 个 · 零 API 成本 · 支持就地回导 JSON）`,
                      `Exported Offline Analysis Packs (${(activeBatch.aiMeta as any).handoffTasks.length} · Zero API Cost · Inline JSON Re-Import)`
                    )}
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {(activeBatch.aiMeta as any).handoffTasks.map((ht: any, hi: number) => {
                      const taskKey = `${activeBatch.id}:${ht.sourceId || hi}:${ht.targetLibrary || 'both'}:${hi}`;
                      const taskState = handoffTaskStateMap[taskKey] || ht;
                      const batches: any[] = Array.isArray(taskState.batches) ? taskState.batches : [];
                      const importedBatchesCount = batches.filter((b: any) => b.imported).length;
                      const isExpanded = expandedHandoffKey === taskKey;
                      const isImporting = handoffImportingKey === taskKey;
                      const selectedBatchObj =
                        batches.find((b: any) => b.batchId === handoffSelectedBatchId) ||
                        batches.find((b: any) => !b.imported) ||
                        batches[0] ||
                        null;
                      const activeTaskFile = (isExpanded && selectedBatchObj?.taskFile) || taskState.taskFile || '';
                      const activeTaskJson =
                        (isExpanded && selectedBatchObj?.taskPreview?.fullPacketJson) ||
                        taskState.taskPreview?.fullPacketJson ||
                        '';
                      return (
                        <div
                          key={taskKey}
                          style={{
                            padding: '8px 10px',
                            borderRadius: 6,
                            border: '1px solid var(--border)',
                            background: 'var(--bg-card)',
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                            <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', wordBreak: 'break-all' }}>
                              [{taskState.targetLibrary || 'both'}] {taskState.sourceId} · {t('阶段', 'Stage')}{' '}
                              <strong style={{ color: taskState.completed ? 'var(--emerald)' : 'var(--amber)' }}>
                                {taskState.completed ? t('已完成编译', 'Compiled') : sanitizeDisplayText(taskState.stage)}
                              </strong>
                              {batches.length > 1 && t(` · 分片 ${importedBatchesCount}/${batches.length}`, ` · Shards ${importedBatchesCount}/${batches.length}`)}
                              {activeTaskFile ? ` → ${sanitizeDisplayText(activeTaskFile)}` : ''}
                            </span>
                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              {activeTaskFile && (
                                <button
                                  type="button"
                                  className="cockpit-util-btn"
                                  onClick={() => {
                                    navigator.clipboard.writeText(activeTaskFile).catch(() => {});
                                    onToast(t('已复制离线分析包路径', 'Copied offline pack path'));
                                  }}
                                >
                                  <Copy size={11} /> {t('复制路径', 'Copy Path')}
                                </button>
                              )}
                              {activeTaskJson && (
                                <button
                                  type="button"
                                  className="cockpit-util-btn"
                                  onClick={() => {
                                    navigator.clipboard.writeText(activeTaskJson).catch(() => {});
                                    onToast(t('已复制离线分析包内容', 'Copied offline pack JSON'));
                                  }}
                                >
                                  <Copy size={11} /> {t('复制任务 JSON', 'Copy Task JSON')}
                                </button>
                              )}
                              {!taskState.completed && !isReplaying && (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  style={{ fontSize: 11, padding: '3px 8px' }}
                                  onClick={() => {
                                    if (isExpanded) {
                                      onSetExpandedHandoffKey(null);
                                    } else {
                                      const firstPending = batches.find((b: any) => !b.imported) || batches[0];
                                      onSetExpandedHandoffKey(taskKey);
                                      onChangeHandoffSelectedBatchId(firstPending?.batchId || taskState.batchId || '');
                                      onChangeHandoffImportText('');
                                    }
                                  }}
                                >
                                  {isExpanded ? t('收起回导面板', 'Close Import') : t('回导 Agent JSON', 'Import Agent JSON')}
                                </button>
                              )}
                            </div>
                          </div>

                          {isExpanded && !taskState.completed && (
                            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--border)' }}>
                              {batches.length > 1 && (
                                <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 8, alignItems: 'center' }}>
                                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                    {t('选择回导分片：', 'Select Shard: ')}
                                  </span>
                                  {batches.map((b: any, bi: number) => {
                                    const isPicked = (handoffSelectedBatchId || selectedBatchObj?.batchId) === b.batchId;
                                    return (
                                      <button
                                        key={b.batchId || bi}
                                        type="button"
                                        className="cockpit-util-btn"
                                        style={{
                                          fontSize: 11,
                                          borderColor: isPicked ? 'var(--navy)' : undefined,
                                          background: b.imported ? 'var(--emerald-soft)' : undefined,
                                          fontWeight: isPicked ? 700 : 400,
                                        }}
                                        onClick={() => onChangeHandoffSelectedBatchId(b.batchId || '')}
                                      >
                                        {b.imported ? '✓ ' : ''}#{bi + 1} {b.batchId || 'batch'} ({b.itemCount ?? '-'}
                                        {t('项', ' items')})
                                      </button>
                                    );
                                  })}
                                </div>
                              )}
                              <textarea
                                rows={5}
                                value={handoffImportText}
                                onChange={(e) => onChangeHandoffImportText(e.target.value)}
                                placeholder={t(
                                  `请在此粘贴外部 Agent 针对阶段 [${sanitizeDisplayText(taskState.stage)}]${handoffSelectedBatchId ? ` 分片 [${handoffSelectedBatchId}]` : ''} 返回的 JSON 内容（仅接受 JSON 文本，不读取本机任意路径）...`,
                                  `Paste JSON returned by external agent for stage [${sanitizeDisplayText(taskState.stage)}]${handoffSelectedBatchId ? ` shard [${handoffSelectedBatchId}]` : ''}...`
                                )}
                                style={{
                                  width: '100%',
                                  fontFamily: 'var(--font-mono, monospace)',
                                  fontSize: 11.5,
                                  padding: 8,
                                  borderRadius: 6,
                                  border: '1px solid var(--border-strong)',
                                  background: 'var(--bg)',
                                  color: 'var(--text)',
                                  resize: 'vertical',
                                }}
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 6 }}>
                                <button
                                  type="button"
                                  className="cockpit-util-btn"
                                  disabled={isImporting}
                                  onClick={() => {
                                    onSetExpandedHandoffKey(null);
                                    onChangeHandoffImportText('');
                                  }}
                                >
                                  {t('取消', 'Cancel')}
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={isImporting || !handoffImportText.trim()}
                                  onClick={() => onImportInlineHandoff(taskKey, taskState)}
                                >
                                  {isImporting ? <Loader2 size={12} className="spin" /> : <CheckCircle2 size={12} />}
                                  <span>{isImporting ? t('校验并推进中...', 'Validating...') : t('校验 JSON 并推进阶段', 'Validate & Advance Stage')}</span>
                                </button>
                              </div>
                            </div>
                          )}

                          {taskState.completed && taskState.result && (
                            <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                              <div style={{ fontSize: 11.5, color: 'var(--emerald)', fontWeight: 600 }}>
                                {t(
                                  `已编译产出：${taskState.result.newCards?.length || 0} 张候选卡 · ${taskState.result.conflicts?.length || 0} 条冲突`,
                                  `Compiled Output: ${taskState.result.newCards?.length || 0} cards · ${taskState.result.conflicts?.length || 0} conflicts`
                                )}
                                {taskState.result.summary ? ` — ${sanitizeDisplayText(taskState.result.summary)}` : ''}
                              </div>
                              {(taskState.result.newCards || []).map((card: any, ci: number) => {
                                const done = Boolean(handoffCommittedKeys[`${taskKey}:card:${ci}`]);
                                return (
                                  <div
                                    key={`hc-${ci}`}
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      gap: 8,
                                      padding: '6px 8px',
                                      borderRadius: 5,
                                      background: 'var(--bg-soft)',
                                    }}
                                  >
                                    <div style={{ minWidth: 0, flex: 1 }}>
                                      <div style={{ fontWeight: 600, fontSize: 12 }}>
                                        {sanitizeDisplayText(card.title || card.topic) || t('未命名候选卡', 'Untitled Candidate')}
                                      </div>
                                      {card.hlgRationale?.mechanism && (
                                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                          {t('机理：', 'Mechanism: ')}
                                          {sanitizeDisplayText(card.hlgRationale.mechanism)}
                                        </div>
                                      )}
                                    </div>
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      disabled={done || isReplaying}
                                      onClick={() => onCommitInlineHandoffCard(taskKey, taskState.targetLibrary || 'cognition', card, ci)}
                                    >
                                      <CheckCircle2 size={11} />
                                      <span>{done ? t('已入库', 'Committed') : t('预览 Diff 并入库', 'Preview Diff & Commit')}</span>
                                    </button>
                                  </div>
                                );
                              })}
                              {(taskState.result.conflicts || []).map((cf: any, ci: number) => {
                                const done = Boolean(handoffCommittedKeys[`${taskKey}:conflict:${ci}`]);
                                return (
                                  <div
                                    key={`hcf-${ci}`}
                                    style={{
                                      display: 'flex',
                                      justifyContent: 'space-between',
                                      alignItems: 'center',
                                      gap: 8,
                                      padding: '6px 8px',
                                      borderRadius: 5,
                                      background: 'var(--bg-soft)',
                                    }}
                                  >
                                    <div style={{ minWidth: 0, flex: 1 }}>
                                      <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--crimson)' }}>
                                        {t('[冲突] ', '[Conflict] ')}
                                        {sanitizeDisplayText(cf.title)}
                                      </div>
                                      <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                        {sanitizeDisplayText(cf.conflictPoint)}
                                      </div>
                                    </div>
                                    <button
                                      type="button"
                                      className="btn btn-primary btn-sm"
                                      disabled={done || isReplaying}
                                      onClick={() => onCommitInlineHandoffConflict(taskKey, cf, ci)}
                                    >
                                      <CheckCircle2 size={11} />
                                      <span>{done ? t('已入库', 'Committed') : t('预览 Diff 并入库', 'Preview Diff & Commit')}</span>
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

            {filteredCandidates.length === 0 ? (
              <div style={{ padding: '26px 16px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12.5 }}>
                {activeBatch.runAi
                  ? t(
                      '本筛选条件下暂无候选卡片（说明本批情报均已被去重过滤，或已处理完毕）。',
                      'No candidate cards under this filter (all items were deduplicated or already processed).'
                    )
                  : t(
                      '当前批次为「仅拉取原文」模式，未消耗 AI Token。可点击上方「一键采集 + AI 双轨提纯」生成结构化候选卡片。',
                      'This batch ran in raw-fetch mode without AI tokens. Click "Collect + AI Dual-Track" above to generate structured candidates.'
                    )}
              </div>
            ) : (
              <VirtualList
                items={filteredCandidates}
                itemHeight={132}
                maxHeight={680}
                threshold={35}
                overscan={5}
                itemKey={(cand) => cand.cid}
                renderItem={(cand, idx) => {
                  const isCog = cand.targetLibrary === 'cognition';
                  const isCommitted = cand.status === 'committed';
                  const isDismissed = cand.status === 'dismissed';
                  const kindLabel =
                    cand.kind === 'new_card'
                      ? t('新建卡片', 'New Card')
                      : cand.kind === 'amendment'
                      ? t('既有卡增订', 'Card Amendment')
                      : t('冲突矩阵候选', 'Conflict Candidate');
                  return (
                    <div
                      id={`intel-candidate-${activeBatch.id}-${cand.cid}`}
                      tabIndex={-1}
                      style={{
                        padding: '13px 16px',
                        borderBottom: idx === filteredCandidates.length - 1 ? 'none' : '1px solid var(--border)',
                        background: isDismissed ? 'var(--bg-soft)' : 'transparent',
                        opacity: isDismissed ? 0.6 : 1,
                        transition: 'background 0.12s ease',
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start', minWidth: 0, flex: '1 1 360px' }}>
                          {!isCommitted && !isDismissed && !isReplaying && (
                            <input
                              type="checkbox"
                              style={{ marginTop: 4 }}
                              checked={selectedCids.includes(cand.cid)}
                              onChange={(e) => {
                                onChangeSelectedCids((prev) =>
                                  e.target.checked ? [...new Set([...prev, cand.cid])] : prev.filter((id) => id !== cand.cid)
                                );
                              }}
                            />
                          )}
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', marginBottom: 4 }}>
                              <span className={`cockpit-status ${isCog ? 'cockpit-status-navy' : 'cockpit-status-emerald'}`} style={{ fontSize: 11.5 }}>
                                <span className={`cockpit-dot ${isCog ? 'cockpit-dot-navy' : 'cockpit-dot-emerald'}`} />
                                {isCog ? t('行业前沿认知库', 'Industry Cognition') : t('方法论卡片库', 'Methodology')}
                              </span>
                              <span className="cockpit-meta-sep" aria-hidden="true" />
                              <span className="mono" style={{ fontSize: 11, fontWeight: 600, color: 'var(--text-secondary)' }}>
                                {kindLabel}
                              </span>
                              {isCommitted && (
                                <>
                                  <span className="cockpit-meta-sep" aria-hidden="true" />
                                  <span className="cockpit-status cockpit-status-emerald" style={{ fontSize: 11.5 }}>
                                    <span className="cockpit-dot cockpit-dot-emerald" />
                                    {t('已通过 Diff 入库', 'Committed via Diff')}
                                  </span>
                                </>
                              )}
                              {isDismissed && (
                                <>
                                  <span className="cockpit-meta-sep" aria-hidden="true" />
                                  <span className="cockpit-status cockpit-status-muted" style={{ fontSize: 11.5 }}>
                                    <span className="cockpit-dot cockpit-dot-muted" />
                                    {t('已忽略', 'Dismissed')}
                                  </span>
                                </>
                              )}
                              {cand.subtitle && (
                                <>
                                  <span className="cockpit-meta-sep" aria-hidden="true" />
                                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{sanitizeDisplayText(cand.subtitle)}</span>
                                </>
                              )}
                            </div>
                            <div style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--text)', lineHeight: 1.4 }}>
                              {sanitizeDisplayText(cand.title)}
                            </div>

                            {/* Structured Payload Preview */}
                            <div
                              style={{
                                marginTop: 7,
                                fontSize: 12.5,
                                lineHeight: 1.55,
                                color: 'var(--text-secondary)',
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 3,
                                overflowWrap: 'anywhere',
                              }}
                            >
                              {cand.kind === 'new_card' && isCog && (
                                <>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('客观事实：', 'Facts: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.facts)}
                                  </div>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('产业含义：', 'Industry Implications: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.industryImplications)}
                                  </div>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('A 股映射：', 'A-Share Mapping: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.aShareMapping)}
                                  </div>
                                  <div style={{ color: 'var(--crimson)' }}>
                                    <strong>{t('失效/更新条件：', 'Invalidation Conditions: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.invalidationConditions)}
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                    {t('来源：', 'Source: ')}
                                    {sanitizeDisplayText(cand.payload.source)}
                                  </div>
                                </>
                              )}
                              {cand.kind === 'new_card' && !isCog && (
                                <>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('核心论断：', 'Core Thesis: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.coreThesis)}
                                  </div>
                                  {cand.payload.logicChain && (
                                    <div>
                                      <strong style={{ color: 'var(--text)' }}>{t('逻辑链条：', 'Logic Chain: ')}</strong>
                                      {sanitizeDisplayText(cand.payload.logicChain)}
                                    </div>
                                  )}
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('适用条件：', 'Applicable Conditions: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.applicableConditions)}
                                  </div>
                                  <div style={{ color: 'var(--crimson)' }}>
                                    <strong>{t('失效信号：', 'Invalidation Signals: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.invalidationSignals)}
                                  </div>
                                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                    {t('来源：', 'Source: ')}
                                    {sanitizeDisplayText(cand.payload.source)}
                                  </div>
                                </>
                              )}
                              {cand.kind === 'amendment' && (
                                <div>
                                  <strong style={{ color: 'var(--text)' }}>
                                    {t(
                                      `增量内容（追加至卡 ${cand.payload.cardId}，不覆盖原文）：`,
                                      `Amendment (appends to card ${cand.payload.cardId}, non-destructive): `
                                    )}
                                  </strong>
                                  {sanitizeDisplayText(cand.payload.content)}
                                </div>
                              )}
                              {cand.kind === 'conflict' && (
                                <>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('冲突点：', 'Conflict Point: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.conflictPoint)}
                                  </div>
                                  <div>
                                    <strong style={{ color: 'var(--text)' }}>{t('折中与硬判别变量：', 'Resolution & Discriminator: ')}</strong>
                                    {sanitizeDisplayText(cand.payload.resolution)}
                                  </div>
                                </>
                              )}
                              {(() => {
                                const rat = (cand as any).hlgRationale || (cand.payload as any)?.hlgRationale;
                                const tags: string[] = (cand as any).hlgConcernTags || [];
                                if (!rat && tags.length === 0) return null;
                                return (
                                  <div
                                    style={{
                                      marginTop: 5,
                                      padding: '6px 9px',
                                      borderRadius: 5,
                                      background: 'var(--bg-soft)',
                                      border: '1px dashed var(--border-strong)',
                                      fontSize: 11.5,
                                    }}
                                  >
                                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center', marginBottom: rat ? 3 : 0 }}>
                                      <span style={{ fontWeight: 700, color: 'var(--navy)' }}>
                                        {t('核心机理与证伪', 'Mechanism & Falsification')}
                                      </span>
                                      {tags.map((tag) => (
                                        <span key={tag} className="badge badge-amber" style={{ fontSize: 10.5 }}>
                                          {sanitizeDisplayText(tag)}
                                        </span>
                                      ))}
                                    </div>
                                    {rat?.mechanism && (
                                      <div>
                                        <strong>{t('机理：', 'Mechanism: ')}</strong>
                                        {sanitizeDisplayText(rat.mechanism)}
                                      </div>
                                    )}
                                    {rat?.preconditions && (
                                      <div>
                                        <strong>{t('前提：', 'Preconditions: ')}</strong>
                                        {sanitizeDisplayText(
                                          Array.isArray(rat.preconditions) ? rat.preconditions.join('；') : rat.preconditions
                                        )}
                                      </div>
                                    )}
                                    {rat?.invalidationTrigger && (
                                      <div style={{ color: 'var(--crimson)' }}>
                                        <strong>{t('失效触发：', 'Invalidation Trigger: ')}</strong>
                                        {sanitizeDisplayText(rat.invalidationTrigger)}
                                      </div>
                                    )}
                                  </div>
                                );
                              })()}
                            </div>
                          </div>
                        </div>

                        {!isCommitted && !isReplaying && (
                          <div style={{ display: 'flex', gap: 6, flexShrink: 0, alignItems: 'center' }}>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => onCommitCandidate(activeBatch, cand)}
                            >
                              <CheckCircle2 size={12} />
                              <span>{t('预览 Diff 并入库', 'Preview Diff & Commit')}</span>
                            </button>
                            <button
                              type="button"
                              className="cockpit-util-btn"
                              onClick={() => onDismissCandidate(activeBatch, cand)}
                            >
                              <XCircle size={12} />
                              <span>{isDismissed ? t('恢复', 'Restore') : t('忽略', 'Dismiss')}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }}
              />
            )}

            {/* Collapsible Discarded Noise List (virtualized) */}
            {activeBatch.discarded.length > 0 && (
              <div style={{ borderTop: '1px solid var(--border)' }}>
                <div style={{ padding: '8px 16px' }}>
                  <button type="button" className="cockpit-link-btn" onClick={onToggleShowDiscarded}>
                    {showDiscarded
                      ? t(
                          `收起 AI 自动拦截的重复/噪音条目（${activeBatch.discarded.length} 条）`,
                          `Hide AI-filtered duplicate/noise items (${activeBatch.discarded.length})`
                        )
                      : t(
                          `展开 AI 自动拦截的重复/噪音条目（${activeBatch.discarded.length} 条）`,
                          `Show AI-filtered duplicate/noise items (${activeBatch.discarded.length})`
                        )}
                  </button>
                </div>
                {showDiscarded && (
                  <VirtualList
                    items={activeBatch.discarded}
                    itemHeight={36}
                    maxHeight={320}
                    threshold={40}
                    overscan={6}
                    style={{ borderTop: '1px solid var(--border)' }}
                    itemKey={(_, i) => i}
                    renderItem={(d, i) => (
                      <div
                        style={{
                          padding: '7px 16px',
                          borderBottom: i === activeBatch.discarded.length - 1 ? 'none' : '1px solid var(--border)',
                          fontSize: 12,
                          color: 'var(--text-muted)',
                        }}
                      >
                        <span className="mono" style={{ marginRight: 6, color: 'var(--text-secondary)' }}>
                          [{d.targetLibrary === 'cognition' ? t('认知', 'Cognition') : t('方法论', 'Method')}]
                        </span>
                        <strong style={{ color: 'var(--text-secondary)' }}>{sanitizeDisplayText(d.item)}</strong> —{' '}
                        {sanitizeDisplayText(d.reason)}
                      </div>
                    )}
                  />
                )}
              </div>
            )}
          </section>

          {/* Raw Fetched Items Stream */}
          <section className="cockpit-sheet">
            <div className="cockpit-sheet-head">
              <button
                type="button"
                className="cockpit-inline-trigger"
                style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}
                onClick={onToggleShowRawItems}
              >
                <span>
                  {showRawItems
                    ? t(`收起本批次采集到的原始情报流（${activeBatch.rawItems.length} 条）`, `Hide Raw Intel Feed (${activeBatch.rawItems.length} items)`)
                    : t(`查看本批次采集到的原始情报流（${activeBatch.rawItems.length} 条）`, `View Raw Intel Feed (${activeBatch.rawItems.length} items)`)}
                </span>
              </button>
              {showRawItems && (
                <div className="cockpit-action-group" style={{ flexWrap: 'wrap', maxWidth: '100%' }}>
                  {rawChannelKeys.map((ch) => (
                    <button
                      key={ch}
                      type="button"
                      className="cockpit-seg-btn"
                      style={
                        rawChannelFilter === ch
                          ? { background: 'var(--bg-hover)', color: 'var(--navy)', fontWeight: 700, fontSize: 11, padding: '4px 8px' }
                          : { fontSize: 11, padding: '4px 8px' }
                      }
                      onClick={() => onChangeRawChannelFilter(ch)}
                    >
                      {ch === 'all' ? t('全部', 'All') : getChannelLabel(ch, t)}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {showRawItems && (
              <VirtualList
                items={filteredRawItems}
                itemHeight={98}
                maxHeight={460}
                threshold={40}
                overscan={6}
                itemKey={(it) => it.itemKey}
                renderItem={(it, idx) => {
                  // S1 XSS Guardrail: strictly validate external hrefs via toSafeExternalHref
                  const safeUrl = toSafeExternalHref(it.url);
                  return (
                    <div
                      style={{
                        padding: '10px 16px',
                        borderBottom: idx === filteredRawItems.length - 1 ? 'none' : '1px solid var(--border)',
                        fontSize: 12,
                      }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          <span className="cockpit-status cockpit-status-navy" style={{ fontSize: 11.5 }}>
                            <span className="cockpit-dot cockpit-dot-navy" />
                            {sanitizeDisplayText(it.sourceName)}
                          </span>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>→ {getRouteLabel(it.route, t)}</span>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                            {t('原文发表', 'Published')} {it.publishedAt || t('未知', 'Unknown')} · {t('首次采集', 'Collected')}{' '}
                            {it.firstCollectedAt || it.collectedAt || t('未知', 'Unknown')}
                            {it.legacyDate && (
                              <span title={t('旧版本未区分发表、修改与采集时间', 'Legacy record did not separate publish/collect timestamps')}>
                                {' '}
                                · {t('历史记录时间', 'Legacy')} {it.legacyDate}
                              </span>
                            )}
                          </span>
                          <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>
                            {t(`${it.wordCount} 字`, `${it.wordCount} chars`)}
                          </span>
                        </div>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          {safeUrl ? (
                            <a
                              href={safeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="cockpit-link-btn"
                              style={{ fontSize: 11.5 }}
                            >
                              <ExternalLink size={11} /> {t('原文', 'Source')}
                            </a>
                          ) : null}
                          <button
                            type="button"
                            className="cockpit-link-btn"
                            style={{ fontSize: 11.5, color: 'var(--navy)' }}
                            disabled={Boolean(runningJob || activeJobId) || isReplaying}
                            onClick={() => onStartPipeline(true, [it])}
                          >
                            <Sparkles size={11} /> {t('单条提纯', 'Distill Item')}
                          </button>
                        </div>
                      </div>
                      <div style={{ fontWeight: 700, fontSize: 13, marginTop: 4, color: 'var(--text)' }}>
                        {sanitizeDisplayText(it.title)}
                      </div>
                      <div style={{ color: 'var(--text-secondary)', marginTop: 3, lineHeight: 1.45 }}>
                        {sanitizeDisplayText(it.excerpt || it.content.slice(0, 220))}
                      </div>
                    </div>
                  );
                }}
              />
            )}
          </section>
        </>
      )}
    </div>
  );
};
