import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Bell,
  BellPlus,
  BookOpen,
  Calculator,
  Camera,
  CheckCircle2,
  ClipboardPlus,
  Clock,
  Columns2,
  ExternalLink,
  Flame,
  Loader2,
  Maximize2,
  Minimize2,
  PanelRightClose,
  PanelRightOpen,
  Plus,
  RefreshCw,
  Search,
  Send,
  ShieldAlert,
  Sparkles,
  TrendingUp,
  X,
} from 'lucide-react';
import { api } from '../api';
import { chartEvidenceAtCapture, linkedAnswerEvidence, missingQuestionImageMessage } from './chartEvidenceTurn';
import { useI18n } from '../i18n';
import { ModuleHelp } from './ModuleHelp';
import { CRYPTO_ENABLED, RESEARCH_ONLY_MODE } from '../config/edition';
import type { EntityRef, KlineTimeframe, SecuritySearchItem, XueqiuStockProfileResponse } from '../types';
import { applyChartDrawingsEvent, InteractiveKlineChart, preserveNewerChartDrawings, type ChartDrawingFields } from './InteractiveKlineChart';
import { IntradayVolumeChart } from './IntradayVolumeChart';
import { CompanyResearchTab } from './CompanyResearchTab';
import { MarkdownBlock } from './MarkdownBlock';
import { sanitizeDisplayText } from '../utils/sanitizeDisplayText';

function sanitizeFullscreenText(raw: string | null | undefined): string {
  return sanitizeDisplayText(raw);
}

function unwrapVisionMarkdown(raw: string): string {
  let s = String(raw || '').trim();
  if (!s) return '';
  const fence = s.match(/^```(?:json|markdown|md)?\s*\n([\s\S]*?)\n```$/i);
  if (fence) s = fence[1].trim();
  if (s.startsWith('{') && s.endsWith('}')) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const preferred =
          parsed.markdown ?? parsed.analysis ?? parsed.answerMarkdown ?? parsed.content ?? parsed.answer ?? parsed.report ?? parsed.text;
        if (typeof preferred === 'string' && preferred.trim()) {
          s = preferred.trim();
        } else {
          const strVals = Object.values(parsed)
            .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
            .map((v) => v.trim());
          if (strVals.length === 1) s = strVals[0];
          else if (strVals.length > 1) s = strVals.join('\n\n');
        }
      }
    } catch {
      const m = s.match(/^\{\s*"[^"]+"\s*:\s*"([\s\S]+?)"\s*\}?\s*$/);
      if (m) s = m[1].replace(/\\n/g, '\n').replace(/\\t/g, '\t').replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim();
    }
  }
  if (!s.includes('\n') && s.includes('\\n')) s = s.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
  return s.trim();
}
import { OrderBookPanel } from './OrderBookPanel';
import { TradePlanCardModal } from './TradePlanCardModal';
import { AttachAlertToPlanModal } from './AttachAlertToPlanModal';
import { triggerXueqiuLoginWindow } from './XueqiuLoginModal';
import { useSlimeBotCore } from '../contexts/SlimeBotContext';
import { useReplay } from '../contexts/ReplayContext';
import {
  createEvidenceSnapshot,
  formatAlertConditionSummary,
  formatAlertSourceLabel,
  snapshotRecordToDraftContext,
} from '../services/phase1-client';
import type {
  AttachedAlertEvidence,
  EvidenceSnapshotCreatePayload,
  QuickAnalyzeHandoffContext,
} from '../types/phase1-evidence';

interface StockFullscreenModalProps {
  queryOrSecid: string;
  standalone?: boolean;
  alertContext?: AttachedAlertEvidence | null;
  onOpenAttachAlert?: (alert: AttachedAlertEvidence) => void;
  onClose: () => void;
  onChangeTarget: (nextQueryOrSecid: string, nextName?: string) => void;
  onTargetResolved?: (info: { secid: string; code: string; name: string }) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onQuickAnalyzeStock?: (
    queryLabel: string,
    dimension?: 'industry' | 'technical' | 'theme' | 'leader',
    handoffContext?: QuickAnalyzeHandoffContext
  ) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

interface VisionChatItem {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  replyTo?: string;
  evidence?: EvidenceSnapshotCreatePayload;
  analyzedAt?: string;
  keyTelemetry?: Record<string, unknown>;
  visionMode?: 'multimodal' | 'quant_grounded_text';
  visionNotice?: string;
  providerLabel?: string;
  model?: string;
  latencyMs?: number;
  disclaimer?: string;
  createdAt: string;
}

/**
 * 将当前全屏图表视口内的所有 canvas（klinecharts 多层主/副图画布）合成为单张高清 PNG
 * 用于发给多模态大模型做实时「识图解盘」
 */
async function captureChartStageSnapshot(stageEl: HTMLDivElement | null, tab: 'kline' | 'intraday'): Promise<string | null> {
  if (!stageEl) return null;
  const canvases = Array.from(stageEl.querySelectorAll('canvas')).filter((c) => c.width > 0 && c.height > 0);
  const svg = tab === 'intraday' ? stageEl.querySelector('svg[viewBox]') : null;
  if (tab === 'intraday' ? !svg : !canvases.length) return null;
  const stageRect = stageEl.getBoundingClientRect();
  if (stageRect.width < 60 || stageRect.height < 60) return null;

  const maxW = 1280;
  const scale = Math.min(1.5, maxW / Math.max(1, stageRect.width));
  const outW = Math.round(stageRect.width * scale);
  const outH = Math.round(stageRect.height * scale);

  const off = document.createElement('canvas');
  off.width = outW;
  off.height = outH;
  const ctx = off.getContext('2d');
  if (!ctx) return null;

  const computedBg = window.getComputedStyle(stageEl).backgroundColor;
  ctx.fillStyle = computedBg && computedBg !== 'rgba(0, 0, 0, 0)' ? computedBg : '#0f172a';
  ctx.fillRect(0, 0, outW, outH);

  let drewChart = false;
  if (svg) {
    // Freeze the SVG before decoding so a later quote or layout change cannot alter the image.
    const rect = svg.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const frozenSvg = svg.cloneNode(true) as SVGSVGElement;
    frozenSvg.style.width = rect.width + 'px';
    frozenSvg.style.height = rect.height + 'px';
    frozenSvg.setAttribute('width', String(rect.width));
    frozenSvg.setAttribute('height', String(rect.height));
    const svgStyle = getComputedStyle(svg);
    const xml = new XMLSerializer().serializeToString(frozenSvg).replace(/var\((--[\w-]+)\)/g,
      (match, name: string) => svgStyle.getPropertyValue(name).trim() || match);
    const image = new Image();
    try {
      image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(xml);
      await image.decode();
      ctx.drawImage(image, (rect.left - stageRect.left) * scale, (rect.top - stageRect.top) * scale,
        rect.width * scale, rect.height * scale);
      drewChart = true;
    } catch {
      return null;
    }
  } else {
    for (const cv of canvases) {
      try {
        const r = cv.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const dx = (r.left - stageRect.left) * scale;
        const dy = (r.top - stageRect.top) * scale;
        const dw = r.width * scale;
        const dh = r.height * scale;
        ctx.drawImage(cv, dx, dy, dw, dh);
        drewChart = true;
      } catch {
        // ignore tainted or unready canvas layers
      }
    }
  }
  try {
    return drewChart ? off.toDataURL('image/png') : null;
  } catch {
    return null;
  }
}

export const StockFullscreenModal: React.FC<StockFullscreenModalProps> = ({
  queryOrSecid,
  standalone = false,
  alertContext = null,
  onOpenAttachAlert,
  onClose,
  onChangeTarget,
  onTargetResolved,
  onOpenEntity,
  onQuickAnalyzeStock,
  onToast,
}) => {
  const { t, pctColor, formatPrice, formatPct, marketBadgeLabel, currencySymbol } = useI18n();
  const { watchState, addPriceAlertQuick, deleteWatchAlertQuick, setContextPill } = useSlimeBotCore();
  const { isReplaying, asOfDate: replayAsOfDate, exitReplay } = useReplay();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const chartStageRef = useRef<HTMLDivElement | null>(null);
  const onTargetResolvedRef = useRef(onTargetResolved);
  onTargetResolvedRef.current = onTargetResolved;

  const [timeframe, setTimeframe] = useState<KlineTimeframe>('day');
  const [chartTab, setChartTab] = useState<'kline' | 'intraday'>('kline');
  const [companyResearchOpen, setCompanyResearchOpen] = useState(false);
  const [splitResearchOpen, setSplitResearchOpen] = useState(false);
  const [splitPaneTab, setSplitPaneTab] = useState<'company' | 'ai_vision'>('company');
  // 默认纯净铺满全屏 K 线，右侧情报/盘口/三库/AI识图/雪球抽屉按需一键展开
  const [rightDrawerOpen, setRightDrawerOpen] = useState(false);
  const [rightTab, setRightTab] = useState<'ai_vision' | 'book' | 'tech' | 'anomaly' | 'library' | 'xueqiu' | 'alert'>('book');
  const [isNativeFs, setIsNativeFs] = useState(false);
  const [showPlanCard, setShowPlanCard] = useState(false);

  // 雪球个股档案（盘前盘后/财务摘要/热门讨论/公告）
  const [xqProfile, setXqProfile] = useState<XueqiuStockProfileResponse | null>(null);
  const [xqLoading, setXqLoading] = useState(false);
  const [xqError, setXqError] = useState<string | null>(null);

  // 原地 AI 实时识图解盘状态
  const [visionMessages, setVisionMessages] = useState<VisionChatItem[]>([]);
  const [selectedVisionAnswerId, setSelectedVisionAnswerId] = useState<string | null>(null);
  const [visionQuestion, setVisionQuestion] = useState('');
  const [visionLoading, setVisionLoading] = useState(false);
  const visionBusyRef = useRef(false);
  const transferBusyRef = useRef(false);
  const liveQueryRef = useRef('');
  liveQueryRef.current = isReplaying ? '' : queryOrSecid;
  const [visionError, setVisionError] = useState<string | null>(null);
  const [freezingEvidence, setFreezingEvidence] = useState(false);
  const [showAttachAlertModal, setShowAttachAlertModal] = useState(false);
  const [attachedAlertHypoId, setAttachedAlertHypoId] = useState<string | null>(null);
  const visionSeqRef = useRef(0);

  const [dossier, setDossier] = useState<any | null>(null);
  const activeRequestKey = `${queryOrSecid}::${timeframe}`;
  const drawingSecid: string | undefined = dossier?._requestKey === activeRequestKey ? dossier.target?.secid : undefined;

  const targetSecidForAlerts = dossier?.target?.secid;
  const targetBotPriceAlerts = useMemo(
    () =>
      (watchState?.alertsStore?.alerts || [])
        .filter(
          (a) =>
            a.secid === targetSecidForAlerts &&
            (a.condition === 'price_above' || a.condition === 'price_below') &&
            a.enabled
        )
        .map((a) => ({
          id: a.id,
          price: a.threshold,
          condition: a.condition as 'price_above' | 'price_below',
          note: a.note,
        })),
    [watchState?.alertsStore?.alerts, targetSecidForAlerts]
  );

  useEffect(() => {
    const onDrawingsBus = (ev: Event) => {
      setDossier((prev: any) => {
        if (prev?._requestKey !== activeRequestKey || prev.target?.secid !== drawingSecid || !prev.technical) return prev;
        const technical = applyChartDrawingsEvent(prev.technical, ev, drawingSecid, timeframe);
        return technical === prev.technical ? prev : { ...prev, technical };
      });
    };
    window.addEventListener('srw-chart-drawings-changed', onDrawingsBus);
    return () => window.removeEventListener('srw-chart-drawings-changed', onDrawingsBus);
  }, [activeRequestKey, drawingSecid, timeframe]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onCaptured = () => {
      if (isReplaying) return;
      const sec = dossier?.target?.secid;
      if (sec && rightTab === 'xueqiu') {
        setXqLoading(true);
        setXqError(null);
        api
          .getXueqiuStockProfile(sec, true)
          .then((res) => setXqProfile(res))
          .catch((err: any) => setXqError(err.message || '雪球档案加载失败'))
          .finally(() => setXqLoading(false));
      }
    };
    window.addEventListener('srw-xueqiu-session-captured', onCaptured);
    return () => window.removeEventListener('srw-xueqiu-session-captured', onCaptured);
  }, [dossier?.target?.secid, isReplaying, rightTab]);

