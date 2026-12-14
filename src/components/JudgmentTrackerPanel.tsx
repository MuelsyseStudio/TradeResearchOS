import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BarChart3,
  CheckCircle2,
  Crosshair,
  GitBranch,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { api } from '../api';
import { useI18n } from '../i18n';
import { extractDualMetricJudgmentStats } from '../services/phase2-client';
import type { EntityRef, ThreeChannelTierStat, ThreeChannelVetoAuditResponse, ThreeChannelVetoRuleStat } from '../types';
import type { JudgmentTrackerResponsePhase2, TrackedJudgmentItemPhase2 } from '../types/phase2-watchlist';

const VETO_RULE_LABELS: Record<string, string> = {
  below_ma60: '跌破 MA60（未获豁免）',
  ma20_overextended: 'MA20 乖离过高',
  one_word_untradable: '一字板买不进',
  low_liquidity: '成交额/流动性不足',
  copycat_noise: '跟风杂毛',
  anomaly_redline: '严重异动红线/174监控',
  collapsed_chain: '崩塌链硬剔除',
  catalyst_unconfirmed: '独立催化未实证',
};

const TIER_LABELS: Record<string, string> = {
  core: '通道① 核心入选',
  independent: '通道③ 独立强入选',
  independent_watch: '通道③ 催化待核',
  ambush: '通道② 蓄势未触发',
  watch: '观察档',
  eliminated: '淘汰档',
  reject: '规则自动 REJECT',
};

function normalizeTierList(raw: Record<string, ThreeChannelTierStat> | ThreeChannelTierStat[] | undefined): ThreeChannelTierStat[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return Object.entries(raw).map(([tier, stat]) => ({ ...stat, tier: stat?.tier || tier }));
}

function normalizeVetoRuleList(raw: any): ThreeChannelVetoRuleStat[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.rules)) return raw.rules;
  if (raw.byRule && typeof raw.byRule === 'object') {
    return Object.entries(raw.byRule).map(([rule, stat]: [string, any]) => ({ ...stat, rule: stat?.rule || rule }));
  }
  if (typeof raw === 'object') {
    return Object.entries(raw)
      .filter(([, v]) => v && typeof v === 'object' && ('n' in (v as any) || 'medianReturnPct' in (v as any)))
      .map(([rule, stat]: [string, any]) => ({ ...stat, rule: stat?.rule || rule }));
  }
  return [];
}

interface JudgmentTrackerPanelProps {
  onOpenEntity: (ref: EntityRef) => void;
  onOpenTechnical?: (secidOrQuery: string) => void;
  onToast: (msg: string) => void;
}

function buildPctStyle(upCol: string, downCol: string) {
  return (v: number | null | undefined): React.CSSProperties => {
    if (v == null) return { color: 'var(--text-muted)' };
    if (v > 0) return { color: upCol, fontWeight: 700 };
    if (v < 0) return { color: downCol, fontWeight: 700 };
    return { color: 'var(--text-secondary)' };
  };
}

