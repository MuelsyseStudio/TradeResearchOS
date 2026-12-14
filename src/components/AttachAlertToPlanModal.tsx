import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  ClipboardPlus,
  Clock,
  Loader2,
  Plus,
  X,
} from 'lucide-react';
import {
  attachAlertToHypothesis,
  attachAlertToSessionTracker,
  formatAlertConditionSummary,
  formatAlertSourceLabel,
} from '../services/phase1-client';
import type { AttachAlertResponse, AttachedAlertEvidence } from '../types/phase1-evidence';

interface DayHypothesisLite {
  hypothesisId: string;
  date: string;
  createdInSession?: string;
  confirmedByUser?: boolean;
  fact: string;
  implication?: string;
  falsifyCondition?: string;
  updates?: Array<{
    updateId?: string;
    alertEvidence?: { alertId?: string | null } | null;
  }>;
}

export interface AttachAlertToPlanModalProps {
  open: boolean;
  alert: AttachedAlertEvidence | null;
  defaultDate?: string;
  onClose: () => void;
  onAttached?: (res: AttachAlertResponse, alert: AttachedAlertEvidence) => void;
  onToast?: (msg: string, level?: 'success' | 'error' | 'warning' | 'info') => void;
}

function shanghaiTodayISO(): string {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function formatShortTime(ts: string | null | undefined): string {
  if (!ts) return '—';
  const s = String(ts).trim();
  if (s.includes('T') && s.length >= 19) return `${s.slice(0, 10)} ${s.slice(11, 19)}`;
  return s;
}

function buildDefaultAlertFact(alert: AttachedAlertEvidence): string {
  const cond = formatAlertConditionSummary(alert);
  const pxTxt = alert.triggerPrice != null && Number.isFinite(alert.triggerPrice) ? `${alert.triggerPrice}` : '—';
  const pctTxt =
    alert.triggerPct != null && Number.isFinite(alert.triggerPct)
      ? `${alert.triggerPct >= 0 ? '+' : ''}${alert.triggerPct.toFixed(2)}%`
      : '';
  const timeTxt = alert.barTime || formatShortTime(alert.triggeredAt);
  return `${alert.name} (${alert.code || alert.secid}) 于 ${timeTxt} 触发「${alert.signalLabel}」${
    cond ? `（${cond}）` : ''
  }，触发价 ${pxTxt}${pctTxt ? ` (${pctTxt})` : ''}`;
}

export const AttachAlertToPlanModal: React.FC<AttachAlertToPlanModalProps> = ({
  open,
  alert,
  defaultDate,
  onClose,
  onAttached,
  onToast,
}) => {
  const [date, setDate] = useState<string>(() => defaultDate || shanghaiTodayISO());
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [hypotheses, setHypotheses] = useState<DayHypothesisLite[]>([]);

  const [mode, setMode] = useState<'existing' | 'create'>('existing');
  const [selectedHypothesisId, setSelectedHypothesisId] = useState<string>('');
  const [userJudgmentNote, setUserJudgmentNote] = useState<string>('');

  // New hypothesis fields when creating on-the-fly
  const [fact, setFact] = useState<string>('');
  const [source, setSource] = useState<string>('');
  const [implication, setImplication] = useState<string>('');
  const [aShareTransmission, setAShareTransmission] = useState<string>('');
  const [falsifyCondition, setFalsifyCondition] = useState<string>('');

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [resultFeedback, setResultFeedback] = useState<{
    deduplicated: boolean;
    hypothesisId: string;
    created: boolean;
  } | null>(null);

  const loadDayHypotheses = useCallback(async (targetDate: string, signal?: AbortSignal) => {
    setLoading(true);
    setLoadError(null);
    try {
      const resp = await fetch(`/api/session-tracker/day?date=${encodeURIComponent(targetDate)}`, {
        headers: { 'X-SRW-Client': 'workbench' },
        signal,
      });
      const payload = await resp.json().catch(() => null);
      if (!resp.ok || !payload || payload.ok !== true) {
        throw new Error(payload?.error || `读取当日预案失败 (${resp.status})`);
      }
      const list: DayHypothesisLite[] = Array.isArray(payload.hypotheses) ? payload.hypotheses : [];
      setHypotheses(list);
      if (list.length > 0) {
        setSelectedHypothesisId((prev) =>
          prev && list.some((h) => h.hypothesisId === prev) ? prev : list[0].hypothesisId
        );
        setMode('existing');
      } else {
        setSelectedHypothesisId('');
        setMode('create');
      }
    } catch (err: unknown) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setLoadError(err instanceof Error ? err.message : '无法加载当日分时预案');
      setHypotheses([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open || !alert) return;
    const targetDate = defaultDate || shanghaiTodayISO();
    setDate(targetDate);
    setUserJudgmentNote('');
    setFact(buildDefaultAlertFact(alert));
    setSource(`${formatAlertSourceLabel(alert.source)} (${alert.alertId})`);
    setImplication('');
    setAShareTransmission(`${alert.name} (${alert.code || alert.secid})`);
    setFalsifyCondition('');
    setSubmitError(null);
    setResultFeedback(null);

    const controller = new AbortController();
    void loadDayHypotheses(targetDate, controller.signal);
    return () => controller.abort();
  }, [open, alert, defaultDate, loadDayHypotheses]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const alreadyAttachedMap = useMemo(() => {
    const map = new Map<string, boolean>();
    if (!alert) return map;
    for (const h of hypotheses) {
      const hit = (h.updates || []).some((u) => u?.alertEvidence?.alertId === alert.alertId);
      if (hit) map.set(h.hypothesisId, true);
    }
    return map;
  }, [hypotheses, alert]);

  if (!open || !alert) return null;

  const conditionText = formatAlertConditionSummary(alert);
  const dailyCapReached = hypotheses.length >= 3;
  const selectedAlreadyAttached = mode === 'existing' && Boolean(selectedHypothesisId && alreadyAttachedMap.get(selectedHypothesisId));

  const canSubmit =
    !submitting &&
    !loading &&
    (mode === 'existing'
      ? Boolean(selectedHypothesisId)
      : !dailyCapReached &&
        fact.trim().length > 0 &&
        implication.trim().length > 0 &&
        aShareTransmission.trim().length > 0 &&
        falsifyCondition.trim().length > 0);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSubmit || !alert) return;
    setSubmitting(true);
    setSubmitError(null);
    try {
      let res: AttachAlertResponse;
      if (mode === 'existing') {
        res = await attachAlertToHypothesis(selectedHypothesisId, {
          date,
          alertEvidence: alert,
          userJudgmentNote: userJudgmentNote.trim() || undefined,
        });
      } else {
        res = await attachAlertToSessionTracker({
          createNew: true,
          date,
          fact: fact.trim(),
          source: source.trim() || formatAlertSourceLabel(alert.source),
          implication: implication.trim(),
          aShareTransmission: aShareTransmission.trim(),
          falsifyCondition: falsifyCondition.trim(),
          alertEvidence: alert,
          userJudgmentNote: userJudgmentNote.trim() || undefined,
        });
      }

      const resolvedHypoId =
        res.hypothesisId ||
        (res.hypothesis && typeof res.hypothesis.hypothesisId === 'string'
          ? res.hypothesis.hypothesisId
          : selectedHypothesisId || '新预案');
      const deduplicated = Boolean(res.deduplicated);
      const created = Boolean(res.created || mode === 'create');
      setResultFeedback({ deduplicated, hypothesisId: resolvedHypoId, created });

      try {
        window.dispatchEvent(
          new CustomEvent('srw:session-tracker-updated', {
            detail: { date, hypothesisId: resolvedHypoId, alertId: alert.alertId },
          })
        );
      } catch {
        // ignore custom event failures
      }

      onAttached?.(res, alert);
      if (deduplicated) {
        onToast?.(`该预警 (${alert.alertId}) 已在预案 ${resolvedHypoId} 中（幂等去重，未重复写入）`, 'info');
      } else if (created) {
        onToast?.(`已就地新建今日预案 ${resolvedHypoId} 并附上预警证据（附入时刻按当前真实时钟记账）`, 'success');
      } else {
        onToast?.(`已将预警 (${alert.name} · ${alert.signalLabel}) 附入预案 ${resolvedHypoId}`, 'success');
      }
      onClose();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '附入今日预案失败';
      setSubmitError(msg);
      onToast?.(msg, 'error');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      style={{ zIndex: 1600 }}
      onClick={(e) => {
        e.stopPropagation();
        onClose();
      }}
    >
      <div
        className="modal-box"
        role="dialog"
        aria-modal="true"
        aria-label="将盘中预警附到今日预案"
        style={{ maxWidth: 600, width: 'min(94vw, 600px)' }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <ClipboardPlus size={15} color="var(--navy)" />
            <strong style={{ fontSize: 14.5 }}>将预警事实附到今日分时预案 (SessionTracker)</strong>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">
            <X size={14} />
          </button>
        </div>

        <form onSubmit={handleSubmit}>
          <div
            className="modal-body"
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: 11,
              maxHeight: '72vh',
              overflowY: 'auto',
              fontSize: 12.5,
            }}
          >
            {/* 只读预警事实摘要 */}
            <div
              style={{
                padding: '9px 11px',
                borderRadius: 7,
                border: '1px solid color-mix(in srgb, var(--amber) 35%, var(--border))',
                background: 'var(--bg-soft)',
                display: 'flex',
                flexDirection: 'column',
                gap: 5,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <Bell size={13} color="var(--amber)" />
                  <strong style={{ color: 'var(--text)' }}>{alert.name}</strong>
                  <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {alert.code || alert.secid}
                  </span>
                  <span className="badge badge-amber" style={{ fontSize: 10.5 }}>
                    {alert.signalLabel}
                  </span>
                  <span className="badge badge-navy" style={{ fontSize: 10.5 }}>
                    {formatAlertSourceLabel(alert.source)}
                  </span>
                </div>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  ID: {alert.alertId}
                </span>
              </div>

              <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11.5, color: 'var(--text-secondary)' }}>
                {conditionText && (
                  <span>
                    规则条件：<b style={{ color: 'var(--text)' }}>{conditionText}</b>
                  </span>
                )}
                <span>
                  触发价：<b>{alert.triggerPrice != null && Number.isFinite(alert.triggerPrice) ? alert.triggerPrice : '—'}</b>
                  {alert.triggerPct != null && Number.isFinite(alert.triggerPct)
                    ? ` (${alert.triggerPct >= 0 ? '+' : ''}${alert.triggerPct.toFixed(2)}%)`
                    : ''}
                </span>
              </div>

              <div className="mono" style={{ display: 'flex', flexWrap: 'wrap', gap: 10, fontSize: 11, color: 'var(--text-muted)' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
                  <Clock size={11} /> 行情 barTime：{alert.barTime || '—'}
                </span>
                <span>触发 triggeredAt：{formatShortTime(alert.triggeredAt)}</span>
                <span>附入 recordedAt：提交时由服务端按真实时钟记录（不倒填）</span>
              </div>
            </div>

            {/* 目标交易日 + 模式切换 */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12 }}>
                <span style={{ color: 'var(--text-secondary)', fontWeight: 600 }}>目标日期：</span>
                <input
                  type="date"
                  className="input mono"
                  style={{ height: 28, padding: '2px 7px', fontSize: 12 }}
                  value={date}
                  onChange={(e) => {
                    if (e.target.value) {
                      setDate(e.target.value);
                      void loadDayHypotheses(e.target.value);
                    }
                  }}
                />
              </label>

              <div className="seg-tabs" style={{ padding: 2 }}>
                <button
                  type="button"
                  className={`seg-tab ${mode === 'existing' ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  disabled={hypotheses.length === 0}
                  onClick={() => setMode('existing')}
                >
                  附到已有预案 ({hypotheses.length})
                </button>
                <button
                  type="button"
                  className={`seg-tab ${mode === 'create' ? 'active' : ''}`}
                  style={{ padding: '3px 9px', fontSize: 11.5 }}
                  onClick={() => setMode('create')}
                >
                  <Plus size={11} /> 就地新建今日预案
                </button>
              </div>
            </div>

            {loading && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--text-muted)', padding: '6px 0' }}>
                <Loader2 size={13} className="spin" /> 正在读取 {date} 的分时追踪预案...
              </div>
            )}

            {loadError && (
              <div
                role="alert"
                style={{
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))',
                  color: 'var(--crimson)',
                  fontSize: 12,
                }}
              >
                {loadError}
              </div>
            )}

            {!loading && mode === 'existing' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ fontWeight: 600, fontSize: 12, color: 'var(--text-secondary)' }}>
                  选择目标假设链（不会改写已锁定的盘前原稿，仅追加只增不改预警证据）：
                </div>
                {hypotheses.map((h) => {
                  const attached = Boolean(alreadyAttachedMap.get(h.hypothesisId));
                  const selected = selectedHypothesisId === h.hypothesisId;
                  return (
                    <label
                      key={h.hypothesisId}
                      style={{
                        display: 'flex',
                        alignItems: 'flex-start',
                        gap: 8,
                        padding: '8px 10px',
                        borderRadius: 6,
                        cursor: 'pointer',
                        border: `1px solid ${selected ? 'var(--navy)' : 'var(--border)'}`,
                        background: selected ? 'var(--navy-soft)' : 'var(--bg-elev)',
                      }}
                    >
                      <input
                        type="radio"
                        name="targetHypothesis"
                        checked={selected}
                        onChange={() => setSelectedHypothesisId(h.hypothesisId)}
                        style={{ marginTop: 3 }}
                      />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <strong className="mono" style={{ fontSize: 12, color: 'var(--navy)' }}>
                            {h.hypothesisId}
                          </strong>
                          {attached && (
                            <span className="badge badge-emerald" style={{ fontSize: 10.5 }}>
                              <CheckCircle2 size={10} /> 已附入该预警（幂等去重）
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--text)', marginTop: 2, overflowWrap: 'anywhere' }}>
                          {h.fact}
                        </div>
                        {h.falsifyCondition && (
                          <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>
                            反证条件：{h.falsifyCondition}
                          </div>
                        )}
                      </div>
                    </label>
                  );
                })}
                {selectedAlreadyAttached && (
                  <div style={{ fontSize: 11.5, color: 'var(--teal)' }}>
                    提示：该预警已附入当前所选预案，再次提交将按 `alertId` 幂等去重，不会产生重复记录。
                  </div>
                )}
              </div>
            )}

            {!loading && mode === 'create' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {dailyCapReached ? (
                  <div
                    role="alert"
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      border: '1px solid color-mix(in srgb, var(--amber) 45%, var(--border))',
                      background: 'color-mix(in srgb, var(--amber) 9%, var(--bg-soft))',
                      color: 'var(--amber)',
                      fontSize: 12,
                      display: 'flex',
                      alignItems: 'center',
                      gap: 7,
                    }}
                  >
                    <AlertTriangle size={14} />
                    <span>{date} 已达每日 3 条预案上限，请切回「附到已有预案」挂接该预警。</span>
                  </div>
                ) : (
                  <>
                    <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                      将按当前北京时间所属时段诚实记录 `createdInSession` 并创建新预案，同时挂载该预警四时间戳证据。
                    </div>
                    <div>
                      <label className="field-label">① 事实（已按预警自动预填，可补充） *</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 54 }}
                        value={fact}
                        onChange={(e) => setFact(e.target.value)}
                      />
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                      <div>
                        <label className="field-label">事实出处</label>
                        <input className="input" value={source} onChange={(e) => setSource(e.target.value)} />
                      </div>
                      <div>
                        <label className="field-label">③ A 股传导 / 观察标的 *</label>
                        <input
                          className="input"
                          value={aShareTransmission}
                          onChange={(e) => setAShareTransmission(e.target.value)}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="field-label">② 研究含义 / 交易逻辑（必填） *</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 52 }}
                        placeholder="写明触发该预警意味着什么（例如：放量突破箱体上沿验证主线资金承接）..."
                        value={implication}
                        onChange={(e) => setImplication(e.target.value)}
                      />
                    </div>
                    <div>
                      <label className="field-label">④ 可证伪反证条件（必填） *</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 52 }}
                        placeholder="写明什么盘面事实将直接证伪该预案（例如：收盘跌回触发价下方且缩量，或板块龙头炸板）..."
                        value={falsifyCondition}
                        onChange={(e) => setFalsifyCondition(e.target.value)}
                      />
                    </div>
                  </>
                )}
              </div>
            )}

            {/* 人工附注（两种模式通用） */}
            <div>
              <label className="field-label">人工盘中判断附注（可选）</label>
              <textarea
                className="textarea"
                style={{ minHeight: 50 }}
                placeholder="例如：观察量能能否维持 1.8x 以上；若午后回封则确认强承接，不直接写盘后结论..."
                value={userJudgmentNote}
                onChange={(e) => setUserJudgmentNote(e.target.value)}
              />
            </div>

            {submitError && (
              <div
                role="alert"
                style={{
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))',
                  color: 'var(--crimson)',
                  fontSize: 12,
                }}
              >
                {submitError}
              </div>
            )}

            {resultFeedback && (
              <div
                role="status"
                style={{
                  padding: '7px 10px',
                  borderRadius: 6,
                  background: 'var(--emerald-soft)',
                  color: 'var(--emerald)',
                  fontSize: 12,
                }}
              >
                {resultFeedback.deduplicated
                  ? `该预警已存在于 ${resultFeedback.hypothesisId}（幂等去重）。`
                  : `已成功附入 ${resultFeedback.hypothesisId}。`}
              </div>
            )}
          </div>

          <div className="modal-footer">
            <button type="button" className="btn btn-sm" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={!canSubmit}>
              {submitting ? <Loader2 size={13} className="spin" /> : <ClipboardPlus size={13} />}
              {mode === 'create'
                ? '就地新建预案并附上预警'
                : selectedAlreadyAttached
                ? '确认（幂等去重）'
                : '附到所选今日预案'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
