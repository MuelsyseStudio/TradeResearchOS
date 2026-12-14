import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Ban,
  Calculator,
  CheckCircle2,
  Download,
  ExternalLink,
  Flame,
  Layers,
  Link2,
  Loader2,
  Lock,
  Maximize2,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { api } from '../api';
import { sanitizeDisplayTextV4, v4Api } from '../api-v4';
import { useReplay } from '../contexts/ReplayContext';
import type { EntityRef } from '../types';
import type {
  CatalystAiCheckResponse,
  ChainDivergenceStatus,
  PortfolioAvoidItem,
  PortfolioQuotaMode,
  PortfolioQuotaResponse,
  ThreeChannelCandidate,
  ThreeChannelChainEvaluationItem,
  ThreeChannelKey,
  ThreeChannelScanResponse,
} from '../types-v4';
import { TradePlanCardModal, type TradePlanSeed } from './TradePlanCardModal';

export interface ThreeChannelWorkspaceProps {
  onOpenFullscreenStock: (secidOrQuery: string, name?: string) => void;
  onOpenEntity?: (ref: EntityRef) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const CHANNEL_META: Record<ThreeChannelKey, { title: string; short: string; color: string; bg: string; desc: string }> = {
  launch: {
    title: '通道① · 启动池（右侧确认）',
    short: '启动池',
    color: 'var(--crimson)',
    bg: 'color-mix(in srgb, var(--crimson) 10%, transparent)',
    desc: '近3日涨停并集 ∪ 准涨停 · A(35%)+B(35%)+C(30%) 三层精算 + 认知库背书 + 一票否决',
  },
  ambush: {
    title: '通道② · 蓄势池（左侧埋伏 · 未触发不买）',
    short: '蓄势池',
    color: 'var(--navy)',
    bg: 'color-mix(in srgb, var(--navy) 10%, transparent)',
    desc: '均线粘合 ≤3.5% · 缩量收红 · MA20向上 · 强制标示未触发不买，当日配额恒为 0%',
  },
  independent: {
    title: '通道③ · 独立强度池（五条件合取 · 零折算）',
    short: '独立池',
    color: 'var(--teal)',
    bg: 'color-mix(in srgb, var(--teal) 10%, transparent)',
    desc: '防主线漏抓 · 两段式零幻觉催化实证闸门（公告白名单自动 confirmed / 未命中拦 rumor_pending 待核）',
  },
};

const VETO_LABELS: Record<string, string> = {
  below_ma60: '跌破 MA60',
  ma20_overextended: 'MA20 乖离过高',
  one_word_untradable: '一字板买不进',
  low_liquidity: '流动性不足',
  copycat_noise: '跟风杂毛',
  anomaly_redline: '异动红线/174监控',
  collapsed_chain: '崩塌链硬剔除',
  catalyst_unconfirmed: '催化未实证',
};

const SQUEEZE_REASON_LABELS: Record<string, string> = {
  theme_quota_full: '同题材已达30%上限',
  core_slots_full: '核心池已满5只上限',
  total_cap_reached: '总仓位触顶',
  already_held: '交易账本已持有同票',
  chase_guard: '5日涨幅过大不追高',
  ambush_untriggered: '蓄势未触发（配额0%）',
  catalyst_pending: '独立催化待核（rumor_pending）',
  indep_quota_full: '独立池已达10%上限',
  independent_cap_reached: '独立池已达10%上限',
};

const CONTRADICTION_TYPE_LABELS: Record<string, string> = {
  sector_strong_no_stock: '板块强但核心池零席',
  theme_zt_sector_down: '涨停多但板块大跌分歧',
  ambush_without_resonance: '高蓄势分无题材共振',
  height_breadth_split: '连板高度与全市场广度割裂',
  missing_input_tier_cross: '缺口敏感区间跨档',
  reject_outperforms_core: '规则 REJECT 阶段跑赢核心池',
};

function fmtNum(v: number | null | undefined, digits = 2, suffix = ''): string {
  if (v == null || !Number.isFinite(Number(v))) return '--';
  return `${Number(v).toFixed(digits)}${suffix}`;
}

function fmtPct(v: number | null | undefined, digits = 2): string {
  if (v == null || !Number.isFinite(Number(v))) return '--';
  const n = Number(v);
  return `${n > 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function scoreColor(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(Number(v))) return 'var(--text-muted)';
  const n = Number(v);
  if (n >= 0.75) return 'var(--crimson)';
  if (n >= 0.6) return 'var(--teal)';
  if (n >= 0.45) return 'var(--amber)';
  return 'var(--text-secondary)';
}

function renderChainTag(status?: ChainDivergenceStatus | null, sectorPct?: number | null, note?: string | null) {
  if (!status || status === 'neutral') return null;
  if (status === 'collapsed_excluded') {
    return (
      <span
        className="badge badge-crimson"
        style={{ fontSize: 10 }}
        title={note || '板块指数≤-3.5%或跌停≥3家，已硬剔除'}
      >
        崩塌链{sectorPct != null ? ` ${fmtPct(sectorPct, 1)}` : ''}
      </span>
    );
  }
  if (status === 'divergent_demoted') {
    return (
      <span
        className="badge badge-amber"
        style={{ fontSize: 10 }}
        title={note || '涨停家数多但板块/子分支大跌或红盘率低，已整链降权'}
      >
        链内分歧降权{sectorPct != null ? ` ${fmtPct(sectorPct, 1)}` : ''}
      </span>
    );
  }
  if (status === 'mainline') {
    return (
      <span
        className="badge badge-teal"
        style={{ fontSize: 10 }}
        title={note || '主线成立：涨停≥3且板块承接健康'}
      >
        主线{sectorPct != null ? ` ${fmtPct(sectorPct, 1)}` : ''}
      </span>
    );
  }
  return null;
}

function normalizeFunnelStages(raw: any, channel: ThreeChannelKey): Array<{ key: string; label: string; count: number }> {
  if (Array.isArray(raw?.stages) && raw.stages.length > 0) {
    return raw.stages.map((s: any, idx: number) => ({
      key: String(s?.key || `s${idx}`),
      label: String(s?.label || s?.name || s?.key || `阶段${idx + 1}`),
      count: Number(s?.count ?? 0),
    }));
  }
  if (!raw || typeof raw !== 'object') {
    return [{ key: 'empty', label: '待扫描', count: 0 }];
  }
  if (channel === 'launch') {
    return [
      { key: 'raw', label: '3日涨停∪准涨停', count: Number(raw.universeCount ?? raw.rawCount ?? raw.candidateCount ?? raw.inputCount ?? 0) },
      { key: 'filtered', label: '去ST/次新/崩塌链', count: Number(raw.afterChainFilterCount ?? raw.filteredCount ?? raw.evaluatedCount ?? 0) },
      { key: 'core', label: '核心入选', count: Number(raw.coreCount ?? raw.selectedCount ?? 0) },
      { key: 'watch', label: '观察档', count: Number(raw.watchCount ?? 0) },
      { key: 'reject', label: '一票否决', count: Number(raw.rejectCount ?? raw.rejectedCount ?? 0) },
    ];
  }
  if (channel === 'ambush') {
    return [
      { key: 'raw', label: '全A初筛', count: Number(raw.prefilteredCount ?? raw.rawCount ?? raw.universeCount ?? 0) },
      { key: 'pattern', label: 'K线精算评估', count: Number(raw.evaluatedCount ?? raw.patternPassedCount ?? raw.filteredCount ?? 0) },
      { key: 'ambush', label: '蓄势待触发(0%仓)', count: Number(raw.ambushCount ?? raw.selectedCount ?? raw.qualifiedCount ?? 0) },
    ];
  }
  return [
    { key: 'raw', label: '强形态五条件', count: Number(raw.entryMatchedCount ?? raw.evaluatedCount ?? raw.rawCount ?? 0) },
    { key: 'confirmed', label: '公告白名单实证', count: Number(raw.confirmedCount ?? raw.selectedCount ?? 0) },
    { key: 'pending', label: 'rumor_pending 待核', count: Number(raw.rumorPendingCount ?? raw.pendingCount ?? raw.watchCount ?? 0) },
    { key: 'reject', label: '否决/淘汰', count: Number(raw.rejectCount ?? raw.rejectedCount ?? 0) },
  ];
}

function downloadHtmlFile(html: string, fileName: string) {
  const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  window.setTimeout(() => URL.revokeObjectURL(url), 1500);
}

export const ThreeChannelWorkspace: React.FC<ThreeChannelWorkspaceProps> = ({
  onOpenFullscreenStock,
  onOpenEntity,
  onToast,
}) => {
  const { asOfDate, isReplaying } = useReplay();
  const effectiveAsOfDate = isReplaying && asOfDate ? asOfDate : null;

  const [scanData, setScanData] = useState<ThreeChannelScanResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  // Portfolio quota state
  const [portfolioMode, setPortfolioMode] = useState<PortfolioQuotaMode>('incremental_real');
  const [capOverrideInput, setCapOverrideInput] = useState<string>('');
  const [quotaData, setQuotaData] = useState<PortfolioQuotaResponse | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);

  // Stage 2 Catalyst Gate UI state (per stock code)
  const [aiCheckLoadingCode, setAiCheckLoadingCode] = useState<string | null>(null);
  const [aiCheckResults, setAiCheckResults] = useState<Record<string, CatalystAiCheckResponse>>({});
  const [overrideFormCode, setOverrideFormCode] = useState<string | null>(null);
  const [overrideUrl, setOverrideUrl] = useState('');
  const [overrideTitle, setOverrideTitle] = useState('');
  const [overrideNote, setOverrideNote] = useState('');
  const [savingOverride, setSavingOverride] = useState(false);

  // Freeze snapshot & offline HTML brief export
  const [freezing, setFreezing] = useState(false);
  const [lastFrozenInfo, setLastFrozenInfo] = useState<{ freezeBatchId?: string; sha256?: string; memberCount?: number } | null>(null);
  const [exportingBrief, setExportingBrief] = useState(false);

  // TradePlanCardModal integration
  const [planModalOpen, setPlanModalOpen] = useState(false);
  const [planSeed, setPlanSeed] = useState<TradePlanSeed | null>(null);

  const reqSeqRef = useRef(0);
  const quotaReqSeqRef = useRef(0);
  const catalystCheckSeqRef = useRef(0);
  const effectiveAsOfDateRef = useRef<string | null>(effectiveAsOfDate);
  effectiveAsOfDateRef.current = effectiveAsOfDate;
  const scanDataRef = useRef<ThreeChannelScanResponse | null>(null);
  scanDataRef.current = scanData;

  const loadScan = useCallback(
    async (opts?: { forceRefresh?: boolean; mode?: PortfolioQuotaMode; capOverride?: number | null }) => {
      const seq = ++reqSeqRef.current;
      quotaReqSeqRef.current += 1;
      setQuotaLoading(false);
      setLoading(true);
      setError('');
      const modeToUse = opts?.mode ?? portfolioMode;
      const parsedCap =
        opts?.capOverride !== undefined
          ? opts.capOverride
          : capOverrideInput.trim() !== '' && Number.isFinite(Number(capOverrideInput))
          ? Number(capOverrideInput)
          : null;
      try {
        const res = await v4Api.scanThreeChannels({
          asOfDate: effectiveAsOfDate,
          portfolioMode: modeToUse,
          totalCapPctOverride: parsedCap,
          forceRefresh: opts?.forceRefresh,
        });
        if (seq !== reqSeqRef.current) return;
        if (res && res.ok === false) {
          setError(sanitizeDisplayTextV4(res.error || '三通道扫描失败'));
          setScanData(null);
          setQuotaData(null);
          return;
        }
        setScanData(res);
        setQuotaData(res.portfolioQuota || null);
      } catch (err: any) {
        if (seq !== reqSeqRef.current) return;
        setError(sanitizeDisplayTextV4(err?.message || '三通道扫描请求失败'));
        setScanData(null);
        setQuotaData(null);
      } finally {
        if (seq === reqSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [effectiveAsOfDate, portfolioMode, capOverrideInput]
  );

  useEffect(() => {
    catalystCheckSeqRef.current += 1;
    setAiCheckLoadingCode(null);
    setAiCheckResults({});
    void loadScan();
  }, [effectiveAsOfDate]); // eslint-disable-line react-hooks/exhaustive-deps

  const recomputeQuota = useCallback(
    async (nextMode: PortfolioQuotaMode, nextCapOverride: number | null) => {
      if (!scanData) return;
      const seq = ++quotaReqSeqRef.current;
      setQuotaLoading(true);
      try {
        const res = await v4Api.computeThreeChannelQuota({
          scanResult: scanData,
          mode: nextMode,
          ...(nextCapOverride != null ? { totalPositionCapPct: nextCapOverride } : {}),
        });
        if (seq !== quotaReqSeqRef.current) return;
        if (res && res.ok !== false) {
          setQuotaData(res);
        } else if (res?.error) {
          onToast(res.error, 'warning');
        }
      } catch (err: any) {
        if (seq !== quotaReqSeqRef.current) return;
        onToast(err?.message || '重算组合配额失败', 'error');
      } finally {
        if (seq === quotaReqSeqRef.current) {
          setQuotaLoading(false);
        }
      }
    },
    [scanData, onToast]
  );

  const handleModeSwitch = (nextMode: PortfolioQuotaMode) => {
    setPortfolioMode(nextMode);
    const parsedCap = capOverrideInput.trim() !== '' && Number.isFinite(Number(capOverrideInput)) ? Number(capOverrideInput) : null;
    void recomputeQuota(nextMode, parsedCap);
  };

  const handleApplyCapOverride = () => {
    const parsedCap = capOverrideInput.trim() !== '' && Number.isFinite(Number(capOverrideInput)) ? Number(capOverrideInput) : null;
    void recomputeQuota(portfolioMode, parsedCap);
  };

  const handleOpenTradePlan = (item: ThreeChannelCandidate) => {
    const anchors = item.tradeAnchors || item.anchors || null;
    const price = item.price ?? item.close ?? anchors?.close ?? '';
    const recEntry = anchors?.recommendedPullbackEntry ?? item.entryAnchor ?? price;
    const recStop = anchors?.recommendedDefense ?? item.defenseAnchor ?? '';
    const high60 = anchors?.anchors?.high60 ?? anchors?.high60 ?? '';
    const channelLabel = CHANNEL_META[item.channel]?.short || item.channel;
    const noteParts = [
      `三通道·${channelLabel}`,
      item.theme ? `题材:${item.theme}` : '',
      item.channel === 'ambush' && item.triggerCondition ? `触发条件:${item.triggerCondition}` : '',
      item.ma60Exemption ? 'MA60待收复·仓位从严' : '',
    ].filter(Boolean);
    setPlanSeed({
      secid: item.secid,
      code: item.code,
      name: item.name,
      entryPrice: recEntry !== '' && recEntry != null ? Number(recEntry).toFixed(2) : '',
      stopLossPrice: recStop !== '' && recStop != null ? Number(recStop).toFixed(2) : '',
      targetPrice: high60 !== '' && high60 != null ? Number(high60).toFixed(2) : '',
      exitMode: item.channel === 'launch' ? 'trailing_trend' : 'fixed_target',
      anchors: anchors || undefined,
      abortRule: anchors?.defaultAbortRule || undefined,
      note: noteParts.join(' | '),
    });
    setPlanModalOpen(true);
  };

  const handleRunCatalystAiCheck = async (item: ThreeChannelCandidate) => {
    const seq = ++catalystCheckSeqRef.current;
    const expectedAsOf = effectiveAsOfDate;
    const scanDate = scanData?.asOfDate || scanData?.tradeDate || effectiveAsOfDate || new Date().toISOString().slice(0, 10);
    setAiCheckLoadingCode(item.code);
    try {
      const res = await v4Api.runThreeChannelCatalystAiCheck({
        code: item.code,
        name: item.name,
        date: scanDate,
      });
      const currentScanDate =
        scanDataRef.current?.asOfDate || scanDataRef.current?.tradeDate || effectiveAsOfDateRef.current || scanDate;
      if (effectiveAsOfDateRef.current !== expectedAsOf || currentScanDate !== scanDate) {
        return;
      }
      setAiCheckResults((prev) => ({ ...prev, [item.code]: res }));
      if (res?.ok === false) {
        onToast(res.error || '单票催化 AI 核查失败', 'warning');
      } else {
        onToast(`已完成 ${item.name}(${item.code}) 催化公告 AI 核查（需人工确认链接后放行）`, 'info');
      }
    } catch (err: any) {
      if (effectiveAsOfDateRef.current !== expectedAsOf) return;
      onToast(err?.message || '单票催化 AI 核查失败', 'error');
    } finally {
      if (seq === catalystCheckSeqRef.current) {
        setAiCheckLoadingCode(null);
      }
    }
  };

  const handleOpenOverrideForm = (item: ThreeChannelCandidate, prefillUrl?: string, prefillTitle?: string) => {
    setOverrideFormCode(item.code);
    setOverrideUrl(prefillUrl || item.catalystOverride?.url || item.catalystEvidence?.url || '');
    setOverrideTitle(prefillTitle || item.catalystOverride?.title || item.catalystEvidence?.title || '');
    setOverrideNote(item.catalystOverride?.note || '');
  };

  const handleSaveCatalystOverride = async (item: ThreeChannelCandidate) => {
    const cleanUrl = overrideUrl.trim();
    if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
      onToast('请粘贴有效的交易所/巨潮公告链接（需以 http:// 或 https:// 开头）', 'warning');
      return;
    }
    const scanDate = scanData?.asOfDate || scanData?.tradeDate || effectiveAsOfDate || new Date().toISOString().slice(0, 10);
    setSavingOverride(true);
    try {
      await v4Api.saveThreeChannelCatalystOverride({
        date: scanDate,
        code: item.code,
        url: cleanUrl,
        title: overrideTitle.trim() || `${item.name} 公告实证放行`,
        note: overrideNote.trim() || '人工核验交易所/巨潮公告后放行',
      });
      setOverrideFormCode(null);
      onToast(`已写入 ${item.name}(${item.code}) 公告实证放行记录并重算五条件硬闸门`, 'success');
      await loadScan({ forceRefresh: true });
    } catch (err: any) {
      onToast(err?.message || '保存公告实证放行失败', 'error');
    } finally {
      setSavingOverride(false);
    }
  };

  const handleDeleteCatalystOverride = async (item: ThreeChannelCandidate) => {
    const scanDate = scanData?.asOfDate || scanData?.tradeDate || effectiveAsOfDate || new Date().toISOString().slice(0, 10);
    setSavingOverride(true);
    try {
      await v4Api.deleteThreeChannelCatalystOverride({ date: scanDate, code: item.code });
      onToast(`已撤销 ${item.name}(${item.code}) 人工公告放行并重算闸门`, 'info');
      await loadScan({ forceRefresh: true });
    } catch (err: any) {
      onToast(err?.message || '撤销放行失败', 'error');
    } finally {
      setSavingOverride(false);
    }
  };

  const handleFreezeSnapshot = async () => {
    if (isReplaying) {
      onToast('历史回溯态下禁止写入实时冻结台账', 'warning');
      return;
    }
    if (!scanData) {
      onToast('请先完成三通道扫描后再冻结快照', 'warning');
      return;
    }
    setFreezing(true);
    try {
      const res = await api.freezeThreeChannelSnapshot({
        scanResult: scanData,
        portfolioQuota: quotaData,
        signalDate: scanData.asOfDate || scanData.tradeDate || undefined,
        tradeDate: scanData.asOfDate || scanData.tradeDate || undefined,
      });
      if (res && res.ok === false) {
        onToast(res.error || '冻结快照失败', 'error');
      } else {
        const fb = res.frozenBatch || res.batch || res;
        const batchId = fb?.freezeBatchId || res.freezeBatchId;
        const fp = fb?.dataFingerprint || fb?.sha256 || res.sha256;
        const mCount = res.memberCount ?? fb?.memberCount;
        setLastFrozenInfo({
          freezeBatchId: batchId,
          sha256: fp,
          memberCount: mCount,
        });
        onToast(
          `已不可变冻结当日三通道快照（含全部入选与 REJECT 标的）· 批次 ${batchId || '已落盘'}`,
          'success'
        );
      }
    } catch (err: any) {
      onToast(err?.message || '冻结三通道快照失败', 'error');
    } finally {
      setFreezing(false);
    }
  };

  const handleExportOfflineHtml = async () => {
    if (!scanData) {
      onToast('暂无可导出的三通道扫描数据', 'warning');
      return;
    }
    setExportingBrief(true);
    try {
      const payload = {
        ...scanData,
        portfolioQuota: quotaData || scanData.portfolioQuota || null,
      };
      const activeTheme: 'light' | 'dark' =
        typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'dark'
          ? 'dark'
          : 'light';
      const res = await api.exportBriefHtml({
        kind: 'three_channel',
        payload,
        saveToDisk: true,
        theme: activeTheme,
      });
      if (!res?.ok || !res.html) {
        onToast(res?.error || '导出离线 HTML 简报失败', 'error');
        return;
      }
      const fname = res.fileName || `${scanData.tradeDate || 'today'}_三通道盘后决策简报.html`;
      downloadHtmlFile(res.html, fname);
      const savedLoc = res.fullPath || res.savedPath || res.filePath;
      onToast(
        savedLoc
          ? `已导出零 CDN 离线 HTML 简报并落盘：${savedLoc}`
          : `已导出零 CDN 离线 HTML 简报：${fname}`,
        'success'
      );
    } catch (err: any) {
      onToast(err?.message || '导出离线 HTML 简报失败', 'error');
    } finally {
      setExportingBrief(false);
    }
  };

  const launchItems = useMemo<ThreeChannelCandidate[]>(() => {
    const ch = scanData?.channels?.launch;
    if (!ch) return [];
    if (Array.isArray(ch)) return ch.filter((x) => x.tier !== 'reject');
    return [...(ch.core || []), ...(ch.watch || [])];
  }, [scanData]);

  const ambushItems = useMemo<ThreeChannelCandidate[]>(() => {
    const ch = scanData?.channels?.ambush;
    if (!ch) return [];
    if (Array.isArray(ch)) return ch;
    return ch.candidates || ch.all || [];
  }, [scanData]);

  const independentItems = useMemo<ThreeChannelCandidate[]>(() => {
    const ch = scanData?.channels?.independent;
    if (!ch) return [];
    if (Array.isArray(ch)) return ch.filter((x) => x.tier !== 'reject');
    return [...(ch.confirmed || []), ...(ch.watch || [])];
  }, [scanData]);

  const avoidRows = useMemo<PortfolioAvoidItem[]>(() => {
    if (quotaData?.avoidList?.length) return quotaData.avoidList;
    const rawList = scanData?.avoidList || scanData?.rejected || [];
    return rawList.map((it: any) => ({
      secid: it.secid,
      code: it.code,
      name: it.name,
      channel: it.channel || 'launch',
      compositeScore: it.compositeScore ?? it.score ?? null,
      vetoReasons: Array.isArray(it.vetoReasons) ? it.vetoReasons : [],
      vetoLabels: Array.isArray(it.vetoReasonLabels)
        ? it.vetoReasonLabels
        : Array.isArray(it.vetoDetails)
        ? it.vetoDetails.map((d: any) => d.label || VETO_LABELS[d.code] || d.code)
        : undefined,
      detail: Array.isArray(it.vetoDetails)
        ? it.vetoDetails.map((d: any) => d.detail || d.label || d.code).join('；')
        : it.detail || it.note,
    }));
  }, [quotaData, scanData]);

  const chainGroups = useMemo(() => {
    const cd = scanData?.chainDivergence;
    if (!cd) {
      return {
        mainline: [] as ThreeChannelChainEvaluationItem[],
        divergent: [] as ThreeChannelChainEvaluationItem[],
        collapsed: [] as ThreeChannelChainEvaluationItem[],
      };
    }
    const all = Array.isArray(cd.items) ? cd.items : [];
    const statusOf = (x: ThreeChannelChainEvaluationItem) => x.chainStatus || x.status;
    const mainline = Array.isArray(cd.mainlineThemes)
      ? cd.mainlineThemes
      : Array.isArray(cd.mainline)
      ? cd.mainline
      : all.filter((x) => statusOf(x) === 'mainline');
    const divergent = Array.isArray(cd.divergentThemes)
      ? cd.divergentThemes
      : Array.isArray(cd.divergentDemoted)
      ? cd.divergentDemoted
      : all.filter((x) => statusOf(x) === 'divergent_demoted');
    const collapsed = Array.isArray(cd.collapsedThemes)
      ? cd.collapsedThemes
      : Array.isArray(cd.collapsedExcluded)
      ? cd.collapsedExcluded
      : all.filter((x) => statusOf(x) === 'collapsed_excluded');
    return { mainline, divergent, collapsed };
  }, [scanData]);

  const contradictionItems = useMemo(() => {
    const c = scanData?.contradictions;
    if (!c) return [];
    return Array.isArray(c.items) ? c.items : [];
  }, [scanData]);

  const renderStructuralLevelsBar = (item: ThreeChannelCandidate) => {
    const anchorObj = item.tradeAnchors || item.anchors || null;
    const a = anchorObj?.anchors || anchorObj || null;
    if (!a) return null;
    const levels = [
      { label: '平台上沿', val: a.platformUpper },
      { label: 'MA10', val: a.ma10 },
      { label: 'MA20', val: a.ma20 },
      { label: 'MA60', val: a.ma60 },
      { label: '爆量低', val: a.surgeDayLow },
      { label: 'VWAP', val: a.vwapCostEst },
      { label: '60D高', val: a.high60 },
    ].filter((lv) => lv.val != null && Number.isFinite(Number(lv.val)));
    if (levels.length === 0) return null;
    const recDef = anchorObj?.recommendedDefense ?? item.defenseAnchor;
    const atr14 = anchorObj?.atr14;
    return (
      <div
        className="mono"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          gap: '4px 8px',
          fontSize: 10.5,
          color: 'var(--text-secondary)',
          padding: '5px 8px',
          borderRadius: 6,
          background: 'var(--bg-soft)',
          border: '1px solid var(--border)',
        }}
      >
        {levels.map((lv) => (
          <span key={lv.label}>
            <span style={{ color: 'var(--text-muted)' }}>{lv.label}</span>{' '}
            <strong style={{ color: 'var(--text)' }}>¥{Number(lv.val).toFixed(2)}</strong>
          </span>
        ))}
        {recDef != null && (
          <span style={{ color: 'var(--teal)', fontWeight: 700 }}>荐防 ¥{Number(recDef).toFixed(2)}</span>
        )}
        {atr14 != null && (
          <span style={{ color: 'var(--navy)' }}>ATR14 ¥{Number(atr14).toFixed(2)}</span>
        )}
      </div>
    );
  };

  const renderHistoricalDistBadge = (item: ThreeChannelCandidate) => {
    const hd = item.historicalDist;
    if (!hd || hd.insufficientSample || (hd.sampleN ?? 0) < 20) {
      return (
        <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
          {hd?.message || '历史同类样本不足20笔，不估期望值'}
        </span>
      );
    }
    return (
      <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-secondary)' }}>
        历史实证(n={hd.sampleN})：T+5 中位 <strong>{fmtPct(hd.t5MedianPct, 1)}</strong> (p20 {fmtPct(hd.t5P20Pct, 1)} ~ p80{' '}
        {fmtPct(hd.t5P80Pct, 1)})
        {hd.t20MedianPct != null ? ` · T+20 中位 ${fmtPct(hd.t20MedianPct, 1)}` : ''}
      </span>
    );
  };

  const renderChannelSection = (channelKey: ThreeChannelKey, items: ThreeChannelCandidate[]) => {
    const meta = CHANNEL_META[channelKey];
    const isAmbush = channelKey === 'ambush';
    const isIndep = channelKey === 'independent';

    return (
      <section key={channelKey} className="cockpit-sheet" style={{ minWidth: 0 }}>
        <div
          className="cockpit-sheet-head"
          style={{
            borderTop: `2px solid ${meta.color}`,
            flexWrap: 'wrap',
            gap: 8,
          }}
        >
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title" style={{ color: meta.color }}>
              {channelKey === 'launch' ? (
                <Flame size={14} />
              ) : channelKey === 'ambush' ? (
                <Layers size={14} />
              ) : (
                <Zap size={14} />
              )}
              {meta.title}
            </h3>
            <span className="badge mono" style={{ background: meta.bg, color: meta.color, fontWeight: 700 }}>
              {items.length} 只
            </span>
            {isAmbush && (
              <span className="badge badge-amber" style={{ fontWeight: 700 }}>
                未触发不买 · 当日配额恒 0%
              </span>
            )}
            <span className="cockpit-sheet-meta">{meta.desc}</span>
          </div>
        </div>

        {items.length === 0 ? (
          <div style={{ padding: '20px 16px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
            {loading
              ? `正在扫描${meta.short}...`
              : `当日${meta.short}暂无符合硬门槛的标的（宁缺毋滥，严禁降标准凑数）`}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, padding: 12 }}>
            {/* Compact overview table */}
            <div style={{ overflowX: 'auto' }}>
              <table className="cockpit-table" style={{ fontSize: 12 }}>
                <thead>
                  <tr>
                    <th>标的 / 角色 / 题材</th>
                    <th className="num-col">现价 / 涨跌</th>
                    <th className="num-col">成交额 / 量比</th>
                    {channelKey === 'launch' && <th className="num-col">A / B / C / 总分</th>}
                    {isAmbush && <th className="num-col">均线粘合 / 量比</th>}
                    {isIndep && <th>催化闸门 / 五条件</th>}
                    <th>状态 / 关键纪律</th>
                    <th style={{ textAlign: 'right' }}>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {items.map((it) => {
                    const totalScore = it.compositeScore ?? it.score ?? null;
                    const price = it.price ?? it.close ?? null;
                    return (
                      <tr key={`${channelKey}-${it.code}`}>
                        <td>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <strong style={{ color: 'var(--text)' }}>{it.name}</strong>
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {it.code}
                            </span>
                            {it.role && <span className="hunter-leader-tag">{it.role}</span>}
                            {renderChainTag(it.chainStatus, null, it.chainNote)}
                            {it.ma60Exemption && (
                              <span className="badge badge-amber" style={{ fontSize: 10 }} title={it.ma60ExemptionNote || '底部爆量启动收复在即'}>
                                MA60待收复·仓位从严
                              </span>
                            )}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', marginTop: 2, fontSize: 11, color: 'var(--text-muted)' }}>
                            <span>{it.theme || it.industry || '独立/未归题材'}</span>
                            {(Array.isArray(it.kbCards) && it.kbCards.length > 0
                              ? it.kbCards.map((c: any) => String(c?.id || c))
                              : it.kbCardIds || []
                            )
                              .slice(0, 3)
                              .map((cid: string) => (
                                <button
                                  key={cid}
                                  type="button"
                                  className="ref-chip ref-chip-method"
                                  style={{ fontSize: 10, padding: '0 5px' }}
                                  onClick={() => onOpenEntity?.({ kind: 'cognition', id: String(cid) })}
                                >
                                  认知卡{cid}
                                </button>
                              ))}
                          </div>
                        </td>
                        <td className="num-col mono">
                          <div style={{ fontWeight: 700 }}>{price != null ? `¥${Number(price).toFixed(2)}` : '--'}</div>
                          <div
                            style={{
                              fontSize: 11,
                              fontWeight: 700,
                              color: (it.pct ?? 0) > 0 ? 'var(--crimson)' : (it.pct ?? 0) < 0 ? 'var(--teal)' : 'var(--text-muted)',
                            }}
                          >
                            {fmtPct(it.pct)}
                          </div>
                        </td>
                        <td className="num-col mono">
                          <div>{it.amountYi != null ? `${Number(it.amountYi).toFixed(2)}亿` : '--'}</div>
                          <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                            量比 {fmtNum(it.volRatio, 2)} · 换手 {fmtNum(it.turnoverPct, 1, '%')}
                          </div>
                        </td>

                        {channelKey === 'launch' && (
                          <td className="num-col mono">
                            <div style={{ fontWeight: 800, color: scoreColor(totalScore) }}>
                              {fmtNum(totalScore, 2)}
                            </div>
                            <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                              A {fmtNum(it.scores?.A ?? it.scoreA, 2)} · B {fmtNum(it.scores?.B ?? it.scoreB, 2)} · C{' '}
                              {fmtNum(it.scores?.C ?? it.scoreC, 2)}
                            </div>
                          </td>
                        )}

                        {isAmbush && (
                          <td className="num-col mono">
                            <div>粘合 {fmtNum(it.maConvergencePct, 2, '%')}</div>
                            <div style={{ fontSize: 10.5, color: 'var(--teal)' }}>
                              缩量量比 {fmtNum(it.volRatio, 2)}
                            </div>
                          </td>
                        )}

                        {isIndep && (
                          <td>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                              {it.catalystStatus === 'confirmed' || it.catalystStatus === 'manual_override' ? (
                                <span className="badge badge-emerald" style={{ fontSize: 10.5 }}>
                                  <CheckCircle2 size={10} />{' '}
                                  {it.catalystSource === 'manual_override' || it.catalystOverride
                                    ? 'confirmed · 人工公告放行'
                                    : 'confirmed · 公告白名单'}
                                </span>
                              ) : (
                                <span className="badge badge-amber" style={{ fontSize: 10.5 }}>
                                  <AlertTriangle size={10} /> rumor_pending · 暂拦观察档
                                </span>
                              )}
                              <span className="mono" style={{ fontSize: 11, fontWeight: 700, color: scoreColor(totalScore) }}>
                                A {fmtNum(it.scores?.A ?? it.scoreA, 2)} / 总 {fmtNum(totalScore, 2)}
                              </span>
                            </div>
                          </td>
                        )}

                        <td style={{ maxWidth: 280 }}>
                          {isAmbush ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                              <span className="badge badge-amber" style={{ alignSelf: 'flex-start', fontSize: 10, fontWeight: 700 }}>
                                未触发不买 · executable: false
                              </span>
                              <span style={{ fontSize: 11, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                                触发条件：{it.triggerCondition || '放量≥1.5x站上平台上沿，或同题材首板≥2家'}
                              </span>
                            </div>
                          ) : (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                              <span
                                className={`badge ${
                                  it.tier === 'core' || it.tier === 'independent' ? 'badge-crimson' : 'badge-muted'
                                }`}
                                style={{ alignSelf: 'flex-start', fontSize: 10 }}
                              >
                                {it.tier === 'core'
                                  ? '核心入选'
                                  : it.tier === 'independent'
                                  ? '独立强入选（五条件全过）'
                                  : it.tier === 'independent_watch'
                                  ? '独立观察（等待催化实证）'
                                  : it.tier}
                              </span>
                              {renderHistoricalDistBadge(it)}
                            </div>
                          )}
                        </td>

                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 5 }}>
                            <button
                              type="button"
                              className="btn btn-xs btn-primary"
                              onClick={() => handleOpenTradePlan(it)}
                              title="带入7个结构关键位与ATR(14)双校验打开交易计划卡"
                            >
                              <Calculator size={11} /> 计划卡
                            </button>
                            <button
                              type="button"
                              className="btn btn-xs btn-ghost"
                              onClick={() => onOpenFullscreenStock(it.secid || it.code, it.name)}
                              title="全屏 K 线复核"
                            >
                              <Maximize2 size={11} />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Detailed Stock Cards with Structural Anchors & Channel 3 Stage-2 Catalyst Gate Controls */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))',
                gap: 10,
              }}
            >
              {items.map((it) => {
                const aiRes = aiCheckResults[it.code];
                const isOverrideOpen = overrideFormCode === it.code;
                return (
                  <div
                    key={`card-${channelKey}-${it.code}`}
                    style={{
                      padding: 11,
                      borderRadius: 9,
                      border: `1px solid ${
                        isAmbush
                          ? 'color-mix(in srgb, var(--amber) 40%, var(--border))'
                          : isIndep && it.catalystStatus !== 'confirmed' && it.catalystStatus !== 'manual_override'
                          ? 'color-mix(in srgb, var(--amber) 45%, var(--border))'
                          : 'var(--border)'
                      }`,
                      background: 'var(--bg-elev)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 7,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        <strong style={{ fontSize: 13.5, color: 'var(--text)' }}>{it.name}</strong>
                        <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {it.code}
                        </span>
                        <span className="badge" style={{ background: meta.bg, color: meta.color, fontSize: 10 }}>
                          {meta.short}
                        </span>
                        {isAmbush && (
                          <span className="badge badge-amber" style={{ fontSize: 10, fontWeight: 700 }}>
                            未触发不买
                          </span>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 5 }}>
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          onClick={() => handleOpenTradePlan(it)}
                        >
                          <Calculator size={11} /> 交易计划卡
                        </button>
                        <button
                          type="button"
                          className="btn btn-xs btn-ghost"
                          onClick={() => onOpenFullscreenStock(it.secid || it.code, it.name)}
                        >
                          <Maximize2 size={11} /> K线
                        </button>
                      </div>
                    </div>

                    {renderStructuralLevelsBar(it)}

                    {isAmbush && (
                      <div
                        style={{
                          padding: '6px 9px',
                          borderRadius: 6,
                          background: 'var(--amber-soft)',
                          border: '1px solid color-mix(in srgb, var(--amber) 38%, transparent)',
                          fontSize: 11.5,
                          color: 'var(--text)',
                        }}
                      >
                        <strong style={{ color: 'var(--amber)' }}>蓄势待触发纪律：</strong>
                        {it.triggerCondition || '放量≥1.5x站上平台上沿或同题材首板≥2家，未触发绝不买入'}
                      </div>
                    )}

                    {/* Channel 3: 5-condition strict gate + 2-stage catalyst controls */}
                    {isIndep && (
                      <div
                        style={{
                          padding: '8px 10px',
                          borderRadius: 7,
                          background: 'var(--bg-soft)',
                          border: '1px solid var(--border)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 6,
                        }}
                      >
                        {(it.independentGate || it.independentGates) && (() => {
                          const g = it.independentGate || it.independentGates;
                          return (
                            <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', fontSize: 10.5 }}>
                              {[
                                { k: '无一票否决', ok: g.noVeto },
                                { k: 'A≥0.85', ok: g.strongMainForce ?? g.scoreAOk },
                                { k: '突破有效', ok: g.breakoutValid },
                                { k: '催化confirmed', ok: g.catalystConfirmed },
                                { k: '总分≥0.60', ok: g.scorePassed ?? g.totalScoreOk },
                              ].map((gate) => (
                                <span
                                  key={gate.k}
                                  className={`badge ${gate.ok ? 'badge-emerald' : 'badge-amber'}`}
                                  style={{ fontSize: 10 }}
                                >
                                  {gate.ok ? '✓' : '✕'} {gate.k}
                                </span>
                              ))}
                            </div>
                          );
                        })()}

                        {it.catalystEvidence ? (
                          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                            <strong style={{ color: 'var(--emerald)' }}>实证公告：</strong>
                            {it.catalystEvidence.category ? `[${it.catalystEvidence.category}] ` : ''}
                            {it.catalystEvidence.title}
                            {it.catalystEvidence.date ? ` (${it.catalystEvidence.date})` : ''}
                            {it.catalystEvidence.url && (
                              <a
                                href={it.catalystEvidence.url}
                                target="_blank"
                                rel="noreferrer"
                                style={{ marginLeft: 6, color: 'var(--teal)', display: 'inline-flex', alignItems: 'center', gap: 2 }}
                              >
                                原文 <ExternalLink size={10} />
                              </a>
                            )}
                          </div>
                        ) : (
                          <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                            Stage 1 交易所公告白名单未命中硬催化（业绩预增/中标合同/并购重组/回购增持/提价投产），默认置 <code>rumor_pending</code> 拦在观察档。
                          </div>
                        )}

                        {/* Two Stage-2 Catalyst Gate Action Buttons */}
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
                          <button
                            type="button"
                            className="btn btn-xs"
                            disabled={aiCheckLoadingCode === it.code}
                            onClick={() => void handleRunCatalystAiCheck(it)}
                          >
                            {aiCheckLoadingCode === it.code ? <Loader2 size={11} className="spin" /> : <Sparkles size={11} />}
                            {aiCheckLoadingCode === it.code ? 'AI 核查中...' : '一键 AI 核查'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-xs btn-primary"
                            disabled={isReplaying}
                            onClick={() =>
                              isOverrideOpen ? setOverrideFormCode(null) : handleOpenOverrideForm(it)
                            }
                          >
                            <Link2 size={11} /> 贴公告链接确认放行
                          </button>
                          {(it.catalystSource === 'manual_override' || it.catalystOverride) && !isReplaying && (
                            <button
                              type="button"
                              className="btn btn-xs btn-ghost"
                              disabled={savingOverride}
                              onClick={() => void handleDeleteCatalystOverride(it)}
                              style={{ color: 'var(--crimson)' }}
                            >
                              <Trash2 size={11} /> 撤销放行
                            </button>
                          )}
                        </div>

                        {/* AI Check result box (Stage 2 assist without auto-bypass) */}
                        {aiRes && (() => {
                          const assess = aiRes.aiAssessment;
                          const verdictText = aiRes.verdictLabel || assess?.verdict || aiRes.verdict || '已完成核查';
                          const summaryText = assess?.summary || aiRes.summary || '已完成公告核查';
                          const firstCited = assess?.citedEvidence?.[0];
                          const sugUrl = aiRes.suggestedUrl || firstCited?.url || aiRes.whitelistMatch?.url || '';
                          const sugTitle = aiRes.suggestedTitle || firstCited?.title || aiRes.whitelistMatch?.title || '';
                          const disclaimerText =
                            assess?.recommendation ||
                            aiRes.disclaimer ||
                            '注：AI 核查仅作辅助复核，不会自动绕过闸门；确认有效后请人工贴入公告链接留痕放行。';
                          return (
                            <div
                              style={{
                                padding: '7px 9px',
                                borderRadius: 6,
                                background: 'color-mix(in srgb, var(--navy) 6%, var(--bg-elev))',
                                border: '1px solid var(--border)',
                                fontSize: 11.5,
                                lineHeight: 1.5,
                              }}
                            >
                              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                                <strong style={{ color: 'var(--navy)' }}>
                                  AI 核查意见：{verdictText}
                                  {assess?.confidence ? ` (${assess.confidence})` : ''}
                                </strong>
                                {sugUrl && !isReplaying && (
                                  <button
                                    type="button"
                                    className="btn btn-xs btn-ghost"
                                    style={{ color: 'var(--teal)' }}
                                    onClick={() => handleOpenOverrideForm(it, sugUrl, sugTitle)}
                                  >
                                    填入建议链接去确认
                                  </button>
                                )}
                              </div>
                              <div style={{ color: 'var(--text-secondary)', marginTop: 3 }}>{summaryText}</div>
                              <div style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>{disclaimerText}</div>
                            </div>
                          );
                        })()}

                        {/* Manual Override URL form */}
                        {isOverrideOpen && (
                          <div
                            style={{
                              padding: '8px 9px',
                              borderRadius: 6,
                              background: 'var(--bg-elev)',
                              border: '1px solid color-mix(in srgb, var(--teal) 45%, var(--border))',
                              display: 'flex',
                              flexDirection: 'column',
                              gap: 6,
                            }}
                          >
                            <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--teal)' }}>
                              人工公告实证放行（写入当日审计指纹，重算五条件闸门）
                            </div>
                            <input
                              className="input mono"
                              style={{ fontSize: 11.5 }}
                              placeholder="粘贴交易所/巨潮公告链接（https://...）"
                              value={overrideUrl}
                              onChange={(e) => setOverrideUrl(e.target.value)}
                            />
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                              <input
                                className="input"
                                style={{ fontSize: 11.5 }}
                                placeholder="公告标题（可选）"
                                value={overrideTitle}
                                onChange={(e) => setOverrideTitle(e.target.value)}
                              />
                              <input
                                className="input"
                                style={{ fontSize: 11.5 }}
                                placeholder="核验简述（如：签订重大供货合同）"
                                value={overrideNote}
                                onChange={(e) => setOverrideNote(e.target.value)}
                              />
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                              <button
                                type="button"
                                className="btn btn-xs btn-ghost"
                                onClick={() => setOverrideFormCode(null)}
                              >
                                取消
                              </button>
                              <button
                                type="button"
                                className="btn btn-xs btn-primary"
                                disabled={savingOverride}
                                onClick={() => void handleSaveCatalystOverride(it)}
                              >
                                {savingOverride ? '写入中...' : '确认实证并放行'}
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </section>
    );
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Top Command Header */}
      <section className="cockpit-sheet">
        <div
          style={{
            padding: '10px 14px',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 14.5, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Layers size={15} color="var(--crimson)" />
                三通道选股扫描主工作台
              </strong>
              {(scanData?.asOfDate || scanData?.tradeDate) && (
                <span className="badge badge-muted mono" style={{ fontSize: 11 }}>
                  交易日 {scanData.asOfDate || scanData.tradeDate}
                </span>
              )}
              {scanData?.marketContext?.temperatureT != null && (
                <span className="badge badge-teal mono" style={{ fontSize: 11 }}>
                  温度 T {Number(scanData.marketContext.temperatureT).toFixed(1)}°
                </span>
              )}
              {(scanData?.totalPositionCapPct != null || scanData?.marketContext?.formalPositionCapPct != null) && (
                <span className="badge badge-muted mono" style={{ fontSize: 11 }}>
                  V2 正式仓位上限 {scanData.totalPositionCapPct ?? scanData.marketContext?.formalPositionCapPct}%
                </span>
              )}
              {scanData?.capUnitAudit && (
                <span
                  className={`badge mono ${
                    scanData.capUnitAudit.unitStatus === 'degraded_unverified' ? 'badge-crimson' : 'badge-emerald'
                  }`}
                  style={{ fontSize: 10.5 }}
                  title={`市值单位反算自检：${scanData.capUnitAudit.unitStatus} · 样本 ${scanData.capUnitAudit.sampleCount ?? 0} · 源 ${scanData.capUnitAudit.sourceTag || '--'}`}
                >
                  市值口径:{' '}
                  {scanData.capUnitAudit.unitStatus === 'degraded_unverified'
                    ? '未校验降级(已置空)'
                    : scanData.capUnitAudit.unitStatus}
                </span>
              )}
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              严格分离「启动 / 蓄势 / 独立」三通道漏斗 · 链内分歧双向检验 · 真实持仓增量配额与挤出顺位 · 规则 REJECT 不可变冻结结算
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={loading}
              onClick={() => void loadScan({ forceRefresh: true })}
            >
              <RefreshCw size={12} className={loading ? 'spin' : ''} />
              {loading ? '扫描中...' : '重新扫描'}
            </button>
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={freezing || isReplaying || !scanData}
              onClick={() => void handleFreezeSnapshot()}
              title={isReplaying ? '历史回溯态下禁止写入实时冻结台账' : '将当日三通道全部入选与 REJECT 标的不可变冻结写入冻结台账'}
            >
              {freezing ? <Loader2 size={12} className="spin" /> : <Lock size={12} />}
              {freezing ? '冻结中...' : '冻结当日快照'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={exportingBrief || !scanData}
              onClick={() => void handleExportOfflineHtml()}
              title="生成零外部 CDN、单文件自包含、支持打印的三通道盘后决策简报 HTML"
            >
              {exportingBrief ? <Loader2 size={12} className="spin" /> : <Download size={12} />}
              导出离线 HTML 简报
            </button>
          </div>
        </div>

        {lastFrozenInfo?.freezeBatchId && (
          <div
            className="mono"
            style={{
              padding: '6px 14px',
              borderTop: '1px solid var(--border)',
              background: 'var(--emerald-soft)',
              color: 'var(--emerald)',
              fontSize: 11.5,
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <ShieldCheck size={13} />
            <span>
              已不可变冻结批次 <strong>{lastFrozenInfo.freezeBatchId}</strong>
              {lastFrozenInfo.memberCount != null ? ` · 记录 ${lastFrozenInfo.memberCount} 只标的（含 REJECT）` : ''}
              {lastFrozenInfo.sha256 ? ` · SHA256 ${String(lastFrozenInfo.sha256).slice(0, 14)}…` : ''}
            </span>
          </div>
        )}

        {error && (
          <div
            role="alert"
            style={{
              padding: '9px 14px',
              borderTop: '1px solid var(--border)',
              background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-elev))',
              color: 'var(--crimson)',
              fontSize: 12,
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <AlertTriangle size={14} /> {error}
          </div>
        )}
      </section>

      {/* Section 1: 严格分离的三通道独立漏斗（3 行独立，绝不合并总数） */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title">三通道独立漏斗（严禁合并计数）</h3>
            <span className="cockpit-sheet-meta">
              {scanData?.funnel?.mergedProhibitedNote || '三通道逻辑口径异构，严禁将启动/蓄势/独立数量直接相加'}
            </span>
          </div>
        </div>
        <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
          {(['launch', 'ambush', 'independent'] as ThreeChannelKey[]).map((chKey) => {
            const meta = CHANNEL_META[chKey];
            const stages = normalizeFunnelStages(scanData?.funnel?.[chKey], chKey);
            return (
              <div
                key={chKey}
                style={{
                  padding: '9px 12px',
                  borderRadius: 'var(--radius-xs)',
                  border: '1px solid var(--border)',
                  borderTop: `2px solid ${meta.color}`,
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ minWidth: 185 }}>
                  <strong style={{ fontSize: 12.5, color: meta.color }}>{meta.title}</strong>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1 }}>
                  {stages.map((st, idx) => (
                    <React.Fragment key={st.key}>
                      {idx > 0 && <span style={{ color: 'var(--text-muted)', fontSize: 11 }}>→</span>}
                      <div
                        className="mono"
                        style={{
                          padding: '3px 8px',
                          borderRadius: 6,
                          background: 'var(--bg-elev)',
                          border: '1px solid var(--border)',
                          fontSize: 11.5,
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 5,
                        }}
                      >
                        <span style={{ color: 'var(--text-muted)' }}>{st.label}</span>
                        <strong style={{ color: idx === stages.length - 1 ? meta.color : 'var(--text)' }}>
                          {st.count}
                        </strong>
                      </div>
                    </React.Fragment>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      </section>

      {/* Section 2: 链内分歧双向检验 & 崩塌链硬剔除摘要 */}
      {(chainGroups.mainline.length > 0 || chainGroups.divergent.length > 0 || chainGroups.collapsed.length > 0) && (
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h3 className="cockpit-sheet-title">链内分歧双向检验与崩塌链摘要</h3>
              <span className="cockpit-sheet-meta">
                主线 {chainGroups.mainline.length} · 链内分歧降权 {chainGroups.divergent.length} · 崩塌链硬剔除{' '}
                {chainGroups.collapsed.length}
              </span>
            </div>
          </div>
          <div
            style={{
              padding: 12,
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 260px), 1fr))',
              gap: 10,
            }}
          >
            {[
              { title: '主线成立（正常放行）', color: 'var(--teal)', list: chainGroups.mainline, badgeCls: 'badge-teal' },
              { title: '链内分歧降权（不得列主线）', color: 'var(--amber)', list: chainGroups.divergent, badgeCls: 'badge-amber' },
              { title: '崩塌链硬剔除（强制过滤）', color: 'var(--crimson)', list: chainGroups.collapsed, badgeCls: 'badge-crimson' },
            ].map((grp) => (
              <div
                key={grp.title}
                style={{
                  padding: '9px 11px',
                  borderRadius: 8,
                  border: '1px solid var(--border)',
                  background: 'var(--bg-soft)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 6,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                  <strong style={{ fontSize: 12, color: grp.color }}>{grp.title}</strong>
                  <span className={`badge ${grp.badgeCls} mono`} style={{ fontSize: 10.5 }}>
                    {grp.list.length}
                  </span>
                </div>
                {grp.list.length === 0 ? (
                  <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>无命中</div>
                ) : (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {grp.list.map((th) => {
                      const thName = th.label || th.theme || th.key || '未命名题材';
                      return (
                        <span
                          key={th.key || thName}
                          className="mono"
                          title={th.chainNote || th.note || `${thName}: 涨停${th.ztCount}家 · 板块${fmtPct(th.sectorPct, 1)}`}
                          style={{
                            fontSize: 11,
                            padding: '2px 7px',
                            borderRadius: 5,
                            background: 'var(--bg-elev)',
                            border: '1px solid var(--border)',
                          }}
                        >
                          <strong>{thName}</strong> ({th.ztCount}板
                          {th.sectorPct != null ? ` · ${fmtPct(th.sectorPct, 1)}` : ''})
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Section 3: 纯确定性「矛盾与反证」看板 */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <ShieldAlert size={14} color={contradictionItems.length > 0 ? 'var(--amber)' : 'var(--emerald)'} />
              确定性「矛盾与反证」审计（零 LLM 纯规则）
            </h3>
            <span className="cockpit-sheet-meta">
              检出 {contradictionItems.length} 条 · 同步注入每日复盘 AI 强制逐条回应
            </span>
          </div>
        </div>
        <div style={{ padding: 12 }}>
          {contradictionItems.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--emerald)', display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={14} /> 当日纯规则 6 类矛盾与反证未检出异常冲突。
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
              {contradictionItems.map((c: any, idx: number) => {
                const isHigh = c.severity === 'high';
                return (
                  <div
                    key={c.id || idx}
                    style={{
                      padding: '8px 11px',
                      borderRadius: 7,
                      background: isHigh
                        ? 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))'
                        : 'color-mix(in srgb, var(--amber) 7%, var(--bg-soft))',
                      border: `1px solid ${
                        isHigh
                          ? 'color-mix(in srgb, var(--crimson) 38%, var(--border))'
                          : 'color-mix(in srgb, var(--amber) 38%, var(--border))'
                      }`,
                      fontSize: 12,
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <span className={`badge ${isHigh ? 'badge-crimson' : 'badge-amber'}`} style={{ fontSize: 10 }}>
                        {isHigh ? '高优先反证' : '中优先提示'}
                      </span>
                      <span className="badge badge-muted mono" style={{ fontSize: 10 }}>
                        {CONTRADICTION_TYPE_LABELS[c.type] || c.type}
                      </span>
                      <strong style={{ color: 'var(--text)' }}>{c.title}</strong>
                    </div>
                    <div style={{ color: 'var(--text-secondary)', lineHeight: 1.5 }}>{c.evidence || c.detail}</div>
                    {(c.guidance || c.suggestedAction) && (
                      <div style={{ fontSize: 11.5, color: 'var(--navy)', fontWeight: 600 }}>
                        纪律动作：{c.guidance || c.suggestedAction}
                      </div>
                    )}
                    {(c.resultingNote || c.resultingWarning) && (
                      <div style={{ fontSize: 11, color: 'var(--amber)' }}>
                        Resulting 小样本防护：{c.resultingNote || c.resultingWarning}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>

      {/* Section 4: 三通道分离候选表与个股卡片（严格分三块） */}
      {renderChannelSection('launch', launchItems)}
      {renderChannelSection('ambush', ambushItems)}
      {renderChannelSection('independent', independentItems)}

      {/* Section 5: 组合配额与挤出顺位面板（支持联动真实持仓 vs 纯当日独立模拟组合一键切换） */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title">组合配额裁剪 &amp; 挤出顺位表（Squeeze-Out Queue）</h3>
            <span className="cockpit-sheet-meta">
              单票≤15% · 核心≤5只 · 同题材≤30% · 独立池单票≤5%/合计≤10%（不占主线题材额） · 蓄势池恒0%
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="cockpit-action-group" role="tablist" aria-label="组合配额模式切换">
              <button
                type="button"
                role="tab"
                aria-selected={portfolioMode === 'incremental_real'}
                className="cockpit-seg-btn"
                style={portfolioMode === 'incremental_real' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                onClick={() => handleModeSwitch('incremental_real')}
              >
                联动真实持仓
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={portfolioMode === 'standalone_sim'}
                className="cockpit-seg-btn"
                style={portfolioMode === 'standalone_sim' ? { background: 'var(--teal-soft)', color: 'var(--teal)' } : undefined}
                onClick={() => handleModeSwitch('standalone_sim')}
              >
                纯当日独立模拟组合
              </button>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 11.5 }}>
              <span style={{ color: 'var(--text-muted)' }}>总仓上限%</span>
              <input
                type="number"
                min={0}
                max={100}
                step={5}
                className="input mono"
                style={{ width: 64, height: 26, fontSize: 11.5, padding: '0 6px' }}
                placeholder={String(scanData?.totalPositionCapPct ?? scanData?.marketContext?.formalPositionCapPct ?? quotaData?.totalPositionCapPct ?? 60)}
                value={capOverrideInput}
                onChange={(e) => setCapOverrideInput(e.target.value)}
              />
              <button type="button" className="btn btn-xs" disabled={quotaLoading} onClick={handleApplyCapOverride}>
                {quotaLoading ? <Loader2 size={11} className="spin" /> : '重算'}
              </button>
            </label>
          </div>
        </div>

        <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 12 }}>
          {/* Quota KPI Summary */}
          {quotaData && (
            <div
              className="mono"
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))',
                gap: 8,
              }}
            >
              {[
                { label: '模式', val: quotaData.mode === 'incremental_real' ? '联动真实持仓' : '当日独立模拟', color: 'var(--navy)' },
                { label: '总仓位上限', val: `${fmtNum(quotaData.totalPositionCapPct, 1)}%`, color: 'var(--text)' },
                { label: '已持真实仓位', val: `${fmtNum(quotaData.existingExposurePct, 1)}%`, color: 'var(--text-secondary)' },
                { label: '建议新增仓位', val: `+${fmtNum(quotaData.plannedNewPct, 1)}%`, color: 'var(--teal)' },
                { label: '合并后总仓位', val: `${fmtNum(quotaData.combinedExposurePct, 1)}%`, color: 'var(--crimson)' },
              ].map((k) => (
                <div
                  key={k.label}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 7,
                    background: 'var(--bg-soft)',
                    border: '1px solid var(--border)',
                  }}
                >
                  <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{k.label}</div>
                  <div style={{ fontSize: 15, fontWeight: 800, color: k.color, marginTop: 2 }}>{k.val}</div>
                </div>
              ))}
            </div>
          )}

          {/* Theme Exposure Pills */}
          {(quotaData?.themeExposure || []).length > 0 && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11.5 }}>
              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>同题材配额占用（≤30%）：</span>
              {quotaData!.themeExposure.map((te) => {
                const capLimit = te.maxThemePct ?? te.capPct ?? 30;
                const isAtOrOver = te.atCap || te.exceedsCap || te.status === 'at_cap' || te.status === 'over_cap' || te.combinedPct >= capLimit;
                return (
                  <span
                    key={te.theme}
                    className={`badge mono ${isAtOrOver ? 'badge-amber' : 'badge-muted'}`}
                    style={{ fontSize: 11 }}
                  >
                    {te.theme}：已持 {fmtNum(te.existingPct, 1)}% + 新增 {fmtNum(te.plannedNewPct, 1)}% ={' '}
                    <strong>{fmtNum(te.combinedPct, 1)}%</strong>/{capLimit}%
                  </span>
                );
              })}
            </div>
          )}

          {/* Table 1: Allocations */}
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>
              1. 建议组合配额表（共 {quotaData?.allocations?.length ?? 0} 只）
            </div>
            {(quotaData?.allocations || []).length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '8px 0' }}>
                当前无新增建议配额（总仓已满、候选未触发或待催化实证）。
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="cockpit-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th>标的</th>
                      <th>通道</th>
                      <th>所属题材</th>
                      <th className="num-col">已持占比</th>
                      <th className="num-col">建议新增</th>
                      <th className="num-col">合并总占比</th>
                      <th>上限校验</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quotaData!.allocations.map((al) => {
                      const planned = al.plannedPct ?? al.allocatedPct ?? al.plannedNewPct ?? 0;
                      const combined = al.combinedStockPct ?? al.combinedPct ?? (al.existingPct || 0) + planned;
                      const st = al.capStatus || al.status || 'ok';
                      const isOk = st === 'ok' || st === 'pass';
                      return (
                        <tr key={`${al.channel}-${al.code}`}>
                          <td>
                            <strong>{al.name}</strong>{' '}
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {al.code}
                            </span>
                          </td>
                          <td>
                            <span className="badge badge-muted" style={{ fontSize: 10.5 }}>
                              {al.channelLabel || CHANNEL_META[al.channel as ThreeChannelKey]?.short || al.channel}
                            </span>
                          </td>
                          <td>{al.theme || '独立池（不占主线额）'}</td>
                          <td className="num-col mono">{fmtNum(al.existingPct, 1, '%')}</td>
                          <td className="num-col mono" style={{ fontWeight: 700, color: 'var(--teal)' }}>
                            +{fmtNum(planned, 1, '%')}
                          </td>
                          <td className="num-col mono" style={{ fontWeight: 700 }}>
                            {fmtNum(combined, 1, '%')}
                          </td>
                          <td>
                            <span
                              className={`badge ${isOk ? 'badge-emerald' : 'badge-amber'}`}
                              style={{ fontSize: 10.5 }}
                            >
                              {al.capNote || al.statusNote || (isOk ? '绿灯通过' : '贴限裁剪')}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Table 2: Squeeze-Out Queue */}
          <div>
            <div style={{ fontSize: 12.5, fontWeight: 700, marginBottom: 6 }}>
              2. 挤出顺位表（Squeeze-Out Queue · 共 {quotaData?.squeezeOutList?.length ?? 0} 只 · 纪律取舍 ≠ 看错）
            </div>
            {(quotaData?.squeezeOutList || []).length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                当前无因配额/风控纪律让位的挤出标的。
              </div>
            ) : (
              <div style={{ overflowX: 'auto' }}>
                <table className="cockpit-table" style={{ fontSize: 12 }}>
                  <thead>
                    <tr>
                      <th>标的</th>
                      <th>通道</th>
                      <th>题材</th>
                      <th className="num-col">原总分</th>
                      <th>挤出原因（纪律让位）</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {quotaData!.squeezeOutList.map((sq) => {
                      const rKey = sq.reason || sq.squeezeReason || sq.reasonCode || '';
                      const rLabel = sq.reasonLabel || sq.squeezeReasonLabel || SQUEEZE_REASON_LABELS[rKey] || rKey;
                      return (
                        <tr key={`sq-${sq.channel}-${sq.code}`}>
                          <td>
                            <strong>{sq.name}</strong>{' '}
                            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                              {sq.code}
                            </span>
                          </td>
                          <td>
                            <span className="badge badge-muted" style={{ fontSize: 10.5 }}>
                              {sq.channelLabel || CHANNEL_META[sq.channel as ThreeChannelKey]?.short || sq.channel}
                            </span>
                          </td>
                          <td>{sq.theme || '--'}</td>
                          <td className="num-col mono">{fmtNum(sq.compositeScore ?? sq.score, 2)}</td>
                          <td>
                            <span className="badge badge-amber" style={{ fontSize: 10.5 }}>
                              {rLabel}
                            </span>
                          </td>
                          <td style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{sq.detail || '--'}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Section 6: 回避清单 / 一票否决（与候选表同权呈现，绝不折叠隐藏） */}
      <section className="cockpit-sheet" style={{ borderColor: 'color-mix(in srgb, var(--crimson) 38%, var(--border))' }}>
        <div
          className="cockpit-sheet-head"
          style={{
            borderTop: '2px solid var(--crimson)',
            background: 'color-mix(in srgb, var(--crimson) 5%, var(--bg-soft))',
          }}
        >
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title" style={{ color: 'var(--crimson)', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
              <Ban size={14} />
              回避清单 / 一票否决（REJECT · 与候选池同权呈现）
            </h3>
            <span className="badge badge-crimson mono">{avoidRows.length} 只</span>
            <span className="cockpit-sheet-meta">
              保留原总分并随冻结快照进入 frozen_ranking_ledger 自动结算误杀率（带 n≥20 Resulting 防护）
            </span>
          </div>
        </div>
        {avoidRows.length === 0 ? (
          <div style={{ padding: '16px', textAlign: 'center', fontSize: 12, color: 'var(--text-muted)' }}>
            当日无触发一票否决红线的候选标的。
          </div>
        ) : (
          <div style={{ overflowX: 'auto', padding: 12 }}>
            <table className="cockpit-table" style={{ fontSize: 12 }}>
              <thead>
                <tr>
                  <th>标的</th>
                  <th>所属通道</th>
                  <th className="num-col">原总分（留档追踪）</th>
                  <th>触发一票否决原因</th>
                  <th>详细说明</th>
                  <th style={{ textAlign: 'right' }}>复核</th>
                </tr>
              </thead>
              <tbody>
                {avoidRows.map((av) => (
                  <tr key={`avoid-${av.channel}-${av.code}`}>
                    <td>
                      <strong>{av.name}</strong>{' '}
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {av.code}
                      </span>
                    </td>
                    <td>
                      <span className="badge badge-muted" style={{ fontSize: 10.5 }}>
                        {CHANNEL_META[av.channel as ThreeChannelKey]?.short || av.channel}
                      </span>
                    </td>
                    <td className="num-col mono" style={{ fontWeight: 700 }}>
                      {fmtNum(av.compositeScore, 2)}
                    </td>
                    <td>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {(av.vetoReasons || []).map((code, i) => (
                          <span key={`${code}-${i}`} className="badge badge-crimson" style={{ fontSize: 10 }}>
                            {av.vetoReasonLabels?.[i] || av.vetoLabels?.[i] || VETO_LABELS[code] || code}
                          </span>
                        ))}
                      </div>
                    </td>
                    <td style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>{av.detail || av.note || '--'}</td>
                    <td style={{ textAlign: 'right' }}>
                      <button
                        type="button"
                        className="btn btn-xs btn-ghost"
                        onClick={() => onOpenFullscreenStock(av.secid || av.code, av.name)}
                      >
                        <Maximize2 size={11} /> K线
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* Embedded TradePlanCardModal (zero-wait preloaded structural anchors) */}
      <TradePlanCardModal
        open={planModalOpen}
        seed={planSeed}
        onClose={() => setPlanModalOpen(false)}
        onToast={(msg) => onToast(msg, 'info')}
      />
    </div>
  );
};

export default ThreeChannelWorkspace;