function fmtPct(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${v > 0 ? '+' : ''}${v.toFixed(2)}%`;
}

function fmtRate1(v: number | null | undefined) {
  if (v == null || !Number.isFinite(v)) return '--';
  return `${v.toFixed(1)}%`;
}

function formatDirectionTag(j: TrackedJudgmentItemPhase2): { label: string; cls: string } | null {
  const raw = String(j.direction || j.directionLabel || '').trim().toLowerCase();
  if (!raw) return null;
  if (raw === 'bullish' || raw === 'long' || raw.includes('看多') || raw.includes('偏多')) {
    return { label: '看多', cls: 'badge-crimson' };
  }
  if (raw === 'bearish' || raw === 'short' || raw.includes('看空') || raw.includes('谨慎')) {
    return { label: '谨慎/看空', cls: 'badge-emerald' };
  }
  if (raw === 'neutral' || raw.includes('中性') || raw.includes('观望')) {
    return { label: '中性观望', cls: 'badge-muted' };
  }
  return { label: j.directionLabel || j.direction || '', cls: 'badge-muted' };
}

export const JudgmentTrackerPanel: React.FC<JudgmentTrackerPanelProps> = ({
  onOpenEntity,
  onOpenTechnical,
  onToast,
}) => {
  const { colorConvention } = useI18n();
  const upToken = colorConvention === 'global_green_up' ? 'var(--emerald)' : 'var(--crimson)';
  const downToken = colorConvention === 'global_green_up' ? 'var(--crimson)' : 'var(--emerald)';
  const pctStyle = useMemo(() => buildPctStyle(upToken, downToken), [upToken, downToken]);

  const [data, setData] = useState<JudgmentTrackerResponsePhase2 | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const trackerReqSeqRef = useRef(0);
  const vetoAuditReqSeqRef = useRef(0);

  // Direction 3: Rule Auto-REJECT Frozen Settlement Audit (Dual-Ledger Side-by-Side Comparison)
  const [vetoAudit, setVetoAudit] = useState<ThreeChannelVetoAuditResponse | null>(null);
  const [vetoAuditLoading, setVetoAuditLoading] = useState(false);
  const [vetoAuditErr, setVetoAuditErr] = useState('');
  const [vetoHorizon, setVetoHorizon] = useState<1 | 3 | 5 | 10 | 20>(5);

  const dualStats = useMemo(() => extractDualMetricJudgmentStats(data), [data]);

  // 新增否决/放弃记录表单
  const [showVetoForm, setShowVetoForm] = useState(false);
  const [vetoForm, setVetoForm] = useState({
    date: new Date().toISOString().slice(0, 10),
    code: '',
    name: '',
    marketKind: 'CN' as 'CN' | 'US' | 'HK',
    vetoType: 'veto' as 'veto' | 'watch_pass' | 'missed',
    direction: '',
    cardIds: '',
    reason: '',
  });
  const [submittingVeto, setSubmittingVeto] = useState(false);

  const loadVetoAudit = useCallback(async () => {
    const seq = ++vetoAuditReqSeqRef.current;
    setVetoAuditLoading(true);
    setVetoAuditErr('');
    try {
      const res = await api.getThreeChannelVetoAudit({ limitBatches: 20 });
      if (seq !== vetoAuditReqSeqRef.current) return;
      if (res && res.ok === false) {
        setVetoAudit(null);
        setVetoAuditErr(res.error || '读取冻结台账规则 Veto 结算失败');
      } else {
        setVetoAudit(res);
      }
    } catch (err: any) {
      if (seq !== vetoAuditReqSeqRef.current) return;
      setVetoAudit(null);
      setVetoAuditErr(err?.message || '读取冻结台账规则 Veto 结算失败');
    } finally {
      if (seq === vetoAuditReqSeqRef.current) {
        setVetoAuditLoading(false);
      }
    }
  }, []);

  const loadTracker = useCallback(
    async (force = false) => {
      const seq = ++trackerReqSeqRef.current;
      if (force) setRefreshing(true);
      else setLoading(true);
      try {
        const res = (await api.getJudgmentTracker(force)) as JudgmentTrackerResponsePhase2;
        if (seq !== trackerReqSeqRef.current) return;
        setData(res);
      } catch (err: any) {
        if (seq !== trackerReqSeqRef.current) return;
        onToast(`加载研判 T+N 追踪失败：${err.message}`);
      } finally {
        if (seq === trackerReqSeqRef.current) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [onToast]
  );

  useEffect(() => {
    void loadTracker(false);
    void loadVetoAudit();
  }, [loadTracker, loadVetoAudit]);

  useEffect(() => {
    const onWorkspaceSwitched = () => {
      trackerReqSeqRef.current += 1;
      vetoAuditReqSeqRef.current += 1;
      setData(null);
      setVetoAudit(null);
      setVetoAuditErr('');
      void loadTracker(false);
      void loadVetoAudit();
    };
    window.addEventListener('srw:workspace-switched', onWorkspaceSwitched);
    return () => {
      trackerReqSeqRef.current += 1;
      vetoAuditReqSeqRef.current += 1;
      window.removeEventListener('srw:workspace-switched', onWorkspaceSwitched);
    };
  }, [loadTracker, loadVetoAudit]);

  const activeAuditHorizon = useMemo(() => {
    if (!vetoAudit) return null;
    if (vetoAudit.byHorizon && typeof vetoAudit.byHorizon === 'object') {
      const exact = vetoAudit.byHorizon[String(vetoHorizon)];
      if (exact) return exact;
    }
    if (Array.isArray(vetoAudit.horizons)) {
      const found = vetoAudit.horizons.find((h) => Number(h.horizonDays) === vetoHorizon);
      if (found) return found;
      if (vetoAudit.horizons[0]) return vetoAudit.horizons[0];
    } else if (vetoAudit.horizons && typeof vetoAudit.horizons === 'object') {
      const hMap = vetoAudit.horizons as Record<string, any>;
      const exact = hMap[String(vetoHorizon)] || hMap[`T+${vetoHorizon}`] || hMap[`t${vetoHorizon}`];
      if (exact) return exact;
      const firstKey = Object.keys(hMap)[0];
      if (firstKey) return hMap[firstKey];
    }
    return {
      horizonDays: vetoHorizon,
      matureBatches: vetoAudit.maturedBatchCount ?? vetoAudit.matureBatchCount ?? 0,
      maturedBatchCount: vetoAudit.maturedBatchCount ?? vetoAudit.matureBatchCount ?? 0,
      totalMembers: 0,
      tradeDays: vetoAudit.distinctSignalDays ?? vetoAudit.tradeDays ?? 0,
      observedTradeDays: vetoAudit.distinctSignalDays ?? vetoAudit.tradeDays ?? 0,
      tierBreakdown: vetoAudit.tierBreakdown || [],
      vetoRuleAudit: vetoAudit.vetoRuleAudit || [],
      resultingGuard: vetoAudit.resultingGuard || {
        minSamplesPerTier: 20,
        minTradeDays: 5,
        smallSample: true,
        warning: '样本不足，受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则',
      },
    };
  }, [vetoAudit, vetoHorizon]);

  const auditTierList = useMemo(
    () => normalizeTierList(activeAuditHorizon?.tierBreakdown),
    [activeAuditHorizon]
  );
  const auditRuleList = useMemo(
    () => normalizeVetoRuleList(activeAuditHorizon?.vetoRuleAudit),
    [activeAuditHorizon]
  );
  const auditResultingGuard = useMemo(() => {
    const g = activeAuditHorizon?.resultingGuard || vetoAudit?.resultingGuard;
    const minSamples = g?.minSamplesPerTier ?? 20;
    const minDays = g?.minTradeDays ?? 5;
    const rejectTier = auditTierList.find((t) => t.tier === 'reject');
    const coreTier = auditTierList.find((t) => t.tier === 'core');
    const tradeDays =
      g?.tradeDays ??
      activeAuditHorizon?.observedTradeDays ??
      activeAuditHorizon?.tradeDays ??
      vetoAudit?.distinctSignalDays ??
      vetoAudit?.tradeDays ??
      0;
    const smallByCount = (rejectTier?.n ?? 0) < minSamples || (coreTier?.n ?? 0) < minSamples || tradeDays < minDays;
    const smallSample = g?.smallSample !== undefined ? Boolean(g.smallSample || smallByCount) : true;
    return {
      minSamplesPerTier: minSamples,
      minTradeDays: minDays,
      tradeDays,
      smallSample,
      warning:
        g?.warning ||
        `样本不足（需每层 n ≥ ${minSamples} 且有效独立交易日 ≥ ${minDays} 天），受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则`,
    };
  }, [activeAuditHorizon, vetoAudit, auditTierList]);

  const handleAddVeto = async () => {
    if (!vetoForm.code.trim() && !vetoForm.name.trim()) {
      onToast('请填写标的代码或名称');
      return;
    }
    if (!vetoForm.reason.trim()) {
      onToast('按否决留痕纪律，必须填写放弃/否决原因（禁止静默放弃）');
      return;
    }
    setSubmittingVeto(true);
    try {
      await api.addVetoEntry({
        ...vetoForm,
        cardIds: vetoForm.cardIds
          .split(/[,，/\s]+/)
          .map((x) => x.trim())
          .filter(Boolean),
      });
      onToast('已录入否决观察池，并开始自动追踪 T+5 / T+20 对照表现！');
      setVetoForm((p) => ({ ...p, code: '', name: '', reason: '', cardIds: '' }));
      setShowVetoForm(false);
      await loadTracker(false);
    } catch (err: any) {
      onToast(`保存失败：${err.message}`);
    } finally {
      setSubmittingVeto(false);
    }
  };

  const handleDeleteVeto = async (id: string) => {
    try {
      await api.deleteVetoEntry(id);
      onToast('已删除该条否决记录');
      await loadTracker(false);
    } catch (err: any) {
      onToast(`删除失败：${err.message}`);
    }
  };

  if (loading && !data) {
    return (
      <div className="panel panel-pad" style={{ textAlign: 'center', padding: 48, color: 'var(--text-muted)' }}>
        <Loader2 size={20} className="spin" /> 正在并发拉取历史研判与否决池的真实 T+5 / T+20 / T+60 行情走势...
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      {/* 顶栏：评分校准曲线 + 看多 vs 否决 胜率对照审计 */}
      <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: 15.5, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
              <BarChart3 size={17} color="var(--navy)" />
              研判假设 T+N 自动回填追踪 & 否决池对照审计（Veto Ledger）
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              自动拉取台账每份研判与被否决候选的真实后续涨跌幅，检验「评分体系区分度」与「红线是否过严踏空」
            </div>
          </div>
          <div style={{ display: 'flex', gap: 7 }}>
            <button type="button" className="btn btn-amber btn-sm" onClick={() => setShowVetoForm((v) => !v)}>
              <Plus size={13} /> 登记否决/放弃标的
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={refreshing}
              onClick={() => {
                void loadTracker(true);
                void loadVetoAudit();
              }}
            >
              <RefreshCw size={13} className={refreshing ? 'spin' : ''} /> {refreshing ? '强制重算行情...' : '刷新最新实盘价'}
            </button>
          </div>
        </div>

        {/* Phase 2: 双口径基准绩效统计（严格并列四项核心指标 + 独立小样本护栏 + 单调性检验） */}
        {dualStats && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 215px), 1fr))',
                gap: 10,
              }}
            >
              {/* 1. 证据核验通过率 */}
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 9,
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                  borderTop: '3px solid var(--navy)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>1. 证据核验通过率</span>
                  <span
                    className={`badge ${dualStats.pendingEvidenceCount > 0 ? 'badge-amber' : 'badge-muted'} mono`}
                    style={{ fontSize: 10 }}
                    title="证据待核记录不计入证据已核分母"
                  >
                    待核 {dualStats.pendingEvidenceCount} 条
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <strong className="mono num" style={{ fontSize: 20, color: 'var(--navy)' }}>
                    {fmtRate1(dualStats.evidencePassRatePct)}
                  </strong>
                  <span className="mono num" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
                    {dualStats.evidencePass.numerator} / {dualStats.evidencePass.denominator}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  仅计已核记录（待核不计入分母）
                </div>
              </div>

              {/* 2. 绝对正收益占比 */}
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 9,
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                  borderTop: `3px solid ${upToken}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>2. 绝对正收益占比</span>
                  <span className="badge badge-muted mono" style={{ fontSize: 10 }}>
                    原始收益
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <strong className="mono num" style={{ fontSize: 20, color: upToken }}>
                    {fmtRate1(dualStats.positiveReturnRatePct)}
                  </strong>
                  <span className="mono num" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
                    {dualStats.positiveReturn.numerator} / {dualStats.positiveReturn.denominator}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  仅计有标的收益记录（缺收益自动排除）
                </div>
              </div>

              {/* 3. 相对基准胜出占比 (outperformRatePct) */}
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 9,
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                  borderTop: '3px solid var(--teal)',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>3. 相对基准胜出占比</span>
                  <span className="badge badge-teal mono" style={{ fontSize: 10 }}>
                    outperformRate
                  </span>
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <strong className="mono num" style={{ fontSize: 20, color: 'var(--teal)' }}>
                    {fmtRate1(dualStats.outperformRatePct)}
                  </strong>
                  <span className="mono num" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
                    {dualStats.outperform.numerator} / {dualStats.outperform.denominator}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  标的与基准双齐（含中性；缺基准排除，绝不填 0%）
                </div>
              </div>

              {/* 4. Alpha 方向正确率 (directionAccuracyPct) */}
              <div
                style={{
                  padding: '10px 13px',
                  borderRadius: 9,
                  background: dualStats.directionAccuracy.isNoiseWarning
                    ? 'color-mix(in srgb, var(--amber) 7%, var(--bg-soft))'
                    : 'var(--bg-soft)',
                  border: `1px solid ${
                    dualStats.directionAccuracy.isNoiseWarning
                      ? 'color-mix(in srgb, var(--amber) 48%, var(--border))'
                      : 'var(--border)'
                  }`,
                  borderTop: `3px solid ${dualStats.directionAccuracy.isNoiseWarning ? 'var(--amber)' : 'var(--violet)'}`,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 4,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)' }}>4. Alpha 方向正确率</span>
                  {dualStats.directionAccuracy.isNoiseWarning ? (
                    <span className="badge badge-amber mono" style={{ fontSize: 10 }}>
                      样本&lt;{dualStats.directionAccuracy.minSampleSize}·噪音
                    </span>
                  ) : (
                    <span className="badge badge-muted mono" style={{ fontSize: 10 }}>
                      directionAccuracy
                    </span>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <strong
                    className="mono num"
                    style={{
                      fontSize: 20,
                      color: dualStats.directionAccuracy.isNoiseWarning ? 'var(--amber)' : 'var(--violet)',
                    }}
                  >
                    {fmtRate1(dualStats.directionAccuracyPct)}
                  </strong>
                  <span className="mono num" style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
                    {dualStats.directionAccuracy.numerator} / {dualStats.directionAccuracy.denominator}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  双齐且有方向（看多跑赢/看空跑输，中性排除）
                </div>
              </div>
            </div>

            {/* 独立小样本护栏告警：即使总样本 >= 20，只要方向分栏 isNoiseWarning === true 就独立醒目提示 */}
            {dualStats.directionAccuracy.isNoiseWarning && (
              <div
                role="alert"
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: 'var(--amber-soft)',
                  border: '1px solid color-mix(in srgb, var(--amber) 45%, transparent)',
                  color: 'var(--amber)',
                  fontSize: 12,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    <strong>有效方向样本不足 {dualStats.directionAccuracy.minSampleSize} 条，比率仅为噪音，勿据此定论</strong>
                    <span className="mono" style={{ marginLeft: 8, fontSize: 11.5 }}>
                      （方向可判且基准双齐有效样本：{dualStats.directionAccuracy.denominator} / {dualStats.directionAccuracy.minSampleSize}
                      {dualStats.totalFormalCount >= dualStats.minMeaningfulSample
                        ? `；总正式样本已达 ${dualStats.totalFormalCount} 条，但方向分栏独立计数仍未达阈值`
                        : ''}
                      ）
                    </span>
                  </span>
                </div>
              </div>
            )}

            {/* 排除项说明 + 按方向 MAE 汇总条 */}
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
                fontSize: 11.5,
                color: 'var(--text-secondary)',
                padding: '6px 10px',
                borderRadius: 7,
                background: 'var(--bg-soft)',
                border: '1px solid var(--border)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span>
                  正式样本：<strong className="mono">{dualStats.totalFormalCount}</strong> 条
                </span>
                <span>
                  已排除模拟盘：<strong className="mono">{dualStats.excludedSimulationCount}</strong> 条 · 已排除降级草稿：
                  <strong className="mono">{dualStats.excludedDegradedDraftCount}</strong> 条（均不计入全部分母）
                </span>
              </div>
              {(dualStats.avgMaePct != null || dualStats.avgBullishMaePct != null || dualStats.avgBearishMaePct != null) && (
                <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 11.5 }}>
                  {dualStats.avgMaePct != null && (
                    <span>
                      按方向平均 MAE：<strong style={{ color: downToken }}>{fmtPct(dualStats.avgMaePct)}</strong>
                    </span>
                  )}
                  {dualStats.avgBullishMaePct != null && (
                    <span>看多 MAE：{fmtPct(dualStats.avgBullishMaePct)}</span>
                  )}
                  {dualStats.avgBearishMaePct != null && (
                    <span>看空 MAE：{fmtPct(dualStats.avgBearishMaePct)}</span>
                  )}
                </div>
              )}
            </div>

            {/* 评分单调性检验结果：严格仅当 ratingMonotonicity 非空时展示 */}
            {dualStats.ratingMonotonicity && (
              <div
                style={{
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: dualStats.ratingMonotonicity.monotonic
                    ? 'var(--emerald-soft)'
                    : 'color-mix(in srgb, var(--amber) 10%, var(--bg-soft))',
                  border: `1px solid ${
                    dualStats.ratingMonotonicity.monotonic
                      ? 'color-mix(in srgb, var(--emerald) 36%, transparent)'
                      : 'color-mix(in srgb, var(--amber) 40%, transparent)'
                  }`,
                  fontSize: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 5,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700, color: dualStats.ratingMonotonicity.monotonic ? 'var(--emerald)' : 'var(--amber)' }}>
                    {dualStats.ratingMonotonicity.monotonic ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />}
                    评分区间 Alpha 单调性检验：{dualStats.ratingMonotonicity.monotonic ? '满足单调递减' : '未满足单调递减'}
                  </span>
                  {dualStats.ratingMonotonicity.highMinusLowAlphaPp != null && (
                    <span className="mono" style={{ fontSize: 11.5, fontWeight: 700 }}>
                      高分 − 低分 Alpha 差：{dualStats.ratingMonotonicity.highMinusLowAlphaPp > 0 ? '+' : ''}
                      {dualStats.ratingMonotonicity.highMinusLowAlphaPp.toFixed(2)}pp
                    </span>
                  )}
                </div>
                <div style={{ color: 'var(--text-secondary)' }}>{dualStats.ratingMonotonicity.summary}</div>
                {Array.isArray(dualStats.ratingMonotonicity.buckets) && dualStats.ratingMonotonicity.buckets.length > 0 && (
                  <div className="mono" style={{ display: 'flex', gap: 12, flexWrap: 'wrap', fontSize: 11, color: 'var(--text-muted)' }}>
                    {dualStats.ratingMonotonicity.buckets.map((bk) => (
                      <span key={bk.key}>
                        {bk.label} ({bk.count}份)：均Alpha{' '}
                        <strong style={pctStyle(bk.avgAlphaPct)}>{fmtPct(bk.avgAlphaPct)}</strong>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 评分校准分桶三卡片 */}
        {data && (
          <div className="grid-3" style={{ gap: 10 }}>
            {data.calibrationBuckets.map((b) => (
              <div
                key={b.key}
                style={{
                  padding: '10px 13px',
                  borderRadius: 9,
                  background: 'var(--bg-soft)',
                  border: '1px solid var(--border)',
                  borderTop: `3px solid ${b.key === 'high' ? upToken : b.key === 'mid' ? 'var(--amber)' : 'var(--teal)'}`,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, marginBottom: 4 }}>
                  <strong>{b.label}</strong>
                  <span className="badge badge-muted mono">{b.count} 份</span>
                </div>
                <div style={{ display: 'flex', gap: 12, fontSize: 12, flexWrap: 'wrap' }}>
                  <span>
                    至今上涨占比：<strong className="mono">{b.winRatePct != null ? `${b.winRatePct}%` : '--'}</strong>
                  </span>
                  <span>
                    T+5均：<span className="mono" style={pctStyle(b.avgRetT5Pct)}>{fmtPct(b.avgRetT5Pct)}</span>
                  </span>
                  <span>
                    T+20均：<span className="mono" style={pctStyle(b.avgRetT20Pct)}>{fmtPct(b.avgRetT20Pct)}</span>
                  </span>
                  <span>
                    至今均：<span className="mono" style={pctStyle(b.avgRetSincePct)}>{fmtPct(b.avgRetSincePct)}</span>
                  </span>
                </div>
              </div>
            ))}
          </div>
        )}

        {data && (
          <div style={{ overflowX: 'auto' }}>
            <strong>看多研判与否决记录的同期限对照</strong>
            <table className="data-table">
              <thead><tr><th>窗口</th><th>组别</th><th>到期 / 登记</th><th>收益均值</th><th>上涨占比</th><th>同期基准（有覆盖）</th><th>配对超额</th><th>看多减否决</th></tr></thead>
              <tbody>{data.buyVsVetoAudit.windows.flatMap((window) =>
                ([['看多', window.buy], ['否决', window.veto]] as const).map(([label, group], i) => (
                  <tr key={`${window.days}-${label}`}><td>T+{window.days}</td><td>{label}</td><td>{group.mature} / {group.total}</td>
                    <td>{fmtPct(group.meanReturnPct)}</td><td>{fmtPct(group.winRatePct)}</td>
                    <td>{fmtPct(group.benchmarkReturnPct)}（{group.benchmarkCount}/{group.mature}）</td>
                    <td>{fmtPct(group.excessReturnPct)}</td>
                    {i === 0 && <td rowSpan={2}>{window.spreadPp == null ? '待两组到期' : `${window.spreadPp} 个百分点`}</td>}
                  </tr>
                ))
              )}</tbody>
            </table>
            <small>同标的起止日收盘价对齐市场 ETF（A 股 510300、港股 02800、美股 SPY）。缺任一日基准价的记录仅计入原始收益。T+20 否决中下跌至少 5% 有 {data.buyVsVetoAudit.dodgeCrashCount} 笔，上涨至少 10% 有 {data.buyVsVetoAudit.missedBigWinCount} 笔。</small>
          </div>
        )}
      </div>

      {/* Direction 3: 双账隔离并排对照 —— 人工 Veto 台账 vs 规则自动 REJECT（冻结结算） */}
      <div className="panel panel-pad" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div>
            <div style={{ fontSize: 14.5, fontWeight: 800, display: 'flex', alignItems: 'center', gap: 7 }}>
              <ShieldAlert size={16} color="var(--teal)" />
              人工 Veto 台账 vs 规则自动 REJECT（冻结结算）
            </div>
            <div style={{ fontSize: 11.5, color: 'var(--text-muted)', marginTop: 2 }}>
              双账严格隔离：左侧保留纯净人工研判与人工否决（judgment-tracker）；右侧结算三通道规则自动 REJECT 不可变冻结快照（严守 HORIZON_NOT_MATURE 与 n≥20 Resulting 防护）
            </div>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <div style={{ display: 'inline-flex', gap: 4 }}>
              {([1, 3, 5, 10, 20] as const).map((h) => (
                <button
                  key={h}
                  type="button"
                  className={`btn btn-xs mono ${vetoHorizon === h ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => setVetoHorizon(h)}
                >
                  T+{h}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-xs"
              disabled={vetoAuditLoading}
              onClick={() => void loadVetoAudit()}
              title="刷新规则自动 REJECT 冻结结算"
            >
              <RefreshCw size={12} className={vetoAuditLoading ? 'spin' : ''} />
            </button>
          </div>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 360px), 1fr))',
            gap: 12,
            alignItems: 'start',
          }}
        >
          {/* 左栏：人工 Veto 台账摘要 */}
          <div
            style={{
              padding: 12,
              borderRadius: 9,
              border: '1px solid var(--border)',
              background: 'var(--bg-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 9,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 13, color: 'var(--navy)' }}>左账 · 人工 Veto 台账（主观红线否决）</strong>
              <span className="badge badge-muted mono" style={{ fontSize: 10.5 }}>
                共 {data?.vetos?.length ?? 0} 条 · 未污染
              </span>
            </div>
            {data?.buyVsVetoAudit?.windows?.length ? (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 8 }}>
                {data.buyVsVetoAudit.windows.map((w) => (
                  <div
                    key={w.days}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-elev)',
                      fontSize: 11.5,
                    }}
                  >
                    <div className="mono" style={{ fontWeight: 700, color: 'var(--text)', marginBottom: 4 }}>
                      T+{w.days}（看多 vs 人工否决）
                    </div>
                    <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)' }}>
                      <span>人工否决 ({w.veto.mature}/{w.veto.total})</span>
                      <span style={pctStyle(w.veto.meanReturnPct)}>{fmtPct(w.veto.meanReturnPct)}</span>
                    </div>
                    <div className="mono" style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary)', marginTop: 2 }}>
                      <span>看多均值 ({w.buy.mature}/{w.buy.total})</span>
                      <span style={pctStyle(w.buy.meanReturnPct)}>{fmtPct(w.buy.meanReturnPct)}</span>
                    </div>
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 4 }}>
                      看多 − 否决：{w.spreadPp == null ? '待到期' : `${w.spreadPp > 0 ? '+' : ''}${w.spreadPp}pp`}
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>暂无人工 Veto 统计窗口。</div>
            )}
            <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)', display: 'flex', gap: 12, flexWrap: 'wrap' }}>
              <span>
                精准排雷（T+20 跌≥5%）：<strong style={{ color: 'var(--emerald)' }}>{data?.buyVsVetoAudit?.dodgeCrashCount ?? 0}</strong> 笔
              </span>
              <span>
                误杀踏空（T+20 涨≥10%）：<strong style={{ color: 'var(--crimson)' }}>{data?.buyVsVetoAudit?.missedBigWinCount ?? 0}</strong> 笔
              </span>
            </div>
          </div>

          {/* 右栏：规则自动 REJECT（不可变冻结快照结算） */}
          <div
            style={{
              padding: 12,
              borderRadius: 9,
              border: '1px solid var(--border)',
              background: 'var(--bg-soft)',
              display: 'flex',
              flexDirection: 'column',
              gap: 9,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <strong style={{ fontSize: 13, color: 'var(--teal)' }}>
                右账 · 规则自动 REJECT（冻结结算 · T+{vetoHorizon}）
              </strong>
              <span className="badge badge-teal mono" style={{ fontSize: 10.5 }}>
                冻结批次 {vetoAudit?.batchCount ?? 0} · 到期{' '}
                {activeAuditHorizon?.maturedBatchCount ?? activeAuditHorizon?.matureBatches ?? vetoAudit?.maturedBatchCount ?? vetoAudit?.matureBatchCount ?? 0} · 独立日{' '}
                {auditResultingGuard.tradeDays}
              </span>
            </div>

            {/* 强制 n>=20 Resulting 小样本防护警示 */}
            {auditResultingGuard.smallSample && (
              <div
                role="alert"
                style={{
                  padding: '7px 10px',
                  borderRadius: 7,
                  background: 'var(--amber-soft)',
                  border: '1px solid color-mix(in srgb, var(--amber) 45%, transparent)',
                  color: 'var(--amber)',
                  fontSize: 11.5,
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 6,
                }}
              >
                <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
                <span>
                  <strong>Resulting 防护（n≥{auditResultingGuard.minSamplesPerTier} 且独立日≥{auditResultingGuard.minTradeDays}）：</strong>
                  {auditResultingGuard.warning}
                </span>
              </div>
            )}

            {vetoAuditLoading && !vetoAudit ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                <Loader2 size={13} className="spin" /> 正在读取三通道不可变冻结台账到期结算...
              </div>
            ) : vetoAuditErr ? (
              <div style={{ fontSize: 12, color: 'var(--amber)' }}>
                暂未获取到三通道冻结结算：{vetoAuditErr}
              </div>
            ) : auditTierList.length === 0 && auditRuleList.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted)', lineHeight: 1.55 }}>
                暂无已到期的三通道冻结快照（严守 <code>HORIZON_NOT_MATURE</code>，未满 T+{vetoHorizon} 交易日绝不提前截断填充）。
                可在「题材梯队 → 三通道扫描台」点击「冻结当日三通道快照」自动落账并等待交易日到期结算。
              </div>
            ) : (
              <>
                {/* 各分层到期表现对照条 */}
                {auditTierList.length > 0 && (
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(115px, 1fr))', gap: 6 }}>
                    {auditTierList.map((tier) => (
                      <div
                        key={tier.tier}
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: `1px solid ${tier.tier === 'reject' ? 'color-mix(in srgb, var(--crimson) 38%, var(--border))' : 'var(--border)'}`,
                          background: 'var(--bg-elev)',
                          fontSize: 11,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 4 }}>
                          <strong style={{ color: tier.tier === 'reject' ? 'var(--crimson)' : 'var(--text)' }}>
                            {tier.label || TIER_LABELS[tier.tier] || tier.tier}
                          </strong>
                          <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                            n={tier.n}
                          </span>
                        </div>
                        <div className="mono" style={{ marginTop: 3, fontSize: 12.5, ...pctStyle(tier.medianReturnPct) }}>
                          中位 {fmtPct(tier.medianReturnPct)}
                        </div>
                        <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)', marginTop: 1 }}>
                          胜率 {fmtRate1(tier.winRatePct)} · p20~80 {fmtPct(tier.p20Pct)}/{fmtPct(tier.p80Pct)}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {/* 逐规则误杀差值审计表 */}
                {auditRuleList.length > 0 && (
                  <div style={{ overflowX: 'auto' }}>
                    <table className="data-table" style={{ fontSize: 11.5 }}>
                      <thead>
                        <tr>
                          <th>否决规则</th>
                          <th style={{ textAlign: 'right' }}>样本 n</th>
                          <th style={{ textAlign: 'right' }}>被否决中位</th>
                          <th style={{ textAlign: 'right' }}>胜率</th>
                          <th style={{ textAlign: 'right' }}>误杀差值 (REJECT−核心)</th>
                          <th>状态</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditRuleList.map((r) => {
                          const misKillSpread = r.rejectMinusCoreMedianPct;
                          const isSmallRule = (r.n ?? 0) < auditResultingGuard.minSamplesPerTier;
                          const suspectMisKill =
                            r.potentialMisKill || (misKillSpread != null && misKillSpread > 0);
                          return (
                            <tr key={r.rule}>
                              <td>
                                <strong>{r.label || VETO_RULE_LABELS[r.rule] || r.rule}</strong>
                                <div className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                                  {r.rule}
                                </div>
                              </td>
                              <td className="mono" style={{ textAlign: 'right' }}>
                                {r.n}
                              </td>
                              <td className="mono" style={{ textAlign: 'right', ...pctStyle(r.medianReturnPct) }}>
                                {fmtPct(r.medianReturnPct)}
                              </td>
                              <td className="mono" style={{ textAlign: 'right' }}>
                                {fmtRate1(r.winRatePct)}
                              </td>
                              <td className="mono" style={{ textAlign: 'right', ...pctStyle(misKillSpread) }}>
                                {misKillSpread == null ? '--' : `${misKillSpread > 0 ? '+' : ''}${misKillSpread.toFixed(2)}pp`}
                              </td>
                              <td>
                                {isSmallRule ? (
                                  <span className="badge badge-amber" style={{ fontSize: 10 }}>
                                    n&lt;{auditResultingGuard.minSamplesPerTier} 勿改规则
                                  </span>
                                ) : suspectMisKill ? (
                                  <span className="badge badge-crimson" style={{ fontSize: 10 }}>
                                    潜在误杀线索
                                  </span>
                                ) : (
                                  <span className="badge badge-emerald" style={{ fontSize: 10 }}>
                                    过滤有效
                                  </span>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>

      {/* 登记否决标的抽屉表单 */}
      {showVetoForm && (
        <div className="panel panel-pad" style={{ background: 'var(--bg-soft)', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ fontWeight: 700, fontSize: 13.5, display: 'flex', alignItems: 'center', gap: 6 }}>
            <ShieldAlert size={15} color="var(--amber)" />
            新增否决 / 放弃观察记录（记录"为何不买"，事后自动验证是精准排雷还是规则过严踏空）
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
            <input
              className="input mono"
              type="date"
              value={vetoForm.date}
              onChange={(e) => setVetoForm((p) => ({ ...p, date: e.target.value }))}
            />
            <input
              className="input mono"
              placeholder="代码（如 300308 / NVDA）"
              value={vetoForm.code}
              onChange={(e) => setVetoForm((p) => ({ ...p, code: e.target.value }))}
            />
            <input
              className="input"
              placeholder="标的简称（如 中际旭创）"
              value={vetoForm.name}
              onChange={(e) => setVetoForm((p) => ({ ...p, name: e.target.value }))}
            />
            <select
              className="select"
              value={vetoForm.vetoType}
              onChange={(e) => setVetoForm((p) => ({ ...p, vetoType: e.target.value as any }))}
            >
              <option value="veto">红线否决（主动放弃）</option>
              <option value="watch_pass">观察放过（赔率不够）</option>
              <option value="missed">盘中踏空（未及时下手）</option>
            </select>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 2fr', gap: 8 }}>
            <input
              className="input"
              placeholder="所属主线/方向（如 光模块/AI算力）"
              value={vetoForm.direction}
              onChange={(e) => setVetoForm((p) => ({ ...p, direction: e.target.value }))}
            />
            <input
              className="input mono"
              placeholder="触发方法论卡号（如 174/178）"
              value={vetoForm.cardIds}
              onChange={(e) => setVetoForm((p) => ({ ...p, cardIds: e.target.value }))}
            />
            <input
              className="input"
              placeholder="否决/放弃硬理由（必填，如 MA5乖离+11%追高红线 / 板块尾盘炸板退潮）"
              value={vetoForm.reason}
              onChange={(e) => setVetoForm((p) => ({ ...p, reason: e.target.value }))}
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => setShowVetoForm(false)}>
              取消
            </button>
            <button type="button" className="btn btn-primary btn-sm" disabled={submittingVeto} onClick={handleAddVeto}>
              {submittingVeto ? '保存中...' : '落入否决观察池'}
            </button>
          </div>
        </div>
      )}

      {/* 正式研判全量 T+5 / T+20 / T+60 真实绩效追踪表 */}
      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title">台账正式研判 T+N 实盘走势回填追踪（共 {data?.judgments.length || 0} 份）</h3>
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            更新于 {data?.updatedAt ? new Date(data.updatedAt).toLocaleTimeString() : '--'}
          </span>
        </div>
        <div style={{ overflowX: 'auto' }}>
          <table className="data-table">
            <thead>
              <tr>
                <th>编号 / 标的</th>
                <th>研判日 / 评分 / 版本</th>
                <th>基准价 → 现价</th>
                <th>T+5</th>
                <th>T+20</th>
                <th>T+60</th>
                <th>至今收益</th>
                <th>方向 MAE（可观测窗）</th>
                <th>入场后最大涨幅 / 跌幅（日内）</th>
                <th>峰谷最大回撤（收盘）</th>
                <th>假设到期</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {(data?.judgments || []).map((j) => {
                const sym = j.currency === 'USD' ? '$' : j.currency === 'HKD' ? 'HK$' : '¥';
                const dirTag = formatDirectionTag(j);
                const isTruncated = Boolean(
                  j.lifecycleStatus === 'invalidated' || j.invalidatedAt || j.truncatedAt
                );
                const isExcluded = Boolean(j.isSimulation || j.degradedDraft);
                return (
                  <tr
                    key={j.id}
                    style={
                      isExcluded
                        ? { opacity: 0.72, background: 'var(--bg-soft)' }
                        : isTruncated
                        ? { background: 'color-mix(in srgb, var(--amber) 5%, transparent)' }
                        : undefined
                    }
                  >
                    <td>
                      <button
                        type="button"
                        className="btn-ghost"
                        style={{ padding: 0, textAlign: 'left', cursor: 'pointer', border: 'none', background: 'none' }}
                        onClick={() => onOpenEntity({ kind: 'judgment', id: j.id })}
                      >
                        <strong style={{ color: 'var(--navy)' }}>{j.recordKey}</strong>{' '}
                        <strong style={{ color: 'var(--text)' }}>{j.stockName}</strong>
                      </button>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                        <span>{j.stockCode || j.target}</span>
                        {j.isSimulation && (
                          <span className="badge badge-muted" style={{ fontSize: 9.5 }} title="模拟盘记录不计入正式绩效分母">
                            模拟盘·已排除
                          </span>
                        )}
                        {j.degradedDraft && (
                          <span className="badge badge-amber" style={{ fontSize: 9.5 }} title="质量门 D/F 降级草稿不计入正式绩效分母">
                            降级草稿·已排除
                          </span>
                        )}
                        {j.evidenceStatus === 'pending' && (
                          <span className="badge badge-amber" style={{ fontSize: 9.5 }} title="证据待核，暂不计入证据已核分母">
                            证据待核
                          </span>
                        )}
                        {j.evidenceStatus === 'failed' && (
                          <span className="badge badge-crimson" style={{ fontSize: 9.5 }}>
                            证据未过
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="mono">
                      <div>{j.date}</div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 2 }}>
                        <span className={`badge ${(j.score || 0) >= 7 ? 'badge-crimson' : (j.score || 0) >= 6 ? 'badge-amber' : 'badge-muted'}`} style={{ fontSize: 10.5 }}>
                          {j.score ?? '-'} 分
                        </span>
                        {dirTag && (
                          <span className={`badge ${dirTag.cls}`} style={{ fontSize: 10 }}>
                            {dirTag.label}
                          </span>
                        )}
                        {j.versionNo != null && (
                          <span className="badge badge-muted" style={{ fontSize: 9.5 }}>
                            v{j.versionNo}
                          </span>
                        )}
                        {isTruncated && (
                          <span
                            className="badge badge-amber"
                            style={{ fontSize: 9.5, display: 'inline-flex', alignItems: 'center', gap: 2 }}
                            title={`同标的反向新研判触发失效截尾（保留旧历史不覆盖）${
                              j.invalidatedAt || j.truncatedAt ? ` · 截尾于 ${j.invalidatedAt || j.truncatedAt}` : ''
                            }${j.invalidationReason ? ` · ${j.invalidationReason}` : ''}`}
                          >
                            <GitBranch size={9} /> 已失效截尾
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="mono" style={{ fontSize: 12 }}>
                      <div>
                        {j.perf.matched ? `${sym}${j.perf.entryPrice} → ${j.perf.latestPrice == null ? '缺行情' : sym + j.perf.latestPrice}` : j.secid ? '行情未覆盖研判日' : '待匹配代码'}
                      </div>
                      {(j.benchmarkRetPct != null || j.alphaRetPct != null) && (
                        <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          基准 {fmtPct(j.benchmarkRetPct)} · Alpha{' '}
                          <span style={pctStyle(j.alphaRetPct)}>{fmtPct(j.alphaRetPct)}</span>
                        </div>
                      )}
                    </td>
                    <td className="mono" style={pctStyle(j.perf.retT5Pct)}>{fmtPct(j.perf.retT5Pct)}</td>
                    <td className="mono" style={pctStyle(j.perf.retT20Pct)}>{fmtPct(j.perf.retT20Pct)}</td>
                    <td className="mono" style={pctStyle(j.perf.retT60Pct)}>{fmtPct(j.perf.retT60Pct)}</td>
                    <td className="mono" style={pctStyle(j.perf.retSincePct)}>{fmtPct(j.perf.retSincePct)}</td>
                    <td
                      className="mono"
                      style={{
                        fontSize: 11.5,
                        color: j.maePct != null ? downToken : 'var(--text-muted)',
                        fontWeight: j.maePct != null ? 700 : 400,
                      }}
                      title={
                        j.maePct != null
                          ? `按研判方向计算的可观测持有窗最大不利波动（MAE）${
                              j.observableWindowDays != null ? ` · 可观测窗 ${j.observableWindowDays} 交易日` : ''
                            }`
                          : '暂无有效可观测路径 MAE（绝不填 0%）'
                      }
                    >
                      {fmtPct(j.maePct)}
                      {j.observableWindowDays != null && j.maePct != null && (
                        <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 400, marginLeft: 3 }}>
                          ({j.observableWindowDays}d)
                        </span>
                      )}
                    </td>
                    <td className="mono" style={{ fontSize: 11.5 }}>
                      {j.perf.matched ? (
                        <>
                          <span style={{ color: upToken }}>{fmtPct(j.perf.maxGainPct)}</span> /{' '}
                          <span style={{ color: downToken }}>{fmtPct(j.perf.maxAdverseFromEntryPct)}</span>
                        </>
                      ) : (
                        '--'
                      )}
                    </td>
                    <td>
                      {fmtPct(j.perf.maxDrawdownPct)}
                    </td>
                    <td>
                      {j.hypothesisAlerts.some((h) => h.calendarPending) && <span className="badge badge-amber">交易日历待核</span>}
                      {j.dueCount > 0 ? (
                        <span className="badge badge-crimson">{j.dueCount}条已到期</span>
                      ) : j.soonCount > 0 ? (
                        <span className="badge badge-amber">{j.soonCount}条临期</span>
                      ) : (
                        <span className="badge badge-muted">{j.hypothesisAlerts.length}条跟踪</span>
                      )}
                    </td>
                    <td>
                      {j.secid && onOpenTechnical && (
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          style={{ padding: '2px 6px', fontSize: 11 }}
                          onClick={() => onOpenTechnical(j.secid)}
                        >
                          <Crosshair size={11} /> 技术图
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 否决观察池明细表 */}
      <div className="panel">
        <div className="panel-header">
          <h3 className="panel-title">否决 / 放弃观察池（Veto Ledger · 共 {data?.vetos.length || 0} 条）</h3>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setShowVetoForm(true)}>
            <Plus size={13} /> 新增否决记录
          </button>
        </div>
        {(data?.vetos || []).length === 0 ? (
          <div className="panel-pad" style={{ textAlign: 'center', color: 'var(--text-muted)', fontSize: 13 }}>
            暂无否决记录。每当你看完一只票决定“不买/放弃”时，花 10 秒记下放弃理由与触发卡号，系统会自动追踪其 T+5/T+20 涨跌，用客观数据检验你的筛选标准！
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="data-table">
              <thead>
                <tr>
                  <th>日期 / 标的</th>
                  <th>类型 / 方向</th>
                  <th>否决硬理由 & 卡号</th>
                  <th>否决后 T+5</th>
                  <th>否决后 T+20</th>
                  <th>至今涨跌</th>
                  <th>T+20 否决结果</th>
                  <th style={{ width: 52 }}>删</th>
                </tr>
              </thead>
              <tbody>
                {data!.vetos.map((v) => (
                  <tr key={v.id}>
                    <td>
                      <strong>{v.resolvedName || v.name || v.code}</strong>
                      <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                        {v.date} · {v.code}
                      </div>
                    </td>
                    <td>
                      <span className={`badge ${v.vetoType === 'veto' ? 'badge-crimson' : v.vetoType === 'missed' ? 'badge-amber' : 'badge-muted'}`} style={{ fontSize: 10.5 }}>
                        {v.vetoType === 'veto' ? '红线否决' : v.vetoType === 'missed' ? '踏空记录' : '观察放弃'}
                      </span>
                      {v.direction && <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 2 }}>{v.direction}</div>}
                    </td>
                    <td style={{ fontSize: 12, maxWidth: 320 }}>
                      <div>{v.reason}</div>
                      {(v.cardIds || []).length > 0 && (
                        <div style={{ display: 'flex', gap: 4, marginTop: 3, flexWrap: 'wrap' }}>
                          {v.cardIds.map((cid) => (
                            <button
                              key={cid}
                              type="button"
                              className="ref-chip ref-chip-method"
                              onClick={() => onOpenEntity({ kind: 'methodology', id: cid.padStart(3, '0') })}
                            >
                              卡{cid}
                            </button>
                          ))}
                        </div>
                      )}
                    </td>
                    <td className="mono" style={pctStyle(v.perf?.retT5Pct)}>{fmtPct(v.perf?.retT5Pct)}</td>
                    <td className="mono" style={pctStyle(v.perf?.retT20Pct)}>{fmtPct(v.perf?.retT20Pct)}</td>
                    <td className="mono" style={pctStyle(v.perf?.retSincePct)}>{fmtPct(v.perf?.retSincePct)}</td>
                    <td>
                      <span
                        className={`badge ${
                          v.qualityLabel === '精准排雷'
                            ? 'badge-emerald'
                            : v.qualityLabel === '严重踏空/误杀'
                            ? 'badge-crimson'
                            : v.qualityLabel === '合理规避'
                            ? 'badge-teal'
                            : 'badge-amber'
                        }`}
                      >
                        {v.qualityLabel || '待验证'}
                      </span>
                    </td>
                    <td>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => handleDeleteVeto(v.id)}>
                        <Trash2 size={13} color="var(--crimson)" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
