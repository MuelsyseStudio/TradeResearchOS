import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Plus,
  Printer,
  RefreshCw,
  Sliders,
  Thermometer,
} from 'lucide-react';
import { api } from '../api';
import { useReplay, ReplayMuteNotice } from '../contexts/ReplayContext';
import { ModuleHelp } from '../components/ModuleHelp';
import { PostCloseStatus } from '../components/PostCloseStatus';
import { usePaneActive } from '../components/KeepAlivePane';
import { useI18n } from '../i18n';
import type {
  ActiveTab,
  AuditReport,
  EntityRef,
  KbStaleItem,
  MarketTempOverviewResponse,
  MarketTempSubView,
  PreflightReport,
  WorkspaceData,
} from '../types';

type PreflightWithAnchors = PreflightReport & {
  pendingAnchorProposalsCount?: number;
  dueObservationAnchors?: Array<{
    anchorId: string;
    sourceType: string;
    title: string;
    dueDate: string | null;
    urgency: string;
  }>;
  summary: PreflightReport['summary'] & {
    dueAnchorCount?: number;
    soonAnchorCount?: number;
    pendingAnchorProposalsCount?: number;
    staleCognitionCount?: number;
  };
};
import { DEFAULT_DASHBOARD_WIDGETS, type DashboardWidgetId } from '../config/uiCustomization';
import { CardLinkText } from '../components/CardLinkText';
import { ComplianceDisclaimerBanner } from '../components/ComplianceDisclaimerBanner';
import { IS_COMMERCIAL_EDITION } from '../config/edition';
import '../styles/dashboard-terminal.css';

const REPLAY_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const REPLAY_ISO_DATETIME_RE =
  /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|([+-])(\d{2}):?(\d{2}))?)?$/;