  // Top global search + Eastmoney hot ranks dropdown
  const [searchQ, setSearchQ] = useState('');
  const [searchResults, setSearchResults] = useState<SecuritySearchItem[]>([]);
  const [searchUnresolved, setSearchUnresolved] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [hotRanks, setHotRanks] = useState<any[]>([]);

  // Quick Bot watch alert form
  const [alertCond, setAlertCond] = useState<'price_above' | 'price_below' | 'pct_above' | 'pct_below' | 'vol_ratio_above'>('price_above');
  const [alertThreshold, setAlertThreshold] = useState('');
  const [alertNote, setAlertNote] = useState('');
  const [alertWebhook, setAlertWebhook] = useState(false);
  const [savingAlert, setSavingAlert] = useState(false);

  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      loadSeqRef.current += 1;
    };
  }, []);

  const loadDossier = useCallback(
    async (q: string, tf: KlineTimeframe) => {
      if (isReplaying) {
        loadSeqRef.current += 1;
        setDossier(null);
        setXqProfile(null);
        setXqError(null);
        setError(null);
        setLoading(false);
        return;
      }
      const reqSeq = ++loadSeqRef.current;
      const reqKey = `${q}::${tf}`;
      setLoading(true);
      setError(null);
      try {
        const res = await api.getStockFullscreenDossier(q, tf);
        if (!mountedRef.current || reqSeq !== loadSeqRef.current) return;
        setDossier((prev: any) => {
          const previousTechnical: ChartDrawingFields | null =
            prev?._requestKey === reqKey && prev.target?.secid === res.target?.secid ? prev.technical ?? null : null;
          return {
            ...res,
            _requestKey: reqKey,
            technical: res.technical && res.target?.secid
              ? preserveNewerChartDrawings(res.technical, previousTechnical, res.target.secid, tf)
              : res.technical,
          };
        });
        if (res?.target?.secid) {
          setXqProfile(null);
          setXqError(null);
          setContextPill({
            label: `${res.target.name} ${res.target.code}`,
            secid: res.target.secid,
            code: res.target.code,
            name: res.target.name,
            price: res?.technical?.indicators?.price ?? null,
          });
          onTargetResolvedRef.current?.({
            secid: res.target.secid,
            code: res.target.code || res.target.secid.replace(/^\d+\./, ''),
            name: res.target.name || '',
          });
        }
        // 仅在日线且实时报价已核验（quoteMeta.verified === true）时自动预填默认预警阈值，绝不把回退的旧 K 线收盘价当作实时报价预填！
        const liveQuoteVerified = Boolean(res?.technical?.quoteMeta?.verified === true);
        const verifiedLivePx =
          tf === 'day' &&
          liveQuoteVerified &&
          res?.technical?.quoteMeta?.livePrice != null &&
          Number.isFinite(Number(res.technical.quoteMeta.livePrice)) &&
          Number(res.technical.quoteMeta.livePrice) > 0
            ? Number(res.technical.quoteMeta.livePrice)
            : null;
        if (verifiedLivePx != null) {
          setAlertThreshold(String(Number((verifiedLivePx * 1.03).toFixed(verifiedLivePx >= 100 ? 2 : 3))));
        } else {
          setAlertThreshold('');
        }
      } catch (err: any) {
        if (!mountedRef.current || reqSeq !== loadSeqRef.current) return;
        setError(sanitizeFullscreenText(err?.message) || '加载标的详情失败');
      } finally {
        if (mountedRef.current && reqSeq === loadSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [isReplaying, setContextPill]
  );

  useEffect(() => {
    loadDossier(queryOrSecid, timeframe);
  }, [queryOrSecid, timeframe, loadDossier]);

  // 切换标的时立即重置 AI 识图会话、预警阈值与交易计划卡状态，严防前一只标的阈值/价格串票残留
  useEffect(() => {
    visionSeqRef.current += 1;
    setVisionMessages([]);
    setSelectedVisionAnswerId(null);
    setAlertThreshold('');
    setAlertNote('');
    setShowPlanCard(false);
    setShowAttachAlertModal(false);
    visionBusyRef.current = false;
    setVisionError(null);
    setVisionLoading(false);
  }, [queryOrSecid]);

  useEffect(() => {
    setAttachedAlertHypoId(null);
  }, [alertContext?.alertId]);

  const isTargetSynced = Boolean(dossier && dossier._requestKey === activeRequestKey && !loading);
  const syncedDossier = isTargetSynced ? dossier : null;
  const tech = syncedDossier?.technical;
  const target = syncedDossier?.target;
  const ind = tech?.indicators;
  const anomaly = syncedDossier?.anomaly;
  const links = syncedDossier?.threeLibraryLinks;

  const activeAlertContext =
    !isReplaying &&
    alertContext &&
    (!target?.secid ||
      !alertContext.secid ||
      target.secid === alertContext.secid ||
      (target.code && alertContext.code && target.code === alertContext.code))
      ? alertContext
      : null;

  const captureCurrentEvidence = useCallback(async (): Promise<EvidenceSnapshotCreatePayload> => {
    if (!syncedDossier?.technical || !target || isReplaying || liveQueryRef.current !== queryOrSecid) {
      throw new Error('当前标的和周期的数据尚未就绪，请在行情载入后重试。');
    }
    if (chartStageRef.current?.querySelector('[data-chart-blind-replay="true"]')) {
      throw new Error('当前为盲测回放。请先结束盲测，再使用实时识图或转交当前图。');
    }
    const evidence = chartEvidenceAtCapture(syncedDossier.technical, syncedDossier.intraday, chartTab, timeframe, new Date().toISOString());
    const image = await captureChartStageSnapshot(chartStageRef.current, chartTab);
    return { ...evidence, imageDataUrl: image, imageMimeType: image ? 'image/png' : null };
  }, [syncedDossier, target, isReplaying, queryOrSecid, chartTab, timeframe]);

  const runLiveChartVision = useCallback(
    async (promptOverride?: string) => {
      if (isReplaying || !target || visionBusyRef.current) return;
      visionBusyRef.current = true;
      const reqSeq = ++visionSeqRef.current;
      const isCurrent = () => mountedRef.current && reqSeq === visionSeqRef.current && liveQueryRef.current === queryOrSecid;
      const targetSecid = target.secid;
      const questionId = 'question-' + reqSeq;
      const question = String(promptOverride ?? visionQuestion).trim();
      setVisionLoading(true);
      setVisionError(null);
      try {
        const evidence = await captureCurrentEvidence();
        if (!isCurrent()) return;
        const userLabel =
          question ||
          t(
            `请识图解读当前 ${target.name || targetSecid} (${chartTab === 'intraday' ? '分时' : timeframe}) 的形态、量价与关键支撑压力位`,
            `Analyze current ${target.name || targetSecid} chart structure & levels`
          );

        const historyForApi = visionMessages.slice(-6).map((m) => ({ role: m.role, content: m.content }));
        setVisionMessages((prev) => [
          ...prev,
          {
            id: questionId,
            role: 'user',
            content: userLabel,
            evidence,
            createdAt: new Date(evidence.capturedAt!).toLocaleTimeString(),
          },
        ]);
        if (promptOverride === undefined) setVisionQuestion('');
        const res = await api.analyzeChartVision({
          secid: targetSecid,
          query: queryOrSecid,
          timeframe,
          chartTab,
          imageBase64: evidence.imageDataUrl || undefined,
          imageMimeType: 'image/png',
          userQuestion: userLabel,
          history: historyForApi,
        });
        if (!isCurrent()) return;
        setVisionMessages((prev) => [
          ...prev,
          {
            id: `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
            role: 'assistant',
            replyTo: questionId,
            analyzedAt: res.analyzedAt,
            keyTelemetry: res.keyTelemetry,
            content: res.answerMarkdown,
            visionMode: res.visionMode,
            visionNotice: res.visionNotice,
            providerLabel: res.providerLabel,
            model: res.model,
            latencyMs: res.latencyMs,
            disclaimer: res.disclaimer,
            createdAt: new Date().toLocaleTimeString(),
          },
        ]);
      } catch (err: any) {
        if (!isCurrent()) return;
        const msg = sanitizeFullscreenText(err?.message) || 'AI 识图解盘调用失败，请检查右上角「AI 引擎」配置';
        setVisionError(msg);
        onToast(msg, 'error');
      } finally {
        if (mountedRef.current && reqSeq === visionSeqRef.current) {
          visionBusyRef.current = false;
          setVisionLoading(false);
        }
      }
    },
    [captureCurrentEvidence, chartTab, target, isReplaying, onToast, queryOrSecid, t, timeframe, visionMessages, visionQuestion]
  );

  const handleOpenInPlaceAiVision = useCallback(() => {
    if (isReplaying) return;
    setRightTab('ai_vision');
    setRightDrawerOpen(true);
    // 若尚无本标的解盘记录，先截取当前画面（等抽屉布局动画前立刻抓纯净宽屏画布！）并自动触发首次识图
    if (visionMessages.length === 0 && !visionLoading) {
      void runLiveChartVision('请结合当前图表截图与实时量价数据，解读最新 K 线形态与趋势结构、量价动能、关键支撑/压力与防守位，以及风险信号。');
    }
  }, [isReplaying, runLiveChartVision, visionLoading, visionMessages.length]);

  useEffect(() => {
    if (isReplaying || RESEARCH_ONLY_MODE) {
      setHotRanks([]);
      return;
    }
    api.getHotRankBoard(12).then((r) => setHotRanks(r.items || [])).catch(() => {});
  }, [isReplaying]);

  useEffect(() => {
    const onFsChange = () => setIsNativeFs(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (e.defaultPrevented) return;
        if (searchOpen) {
          e.preventDefault();
          setSearchOpen(false);
          return;
        }
        if (showAttachAlertModal) {
          e.preventDefault();
          setShowAttachAlertModal(false);
          return;
        }
        if (showPlanCard) {
          e.preventDefault();
          setShowPlanCard(false);
          return;
        }
        if (document.fullscreenElement) {
          e.preventDefault();
          document.exitFullscreen().catch(() => {});
          return;
        }
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose, searchOpen, showAttachAlertModal, showPlanCard]);

  useEffect(() => {
    const q = searchQ.trim();
    setSearchUnresolved(false);
    if (isReplaying || !q) {
      setSearchResults([]);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      api.searchSecurities(q).then((r) => {
        if (!current) return;
        setSearchResults(r.items || []);
        setSearchUnresolved(Boolean(r.unresolved));
      }).catch(() => {
        if (!current) return;
        setSearchResults([]);
        setSearchUnresolved(true);
      });
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  }, [isReplaying, searchQ]);

  const toggleNativeFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await (rootRef.current || document.documentElement).requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      onToast('当前窗口环境不支持系统原生全屏，已处于窗口全屏铺满模式');
    }
  };

  const handleAddToWatchlist = async () => {
    if (!syncedDossier?.target) {
      onToast(t('标的正在切换同步中，请稍候再加入自选', 'Target is still syncing, please wait'), 'warning');
      return;
    }
    try {
      const target = syncedDossier.target;
      const res = await api.addWatchlistItem(
        {
          secid: target.secid,
          code: target.code,
          secuCode: target.secuCode,
          name: target.name,
          marketKind: target.marketKind,
          currency: target.currency,
          group:
            CRYPTO_ENABLED && target.marketKind === 'CRYPTO'
              ? '加密货币 24/7'
              : target.marketKind === 'FUT'
              ? '全球期货'
              : `${marketBadgeLabel(target.marketKind)}自选`,
          note: '',
        },
        false
      );
      if (res.alreadyExists) {
        onToast(t(`${target.name} 已在自选列表中`, `${target.name} is already in watchlist`), 'info');
      } else {
        onToast(t(`已将 ${target.name} (${target.secuCode}) 加入自选看板`, `Added ${target.name} to watchlist`), 'success');
      }
    } catch (err: any) {
      onToast(sanitizeFullscreenText(err?.message) || '加入自选失败', 'error');
    }
  };

  const handleCreateBotAlert = async () => {
    if (!syncedDossier?.target) {
      onToast(t('标的正在切换中，请等待最新行情加载完成后再设定预警', 'Target is switching; wait for live quote before setting alert'), 'warning');
      return;
    }
    const rawTh = alertThreshold.trim();
    const val = rawTh ? Number(rawTh) : Number.NaN;
    if (!Number.isFinite(val)) {
      onToast(t('请输入合法的非空触发数值', 'Please enter a valid non-empty threshold number'), 'warning');
      return;
    }
    if ((alertCond === 'price_above' || alertCond === 'price_below') && val <= 0) {
      onToast(t('价格预警阈值必须大于 0', 'Price alert threshold must be > 0'), 'warning');
      return;
    }
    setSavingAlert(true);
    try {
      await api.mutateBotWatchAlert({
        secid: syncedDossier.target.secid,
        code: syncedDossier.target.code,
        secuCode: syncedDossier.target.secuCode,
        name: syncedDossier.target.name,
        marketKind: syncedDossier.target.marketKind,
        currency: syncedDossier.target.currency,
        condition: alertCond,
        threshold: val,
        note: alertNote,
        notifyWebhook: alertWebhook,
      });
      onToast(t(`已为 ${syncedDossier.target.name} 设定 Bot 盯盘预警！触发时将主动推送给你`, `Bot watch alert saved for ${syncedDossier.target.name}!`), 'success');
      setAlertNote('');
    } catch (err: any) {
      onToast(sanitizeFullscreenText(err?.message) || '保存预警失败', 'error');
    } finally {
      setSavingAlert(false);
    }
  };

  const latestAssistantVisionId = (() => {
    for (let i = visionMessages.length - 1; i >= 0; i -= 1) {
      if (visionMessages[i].role === 'assistant') return visionMessages[i].id;
    }
    return null;
  })();
  const effectiveSelectedVisionId = selectedVisionAnswerId ?? latestAssistantVisionId;

  const selectedAnswer = visionMessages.find(message => message.id === effectiveSelectedVisionId);
  const previewQuestion = selectedAnswer
    ? visionMessages.find(message => message.id === selectedAnswer.replyTo)
    : [...visionMessages].reverse().find(message => message.role === 'user');
  const previewEvidence = previewQuestion?.evidence;
  const missingSelectedImage = Boolean(selectedAnswer && !previewEvidence?.imageDataUrl);
  const transferLabel = selectedAnswer
    ? t('转入台账深度研判', 'Transfer Q&A to ledger')
    : t('转入台账（仅当前图）', 'Transfer chart only to ledger');
  const transferTitle = missingSelectedImage ? missingQuestionImageMessage
    : t('将所选回答及提问时的原图转入台账。无问答时仅转当前图。', 'Transfer the selected answer with its original chart, or just the current chart.');


  const handleTransferToLedgerDraft = async () => {
    if (!onQuickAnalyzeStock || !target || isReplaying || visionBusyRef.current || transferBusyRef.current) return;
    transferBusyRef.current = true;
    setFreezingEvidence(true);
    try {
      const evidence = effectiveSelectedVisionId
        ? linkedAnswerEvidence(visionMessages, effectiveSelectedVisionId, target.secid)
        : await captureCurrentEvidence();
      if (!mountedRef.current || liveQueryRef.current !== queryOrSecid) return;
      if (!evidence.imageDataUrl) {
        throw new Error('当前图表没有可保存的原图。请等待图表载入后重试。');
      }
      if (evidence.selectedAnswer) evidence.selectedAnswer = unwrapVisionMarkdown(evidence.selectedAnswer);
      const created = await createEvidenceSnapshot(evidence);
      if (!mountedRef.current || liveQueryRef.current !== queryOrSecid) return;

      if (!created.snapshot.imageSha256 || !created.blobUrl) {
        throw new Error('图表证据未返回可读取的原图，无法转入台账。');
      }
      const evidenceSummary = snapshotRecordToDraftContext(created.snapshot, created.blobUrl);
      const handoffContext: QuickAnalyzeHandoffContext = {
        evidenceSnapshotId: created.snapshot.id,
        evidenceSummary,
        alertContext: activeAlertContext,
      };
      onToast(
        t(
          `已冻结不可变看图证据 ${created.snapshot.id}（零额外 Token 消耗），正在转入台账研判草稿`,
          `Frozen chart evidence ${created.snapshot.id}; transferring to judgment draft`
        ),
        'success'
      );
      if (!standalone) onClose();
      onQuickAnalyzeStock(`${target.name} (${target.secuCode})`, undefined, handoffContext);
    } catch (err: any) {
      onToast(
        sanitizeFullscreenText(err?.message) || t('保存不可变看图证据快照失败，未转入草稿', 'Failed to freeze evidence snapshot'),
        'error'
      );
    } finally {
      transferBusyRef.current = false;
      if (mountedRef.current) setFreezingEvidence(false);
    }
  };

  return (
    <div
      ref={rootRef}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100vw',
        height: '100vh',
        zIndex: 'var(--z-fullscreen)' as unknown as number,
        background: 'var(--bg)',
        color: 'var(--text)',
        display: 'flex',
        flexDirection: 'column',
        overflow: 'hidden',
      }}
    >
      {/* Slim 44px Edge-to-Edge Fullscreen Command Bar */}
      <div
        style={{
          minHeight: 44,
          flexShrink: 0,
          padding: '5px 12px',
          background: 'var(--bg-elev)',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          gap: 10,
          flexWrap: 'wrap',
        }}
      >
        {/* Global Ticker Search + Hot Rank Dropdown */}
        {isReplaying ? (
          <span className="cockpit-status cockpit-status-amber mono" style={{ fontSize: 11.5 }}>
            <span className="cockpit-dot cockpit-dot-amber" />
            ◷ {t(`历史回溯态 (${replayAsOfDate}) · 公司情报只读`, `Replay (${replayAsOfDate}) · Read-only Company Intel`)}
          </span>
        ) : (
        <div style={{ position: 'relative', width: 224, flexShrink: 0 }}>
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              border: '1px solid var(--border-strong)',
              borderRadius: 7,
              padding: '3px 8px',
              background: 'var(--bg-soft)',
            }}
          >
            <Search size={13} color="var(--text-muted)" />
            <input
              value={searchQ}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => setTimeout(() => setSearchOpen(false), 180)}
              onChange={(e) => setSearchQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && searchQ.trim()) {
                  if (e.nativeEvent.isComposing) return;
                  const query = searchQ.trim();
                  const key = query.toUpperCase();
                  const exact = searchResults.filter(hit => hit.secid &&
                    [hit.secid, hit.secuCode, hit.code].some(value => value?.toUpperCase() === key));
                  if (exact.length === 1) onChangeTarget(exact[0].secid, exact[0].name);
                  else onChangeTarget(query);
                  setSearchOpen(false);
                }
              }}
              placeholder={
                CRYPTO_ENABLED
                  ? t('快切标的（代码/名称/期货/BTC）...', 'Switch ticker...')
                  : t('快切标的（A股/美港欧亚/期货）...', 'Switch ticker...')
              }
              style={{ border: 'none', outline: 'none', background: 'transparent', fontSize: 12, width: '100%', color: 'var(--text)' }}
            />
          </div>
          {searchOpen && (
            <div
              style={{
                position: 'absolute',
                top: '100%',
                left: 0,
                width: 340,
                marginTop: 4,
                background: 'var(--bg-elev)',
                border: '1px solid var(--border-strong)',
                borderRadius: 9,
                boxShadow: 'var(--shadow-lg)',
                maxHeight: 360,
                overflowY: 'auto',
                zIndex: 40,
                padding: 8,
              }}
            >
              {searchQ.trim() ? (
                searchResults.length > 0 ? (
                  searchResults.map((s) => (
                    <button
                      key={s.secid}
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ width: '100%', justifyContent: 'space-between', marginBottom: 2 }}
                      onMouseDown={() => {
                        onChangeTarget(s.secid, s.name);
                        setSearchQ('');
                        setSearchOpen(false);
                      }}
                    >
                      <span>
                        <strong>{s.name}</strong> <span className="mono" style={{ opacity: 0.7 }}>{s.secuCode}</span>
                      </span>
                      <span className="badge badge-navy" style={{ fontSize: 10 }}>{marketBadgeLabel(s.marketKind)}</span>
                    </button>
                  ))
                ) : (
                  <div style={{ padding: 8, fontSize: 12, color: 'var(--text-muted)' }}>
                    {searchUnresolved
                      ? t('暂未从名册或行情源核验该标的，可按回车尝试直接解析。', 'The roster and quote providers could not verify this symbol yet. Press Enter to try resolving it directly.')
                      : t('按回车直接尝试解析：', 'Press Enter to resolve: ') + searchQ}
                  </div>
                )
              ) : (
                <div>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 4 }}>
                    <Flame size={12} color="var(--crimson)" /> {t('实时人气热股（点击直达全屏 K 线）', 'Hot Stocks')}
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4 }}>
                    {hotRanks.slice(0, 10).map((h) => (
                      <button
                        key={h.secid}
                        type="button"
                        className="btn btn-sm"
                        style={{ justifyContent: 'space-between', padding: '4px 7px' }}
                        onMouseDown={() => {
                          onChangeTarget(h.secid, h.name);
                          setSearchOpen(false);
                        }}
                      >
                        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          <b style={{ color: 'var(--amber)', marginRight: 4 }}>{h.rank}</b>{h.name}
                        </span>
                        <span className="mono num" style={{ color: pctColor(h.pct), fontWeight: 700, fontSize: 11 }}>{formatPct(h.pct)}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
        )}

        {/* Live Quote Strip */}
        {!isReplaying && target && ind && (
          <div className="num" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
            <span className="badge badge-navy" style={{ fontSize: 10.5 }}>{marketBadgeLabel(target.marketKind)}</span>
            <strong style={{ fontSize: 15, color: 'var(--text)' }}>{target.name}</strong>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{target.secuCode}</span>
            <span className="mono" style={{ fontSize: 16.5, fontWeight: 800, color: pctColor(ind.pct) }}>
              {formatPrice(ind.price, target.currency)}
            </span>
            <span className="mono" style={{ fontSize: 13, fontWeight: 700, color: pctColor(ind.pct) }}>
              {formatPct(ind.pct)}
            </span>
            {dossier?.xueqiuSupplement?.extendedQuote?.price != null && (
              <span
                className="mono num"
                style={{
                  fontSize: 11.5,
                  padding: '1px 6px',
                  border: '1px solid var(--border-strong)',
                  color: pctColor(dossier.xueqiuSupplement.extendedQuote.pct),
                  fontWeight: 700,
                }}
                title={`雪球补充行情 · ${dossier.xueqiuSupplement.extendedQuote.marketStatus || ''} ${dossier.xueqiuSupplement.extendedQuote.time || ''}`}
              >
                {dossier.xueqiuSupplement.extendedQuote.label || '盘前/盘后'}{' '}
                {formatPrice(dossier.xueqiuSupplement.extendedQuote.price, target.currency)}{' '}
                {formatPct(dossier.xueqiuSupplement.extendedQuote.pct)}
              </span>
            )}
            <span className="badge badge-muted" style={{ fontSize: 10.5 }}>{ind.trendRegime}</span>
            {anomaly && anomaly.riskLevel !== 'safe' && (
              <span className="badge badge-crimson" style={{ fontSize: 10.5 }}>
                <ShieldAlert size={11} /> {anomaly.statusText}
              </span>
            )}
          </div>
        )}

        {/* Chart Mode Switch + Right Actions */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, marginLeft: 'auto', flexWrap: 'wrap' }}>
          <ModuleHelp topic="stockTerminal" />
          {isReplaying && <button type="button" className="btn btn-sm" onClick={exitReplay}>
            {t('返回最新', 'Exit Replay')}
          </button>}
          {!isReplaying && (
            <>
              <div className="seg-tabs" style={{ padding: 2 }}>
                <button
                  type="button"
                  className={`seg-tab ${!companyResearchOpen && !splitResearchOpen && chartTab === 'kline' ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  onClick={() => { setCompanyResearchOpen(false); setSplitResearchOpen(false); setChartTab('kline'); }}
                >
                  <TrendingUp size={12} /> {t('全屏 K 线', 'K-Line')}
                </button>
                <button
                  type="button"
                  className={`seg-tab ${!companyResearchOpen && !splitResearchOpen && chartTab === 'intraday' ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  onClick={() => { setCompanyResearchOpen(false); setSplitResearchOpen(false); setChartTab('intraday'); }}
                >
                  <Activity size={12} /> {t('全屏分时', 'Intraday')}
                </button>
                <button
                  type="button"
                  className={`seg-tab ${splitResearchOpen ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  aria-pressed={splitResearchOpen}
                  title={t('左 K 线图表 + 右公司投研/AI 研判并排分屏，看研报不再遮挡或关闭 K 线', 'Side-by-side K-Line + Company Research / AI Vision split pane')}
                  onClick={() => {
                    setCompanyResearchOpen(false);
                    setSplitResearchOpen((v) => !v);
                    setRightDrawerOpen(false);
                  }}
                >
                  <Columns2 size={12} /> {t('图+研分屏', 'Split Research')}
                </button>
                <button
                  type="button"
                  className={`seg-tab ${companyResearchOpen && !splitResearchOpen ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  aria-pressed={companyResearchOpen && !splitResearchOpen}
                  onClick={() => { setSplitResearchOpen(false); setCompanyResearchOpen(true); }}
                >
                  <BookOpen size={12} /> {t('公司投研', 'Company Research')}
                </button>
              </div>

              {target?.marketKind === 'CN' && (
                <button type="button" className="btn btn-sm" disabled={!syncedDossier} onClick={() => setShowPlanCard(true)} title="A股仓位与硬止损交易计划卡">
                  <Calculator size={12} /> {t('计划卡', 'Plan')}
                </button>
              )}
              <button type="button" className="btn btn-sm" disabled={!syncedDossier} onClick={handleAddToWatchlist}>
                <Plus size={12} /> {t('加自选', 'Watch')}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                disabled={!syncedDossier}
                onClick={() => {
                  setRightTab('alert');
                  setRightDrawerOpen(true);
                }}
              >
                <BellPlus size={12} /> {t('预警', 'Alert')}
              </button>
              {target && (
                <button
                  type="button"
                  className={`btn btn-sm ${rightDrawerOpen && rightTab === 'ai_vision' ? 'btn-teal' : 'btn-primary'}`}
                  disabled={companyResearchOpen}
                  onClick={handleOpenInPlaceAiVision}
                  title={t('原地截屏实时识图解读当前走势（不离开全屏 K 线，内部可随时转入台账深度研判）', 'In-page AI live chart vision analysis')}
                >
                  <Sparkles size={12} /> {t('AI 识图解盘', 'AI Vision')}
                </button>
              )}
              {onQuickAnalyzeStock && target && !companyResearchOpen && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={freezingEvidence || visionLoading || missingSelectedImage}
                  onClick={() => void handleTransferToLedgerDraft()}
                  title={transferTitle}
                >
                  {freezingEvidence ? <Loader2 size={12} className="spin" /> : <ArrowUpRight size={12} />}
                  {freezingEvidence ? t('冻结中…', 'Freezing…') : transferLabel}
                </button>
              )}
              <button
                type="button"
                className={`btn btn-sm ${rightDrawerOpen ? 'btn-teal' : ''}`}
                onClick={() => {
                  setSplitResearchOpen(false);
                  setRightDrawerOpen((v) => !v);
                }}
                title={rightDrawerOpen ? '收起右侧盘口/点位/三库侧栏，还原 100% 纯净 K 线' : '展开盘口、6流派点位、异动与三库关联侧栏'}
              >
                {rightDrawerOpen ? <PanelRightClose size={13} /> : <PanelRightOpen size={13} />}
                <span>{rightDrawerOpen ? t('纯净全屏', 'Pure Chart') : t('盘口/三库', 'Details')}</span>
              </button>
              {!standalone && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    const sec = target?.secid || queryOrSecid;
                    const url = `${window.location.origin}/?standalone=stock&secid=${encodeURIComponent(sec)}`;
                    window.open(url, `srw_stock_${sec.replace(/[^a-zA-Z0-9]/g, '_')}`, 'width=1340,height=860,noopener');
                    onToast(t('已在新窗口弹出独立全屏研股页，可直接拖至副屏盯盘', 'Popped out fullscreen chart to a new window'));
                  }}
                  title={t('新窗口独立弹出（适配双屏 / 多屏交易员）', 'Pop out into a standalone multi-monitor window')}
                >
                  <ExternalLink size={13} />
                  <span>{t('新窗口', 'Pop-Out')}</span>
                </button>
              )}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => loadDossier(queryOrSecid, timeframe)} title="刷新数据">
                <RefreshCw size={13} className={loading ? 'spin' : ''} />
              </button>
            </>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={toggleNativeFullscreen}
            title={isNativeFs ? '退出浏览器原生全屏' : '进入浏览器原生全屏 (F11)'}
          >
            {isNativeFs ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
          {standalone ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                window.location.href = '/';
              }}
              title="返回完整工作台主界面"
            >
              {t('返回工作台', 'Back to Desk')}
            </button>
          ) : (
            <button type="button" className="btn btn-sm btn-danger" onClick={onClose} title="ESC 退出全屏">
              <X size={13} /> {t('退出', 'ESC')}
            </button>
          )}
        </div>
      </div>

      {isReplaying ? (
        <CompanyResearchTab query={queryOrSecid} replayActive={isReplaying} asOfDate={replayAsOfDate} />
      ) : (
      <>
      {/* 只读来源预警证据条（从实时信号流 / 预警点击进入全屏时透传） */}
      {activeAlertContext && (() => {
        const condTxt = formatAlertConditionSummary(activeAlertContext);
        return (
          <div
            role="region"
            aria-label="来源预警证据条"
            style={{
              flexShrink: 0,
              padding: '5px 12px',
              borderBottom: '1px solid color-mix(in srgb, var(--amber) 35%, var(--border))',
              background: 'color-mix(in srgb, var(--amber) 8%, var(--bg-sidebar))',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 10,
              flexWrap: 'wrap',
              fontSize: 11.5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap', minWidth: 0 }}>
              <span className="badge badge-amber" style={{ fontSize: 10.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <Bell size={10} /> 来源预警证据
              </span>
              <span className="badge badge-navy" style={{ fontSize: 10.5 }}>
                {formatAlertSourceLabel(activeAlertContext.source)}
              </span>
              <strong style={{ color: 'var(--text)' }}>{activeAlertContext.signalLabel}</strong>
              {condTxt && (
                <span className="mono" style={{ color: 'var(--text-secondary)' }}>
                  条件：{condTxt}
                </span>
              )}
              <span className="mono num" style={{ color: 'var(--text)' }}>
                触发价 <b>{activeAlertContext.triggerPrice != null ? activeAlertContext.triggerPrice : '—'}</b>
                {activeAlertContext.triggerPct != null && Number.isFinite(activeAlertContext.triggerPct) && (
                  <b style={{ marginLeft: 4, color: pctColor(activeAlertContext.triggerPct) }}>
                    {formatPct(activeAlertContext.triggerPct)}
                  </b>
                )}
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                <Clock size={10} /> barTime:{activeAlertContext.barTime || '—'} · triggeredAt:{activeAlertContext.triggeredAt || '—'}
              </span>
              <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                ID:{activeAlertContext.alertId}
              </span>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
              {attachedAlertHypoId ? (
                <span className="badge badge-emerald mono" style={{ fontSize: 10.5, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={11} /> 已附预案 {attachedAlertHypoId}
                </span>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  style={{ padding: '2px 9px', fontSize: 11 }}
                  onClick={() => {
                    if (onOpenAttachAlert) {
                      onOpenAttachAlert(activeAlertContext);
                    } else {
                      setShowAttachAlertModal(true);
                    }
                  }}
                >
                  <ClipboardPlus size={11} /> {t('附到今日预案', 'Attach to Plan')}
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {companyResearchOpen && !splitResearchOpen && (
        <CompanyResearchTab
          query={queryOrSecid}
          onQuickAnalyzeStock={
            onQuickAnalyzeStock
              ? (label, dimension) => {
                  onQuickAnalyzeStock(label, dimension);
                  if (!standalone) onClose();
                }
              : undefined
          }
        />
      )}

      {/* Keep the chart mounted so switching to company research preserves active drawing state. */}
      <div style={{ display: companyResearchOpen && !splitResearchOpen ? 'none' : 'contents' }} aria-hidden={companyResearchOpen && !splitResearchOpen}>
      {/* Main Edge-to-Edge Fullscreen Chart Stage */}
      {loading || (!syncedDossier && !error) ? (
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, color: 'var(--text-muted)' }}>
          <Loader2 size={20} className="spin" /> {t(`正在同步 ${queryOrSecid} 最新 K 线与行情上下文...`, `Syncing ${queryOrSecid} chart & quote context...`)}
        </div>
      ) : error ? (
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
          <AlertTriangle size={28} color="var(--crimson)" />
          <div style={{ color: 'var(--crimson)', fontWeight: 600 }}>{sanitizeFullscreenText(error)}</div>
          <button type="button" className="btn btn-sm" onClick={() => loadDossier(queryOrSecid, timeframe)}>
            {t('重试', 'Retry')}
          </button>
        </div>
      ) : (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'grid',
            gridTemplateColumns: splitResearchOpen
              ? 'minmax(0, 1.15fr) minmax(420px, 0.85fr)'
              : rightDrawerOpen
              ? `minmax(0, 1fr) ${rightTab === 'ai_vision' ? '432px' : '356px'}`
              : 'minmax(0, 1fr)',
            overflow: 'hidden',
          }}
        >
          {/* Full-Viewport Chart Canvas (NO centered popup, NO cramped cards underneath) */}
          <div
            ref={chartStageRef}
            style={{
              flex: 1,
              minHeight: 0,
              minWidth: 0,
              background: 'var(--bg-elev)',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              padding: '6px 10px 4px',
            }}
          >
            {chartTab === 'kline' && tech?.klines?.length ? (
              <InteractiveKlineChart
                secid={target?.secid}
                title={`${target?.name} (${target?.secuCode})`}
                klines={tech.klines}
                timeframe={timeframe}
                onChangeTimeframe={(tf) => setTimeframe(tf)}
                loadingTimeframe={loading}
                currencySymbol={currencySymbol(target?.currency)}
                resistances={tech.levels?.resistances}
                supports={tech.levels?.supports}
                poc={tech.levels?.volumeProfile?.poc}
                volumeProfileBins={tech.levels?.volumeProfile?.bins}
                turtleStop2N={tech.levels?.turtleStop2N}
                trendlines={tech.trendlines}
                tradeMarkers={tech.tradeMarkers}
                initialDrawings={tech.drawings}
                initialDrawingAlerts={tech.drawingAlerts}
                initialDrawingsVersion={tech.drawingsVersion}
                drawingsDataReady={isTargetSynced && Boolean(drawingSecid) && target?.secid === drawingSecid &&
                  (!tech.timeframe || tech.timeframe === timeframe)}
                botPriceAlerts={targetBotPriceAlerts}
                onAddBotPriceAlert={(price, cond) =>
                  target?.secid && addPriceAlertQuick({ secid: target.secid, name: target.name, price, condition: cond })
                }
                onDeleteBotPriceAlert={(id) => deleteWatchAlertQuick(id)}
                onOpenEntity={onOpenEntity}
                onToast={onToast}
                fillHeight
                hideFullscreenBtn
              />
            ) : (
              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                {!isReplaying && chartTab === 'intraday' && syncedDossier?.intraday?.available ? (
                  <IntradayVolumeChart
                    intraday={dossier.intraday}
                    preClose={dossier.intraday?.preClose}
                    pct={ind?.pct}
                    currencySymbol={currencySymbol(target?.currency)}
                    fillHeight
                    interactive
                  />
                ) : (
                  <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
                    {t('当前市场休市或该海外品种暂无分时流，可切换「全屏 K 线」并查看 15m / 1m 分钟结构。', 'Intraday stream unavailable; switch to K-Line 15m/1m view.')}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Side-by-Side Split Research Pane (K-Line stays live on left; Company Research + AI Vision on right!) */}
          {splitResearchOpen && (
            <div
              style={{
                borderLeft: '1px solid var(--border)',
                background: 'var(--bg-sidebar)',
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 6,
                  padding: '6px 10px',
                  borderBottom: '1px solid var(--border)',
                  background: 'var(--bg-soft)',
                  flexShrink: 0,
                }}
              >
                <div className="seg-tabs" style={{ padding: 2 }}>
                  <button
                    type="button"
                    className={`seg-tab ${splitPaneTab === 'company' ? 'active' : ''}`}
                    style={{ padding: '2px 9px', fontSize: 11.5 }}
                    onClick={() => setSplitPaneTab('company')}
                  >
                    <BookOpen size={11} /> {t('公司投研与 F10', 'Company F10')}
                  </button>
                  <button
                    type="button"
                    className={`seg-tab ${splitPaneTab === 'ai_vision' ? 'active' : ''}`}
                    style={{ padding: '2px 9px', fontSize: 11.5 }}
                    onClick={() => setSplitPaneTab('ai_vision')}
                  >
                    <Sparkles size={11} /> {t('实时识图研判', 'AI Vision')}
                  </button>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <div className="seg-tabs" style={{ padding: 1 }}>
                    <button
                      type="button"
                      className={`seg-tab ${chartTab === 'kline' ? 'active' : ''}`}
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      onClick={() => setChartTab('kline')}
                    >
                      K线
                    </button>
                    <button
                      type="button"
                      className={`seg-tab ${chartTab === 'intraday' ? 'active' : ''}`}
                      style={{ padding: '2px 6px', fontSize: 10.5 }}
                      onClick={() => setChartTab('intraday')}
                    >
                      分时
                    </button>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '2px 6px', fontSize: 11 }}
                    onClick={() => setSplitResearchOpen(false)}
                    title={t('关闭分屏恢复全屏 K 线', 'Close split pane')}
                  >
                    <X size={12} />
                  </button>
                </div>
              </div>
              <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
                {splitPaneTab === 'company' ? (
                  <CompanyResearchTab
                    query={queryOrSecid}
                    onQuickAnalyzeStock={
                      onQuickAnalyzeStock
                        ? (label, dimension) => {
                            onQuickAnalyzeStock(label, dimension);
                            if (!standalone) onClose();
                          }
                        : undefined
                    }
                  />
                ) : (
                  <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 10, flex: 1 }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={visionLoading}
                        onClick={() => runLiveChartVision('请结合当前左侧 K 线走势形态、量价结构与关键支撑压力位给出核心研判。')}
                      >
                        {visionLoading ? <Loader2 size={12} className="spin" /> : <Camera size={12} />}
                        {t('截取左图即时研判', 'Analyze Left Chart')}
                      </button>
                      {onQuickAnalyzeStock && target && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={freezingEvidence || visionLoading}
                          onClick={() => void handleTransferToLedgerDraft()}
                        >
                          <ArrowUpRight size={12} /> {t('转入台账正式研判', 'Send to Ledger')}
                        </button>
                      )}
                    </div>
                    {visionError && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{visionError}</div>}
                    <div style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {visionMessages.length === 0 ? (
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '18px 8px', textAlign: 'center' }}>
                          {t('点击上方按钮截取左侧 K 线图，或输入问题即时联动研判（左侧图表保持交互不关闭）。', 'Capture left chart or ask a question below while keeping the chart interactive.')}
                        </div>
                      ) : (
                        visionMessages.map((msg) => (
                          <div
                            key={msg.id}
                            style={{
                              padding: '8px 10px',
                              borderRadius: 8,
                              background: msg.role === 'user' ? 'var(--navy-soft)' : 'var(--bg-elev)',
                              border: '1px solid var(--border)',
                              fontSize: 12,
                            }}
                          >
                            <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginBottom: 4 }}>
                              {msg.role === 'user' ? '提问' : `AI 研判${msg.model ? ` · ${msg.model}` : ''}`}
                            </div>
                            <MarkdownBlock content={msg.content} onOpenEntity={onOpenEntity} />
                          </div>
                        ))
                      )}
                    </div>
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        const q = visionQuestion.trim();
                        if (!q || visionLoading) return;
                        setVisionQuestion('');
                        void runLiveChartVision(q);
                      }}
                      style={{ display: 'flex', gap: 6 }}
                    >
                      <input
                        className="input"
                        style={{ flex: 1, height: 30, fontSize: 12 }}
                        placeholder={t('针对左图追问支撑位、筹码或买点…', 'Ask about levels, structure or setup...')}
                        value={visionQuestion}
                        onChange={(e) => setVisionQuestion(e.target.value)}
                      />
                      <button type="submit" className="btn btn-primary btn-sm" disabled={visionLoading || !visionQuestion.trim()}>
                        <Send size={12} />
                      </button>
                    </form>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Collapsible Right Intelligence Drawer (Only visible when user requests Details) */}
          {rightDrawerOpen && !splitResearchOpen && (
            <div
              style={{
                borderLeft: '1px solid var(--border)',
                background: 'var(--bg-sidebar)',
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', borderBottom: '1px solid var(--border)', padding: 5, gap: 3 }}>
                {[
                  { id: 'ai_vision', label: t('AI识图', 'Vision') },
                  { id: 'book', label: t('盘口', 'Book') },
                  { id: 'tech', label: t('点位', 'Levels') },
                  { id: 'anomaly', label: t('异动', 'Anom') },
                  { id: 'library', label: t('三库', '3-Libs') },
                  { id: 'xueqiu', label: t('雪球', 'XQ') },
                  { id: 'alert', label: t('预警', 'Alert') },
                ].map((tb) => (
                  <button
                    key={tb.id}
                    type="button"
                    className={`btn btn-sm ${rightTab === tb.id ? 'btn-primary' : 'btn-ghost'}`}
                    style={{ fontSize: 11, padding: '4px 2px', justifyContent: 'center' }}
                    onClick={() => {
                      setRightTab(tb.id as any);
                      if (!isReplaying && tb.id === 'xueqiu' && target?.secid && !xqProfile && !xqLoading) {
                        setXqLoading(true);
                        setXqError(null);
                        api
                          .getXueqiuStockProfile(target.secid)
                          .then((res) => setXqProfile(res))
                          .catch((err: any) => setXqError(err.message || '雪球档案加载失败'))
                          .finally(() => setXqLoading(false));
                      }
                    }}
                  >
                    {tb.label}
                  </button>
                ))}
              </div>

              <div style={{ flex: 1, overflowY: 'auto', padding: rightTab === 'book' ? 6 : 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {rightTab === 'ai_vision' && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 9, flex: 1, minHeight: 0 }}>
                    {/* 顶部操作条：重新截屏识图 + 可选转入台账正式研判 */}
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={visionLoading}
                        onClick={() => runLiveChartVision('请重新截取当前画面，解读最新走势形态、量价信号与关键支撑压力位。')}
                      >
                        {visionLoading ? <Loader2 size={12} className="spin" /> : <Camera size={12} />}
                        {t('实时截屏识图', 'Capture & Analyze')}
                      </button>
                      {onQuickAnalyzeStock && target && (
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ fontSize: 11 }}
                          disabled={freezingEvidence || visionLoading || missingSelectedImage}
                          onClick={() => void handleTransferToLedgerDraft()}
                          title={transferTitle}
                        >
                          {freezingEvidence ? <Loader2 size={11} className="spin" /> : null}
                          {freezingEvidence ? t('冻结证据中…', 'Freezing…') : transferLabel}{' '}
                          <ArrowUpRight size={11} />
                        </button>
                      )}
                    </div>

                    {/* 当前截屏预览 */}
                    {previewEvidence && (
                      <div style={{ borderRadius: 8, overflow: 'hidden', border: '1px solid var(--border)', background: 'var(--bg-soft)' }}>
                        {previewEvidence.imageDataUrl && <img
                          src={previewEvidence.imageDataUrl}
                          alt="提问时的图表截图"
                          style={{ width: '100%', maxHeight: 132, objectFit: 'contain', display: 'block' }}
                        />}
                        <div style={{ padding: '4px 8px', fontSize: 10.5, color: 'var(--text-muted)', display: 'flex', justifyContent: 'space-between' }}>
                          <span>{previewEvidence.imageDataUrl ? '提问时的原图' : '该次提问无截图'} · {previewEvidence.timeframe}</span>
                          <span>{new Date(previewEvidence.capturedAt!).toLocaleString()}</span>
                        </div>
                      </div>
                    )}

                    {missingSelectedImage && (
                      <p role="status" style={{ margin: 0, fontSize: 12, color: 'var(--text-secondary)' }}>
                        {missingQuestionImageMessage}
                      </p>
                    )}

                    {/* 4 枚快捷追问芯片 */}
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                      {[
                        '当前 K 线形态与量价强弱？',
                        '关键支撑/压力与 2N 防守位？',
                        '有无顶底背离或高危见顶信号？',
                        '结合三库研判/异动红线复核',
                      ].map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          className="btn btn-sm"
                          disabled={visionLoading}
                          style={{ fontSize: 10.5, padding: '3px 7px', height: 'auto' }}
                          onClick={() => runLiveChartVision(chip)}
                        >
                          {chip}
                        </button>
                      ))}
                    </div>

                    {/* 对话解读消息流 */}
                    <div style={{ flex: 1, minHeight: 180, display: 'flex', flexDirection: 'column', gap: 8 }}>
                      {visionMessages.length === 0 && !visionLoading && (
                        <div className="panel" style={{ padding: 12, fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                          <div style={{ fontWeight: 700, marginBottom: 4, color: 'var(--text)' }}>
                            原地实时识图解盘（不离开全屏 K 线）
                          </div>
                          <div>
                            点击「实时截屏识图」或下方快捷问题，系统会自动捕获左侧当前 K 线画布（含均线、6流派点位、筹码峰、趋势线、自定义画线与策略 B/S 点），结合最近 60 根真实量价数据实时解读。
                          </div>
                        </div>
                      )}

                      {visionMessages.map((msg) => {
                        const isSelectedTurn = msg.role === 'assistant' && msg.id === effectiveSelectedVisionId;
                        return (
                        <div
                          key={msg.id}
                          style={{
                            padding: '9px 10px',
                            borderRadius: 8,
                            border: isSelectedTurn ? '1.5px solid var(--teal)' : '1px solid var(--border)',
                            background: msg.role === 'user' ? 'var(--navy-soft)' : 'var(--bg-elev)',
                            fontSize: 12,
                            lineHeight: 1.62,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4, fontSize: 10.5, color: 'var(--text-muted)' }}>
                            <strong style={{ color: msg.role === 'user' ? 'var(--navy)' : 'var(--teal)' }}>
                              {msg.role === 'user' ? '我的提问' : `AI 识图解盘 · ${msg.providerLabel || ''}`}
                            </strong>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              {msg.role === 'assistant' && onQuickAnalyzeStock && (
                                <button
                                  type="button"
                                  className={`btn btn-sm ${isSelectedTurn ? 'btn-teal' : 'btn-ghost'}`}
                                  style={{ padding: '1px 6px', fontSize: 10, height: 'auto' }}
                                  onClick={() => setSelectedVisionAnswerId(msg.id)}
                                  title="选定本轮问答随图面冻结转入台账草稿"
                                >
                                  {isSelectedTurn ? '✓ 已选为转入证据' : '选作转入证据'}
                                </button>
                              )}
                              <span>
                                {msg.createdAt}
                                {msg.latencyMs ? ` · ${(msg.latencyMs / 1000).toFixed(1)}s` : ''}
                              </span>
                            </div>
                          </div>
                          {msg.visionNotice && (
                            <div
                              style={{
                                fontSize: 10.5,
                                padding: '4px 7px',
                                borderRadius: 5,
                                marginBottom: 6,
                                background: msg.visionMode === 'multimodal' ? 'var(--teal-soft)' : 'var(--bg-soft)',
                                color: msg.visionMode === 'multimodal' ? 'var(--teal)' : 'var(--text-secondary)',
                              }}
                            >
                              {msg.visionMode === 'multimodal' ? '👁️ ' : '📊 '}
                              {msg.visionNotice}
                            </div>
                          )}
                          {msg.role === 'assistant' ? (
                            <div
                              style={{
                                wordBreak: 'break-word',
                                color: 'var(--text)',
                                fontSize: 12.5,
                                lineHeight: 1.75,
                                padding: '2px 1px',
                              }}
                            >
                              <MarkdownBlock content={unwrapVisionMarkdown(msg.content)} onOpenEntity={onOpenEntity} compact />
                            </div>
                          ) : (
                            <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', color: 'var(--text)' }}>
                              {msg.content}
                            </div>
                          )}
                          {msg.disclaimer && (
                            <div style={{ marginTop: 6, paddingTop: 5, borderTop: '1px dashed var(--border)', fontSize: 10, color: 'var(--text-muted)' }}>
                              {msg.disclaimer}
                            </div>
                          )}
                        </div>
                        );
                      })}

                      {visionLoading && (
                        <div className="panel" style={{ padding: 12, display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--text-secondary)' }}>
                          <Loader2 size={14} className="spin" />
                          <span>正在截屏识图并交叉核对实时量价与 6 流派点位...</span>
                        </div>
                      )}

                      {visionError && !visionLoading && (
                        <div style={{ padding: 8, borderRadius: 6, background: 'var(--crimson-soft)', color: 'var(--crimson)', fontSize: 11.5 }}>
                          {visionError}
                        </div>
                      )}
                    </div>

                    {/* 底部自由追问输入 */}
                    <div style={{ display: 'flex', gap: 6, paddingTop: 6, borderTop: '1px solid var(--border)' }}>
                      <input
                        className="input"
                        style={{ flex: 1, height: 32, fontSize: 12 }}
                        placeholder="针对当前走势继续追问（回车发送，自动带图）..."
                        value={visionQuestion}
                        disabled={visionLoading}
                        onChange={(e) => setVisionQuestion(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && visionQuestion.trim()) {
                            e.preventDefault();
                            runLiveChartVision();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        disabled={visionLoading || !visionQuestion.trim()}
                        onClick={() => runLiveChartVision()}
                      >
                        <Send size={12} />
                      </button>
                    </div>
                  </div>
                )}

                {rightTab === 'book' && target?.secid && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {dossier?.xueqiuSupplement?.usExtendedDetail && (
                      <div style={{ border: '1px solid var(--border-strong)', padding: '8px 10px', fontSize: 11.5, display: 'flex', flexDirection: 'column', gap: 6 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                          <strong>美股盘前 / 盘后 & Nasdaq 盘口（免登录公开）</strong>
                          <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                            {dossier.xueqiuSupplement.usExtendedDetail.marketStatus}
                          </span>
                        </div>
                        {dossier.xueqiuSupplement.usExtendedDetail.nbbo && (
                          <div className="mono num" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: 'var(--text-secondary)' }}>
                            <span>
                              买一 <b>{formatPrice(dossier.xueqiuSupplement.usExtendedDetail.nbbo.bidPrice, target.currency)}</b>
                              {dossier.xueqiuSupplement.usExtendedDetail.nbbo.bidSize != null ? ` ×${dossier.xueqiuSupplement.usExtendedDetail.nbbo.bidSize}` : ''}
                            </span>
                            <span>
                              卖一 <b>{formatPrice(dossier.xueqiuSupplement.usExtendedDetail.nbbo.askPrice, target.currency)}</b>
                              {dossier.xueqiuSupplement.usExtendedDetail.nbbo.askSize != null ? ` ×${dossier.xueqiuSupplement.usExtendedDetail.nbbo.askSize}` : ''}
                            </span>
                          </div>
                        )}
                        {dossier.xueqiuSupplement.usExtendedDetail.preMarket && (
                          <div className="mono num" style={{ fontSize: 11, borderTop: '1px dashed var(--border)', paddingTop: 5 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                              <span style={{ color: 'var(--text-muted)' }}>盘前最新</span>
                              <b style={{ color: pctColor(dossier.xueqiuSupplement.usExtendedDetail.preMarket.pct) }}>
                                {formatPrice(dossier.xueqiuSupplement.usExtendedDetail.preMarket.lastPrice, target.currency)}{' '}
                                {formatPct(dossier.xueqiuSupplement.usExtendedDetail.preMarket.pct)}
                              </b>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-muted)', marginTop: 2 }}>
                              <span>高 {dossier.xueqiuSupplement.usExtendedDetail.preMarket.high ?? '--'} / 低 {dossier.xueqiuSupplement.usExtendedDetail.preMarket.low ?? '--'}</span>
                              <span>量 {dossier.xueqiuSupplement.usExtendedDetail.preMarket.volumeView || '--'}</span>
                            </div>
                          </div>
                        )}
                        {dossier.xueqiuSupplement.usExtendedDetail.postMarket && (
                          <div className="mono num" style={{ fontSize: 11, borderTop: '1px dashed var(--border)', paddingTop: 5 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                              <span style={{ color: 'var(--text-muted)' }}>盘后最新</span>
                              <b style={{ color: pctColor(dossier.xueqiuSupplement.usExtendedDetail.postMarket.pct) }}>
                                {formatPrice(dossier.xueqiuSupplement.usExtendedDetail.postMarket.lastPrice, target.currency)}{' '}
                                {formatPct(dossier.xueqiuSupplement.usExtendedDetail.postMarket.pct)}
                              </b>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-muted)', marginTop: 2 }}>
                              <span>高 {dossier.xueqiuSupplement.usExtendedDetail.postMarket.high ?? '--'} / 低 {dossier.xueqiuSupplement.usExtendedDetail.postMarket.low ?? '--'}</span>
                              <span>量 {dossier.xueqiuSupplement.usExtendedDetail.postMarket.volumeView || '--'}</span>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    <OrderBookPanel secid={target.secid} stockName={target.name} />
                  </div>
                )}

                {rightTab === 'tech' && tech && (
                  <>
                    {(tech.triggeredAlerts || []).length > 0 && (
                      <div style={{ padding: 10, borderRadius: 8, background: 'var(--crimson-soft)', border: '1px solid color-mix(in srgb, var(--crimson) 35%, transparent)' }}>
                        <div style={{ fontWeight: 700, fontSize: 12, color: 'var(--crimson)', marginBottom: 4 }}>
                          已触发技术高点 / 破位预警 ({tech.triggeredAlerts.length})
                        </div>
                        {tech.triggeredAlerts.map((a: any, i: number) => (
                          <div key={i} style={{ fontSize: 11.5, marginBottom: 4, lineHeight: 1.45 }}>
                            <b>{a.ruleName}</b>：{a.actionAdvice}
                          </div>
                        ))}
                      </div>
                    )}

                    <div>
                      <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6, color: 'var(--crimson)' }}>
                        {t('上方压力位 R1–R3', 'Resistance Levels R1–R3')}
                      </div>
                      {(tech.levels?.resistances || []).slice(0, 4).map((lv: any) => (
                        <div key={lv.code} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 8px', borderRadius: 6, background: 'var(--bg-soft)', marginBottom: 4, fontSize: 11.5 }}>
                          <span><b>{lv.code}</b> {lv.primaryLabel}</span>
                          <span className="mono num" style={{ fontWeight: 700 }}>
                            {formatPrice(lv.price, target?.currency)} ({lv.distPct > 0 ? '+' : ''}{lv.distPct}%)
                          </span>
                        </div>
                      ))}
                    </div>

                    <div>
                      <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6, color: 'var(--emerald)' }}>
                        {t('下方支撑位 S1–S3', 'Support Levels S1–S3')}
                      </div>
                      {(tech.levels?.supports || []).slice(0, 4).map((lv: any) => (
                        <div key={lv.code} style={{ display: 'flex', justifyContent: 'space-between', padding: '5px 8px', borderRadius: 6, background: 'var(--bg-soft)', marginBottom: 4, fontSize: 11.5 }}>
                          <span><b>{lv.code}</b> {lv.primaryLabel}</span>
                          <span className="mono num" style={{ fontWeight: 700 }}>
                            {formatPrice(lv.price, target?.currency)} ({lv.distPct}%)
                          </span>
                        </div>
                      ))}
                    </div>
                  </>
                )}

                {rightTab === 'anomaly' && (
                  <>
                    {anomaly ? (
                      <div className="panel" style={{ padding: 10 }}>
                        <div style={{ fontWeight: 700, fontSize: 12.5, marginBottom: 6 }}>
                          {t('交易所严重异动偏离测算（卡片174）', 'Exchange Severe Anomaly Meter')}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginBottom: 8 }}>
                          {anomaly.board} · {t('对照基准', 'Benchmark')}: {anomaly.benchName}
                        </div>
                        <div style={{ marginBottom: 8 }}>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                            <span>10日偏离 (+100%红线)</span>
                            <b className="mono" style={{ color: anomaly.dev10dPct >= 85 ? 'var(--crimson)' : 'var(--text)' }}>
                              {anomaly.dev10dPct}% (余 {anomaly.gapTo100Pct}%)
                            </b>
                          </div>
                          <div style={{ height: 6, borderRadius: 4, background: 'var(--bg-soft)', overflow: 'hidden', marginTop: 3 }}>
                            <div style={{ width: `${Math.min(100, Math.max(2, anomaly.progress10Pct))}%`, height: '100%', background: anomaly.dev10dPct >= 85 ? 'var(--crimson)' : 'var(--amber)' }} />
                          </div>
                        </div>
                        <div>
                          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5 }}>
                            <span>30日偏离 (+200%红线)</span>
                            <b className="mono">{anomaly.dev30dPct}% (余 {anomaly.gapTo200Pct}%)</b>
                          </div>
                          <div style={{ height: 6, borderRadius: 4, background: 'var(--bg-soft)', overflow: 'hidden', marginTop: 3 }}>
                            <div style={{ width: `${Math.min(100, Math.max(2, anomaly.progress30Pct))}%`, height: '100%', background: anomaly.dev30dPct >= 170 ? 'var(--crimson)' : 'var(--navy)' }} />
                          </div>
                        </div>
                        <div style={{ marginTop: 8, fontSize: 11.5, fontWeight: 600, color: anomaly.riskLevel === 'triggered' ? 'var(--crimson)' : 'var(--text-secondary)' }}>
                          {anomaly.statusText}
                        </div>
                      </div>
                    ) : (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: 8 }}>
                        {CRYPTO_ENABLED
                          ? t('非 A 股全球标的，不受沪深交易所 10日/30日严重异动停牌限制。', 'Not subject to A-share severe anomaly rules.')
                          : t('非 A 股全球股市或大宗期货，不受沪深交易所 10日/30日严重异动停牌限制。', 'Not subject to A-share severe anomaly rules.')}
                      </div>
                    )}

                    <div>
                      <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6 }}>
                        {t('近期异动 / 监管 / 风险提示公告', 'Recent Anomaly & Risk Filings')}
                      </div>
                      {(dossier?.announcements || []).length > 0 ? (
                        dossier.announcements.map((a: any, idx: number) => (
                          <div key={idx} style={{ padding: '6px 8px', borderRadius: 6, background: 'var(--bg-soft)', marginBottom: 5, fontSize: 11.5 }}>
                            <div style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>{a.date}</div>
                            <a href={a.url || '#'} target="_blank" rel="noreferrer" style={{ color: 'var(--navy)', fontWeight: 600 }}>
                              {a.title}
                            </a>
                          </div>
                        ))
                      ) : (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {t('近期无异常波动或停牌核查公告。', 'No recent anomaly filings.')}
                        </div>
                      )}
                    </div>
                  </>
                )}

                {rightTab === 'library' && (
                  <>
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                        <BookOpen size={13} color="var(--navy)" /> {t('关联台账研判假设', 'Linked Research Judgments')} ({links?.judgments?.length || 0})
                      </div>
                      {(links?.judgments || []).length > 0 ? (
                        links.judgments.map((j: any) => (
                          <div
                            key={j.id}
                            className="panel"
                            style={{ padding: 8, marginBottom: 6, cursor: 'pointer' }}
                            onClick={() => {
                              if (onOpenEntity) {
                                onClose();
                                onOpenEntity({ kind: 'judgment', id: j.id });
                              }
                            }}
                          >
                            <div style={{ fontWeight: 700, fontSize: 12 }}>{j.title}</div>
                            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{j.date} · {j.direction} · {j.status}</div>
                            {j.invalidation && (
                              <div style={{ fontSize: 11, color: 'var(--amber)', marginTop: 4 }}>
                                {t('失效条件', 'Invalidation')}: {j.invalidation}
                              </div>
                            )}
                          </div>
                        ))
                      ) : (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {t('台账中暂无该标的研判记录，可点上方「AI 研判」一键建档。', 'No linked judgment yet.')}
                        </div>
                      )}
                    </div>

                    <div>
                      <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 6 }}>
                        {t('关联行业前沿认知卡', 'Linked Industry Cognition')} ({links?.cognitionCards?.length || 0})
                      </div>
                      {(links?.cognitionCards || []).map((c: any) => (
                        <div
                          key={c.id}
                          className="panel"
                          style={{ padding: 8, marginBottom: 6, cursor: 'pointer' }}
                          onClick={() => {
                            if (onOpenEntity) {
                              onClose();
                              onOpenEntity({ kind: 'cognition', id: c.id });
                            }
                          }}
                        >
                          <div style={{ fontWeight: 700, fontSize: 11.5 }}>[{c.id}] {c.title}</div>
                          <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 3 }}>{c.facts}</div>
                        </div>
                      ))}
                    </div>

                    {links?.tradeHistory && (
                      <div className="panel" style={{ padding: 8, background: 'var(--bg-soft)' }}>
                        <div style={{ fontWeight: 700, fontSize: 12, marginBottom: 4 }}>
                          {t('我的交易账本记录', 'My Trade Ledger History')}
                        </div>
                        {links.tradeHistory.openPosition && (
                          <div style={{ fontSize: 11.5, marginBottom: 4 }}>
                            {t('当前持仓', 'Open Pos')}: <b>{links.tradeHistory.openPosition.shares}</b> · {t('成本', 'Cost')} {links.tradeHistory.openPosition.avgCost}
                          </div>
                        )}
                        <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                          {t('历史成交笔数', 'Recorded trades')}: {links.tradeHistory.recentTrades?.length || 0}
                        </div>
                      </div>
                    )}
                  </>
                )}

                {rightTab === 'xueqiu' && target?.secid && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong style={{ fontSize: 12.5 }}>雪球盘前盘后 / 财务 / 热门讨论</strong>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={{ padding: '2px 6px', fontSize: 11 }}
                        disabled={xqLoading}
                        onClick={() => {
                          setXqLoading(true);
                          setXqError(null);
                          api
                            .getXueqiuStockProfile(target.secid, true)
                            .then((res) => setXqProfile(res))
                            .catch((err: any) => setXqError(sanitizeFullscreenText(err?.message) || '雪球档案加载失败'))
                            .finally(() => setXqLoading(false));
                        }}
                      >
                        <RefreshCw size={11} className={xqLoading ? 'spin' : ''} /> 刷新
                      </button>
                    </div>

                    {xqLoading && (
                      <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <Loader2 size={13} className="spin" /> 正在拉取雪球盘前盘后与财务讨论...
                      </div>
                    )}
                    {xqError && (
                      <div style={{ fontSize: 11.5, color: 'var(--amber)', padding: '7px 9px', borderLeft: '2px solid var(--amber)', background: 'var(--bg-soft)' }}>
                        {sanitizeFullscreenText(xqError)}
                      </div>
                    )}
                    {xqProfile?.notice && (
                      <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', padding: '8px 10px', borderLeft: '2px solid var(--navy)', background: 'var(--bg-soft)', display: 'flex', flexDirection: 'column', gap: 7 }}>
                        <div>{xqProfile.notice}</div>
                        {!xqProfile.configured && (
                          <div>
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              style={{ fontSize: 11 }}
                              onClick={() =>
                                triggerXueqiuLoginWindow({
                                  autoLaunch: true,
                                  message: `登录雪球后即可查看 ${target.name} 的雪球财务摘要、高赞讨论与夜盘行情`,
                                })
                              }
                            >
                              <ExternalLink size={11} /> 一键弹出雪球登录窗口
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {xqProfile?.quote && (
                      <div style={{ border: '1px solid var(--border)', padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 5, fontSize: 11.5 }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline' }}>
                          <span style={{ color: 'var(--text-muted)' }}>{xqProfile.quote.marketStatus || '雪球报价'} ({xqProfile.quote.delayDesc})</span>
                          <a href={xqProfile.xueqiuUrl} target="_blank" rel="noreferrer" style={{ color: 'var(--navy)', fontSize: 11 }}>
                            雪球主页 ↗
                          </a>
                        </div>
                        {xqProfile.quote.extendedPrice != null && (
                          <div className="mono num" style={{ fontSize: 13, fontWeight: 700, color: pctColor(xqProfile.quote.extendedPct) }}>
                            {xqProfile.quote.extendedLabel || '盘前/盘后'}: {formatPrice(xqProfile.quote.extendedPrice, target.currency)}{' '}
                            {formatPct(xqProfile.quote.extendedPct)}
                            {xqProfile.quote.extendedTime && (
                              <span style={{ fontSize: 10.5, fontWeight: 400, color: 'var(--text-muted)', marginLeft: 6 }}>
                                {xqProfile.quote.extendedTime}
                              </span>
                            )}
                          </div>
                        )}
                        <div className="mono" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, fontSize: 11, color: 'var(--text-secondary)' }}>
                          <span>PE(TTM): <b>{xqProfile.quote.peTtm ?? '--'}x</b></span>
                          <span>PB: <b>{xqProfile.quote.pb ?? '--'}x</b></span>
                          <span>股息率: <b>{xqProfile.quote.dividendYield != null ? `${xqProfile.quote.dividendYield}%` : '--'}</b></span>
                          <span>关注: <b>{xqProfile.quote.followers != null ? (xqProfile.quote.followers >= 10000 ? `${(xqProfile.quote.followers / 10000).toFixed(1)}万` : xqProfile.quote.followers) : '--'}</b></span>
                        </div>
                      </div>
                    )}

                    {xqProfile && xqProfile.financials.length > 0 && (
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 11.5, marginBottom: 4 }}>最新财务摘要</div>
                        <div style={{ border: '1px solid var(--border)', overflowX: 'auto' }}>
                          <table className="cockpit-table" style={{ fontSize: 11 }}>
                            <thead>
                              <tr>
                                <th>期次</th>
                                <th className="num-col">营收同比</th>
                                <th className="num-col">净利同比</th>
                                <th className="num-col">ROE</th>
                                <th className="num-col">毛利</th>
                              </tr>
                            </thead>
                            <tbody>
                              {xqProfile.financials.map((f, i) => (
                                <tr key={i}>
                                  <td className="mono">{f.reportName}</td>
                                  <td className="mono num num-col" style={{ color: pctColor(f.revenueYoyPct) }}>{formatPct(f.revenueYoyPct)}</td>
                                  <td className="mono num num-col" style={{ color: pctColor(f.netProfitYoyPct) }}>{formatPct(f.netProfitYoyPct)}</td>
                                  <td className="mono num num-col">{f.roePct != null ? `${f.roePct}%` : '--'}</td>
                                  <td className="mono num num-col">{f.grossMarginPct != null ? `${f.grossMarginPct}%` : '--'}</td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}

                    {xqProfile && xqProfile.discussions.length > 0 && (
                      <div>
                        <div style={{ fontWeight: 700, fontSize: 11.5, marginBottom: 4 }}>雪球热门讨论 ({xqProfile.discussions.length})</div>
                        {xqProfile.discussions.slice(0, 6).map((p) => (
                          <div key={p.id} style={{ padding: '6px 8px', borderBottom: '1px solid var(--border)', fontSize: 11.5 }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', gap: 4, marginBottom: 2 }}>
                              <b>{p.author}</b>
                              <a href={p.url} target="_blank" rel="noreferrer" style={{ color: 'var(--navy)', fontSize: 10.5 }}>
                                赞{p.likeCount} ↗
                              </a>
                            </div>
                            <div style={{ color: 'var(--text-secondary)', lineHeight: 1.45 }}>{p.excerpt}</div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {rightTab === 'alert' && (
                  <div className="panel" style={{ padding: 10, display: 'flex', flexDirection: 'column', gap: 9 }}>
                    <div style={{ fontWeight: 700, fontSize: 12.5, display: 'flex', alignItems: 'center', gap: 5 }}>
                      <BellPlus size={14} color="var(--navy)" /> {t('让 Bot 帮我盯住这只标的', 'Set Bot Watch Alert')}
                    </div>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      {t('触发后 Bot 会立即弹出提醒气泡、写入聊天流并同步到 Windows 桌面宠物。', 'Bot pushes instant alerts when triggered.')}
                    </div>
                    <div>
                      <label className="field-label">{t('触发条件', 'Condition')}</label>
                      <select className="select" value={alertCond} onChange={(e) => setAlertCond(e.target.value as any)}>
                        <option value="price_above">{t('价格突破上限 ≥', 'Price >= Target')}</option>
                        <option value="price_below">{t('价格跌破下限 ≤', 'Price <= Target')}</option>
                        <option value="pct_above">{t('盘中涨幅达到 ≥ (%)', 'Intraday Change >= %')}</option>
                        <option value="pct_below">{t('盘中跌幅触及 ≤ (%)', 'Intraday Change <= %')}</option>
                        <option value="vol_ratio_above">{t('盘中量比放大 ≥ (倍)', 'Volume Ratio >= x')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="field-label">{t('目标阈值', 'Threshold')}</label>
                      <input
                        className="input mono"
                        type="number"
                        step="any"
                        value={alertThreshold}
                        onChange={(e) => setAlertThreshold(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="field-label">{t('提醒备注（如止损/突破买点）', 'Note')}</label>
                      <input
                        className="input"
                        value={alertNote}
                        onChange={(e) => setAlertNote(e.target.value)}
                        placeholder={t('例如：突破前高减仓 / 跌破MA20止损', 'e.g. Breakout / Stop-loss')}
                      />
                    </div>
                    <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, cursor: 'pointer' }}>
                      <input type="checkbox" checked={alertWebhook} onChange={(e) => setAlertWebhook(e.target.checked)} />
                      <span>{t('同时推送到 Webhook', 'Also forward to Webhook')}</span>
                    </label>
                    <button type="button" className="btn btn-primary" disabled={savingAlert} onClick={handleCreateBotAlert}>
                      {savingAlert ? <Loader2 size={14} className="spin" /> : <BellPlus size={14} />}
                      {t('保存并交给 Bot 实时盯盘', 'Save Bot Watch')}
                    </button>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Ultra-slim 26px Bottom Telemetry Strip (Preserves max vertical K-line canvas space) */}
      {ind && (
        <div
          className="mono num"
          style={{
            height: 26,
            flexShrink: 0,
            padding: '0 12px',
            borderTop: '1px solid var(--border)',
            background: 'var(--bg-sidebar)',
            display: 'flex',
            alignItems: 'center',
            gap: 14,
            fontSize: 11,
            color: 'var(--text-secondary)',
            overflowX: 'auto',
            whiteSpace: 'nowrap',
          }}
        >
          <span>MA5/20: <b style={{ color: 'var(--text)' }}>{ind.ma5 ?? '-'} / {ind.ma20 ?? '-'}</b></span>
          {ind.ma5BiasPct != null && (
            <span>MA5乖离: <b style={{ color: Math.abs(ind.ma5BiasPct) >= 8 ? 'var(--crimson)' : 'var(--text)' }}>{ind.ma5BiasPct > 0 ? '+' : ''}{ind.ma5BiasPct}%</b></span>
          )}
          <span>RSI(6/14): <b style={{ color: 'var(--text)' }}>{ind.rsi6 ?? '-'} / {ind.rsi14 ?? '-'}</b></span>
          <span>MACD柱: <b style={{ color: 'var(--text)' }}>{ind.macdHist ?? '-'}</b></span>
          <span>5日/20日: <b style={{ color: pctColor(ind.ret5dPct) }}>{formatPct(ind.ret5dPct)}</b> / <b style={{ color: pctColor(ind.ret20dPct) }}>{formatPct(ind.ret20dPct)}</b></span>
          <span>5日量比: <b style={{ color: 'var(--text)' }}>{ind.volRatio5d != null ? `${ind.volRatio5d}x` : '--'}</b></span>
          <span>ATR(14): <b style={{ color: 'var(--text)' }}>{ind.atrPct != null ? `${ind.atrPct}%` : '--'}</b></span>
          {tech?.levels?.rewardRiskRatio != null && (
            <span>R1/S1盈亏比: <b style={{ color: 'var(--teal)' }}>{tech.levels.rewardRiskRatio}:1</b></span>
          )}
          {tech?.levels?.volumeProfile?.poc != null && (
            <span>POC筹码峰: <b style={{ color: 'var(--navy)' }}>{formatPrice(tech.levels.volumeProfile.poc, target?.currency)}</b></span>
          )}
          {tech?.levels?.turtleStop2N != null && (
            <span>2N止损: <b style={{ color: 'var(--amber)' }}>{formatPrice(tech.levels.turtleStop2N, target?.currency)}</b></span>
          )}
        </div>
      )}

      </div>

      {!isReplaying && target && syncedDossier && (() => {
        const verifiedPx =
          timeframe === 'day' &&
          tech?.quoteMeta?.verified === true &&
          tech?.quoteMeta?.livePrice != null &&
          tech.quoteMeta.livePrice > 0
            ? Number(tech.quoteMeta.livePrice)
            : null;
        return (
          <TradePlanCardModal
            open={showPlanCard && isTargetSynced}
            seed={{
              code: target.code || target.secuCode,
              name: target.name,
              entryPrice: verifiedPx != null ? Number(verifiedPx.toFixed(2)) : '',
              stopLossPrice:
                verifiedPx != null && tech?.levels?.turtleStop2N && tech.levels.turtleStop2N < verifiedPx
                  ? Number(tech.levels.turtleStop2N.toFixed(2))
                  : verifiedPx != null
                  ? Number((verifiedPx * 0.95).toFixed(2))
                  : '',
              targetPrice: verifiedPx != null && tech?.levels?.resistances?.[0]?.price ? Number(tech.levels.resistances[0].price.toFixed(2)) : '',
            }}
            onClose={() => setShowPlanCard(false)}
            onToast={onToast}
          />
        );
      })()}
      {!isReplaying && activeAlertContext && (
        <AttachAlertToPlanModal
          open={showAttachAlertModal}
          alert={activeAlertContext}
          onClose={() => setShowAttachAlertModal(false)}
          onAttached={(res) => {
            const hypoId =
              res.hypothesisId ||
              (res.hypothesis && typeof res.hypothesis.hypothesisId === 'string'
                ? res.hypothesis.hypothesisId
                : '已附入');
            setAttachedAlertHypoId(hypoId);
          }}
          onToast={onToast}
        />
      )}
      </>
      )}
    </div>
  );
};
