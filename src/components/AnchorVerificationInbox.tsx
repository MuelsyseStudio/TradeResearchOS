import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  CheckCircle2,
  Clock,
  ExternalLink,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  XCircle,
} from 'lucide-react';
import { useI18n } from '../i18n';
import type { AiSafeConfig, EntityRef, WorkspaceData } from '../types';

interface AnchorEvidenceItem {
  key: string;
  label: string;
  status: 'observed' | 'missing';
  value: unknown;
  source: string;
  asOfDate?: string | null;
  reason?: string;
  url?: string;
  excerpt?: string;
  period?: string;
  comparison?: {url: string; date: string; period: string};
}

interface AnchorEvidencePacket {
  anchorId: string;
  checkType: string;
  collectedAt: string;
  sources: string[];
  observedCount: number;
  missingCount: number;
  items: AnchorEvidenceItem[];
  scope?: {asOfDate:string; searchTerms:string; periods:{year:number;type:string}[]; sourceCriteria:{pass:string;fail:string}};
  leads?: {title:string;url:string;date:string;source:string;excerpt:string}[];
}

interface PolicyViolation {
  code: string;
  severity: 'block' | 'warning';
  opIndex: number | null;
  cardId: string | null;
  message: string;
}

interface ProposedOperation {
  id: string;
  enabled: boolean;
  action:
    | 'methodology.adjustCredibility'
    | 'methodology.appendAmendment'
    | 'cognition.markStatus'
    | 'cognition.appendAmendment'
    | 'ledger.appendJudgmentBackfill';
  description: string;
  payload: Record<string, any>;
}

interface AnchorReviewProposal {
  id: string;
  status: 'pending' | 'approved' | 'rejected' | 'committed';
  source: string;
  anchorId: string;
  anchorSourceType: 'methodology' | 'cognition' | 'judgment' | 'forward_signal';
  anchorSourceRef: string;
  anchorTitle: string;
  anchorDueDate: string | null;
  linkedMethodIds: string[];
  linkedCognitionIds: string[];
  verdict: 'confirmed' | 'falsified' | 'partial' | 'inconclusive';
  confidence: 'high' | 'medium' | 'low';
  attributionType: string;
  attributionAnalysis: string;
  evidenceSummary: string;
  missingEvidenceGaps: string[];
  judgmentBackfillDraft?: string;
  objectiveEvidence?: AnchorEvidencePacket | null;
  proposedOperations: ProposedOperation[];
  policyCheck?: {
    ok: boolean;
    blocked: boolean;
    blockCount: number;
    warningCount: number;
    violations: PolicyViolation[];
  };
  createdAt: string;
  committedAt?: string;
  backupId?: string | null;
  resolutionNote?: string;
  reviewedAt?: string;
  aiVerdict?: string;
  manualEvidence?: {reference:string;summary:string};
  resolutionAction?: string;
  analysisStatus?: 'available'|'insufficient'|'unavailable';
  contradictions?: string[];
  evidenceKeys?: string[];
}

function sourceLink(value: string | undefined, label: string) {
  if (!value) return null;
  try { const url=new URL(value); if (url.protocol !== 'https:' || url.username || url.password) return null; }
  catch { return null; }
  return <a href={value} target="_blank" rel="noopener noreferrer">{label} ↗</a>;
}

interface UnifiedAnchorItem {
  anchorId: string;
  sourceType: 'methodology' | 'cognition' | 'judgment' | 'forward_signal';
  sourceSubtype: string;
  sourceRef: string;
  entityRef: EntityRef | null;
  title: string;
  description: string;
  dueDate: string | null;
  calendarPending?: boolean;
  daysLeft: number | null;
  checkType: 'price' | 'financial' | 'market_breadth' | 'macro' | 'mixed';
  tickers: string[];
  passCriteria: string;
  failCriteria: string;
  linkedMethodIds: string[];
  linkedCognitionIds: string[];
  status: string;
  urgency: 'due' | 'soon' | 'upcoming' | 'unscheduled' | 'resolved' | 'deferred';
  latestProposalId: string | null;
  latestProposalStatus: string | null;
  resolution?: {
    status?: string;
    deferredUntil?: string | null;
    resolvedAt?: string | null;
    resolutionNote?: string;
    backfillTitle?: string;
  } | null;
}

interface AnchorsOverviewResponse {
  ok: boolean;
  asOfDate: string;
  stats: {
    total: number;
    dueCount: number;
    soonCount: number;
    openCount: number;
    resolvedCount: number;
    deferredCount: number;
    pendingProposalCount: number;
    totalProposalCount: number;
    byType: {
      methodology: number;
      cognition: number;
      judgment: number;
      forward_signal: number;
    };
  };
  anchors: UnifiedAnchorItem[];
  proposals: AnchorReviewProposal[];
}

interface AnchorVerificationInboxProps {
  workspace: WorkspaceData;
  aiConfig?: AiSafeConfig | null;
  onOpenEntity: (ref: EntityRef) => void;
  onRequestMutation: (action: string, payload: Record<string, unknown>, onSuccess?: (commitRes?: any) => void) => void;
  onToast: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

const SRW_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'X-SRW-Client': 'workbench',
};

async function fetchAnchorApi<T>(url: string, options?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...options,
    headers: {
      ...SRW_HEADERS,
      ...((options?.headers as Record<string, string>) || {}),
    },
  });
  const text = await resp.text();
  let data: any = {};
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error(`服务端响应异常 (${resp.status})：${text.slice(0, 120)}`);
    }
  }
  if (!resp.ok) {
    const err: any = new Error(data?.error || data?.message || `请求失败 (${resp.status})`);
    err.status = resp.status;
    throw err;
  }
  return data as T;
}

function addDaysISO(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() + days);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const SOURCE_TYPE_META: Record<string, { label: string; color: string }> = {
  methodology: { label: '方法论锚', color: 'var(--navy)' },
  cognition: { label: '认知卡到期', color: 'var(--teal)' },
  judgment: { label: '研判假设', color: 'var(--amber)' },
  forward_signal: { label: '#S01-F/前瞻', color: 'var(--violet)' },
};

const VERDICT_META: Record<string, { label: string; cls: string; dot: string }> = {
  confirmed: { label: '验证成立', cls: 'cockpit-status-emerald', dot: 'cockpit-dot-emerald' },
  falsified: { label: '已证伪', cls: 'cockpit-status-crimson', dot: 'cockpit-dot-crimson' },
  partial: { label: '部分成立', cls: 'cockpit-status-amber', dot: 'cockpit-dot-amber' },
  inconclusive: { label: '待核/证据不足', cls: 'cockpit-status-navy', dot: 'cockpit-dot-navy' },
};

const ATTRIBUTION_LABELS: Record<string, string> = {
  confirmed_rule: '规则实盘印证',
  method_rule_invalidation: '方法论规则失效',
  execution_mistake: '执行/应用失误（不误伤规则卡）',
  insufficient_evidence: '证据缺口/暂不定案',
};

