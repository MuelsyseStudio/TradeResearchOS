import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ModuleHelp } from './ModuleHelp';
import { workspaceKey } from '../utils/useDailyReviewDraft';
import {
  AlertTriangle,
  ArrowRight,
  Bell,
  Calendar,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  History,
  Info,
  Loader2,
  Lock,
  Play,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Target,
  Unlock,
  X,
} from 'lucide-react';
import type { AttachedAlertEvidence } from '../types/phase1-evidence';
import { formatAlertConditionSummary, formatAlertSourceLabel } from '../services/phase1-client';

const alertPriceFormat = new Intl.NumberFormat('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 8, useGrouping: false });

/* ============================================================================
   P3 分时追踪与同一假设链面板 — 自包含类型定义（对齐冻结 API 契约）
   ============================================================================ */

export type SessionId = 'pre_market' | 'auction' | 'midday' | 'close';
export type HypothesisVerdict = '成立' | '部分成立' | '证伪' | '数据不足或环境不适用';

export interface SessionRecipeDef {
  id: SessionId;
  name: string;
  defaultHHMM: string;
  cutoffHHMM: string;
  asOfPolicy: 'pre_open' | 'auction' | 'intraday_am' | 'close';
  experimental: boolean;
  experimentalNote: string | null;
  steps: Array<{
    id: string;
    name: string;
    required: boolean;
    dependsOn: string[];
    note: string;
  }>;
}

export interface SessionSnapshotStepResult {
  stepId: string;
  stepName: string;
  required: boolean;
  status: 'ok' | 'missing' | 'blocked_future' | 'skipped_dependency';
  summary: string;
  reason: string | null;
  source: string | null;
  asOf: string | null;
}

export interface SessionSnapshotBlockedItem {
  id: string;
  metric: string;
  availableAt: string | null;
  cutoff: string;
  reason: string;
}

export interface SessionSnapshot {
  snapshotId: string;
  date: string;
  sessionId: SessionId;
  version: number;
  createdAt: string;
  cutoff: string;
  status: 'ready' | 'not_ready' | 'partial';
  statusReason: string | null;
  experimental: boolean;
  stepResults: SessionSnapshotStepResult[];
  evidenceSummary: {
    totalFacts: number;
    passedCount: number;
    missingCount: number;
    blockedFutureCount: number;
    checkOk: boolean;
    blockedItems: SessionSnapshotBlockedItem[];
    errors: string[];
  };
  linkedHypothesisIds: string[];
  summaryMarkdown: string;
}

export interface SessionHypothesisRevision {
  recordedAt?: string | null;
  visibleAt?: string | null;
  fact?: string;
  source?: string;
  implication?: string;
  aShareTransmission?: string;
  falsifyCondition?: string;
  finalVerdict?: HypothesisVerdict | null;
  verdictNote?: string | null;
}

export interface SessionHypothesisUpdate {
  updateId: string;
  sessionId: SessionId;
  snapshotVersion: number | null;
  recordedAt: string;
  visibleAt?: string | null;
  observation: string;
  evidenceNote: string | null;
  alertEvidence?: AttachedAlertEvidence | null;
  userJudgmentNote?: string | null;
  closePrice?: number | null;
  closeComparisonNote?: string | null;
  closeReview?: { price: number; note: string; date: string; source: string };
}

export interface SessionHypothesis {
  hypothesisId: string;
  date: string;
  createdAt: string;
  visibleAt?: string | null;
  createdInSession: SessionId;
  confirmedByUser: boolean;
  lockedAt: string | null;
  fact: string;
  source: string;
  implication: string;
  aShareTransmission: string;
  compareBasket: string[];
  benchmark: string;
  falsifyCondition: string;
  expiryNote: string;
  updates: SessionHypothesisUpdate[];
  revisions?: SessionHypothesisRevision[];
  replayedAtCutoff?: string | null;
  replayedFromRevision?: boolean;
  finalVerdict: HypothesisVerdict | null;
  verdictNote: string | null;
  verdictAt: string | null;
}

export interface SessionTrackerDayResponse {
  ok: true;
  date: string;
  cutoff?: string | null;
  recipes: SessionRecipeDef[];
  hypotheses: SessionHypothesis[];
  snapshots: SessionSnapshot[];
  fundCaliberNote: string;
}

export interface SessionHandoffPayload {
  date: string;
  markdownSummary: string;
  anchorChecks: Array<{
    anchor: string;
    preset: string;
    evidence: string;
    verdict: string;
  }>;
  hypothesisIds: string[];
}

export interface SessionTrackerPanelProps {
  defaultDate?: string;
  /** Current draft's evidence cutoff, 'live', or null when handoff is unavailable. */
  handoffScope?: string | null;
  workspaceRoot?: string;
  onHandoffDailyReview?: (payload: SessionHandoffPayload) => void;
  onToast?: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

interface HypothesisFormDraft {
  editingId: string | null;
  fact: string;
  source: string;
  implication: string;
  aShareTransmission: string;
  compareBasketText: string;
  benchmark: string;
  falsifyCondition: string;
  expiryNote: string;
  confirmedByUser: boolean;
}

/* ============================================================================
   局部样式（匹配 LedgerPage 面板与 Operate 终端四主题变量）
   ============================================================================ */

const PANEL_STYLES = `
.st-root {
  background: var(--bg-elev);
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  overflow: hidden;
  color: var(--text);
  font: 12.5px/1.5 var(--font-sans);
  min-width: 0;
}
.st-root *, .st-root *::before, .st-root *::after {
  box-sizing: border-box;
}
.st-topbar {
  padding: 10px 14px;
  border-bottom: 1px solid var(--border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
  background: var(--bg-elev);
}
.st-title-wrap {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
}
.st-title {
  margin: 0;
  font-size: 14px;
  font-weight: 700;
  color: var(--text);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.st-body {
  padding: 13px 14px 15px;
  display: flex;
  flex-direction: column;
  gap: 13px;
}
.st-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.st-input,
.st-select,
.st-textarea {
  border: 1px solid var(--border-strong);
  border-radius: var(--radius-xs);
  background: var(--bg);
  color: var(--text);
  font-size: 12px;
  font-family: inherit;
  padding: 5px 8px;
  min-width: 0;
}
.st-input {
  height: 29px;
}
.st-select {
  height: 29px;
}
.st-textarea {
  width: 100%;
  resize: vertical;
  min-height: 54px;
  line-height: 1.45;
}
.st-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  height: 29px;
  padding: 0 10px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-strong);
  background: var(--bg-elev);
  color: var(--text);
  font-size: 12px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
.st-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--navy);
}
.st-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}
.st-btn-sm {
  height: 25px;
  padding: 0 8px;
  font-size: 11.5px;
}
.st-btn-primary {
  background: var(--navy);
  border-color: var(--navy);
  color: #ffffff;
}
.st-btn-primary:hover:not(:disabled) {
  background: var(--navy-light);
  border-color: var(--navy-light);
}
[data-theme="dark"] .st-btn-primary {
  background: #2563eb;
  border-color: #2563eb;
  color: #ffffff;
}
[data-theme="dark"] .st-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
}
html[data-ui-theme="tv_dark"] .st-btn-primary {
  background: #2962ff;
  border-color: #2962ff;
  color: #ffffff;
}
html[data-ui-theme="tv_dark"] .st-btn-primary:hover:not(:disabled) {
  background: #1e53e5;
  border-color: #1e53e5;
}
html[data-ui-theme="tv_light"] .st-btn-primary {
  background: #1e4ed8;
  border-color: #1e4ed8;
  color: #ffffff;
}
html[data-ui-theme="tv_light"] .st-btn-primary:hover:not(:disabled) {
  background: #1d4ed8;
  border-color: #1d4ed8;
}
.st-btn-teal {
  background: var(--teal-soft);
  border-color: color-mix(in srgb, var(--teal) 45%, var(--border));
  color: var(--teal);
}
.st-btn-teal:hover:not(:disabled) {
  background: #0f766e;
  border-color: #0f766e;
  color: #ffffff;
}
.st-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: var(--radius-xs);
  font-size: 11px;
  font-weight: 600;
  border: 1px solid var(--border);
  background: var(--bg-soft);
  color: var(--text-secondary);
  white-space: nowrap;
}
.st-badge-navy {
  border-color: color-mix(in srgb, var(--navy) 38%, var(--border));
  background: var(--navy-soft);
  color: var(--navy);
}
.st-badge-emerald {
  border-color: color-mix(in srgb, var(--emerald) 38%, var(--border));
  background: var(--emerald-soft);
  color: var(--emerald);
}
.st-badge-amber {
  border-color: color-mix(in srgb, var(--amber) 42%, var(--border));
  background: var(--amber-soft);
  color: var(--amber);
}
.st-badge-crimson {
  border-color: color-mix(in srgb, var(--crimson) 42%, var(--border));
  background: var(--crimson-soft);
  color: var(--crimson);
}
.st-badge-teal {
  border-color: color-mix(in srgb, var(--teal) 38%, var(--border));
  background: var(--teal-soft);
  color: var(--teal);
}
.st-badge-violet {
  border-color: color-mix(in srgb, var(--violet) 38%, var(--border));
  background: var(--violet-soft);
  color: var(--violet);
}
.st-timeline {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 8px;
}
.st-slot {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg);
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  cursor: pointer;
  transition: border-color 0.12s ease, background 0.12s ease;
  min-width: 0;
}
.st-slot:hover {
  border-color: var(--border-strong);
  background: var(--bg-hover);
}
.st-slot.active {
  border-color: var(--navy);
  background: color-mix(in srgb, var(--navy) 5%, var(--bg-elev));
  box-shadow: inset 0 2px 0 var(--navy);
}
.st-ver-row {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-wrap: wrap;
}
.st-ver-btn {
  border: 1px solid var(--border);
  background: var(--bg-elev);
  color: var(--text-secondary);
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 3px;
  cursor: pointer;
}
.st-ver-btn.active {
  border-color: var(--navy);
  background: var(--navy-soft);
  color: var(--navy);
}
.st-section {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg);
  overflow: hidden;
  min-width: 0;
}
.st-section-head {
  padding: 9px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elev);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.st-section-body {
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.st-steps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
  gap: 8px;
}
.st-step-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.st-hypo-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.st-hypo-card {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg-elev);
  padding: 11px 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.st-four-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
.st-clause {
  border: 1px solid var(--border);
  border-radius: var(--radius-xs);
  background: var(--bg);
  padding: 8px 9px;
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}
.st-clause-label {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}
.st-clause-text {
  font-size: 12px;
  color: var(--text);
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
.st-updates {
  border-top: 1px dashed var(--border-strong);
  padding-top: 8px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.st-update-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  font-size: 12px;
  padding: 5px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-soft);
}
.st-verdict-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 8px;
  border-top: 1px solid var(--border);
}
.st-verdict-group {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-wrap: wrap;
}
.st-verdict-btn {
  border: 1px solid var(--border-strong);
  background: var(--bg);
  color: var(--text-secondary);
  border-radius: var(--radius-xs);
  padding: 4px 9px;
  font-size: 11.5px;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
}
.st-verdict-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text);
}
.st-verdict-btn.active-pass {
  border-color: var(--emerald);
  background: var(--emerald-soft);
  color: var(--emerald);
}
.st-verdict-btn.active-partial {
  border-color: var(--amber);
  background: var(--amber-soft);
  color: var(--amber);
}
.st-verdict-btn.active-fail {
  border-color: var(--crimson);
  background: var(--crimson-soft);
  color: var(--crimson);
}
.st-verdict-btn.active-na {
  border-color: var(--text-muted);
  background: var(--bg-soft);
  color: var(--text);
}
.st-form-box {
  border: 1px solid color-mix(in srgb, var(--navy) 40%, var(--border));
  border-radius: var(--radius-xs);
  background: color-mix(in srgb, var(--navy) 4%, var(--bg-elev));
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 9px;
}
.st-form-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 9px;
}
.st-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.st-field-label {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-secondary);
  display: flex;
  align-items: center;
  gap: 5px;
}
.st-drawer-toggle {
  width: 100%;
  border: none;
  background: var(--bg-elev);
  padding: 9px 12px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
  color: var(--text);
  font-size: 12px;
  font-weight: 700;
  font-family: inherit;
  cursor: pointer;
}
.st-drawer-toggle:hover {
  background: var(--bg-hover);
}
.st-summary-pre {
  margin: 0;
  padding: 9px 11px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border);
  background: var(--bg-elev);
  font: 12px/1.6 var(--font-sans);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
}
.st-alert {
  padding: 8px 11px;
  border-radius: var(--radius-xs);
  border: 1px solid color-mix(in srgb, var(--amber) 45%, var(--border));
  background: color-mix(in srgb, var(--amber) 10%, var(--bg-elev));
  font-size: 12px;
  display: flex;
  align-items: flex-start;
  gap: 7px;
  line-height: 1.5;
}
.st-alert-crimson {
  border-color: color-mix(in srgb, var(--crimson) 45%, var(--border));
  background: color-mix(in srgb, var(--crimson) 10%, var(--bg-elev));
}
.st-spin {
  animation: st-rotate 1s linear infinite;
}
@keyframes st-rotate {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (max-width: 1024px) {
  .st-timeline {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}
@media (max-width: 720px) {
  .st-timeline,
  .st-four-grid,
  .st-form-grid {
    grid-template-columns: minmax(0, 1fr);
  }
}
`;

/* ============================================================================
   常量与请求助手
   ============================================================================ */

const SESSION_ORDER: SessionId[] = ['pre_market', 'auction', 'midday', 'close'];

const DEFAULT_RECIPES: SessionRecipeDef[] = [
  {
    id: 'pre_market',
    name: '盘前',
    defaultHHMM: '08:30',
    cutoffHHMM: '09:25',
    asOfPolicy: 'pre_open',
    experimental: false,
    experimentalNote: null,
    steps: [],
  },
  {
    id: 'auction',
    name: '竞价',
    defaultHHMM: '09:27',
    cutoffHHMM: '09:28',
    asOfPolicy: 'auction',
    experimental: false,
    experimentalNote: null,
    steps: [],
  },
  {
    id: 'midday',
    name: '午盘',
    defaultHHMM: '12:30',
    cutoffHHMM: '11:30',
    asOfPolicy: 'intraday_am',
    experimental: true,
    experimentalNote: '实验性时段：资金项仅作二级代理观察，官方份额待盘后披露',
    steps: [],
  },
  {
    id: 'close',
    name: '收盘',
    defaultHHMM: '15:30',
    cutoffHHMM: '15:10',
    asOfPolicy: 'close',
    experimental: false,
    experimentalNote: null,
    steps: [],
  },
];

const SESSION_LABELS: Record<SessionId, string> = {
  pre_market: '08:30 盘前',
  auction: '09:27 竞价',
  midday: '12:30 午盘',
  close: '15:30 收盘',
};

const VERDICT_OPTIONS: HypothesisVerdict[] = ['成立', '部分成立', '证伪', '数据不足或环境不适用'];

const EMPTY_FORM: HypothesisFormDraft = {
  editingId: null,
  fact: '',
  source: '',
  implication: '',
  aShareTransmission: '',
  compareBasketText: '',
  benchmark: '沪深300',
  falsifyCondition: '',
  expiryNote: '当日收盘前',
  confirmedByUser: true,
};

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function fmtIsoTime(iso?: string | null): string {
  if (!iso) return '—';
  const idx = iso.indexOf('T');
  if (idx > 0 && iso.length >= idx + 6) {
    return `${iso.slice(0, idx)} ${iso.slice(idx + 1, idx + 9)}`;
  }
  return iso;
}

function snapshotStatusMeta(status: SessionSnapshot['status']): { label: string; badgeClass: string; dotClass: string } {
  if (status === 'ready') {
    return { label: '已就绪', badgeClass: 'st-badge st-badge-emerald', dotClass: 'cockpit-dot cockpit-dot-emerald' };
  }
  if (status === 'partial') {
    return { label: '部分就绪', badgeClass: 'st-badge st-badge-amber', dotClass: 'cockpit-dot cockpit-dot-amber' };
  }
  return { label: '数据未就绪', badgeClass: 'st-badge st-badge-crimson', dotClass: 'cockpit-dot cockpit-dot-crimson' };
}

function stepStatusMeta(status: SessionSnapshotStepResult['status']): { label: string; badgeClass: string } {
  if (status === 'ok') return { label: '通过', badgeClass: 'st-badge st-badge-emerald' };
  if (status === 'blocked_future') return { label: '拦截超前', badgeClass: 'st-badge st-badge-crimson' };
  if (status === 'skipped_dependency') return { label: '前置跳过', badgeClass: 'st-badge' };
  return { label: '— 缺口', badgeClass: 'st-badge st-badge-amber' };
}

function verdictBtnActiveClass(verdict: HypothesisVerdict): string {
  if (verdict === '成立') return 'active-pass';
  if (verdict === '部分成立') return 'active-partial';
  if (verdict === '证伪') return 'active-fail';
  return 'active-na';
}

function verdictBadgeClass(verdict: HypothesisVerdict | null): string {
  if (verdict === '成立') return 'st-badge st-badge-emerald';
  if (verdict === '部分成立') return 'st-badge st-badge-amber';
  if (verdict === '证伪') return 'st-badge st-badge-crimson';
  if (verdict === '数据不足或环境不适用') return 'st-badge';
  return 'st-badge';
}

async function requestSessionApi<T>(
  url: string,
  options?: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown; signal?: AbortSignal }
): Promise<T> {
  const resp = await fetch(url, {
    method: options?.method || 'GET',
    headers: {
      'X-SRW-Client': 'workbench',
      ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
    signal: options?.signal,
  });
  const payload = await resp.json().catch(() => null);
  if (!resp.ok || !payload || payload.ok !== true) {
    throw new Error(payload?.error || payload?.message || `分时追踪接口暂不可用 (${resp.status})`);
  }
  return payload as T;
}

/* ============================================================================
   主组件
   ============================================================================ */

export const SessionTrackerPanel: React.FC<SessionTrackerPanelProps> = ({
  defaultDate,
  handoffScope,
  workspaceRoot,
  onHandoffDailyReview,
  onToast,
}) => {
  const [collapsed, setCollapsed] = useState(false);
  const [date, setDate] = useState<string>(() => defaultDate || todayISO());
  const [cutoffInput, setCutoffInput] = useState<string>('');
  const [activeSession, setActiveSession] = useState<SessionId>('pre_market');
  const [selectedVersions, setSelectedVersions] = useState<Partial<Record<SessionId, number>>>({});
  const [useAi, setUseAi] = useState(false);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<SessionTrackerDayResponse | null>(null);
  const [runningSession, setRunningSession] = useState<SessionId | null>(null);
  const [submittingForm, setSubmittingForm] = useState(false);
  const [handoffLoading, setHandoffLoading] = useState(false);
  const [mutatingHypoId, setMutatingHypoId] = useState<string | null>(null);

  // 假设创建/微调表单
  const [formOpen, setFormOpen] = useState(false);
  const [formDraft, setFormDraft] = useState<HypothesisFormDraft>(EMPTY_FORM);
  const [formError, setFormError] = useState<string | null>(null);

  // 追加观察表单（按 hypothesisId 管理）
  const [appendTargetId, setAppendTargetId] = useState<string | null>(null);
  const [appendSessionId, setAppendSessionId] = useState<SessionId>('auction');
  const [appendObs, setAppendObs] = useState('');
  const [appendEvidenceNote, setAppendEvidenceNote] = useState('');

  // 收盘判定说明草稿（按 hypothesisId 管理）
  const [verdictNotes, setVerdictNotes] = useState<Record<string, string>>({});

  // 防前视证据与缺口抽屉（默认折叠）
  const [drawerOpen, setDrawerOpen] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const mountedRef = useRef(true);
  const activeDateRef = useRef(date);
  const handoffRequest = useRef<AbortController | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    activeDateRef.current = date;
  }, [date]);

  useEffect(() => {
    if (defaultDate && /^\d{4}-\d{2}-\d{2}$/.test(defaultDate)) {
      setDate(defaultDate);
    }
  }, [defaultDate]);

  const loadDay = useCallback(
    async (targetDate: string, targetCutoff?: string) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++seqRef.current;

      setLoading(true);
      setError(null);

      try {
        const qs = new URLSearchParams({ date: targetDate });
        const cleanCutoff = String(targetCutoff || '').trim();
        if (cleanCutoff) qs.set('cutoff', cleanCutoff);
        const res = await requestSessionApi<SessionTrackerDayResponse>(
          `/api/session-tracker/day?${qs.toString()}`,
          { signal: controller.signal }
        );
        if (controller.signal.aborted || seq !== seqRef.current) return;
        setData(res);
        setLoading(false);
      } catch (err: unknown) {
        if (controller.signal.aborted || seq !== seqRef.current) return;
        if (err instanceof Error && err.name === 'AbortError') return;
        setError(err instanceof Error && err.message ? err.message : '加载分时追踪记录失败，请稍后重试。');
        setLoading(false);
      }
    },
    []
  );

  const effectiveCutoffIso = useMemo(() => {
    const raw = cutoffInput.trim();
    if (!raw) return '';
    if (/^\d{2}:\d{2}$/.test(raw)) return `${date}T${raw}:00+08:00`;
    if (/^\d{2}:\d{2}:\d{2}$/.test(raw)) return `${date}T${raw}+08:00`;
    return raw;
  }, [cutoffInput, date]);

  // Discard in-flight responses if the receiving draft or the panel's replay cutoff changes.
  useLayoutEffect(() => () => handoffRequest.current?.abort(), [workspaceRoot, defaultDate, date, handoffScope, effectiveCutoffIso]);

  useEffect(() => {
    setSelectedVersions({});
    setFormOpen(false);
    setAppendTargetId(null);
    void loadDay(date, effectiveCutoffIso);
    return () => {
      abortRef.current?.abort();
    };
  }, [date, effectiveCutoffIso, loadDay]);

  useEffect(() => {
    const onExternalUpdate = (ev: Event) => {
      const detail = (ev as CustomEvent<{ date?: string }>).detail;
      if (!detail?.date || detail.date === activeDateRef.current) {
        void loadDay(activeDateRef.current, effectiveCutoffIso);
      }
    };
    window.addEventListener('srw:session-tracker-updated', onExternalUpdate);
    return () => window.removeEventListener('srw:session-tracker-updated', onExternalUpdate);
  }, [effectiveCutoffIso, loadDay]);

  const recipes = useMemo(() => {
    const map = new Map<SessionId, SessionRecipeDef>();
    for (const def of DEFAULT_RECIPES) map.set(def.id, def);
    for (const r of data?.recipes || []) map.set(r.id, r);
    return SESSION_ORDER.map((id) => map.get(id)!);
  }, [data?.recipes]);

  // 按时段分组并升序排列不可变快照
  const snapshotsBySession = useMemo(() => {
    const map: Record<SessionId, SessionSnapshot[]> = {
      pre_market: [],
      auction: [],
      midday: [],
      close: [],
    };
    for (const snap of data?.snapshots || []) {
      if (map[snap.sessionId]) {
        map[snap.sessionId].push(snap);
      }
    }
    for (const sid of SESSION_ORDER) {
      map[sid].sort((a, b) => a.version - b.version);
    }
    return map;
  }, [data?.snapshots]);

  const getSelectedSnapshot = useCallback(
    (sid: SessionId): { snapshot: SessionSnapshot | null; latestVersion: number; isHistorical: boolean } => {
      const list = snapshotsBySession[sid] || [];
      if (list.length === 0) return { snapshot: null, latestVersion: 0, isHistorical: false };
      const latest = list[list.length - 1];
      const chosenVer = selectedVersions[sid];
      const matched = chosenVer != null ? list.find((s) => s.version === chosenVer) || latest : latest;
      return {
        snapshot: matched,
        latestVersion: latest.version,
        isHistorical: matched.version < latest.version,
      };
    },
    [snapshotsBySession, selectedVersions]
  );

  const activeSnapInfo = getSelectedSnapshot(activeSession);
  const activeSnapshot = activeSnapInfo.snapshot;
  const activeRecipe = recipes.find((r) => r.id === activeSession) || DEFAULT_RECIPES[0];

  // 汇总当日或当前快照的防前视拦截与缺口
  const drawerStats = useMemo(() => {
    if (activeSnapshot) {
      const missingSteps = activeSnapshot.stepResults.filter((s) => s.status !== 'ok');
      return {
        scopeLabel: `${SESSION_LABELS[activeSnapshot.sessionId]} v${activeSnapshot.version}`,
        passedCount: activeSnapshot.evidenceSummary.passedCount,
        blockedItems: activeSnapshot.evidenceSummary.blockedItems || [],
        blockedCount: activeSnapshot.evidenceSummary.blockedFutureCount,
        errors: activeSnapshot.evidenceSummary.errors || [],
        missingSteps,
      };
    }
    const allSnaps = data?.snapshots || [];
    const blockedItems: SessionSnapshotBlockedItem[] = [];
    const errors: string[] = [];
    const missingSteps: SessionSnapshotStepResult[] = [];
    let passedCount = 0;
    let blockedCount = 0;
    for (const s of allSnaps) {
      passedCount += s.evidenceSummary.passedCount;
      blockedCount += s.evidenceSummary.blockedFutureCount;
      blockedItems.push(...(s.evidenceSummary.blockedItems || []));
      errors.push(...(s.evidenceSummary.errors || []));
      missingSteps.push(...s.stepResults.filter((st) => st.status !== 'ok'));
    }
    return {
      scopeLabel: '当日全部快照汇总',
      passedCount,
      blockedItems,
      blockedCount,
      errors,
      missingSteps,
    };
  }, [activeSnapshot, data?.snapshots]);

  // 一键运行某时段配方
  const handleRunSession = async (sid: SessionId) => {
    const reqDate = date;
    setRunningSession(sid);
    try {
      const res = await requestSessionApi<{ ok: true; snapshot?: SessionSnapshot }>('/api/session-tracker/run', {
        method: 'POST',
        body: { date: reqDate, sessionId: sid, useAi },
      });
      if (!mountedRef.current || activeDateRef.current !== reqDate) return;
      setActiveSession(sid);
      if (res.snapshot?.version != null) {
        setSelectedVersions((prev) => ({ ...prev, [sid]: res.snapshot!.version }));
      } else {
        setSelectedVersions((prev) => {
          const next = { ...prev };
          delete next[sid];
          return next;
        });
      }
      await loadDay(reqDate);
      if (!mountedRef.current) return;
      const blocked = res.snapshot?.evidenceSummary?.blockedFutureCount || 0;
      const msg =
        blocked > 0
          ? `${SESSION_LABELS[sid]}已生成新快照（已拦截 ${blocked} 条超前证据）`
          : `${SESSION_LABELS[sid]}已生成新快照`;
      onToast?.(msg, blocked > 0 ? 'warning' : 'success');
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      const msg = err instanceof Error && err.message ? err.message : '运行分时配方失败';
      onToast?.(msg, 'error');
      setError(msg);
    } finally {
      if (mountedRef.current) setRunningSession(null);
    }
  };

  // 打开新建 / 微调假设表单
  const openCreateForm = () => {
    setFormError(null);
    setFormDraft({ ...EMPTY_FORM });
    setFormOpen(true);
  };

  const openEditForm = (hypo: SessionHypothesis) => {
    setFormError(null);
    setFormDraft({
      editingId: hypo.hypothesisId,
      fact: hypo.fact,
      source: hypo.source,
      implication: hypo.implication,
      aShareTransmission: hypo.aShareTransmission,
      compareBasketText: hypo.compareBasket.join(', '),
      benchmark: hypo.benchmark,
      falsifyCondition: hypo.falsifyCondition,
      expiryNote: hypo.expiryNote,
      confirmedByUser: hypo.confirmedByUser,
    });
    setFormOpen(true);
  };

  const handleSubmitHypothesis = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);

    if (!formDraft.fact.trim()) {
      setFormError('请填写第①句：隔夜/盘前可核验事实。');
      return;
    }
    if (!formDraft.implication.trim()) {
      setFormError('请填写第②句：含义（研究观点）。');
      return;
    }
    if (!formDraft.aShareTransmission.trim()) {
      setFormError('请填写第③句：A 股传导路径与观察逻辑。');
      return;
    }
    if (!formDraft.falsifyCondition.trim()) {
      setFormError('请填写第④句：明确的反证条件。');
      return;
    }

    const compareBasket = formDraft.compareBasketText
      .split(/[,，;；、\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    setSubmittingForm(true);
    try {
      if (formDraft.editingId) {
        await requestSessionApi(`/api/session-tracker/hypotheses/${encodeURIComponent(formDraft.editingId)}`, {
          method: 'PATCH',
          body: {
            date,
            fact: formDraft.fact.trim(),
            source: formDraft.source.trim() || '盘前整理',
            implication: formDraft.implication.trim(),
            aShareTransmission: formDraft.aShareTransmission.trim(),
            compareBasket,
            benchmark: formDraft.benchmark.trim() || '沪深300',
            falsifyCondition: formDraft.falsifyCondition.trim(),
            expiryNote: formDraft.expiryNote.trim() || '当日收盘前',
            confirmedByUser: formDraft.confirmedByUser,
          },
        });
        onToast?.(`假设 ${formDraft.editingId} 已更新${formDraft.confirmedByUser ? '并锁定原稿' : ''}`, 'success');
      } else {
        await requestSessionApi('/api/session-tracker/hypotheses', {
          method: 'POST',
          body: {
            date,
            fact: formDraft.fact.trim(),
            source: formDraft.source.trim() || '盘前整理',
            implication: formDraft.implication.trim(),
            aShareTransmission: formDraft.aShareTransmission.trim(),
            compareBasket,
            benchmark: formDraft.benchmark.trim() || '沪深300',
            falsifyCondition: formDraft.falsifyCondition.trim(),
            expiryNote: formDraft.expiryNote.trim() || '当日收盘前',
            confirmedByUser: formDraft.confirmedByUser,
          },
        });
        onToast?.('已新建当日主假设卡', 'success');
      }
      setFormOpen(false);
      setFormDraft(EMPTY_FORM);
      await loadDay(date);
    } catch (err: unknown) {
      const msg = err instanceof Error && err.message ? err.message : '保存假设失败';
      setFormError(msg);
      onToast?.(msg, 'error');
    } finally {
      setSubmittingForm(false);
    }
  };

  // 一键确认锁定原稿
  const handleLockHypothesis = async (hypo: SessionHypothesis) => {
    setMutatingHypoId(hypo.hypothesisId);
    try {
      await requestSessionApi(`/api/session-tracker/hypotheses/${encodeURIComponent(hypo.hypothesisId)}`, {
        method: 'PATCH',
        body: { date, confirmedByUser: true },
      });
      await loadDay(date);
      onToast?.(`已锁定原稿：${hypo.hypothesisId}`, 'success');
    } catch (err: unknown) {
      onToast?.(err instanceof Error ? err.message : '锁定原稿失败', 'error');
    } finally {
      setMutatingHypoId(null);
    }
  };

  // 只增不改追加各时段观察
  const handleAppendObservation = async (hypoId: string) => {
    if (!appendObs.trim()) {
      onToast?.('请填写本时段观察记录', 'warning');
      return;
    }
    setMutatingHypoId(hypoId);
    try {
      await requestSessionApi(`/api/session-tracker/hypotheses/${encodeURIComponent(hypoId)}`, {
        method: 'PATCH',
        body: {
          date,
          appendUpdate: {
            sessionId: appendSessionId,
            observation: appendObs.trim(),
            evidenceNote: appendEvidenceNote.trim() || undefined,
          },
        },
      });
      setAppendTargetId(null);
      setAppendObs('');
      setAppendEvidenceNote('');
      await loadDay(date);
      onToast?.(`已追加 ${SESSION_LABELS[appendSessionId]} 观察记录`, 'success');
    } catch (err: unknown) {
      onToast?.(err instanceof Error ? err.message : '追加观察失败', 'error');
    } finally {
      setMutatingHypoId(null);
    }
  };

  // 收盘四类判定切换
  const handleSetVerdict = async (hypo: SessionHypothesis, verdict: HypothesisVerdict) => {
    const nextVerdict: HypothesisVerdict | null = hypo.finalVerdict === verdict ? null : verdict;
    const note = verdictNotes[hypo.hypothesisId] ?? hypo.verdictNote ?? '';
    setMutatingHypoId(hypo.hypothesisId);
    try {
      await requestSessionApi(`/api/session-tracker/hypotheses/${encodeURIComponent(hypo.hypothesisId)}`, {
        method: 'PATCH',
        body: {
          date,
          finalVerdict: nextVerdict,
          verdictNote: note.trim() || undefined,
        },
      });
      await loadDay(date);
      onToast?.(
        nextVerdict ? `${hypo.hypothesisId} 已判定为「${nextVerdict}」` : `${hypo.hypothesisId} 已清除收盘判定`,
        'success'
      );
    } catch (err: unknown) {
      onToast?.(err instanceof Error ? err.message : '更新收盘判定失败', 'error');
    } finally {
      setMutatingHypoId(null);
    }
  };

  const hypotheses = data?.hypotheses || [];
  const confirmedHypotheses = useMemo(
    () => hypotheses.filter((h) => h.confirmedByUser),
    [hypotheses]
  );
  const unconfirmedHypotheses = useMemo(
    () => hypotheses.filter((h) => !h.confirmedByUser),
    [hypotheses]
  );
  const confirmedCount = confirmedHypotheses.length;
  const canHandoff = confirmedCount > 0 || hypotheses.some(h => h.updates.some(u => u.alertEvidence));
  const handoffBlock = !onHandoffDailyReview ? '当前视图未挂载日度复盘回填接收器'
    : !handoffScope || !workspaceRoot ? '请打开正式日度草稿，并填写有效的证据冻结时点'
    : date !== defaultDate ? `请先将复盘草稿日期切换到 ${date}，当前草稿为 ${defaultDate}`
    : !canHandoff ? '当日暂无已确认假设或已附预警' : '';


  // 一键确认锁定全部未确认草稿（便于盘前确认后直接带入今日复盘）
  const handleConfirmAllDrafts = async () => {
    if (unconfirmedHypotheses.length === 0) return;
    const reqDate = date;
    setMutatingHypoId('__batch_confirm__');
    try {
      for (const h of unconfirmedHypotheses) {
        await requestSessionApi(`/api/session-tracker/hypotheses/${encodeURIComponent(h.hypothesisId)}`, {
          method: 'PATCH',
          body: { date: reqDate, confirmedByUser: true },
        });
      }
      if (!mountedRef.current || activeDateRef.current !== reqDate) return;
      await loadDay(reqDate);
      if (!mountedRef.current) return;
      onToast?.(`已确认锁定 ${unconfirmedHypotheses.length} 条主假设原稿`, 'success');
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      onToast?.(err instanceof Error ? err.message : '批量确认假设失败', 'error');
    } finally {
      if (mountedRef.current) setMutatingHypoId(null);
    }
  };

  // 交接已确认假设，以及所有已附预警的逐条核对。
  const handleHandoff = async () => {
    if (handoffBlock || !handoffScope || !workspaceRoot) return;
    const reqDate = date;
    const cutoff = handoffScope !== 'live' && (!effectiveCutoffIso || Date.parse(handoffScope) < Date.parse(effectiveCutoffIso))
      ? handoffScope : effectiveCutoffIso;
    const controller = new AbortController();
    handoffRequest.current = controller;
    setHandoffLoading(true);
    try {
      const res = await requestSessionApi<{ ok: true; workspaceId: string; cutoff: string | null } & SessionHandoffPayload>(
        '/api/session-tracker/handoff-daily-review',
        {
          method: 'POST',
          body: { date: reqDate, ...(cutoff ? { cutoff } : {}) },
          signal: controller.signal,
        }
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      if (res.date !== reqDate || typeof res.workspaceId !== 'string' || workspaceKey(res.workspaceId) !== workspaceKey(workspaceRoot) ||
        (cutoff ? typeof res.cutoff !== 'string' || Date.parse(res.cutoff) !== Date.parse(cutoff) : res.cutoff !== null)) {
        onToast?.('交接返回的工作区、日期或证据截止与当前草稿不符，请刷新后重试', 'warning');
        return;
      }
      const payload: SessionHandoffPayload = {
        date: res.date,
        markdownSummary: res.markdownSummary || '',
        anchorChecks: Array.isArray(res.anchorChecks) ? res.anchorChecks : [],
        hypothesisIds: Array.isArray(res.hypothesisIds) ? res.hypothesisIds : [],
      };
      if (payload.anchorChecks.length === 0) {
        onToast?.('当前截点暂无可带入的假设或预警', 'warning');
        return;
      }
      onHandoffDailyReview?.(payload);
      void loadDay(reqDate, effectiveCutoffIso);
      onToast?.(
        `已带入 ${payload.date} 的 ${payload.anchorChecks.length} 项复核记录，请核对后决定是否落库`,
        'success'
      );
    } catch (err: unknown) {
      if (!mountedRef.current || controller.signal.aborted) return;
      onToast?.(err instanceof Error ? err.message : '带入今日复盘失败', 'error');
    } finally {
      if (mountedRef.current) setHandoffLoading(false);
    }
  };

  const fundCaliberText =
    data?.fundCaliberNote ||
    '盘中大单/主力净流仅作二级市场代理观察，ETF 资金仅反映二级成交估算，官方份额变动以盘后清算披露为准。';

  return (
    <section className="st-root" aria-label="今日分时追踪与同假设验证链">
      <style>{PANEL_STYLES}</style>

      {/* 1. 顶栏：标题 + 日期切换 + 控制 */}
      <div className="st-topbar">
        <div className="st-title-wrap">
          <h3 className="st-title">
            <Clock size={15} color="var(--navy)" />
            今日分时追踪与同假设链
          </h3>
          <ModuleHelp topic="sessionTracker" />
          <span className="st-badge st-badge-navy">盘前定假设 · 盘中只追加 · 收盘同号闭环</span>
          {drawerStats.blockedCount > 0 && (
            <span className="st-badge st-badge-crimson">
              <ShieldAlert size={11} />
              已拦截 {drawerStats.blockedCount} 条超前证据
            </span>
          )}
        </div>

        <div className="st-controls">
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--text-secondary)' }}>
            <Calendar size={13} />
            <input
              type="date"
              className="st-input mono"
              value={date}
              onChange={(e) => {
                if (e.target.value) setDate(e.target.value);
              }}
            />
          </label>
          {date !== todayISO() && (
            <button type="button" className="st-btn st-btn-sm" onClick={() => setDate(todayISO())}>
              今日
            </button>
          )}
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11.5, color: 'var(--text-secondary)' }}
            title="可选历史截点回放（HH:mm 或 ISO，按 visibleAt 忠实重现当日截点正文与已附入预警）"
          >
            <History size={11} />
            <input
              type="text"
              className="st-input mono"
              style={{ width: 92, height: 24, fontSize: 11, padding: '1px 6px' }}
              placeholder="截点 16:00"
              value={cutoffInput}
              onChange={(e) => setCutoffInput(e.target.value)}
            />
            {cutoffInput && (
              <button
                type="button"
                className="st-btn st-btn-sm"
                style={{ padding: '1px 5px' }}
                onClick={() => setCutoffInput('')}
                title="清除历史截点回放"
              >
                <X size={10} />
              </button>
            )}
          </label>
          <label
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
              fontSize: 11.5,
              color: 'var(--text-secondary)',
              cursor: 'pointer',
            }}
            title="默认纯本地零开销快报；开启后仅基于过审事实进行摘要整理"
          >
            <input type="checkbox" checked={useAi} onChange={(e) => setUseAi(e.target.checked)} />
            AI 润色
          </label>
          <button
            type="button"
            className="st-btn st-btn-sm"
            disabled={loading}
            onClick={() => void loadDay(date, effectiveCutoffIso)}
          >
            <RefreshCw size={12} className={loading ? 'st-spin' : ''} />
            刷新
          </button>
          <button
            type="button"
            className="st-btn st-btn-sm"
            onClick={() => setCollapsed((v) => !v)}
          >
            {collapsed ? '展开' : '收起'}
            {collapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="st-body">
          {error && (
            <div className="st-alert st-alert-crimson" role="alert">
              <AlertTriangle size={14} color="var(--crimson)" style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ flex: 1 }}>{error}</span>
            </div>
          )}

          {(effectiveCutoffIso || data?.cutoff) && (
            <div className="st-alert st-alert-amber" role="status">
              <History size={14} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
              <span style={{ flex: 1 }}>
                <strong>历史修订截点回放中</strong>（cutoff = <span className="mono">{data?.cutoff || effectiveCutoffIso}</span>）：按 <span className="mono">visibleAt</span> 忠实还原该时刻的假设正文与已附入预警（晚于截点的修订与盘后附入已隐藏）。
              </span>
            </div>
          )}

          {/* 2. 四时段进度条（08:30 盘前 → 09:27 竞价 → 12:30 午盘（实验性） → 15:30 收盘） */}
          <div className="st-timeline" role="list" aria-label="四时段追踪进度">
            {recipes.map((recipe) => {
              const snaps = snapshotsBySession[recipe.id] || [];
              const { snapshot, isHistorical } = getSelectedSnapshot(recipe.id);
              const isSelected = activeSession === recipe.id;
              const isRunning = runningSession === recipe.id;
              const statusInfo = snapshot ? snapshotStatusMeta(snapshot.status) : null;

              return (
                <div
                  key={recipe.id}
                  role="listitem"
                  className={`st-slot ${isSelected ? 'active' : ''}`}
                  onClick={() => setActiveSession(recipe.id)}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                      <strong style={{ fontSize: 12.5, color: 'var(--text)' }}>
                        {recipe.defaultHHMM} {recipe.name}
                      </strong>
                      {recipe.experimental && (
                        <span className="st-badge st-badge-violet" title={recipe.experimentalNote || '实验性时段'}>
                          实验性
                        </span>
                      )}
                    </div>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      截止 {recipe.cutoffHHMM}
                    </span>
                  </div>

                  {/* 状态行 */}
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                    {statusInfo ? (
                      <span className={statusInfo.badgeClass} title={snapshot?.statusReason || undefined}>
                        <span className={statusInfo.dotClass} />
                        {statusInfo.label}
                      </span>
                    ) : (
                      <span className="st-badge">
                        <span className="cockpit-dot cockpit-dot-muted" />
                        尚未运行
                      </span>
                    )}

                    {isHistorical && (
                      <span className="st-badge st-badge-amber">
                        <History size={10} />
                        历史冻结快照
                      </span>
                    )}
                  </div>

                  {/* 版本切换器 + 一键运行按钮 */}
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      marginTop: 'auto',
                      paddingTop: 4,
                      borderTop: '1px solid var(--border)',
                    }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="st-ver-row">
                      {snaps.length === 0 ? (
                        <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>无快照</span>
                      ) : (
                        snaps.map((s) => (
                          <button
                            key={s.snapshotId}
                            type="button"
                            className={`st-ver-btn ${snapshot?.version === s.version ? 'active' : ''}`}
                            title={`查看 v${s.version}（${fmtIsoTime(s.createdAt)} 生成，不可变只读）`}
                            onClick={() => {
                              setActiveSession(recipe.id);
                              setSelectedVersions((prev) => ({ ...prev, [recipe.id]: s.version }));
                            }}
                          >
                            v{s.version}
                          </button>
                        ))
                      )}
                    </div>

                    <button
                      type="button"
                      className="st-btn st-btn-sm st-btn-primary"
                      disabled={runningSession !== null}
                      onClick={() => void handleRunSession(recipe.id)}
                      title={`按截止点 ${recipe.cutoffHHMM} 运行一次${recipe.name}配方并追加新版本快照`}
                    >
                      {isRunning ? <Loader2 size={11} className="st-spin" /> : <Play size={11} />}
                      {snaps.length > 0 ? '再跑新版' : '运行'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 3. 当前焦点时段快照详情 */}
          <div className="st-section">
            <div className="st-section-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 12.5 }}>
                  {activeRecipe.defaultHHMM} {activeRecipe.name}
                  {activeRecipe.experimental ? '（实验性）' : ''} · 快照明细
                </strong>
                {activeSnapshot && (
                  <>
                    <span className="st-badge st-badge-navy mono">v{activeSnapshot.version}</span>
                    <span className={snapshotStatusMeta(activeSnapshot.status).badgeClass}>
                      {snapshotStatusMeta(activeSnapshot.status).label}
                    </span>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      生成 {fmtIsoTime(activeSnapshot.createdAt)} · 截止 {fmtIsoTime(activeSnapshot.cutoff)}
                    </span>
                  </>
                )}
              </div>

              {activeSnapInfo.isHistorical && activeSnapshot && (
                <span className="st-badge st-badge-amber">
                  <Lock size={11} />
                  历史冻结快照 · 与生成时完全一致（最新为 v{activeSnapInfo.latestVersion}）
                </span>
              )}
            </div>

            <div className="st-section-body">
              {activeRecipe.experimental && (
                <div className="st-alert">
                  <Info size={14} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    <strong>午盘（实验性）口径提示：</strong>
                    {activeRecipe.experimentalNote || fundCaliberText}
                  </span>
                </div>
              )}

              {!activeSnapshot ? (
                <div style={{ fontSize: 12, color: 'var(--text-muted)', padding: '6px 0' }}>
                  当日 {activeRecipe.defaultHHMM} {activeRecipe.name}尚未生成快照。点击上方卡片中的「运行」按钮即可按防前视截止点生成不可变快照。
                </div>
              ) : (
                <>
                  {activeSnapshot.statusReason && (
                    <div className={`st-alert ${activeSnapshot.status === 'not_ready' ? 'st-alert-crimson' : ''}`}>
                      <AlertTriangle
                        size={14}
                        color={activeSnapshot.status === 'not_ready' ? 'var(--crimson)' : 'var(--amber)'}
                        style={{ flexShrink: 0, marginTop: 2 }}
                      />
                      <span>{activeSnapshot.statusReason}</span>
                    </div>
                  )}

                  {activeSnapshot.stepResults.length > 0 && (
                    <div className="st-steps-grid">
                      {activeSnapshot.stepResults.map((step) => {
                        const stMeta = stepStatusMeta(step.status);
                        return (
                          <div key={step.stepId} className="st-step-card">
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                              <strong style={{ fontSize: 12, color: 'var(--text)' }}>
                                {step.stepName}
                                <span style={{ fontSize: 10.5, fontWeight: 500, color: 'var(--text-muted)', marginLeft: 5 }}>
                                  {step.required ? '核心' : '可选'}
                                </span>
                              </strong>
                              <span className={stMeta.badgeClass}>{stMeta.label}</span>
                            </div>
                            <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                              {step.summary || '—'}
                            </div>
                            {step.reason && (
                              <div style={{ fontSize: 11, color: step.status === 'blocked_future' ? 'var(--crimson)' : 'var(--amber)' }}>
                                说明：{step.reason}
                              </div>
                            )}
                            {(step.source || step.asOf) && (
                              <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                {[step.source, step.asOf ? `时点 ${fmtIsoTime(step.asOf)}` : null].filter(Boolean).join(' · ')}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {activeSnapshot.linkedHypothesisIds.length > 0 && (
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap', fontSize: 11.5 }}>
                      <span style={{ color: 'var(--text-muted)' }}>关联假设链：</span>
                      {activeSnapshot.linkedHypothesisIds.map((hid) => (
                        <span key={hid} className="st-badge st-badge-navy mono">
                          {hid}
                        </span>
                      ))}
                    </div>
                  )}

                  {activeSnapshot.summaryMarkdown && (
                    <pre className="st-summary-pre">{activeSnapshot.summaryMarkdown}</pre>
                  )}
                </>
              )}
            </div>
          </div>

          {/* 4. 当日主假设卡列表（1–3 条）+ 新建/微调锁定表单 + 一键带入今日复盘 */}
          <div className="st-section">
            <div className="st-section-head">
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <strong style={{ fontSize: 13, display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  <Target size={14} color="var(--navy)" />
                  当日主假设追踪链（{hypotheses.length}/3）
                </strong>
                <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                  同一假设编号贯穿四时段 · 盘中只追加观察不改原稿
                </span>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <span
                  className={`st-badge ${
                    confirmedCount > 0
                      ? 'st-badge-emerald'
                      : hypotheses.length > 0
                      ? 'st-badge-amber'
                      : ''
                  }`}
                >
                  已确认 {confirmedCount}/{hypotheses.length} 条
                </span>
                {unconfirmedHypotheses.length > 0 && confirmedCount === 0 && (
                  <button
                    type="button"
                    className="st-btn st-btn-sm"
                    disabled={mutatingHypoId !== null}
                    onClick={() => void handleConfirmAllDrafts()}
                    title="确认并锁定当前盘前假设草稿，之后可一键带入今日复盘"
                  >
                    <Lock size={11} />
                    确认全部草稿 ({unconfirmedHypotheses.length})
                  </button>
                )}
                <button
                  type="button"
                  className="st-btn st-btn-sm"
                  disabled={hypotheses.length >= 3 && !formOpen}
                  title={hypotheses.length >= 3 ? '每日最多聚焦 3 条主假设，避免分散追踪' : '新建一条四句式主假设'}
                  onClick={() => (formOpen ? setFormOpen(false) : openCreateForm())}
                >
                  {formOpen ? <X size={12} /> : <Plus size={12} />}
                  {formOpen ? '取消编辑' : '新建主假设'}
                </button>
                <button
                  type="button"
                  className="st-btn st-btn-sm st-btn-teal"
                  disabled={handoffLoading || !!handoffBlock}
                  title={handoffBlock || '将已确认假设与已附预警的逐条收盘核对带入复盘草稿'}
                  onClick={() => void handleHandoff()}
                >
                  {handoffLoading ? <Loader2 size={12} className="st-spin" /> : <ClipboardCheck size={12} />}
                  一键带入今日复盘
                  <ArrowRight size={11} />
                </button>
              </div>
            </div>

            <div className="st-section-body">
              {hypotheses.length > 0 && !canHandoff && (
                <div className="st-alert" role="status">
                  <Unlock size={14} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>
                    当前有 {unconfirmedHypotheses.length} 条待确认假设草稿、已确认 0 条。
                    <strong>请先在盘前确认至少 1 条假设</strong>（点击卡片「确认锁定」或上方「确认全部草稿」），再使用「一键带入今日复盘」。
                  </span>
                </div>
              )}
              {/* 新建 / 微调锁定表单（严格四句式） */}
              {formOpen && (
                <form className="st-form-box" onSubmit={(e) => void handleSubmitHypothesis(e)}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                    <strong style={{ fontSize: 12.5, color: 'var(--navy)' }}>
                      {formDraft.editingId ? `微调假设原稿：${formDraft.editingId}` : '新建当日主假设（四句式结构）'}
                    </strong>
                    <span className="st-badge">客观事实与研究观点严格分层</span>
                  </div>

                  <div className="st-form-grid">
                    <div className="st-field">
                      <label className="st-field-label">① 事实与出处 *</label>
                      <textarea
                        className="st-textarea"
                        placeholder="填写隔夜/盘前可复核的客观事实（如指数涨跌、公告数据、宏观数值）..."
                        value={formDraft.fact}
                        onChange={(e) => setFormDraft((p) => ({ ...p, fact: e.target.value }))}
                      />
                      <input
                        className="st-input"
                        placeholder="出处与时点（如 隔夜美股收盘 / 公司公告 08:10）"
                        value={formDraft.source}
                        onChange={(e) => setFormDraft((p) => ({ ...p, source: e.target.value }))}
                      />
                    </div>

                    <div className="st-field">
                      <label className="st-field-label">
                        ② 含义 * <span className="st-badge st-badge-amber">研究观点</span>
                      </label>
                      <textarea
                        className="st-textarea"
                        placeholder="写明基于上述事实的研究推断与含义（显式作为研究观点，非买卖指令）..."
                        value={formDraft.implication}
                        onChange={(e) => setFormDraft((p) => ({ ...p, implication: e.target.value }))}
                      />
                      <input
                        className="st-input"
                        placeholder="观察基准（如 沪深300 / 科创50 / 创业板指）"
                        value={formDraft.benchmark}
                        onChange={(e) => setFormDraft((p) => ({ ...p, benchmark: e.target.value }))}
                      />
                    </div>

                    <div className="st-field">
                      <label className="st-field-label">③ A 股传导与对比篮子 *</label>
                      <textarea
                        className="st-textarea"
                        placeholder="说明对 A 股细分方向/产业链的传导路径与强弱对照逻辑..."
                        value={formDraft.aShareTransmission}
                        onChange={(e) => setFormDraft((p) => ({ ...p, aShareTransmission: e.target.value }))}
                      />
                      <input
                        className="st-input"
                        placeholder="预设对比篮子（逗号分隔，如 光模块, 半导体设备, 算力电源）"
                        value={formDraft.compareBasketText}
                        onChange={(e) => setFormDraft((p) => ({ ...p, compareBasketText: e.target.value }))}
                      />
                    </div>

                    <div className="st-field">
                      <label className="st-field-label">④ 反证条件与期限 *</label>
                      <textarea
                        className="st-textarea"
                        placeholder="明确什么盘面/数据表现会直接证伪本假设（例如：竞价低开且半日跑输基准 >1.5%）..."
                        value={formDraft.falsifyCondition}
                        onChange={(e) => setFormDraft((p) => ({ ...p, falsifyCondition: e.target.value }))}
                      />
                      <input
                        className="st-input"
                        placeholder="验证期限（如 当日收盘前 / 连续2个交易日）"
                        value={formDraft.expiryNote}
                        onChange={(e) => setFormDraft((p) => ({ ...p, expiryNote: e.target.value }))}
                      />
                    </div>
                  </div>

                  {formError && <div style={{ fontSize: 12, color: 'var(--crimson)' }}>{formError}</div>}

                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
                    <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
                      <input
                        type="checkbox"
                        checked={formDraft.confirmedByUser}
                        onChange={(e) => setFormDraft((p) => ({ ...p, confirmedByUser: e.target.checked }))}
                      />
                      人工确认并锁定原稿（盘中只增不改追加观察）
                    </label>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <button type="button" className="st-btn st-btn-sm" onClick={() => setFormOpen(false)}>
                        取消
                      </button>
                      <button type="submit" className="st-btn st-btn-sm st-btn-primary" disabled={submittingForm}>
                        {submittingForm && <Loader2 size={11} className="st-spin" />}
                        {formDraft.editingId ? '保存修改' : '创建假设卡'}
                      </button>
                    </div>
                  </div>
                </form>
              )}

              {/* 假设卡列表 */}
              {loading && !data ? (
                <div style={{ padding: '20px 10px', textAlign: 'center', color: 'var(--text-muted)' }}>
                  <Loader2 size={15} className="st-spin" style={{ verticalAlign: 'middle', marginRight: 6 }} />
                  正在加载当日假设追踪链…
                </div>
              ) : hypotheses.length === 0 ? (
                <div style={{ padding: '16px 8px', textAlign: 'center', color: 'var(--text-muted)', fontSize: 12 }}>
                  当日暂无主假设卡。可先运行「08:30 盘前」自动起草，或点击右上角「新建主假设」手动录入四句式假设。
                </div>
              ) : (
                <div className="st-hypo-list">
                  {hypotheses.map((hypo) => {
                    const busy = mutatingHypoId === hypo.hypothesisId;
                    const noteVal = verdictNotes[hypo.hypothesisId] ?? hypo.verdictNote ?? '';
                    const isAppending = appendTargetId === hypo.hypothesisId;

                    return (
                      <article key={hypo.hypothesisId} className="st-hypo-card">
                        {/* 假设头栏 */}
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                            <span className="st-badge st-badge-navy mono">{hypo.hypothesisId}</span>
                            <span className="st-badge">{SESSION_LABELS[hypo.createdInSession]}起草</span>
                            {(hypo.visibleAt || hypo.createdAt) && (
                              <span
                                className="st-badge mono"
                                title="该版本正文在截点回放时的可见时间 visibleAt"
                              >
                                <Clock size={10} /> 可见 {fmtIsoTime(hypo.visibleAt || hypo.createdAt)}
                              </span>
                            )}
                            {hypo.replayedFromRevision && (
                              <span className="st-badge st-badge-amber">
                                <History size={10} /> 历史修订版本回放
                              </span>
                            )}
                            {hypo.confirmedByUser ? (
                              <span className="st-badge st-badge-emerald" title={hypo.lockedAt ? `锁定于 ${fmtIsoTime(hypo.lockedAt)}` : undefined}>
                                <Lock size={10} />
                                原稿已锁定
                              </span>
                            ) : (
                              <span className="st-badge st-badge-amber">
                                <Unlock size={10} />
                                待人工确认
                              </span>
                            )}
                            {hypo.finalVerdict && (
                              <span className={verdictBadgeClass(hypo.finalVerdict)}>
                                收盘判定：{hypo.finalVerdict}
                              </span>
                            )}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            {!hypo.confirmedByUser && (
                              <>
                                <button
                                  type="button"
                                  className="st-btn st-btn-sm"
                                  disabled={busy}
                                  onClick={() => openEditForm(hypo)}
                                >
                                  微调原稿
                                </button>
                                <button
                                  type="button"
                                  className="st-btn st-btn-sm st-btn-primary"
                                  disabled={busy}
                                  onClick={() => void handleLockHypothesis(hypo)}
                                >
                                  <Lock size={11} />
                                  确认锁定
                                </button>
                              </>
                            )}
                            <button
                              type="button"
                              className="st-btn st-btn-sm"
                              disabled={busy}
                              onClick={() => {
                                if (isAppending) {
                                  setAppendTargetId(null);
                                } else {
                                  setAppendTargetId(hypo.hypothesisId);
                                  setAppendSessionId(activeSession === 'pre_market' ? 'auction' : activeSession);
                                  setAppendObs('');
                                  setAppendEvidenceNote('');
                                }
                              }}
                            >
                              <Plus size={11} />
                              追加观察
                            </button>
                          </div>
                        </div>

                        {/* 严格四句式分栏 */}
                        <div className="st-four-grid">
                          <div className="st-clause">
                            <div className="st-clause-label">
                              <span>① 事实与出处</span>
                              {hypo.source && (
                                <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>出处：{hypo.source}</span>
                              )}
                            </div>
                            <div className="st-clause-text">{hypo.fact}</div>
                          </div>

                          <div className="st-clause">
                            <div className="st-clause-label">
                              <span>② 含义</span>
                              <span className="st-badge st-badge-amber">研究观点</span>
                            </div>
                            <div className="st-clause-text">{hypo.implication}</div>
                          </div>

                          <div className="st-clause">
                            <div className="st-clause-label">
                              <span>③ A 股传导与对比篮子</span>
                              {hypo.benchmark && <span className="st-badge">基准：{hypo.benchmark}</span>}
                            </div>
                            <div className="st-clause-text">{hypo.aShareTransmission}</div>
                            {hypo.compareBasket.length > 0 && (
                              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 }}>
                                {hypo.compareBasket.map((item) => (
                                  <span key={item} className="st-badge st-badge-teal">
                                    {item}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>

                          <div className="st-clause">
                            <div className="st-clause-label">
                              <span>④ 反证条件与期限</span>
                              {hypo.expiryNote && (
                                <span style={{ fontWeight: 500, color: 'var(--text-muted)' }}>期限：{hypo.expiryNote}</span>
                              )}
                            </div>
                            <div className="st-clause-text">{hypo.falsifyCondition}</div>
                          </div>
                        </div>

                        {/* 各时段只增不改观察追加时间线 */}
                        <div className="st-updates">
                          <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)' }}>
                            分时观察追加记录（{hypo.updates.length} 条 · 只增不改）
                          </div>

                          {hypo.updates.length === 0 ? (
                            <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                              尚未追加竞价/午盘/收盘盘面观察。
                            </div>
                          ) : (
                            hypo.updates.map((u) => {
                              const ev = u.alertEvidence || null;
                              const isMatrixSource = ev && (ev.source === 'live' || ev.source === 'post_close');
                              const condTxt = ev ? formatAlertConditionSummary(ev) : '';
                              const closePx = u.closeReview?.price ?? u.closePrice ?? ev?.closePrice ?? null;
                              const closeNote = u.closeReview
                                ? `${u.closeReview.note}（${u.closeReview.date} · ${u.closeReview.source}）`
                                : u.closeComparisonNote ?? ev?.closeComparisonNote ?? null;
                              const triggerPx = ev?.triggerPrice ?? null;
                              const triggerPct = ev?.triggerPct ?? null;
                              const closeDiffPct =
                                closePx != null &&
                                Number.isFinite(closePx) &&
                                triggerPx != null &&
                                Number.isFinite(triggerPx) &&
                                triggerPx > 0
                                  ? ((closePx - triggerPx) / triggerPx) * 100
                                  : null;
                              const noteText = u.userJudgmentNote || ev?.userJudgmentNote || null;
                              return (
                                <div key={u.updateId} className="st-update-item" style={{ flexDirection: 'column', gap: 6 }}>
                                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 8, width: '100%' }}>
                                    <span className="st-badge st-badge-navy" style={{ flexShrink: 0 }}>
                                      {SESSION_LABELS[u.sessionId] || u.sessionId}
                                      {u.snapshotVersion != null ? ` v${u.snapshotVersion}` : ''}
                                    </span>
                                    <div style={{ flex: 1, minWidth: 0 }}>
                                      {ev && (
                                        <div
                                          style={{
                                            padding: '7px 9px',
                                            marginBottom: 5,
                                            borderRadius: 6,
                                            border: `1px solid ${
                                              isMatrixSource
                                                ? 'color-mix(in srgb, var(--navy) 28%, var(--border))'
                                                : 'color-mix(in srgb, var(--amber) 40%, var(--border))'
                                            }`,
                                            background: 'var(--bg-elev)',
                                            display: 'flex',
                                            flexDirection: 'column',
                                            gap: 4,
                                          }}
                                        >
                                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
                                            <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                                              <Bell size={12} color={isMatrixSource ? 'var(--navy)' : 'var(--amber)'} />
                                              <strong style={{ fontSize: 12, color: 'var(--text)' }}>
                                                {ev.name}
                                              </strong>
                                              <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                                                {ev.code || ev.secid}
                                              </span>
                                              <span className="st-badge st-badge-amber">{ev.signalLabel}</span>
                                              <span className={`st-badge ${isMatrixSource ? 'st-badge-navy' : 'st-badge-teal'}`}>
                                                {formatAlertSourceLabel(ev.source)}
                                              </span>
                                            </div>
                                            <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                                              {ev.alertId}
                                            </span>
                                          </div>

                                          <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11, color: 'var(--text-secondary)' }}>
                                            {condTxt && (
                                              <span>
                                                规则条件：<b style={{ color: 'var(--text)' }}>{condTxt}</b>
                                              </span>
                                            )}
                                            <span>
                                              触发价：
                                              <b style={{ color: 'var(--text)' }}>
                                                {triggerPx != null && Number.isFinite(triggerPx) ? alertPriceFormat.format(triggerPx) : '—'}
                                              </b>
                                              {triggerPct != null && Number.isFinite(triggerPct) && (
                                                <b
                                                  style={{
                                                    marginLeft: 4,
                                                    color: triggerPct >= 0 ? 'var(--crimson)' : 'var(--emerald)',
                                                  }}
                                                >
                                                  ({triggerPct >= 0 ? '+' : ''}
                                                  {triggerPct.toFixed(2)}%)
                                                </b>
                                              )}
                                            </span>
                                            <span>
                                              收盘对照：
                                              {closePx != null && Number.isFinite(closePx) ? (
                                                <b style={{ color: 'var(--text)' }}>
                                                  {alertPriceFormat.format(closePx)}
                                                  {closeDiffPct != null
                                                    ? `（较触发价 ${closeDiffPct >= 0 ? '+' : ''}${closeDiffPct.toFixed(2)}%）`
                                                    : ''}
                                                </b>
                                              ) : (
                                                <span style={{ color: 'var(--text-muted)' }}>收盘价待补</span>
                                              )}
                                              {closeNote && <span> · {closeNote}</span>}
                                            </span>
                                          </div>

                                          {/* 四时间戳严格分离展示 */}
                                          <div
                                            className="mono"
                                            style={{
                                              display: 'flex',
                                              flexWrap: 'wrap',
                                              gap: '4px 10px',
                                              fontSize: 10.5,
                                              color: 'var(--text-muted)',
                                              paddingTop: 3,
                                              borderTop: '1px dashed var(--border)',
                                            }}
                                          >
                                            <span>行情 barTime: <b style={{ color: 'var(--text-secondary)' }}>{ev.barTime || '—'}</b></span>
                                            <span>触发 triggeredAt: <b style={{ color: 'var(--text-secondary)' }}>{fmtIsoTime(ev.triggeredAt)}</b></span>
                                            <span>附入 recordedAt: <b style={{ color: 'var(--text-secondary)' }}>{fmtIsoTime(ev.recordedAt || ev.attachedAt || u.recordedAt)}</b></span>
                                            <span>可见 visibleAt: <b style={{ color: 'var(--text-secondary)' }}>{fmtIsoTime(u.visibleAt || ev.visibleAt || u.recordedAt)}</b></span>
                                          </div>

                                          {noteText && (
                                            <div style={{ fontSize: 11.5, color: 'var(--text)', paddingTop: 2 }}>
                                              <span style={{ color: 'var(--text-muted)', fontWeight: 600 }}>人工附注：</span>
                                              {noteText}
                                            </div>
                                          )}
                                        </div>
                                      )}

                                      {u.observation && (
                                        <div style={{ color: 'var(--text)', overflowWrap: 'anywhere' }}>{u.observation}</div>
                                      )}
                                      <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', marginTop: 2 }}>
                                        记录于 {fmtIsoTime(u.recordedAt)}
                                        {u.visibleAt ? ` · 可见于 ${fmtIsoTime(u.visibleAt)}` : ''}
                                        {u.evidenceNote ? ` · 证据：${u.evidenceNote}` : ''}
                                      </div>
                                    </div>
                                  </div>
                                </div>
                              );
                            })
                          )}

                          {Array.isArray(hypo.revisions) && hypo.revisions.length > 0 && (
                            <details style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                                历史修订留痕（{hypo.revisions.length} 个历史版本 · 支持次日截点重演）
                              </summary>
                              <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4, paddingLeft: 8, borderLeft: '2px solid var(--border)' }}>
                                {hypo.revisions.map((rev, rIdx) => (
                                  <div key={rIdx} className="mono" style={{ fontSize: 10.5 }}>
                                    <div>
                                      v{rIdx + 1} · 可见 visibleAt={fmtIsoTime(rev.visibleAt || rev.recordedAt)} · 记录于 {fmtIsoTime(rev.recordedAt)}
                                      {rev.finalVerdict ? ` · 判定=${rev.finalVerdict}` : ''}
                                    </div>
                                    {rev.fact && <div style={{ color: 'var(--text-secondary)' }}>事实：{rev.fact}</div>}
                                    {rev.implication && <div style={{ color: 'var(--text-secondary)' }}>含义：{rev.implication}</div>}
                                  </div>
                                ))}
                              </div>
                            </details>
                          )}

                          {isAppending && (
                            <div
                              style={{
                                display: 'flex',
                                flexDirection: 'column',
                                gap: 6,
                                padding: 9,
                                border: '1px solid var(--border-strong)',
                                borderRadius: 'var(--radius-xs)',
                                background: 'var(--bg)',
                              }}
                            >
                              <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                                <select
                                  className="st-select"
                                  value={appendSessionId}
                                  onChange={(e) => setAppendSessionId(e.target.value as SessionId)}
                                >
                                  {SESSION_ORDER.map((sid) => (
                                    <option key={sid} value={sid}>
                                      {SESSION_LABELS[sid]}
                                    </option>
                                  ))}
                                </select>
                                <input
                                  className="st-input"
                                  style={{ flex: 1, minWidth: 180 }}
                                  placeholder="可选：证据来源或时点备注（如 11:30 板块涨跌幅对照）"
                                  value={appendEvidenceNote}
                                  onChange={(e) => setAppendEvidenceNote(e.target.value)}
                                />
                              </div>
                              <textarea
                                className="st-textarea"
                                placeholder="填写截至当前时段的客观盘面观察（仅追加，不改写原始假设条件）..."
                                value={appendObs}
                                onChange={(e) => setAppendObs(e.target.value)}
                              />
                              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
                                <button
                                  type="button"
                                  className="st-btn st-btn-sm"
                                  onClick={() => setAppendTargetId(null)}
                                >
                                  取消
                                </button>
                                <button
                                  type="button"
                                  className="st-btn st-btn-sm st-btn-primary"
                                  disabled={busy || !appendObs.trim()}
                                  onClick={() => void handleAppendObservation(hypo.hypothesisId)}
                                >
                                  {busy && <Loader2 size={11} className="st-spin" />}
                                  追加记录
                                </button>
                              </div>
                            </div>
                          )}
                        </div>

                        {/* 收盘四类判定切换条 */}
                        <div className="st-verdict-bar">
                          <div className="st-verdict-group" role="group" aria-label={`${hypo.hypothesisId} 收盘四类判定`}>
                            <span style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-secondary)', marginRight: 2 }}>
                              收盘判定：
                            </span>
                            {VERDICT_OPTIONS.map((v) => {
                              const active = hypo.finalVerdict === v;
                              return (
                                <button
                                  key={v}
                                  type="button"
                                  disabled={busy}
                                  className={`st-verdict-btn ${active ? verdictBtnActiveClass(v) : ''}`}
                                  onClick={() => void handleSetVerdict(hypo, v)}
                                >
                                  {v}
                                </button>
                              );
                            })}
                          </div>

                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flex: '1 1 220px', maxWidth: 380 }}>
                            <input
                              className="st-input"
                              style={{ flex: 1 }}
                              placeholder="可选：收盘判定一句复盘说明"
                              value={noteVal}
                              onChange={(e) =>
                                setVerdictNotes((prev) => ({ ...prev, [hypo.hypothesisId]: e.target.value }))
                              }
                            />
                            {hypo.finalVerdict && noteVal !== (hypo.verdictNote || '') && (
                              <button
                                type="button"
                                className="st-btn st-btn-sm"
                                disabled={busy}
                                onClick={async () => {
                                  setMutatingHypoId(hypo.hypothesisId);
                                  try {
                                    await requestSessionApi(
                                      `/api/session-tracker/hypotheses/${encodeURIComponent(hypo.hypothesisId)}`,
                                      {
                                        method: 'PATCH',
                                        body: {
                                          date,
                                          finalVerdict: hypo.finalVerdict,
                                          verdictNote: noteVal.trim(),
                                        },
                                      }
                                    );
                                    await loadDay(date);
                                    onToast?.('已更新收盘判定说明', 'success');
                                  } catch (err: unknown) {
                                    onToast?.(err instanceof Error ? err.message : '保存判定说明失败', 'error');
                                  } finally {
                                    setMutatingHypoId(null);
                                  }
                                }}
                              >
                                保存说明
                              </button>
                            )}
                          </div>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* 5. 可折叠防前视证据与缺口抽屉 */}
          <div className="st-section">
            <button
              type="button"
              className="st-drawer-toggle"
              aria-expanded={drawerOpen}
              onClick={() => setDrawerOpen((v) => !v)}
            >
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <ShieldCheck size={14} color="var(--teal)" />
                <span>防前视证据闸门、缺口与代理资金口径抽屉</span>
                <span className="st-badge">{drawerStats.scopeLabel}</span>
                <span className="st-badge st-badge-emerald">过审 {drawerStats.passedCount} 条</span>
                <span
                  className={`st-badge ${drawerStats.blockedCount > 0 ? 'st-badge-crimson' : ''}`}
                >
                  拦截超前 {drawerStats.blockedCount} 条
                </span>
                <span
                  className={`st-badge ${drawerStats.missingSteps.length > 0 ? 'st-badge-amber' : ''}`}
                >
                  缺口/跳过 {drawerStats.missingSteps.length} 项
                </span>
              </span>
              {drawerOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
            </button>

            {drawerOpen && (
              <div className="st-section-body" style={{ borderTop: '1px solid var(--border)' }}>
                {/* 代理资金口径醒目提示 */}
                <div className="st-alert">
                  <Sparkles size={14} color="var(--amber)" style={{ flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong style={{ color: 'var(--amber)' }}>资金口径提示：</strong>
                    {fundCaliberText}
                  </div>
                </div>

                {/* 被拦截的超前证据列表 */}
                <div>
                  <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', marginBottom: 5 }}>
                    拦截的超前证据明细（{drawerStats.blockedItems.length} 条）
                  </div>
                  {drawerStats.blockedItems.length === 0 ? (
                    <div style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <CheckCircle2 size={13} color="var(--emerald)" />
                      未检测到晚于截止时点的超前证据。
                    </div>
                  ) : (
                    <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 'var(--radius-xs)' }}>
                      <table className="data-table" style={{ width: '100%', fontSize: 12 }}>
                        <thead>
                          <tr>
                            <th>编号</th>
                            <th>指标/证据项</th>
                            <th>可得时间</th>
                            <th>时段截止点</th>
                            <th>拦截原因</th>
                          </tr>
                        </thead>
                        <tbody>
                          {drawerStats.blockedItems.map((item, idx) => (
                            <tr key={`${item.id}-${idx}`}>
                              <td className="mono">{item.id}</td>
                              <td>{item.metric}</td>
                              <td className="mono" style={{ color: 'var(--crimson)' }}>
                                {fmtIsoTime(item.availableAt)}
                              </td>
                              <td className="mono">{fmtIsoTime(item.cutoff)}</td>
                              <td style={{ color: 'var(--crimson)' }}>{item.reason}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>

                {/* 缺口与核验错误 */}
                {(drawerStats.missingSteps.length > 0 || drawerStats.errors.length > 0) && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
                    <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>步骤缺口与核验记录</div>
                    {drawerStats.missingSteps.map((st, idx) => (
                      <div key={`ms-${st.stepId}-${idx}`} style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        <span className={stepStatusMeta(st.status).badgeClass} style={{ marginRight: 6 }}>
                          {stepStatusMeta(st.status).label}
                        </span>
                        <strong>{st.stepName}</strong>
                        {st.reason ? `：${st.reason}` : st.summary ? `：${st.summary}` : ''}
                      </div>
                    ))}
                    {drawerStats.errors.map((errMsg, idx) => (
                      <div key={`err-${idx}`} style={{ fontSize: 11.5, color: 'var(--crimson)' }}>
                        • {errMsg}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
};

export default SessionTrackerPanel;