function isValidReplayCalendarDate(str: string): boolean {
  if (!REPLAY_ISO_DATE_RE.test(str)) return false;
  const [yStr, mStr, dStr] = str.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return false;
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function normalizeReplayDateStr(val: unknown): string {
  const raw = String(val ?? '').trim().replace(/\//g, '-');
  if (!raw) return '';
  const m = REPLAY_ISO_DATETIME_RE.exec(raw);
  if (!m) return '';
  const [, datePart, hhStr, mmStr, ssStr, tzSign, tzHStr, tzMStr] = m;
  if (!isValidReplayCalendarDate(datePart)) return '';
  if (hhStr !== undefined) {
    const hh = Number(hhStr);
    const mm = Number(mmStr);
    const ss = ssStr !== undefined ? Number(ssStr) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return '';
    if (tzSign !== undefined) {
      const tzH = Number(tzHStr);
      const tzM = Number(tzMStr);
      if (tzH > 14 || tzM > 59 || (tzH === 14 && tzM > 0)) return '';
    }
  }
  return datePart;
}

interface DashboardPageProps {
  workspace: WorkspaceData;
  audit: AuditReport | null;
  isActive?: boolean;
  widgets?: { id: DashboardWidgetId; visible: boolean }[];
  onOpenCustomizeWidgets?: () => void;
  onNavigateTab: (tab: ActiveTab) => void;
  onOpenMarketTemp?: (subView?: MarketTempSubView) => void;
  onOpenAnchorInbox?: () => void;
  onOpenEntity: (ref: EntityRef) => void;
  onQuickCreate: (kind: 'method' | 'cognition' | 'daily' | 'judgment') => void;
}

export const DashboardPage: React.FC<DashboardPageProps> = ({
  workspace,
  audit,
  isActive = true,
  widgets,
  onOpenCustomizeWidgets,
  onNavigateTab,
  onOpenMarketTemp,
  onOpenAnchorInbox,
  onOpenEntity,
  onQuickCreate,
}) => {
  const { t } = useI18n();
  const paneActive = usePaneActive();
  const effectiveActive = isActive && paneActive;
  const effectiveActiveRef = useRef(effectiveActive);
  effectiveActiveRef.current = effectiveActive;
  const { isReplaying, asOfDate } = useReplay();
  const isReplayingRef = useRef(isReplaying);
  isReplayingRef.current = isReplaying;
  const { methodology, cognition, ledger, highFreqCards } = workspace;
  const normalizedCutoff = normalizeReplayDateStr(asOfDate);
  const hasValidReplayCutoff = Boolean(isReplaying && normalizedCutoff && isValidReplayCalendarDate(normalizedCutoff));
  const isAtOrBeforeCutoff = (rawDate: unknown): boolean => {
    if (!isReplaying) return true;
    if (!hasValidReplayCutoff) return false;
    const d = normalizeReplayDateStr(rawDate);
    return Boolean(d && isValidReplayCalendarDate(d) && d <= normalizedCutoff);
  };
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [preflight, setPreflight] = useState<PreflightWithAnchors | null>(null);
  const [loadingPreflight, setLoadingPreflight] = useState(false);

  const openAnchorInbox = () => {
    if (onOpenAnchorInbox) { onOpenAnchorInbox(); return; }
    try {
      sessionStorage.setItem('srw-ledger-open-subview', 'anchors');
    } catch {
      // ignore
    }
    onNavigateTab('ledger');
  };
  const [preflightError, setPreflightError] = useState<string | null>(null);
  const [preflightUpdatedAt, setPreflightUpdatedAt] = useState<string>('');
  const [playbookCount, setPlaybookCount] = useState<number>(0);
  const [marketTempSummary, setMarketTempSummary] = useState<MarketTempOverviewResponse | null>(null);
  const [disclaimerDismissed, setDisclaimerDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('srw-disclaimer-ack-v1') === '1';
    } catch {
      return false;
    }
  });
  const [quickStartDismissed, setQuickStartDismissed] = useState<boolean>(() => {
    try {
      return localStorage.getItem('srw-quickstart-dismissed-v1') === '1';
    } catch {
      return false;
    }
  });

  const preflightRequest = useRef(0);
  const preflightStaleRef = useRef(false);
  const preflightLoadedAtRef = useRef<string | null>(null);
  const preflightWasReplayingRef = useRef(isReplaying);
  const playbooksStaleRef = useRef(false);
  const playbooksLoadedAtRef = useRef<string | null>(null);
  const marketTempStaleRef = useRef(false);
  const marketTempLoadedAtRef = useRef<string | null>(null);
  const marketTempWasReplayingRef = useRef(isReplaying);

  const loadPreflight = async () => {
    if (isReplayingRef.current) {
      preflightRequest.current++;
      setPreflight(null);
      setPreflightError(null);
      setLoadingPreflight(false);
      return;
    }
    const request = ++preflightRequest.current;
    setLoadingPreflight(true);
    setPreflightError(null);
    try {
      const res = await api.getPreflight();
      if (request !== preflightRequest.current || isReplayingRef.current) return;
      setPreflight(res);
      setPreflightUpdatedAt(new Date().toLocaleTimeString('zh-CN', { hour12: false }));
    } catch (err: any) {
      if (request !== preflightRequest.current || isReplayingRef.current) return;
      setPreflight(null);
      setPreflightError(err?.message || t('预检接口响应超时或网络中断', 'Preflight request timed out or network error'));
    } finally {
      if (request === preflightRequest.current) setLoadingPreflight(false);
    }
  };

  useEffect(() => {
    const onAnchorsChanged = () => {
      if (isReplayingRef.current) return;
      if (!effectiveActiveRef.current) {
        preflightStaleRef.current = true;
        return;
      }
      void loadPreflight();
    };
    window.addEventListener('srw-anchors-changed', onAnchorsChanged);
    return () => window.removeEventListener('srw-anchors-changed', onAnchorsChanged);
  }, []);

  useEffect(() => {
    if (isReplaying) {
      preflightWasReplayingRef.current = true;
      preflightRequest.current++;
      setPreflight(null);
      setPreflightError(null);
      setLoadingPreflight(false);
      return;
    }
    const exitedReplay = preflightWasReplayingRef.current;
    preflightWasReplayingRef.current = false;
    const loadedAtChanged =
      preflightLoadedAtRef.current !== null && preflightLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged || exitedReplay) {
        preflightStaleRef.current = true;
      }
      return;
    }
    if (
      preflightLoadedAtRef.current === null ||
      preflightStaleRef.current ||
      loadedAtChanged ||
      exitedReplay
    ) {
      preflightLoadedAtRef.current = workspace.loadedAt;
      preflightStaleRef.current = false;
      void loadPreflight();
    }
    return () => {
      preflightRequest.current++;
    };
  }, [effectiveActive, workspace.loadedAt, isReplaying]);

  useEffect(() => {
    const loadedAtChanged =
      playbooksLoadedAtRef.current !== null && playbooksLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged) {
        playbooksStaleRef.current = true;
      }
      return;
    }
    if (playbooksLoadedAtRef.current === null || playbooksStaleRef.current || loadedAtChanged) {
      playbooksLoadedAtRef.current = workspace.loadedAt;
      playbooksStaleRef.current = false;
      let alive = true;
      api
        .kbPlaybooks()
        .then((res) => {
          if (alive) setPlaybookCount(res?.items?.length || 0);
        })
        .catch(() => {
          if (alive) setPlaybookCount(0);
        });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [effectiveActive, workspace.loadedAt]);

  useEffect(() => {
    if (isReplaying) {
      marketTempWasReplayingRef.current = true;
      setMarketTempSummary(null);
      return;
    }
    const exitedReplay = marketTempWasReplayingRef.current;
    marketTempWasReplayingRef.current = false;
    const loadedAtChanged =
      marketTempLoadedAtRef.current !== null && marketTempLoadedAtRef.current !== workspace.loadedAt;
    if (!effectiveActive) {
      if (loadedAtChanged || exitedReplay) {
        marketTempStaleRef.current = true;
      }
      return;
    }
    if (
      marketTempLoadedAtRef.current === null ||
      marketTempStaleRef.current ||
      loadedAtChanged ||
      exitedReplay
    ) {
      marketTempLoadedAtRef.current = workspace.loadedAt;
      marketTempStaleRef.current = false;
      let alive = true;
      api
        .getMarketTempOverview('CN', '', 30)
        .then((res) => {
          if (!alive || isReplayingRef.current) return;
          if (res?.ok && (res.selectedIndex || res.shortTermSentiment?.available || res.todayPositionSummary)) {
            setMarketTempSummary(res);
          } else {
            setMarketTempSummary(null);
          }
        })
        .catch(() => {
          if (alive) setMarketTempSummary(null);
        });
      return () => {
        alive = false;
      };
    }
    return undefined;
  }, [effectiveActive, workspace.loadedAt, isReplaying]);

  const timeline = isReplaying
    ? (ledger.scoreTimeline || []).filter((pt) => isAtOrBeforeCutoff(pt?.date))
    : ledger.scoreTimeline;
  const pitDailyReviews = isReplaying
    ? (ledger.dailyReviews || []).filter((r) => isAtOrBeforeCutoff(r?.date))
    : ledger.dailyReviews;
  const pitJudgments = isReplaying
    ? (ledger.judgments || []).filter((j) => isAtOrBeforeCutoff(j?.date))
    : ledger.judgments;
  const pitPendingSuggestions = isReplaying
    ? (ledger.pendingSuggestions || []).filter((s) => isAtOrBeforeCutoff(s?.proposedDate))
    : ledger.pendingSuggestions;
  const pitLatestReview =
    pitDailyReviews.length > 0
      ? pitDailyReviews.reduce((best, cur) =>
          normalizeReplayDateStr(cur?.date) >= normalizeReplayDateStr(best?.date) ? cur : best
        )
      : null;
  const pitLatestDailySummary = !isReplaying
    ? ledger.latestDailySummary
    : ledger.latestDailySummary && isAtOrBeforeCutoff(ledger.latestDailySummary.date)
    ? ledger.latestDailySummary
    : pitLatestReview
    ? {
        date: pitLatestReview.date,
        title: pitLatestReview.title,
        score: pitLatestReview.score,
        marketState: pitLatestReview.marketState,
        nextAnchors: pitLatestReview.nextAnchors || [],
        gaps: pitLatestReview.gaps || [],
        pendingOptNote: pitLatestReview.pendingOptNote || '',
      }
    : null;
  const latestPitTimelinePt = timeline.length > 0 ? timeline[timeline.length - 1] : null;
  const pitLatestDailyDate = !isReplaying
    ? ledger.stats.latestDailyDate
    : pitLatestDailySummary?.date || latestPitTimelinePt?.date || '';
  const pitLatestDailyScore = !isReplaying
    ? ledger.stats.latestDailyScore
    : pitLatestDailySummary
    ? pitLatestDailySummary.score
    : latestPitTimelinePt
    ? latestPitTimelinePt.score
    : null;
  const pitDailyReviewCount = !isReplaying
    ? ledger.stats.dailyReviewCount
    : pitDailyReviews.length > 0
    ? pitDailyReviews.length
    : isAtOrBeforeCutoff(ledger.stats.latestDailyDate)
    ? ledger.stats.dailyReviewCount
    : timeline.length;
  const pitJudgmentCount = !isReplaying ? ledger.stats.judgmentCount : pitJudgments.length;
  const pitOpenGapCount = !isReplaying
    ? ledger.stats.openGapCount
    : pitLatestDailySummary
    ? (pitLatestDailySummary.gaps || []).filter((g) => !/已补|销项/.test(g)).length
    : 0;
  const pitPendingSuggestionCount = !isReplaying
    ? ledger.stats.pendingSuggestionCount
    : pitPendingSuggestions.length;
  const rawSyncDate = String(methodology.meta.syncDate || '').trim();
  const pitSyncDate = !isReplaying
    ? rawSyncDate || '—'
    : rawSyncDate && isAtOrBeforeCutoff(rawSyncDate)
    ? rawSyncDate
    : '—';
  // 高频方法论卡的评分/复盘次数/状态均反映当前实时态，回溯下静默以避免截面后状态串扰
  const pitHighFreqCards = isReplaying ? [] : highFreqCards;
  const pitCognitionCards = isReplaying
    ? cognition.cards.filter((c) => isAtOrBeforeCutoff(c.ingestedDate))
    : cognition.cards;
  const pitResearchArchives = isReplaying
    ? (cognition.researchArchives || []).filter((a) => isAtOrBeforeCutoff(a?.date))
    : cognition.researchArchives || [];
  const pitCognitionStats = !isReplaying
    ? {
        totalCount: cognition.stats.totalCount,
        gradeACount: cognition.stats.gradeACount,
        gradeBCount: cognition.stats.gradeBCount,
        gradeCCount: cognition.stats.gradeCCount,
        archiveCount: cognition.researchArchives.length,
      }
    : !hasValidReplayCutoff
    ? {
        totalCount: '—' as string | number,
        gradeACount: '—' as string | number,
        gradeBCount: '—' as string | number,
        gradeCCount: '—' as string | number,
        archiveCount: '—' as string | number,
      }
    : {
        totalCount: pitCognitionCards.length,
        // Evidence grades are mutable post-cutoff; mute live grade counts during historical replay.
        gradeACount: '—' as string | number,
        gradeBCount: '—' as string | number,
        gradeCCount: '—' as string | number,
        archiveCount: pitResearchArchives.length,
      };
  const pitMethodCards = isReplaying
    ? (methodology.cards || []).filter((c) =>
        isAtOrBeforeCutoff((c as any)?.createdAt || (c as any)?.ingestedDate || (c as any)?.date)
      )
    : methodology.cards;
  const pitMethodConflicts = isReplaying
    ? (methodology.conflicts || []).filter((cf) => isAtOrBeforeCutoff((cf as any)?.createdAt || (cf as any)?.date))
    : methodology.conflicts;
  const guardedQuickCreate = (kind: 'method' | 'cognition' | 'daily' | 'judgment') => {
    if (isReplayingRef.current) return;
    onQuickCreate(kind);
  };
  const replayQuickCreateTitle = isReplaying
    ? t(
        `历史回溯态（${asOfDate || '回溯中'}）下已静默新建入口`,
        `Quick create is muted during replay (${asOfDate || ''})`
      )
    : '';

  const chartW = 580;
  const chartH = 166;
  const padL = 30;
  const padR = 22;
  const padT = 14;
  const padB = 26;
  const innerW = chartW - padL - padR;
  const innerH = chartH - padT - padB;

  const points = timeline.map((pt, i) => {
    const x = timeline.length <= 1 ? padL + innerW / 2 : padL + (i / (timeline.length - 1)) * innerW;
    const y = padT + innerH - (Math.max(0, Math.min(10, pt.score)) / 10) * innerH;
    return { ...pt, x, y };
  });

  const polylineStr = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
  const areaStr =
    points.length > 0
      ? `${points[0].x.toFixed(1)},${(padT + innerH).toFixed(1)} ${polylineStr} ${points[points.length - 1].x.toFixed(1)},${(padT + innerH).toFixed(1)}`
      : '';

  const activePointIdx =
    hoverIdx !== null && hoverIdx < points.length ? hoverIdx : points.length > 0 ? points.length - 1 : -1;
  const hoveredPoint = activePointIdx >= 0 ? points[activePointIdx] : null;

  const credColor = (score: number | null) => {
    if (score === null) return 'var(--text-muted)';
    if (score >= 0.8) return 'var(--emerald)';
    if (score >= 0.65) return 'var(--navy)';
    if (score >= 0.45) return 'var(--amber)';
    return 'var(--crimson)';
  };

  const normalizeCognitionId = (rawId: string) => {
    const m = String(rawId || '').trim().match(/^C[:\-]?(\d+)$/i);
    return m ? m[1].padStart(3, '0') : String(rawId || '').trim();
  };

  const staleReport = isReplaying ? undefined : workspace.staleReport;
  const hasStaleAlerts = Boolean(
    !isReplaying && staleReport && (staleReport.expiredCount > 0 || staleReport.checkDueCount > 0)
  );
  const staleSampleItems: { item: KbStaleItem; kind: 'expired' | 'checkDue' }[] =
    !isReplaying && hasStaleAlerts && staleReport
      ? [
          ...(staleReport.expired || []).slice(0, 4).map((item) => ({ item, kind: 'expired' as const })),
          ...(staleReport.checkDue || [])
            .slice(0, Math.max(2, 6 - Math.min(4, (staleReport.expired || []).length)))
            .map((item) => ({ item, kind: 'checkDue' as const })),
        ].slice(0, 6)
      : [];

  const activeWidgets = (widgets && widgets.length > 0 ? widgets : DEFAULT_DASHBOARD_WIDGETS).filter((w) => w.visible);
  const heroVisible = activeWidgets.some((w) => w.id === 'hero_actions');
  const isWidgetVisible = (id: DashboardWidgetId) => activeWidgets.some((w) => w.id === id);
  const widgetOrder = activeWidgets.map((w) => w.id);

  const auditErrors = audit?.summary.errorCount || 0;
  const auditWarnings = audit?.summary.warningCount || 0;

  const renderHeroActions = () => (
    <header className="cockpit-header">
      <div className="cockpit-header-top">
        <div className="cockpit-title-row">
          <h1 className="cockpit-title">{t('研究总览驾驶舱', 'Research Overview Cockpit')}</h1>
          <div className="cockpit-meta-strip">
            {pitLatestDailyDate && (
              <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                {t(`最新复盘 ${pitLatestDailyDate}`, `Latest Review ${pitLatestDailyDate}`)}
              </span>
            )}
            {playbookCount > 0 && (
              <>
                {pitLatestDailyDate && <span className="cockpit-meta-sep" aria-hidden="true" />}
                <button
                  type="button"
                  className="cockpit-meta-item"
                  onClick={() => onNavigateTab('methodology')}
                  title={t('进入方法论库查阅专题战术手册', 'Open Methodology to inspect Strategy Playbooks')}
                >
                  <span className="cockpit-dot cockpit-dot-violet" />
                  {t(`专题战术手册 (${playbookCount})`, `Playbooks (${playbookCount})`)}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="cockpit-actions">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={isReplaying}
            title={replayQuickCreateTitle || undefined}
            onClick={() => guardedQuickCreate('daily')}
          >
            <Plus size={14} /> {t('录入日度复盘', 'Daily Review')}
          </button>

          <div className="cockpit-action-group" role="group" aria-label={t('快速新建三库条目', 'Quick create research entries')}>
            <button
              type="button"
              className="cockpit-seg-btn"
              disabled={isReplaying}
              onClick={() => guardedQuickCreate('method')}
              title={
                replayQuickCreateTitle ||
                t(`新建方法论卡 (${methodology.stats.nextCardId})`, `New Rule (${methodology.stats.nextCardId})`)
              }
            >
              {t('方法论', 'Rule')}
              <span className="cockpit-seg-id">{methodology.stats.nextCardId}</span>
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              disabled={isReplaying}
              onClick={() => guardedQuickCreate('cognition')}
              title={
                replayQuickCreateTitle ||
                t(`新建认知卡 (${cognition.stats.nextCardId})`, `New Intel (${cognition.stats.nextCardId})`)
              }
            >
              {t('认知卡', 'Intel')}
              <span className="cockpit-seg-id">{cognition.stats.nextCardId}</span>
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              disabled={isReplaying}
              onClick={() => guardedQuickCreate('judgment')}
              title={
                replayQuickCreateTitle ||
                t(`发起标的研判 (${ledger.stats.nextJudgmentKey})`, `New Thesis (${ledger.stats.nextJudgmentKey})`)
              }
            >
              {t('标的研判', 'Thesis')}
              <span className="cockpit-seg-id">{ledger.stats.nextJudgmentKey}</span>
            </button>
          </div>

          {onOpenCustomizeWidgets && (
            <button
              type="button"
              className="cockpit-util-btn"
              onClick={onOpenCustomizeWidgets}
              title={t('增删或重新排序首页驾驶舱区块', 'Add, hide or reorder dashboard widgets')}
            >
              <Sliders size={13} /> {t('模块', 'Layout')}
            </button>
          )}
          <button
            type="button"
            className="cockpit-util-btn"
            onClick={() => window.print()}
            title={t('打印当前总览或导出 PDF', 'Print / Export PDF')}
          >
            <Printer size={13} /> {t('打印', 'Print')}
          </button>
        </div>
      </div>

      {!isReplaying && <PostCloseStatus key={workspace.paths.projectRoot} workspaceId={workspace.paths.projectRoot} isActive={effectiveActive} />}
    </header>
  );

  const showScore = isWidgetVisible('score_timeline');
  const showHighFreq = isWidgetVisible('high_freq_cards');

  return (
    <div className="scroll-page">
      <div className="cockpit-canvas">
        {!heroVisible && onOpenCustomizeWidgets && (
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <button type="button" className="cockpit-util-btn" onClick={onOpenCustomizeWidgets}>
              <Sliders size={13} /> {t('恢复首页模块配置', 'Customize Cockpit Modules')}
            </button>
          </div>
        )}

        {!IS_COMMERCIAL_EDITION && !disclaimerDismissed && (
          <ComplianceDisclaimerBanner
            variant="banner"
            showExecutionBoundary={false}
            dismissible
            onDismiss={() => {
              setDisclaimerDismissed(true);
              try {
                localStorage.setItem('srw-disclaimer-ack-v1', '1');
              } catch {
                // ignore
              }
            }}
          />
        )}

        <div className="cockpit-stack">
          {isWidgetVisible('hero_actions') && (
            <div style={{ order: widgetOrder.indexOf('hero_actions') }}>{renderHeroActions()}</div>
          )}

          {/* 新手 3 步快速上手引导条（平铺 3 等分，无嵌套小卡片） */}
          {!isReplaying &&
            !quickStartDismissed &&
            (IS_COMMERCIAL_EDITION || (ledger.dailyReviews.length === 0 && ledger.judgments.length === 0)) && (
              <section className="cockpit-sheet" style={{ order: -1 }}>
                <div className="cockpit-sheet-head">
                  <div className="cockpit-sheet-title-group">
                    <h2 className="cockpit-sheet-title">
                      {t('快速开启本地投研工作流', 'Start Your Local Research Workflow')}
                    </h2>
                    <span className="cockpit-sheet-meta">
                      {t('当前示例数据仅作体验，右上角可随时新建正式空间', 'Demo data active — create your formal workspace anytime')}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="cockpit-link-btn"
                    onClick={() => {
                      setQuickStartDismissed(true);
                      try {
                        localStorage.setItem('srw-quickstart-dismissed-v1', '1');
                      } catch {
                        // ignore
                      }
                    }}
                  >
                    {t('我已熟悉，收起', 'Dismiss')}
                  </button>
                </div>
                <div className="cockpit-quickstart-grid">
                  <button type="button" className="cockpit-quickstart-step" onClick={() => onNavigateTab('watchlist')}>
                    <div className="cockpit-quickstart-title">
                      <span className="cockpit-quickstart-num">1</span>
                      <span>{t('查看自选行情与 K 线', 'Inspect Watchlist & Charts')}</span>
                      <ArrowRight size={13} style={{ marginLeft: 'auto', color: 'var(--text-muted)' }} />
                    </div>
                    <div className="cockpit-quickstart-desc">
                      {t('查看观察股分时、多周期 K 线与支撑压力位', 'Review intraday trends, multi-timeframe K-lines & S/R levels')}
                    </div>
                  </button>
                  <button type="button" className="cockpit-quickstart-step" onClick={() => onQuickCreate('daily')}>
                    <div className="cockpit-quickstart-title">
                      <span className="cockpit-quickstart-num">2</span>
                      <span>{t('录入首篇日度复盘', 'Log First Daily Review')}</span>
                      <ArrowRight size={13} style={{ marginLeft: 'auto', color: 'var(--text-muted)' }} />
                    </div>
                    <div className="cockpit-quickstart-desc">
                      {t('记录当日盘面节奏与评分，自动沉淀至复盘台账', 'Record session score and key anchors into your ledger')}
                    </div>
                  </button>
                  <button type="button" className="cockpit-quickstart-step" onClick={() => onQuickCreate('method')}>
                    <div className="cockpit-quickstart-title">
                      <span className="cockpit-quickstart-num">3</span>
                      <span>{t('沉淀首条交易纪律卡', 'Capture First Rule Card')}</span>
                      <ArrowRight size={13} style={{ marginLeft: 'auto', color: 'var(--text-muted)' }} />
                    </div>
                    <div className="cockpit-quickstart-desc">
                      {t('将买点与止损条件固化为可追溯校准的方法论', 'Codify entry and stop-loss criteria for longitudinal calibration')}
                    </div>
                  </button>
                </div>
              </section>
            )}

          {/* 1. 盘前预检与 Attention 收件箱（平铺发丝线行，消除嵌套盒与左色条） */}
          {!isReplaying && isWidgetVisible('preflight_inbox') && (
            <div style={{ order: widgetOrder.indexOf('preflight_inbox') }}>
              {preflightError && !preflight && (
                <section className="cockpit-sheet" style={{ borderColor: 'var(--crimson)' }}>
                  <div className="cockpit-calm-line">
                    <span className="cockpit-status cockpit-status-crimson">
                      <AlertTriangle size={14} />
                      {t('盘前预检拉取失败：', 'Pre-Market Preflight failed: ')}
                      {preflightError}
                    </span>
                    <button type="button" className="btn btn-sm btn-primary" onClick={loadPreflight} disabled={loadingPreflight}>
                      <RefreshCw size={12} className={loadingPreflight ? 'spin' : ''} /> {t('重试', 'Retry')}
                    </button>
                  </div>
                </section>
              )}

              {preflight && (
                <section className="cockpit-sheet">
                  <div className="cockpit-sheet-head">
                    <div className="cockpit-sheet-title-group">
                      <h2 className="cockpit-sheet-title">{t('盘前预检与待办', 'Pre-Market Preflight')}</h2>
                      <ModuleHelp topic="preflight" />
                      <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                        {preflight.today}
                      </span>

                      <span className="cockpit-meta-sep" aria-hidden="true" />

                      {preflight.summary.highCount > 0 ? (
                        <span className="cockpit-status cockpit-status-crimson">
                          <span className="cockpit-dot cockpit-dot-crimson" />
                          {t(`高优 ${preflight.summary.highCount} 项`, `${preflight.summary.highCount} High`)}
                        </span>
                      ) : preflight.stopLossCoverage?.status === 'unverified' || preflight.stopLossCoverage?.error ? (
                        <span className="cockpit-status cockpit-status-amber">
                          <span className="cockpit-dot cockpit-dot-amber" />
                          {t('止损待核验', 'Stop-Loss Unverified')}
                        </span>
                      ) : preflight.summary.mediumCount > 0 ? (
                        <span className="cockpit-status cockpit-status-amber">
                          <span className="cockpit-dot cockpit-dot-amber" />
                          {t(`待关注 ${preflight.summary.mediumCount} 项`, `${preflight.summary.mediumCount} Warnings`)}
                        </span>
                      ) : (
                        <span className="cockpit-status cockpit-status-emerald">
                          <span className="cockpit-dot cockpit-dot-emerald" />
                          {t('无高危阻断', 'All Clear')}
                        </span>
                      )}

                      {preflight.stopLossCoverage && (
                        <>
                          <span className="cockpit-meta-sep" aria-hidden="true" />
                          <span
                            className="mono"
                            style={{
                              fontSize: 13,
                              color:
                                preflight.stopLossCoverage.status === 'triggered'
                                  ? 'var(--crimson)'
                                  : preflight.stopLossCoverage.status === 'unverified' || preflight.stopLossCoverage.error
                                  ? 'var(--amber)'
                                  : 'var(--text-secondary)',
                            }}
                            title={preflight.stopLossCoverage.error || undefined}
                          >
                            {preflight.stopLossCoverage.trackedStopCount === 0 && !preflight.stopLossCoverage.error
                              ? t('止损核验 0 持仓', 'Stops 0 tracked')
                              : preflight.stopLossCoverage.status === 'unverified' || preflight.stopLossCoverage.error
                              ? t(
                                  `止损 ${preflight.stopLossCoverage.verifiedCount}/${preflight.stopLossCoverage.trackedStopCount} (${preflight.stopLossCoverage.unverifiedCount} 待核)`,
                                  `Stops ${preflight.stopLossCoverage.verifiedCount}/${preflight.stopLossCoverage.trackedStopCount} (${preflight.stopLossCoverage.unverifiedCount} unverified)`
                                )
                              : t(
                                  `止损已核 ${preflight.stopLossCoverage.verifiedCount}/${preflight.stopLossCoverage.trackedStopCount}${
                                    preflight.stopLossCoverage.quoteAsOf ? ` (${preflight.stopLossCoverage.quoteAsOf})` : ''
                                  }`,
                                  `Stops ${preflight.stopLossCoverage.verifiedCount}/${preflight.stopLossCoverage.trackedStopCount}${
                                    preflight.stopLossCoverage.quoteAsOf ? ` (${preflight.stopLossCoverage.quoteAsOf})` : ''
                                  }`
                                )}
                          </span>
                        </>
                      )}
                    </div>

                    <div className="cockpit-sheet-right">
                      <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                        {t(
                          `到期 ${preflight.summary.dueHypCount} / 漂移 ${preflight.summary.driftedRuleCount} / 否决 ${preflight.summary.vetoCount}`,
                          `Due ${preflight.summary.dueHypCount} / Drift ${preflight.summary.driftedRuleCount} / Veto ${preflight.summary.vetoCount}`
                        )}
                      </span>
                      {preflightUpdatedAt && (
                        <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                          {preflightUpdatedAt}
                        </span>
                      )}
                      {preflightError && (
                        <span style={{ fontSize: 13, color: 'var(--crimson)', fontWeight: 600 }}>
                          {t('刷新失败', 'Refresh failed')}
                        </span>
                      )}
                      <button
                        type="button"
                        className="cockpit-link-btn"
                        onClick={loadPreflight}
                        disabled={loadingPreflight}
                      >
                        <RefreshCw size={12} className={loadingPreflight ? 'spin' : ''} /> {t('刷新', 'Refresh')}
                      </button>
                    </div>
                  </div>

                  {(preflight.latestSentimentNode ||
                    (preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0) > 0 ||
                    (preflight.summary.dueAnchorCount ?? 0) > 0) && (
                    <div className="cockpit-subbar">
                      {preflight.latestSentimentNode && (() => {
                        const sNode = preflight.latestSentimentNode;
                        const hasCoolingData = typeof sNode.coolingTriggered === 'boolean' || Array.isArray(sNode.coolingTriggers);
                        const triggers = Array.isArray(sNode.coolingTriggers) ? sNode.coolingTriggers.filter(Boolean) : [];
                        const coolingTriggered = hasCoolingData && Boolean(sNode.coolingTriggered || triggers.length > 0);
                        const isTrendHold = sNode.holdAction
                          ? sNode.holdAction === 'hold_trend'
                          : sNode.channel === 'attack_ok' || sNode.channel === 'hold_no_chase';
                        const dualSummary =
                          sNode.holdLabel || sNode.entryLabel
                            ? [sNode.holdLabel, sNode.entryLabel].filter(Boolean).join(' ｜ ')
                            : sNode.channelLabel;
                        const dotClass =
                          sNode.channel === 'forbidden_new' || sNode.channel === 'realize_only' || sNode.colorTone === 'crimson'
                            ? 'cockpit-dot-crimson'
                            : sNode.channel === 'hold_no_chase' || sNode.colorTone === 'amber'
                            ? 'cockpit-dot-amber'
                            : sNode.channel === 'attack_ok' || sNode.colorTone === 'emerald'
                            ? 'cockpit-dot-emerald'
                            : 'cockpit-dot-navy';
                        const coolingTip = !hasCoolingData
                          ? null
                          : coolingTriggered
                          ? `降温触发：${triggers.join('、') || '已触发客观降温信号'}`
                          : isTrendHold
                          ? '客观降温：0 项降温触发 · 顺势持股中'
                          : '客观降温：0 项极端降温项 · 按当前节点纪律';
                        const tooltipParts = [
                          sNode.holdLabel,
                          sNode.entryLabel,
                          coolingTip,
                          sNode.actionNote,
                        ].filter(Boolean);
                        return (
                          <button
                            type="button"
                            className="cockpit-inline-trigger"
                            onClick={() => onNavigateTab('technical')}
                            title={tooltipParts.join('\n')}
                          >
                            <span className={`cockpit-dot ${dotClass}`} />
                            <span>
                              {t('情绪节点 ', 'Regime ')}
                              {sNode.node} ({sNode.sentimentScore}
                              {t('分', 'pt')} · {t('上限', 'Cap')} {sNode.maxPositionPct}%) · {dualSummary}
                            </span>
                            {hasCoolingData && (
                              <span
                                className="mono"
                                style={{
                                  whiteSpace: 'nowrap',
                                  flexShrink: 0,
                                  fontSize: 13,
                                  fontWeight: 700,
                                  color: coolingTriggered
                                    ? 'var(--crimson)'
                                    : isTrendHold
                                    ? 'var(--emerald)'
                                    : 'var(--text-muted)',
                                }}
                              >
                                {coolingTriggered
                                  ? t(`降温(${triggers.length || 1})`, `Cool(${triggers.length || 1})`)
                                  : isTrendHold
                                  ? t('0降温·顺势', '0 Cool · Hold')
                                  : t('0极端降温·按纪律', '0 Extreme · Rule')}
                              </span>
                            )}
                          </button>
                        );
                      })()}

                      {((preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0) > 0 ||
                        (preflight.summary.dueAnchorCount ?? 0) > 0) && (
                        <button
                          type="button"
                          className="cockpit-inline-trigger"
                          style={{ marginLeft: 'auto', flexShrink: 0 }}
                          onClick={openAnchorInbox}
                          title={t('打开观察锚核验与 AI 提案确认门收件箱', 'Open Observation Anchor Verification Inbox')}
                        >
                          <span
                            className={`cockpit-dot ${
                              (preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0) > 0
                                ? 'cockpit-dot-crimson'
                                : 'cockpit-dot-amber'
                            }`}
                          />
                          <span className="mono" style={{ fontSize: 13 }}>
                            {t(
                              `观察锚到期 ${preflight.summary.dueAnchorCount ?? 0} · 待拍板提案 ${preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0}`,
                              `Anchors Due ${preflight.summary.dueAnchorCount ?? 0} · Proposals ${preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0}`
                            )}
                          </span>
                          <ArrowRight size={12} />
                        </button>
                      )}
                    </div>
                  )}

                  {preflight.items.length === 0 ? (
                    preflight.stopLossCoverage?.status === 'unverified' || preflight.stopLossCoverage?.error ? (
                      <div className="cockpit-calm-line" style={{ color: 'var(--amber)' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                          <AlertTriangle size={14} />
                          {t(
                            '部分持仓止损缺少有效现价报价，暂不可视为核验通过，请进入「交易账本」刷新现价确认。',
                            'Some open holdings lack valid live quotes — refresh live prices in Trade Ledger to verify stop-loss.'
                          )}
                        </span>
                        <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('trades')}>
                          {t('前往账本', 'Trade Ledger')} <ArrowRight size={12} />
                        </button>
                      </div>
                    ) : (
                      <div className="cockpit-calm-line" style={{ color: 'var(--text-secondary)' }}>
                        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                          <CheckCircle2 size={14} color="var(--emerald)" />
                          {preflight.stopLossCoverage?.trackedStopCount
                            ? t(
                                `研判假设、策略规则、监管红线及 ${preflight.stopLossCoverage.verifiedCount} 只在途持仓止损（${preflight.stopLossCoverage.quoteAsOf || '最新'}）均核验通过。`,
                                `All thesis hypotheses, rules, regulatory checks, and ${preflight.stopLossCoverage.verifiedCount} open stop-loss guards (${preflight.stopLossCoverage.quoteAsOf || 'latest'}) are verified clear.`
                              )
                            : t(
                                '研判假设、策略规则与监管红线均处于清零状态（当前无在途设止损持仓）。',
                                'All thesis hypotheses, rules, and regulatory checks are clear (no open stop-loss holdings).'
                              )}
                        </span>
                      </div>
                    )
                  ) : (
                    <div className="cockpit-ledger-list">
                      {preflight.items.filter((item, index) => index < 6 || item.category === '持仓止损红线').map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className="cockpit-ledger-row"
                          onClick={() => {
                            if (item.id.startsWith('proposal-') || item.id.startsWith('anchor-')) {
                              openAnchorInbox();
                            } else if (item.actionEntity) {
                              onOpenEntity(item.actionEntity);
                            } else if (item.id === 'daily-gap-today') {
                              onQuickCreate('daily');
                            } else {
                              onNavigateTab(item.actionTab);
                            }
                          }}
                          title={`${item.title} — ${item.detail}`}
                        >
                          <span
                            className={`cockpit-dot ${
                              item.severity === 'high'
                                ? 'cockpit-dot-crimson'
                                : item.severity === 'medium'
                                ? 'cockpit-dot-amber'
                                : 'cockpit-dot-navy'
                            }`}
                          />
                          <span className="cockpit-ledger-cat">{item.category}</span>
                          <span className="cockpit-ledger-title">{item.title}</span>
                          <span className="cockpit-ledger-detail">{item.detail}</span>
                          <ArrowRight size={13} className="cockpit-ledger-arrow" />
                        </button>
                      ))}
                    </div>
                  )}

                  {((preflight.dueObservationAnchors?.length || 0) > 0 ||
                    (preflight.pendingAnchorProposalsCount ?? preflight.summary.pendingAnchorProposalsCount ?? 0) > 0) && (
                    <div className="cockpit-anchor-footer">
                      <div className="cockpit-anchor-chips">
                        <span style={{ fontWeight: 700, color: 'var(--teal)', whiteSpace: 'nowrap' }}>
                          {t('观察锚核验闭环：', 'Anchor Verification:')}
                        </span>
                        {(preflight.dueObservationAnchors || []).slice(0, 2).map((a) => (
                          <button
                            key={a.anchorId}
                            type="button"
                            className="btn btn-sm"
                            style={{ padding: '2px 8px', fontSize: 13, maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis' }}
                            onClick={openAnchorInbox}
                            title={a.title}
                          >
                            {a.title.slice(0, 18)}
                            {a.dueDate ? ` (${a.dueDate})` : ''}
                          </button>
                        ))}
                      </div>
                      <button type="button" className="cockpit-link-btn" onClick={openAnchorInbox}>
                        {t('打开观察锚核验收件箱', 'Open Anchor Inbox')} <ArrowRight size={12} />
                      </button>
                    </div>
                  )}

                  {/* 第十节开盘时间轴 SOP 摘要（自动读取最新复盘 Sidecar / 第十节） */}
                  {preflight.latestNextDaySop &&
                    ((preflight.latestNextDaySop.timeline?.length || 0) > 0 ||
                      (preflight.latestNextDaySop.exposureGrid?.length || 0) > 0 ||
                      (preflight.latestNextDaySop.watchCandidates?.length || 0) > 0 ||
                      (preflight.latestNextDaySop.anchorOnlyStocks?.length || 0) > 0 ||
                      Boolean(preflight.latestNextDaySop.summary)) && (() => {
                      const sop = preflight.latestNextDaySop!;
                      const sopDate = sop.date || sop.tradeDate || pitLatestDailyDate || '';
                      return (
                        <div
                          style={{
                            padding: '10px 16px',
                            borderTop: '1px solid var(--border)',
                            background: 'var(--bg-soft)',
                            display: 'flex',
                            flexDirection: 'column',
                            gap: 8,
                            fontSize: 13,
                          }}
                        >
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                              <span className="cockpit-dot cockpit-dot-amber" />
                              <strong style={{ color: 'var(--navy)' }}>
                                {t('最新第十节 · 开盘时间轴 SOP 摘要', 'Latest Section-10 Open Timeline SOP')}
                              </strong>
                              {sopDate && (
                                <span className="mono" style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                                  ({sopDate})
                                </span>
                              )}
                              {sop.headline && (
                                <span style={{ color: 'var(--text-secondary)', fontSize: 12.5 }}>
                                  {sop.headline}
                                </span>
                              )}
                            </div>
                            {sopDate && (
                              <button
                                type="button"
                                className="cockpit-link-btn"
                                onClick={() => onOpenEntity({ kind: 'daily', id: `daily-${sopDate}` })}
                              >
                                {t('查看完整复盘', 'View Full Review')} <ArrowRight size={12} />
                              </button>
                            )}
                          </div>

                          {sop.summary && (
                            <div style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>{sop.summary}</div>
                          )}

                          {Array.isArray(sop.timeline) && sop.timeline.length > 0 && (
                            <div
                              style={{
                                display: 'grid',
                                gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))',
                                gap: 6,
                              }}
                            >
                              {sop.timeline.slice(0, 4).map((slot, idx) => (
                                <div
                                  key={idx}
                                  style={{
                                    padding: '6px 9px',
                                    borderRadius: 6,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-elev)',
                                    lineHeight: 1.45,
                                  }}
                                >
                                  <div className="mono" style={{ fontSize: 12, fontWeight: 700, color: 'var(--amber)' }}>
                                    {slot.window || slot.timeWindow || slot.title || `节点 ${idx + 1}`}
                                  </div>
                                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 2 }}>
                                    {slot.check || slot.signal || slot.detail || slot.action || ''}
                                  </div>
                                  {slot.action && (slot.check || slot.signal) && (
                                    <div style={{ fontSize: 12, color: 'var(--navy)', marginTop: 2, fontWeight: 600 }}>
                                      应对：{slot.action}
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}

                          {((sop.exposureGrid && sop.exposureGrid.length > 0) ||
                            (sop.anchorOnlyStocks && sop.anchorOnlyStocks.length > 0) ||
                            (sop.watchCandidates && sop.watchCandidates.length > 0)) && (
                            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                              {(sop.exposureGrid || []).slice(0, 3).map((eg, i) => (
                                <span
                                  key={`eg-${i}`}
                                  className="mono"
                                  style={{
                                    padding: '2px 7px',
                                    borderRadius: 4,
                                    border: '1px solid var(--border)',
                                    background: 'var(--bg-elev)',
                                    color: 'var(--navy)',
                                  }}
                                >
                                  {eg.condition || eg.scenario || '条件'}: {eg.band || eg.positionRange || eg.note || ''}
                                </span>
                              ))}
                              {(sop.anchorOnlyStocks || []).length > 0 && (
                                <span
                                  style={{
                                    padding: '2px 7px',
                                    borderRadius: 4,
                                    background: 'var(--amber-soft)',
                                    color: 'var(--amber)',
                                    fontWeight: 600,
                                  }}
                                  title="仅作定价观察锚·不入可交易候选席位"
                                >
                                  观察锚隔离：{(sop.anchorOnlyStocks || []).map((s) => s.name).join('、')}
                                </span>
                              )}
                              {(sop.watchCandidates || []).length > 0 && (
                                <span
                                  style={{
                                    padding: '2px 7px',
                                    borderRadius: 4,
                                    background: 'var(--navy-soft)',
                                    color: 'var(--navy)',
                                    fontWeight: 600,
                                  }}
                                >
                                  观察候选：{(sop.watchCandidates || []).slice(0, 5).map((c) => `${c.name}${c.role ? `(${c.role})` : ''}`).join('、')}
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })()}
                </section>
              )}
            </div>
          )}

          {/* 市场温度 & 大盘仓位直达摘要条（回溯态显性静默，加载失败时自动静默隐藏） */}
          {isReplaying ? (
            <div style={{ order: (() => { const o = widgetOrder.indexOf('preflight_inbox'); return o >= 0 ? o : 1; })() }}>
              <ReplayMuteNotice moduleName="驾驶舱实时总览" />
            </div>
          ) : marketTempSummary && (() => {
            const idxCard = marketTempSummary.selectedIndex || marketTempSummary.indices?.[0] || null;
            const stSent = marketTempSummary.shortTermSentiment?.available ? marketTempSummary.shortTermSentiment : null;
            const posSum = marketTempSummary.todayPositionSummary || null;
            if (!idxCard && !stSent && !posSum) return null;
            const tempDotClass = (temp: number) =>
              temp >= 70
                ? 'cockpit-dot-crimson'
                : temp >= 50
                ? 'cockpit-dot-amber'
                : temp <= 30
                ? 'cockpit-dot-teal'
                : 'cockpit-dot-navy';
            const openTemp = (subView: MarketTempSubView) => {
              if (onOpenMarketTemp) onOpenMarketTemp(subView);
              else onNavigateTab('market_temp');
            };
            const preflightOrd = widgetOrder.indexOf('preflight_inbox');
            return (
              <section
                className="cockpit-sheet"
                style={{ order: preflightOrd >= 0 ? preflightOrd : 1 }}
                aria-label={t('市场温度与大盘仓位速览', 'Market Temperature & Index Position Summary')}
              >
                <div className="cockpit-calm-line" style={{ flexWrap: 'wrap', gap: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', minWidth: 0, flex: '1 1 420px' }}>
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 6,
                        fontSize: 13.5,
                        fontWeight: 700,
                        color: 'var(--text)',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      <Thermometer size={14} color="var(--amber)" />
                      {t('市场温度 & 大盘仓位', 'Market Temp & Position')}
                    </span>

                    {idxCard && (() => {
                      const dr = idxCard.displayReading;
                      const useDr = Boolean(dr && (dr.mode === 'intraday_live' || dr.mode === 'last_confirmed_close') && dr.temperature != null);
                      const shownTemp = useDr ? (dr!.temperature as number) : idxCard.temperature;
                      const pVal = useDr ? dr!.pScore : idxCard.pScore;
                      const bVal = useDr ? dr!.bScore : idxCard.bScore;
                      const fVal = useDr ? dr!.fScore : idxCard.fScore;
                      const bfText = bVal != null && fVal != null
                        ? `P${Math.round(pVal ?? shownTemp)}/B${Math.round(bVal)}/F${Math.round(fVal)}`
                        : bVal != null
                        ? `P${Math.round(pVal ?? shownTemp)}/B${Math.round(bVal)}`
                        : null;
                      return (
                      <>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span
                          className="mono"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 13,
                            color: 'var(--text)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                          title={`${idxCard.name} · ${useDr ? dr!.basisLabel : idxCard.basisLabel} · ${idxCard.state}`}
                        >
                          <span className={`cockpit-dot ${tempDotClass(shownTemp)}`} />
                          <span style={{ color: 'var(--text-muted)' }}>{t('整体温度', 'Market')}</span>
                          <strong>{shownTemp.toFixed(1)}°</strong>
                          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                            ({idxCard.name}{bfText ? ` · ${bfText}` : ''} · {useDr && dr!.mode === 'intraday_live' ? t('盘中三因子', 'Intraday 3F') : useDr && dr!.mode === 'last_confirmed_close' ? `${dr!.date}` : idxCard.state})
                          </span>
                        </span>
                      </>
                      );
                    })()}

                    {stSent && (
                      <>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span
                          className="mono"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 13,
                            color: 'var(--text)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                          title={stSent.dualDivergenceNote || stSent.state}
                        >
                          <span
                            className={`cockpit-dot ${
                              stSent.numbExhaustion ? 'cockpit-dot-teal' : tempDotClass(stSent.temperature)
                            }`}
                          />
                          <span style={{ color: 'var(--text-muted)' }}>{t('短线情绪', 'Short-Term')}</span>
                          <strong>{stSent.temperature.toFixed(1)}°</strong>
                          <span style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                            ({stSent.dualDivergenceLabel || stSent.state})
                          </span>
                        </span>
                      </>
                    )}

                    {posSum && (
                      <>
                        <span className="cockpit-meta-sep" aria-hidden="true" />
                        <span
                          className="mono"
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 5,
                            fontSize: 13,
                            fontWeight: 700,
                            color: 'var(--navy)',
                            fontVariantNumeric: 'tabular-nums',
                          }}
                          title={posSum.actionHint || posSum.regimeLabel}
                        >
                          <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>
                            {t('模型参考仓位', 'Model position')}
                          </span>
                          <span>{Math.round(posSum.totalPosPct)}%</span>
                          {posSum.prevTotalPosPct != null &&
                            Math.round(posSum.totalPosPct - posSum.prevTotalPosPct) !== 0 && (
                              <span
                                style={{
                                  fontSize: 13,
                                  fontWeight: 600,
                                  color:
                                    posSum.totalPosPct > posSum.prevTotalPosPct ? 'var(--emerald)' : 'var(--amber)',
                                }}
                              >
                                ({posSum.totalPosPct > posSum.prevTotalPosPct ? '+' : ''}
                                {Math.round(posSum.totalPosPct - posSum.prevTotalPosPct)} {t('个百分点', 'pp')})
                              </span>
                            )}
                          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-secondary)' }}>
                            · {posSum.regimeLabel} · {t('行情日', 'Market date')} {posSum.asOfDate || '—'}
                          </span>
                        </span>
                        <details className="cockpit-position-inputs">
                          <summary>{t('模型假设与约束', 'Model inputs and constraints')}</summary>
                          <span>{t('账户回撤假设', 'Assumed drawdown')} {posSum.modelDrawdownPct ?? '—'}% · {t('目标波动率', 'Target volatility')} {posSum.targetVolPct ?? '—'}% · {t('生效约束', 'Binding constraint')} {posSum.bindingConstraint || '—'}</span>
                        </details>
                      </>
                    )}
                  </div>

                  <div className="cockpit-action-group" role="group" aria-label={t('市场温度与仓位直达', 'Market temperature and position shortcuts')} style={{ flexShrink: 0 }}>
                    <button type="button" className="cockpit-seg-btn" onClick={() => openTemp('temperature')}>
                      {t('进入市场温度', 'Market Temp')} <ArrowRight size={12} />
                    </button>
                    <button type="button" className="cockpit-seg-btn" style={{ color: 'var(--navy)' }} onClick={() => openTemp('index_position')}>
                      {t('进入大盘仓位', 'Index Position')} <ArrowRight size={12} />
                    </button>
                  </div>
                </div>
              </section>
            );
          })()}

          {/* 2. 认知卡时效巡检提醒（历史回溯态下显性静默，避免展示当日巡检日期） */}
          {isWidgetVisible('kb_stale_patrol') && (
            isReplaying ? (
              <div style={{ order: widgetOrder.indexOf('kb_stale_patrol') }}>
                <ReplayMuteNotice moduleName="认知卡保鲜巡检" />
              </div>
            ) : hasStaleAlerts && staleReport ? (
            <section className="cockpit-sheet" style={{ order: widgetOrder.indexOf('kb_stale_patrol') }}>
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title">{t('认知卡保鲜期巡检', 'Knowledge Freshness Patrol')}</h2>
                  <ModuleHelp topic="freshness" />
                  {staleReport.expiredCount > 0 && (
                    <span className="cockpit-status cockpit-status-crimson num">
                      <span className="cockpit-dot cockpit-dot-crimson" />
                      {t(`已过期 ${staleReport.expiredCount}`, `${staleReport.expiredCount} Expired`)}
                    </span>
                  )}
                  {staleReport.checkDueCount > 0 && (
                    <span className="cockpit-status cockpit-status-amber num">
                      <span className="cockpit-dot cockpit-dot-amber" />
                      {t(`到期复核 ${staleReport.checkDueCount}`, `${staleReport.checkDueCount} Due`)}
                    </span>
                  )}
                  <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    {t(`基准 ${staleReport.asOfDate}`, `As of ${staleReport.asOfDate}`)}
                  </span>
                </div>
                <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('maintenance')}>
                  {t('质检中心全部', 'View All')} <ArrowRight size={12} />
                </button>
              </div>
              <div className="cockpit-patrol-grid">
                {staleSampleItems.map(({ item, kind }) => {
                  const cid = normalizeCognitionId(item.id);
                  const dueDate =
                    kind === 'expired'
                      ? item.validUntil || item.valid_until || '-'
                      : item.nextCheckDate || item.next_check_date || item.validUntil || item.valid_until || '-';
                  const grade = item.primaryGrade || item.primary_grade;
                  return (
                    <button
                      key={`${kind}-${item.id}`}
                      type="button"
                      className="cockpit-patrol-row"
                      onClick={() => onOpenEntity({ kind: 'cognition', id: cid })}
                      title={item.title}
                    >
                      <span className={`cockpit-dot ${kind === 'expired' ? 'cockpit-dot-crimson' : 'cockpit-dot-amber'}`} />
                      <span className="cockpit-patrol-id">{item.id}</span>
                      <span className="cockpit-patrol-title">{item.title}</span>
                      <span className="cockpit-patrol-meta">
                        {grade ? `${grade} / ` : ''}
                        {dueDate}
                      </span>
                    </button>
                  );
                })}
              </div>
            </section>
            ) : null
          )}

          {/* 3. 四大核心指标平铺台账带（单一体 1px 竖线分割，取消 4 个独立圆角小方框） */}
          {isWidgetVisible('kpi_summary') && (
            <section
              className="cockpit-kpi-band"
              style={{ order: widgetOrder.indexOf('kpi_summary') }}
              aria-label={t('三库核心统计', 'Core Research Metrics')}
            >
              <button type="button" className="cockpit-kpi-cell" onClick={() => onNavigateTab('methodology')}>
                <div className="cockpit-kpi-head">
                  <span className="cockpit-kpi-label">
                    <span className="cockpit-dot cockpit-dot-navy" />
                    {t('方法论卡片库', 'Methodology Rules')}
                  </span>
                  <span className="cockpit-kpi-ver">{isReplaying ? '—' : methodology.meta.version}</span>
                </div>
                <div className="cockpit-kpi-value">
                  {isReplaying
                    ? hasValidReplayCutoff && pitMethodCards.length > 0
                      ? pitMethodCards.length
                      : '—'
                    : methodology.stats.activeCount}
                </div>
                <div className="cockpit-kpi-sub">
                  {isReplaying ? (
                    hasValidReplayCutoff && pitMethodCards.length > 0 ? (
                      t(
                        `${pitMethodCards.length} 标题 / ${pitMethodConflicts.length > 0 ? pitMethodConflicts.length : '—'} 冲突（修订态已静默）`,
                        `${pitMethodCards.length} Titles / ${pitMethodConflicts.length > 0 ? pitMethodConflicts.length : '—'} Conflicts (Revisions muted)`
                      )
                    ) : (
                      t('— 标题 / — 冲突（回溯态已静默）', '— Titles / — Conflicts (Muted in replay)')
                    )
                  ) : (
                    <>
                      {t(
                        `${methodology.stats.totalTitles} 标题 / ${methodology.stats.conflictCount} 冲突`,
                        `${methodology.stats.totalTitles} Titles / ${methodology.stats.conflictCount} Conflicts`
                      )}
                      {methodology.stats.declaredMissing.length > 0
                        ? ` / ${t('缺号', 'Gap')} ${methodology.stats.declaredMissing.join(',')}`
                        : ''}
                      {methodology.stats.revokedCount > 0 ? ` / ${t('撤销', 'Revoked')} ${methodology.stats.revokedCount}` : ''}
                    </>
                  )}
                </div>
              </button>

              <button type="button" className="cockpit-kpi-cell" onClick={() => onNavigateTab('cognition')}>
                <div className="cockpit-kpi-head">
                  <span className="cockpit-kpi-label">
                    <span className="cockpit-dot cockpit-dot-teal" />
                    {t('行业前沿认知库', 'Industry Cognition')}
                  </span>
                  <span className="cockpit-kpi-ver">{isReplaying ? '—' : cognition.meta.version}</span>
                </div>
                <div className="cockpit-kpi-value">{pitCognitionStats.totalCount}</div>
                <div className="cockpit-kpi-sub">
                  {isReplaying
                    ? t(
                        `A 级 — / B 级 — / C 级 — / 归档 ${pitCognitionStats.archiveCount}（分级回溯已静默）`,
                        `Grades muted in replay / ${pitCognitionStats.archiveCount} Archives`
                      )
                    : t(
                        `A 级 ${pitCognitionStats.gradeACount} / B 级 ${pitCognitionStats.gradeBCount} / C 级 ${pitCognitionStats.gradeCCount} / 归档 ${pitCognitionStats.archiveCount}`,
                        `A ${pitCognitionStats.gradeACount} / B ${pitCognitionStats.gradeBCount} / C ${pitCognitionStats.gradeCCount} / ${pitCognitionStats.archiveCount} Archives`
                      )}
                </div>
              </button>

              <button type="button" className="cockpit-kpi-cell" onClick={() => onNavigateTab('ledger')}>
                <div className="cockpit-kpi-head">
                  <span className="cockpit-kpi-label">
                    <span className="cockpit-dot cockpit-dot-amber" />
                    {t('研判与复盘台账', 'Review & Thesis Ledger')}
                  </span>
                  <span className="cockpit-kpi-ver">{isReplaying ? '—' : ledger.meta.version}</span>
                </div>
                <div className="cockpit-kpi-value">
                  {pitLatestDailyScore !== null ? pitLatestDailyScore : '-'}
                  <span className="cockpit-kpi-unit">/ 10</span>
                </div>
                <div className="cockpit-kpi-sub">
                  {t(
                    `最新 ${pitLatestDailyDate || (isReplaying ? (hasValidReplayCutoff ? `截至 ${normalizedCutoff}` : '-') : '-')} / ${pitDailyReviewCount} 日复盘 / ${pitJudgmentCount} 研判`,
                    `Latest ${pitLatestDailyDate || (isReplaying ? (hasValidReplayCutoff ? `<= ${normalizedCutoff}` : '-') : '-')} / ${pitDailyReviewCount} Reviews / ${pitJudgmentCount} Theses`
                  )}
                </div>
              </button>

              <button type="button" className="cockpit-kpi-cell" onClick={() => onNavigateTab('maintenance')}>
                <div className="cockpit-kpi-head">
                  <span className="cockpit-kpi-label">
                    <span className={`cockpit-dot ${auditErrors > 0 ? 'cockpit-dot-crimson' : auditWarnings > 0 ? 'cockpit-dot-amber' : 'cockpit-dot-emerald'}`} />
                    {t('三库质检状态', 'Integrity Audit')}
                  </span>
                  <span
                    className="cockpit-kpi-ver"
                    style={{
                      color: auditErrors > 0 ? 'var(--crimson)' : auditWarnings > 0 ? 'var(--amber)' : 'var(--emerald)',
                    }}
                  >
                    {auditErrors > 0
                      ? t(`${auditErrors} 错误`, `${auditErrors} Err`)
                      : t(`${auditWarnings} 告警`, `${auditWarnings} Warn`)}
                  </span>
                </div>
                <div
                  className="cockpit-kpi-value"
                  style={{
                    fontSize: 22,
                    color: auditErrors === 0 ? 'var(--emerald)' : 'var(--crimson)',
                  }}
                >
                  {auditErrors === 0 ? t('结构健康', 'Healthy') : t('需检修', 'Needs Fix')}
                </div>
                <div className="cockpit-kpi-sub">
                  {t(
                    `同步 ${pitSyncDate} / 缺口 ${pitOpenGapCount} / 待裁 ${pitPendingSuggestionCount}`,
                    `Sync ${pitSyncDate} / ${pitOpenGapCount} Gaps / ${pitPendingSuggestionCount} Pending`
                  )}
                </div>
              </button>
            </section>
          )}

          {/* 4. 主分析双栏：大盘日度评分轨迹 + 高频核心方法论卡可信度矩阵 */}
          {(showScore || showHighFreq) && (
            <section
              className={`cockpit-split-2 ${showScore && showHighFreq ? '' : 'single-col'}`}
              style={{
                order: Math.min(
                  showScore ? widgetOrder.indexOf('score_timeline') : 99,
                  showHighFreq ? widgetOrder.indexOf('high_freq_cards') : 99
                ),
              }}
            >
              {showScore && (
                <div className="cockpit-pane" style={{ order: widgetOrder.indexOf('score_timeline') }}>
                  <div className="cockpit-sheet-head">
                    <div className="cockpit-sheet-title-group">
                      <h2 className="cockpit-sheet-title">{t('大盘日度评分轨迹', 'Daily Market Score Trajectory')}</h2>
                      <ModuleHelp topic="dailyScore" />
                      <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                        {t(`${timeline.length} 个交易日`, `${timeline.length} sessions`)}
                      </span>
                    </div>
                    <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('ledger')}>
                      {t('台账', 'Ledger')} <ArrowRight size={12} />
                    </button>
                  </div>

                  <div className="cockpit-pane-body">
                    {timeline.length === 0 ? (
                      <div className="empty-state" style={{ padding: '28px 12px' }}>
                        <div style={{ marginBottom: 10 }}>
                          {t('尚无已评分的日度复盘记录', 'No scored daily review sessions yet')}
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={isReplaying}
                          title={replayQuickCreateTitle || undefined}
                          onClick={() => guardedQuickCreate('daily')}
                        >
                          <Plus size={13} /> {t('录入首篇日度复盘', 'Create First Daily Review')}
                        </button>
                      </div>
                    ) : (
                      <>
                        {hoveredPoint && (
                          <div className="cockpit-chart-readout">
                            <div className="cockpit-chart-readout-left">
                              <span className="cockpit-chart-date">{hoveredPoint.date}</span>
                              <span className="cockpit-chart-caption">{hoveredPoint.title}</span>
                            </div>
                            <span className="cockpit-chart-score">{hoveredPoint.score} / 10</span>
                          </div>
                        )}

                        <svg viewBox={`0 0 ${chartW} ${chartH}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
                          <defs>
                            <linearGradient id="cockpitScoreGrad" x1="0" y1="0" x2="0" y2="1">
                              <stop offset="0%" stopColor="var(--amber)" stopOpacity="0.18" />
                              <stop offset="100%" stopColor="var(--amber)" stopOpacity="0.01" />
                            </linearGradient>
                          </defs>
                          {[2, 4, 6, 8, 10].map((v) => {
                            const y = padT + innerH - (v / 10) * innerH;
                            return (
                              <g key={v}>
                                <line
                                  x1={padL}
                                  x2={chartW - padR}
                                  y1={y}
                                  y2={y}
                                  stroke={v === 6 ? 'var(--border-strong)' : 'var(--border)'}
                                  strokeDasharray={v === 6 ? '4 3' : undefined}
                                  strokeWidth="1"
                                />
                                <text
                                  x={padL - 8}
                                  y={y + 3.5}
                                  textAnchor="end"
                                  fontSize="10"
                                  fontFamily="var(--font-mono)"
                                  fill="var(--text-muted)"
                                >
                                  {v}
                                </text>
                              </g>
                            );
                          })}
                          {hoveredPoint && (
                            <line
                              x1={hoveredPoint.x}
                              x2={hoveredPoint.x}
                              y1={padT}
                              y2={padT + innerH}
                              stroke="var(--border-strong)"
                              strokeDasharray="2 3"
                              strokeWidth="1"
                            />
                          )}
                          {areaStr && <polygon points={areaStr} fill="url(#cockpitScoreGrad)" />}
                          {polylineStr && (
                            <polyline
                              points={polylineStr}
                              fill="none"
                              stroke="var(--amber)"
                              strokeWidth="2"
                              strokeLinejoin="round"
                              strokeLinecap="round"
                            />
                          )}
                          {points.map((pt, i) => {
                            const isActive = i === activePointIdx;
                            const tickStep = Math.max(1, Math.floor(points.length / 5));
                            const isFirst = i === 0;
                            const isLast = i === points.length - 1;
                            const showTick =
                              isFirst ||
                              isLast ||
                              (i % tickStep === 0 &&
                                points.length - 1 - i >= Math.max(2, Math.ceil(tickStep * 0.5)));
                            const tickAnchor =
                              points.length > 1 ? (isLast ? 'end' : isFirst ? 'start' : 'middle') : 'middle';
                            return (
                              <g
                                key={pt.date}
                                style={{ cursor: 'pointer' }}
                                onMouseEnter={() => setHoverIdx(i)}
                                onClick={() => onOpenEntity({ kind: 'daily', id: `daily-${pt.date}` })}
                              >
                                <circle cx={pt.x} cy={pt.y} r={10} fill="transparent" />
                                <circle
                                  cx={pt.x}
                                  cy={pt.y}
                                  r={isActive ? 4.8 : 2.8}
                                  fill={isActive ? 'var(--amber)' : 'var(--bg-elev)'}
                                  stroke="var(--amber)"
                                  strokeWidth="2"
                                />
                                {showTick && (
                                  <text
                                    x={pt.x}
                                    y={chartH - 6}
                                    textAnchor={tickAnchor}
                                    fontSize="10"
                                    fontFamily="var(--font-mono)"
                                    fill="var(--text-muted)"
                                  >
                                    {pt.date.slice(5)}
                                  </text>
                                )}
                              </g>
                            );
                          })}
                        </svg>
                      </>
                    )}

                    {pitLatestDailySummary && pitLatestDailySummary.nextAnchors.length > 0 ? (
                      <div className="cockpit-anchors">
                        <div className="cockpit-anchors-head">
                          {t(
                            `最新复盘 (${pitLatestDailySummary.date}) 次日跟踪锚`,
                            `Next-Session Tracking Anchors (${pitLatestDailySummary.date})`
                          )}
                        </div>
                        {pitLatestDailySummary.nextAnchors.slice(0, 5).map((anc, idx) => (
                          <div key={idx} className="cockpit-anchor-item">
                            <span className="cockpit-anchor-bullet" aria-hidden="true" />
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <CardLinkText text={anc} onOpenEntity={onOpenEntity} />
                            </div>
                          </div>
                        ))}
                      </div>
                    ) : isReplaying && ledger.latestDailySummary ? (
                      <div style={{ marginTop: 10 }}>
                        <ReplayMuteNotice moduleName="最新复盘次日跟踪锚" />
                      </div>
                    ) : null}
                  </div>
                </div>
              )}

              {showHighFreq && (
                <div className="cockpit-pane" style={{ order: widgetOrder.indexOf('high_freq_cards') }}>
                  <div className="cockpit-sheet-head">
                    <div className="cockpit-sheet-title-group">
                      <h2 className="cockpit-sheet-title">{t('高频复盘核心卡可信度', 'High-Frequency Rule Credibility')}</h2>
                      <ModuleHelp topic="credibility" />
                      <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                        {isReplaying ? '—' : 'Top 14'}
                      </span>
                    </div>
                    <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('methodology')}>
                      {t('全部卡片', 'All Rules')} <ArrowRight size={12} />
                    </button>
                  </div>

                  <div className="cockpit-table-wrap" style={{ overflowX: 'auto' }}>
                    {isReplaying ? (
                      <div style={{ padding: 16 }}>
                        <ReplayMuteNotice
                          moduleName={t('高频方法论卡片追踪', 'High-Frequency Rule Tracking')}
                          reason={t(
                            '历史态已静默：高频方法论卡片的可信度评分、复盘次数与当前状态仅反映最新实时态，历史回溯下已隐藏。',
                            'Muted in historical replay: rule scores, review counts, and live status badges reflect current state only.'
                          )}
                        />
                      </div>
                    ) : pitHighFreqCards.length === 0 ? (
                      <div className="empty-state" style={{ padding: '42px 18px' }}>
                        <div style={{ fontWeight: 600, color: 'var(--text)', marginBottom: 6 }}>
                          {t('暂无高频复盘方法论卡', 'No high-frequency reviewed rules yet')}
                        </div>
                        <div style={{ fontSize: 13, color: 'var(--text-muted)', marginBottom: 12 }}>
                          {t(
                            '在日度复盘中引用并校准方法论卡片后，此处自动按复盘频次汇总可信度。',
                            'Reference and calibrate rules inside daily reviews to populate this matrix.'
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={isReplaying}
                          title={replayQuickCreateTitle || undefined}
                          onClick={() => guardedQuickCreate('method')}
                        >
                          <Plus size={13} /> {t('新建方法论卡', 'New Rule Card')}
                        </button>
                      </div>
                    ) : (
                      <table className="cockpit-table">
                        <thead>
                          <tr>
                            <th style={{ width: 60 }}>{t('卡号', 'ID')}</th>
                            <th>{t('主题与复盘频次', 'Rule & Reviews')}</th>
                            <th style={{ width: 118 }}>{t('可信度', 'Score')}</th>
                            <th style={{ width: 84 }}>{t('状态', 'Status')}</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pitHighFreqCards.slice(0, 14).map((c) => {
                            const statusMeta = c.isArchived
                              ? { dot: 'cockpit-dot-violet', cls: 'cockpit-status-violet', label: t('封存', 'Archived') }
                              : c.isHighPaused
                              ? { dot: 'cockpit-dot-amber', cls: 'cockpit-status-amber', label: t('高位暂停', 'Paused') }
                              : c.isPendingRetire
                              ? { dot: 'cockpit-dot-crimson', cls: 'cockpit-status-crimson', label: t('待淘汰', 'Retire?') }
                              : { dot: 'cockpit-dot-emerald', cls: 'cockpit-status-emerald', label: t('活跃检验', 'Active') };
                            return (
                              <tr
                                key={c.id}
                                className="clickable"
                                tabIndex={0}
                                onClick={() => onOpenEntity({ kind: 'methodology', id: c.id })}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter' || e.key === ' ') {
                                    e.preventDefault();
                                    onOpenEntity({ kind: 'methodology', id: c.id });
                                  }
                                }}
                              >
                                <td className="mono" style={{ fontWeight: 700, color: 'var(--navy)' }}>
                                  {c.id}
                                </td>
                                <td>
                                  <div style={{ fontWeight: 600, color: 'var(--text)', lineHeight: 1.35 }}>{c.title}</div>
                                  <div className="mono" style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2 }}>
                                    {t(
                                      `${c.reviewCount} 次复盘 / 最近 ${c.latestReviewDate || '-'}`,
                                      `${c.reviewCount}x / ${c.latestReviewDate || '-'}`
                                    )}
                                  </div>
                                </td>
                                <td>
                                  <div className="cockpit-cred-cell">
                                    <div className="cockpit-cred-track">
                                      <div
                                        className="cockpit-cred-fill"
                                        style={{
                                          width: `${Math.round((c.credibilityScore ?? 0) * 100)}%`,
                                          background: credColor(c.credibilityScore),
                                        }}
                                      />
                                    </div>
                                    <span className="cockpit-cred-num">{c.credibilityScore ?? '-'}</span>
                                  </div>
                                </td>
                                <td>
                                  <span className={`cockpit-status ${statusMeta.cls}`}>
                                    <span className={`cockpit-dot ${statusMeta.dot}`} />
                                    {statusMeta.label}
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}

          {/* 5. 治理双栏：待补数据缺口 + 待拍板规则建议 */}
          {isWidgetVisible('gaps_proposals') && (
            <section className="cockpit-split-2" style={{ order: widgetOrder.indexOf('gaps_proposals') }}>
              <div className="cockpit-pane">
                <div className="cockpit-sheet-head">
                  <div className="cockpit-sheet-title-group">
                    <h2 className="cockpit-sheet-title">{t('待补数据缺口', 'Open Data Gaps')}</h2>
                    <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                      {pitLatestDailySummary?.date || '-'}
                    </span>
                  </div>
                  <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    {pitLatestDailySummary?.gaps.length || 0} {t('项', 'items')}
                  </span>
                </div>

                <div>
                  {isReplaying && !pitLatestDailySummary ? (
                    <div style={{ padding: '8px 12px' }}>
                      <ReplayMuteNotice moduleName="待补数据缺口" />
                    </div>
                  ) : (pitLatestDailySummary?.gaps || []).length === 0 ? (
                    <div className="cockpit-calm-line" style={{ color: 'var(--text-secondary)' }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                        <CheckCircle2 size={14} color="var(--emerald)" />
                        {t('当前无登记数据缺口', 'No open data gaps recorded')}
                      </span>
                    </div>
                  ) : (
                    pitLatestDailySummary!.gaps.map((g, idx) => {
                      const isDone = /已补|销项/.test(g);
                      return (
                        <div key={idx} className={`cockpit-gap-row ${isDone ? 'resolved' : ''}`}>
                          <span
                            className={`cockpit-dot ${isDone ? 'cockpit-dot-emerald' : 'cockpit-dot-crimson'}`}
                            style={{ marginTop: 7 }}
                          />
                          <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{g}</span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>

              <div className="cockpit-pane">
                <div className="cockpit-sheet-head">
                  <div className="cockpit-sheet-title-group">
                    <h2 className="cockpit-sheet-title">{t('待拍板规则优化建议', 'Pending Rule Proposals')}</h2>
                    <span className="cockpit-sheet-meta">{t('未采纳不自动执行', 'Manual approval only')}</span>
                  </div>
                  <span className="mono" style={{ fontSize: 13, color: 'var(--text-muted)' }}>
                    {pitPendingSuggestions.length} {t('条', 'items')}
                  </span>
                </div>

                <div className="cockpit-table-wrap" style={{ maxHeight: 330, overflowX: 'auto' }}>
                  {pitPendingSuggestions.length === 0 ? (
                    <div className="cockpit-calm-line" style={{ color: 'var(--text-muted)' }}>
                      {t('暂无待拍板规则建议', 'No pending proposals')}
                    </div>
                  ) : (
                    <table className="cockpit-table">
                      <thead>
                        <tr>
                          <th style={{ width: 42 }}>{t('#', '#')}</th>
                          <th>{t('建议内容', 'Proposal')}</th>
                          <th style={{ width: 78 }}>{t('目标卡', 'Target')}</th>
                          <th className="num-col" style={{ width: 64 }}>
                            {t('佐证', 'Evid.')}
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {pitPendingSuggestions.map((s) => (
                          <tr key={s.num}>
                            <td className="mono" style={{ fontWeight: 700, color: 'var(--violet)' }}>
                              {s.num}
                            </td>
                            <td>
                              <div style={{ fontWeight: 600, color: 'var(--text)', lineHeight: 1.35 }}>{s.name}</div>
                              <div style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 2 }}>{s.summary}</div>
                            </td>
                            <td className="mono" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                              {s.targetCard}
                            </td>
                            <td className="num-col mono" style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
                              {s.evidenceMentions}x
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* 6. 最新三库动态（单一体 3 列发丝线，消灭 3×4=12 个嵌套 list-card 小方框） */}
          {isWidgetVisible('recent_activity') && (
            <section className="cockpit-feed-3" style={{ order: widgetOrder.indexOf('recent_activity') }}>
              <div className="cockpit-feed-col">
                <div className="cockpit-feed-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <span className="cockpit-dot cockpit-dot-teal" />
                    {t('最新产业认知卡', 'Latest Industry Intel')}
                  </span>
                  <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('cognition')}>
                    {t('全部', 'All')} <ArrowRight size={11} />
                  </button>
                </div>
                {pitCognitionCards
                  .slice(-4)
                  .reverse()
                  .map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="cockpit-feed-row"
                      onClick={() => onOpenEntity({ kind: 'cognition', id: c.id })}
                    >
                      <div className="cockpit-feed-row-top">
                        <span className="cockpit-feed-id" style={{ color: 'var(--teal)' }}>
                          C-{c.id}
                        </span>
                        <span className="cockpit-feed-meta">{c.ingestedDate}</span>
                      </div>
                      <div className="cockpit-feed-title">{c.title}</div>
                    </button>
                  ))}
              </div>

              <div className="cockpit-feed-col">
                <div className="cockpit-feed-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <span className="cockpit-dot cockpit-dot-navy" />
                    {t('最新方法论卡片', 'Latest Methodology Rules')}
                  </span>
                  <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('methodology')}>
                    {t('全部', 'All')} <ArrowRight size={11} />
                  </button>
                </div>
                {isReplaying && pitMethodCards.length === 0 ? (
                  <div style={{ padding: '8px 12px' }}>
                    <ReplayMuteNotice moduleName="方法论库动态" />
                  </div>
                ) : (
                  pitMethodCards
                    .slice(-4)
                    .reverse()
                    .map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        className="cockpit-feed-row"
                        onClick={() => onOpenEntity({ kind: 'methodology', id: c.id })}
                      >
                        <div className="cockpit-feed-row-top">
                          <span className="cockpit-feed-id" style={{ color: 'var(--navy)' }}>
                            M-{c.id}
                          </span>
                          <span className="cockpit-feed-meta">{c.system}</span>
                        </div>
                        <div className="cockpit-feed-title">{c.title}</div>
                      </button>
                    ))
                )}
              </div>

              <div className="cockpit-feed-col">
                <div className="cockpit-feed-head">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                    <span className="cockpit-dot cockpit-dot-crimson" />
                    {t('最新冲突矩阵', 'Latest Conflict Matrix')}
                  </span>
                  <button type="button" className="cockpit-link-btn" onClick={() => onNavigateTab('methodology')}>
                    {t('全部', 'All')} <ArrowRight size={11} />
                  </button>
                </div>
                {isReplaying && pitMethodConflicts.length === 0 ? (
                  <div style={{ padding: '8px 12px' }}>
                    <ReplayMuteNotice moduleName="方法论库动态" />
                  </div>
                ) : (
                  pitMethodConflicts
                    .slice(-4)
                    .reverse()
                    .map((cf) => (
                      <button
                        key={cf.id}
                        type="button"
                        className="cockpit-feed-row"
                        onClick={() => onOpenEntity({ kind: 'conflict', id: String(cf.id) })}
                      >
                        <div className="cockpit-feed-row-top">
                          <span className="cockpit-feed-id" style={{ color: 'var(--crimson)' }}>
                            CF-{cf.id}
                          </span>
                          <span className="cockpit-feed-meta">{isReplaying ? '—' : cf.versionTag}</span>
                        </div>
                        <div className="cockpit-feed-title">{cf.title}</div>
                      </button>
                    ))
                )}
              </div>
            </section>
          )}
        </div>

        {/* 页尾紧凑合规与本地工具免责声明 */}
        <ComplianceDisclaimerBanner
          variant="footer"
          showExecutionBoundary={IS_COMMERCIAL_EDITION}
          dismissible={!IS_COMMERCIAL_EDITION}
        />
      </div>
    </div>
  );
};