const ACTION_LABELS: Record<string, string> = {
  'methodology.adjustCredibility': '方法论可信度复盘回填',
  'methodology.appendAmendment': '方法论追加增订',
  'cognition.markStatus': '认知卡状态/保鲜期更新',
  'cognition.appendAmendment': '认知卡追加校准增订',
  'ledger.appendJudgmentBackfill': '台账追加复盘回填',
};

const DELTA_OPTIONS = [-0.1, -0.05, 0, 0.05, 0.1];

export const AnchorVerificationInbox: React.FC<AnchorVerificationInboxProps> = ({
  workspace,
  aiConfig,
  onOpenEntity,
  onRequestMutation,
  onToast,
}) => {
  const { t } = useI18n();
  const [overview, setOverview] = useState<AnchorsOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const overviewRequest = useRef(0);
  const [routeUnavailable, setRouteUnavailable] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const [sourceFilter, setSourceFilter] = useState<'ALL' | 'methodology' | 'cognition' | 'judgment' | 'forward_signal'>('ALL');
  const [urgencyFilter, setUrgencyFilter] = useState<'DUE_SOON' | 'OPEN' | 'DEFERRED' | 'RESOLVED'>('DUE_SOON');
  const [showHistoryProposals, setShowHistoryProposals] = useState(false);

  const [verifyingAnchorId, setVerifyingAnchorId] = useState<string | null>(null);
  const [batchVerifying, setBatchVerifying] = useState(false);
  const [submittingProposalId, setSubmittingProposalId] = useState<string | null>(null);

  // 本地可编辑提案草稿（proposalId -> operations）
  const [verdictByProposal, setVerdictByProposal] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string,string>>({});
  const [queries, setQueries] = useState<Record<string,string>>({});
  const [urls, setUrls] = useState<Record<string,string>>({});
  const [manualByProposal, setManualByProposal] = useState<Record<string, { reference: string; summary: string; humanConfirmed: boolean }>>({});
  const [editedOpsByProposal, setEditedOpsByProposal] = useState<Record<string, ProposedOperation[]>>({});
  const [deferDraftByProposal, setDeferDraftByProposal] = useState<Record<string, { open: boolean; date: string; note: string }>>({});
  const [deferDraftByAnchor, setDeferDraftByAnchor] = useState<Record<string, { open: boolean; date: string; note: string }>>({});

  const methodCardMap = useMemo(
    () => new Map((workspace.methodology.cards || []).map((c) => [c.id, c])),
    [workspace.methodology.cards]
  );

  const loadOverview = useCallback(async () => {
    const request = ++overviewRequest.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const data = await fetchAnchorApi<AnchorsOverviewResponse>('/api/anchors/overview', { method: 'GET' });
      if (request !== overviewRequest.current) return;
      setOverview(data);
      setRouteUnavailable(false);
      // 仅对尚未在本地编辑过的 pending 提案初始化操作副本
      setEditedOpsByProposal((prev) => {
        const next = { ...prev };
        for (const prop of data.proposals || []) {
          if (prop.status === 'pending' && !next[prop.id]) {
            next[prop.id] = (prop.proposedOperations || []).map((op) => ({
              ...op,
              payload: Object.fromEntries(Object.entries(op.payload || {}).filter(([key]) =>
                !['overrideProtection', 'humanOverrideConfirmed', 'overrideReason'].includes(key)
              )),
            }));
          }
        }
        return next;
      });
    } catch (err: any) {
      if (request !== overviewRequest.current) return;
      setOverview(null);
      if (err?.status === 404) {
        setRouteUnavailable(true);
      } else {
        setErrorMsg(err?.message || '加载观察锚核验收件箱失败');
      }
    } finally {
      if (request === overviewRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const refresh = () => void loadOverview();
    refresh();
    window.addEventListener('srw-anchors-changed', refresh);
    return () => {
      overviewRequest.current++;
      window.removeEventListener('srw-anchors-changed', refresh);
    };
  }, [loadOverview, workspace.loadedAt]);

  const pendingProposals = useMemo(
    () => (overview?.proposals || []).filter((p) => p.status === 'pending'),
    [overview]
  );

  const historyProposals = useMemo(
    () => (overview?.proposals || []).filter((p) => p.status !== 'pending'),
    [overview]
  );

  const filteredAnchors = useMemo(() => {
    const list = overview?.anchors || [];
    return list.filter((a) => {
      if (sourceFilter !== 'ALL' && a.sourceType !== sourceFilter) return false;
      if (urgencyFilter === 'DUE_SOON') return a.urgency === 'due' || a.urgency === 'soon';
      if (urgencyFilter === 'OPEN') return a.urgency !== 'resolved' && a.urgency !== 'deferred';
      if (urgencyFilter === 'DEFERRED') return a.urgency === 'deferred';
      if (urgencyFilter === 'RESOLVED') return a.urgency === 'resolved';
      return true;
    });
  }, [overview, sourceFilter, urgencyFilter]);

  const handleRunSingleVerify = async (anchor: UnifiedAnchorItem) => {
    setVerifyingAnchorId(anchor.anchorId);
    try {
      const res = await fetchAnchorApi<{ ok: boolean; proposal: AnchorReviewProposal }>('/api/anchors/verify', {
        method: 'POST',
        body: JSON.stringify({
          anchorId: anchor.anchorId,
          publicQuery:queries[anchor.anchorId] || undefined,sourceUrl:urls[anchor.anchorId] || undefined,
          provider: aiConfig?.provider || undefined,
        }),
      });
      onToast(
        `「${anchor.title}」已进入人工审阅。${res.proposal.analysisStatus === 'unavailable' ? 'AI 未完成分析，可核对资料后裁定。' : `建议：${VERDICT_META[res.proposal.verdict]?.label || res.proposal.verdict}`}`,
        'success'
      );
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`AI 观察锚核验失败：${err?.message || String(err)}`, 'error');
    } finally {
      setVerifyingAnchorId(null);
    }
  };

  const handleRunBatchVerify = async () => {
    setBatchVerifying(true);
    try {
      const res = await fetchAnchorApi<{
        ok: boolean;
        attemptedCount: number;
        succeededCount: number;
        failedCount: number;
      }>('/api/anchors/verify-batch', {
        method: 'POST',
        body: JSON.stringify({
          maxCount: 5,
          provider: aiConfig?.provider || undefined,
        }),
      });
      if (res.attemptedCount === 0) {
        onToast('当前没有待核验的到期未审观察锚。', 'info');
      } else {
        onToast(
          `批量核验完成：共处理 ${res.attemptedCount} 条，产出 ${res.succeededCount} 份待拍板提案${res.failedCount > 0 ? `（失败 ${res.failedCount} 条）` : ''}。`,
          res.succeededCount > 0 ? 'success' : 'warning'
        );
      }
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`批量核验失败：${err?.message || String(err)}`, 'error');
    } finally {
      setBatchVerifying(false);
    }
  };

  const updateProposalOp = (proposalId: string, opIdx: number, updater: (op: ProposedOperation) => ProposedOperation) => {
    setEditedOpsByProposal((prev) => {
      const cur = prev[proposalId] || [];
      return {
        ...prev,
        [proposalId]: cur.map((op, i) => (i === opIdx ? updater(op) : op)),
      };
    });
  };

  const handlePreviewAndCommitProposal = async (proposal: AnchorReviewProposal) => {
    const verdict = verdictByProposal[proposal.id] || proposal.verdict;
    const manual = manualByProposal[proposal.id];
    const ops = (editedOpsByProposal[proposal.id] || []).filter((op) => op.enabled !== false)
      .map((op) => op.action === 'ledger.appendJudgmentBackfill' ? { ...op, payload: { ...op.payload, verdict } } : op);
    const enabledCount = ops.filter((o) => o.enabled !== false).length;
    if (enabledCount === 0) {
      onToast('请至少勾选 1 项待入库变更，或直接点击「驳回提案」。', 'warning');
      return;
    }

    setSubmittingProposalId(proposal.id);
    try {
      const buildRes = await fetchAnchorApi<{
        ok: boolean;
        action?: string;
        payload?: Record<string, unknown>;
        validation?: { blocked: boolean; violations: PolicyViolation[] };
      }>('/api/anchors/proposals/build-batch', {
        method: 'POST',
        body: JSON.stringify({
          proposalId: proposal.id,
          operations: ops,
          verdict,
          manualEvidence: manual?.humanConfirmed ? manual : undefined,
        }),
      });

      if (!buildRes.ok || !buildRes.payload) {
        const blockMsgs = (buildRes.validation?.violations || [])
          .filter((v) => v.severity === 'block')
          .map((v) => v.message);
        onToast(blockMsgs.join('；') || '红线校验未通过，请调整勾选操作后再预览入库。', 'error');
        return;
      }

      onRequestMutation('batch.commitOperations', buildRes.payload, (commitRes?: any) => {
        if (commitRes?.committed === true && commitRes?.backupId) {
          window.dispatchEvent(new Event('srw-anchors-changed'));
        }
      });
    } catch (err: any) {
      onToast(`构造批量确认门预览失败：${err?.message || String(err)}`, 'error');
    } finally {
      setSubmittingProposalId(null);
    }
  };

  const handleRejectProposal = async (proposal: AnchorReviewProposal) => {
    try {
      await fetchAnchorApi('/api/anchors/proposals/resolve', {
        method: 'POST',
        body: JSON.stringify({ proposalId: proposal.id, action: 'reject', note: notes[proposal.id]?.trim() || '人工审阅驳回' }),
      });
      onToast(`已驳回提案：${proposal.anchorTitle}`, 'info');
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`驳回提案失败：${err?.message || String(err)}`, 'error');
    }
  };

  const recordReview = async (proposal: AnchorReviewProposal) => {
    const verdict=verdictByProposal[proposal.id] || proposal.verdict;
    const note=notes[proposal.id]?.trim();
    if (!note) {onToast('请填写人工裁定依据。','warning');return;}
    const manual=manualByProposal[proposal.id];
    setSubmittingProposalId(proposal.id);
    try {
      await fetchAnchorApi('/api/anchors/proposals/resolve',{method:'POST',body:JSON.stringify({proposalId:proposal.id,action:'review_only',humanConfirmed:true,verdict,note,manualEvidence:manual?.humanConfirmed?manual:undefined})});
      onToast('人工裁定已记入核验历史。','success'); window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch(err:any) {onToast(err?.message || '记录裁定失败','error');}
    finally {setSubmittingProposalId(null);}
  };

  const handleDeferProposal = async (proposal: AnchorReviewProposal) => {
    const draft = deferDraftByProposal[proposal.id];
    const dateVal = draft?.date || addDaysISO(14);
    try {
      await fetchAnchorApi('/api/anchors/proposals/resolve', {
        method: 'POST',
        body: JSON.stringify({
          proposalId: proposal.id,
          action: 'defer',
          deferredUntil: dateVal,
          note: draft?.note || `延期观察至 ${dateVal}`,
        }),
      });
      setDeferDraftByProposal((prev) => ({ ...prev, [proposal.id]: { open: false, date: dateVal, note: '' } }));
      onToast(`已将观察锚延期至 ${dateVal}`, 'success');
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`延期失败：${err?.message || String(err)}`, 'error');
    }
  };

  const handleDeferAnchor = async (anchor: UnifiedAnchorItem) => {
    const draft = deferDraftByAnchor[anchor.anchorId];
    const dateVal = draft?.date || addDaysISO(14);
    try {
      await fetchAnchorApi('/api/anchors/defer', {
        method: 'POST',
        body: JSON.stringify({
          anchorId: anchor.anchorId,
          deferredUntil: dateVal,
          note: draft?.note || `延期观察至 ${dateVal}`,
        }),
      });
      setDeferDraftByAnchor((prev) => ({ ...prev, [anchor.anchorId]: { open: false, date: dateVal, note: '' } }));
      onToast(`观察锚已延期至 ${dateVal}`, 'success');
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`延期观察锚失败：${err?.message || String(err)}`, 'error');
    }
  };

  const handleReopenAnchor = async (anchor: UnifiedAnchorItem) => {
    try {
      await fetchAnchorApi('/api/anchors/reopen', {
        method: 'POST',
        body: JSON.stringify({ anchorId: anchor.anchorId }),
      });
      onToast(`已重新打开观察锚：${anchor.title}`, 'info');
      window.dispatchEvent(new Event('srw-anchors-changed'));
    } catch (err: any) {
      onToast(`重开失败：${err?.message || String(err)}`, 'error');
    }
  };

  const stats = overview?.stats;

  return (
    <div style={{ maxWidth: 1220, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 顶部总控与 KPI 带 */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title" style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
              <ShieldCheck size={16} color="var(--teal)" />
              {t('统一 4 类观察锚核验 & 人类确认门收件箱', 'Observation Anchor Verification & Approval Inbox')}
            </h2>
            {overview?.asOfDate && (
              <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                基准日 {overview.asOfDate}
              </span>
            )}
          </div>
          <div className="cockpit-actions">
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={batchVerifying || loading || routeUnavailable || (stats?.dueCount || 0) === 0}
              onClick={handleRunBatchVerify}
              title="批量对最多 5 条到期未审观察锚自动拉取实盘/财报证据并生成 pending 提案（绝不自动改库）"
            >
              <Sparkles size={13} />
              {batchVerifying ? '正在批量取数核验...' : `批量 AI 自动取数核验（最多 5 条）`}
            </button>
            <button type="button" className="btn btn-sm" disabled={loading} onClick={loadOverview}>
              <RefreshCw size={13} className={loading ? 'spin' : ''} /> 刷新扫描
            </button>
          </div>
        </div>

        <div
          className="cockpit-kpi-band"
          style={{ border: 'none', borderTop: '1px solid var(--border)', borderRadius: 0 }}
        >
          <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '11px 16px' }}>
            <div className="cockpit-kpi-label">
              <span className="cockpit-dot cockpit-dot-crimson" /> 到期需核验
            </div>
            <div className="cockpit-kpi-value mono num" style={{ fontSize: 20, color: (stats?.dueCount || 0) > 0 ? 'var(--crimson)' : undefined }}>
              {stats?.dueCount ?? '--'}
              <span className="cockpit-kpi-unit">临期 {stats?.soonCount ?? 0}</span>
            </div>
          </div>
          <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '11px 16px' }}>
            <div className="cockpit-kpi-label">
              <span className="cockpit-dot cockpit-dot-amber" /> 待拍板提案
            </div>
            <div className="cockpit-kpi-value mono num" style={{ fontSize: 20, color: pendingProposals.length > 0 ? 'var(--amber)' : undefined }}>
              {pendingProposals.length}
              <span className="cockpit-kpi-unit">历史 {historyProposals.length}</span>
            </div>
          </div>
          <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '11px 16px' }}>
            <div className="cockpit-kpi-label">
              <span className="cockpit-dot cockpit-dot-navy" /> 4 类全量锚点
            </div>
            <div className="cockpit-kpi-value mono num" style={{ fontSize: 18 }}>
              {stats?.total ?? '--'}
              <span className="cockpit-kpi-unit">
                方法{stats?.byType.methodology ?? 0} · 认知{stats?.byType.cognition ?? 0} · 假设{stats?.byType.judgment ?? 0} · 前瞻{stats?.byType.forward_signal ?? 0}
              </span>
            </div>
          </div>
          <div className="cockpit-kpi-cell" style={{ cursor: 'default', padding: '11px 16px' }}>
            <div className="cockpit-kpi-label">
              <span className="cockpit-dot cockpit-dot-emerald" /> 已闭环 / 已延期
            </div>
            <div className="cockpit-kpi-value mono num" style={{ fontSize: 20 }}>
              {stats?.resolvedCount ?? '--'}
              <span className="cockpit-kpi-unit">延期 {stats?.deferredCount ?? 0}</span>
            </div>
          </div>
        </div>

        <div
          style={{
            padding: '8px 16px',
            borderTop: '1px solid var(--border)',
            fontSize: 12,
            color: 'var(--text-secondary)',
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            background: 'var(--bg-elev)',
          }}
        >
          <ShieldAlert size={14} color="var(--teal)" />
          <span>
            <strong>安全红线：</strong>AI 自动核验只生成 <code className="mono">pending</code> 提案存入收件箱，绝不自动改动三库/KB；所有可信度调分、增订、认知卡延期与台账回填均须您逐项审阅后点击<strong>「拍板预览并入库」</strong>通过 Diff 确认门原子落盘。
          </span>
        </div>
      </section>

      {routeUnavailable && (
        <div className="panel panel-pad" style={{ borderColor: 'var(--amber)' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13, color: 'var(--amber)', fontWeight: 700 }}>
            <AlertTriangle size={15} />
            观察锚后端 API（/api/anchors/*）尚未在服务端路由注册
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', marginTop: 6 }}>
            后端核心引擎 <code>server/observation-anchor-service.cjs</code> 已就绪，待 Wave 2 集成接入 <code>server/index.cjs</code> 路由后刷新即可使用全部在线核验与审批功能。
          </div>
        </div>
      )}

      {errorMsg && (
        <div className="panel panel-pad" style={{ borderColor: 'var(--crimson)', color: 'var(--crimson)', fontSize: 13 }}>
          <AlertTriangle size={14} style={{ verticalAlign: -2, marginRight: 6 }} />
          {errorMsg}
        </div>
      )}

      {/* 区块 1：待人类拍板提案收件箱（Pending Proposals） */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h3 className="cockpit-sheet-title">
              待拍板 AI 核验与演化提案（{pendingProposals.length} 份）
            </h3>
            <span className="cockpit-sheet-meta">
              逐项勾选操作、微调可信度步进（-0.10 ~ +0.10）与理由后，经 DiffConfirmModal 原子入库
            </span>
          </div>
          {historyProposals.length > 0 && (
            <button
              type="button"
              className="cockpit-link-btn"
              onClick={() => setShowHistoryProposals((v) => !v)}
            >
              {showHistoryProposals ? '隐藏历史提案' : `查看已闭环/已驳回提案 (${historyProposals.length})`}
            </button>
          )}
        </div>

        <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {pendingProposals.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: '6px 2px', display: 'flex', alignItems: 'center', gap: 7 }}>
              <CheckCircle2 size={14} color="var(--emerald)" />
              当前无待拍板提案。可在下方观察锚列表中点击「AI 自动取数核验」或「批量核验」生成提案。
            </div>
          ) : (
            pendingProposals.map((prop) => {
              const vMeta = VERDICT_META[prop.verdict] || VERDICT_META.inconclusive;
              const ops = editedOpsByProposal[prop.id] || prop.proposedOperations || [];
              const deferState = deferDraftByProposal[prop.id] || { open: false, date: addDaysISO(14), note: '' };
              const observedItems = (prop.objectiveEvidence?.items || []).filter((x) => x.status === 'observed');
              const missingItems = (prop.objectiveEvidence?.items || []).filter((x) => x.status === 'missing');
              const violations = prop.policyCheck?.violations || [];

              return (
                <div
                  key={prop.id}
                  className="panel"
                  style={{
                    borderColor: prop.policyCheck?.blocked ? 'var(--crimson)' : 'var(--border-strong)',
                    overflow: 'hidden',
                  }}
                >
                  {/* 提案头 */}
                  <div
                    style={{
                      padding: '11px 15px',
                      background: 'var(--bg-elev)',
                      borderBottom: '1px solid var(--border)',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span className={`cockpit-status ${vMeta.cls}`} style={{ fontSize: 11.5 }}>
                        <span className={`cockpit-dot ${vMeta.dot}`} />
                        {vMeta.label}
                      </span>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        置信度: {prop.confidence}
                      </span>
                      <span className="cockpit-meta-sep" aria-hidden="true" />
                      <strong style={{ fontSize: 13.5 }}>{prop.anchorTitle}</strong>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--teal)' }}>
                        {ATTRIBUTION_LABELS[prop.attributionType] || prop.attributionType}
                      </span>
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {prop.source === 'periodic_review' ? '来自周期复盘' : prop.analysisStatus==='unavailable' ? '已取证，等待人工分析' : 'AI 核验建议'} · {prop.createdAt?.slice(0, 16).replace('T', ' ')}
                    </span>
                  </div>

                  <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    {/* 归因分析与证据摘要 */}
                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 12 }}>
                      <div className="field-block" style={{ marginBottom: 0 }}>
                        <div className="field-block-label">客观证据摘要（实测 {observedItems.length} / 缺失 {missingItems.length}）</div>
                        {prop.objectiveEvidence?.scope && <div style={{fontSize:12,marginBottom:6}}>核验截止 {prop.objectiveEvidence.scope.asOfDate} · 公开检索词 {prop.objectiveEvidence.scope.searchTerms || '未指定'}<br/>成立条件：{prop.objectiveEvidence.scope.sourceCriteria.pass || '未填写'}<br/>证伪条件：{prop.objectiveEvidence.scope.sourceCriteria.fail || '未填写'}</div>}
                        <div style={{ fontSize: 12.8, lineHeight: 1.65, color: 'var(--text)' }}>
                          {prop.evidenceSummary || '无摘要'}
                        </div>
                        {observedItems.length > 0 && (
                          <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                            {observedItems.map((it) => (
                              <div key={it.key} style={{ fontSize: 11.5, color: 'var(--text-secondary)', fontFamily: 'var(--font-mono)' }}>
                                ✓ [{it.source}{it.asOfDate ? ` @ ${it.asOfDate}` : ''}] {it.label}:{' '}
                                {it.excerpt || (typeof it.value === 'object' ? JSON.stringify(it.value).slice(0, 180) : String(it.value))} {sourceLink(it.url,'来源')} {it.comparison && sourceLink(it.comparison.url,`比较期 ${it.comparison.period}`)} {prop.evidenceKeys?.includes(it.key) && ' · AI 已引用'}
                              </div>
                            ))}
                          </div>
                        )}
                        {!!prop.objectiveEvidence?.leads?.length && <details style={{fontSize:12,marginTop:8}}><summary>联网检索线索（尚未核实原文）</summary>{prop.objectiveEvidence.leads.map((item,i)=><p key={i}>{item.date} · {item.source} · {sourceLink(item.url,item.title)}<br/>{item.excerpt}</p>)}</details>}
                        {!!prop.contradictions?.length && <div style={{fontSize:12,marginTop:8}}>待核对的冲突：{prop.contradictions.join('；')}</div>}
                        {!!prop.missingEvidenceGaps?.filter(g=>!missingItems.some(i=>g===`${i.label}：${i.reason}`)).length && <div style={{fontSize:12,marginTop:8}}>分析中仍缺的证据：{prop.missingEvidenceGaps.filter(g=>!missingItems.some(i=>g===`${i.label}：${i.reason}`)).join('；')}</div>}
                        {missingItems.length > 0 && (
                          <div
                            style={{
                              marginTop: 8,
                              padding: '6px 9px',
                              borderRadius: 6,
                              background: 'var(--amber-soft)',
                              border: '1px solid color-mix(in srgb, var(--amber) 35%, transparent)',
                              fontSize: 11.5,
                              color: 'var(--amber)',
                            }}
                          >
                            <strong>缺失证据缺口（零填充原则，绝不猜数）：</strong>
                            {missingItems.map((m) => `${m.label}（${m.reason || '暂缺'}）`).join('；')}
                          </div>
                        )}
                      </div>

                      <div className="field-block" style={{ marginBottom: 0 }}>
                        <div className="field-block-label">规则失效 vs 执行失误归因诊断</div>
                        <div style={{ fontSize: 12.8, lineHeight: 1.65, color: 'var(--text-secondary)' }}>
                          {prop.attributionAnalysis || '—'}
                        </div>
                        {prop.judgmentBackfillDraft && (
                          <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px solid var(--border)', fontSize: 12 }}>
                            <strong style={{ color: 'var(--navy)' }}>台账复盘回填草案：</strong>
                            <span style={{ color: 'var(--text-secondary)' }}>{prop.judgmentBackfillDraft}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* 红线校验告警 */}
                    {violations.length > 0 && (
                      <div
                        style={{
                          padding: '8px 11px',
                          borderRadius: 6,
                          border: `1px solid ${prop.policyCheck?.blocked ? 'var(--crimson)' : 'var(--amber)'}`,
                          background: prop.policyCheck?.blocked ? 'var(--crimson-soft)' : 'var(--amber-soft)',
                          fontSize: 12,
                        }}
                      >
                        <div style={{ fontWeight: 700, color: prop.policyCheck?.blocked ? 'var(--crimson)' : 'var(--amber)', marginBottom: 4 }}>
                          <AlertTriangle size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
                          防通胀与证据红线策略检查（阻断 {prop.policyCheck?.blockCount || 0} / 警告 {prop.policyCheck?.warningCount || 0}）
                        </div>
                        <ul style={{ margin: 0, paddingLeft: 18 }}>
                          {violations.map((v, vi) => (
                            <li key={vi} style={{ color: v.severity === 'block' ? 'var(--crimson)' : 'var(--text)' }}>
                              [{v.severity === 'block' ? '硬拦截' : '提示'}] {v.message}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* 可编辑候选操作列表 */}
                    <div>
                      <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8 }}>
                        候选入库变更操作（共 {ops.length} 项 · 请逐项勾选并审校参数）
                      </div>
                      {ops.length === 0 ? (
                        <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                          AI 未建议改库操作（维持现值）。如确认无需改库，可驳回或延期。
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                          {ops.map((op, opIdx) => {
                            const normCid = String(op.payload?.cardId || '').replace(/\D/g, '').padStart(3, '0');
                            const mCard = op.action.startsWith('methodology.') ? methodCardMap.get(normCid) : undefined;
                            const isProtectedCard = Boolean(mCard && (mCard.isHighPaused || mCard.isArchived));

                            return (
                              <div
                                key={op.id || opIdx}
                                style={{
                                  padding: '10px 12px',
                                  borderRadius: 8,
                                  border: '1px solid var(--border)',
                                  background: op.enabled !== false ? 'var(--bg)' : 'var(--bg-elev)',
                                  opacity: op.enabled !== false ? 1 : 0.62,
                                }}
                              >
                                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', marginBottom: 8 }}>
                                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer', fontWeight: 700, fontSize: 12.5 }}>
                                    <input
                                      type="checkbox"
                                      checked={op.enabled !== false}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({ ...cur, enabled: e.target.checked }))
                                      }
                                    />
                                    <span>{ACTION_LABELS[op.action] || op.action}</span>
                                  </label>
                                  {op.payload?.cardId && (
                                    <button
                                      type="button"
                                      className={`ref-chip ${op.action.startsWith('cognition.') ? 'ref-chip-cognition' : 'ref-chip-method'}`}
                                      onClick={() =>
                                        onOpenEntity({
                                          kind: op.action.startsWith('cognition.') ? 'cognition' : 'methodology',
                                          id: normCid,
                                        })
                                      }
                                    >
                                      {op.action.startsWith('cognition.') ? `认知卡 ${normCid}` : `卡片 ${normCid}`}
                                    </button>
                                  )}
                                  {isProtectedCard && (
                                    <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                                      <span className="cockpit-dot cockpit-dot-amber" />
                                      {mCard?.isArchived ? '封存保护' : '高位暂停保护'}
                                    </span>
                                  )}
                                  <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{op.description}</span>
                                </div>

                                {/* 操作参数精细编辑区 */}
                                {op.action === 'methodology.adjustCredibility' && (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                                    {isProtectedCard && <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                      <label>
                                        <input type="checkbox" checked={op.payload.humanOverrideConfirmed === true} onChange={(e) =>
                                          updateProposalOp(prop.id, opIdx, (cur) => ({
                                            ...cur, payload: { ...cur.payload, humanOverrideConfirmed: e.target.checked,
                                              delta: !e.target.checked && Number(cur.payload.delta) > 0 ? 0 : cur.payload.delta },
                                          }))
                                        } /> 人工确认覆盖正向加分保护
                                      </label>
                                      {op.payload.humanOverrideConfirmed && <input className="input" aria-label="保护覆盖理由"
                                        placeholder="填写覆盖理由" value={String(op.payload.overrideReason || '')}
                                        onChange={(e) => updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur, payload: { ...cur.payload, overrideReason: e.target.value },
                                        }))} />}
                                    </div>}
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>可信度步进：</span>
                                      <div className="cockpit-action-group">
                                        {DELTA_OPTIONS.map((dVal) => {
                                          const active = Math.abs(Number(op.payload.delta || 0) - dVal) < 1e-9;
                                          const disabledPos = isProtectedCard && dVal > 0 && !(op.payload.humanOverrideConfirmed && String(op.payload.overrideReason || '').trim());
                                          return (
                                            <button
                                              key={dVal}
                                              type="button"
                                              className="cockpit-seg-btn mono"
                                              disabled={disabledPos}
                                              title={disabledPos ? '勾选人工确认并填写覆盖理由后可选' : undefined}
                                              style={
                                                active
                                                  ? {
                                                      background:
                                                        dVal > 0
                                                          ? 'var(--emerald-soft)'
                                                          : dVal < 0
                                                          ? 'var(--crimson-soft)'
                                                          : 'var(--navy-soft)',
                                                      color:
                                                        dVal > 0
                                                          ? 'var(--emerald)'
                                                          : dVal < 0
                                                          ? 'var(--crimson)'
                                                          : 'var(--navy)',
                                                      fontWeight: 700,
                                                    }
                                                  : undefined
                                              }
                                              onClick={() =>
                                                updateProposalOp(prop.id, opIdx, (cur) => ({
                                                  ...cur,
                                                  payload: { ...cur.payload, delta: dVal },
                                                }))
                                              }
                                            >
                                              {dVal > 0 ? `+${dVal.toFixed(2)}` : dVal === 0 ? '0 (维持)' : dVal.toFixed(2)}
                                            </button>
                                          );
                                        })}
                                      </div>
                                      <input
                                        className="input mono"
                                        style={{ width: 170, fontSize: 11.5, padding: '4px 8px' }}
                                        placeholder="ledgerRef"
                                        value={String(op.payload.ledgerRef || '')}
                                        onChange={(e) =>
                                          updateProposalOp(prop.id, opIdx, (cur) => ({
                                            ...cur,
                                            payload: { ...cur.payload, ledgerRef: e.target.value },
                                          }))
                                        }
                                      />
                                      <input
                                        className="input mono"
                                        style={{ width: 190, fontSize: 11.5, padding: '4px 8px' }}
                                        placeholder="evidenceChainId"
                                        value={String(op.payload.evidenceChainId || '')}
                                        onChange={(e) =>
                                          updateProposalOp(prop.id, opIdx, (cur) => ({
                                            ...cur,
                                            payload: { ...cur.payload, evidenceChainId: e.target.value },
                                          }))
                                        }
                                      />
                                    </div>
                                    <input
                                      className="input"
                                      style={{ fontSize: 12.5 }}
                                      placeholder="填写复盘验证依据（自动归档至验证日志）"
                                      value={String(op.payload.reason || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, reason: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                )}

                                {(op.action === 'methodology.appendAmendment' || op.action === 'cognition.appendAmendment') && (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    <input
                                      className="input"
                                      style={{ fontSize: 12 }}
                                      placeholder="批次/来源注记"
                                      value={String(op.payload.batchNote || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, batchNote: e.target.value },
                                        }))
                                      }
                                    />
                                    <textarea
                                      className="textarea"
                                      style={{ minHeight: 58, fontSize: 12.5 }}
                                      value={String(op.payload.content || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, content: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                )}

                                {op.action === 'cognition.markStatus' && (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                                      <select
                                        className="input"
                                        style={{ width: 170, fontSize: 12 }}
                                        value={String(op.payload.statusType || 'extend')}
                                        onChange={(e) =>
                                          updateProposalOp(prop.id, opIdx, (cur) => ({
                                            ...cur,
                                            payload: { ...cur.payload, statusType: e.target.value },
                                          }))
                                        }
                                      >
                                        <option value="extend">复核延期 (extend)</option>
                                        <option value="partially_falsified">部分证伪 (partially_falsified)</option>
                                        <option value="superseded">已替代 (superseded)</option>
                                        <option value="archived">整卡归档 (archived)</option>
                                      </select>
                                      {op.payload.statusType === 'extend' && (
                                        <>
                                          <input
                                            type="date"
                                            className="input mono"
                                            style={{ width: 150, fontSize: 12 }}
                                            title="新 valid_until"
                                            value={String(op.payload.validUntil || addDaysISO(90))}
                                            onChange={(e) =>
                                              updateProposalOp(prop.id, opIdx, (cur) => ({
                                                ...cur,
                                                payload: { ...cur.payload, validUntil: e.target.value },
                                              }))
                                            }
                                          />
                                          <input
                                            type="date"
                                            className="input mono"
                                            style={{ width: 150, fontSize: 12 }}
                                            title="新 next_check_date"
                                            value={String(op.payload.nextCheckDate || addDaysISO(60))}
                                            onChange={(e) =>
                                              updateProposalOp(prop.id, opIdx, (cur) => ({
                                                ...cur,
                                                payload: { ...cur.payload, nextCheckDate: e.target.value },
                                              }))
                                            }
                                          />
                                        </>
                                      )}
                                    </div>
                                    <input
                                      className="input"
                                      style={{ fontSize: 12.5 }}
                                      placeholder="状态变更依据说明"
                                      value={String(op.payload.reason || op.payload.statusDetail || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, reason: e.target.value, statusDetail: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                )}

                                {op.action === 'ledger.appendJudgmentBackfill' && (
                                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                                      <input
                                        className="input mono"
                                        style={{ width: 140, fontSize: 12 }}
                                        placeholder="记录号 #014"
                                        value={String(op.payload.recordKey || '')}
                                        onChange={(e) =>
                                          updateProposalOp(prop.id, opIdx, (cur) => ({
                                            ...cur,
                                            payload: { ...cur.payload, recordKey: e.target.value },
                                          }))
                                        }
                                      />
                                      <select
                                        className="input"
                                        style={{ width: 150, fontSize: 12 }}
                                        value={verdictByProposal[prop.id] || prop.verdict}
                                        onChange={(e) =>
                                          setVerdictByProposal((prev) => ({ ...prev, [prop.id]: e.target.value }))
                                        }
                                      >
                                        <option value="confirmed">成立 (confirmed)</option>
                                        <option value="falsified">证伪 (falsified)</option>
                                        <option value="partial">部分成立 (partial)</option>
                                        <option value="inconclusive">待核 (inconclusive)</option>
                                      </select>
                                    </div>
                                    <textarea
                                      className="textarea"
                                      style={{ minHeight: 58, fontSize: 12.5 }}
                                      placeholder="回填客观证据摘要"
                                      value={String(op.payload.evidenceSummary || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, evidenceSummary: e.target.value },
                                        }))
                                      }
                                    />
                                    <input
                                      className="input"
                                      style={{ fontSize: 12 }}
                                      placeholder="方法论/认知库联动影响说明"
                                      value={String(op.payload.impactNote || '')}
                                      onChange={(e) =>
                                        updateProposalOp(prop.id, opIdx, (cur) => ({
                                          ...cur,
                                          payload: { ...cur.payload, impactNote: e.target.value },
                                        }))
                                      }
                                    />
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>

                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                      {['methodology','cognition'].includes(prop.anchorSourceType) && <label>人工裁定依据 <input className="input" maxLength={1600} value={notes[prop.id]||''} onChange={e=>setNotes(prev=>({...prev,[prop.id]:e.target.value}))} placeholder="同意、改判或驳回的理由" /></label>}
                      <label>审批裁定 <select className="input" value={verdictByProposal[prop.id] || prop.verdict}
                        onChange={(e) => setVerdictByProposal((prev) => ({ ...prev, [prop.id]: e.target.value }))}>
                        <option value="confirmed">成立</option>
                        <option value="falsified">证伪</option>
                        <option value="partial">部分成立</option>
                        <option value="inconclusive">待核</option>
                      </select></label>
                      {prop.objectiveEvidence?.observedCount === 0 && <>
                        <label><input type="checkbox" checked={manualByProposal[prop.id]?.humanConfirmed || false}
                          onChange={(e) => setManualByProposal((prev) => ({ ...prev, [prop.id]: {
                            ...(prev[prop.id] || { reference: '', summary: '' }), humanConfirmed: e.target.checked,
                          } }))} /> 已核对人工证据</label>
                        {manualByProposal[prop.id]?.humanConfirmed && <>
                          <input className="input" aria-label="人工证据来源" placeholder="链接、研判编号或证据文件"
                            value={manualByProposal[prop.id].reference} onChange={(e) => setManualByProposal((prev) => ({
                              ...prev, [prop.id]: { ...prev[prop.id], reference: e.target.value },
                            }))} />
                          <input className="input" aria-label="人工证据摘要" placeholder="证据摘要"
                            value={manualByProposal[prop.id].summary} onChange={(e) => setManualByProposal((prev) => ({
                              ...prev, [prop.id]: { ...prev[prop.id], summary: e.target.value },
                            }))} />
                        </>}
                      </>}
                    </div>

                    {/* 提案底部拍板动作条 */}
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 10,
                        flexWrap: 'wrap',
                        paddingTop: 10,
                        borderTop: '1px solid var(--border)',
                      }}
                    >
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        {['methodology','cognition'].includes(prop.anchorSourceType) && <button className="btn btn-sm" disabled={submittingProposalId===prop.id} onClick={()=>recordReview(prop)}>通过并记录人工裁定（不改卡）</button>}
                        <button
                          type="button"
                          className="btn btn-sm"
                          style={{ color: 'var(--crimson)' }}
                          onClick={() => handleRejectProposal(prop)}
                        >
                          <XCircle size={13} /> 驳回提案
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() =>
                            setDeferDraftByProposal((prev) => ({
                              ...prev,
                              [prop.id]: {
                                open: !deferState.open,
                                date: deferState.date || addDaysISO(14),
                                note: deferState.note || '',
                              },
                            }))
                          }
                        >
                          <Clock size={13} /> 延期观察（重设日期）
                        </button>
                        {deferState.open && (
                          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                            <input
                              type="date"
                              className="input mono"
                              style={{ width: 145, padding: '3px 7px', fontSize: 12 }}
                              value={deferState.date}
                              onChange={(e) =>
                                setDeferDraftByProposal((prev) => ({
                                  ...prev,
                                  [prop.id]: { ...deferState, date: e.target.value },
                                }))
                              }
                            />
                            <button type="button" className="btn btn-sm btn-primary" onClick={() => handleDeferProposal(prop)}>
                              确认延期
                            </button>
                          </div>
                        )}
                      </div>

                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={submittingProposalId === prop.id || ops.filter((o) => o.enabled !== false).length === 0}
                        onClick={() => handlePreviewAndCommitProposal(prop)}
                      >
                        <ShieldCheck size={14} />
                        {submittingProposalId === prop.id ? '正在构造确认门 Diff...' : '拍板预览并入库（进入 Diff 确认门）'}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })
          )}

          {showHistoryProposals && historyProposals.length > 0 && (
            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
              <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                历史提案记录（已入库 / 已驳回）
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {historyProposals.slice(0, 20).map((hp) => (
                  <div
                    key={hp.id}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 10,
                      fontSize: 12,
                      padding: '6px 10px',
                      borderRadius: 6,
                      background: 'var(--bg-elev)',
                      border: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span
                        className={`cockpit-status ${hp.status === 'committed' ? 'cockpit-status-emerald' : 'cockpit-status-muted'}`}
                        style={{ fontSize: 11 }}
                      >
                        {hp.status === 'committed' ? '已确认入库' : hp.resolutionAction==='review_only' ? `人工确认 · ${VERDICT_META[hp.verdict]?.label || hp.verdict}` : hp.resolutionAction==='deferred' ? '已延期' : '已驳回'}
                      </span>
                      <strong>{hp.anchorTitle}</strong>
                      <span style={{ color: 'var(--text-muted)' }}>{hp.resolutionNote || hp.evidenceSummary?.slice(0, 60)}</span>
                      {(hp.objectiveEvidence?.scope || hp.manualEvidence) && <details><summary>查看当时的证据与判断</summary><p>{hp.aiVerdict && `AI 原建议：${VERDICT_META[hp.aiVerdict]?.label || hp.aiVerdict}。`}{hp.evidenceSummary}</p>{hp.objectiveEvidence?.items.filter(i=>i.status==='observed').map(i=><p key={i.key}>{i.asOfDate} · {i.label} · {i.excerpt || String(i.value)} {sourceLink(i.url,'来源')}</p>)}{hp.manualEvidence&&<p>人工来源：{hp.manualEvidence.reference} · {hp.manualEvidence.summary}</p>}</details>}
                    </div>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {hp.backupId ? `备份 ${hp.backupId.slice(0, 15)}` : (hp.reviewedAt || hp.createdAt)?.slice(0, 16).replace('T',' ')}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </section>

      {/* 区块 2：统一 4 类观察锚队列 */}
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head" style={{ flexWrap: 'wrap', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            {(
              [
                ['ALL', `全部 (${stats?.total ?? 0})`],
                ['methodology', `方法论锚 (${stats?.byType.methodology ?? 0})`],
                ['cognition', `认知卡到期 (${stats?.byType.cognition ?? 0})`],
                ['judgment', `研判假设 (${stats?.byType.judgment ?? 0})`],
                ['forward_signal', `#S01-F前瞻 (${stats?.byType.forward_signal ?? 0})`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                className={`btn btn-sm ${sourceFilter === key ? 'btn-primary' : ''}`}
                onClick={() => setSourceFilter(key)}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="seg-tabs">
            {(
              [
                ['DUE_SOON', `到期/临期 (${(stats?.dueCount || 0) + (stats?.soonCount || 0)})`],
                ['OPEN', `全部未闭环 (${stats?.openCount ?? 0})`],
                ['DEFERRED', `已延期 (${stats?.deferredCount ?? 0})`],
                ['RESOLVED', `已闭环 (${stats?.resolvedCount ?? 0})`],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                className={`seg-tab ${urgencyFilter === k ? 'active' : ''}`}
                onClick={() => setUrgencyFilter(k)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        <div className="panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {filteredAnchors.length === 0 ? (
            <div style={{ fontSize: 13, color: 'var(--text-muted)', padding: '14px 4px', textAlign: 'center' }}>
              当前筛选条件下暂无观察锚。
            </div>
          ) : (
            filteredAnchors.map((a) => {
              const sMeta = SOURCE_TYPE_META[a.sourceType] || { label: a.sourceType, color: 'var(--navy)' };
              const deferDraft = deferDraftByAnchor[a.anchorId] || { open: false, date: addDaysISO(14), note: '' };
              const isVerifying = verifyingAnchorId === a.anchorId;

              return (
                <div
                  key={a.anchorId}
                  style={{
                    padding: '11px 14px',
                    borderRadius: 8,
                    border: `1px solid ${a.urgency === 'due' ? 'color-mix(in srgb, var(--crimson) 45%, var(--border))' : 'var(--border)'}`,
                    background: 'var(--bg-elev)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 7,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                      <span
                        className="mono"
                        style={{
                          fontSize: 11,
                          fontWeight: 700,
                          color: sMeta.color,
                          padding: '1px 7px',
                          borderRadius: 4,
                          border: `1px solid color-mix(in srgb, ${sMeta.color} 35%, transparent)`,
                        }}
                      >
                        {sMeta.label}
                      </span>
                      <span
                        className={`cockpit-status mono ${
                          a.urgency === 'due'
                            ? 'cockpit-status-crimson'
                            : a.urgency === 'soon'
                            ? 'cockpit-status-amber'
                            : a.urgency === 'resolved'
                            ? 'cockpit-status-emerald'
                            : 'cockpit-status-navy'
                        }`}
                        style={{ fontSize: 11.5 }}
                      >
                        <Calendar size={11} />
                      {a.dueDate || (a.calendarPending ? '交易日历待核' : '未定日')}
                        {a.urgency === 'due' && a.daysLeft !== null ? ` (逾期 ${Math.abs(a.daysLeft)} 天)` : ''}
                        {a.urgency === 'soon' && a.daysLeft !== null ? ` (${a.daysLeft} 天后)` : ''}
                        {a.urgency === 'resolved' ? ` · 已闭环(${a.status})` : ''}
                        {a.urgency === 'deferred' ? ' · 已延期' : ''}
                      </span>
                      <strong style={{ fontSize: 13.5 }}>{a.title}</strong>
                      <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        [{a.checkType}]
                      </span>
                      {a.latestProposalStatus === 'pending' && (
                        <span className="cockpit-status cockpit-status-amber" style={{ fontSize: 11 }}>
                          已有待拍板提案
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {a.entityRef && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          onClick={() => onOpenEntity(a.entityRef!)}
                        >
                          <ExternalLink size={12} /> 查看原卡
                        </button>
                      )}
                      {a.urgency !== 'resolved' ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() =>
                              setDeferDraftByAnchor((prev) => ({
                                ...prev,
                                [a.anchorId]: {
                                  open: !deferDraft.open,
                                  date: deferDraft.date || addDaysISO(14),
                                  note: deferDraft.note || '',
                                },
                              }))
                            }
                          >
                            <Clock size={12} /> 延期
                          </button>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            disabled={isVerifying || batchVerifying}
                            onClick={() => handleRunSingleVerify(a)}
                          >
                            <Sparkles size={12} />
                            {isVerifying ? '取数核验中...' : 'AI 自动取数核验'}
                          </button>
                        </>
                      ) : (
                        <button type="button" className="btn btn-sm" onClick={() => handleReopenAnchor(a)}>
                          重开核验
                        </button>
                      )}
                    </div>
                  </div>

                  <div style={{ fontSize: 12.5, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                    {a.description}
                  </div>
                  {['methodology','cognition'].includes(a.sourceType) && a.urgency!=='resolved' && <details style={{fontSize:12}}><summary>指定公开检索词或原文来源</summary><div style={{display:'flex',gap:8,flexWrap:'wrap',marginTop:6}}><label>公开检索词 <input className="input" maxLength={120} value={queries[a.anchorId]||''} placeholder="公司、指标、报告期" onChange={e=>setQueries(prev=>({...prev,[a.anchorId]:e.target.value}))}/></label><label>原文链接 <input type="url" className="input" value={urls[a.anchorId]||''} placeholder="公司 IR、行业协会等公开 HTML 原文" onChange={e=>setUrls(prev=>({...prev,[a.anchorId]:e.target.value}))}/></label></div></details>}

                  <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.8, color: 'var(--text-muted)' }}>
                    {a.passCriteria && (
                      <span>
                        <strong style={{ color: 'var(--emerald)' }}>成立口径：</strong>
                        {a.passCriteria.slice(0, 120)}
                      </span>
                    )}
                    {a.failCriteria && (
                      <span>
                        <strong style={{ color: 'var(--crimson)' }}>证伪口径：</strong>
                        {a.failCriteria.slice(0, 120)}
                      </span>
                    )}
                    {a.tickers.length > 0 && (
                      <span className="mono">
                        标的: {a.tickers.join(', ')}
                      </span>
                    )}
                  </div>

                  {deferDraft.open && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 6, borderTop: '1px dashed var(--border)' }}>
                      <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>重设观察日期：</span>
                      <input
                        type="date"
                        className="input mono"
                        style={{ width: 150, padding: '3px 7px', fontSize: 12 }}
                        value={deferDraft.date}
                        onChange={(e) =>
                          setDeferDraftByAnchor((prev) => ({
                            ...prev,
                            [a.anchorId]: { ...deferDraft, date: e.target.value },
                          }))
                        }
                      />
                      <input
                        className="input"
                        style={{ width: 220, padding: '3px 8px', fontSize: 12 }}
                        placeholder="延期原因（可选）"
                        value={deferDraft.note}
                        onChange={(e) =>
                          setDeferDraftByAnchor((prev) => ({
                            ...prev,
                            [a.anchorId]: { ...deferDraft, note: e.target.value },
                          }))
                        }
                      />
                      <button type="button" className="btn btn-sm btn-primary" onClick={() => handleDeferAnchor(a)}>
                        保存延期
                      </button>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
};
