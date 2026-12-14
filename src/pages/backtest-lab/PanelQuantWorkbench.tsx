import React from 'react';
import {
  Activity,
  Download,
  GitBranch,
  Layers,
  Loader2,
  Play,
  Plus,
  X,
} from 'lucide-react';
import { summarizeWalkForwardResult } from '../../components/BacktestReportView';
import { FactorResearchPanel, FrozenRankingPanel } from '../../components/Phase2QuantPanels';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  BackgroundJobDetail,
  QuantEnvStatus,
  QuantFactorDef,
  QuantFactorIcResponse,
  QuantMarket,
  QuantPrivateFundTemplate as PrivateFundTemplateDef,
  QuantWalkForwardObjective,
  QuantWalkForwardResult,
} from '../../types';
import type { StrategyFamily } from '../../types/quant-v2';
import {
  FACTOR_CATEGORY_LABELS,
  getFactorCategoryLabel,
  getFactorDesc,
  getFactorName,
  getTemplateDesc,
  getTemplateName,
  HARD_FILTER_FIELDS,
  isIcResultAtOrBeforeCutoff,
  isWfResultAtOrBeforeCutoff,
  UNIVERSE_OPTIONS_BY_MARKET,
  type PanelQuantConfig,
  type SubTab,
  type WalkForwardTarget,
} from './backtestHelpers';
import {
  ActiveJobsProgressStrip,
  FactorIcResultCard,
  WalkForwardResultCard,
} from './WalkForwardResultsCard';

export interface PanelQuantWorkbenchProps {
  workspaceRoot: string;
  market: QuantMarket;
  strategyName: string;
  setStrategyName: (v: string) => void;
  pfTemplates: PrivateFundTemplateDef[];
  pfFactors: QuantFactorDef[];
  factorMetaMap: Map<string, QuantFactorDef>;
  activePfTemplateId: string;
  panelQuant: PanelQuantConfig;
  setPanelQuant: React.Dispatch<React.SetStateAction<PanelQuantConfig>>;
  factorToAdd: string;
  setFactorToAdd: (v: string) => void;
  universeStatsMap: Map<string, { memberCount: number; syncedCount: number; updatedAt?: string }>;
  storedSymbolsCount: number;
  isReplaying: boolean;
  asOfDate: string | null;
  normalizedReplayCutoff: string;
  holdoutBlocked: boolean;
  family: StrategyFamily | null;
  familySpec: { strategyFamilyId?: string; holdoutStartDate?: string };
  env: QuantEnvStatus | null;
  icLoading: boolean;
  icResult: QuantFactorIcResponse | null;
  setIcResult: (v: QuantFactorIcResponse | null) => void;
  icForwardDays: number;
  setIcForwardDays: (v: number) => void;
  wfTrainDays: number;
  setWfTrainDays: (v: number) => void;
  wfTestDays: number;
  setWfTestDays: (v: number) => void;
  wfStepDays: number;
  setWfStepDays: (v: number) => void;
  wfObjective: QuantWalkForwardObjective;
  setWfObjective: (v: QuantWalkForwardObjective) => void;
  wfMinTrades: number;
  setWfMinTrades: (v: number) => void;
  wfEnableCheckpoint: boolean;
  setWfEnableCheckpoint: (v: boolean) => void;
  wfTarget: WalkForwardTarget | null;
  wfPolling: boolean;
  launchingWf: boolean;
  wfStatus: string;
  wfJob: BackgroundJobDetail | null;
  wfResult: QuantWalkForwardResult | null;
  setWfResult: (v: QuantWalkForwardResult | null) => void;
  launchingBt: boolean;
  btJob: BackgroundJobDetail | null;
  btJobId: string | null;
  btJobActive: boolean;
  btPollNotice: string;
  runningBtLabel: string;
  setSubTab: (tab: SubTab) => void;
  sanitizeUiJobText: (raw: string | null | undefined) => string;
  onLoadPrivateFundTemplate: (tpl: PrivateFundTemplateDef, targetMarket?: 'CN' | 'US', useUsLongShort?: boolean) => void;
  onRunFactorIc: () => void;
  onRunWalkForward: (researchWindow?: { strategyFamilyId?: string; holdoutStartDate?: string }) => void;
  onRunBacktest: () => void;
  buildPanelPayload: (researchWindow?: { strategyFamilyId?: string; holdoutStartDate?: string }) => Record<string, any>;
  onToast: (msg: string) => void;
}

export const PanelQuantWorkbench: React.FC<PanelQuantWorkbenchProps> = ({
  workspaceRoot,
  market,
  strategyName,
  setStrategyName,
  pfTemplates,
  pfFactors,
  factorMetaMap,
  activePfTemplateId,
  panelQuant,
  setPanelQuant,
  factorToAdd,
  setFactorToAdd,
  universeStatsMap,
  storedSymbolsCount,
  isReplaying,
  asOfDate,
  normalizedReplayCutoff,
  holdoutBlocked,
  family,
  familySpec,
  env,
  icLoading,
  icResult,
  setIcResult,
  icForwardDays,
  setIcForwardDays,
  wfTrainDays,
  setWfTrainDays,
  wfTestDays,
  setWfTestDays,
  wfStepDays,
  setWfStepDays,
  wfObjective,
  setWfObjective,
  wfMinTrades,
  setWfMinTrades,
  wfEnableCheckpoint,
  setWfEnableCheckpoint,
  wfTarget,
  wfPolling,
  launchingWf,
  wfStatus,
  wfJob,
  wfResult,
  setWfResult,
  launchingBt,
  btJob,
  btJobId,
  btJobActive,
  btPollNotice,
  runningBtLabel,
  setSubTab,
  sanitizeUiJobText,
  onLoadPrivateFundTemplate,
  onRunFactorIc,
  onRunWalkForward,
  onRunBacktest,
  buildPanelPayload,
  onToast,
}) => {
  const { lang, t, upColor, downColor } = useI18n();
  const replayLabel = asOfDate || t('回溯中', 'Replaying');

  return (
    <>
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title">
              <Layers size={14} /> {t('5 套私募经典多因子模板一键载入', 'Institutional Multi-Factor Templates')}
            </h2>
            <span className="cockpit-sheet-meta">{t('严格 PIT 披露时点 · 零未来函数动态调仓', 'Strict PIT Disclosures · Lookahead-Free Dynamic Rebalancing')}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <input
              className="input"
              style={{ width: 220, fontSize: 12, fontWeight: 600 }}
              value={strategyName}
              onChange={(e) => setStrategyName(e.target.value)}
              placeholder={t('策略名称', 'Strategy name')}
            />
            {market === 'US' && (
              <button
                type="button"
                className={`btn btn-sm ${panelQuant.portfolioMode === 'long_short' ? 'btn-primary' : ''}`}
                onClick={() => {
                  const revTpl = pfTemplates.find((tpl) => tpl.id === 'pf_short_reversal');
                  if (panelQuant.portfolioMode !== 'long_short' && activePfTemplateId === 'pf_short_reversal' && revTpl) {
                    onLoadPrivateFundTemplate(revTpl, 'US', true);
                  } else {
                    setPanelQuant((prev) => ({
                      ...prev,
                      portfolioMode: prev.portfolioMode === 'long_short' ? 'long_only' : 'long_short',
                      maxGrossExposurePct: prev.portfolioMode === 'long_short' ? 95 : 200,
                    }));
                  }
                }}
              >
                {panelQuant.portfolioMode === 'long_short'
                  ? t('已开启美股多空 (L/S)', 'US Long/Short Active (L/S)')
                  : t('切换美股多空 (L/S)', 'Switch to US Long/Short (L/S)')}
              </button>
            )}
          </div>
        </div>

        <div
          style={{
            padding: '12px 16px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 245px), 1fr))',
            gap: 8,
            borderBottom: '1px solid var(--border)',
          }}
        >
          {pfTemplates.map((tpl) => {
            const isActive = activePfTemplateId === tpl.id;
            const hasUsLs = Boolean(tpl.variants?.usLongShort);
            return (
              <div
                key={tpl.id}
                style={{
                  padding: '9px 10px',
                  borderRadius: 6,
                  border: `1px solid ${isActive ? 'var(--navy)' : 'var(--border)'}`,
                  background: isActive ? 'var(--navy-soft)' : 'var(--surface)',
                  display: 'flex',
                  flexDirection: 'column',
                  justifyContent: 'space-between',
                  gap: 6,
                }}
              >
                <div>
                  <div style={{ fontWeight: 700, fontSize: 12.5, color: isActive ? 'var(--navy)' : 'var(--text)' }}>
                    {getTemplateName(tpl, lang)}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 3, lineHeight: 1.4 }}>
                    {getTemplateDesc(tpl, lang)}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                  <button type="button" className="btn btn-sm" style={{ fontSize: 11 }} onClick={() => onLoadPrivateFundTemplate(tpl, 'CN')}>
                    {t('载入 A股', 'Load CN')}
                  </button>
                  <button type="button" className="btn btn-sm" style={{ fontSize: 11 }} onClick={() => onLoadPrivateFundTemplate(tpl, 'US')}>
                    {t('载入 美股', 'Load US')}
                  </button>
                  {hasUsLs && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ fontSize: 11, color: 'var(--navy)' }}
                      onClick={() => onLoadPrivateFundTemplate(tpl, 'US', true)}
                    >
                      {t('美股多空', 'US L/S')}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div
          style={{
            padding: '12px 16px',
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 170px), 1fr))',
            gap: 10,
            alignItems: 'end',
          }}
        >
          <div>
            <label className="field-label">{t('股票池 (Universe Pool)', 'Universe Pool')}</label>
            <select
              className="input mono"
              value={panelQuant.universeId}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, universeId: e.target.value }))}
            >
              {(UNIVERSE_OPTIONS_BY_MARKET[market === 'US' ? 'US' : 'CN'] || UNIVERSE_OPTIONS_BY_MARKET.CN).map((opt) => {
                const u = universeStatsMap.get(opt.id);
                return (
                  <option key={opt.id} value={opt.id}>
                    {lang === 'en' ? opt.labelEn : opt.label}
                    {u ? t(` [已同步${u.syncedCount}/${u.memberCount}]`, ` [Synced ${u.syncedCount}/${u.memberCount}]`) : ''}
                  </option>
                );
              })}
            </select>
          </div>
          <div>
            <label className="field-label">{t('本地同步状态', 'Local Sync Status')}</label>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, height: 34 }}>
              {(() => {
                const stat = universeStatsMap.get(panelQuant.universeId);
                if (panelQuant.universeId === 'duckdb_all') {
                  return (
                    <span className="badge badge-navy mono" style={{ fontSize: 11 }}>
                      {t(`本地全库 ${storedSymbolsCount} 序列`, `Local Store ${storedSymbolsCount} series`)}
                    </span>
                  );
                }
                if (stat && stat.syncedCount > 0) {
                  return (
                    <span className="badge badge-emerald mono" style={{ fontSize: 11 }}>
                      {t(`已同步 ${stat.syncedCount}/${stat.memberCount} 只`, `Synced ${stat.syncedCount}/${stat.memberCount}`)}
                    </span>
                  );
                }
                return (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={isReplaying}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${replayLabel}）下禁止跳转实时下载`, `Downloading live data is disabled in Replay Mode (${replayLabel})`)
                        : undefined
                    }
                    onClick={() => setSubTab('data')}
                  >
                    <Download size={11} /> {t('未同步，去一键下载', 'Not synced — Download')}
                  </button>
                );
              })()}
            </div>
          </div>
          <div>
            <label className="field-label">{t('最小因子覆盖度 (0~1)', 'Min Factor Coverage (0~1)')}</label>
            <input
              type="number"
              step="0.1"
              min={0}
              max={1}
              className="input mono"
              value={panelQuant.minFactorCoverage}
              onChange={(e) =>
                setPanelQuant((prev) => ({
                  ...prev,
                  minFactorCoverage: Math.max(0, Math.min(1, Number(e.target.value) || 0)),
                }))
              }
            />
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={panelQuant.neutralizeIndustry}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, neutralizeIndustry: e.target.checked }))}
              />
              {t('行业中性化 (Industry)', 'Industry Neutralization')}
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={panelQuant.neutralizeSize}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, neutralizeSize: e.target.checked }))}
              />
              {t('对数市值中性化 (Size)', 'Log-Size Neutralization')}
            </label>
          </div>
        </div>
      </section>

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title">
              {t(
                `多因子权重配置 (${Object.keys(panelQuant.factorWeights).length} / ${pfFactors.length} 因子)`,
                `Multi-Factor Weights (${Object.keys(panelQuant.factorWeights).length} / ${pfFactors.length} factors)`
              )}
            </h2>
            <span className="cockpit-sheet-meta">{t('按截面 MAD 去极值 + Z-Score 标准化加权打分', 'Cross-Sectional MAD Winsorization + Z-Score Composite')}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className="input"
              style={{ width: 230, fontSize: 12 }}
              value={factorToAdd}
              onChange={(e) => setFactorToAdd(e.target.value)}
            >
              {Object.keys(FACTOR_CATEGORY_LABELS).map((cat) => (
                <optgroup key={cat} label={getFactorCategoryLabel(cat, lang)}>
                  {pfFactors
                    .filter((f) => f.category === cat)
                    .map((f) => (
                      <option key={f.id} value={f.id}>
                        {getFactorName(f, f.id, lang)} ({f.id}) {f.direction > 0 ? '+' : '-'}
                      </option>
                    ))}
                </optgroup>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                if (!factorToAdd) return;
                setPanelQuant((prev) => ({
                  ...prev,
                  factorWeights: {
                    ...prev.factorWeights,
                    [factorToAdd]: prev.factorWeights[factorToAdd] ?? 0.2,
                  },
                }));
              }}
            >
              <Plus size={12} /> {t('添加因子', 'Add Factor')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const entries = Object.entries(panelQuant.factorWeights);
                const sum = entries.reduce((acc, [, v]) => acc + Math.abs(Number(v) || 0), 0);
                if (sum <= 0) return;
                const next: Record<string, number> = {};
                for (const [k, v] of entries) next[k] = Number((Number(v) / sum).toFixed(3));
                setPanelQuant((prev) => ({ ...prev, factorWeights: next }));
              }}
            >
              {t('归一化权重', 'Normalize Weights')}
            </button>
          </div>
        </div>

        <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 8, borderBottom: '1px solid var(--border)' }}>
          {Object.entries(panelQuant.factorWeights).map(([fid, weight]) => {
            const meta = factorMetaMap.get(fid);
            const fname = getFactorName(meta, fid, lang);
            const fdesc = getFactorDesc(meta, fid, lang);
            return (
              <div
                key={fid}
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'minmax(0, 1.4fr) minmax(0, 1fr) 64px 28px',
                  gap: 10,
                  alignItems: 'center',
                  fontSize: 12,
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <span style={{ fontWeight: 700 }}>{fname}</span>
                    <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                      {fid}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10,
                        color: (meta?.direction ?? 1) > 0 ? upColor : downColor,
                      }}
                    >
                      {(meta?.direction ?? 1) > 0 ? t('正向', 'Pos') : t('反向', 'Neg')}
                    </span>
                  </div>
                  {fdesc && (
                    <div style={{ fontSize: 10.5, color: 'var(--text-muted)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {fdesc}
                    </div>
                  )}
                </div>
                <input
                  type="range"
                  style={{ width: '100%', minWidth: 0 }}
                  aria-label={t(`${fname}权重`, `${fname} weight`)}
                  min={-1}
                  max={1}
                  step={0.05}
                  value={weight}
                  onChange={(e) =>
                    setPanelQuant((prev) => ({
                      ...prev,
                      factorWeights: { ...prev.factorWeights, [fid]: Number(e.target.value) },
                    }))
                  }
                />
                <input
                  type="number"
                  step={0.05}
                  className="input mono"
                  style={{ fontSize: 12, padding: '3px 6px' }}
                  value={weight}
                  onChange={(e) =>
                    setPanelQuant((prev) => ({
                      ...prev,
                      factorWeights: { ...prev.factorWeights, [fid]: Number(e.target.value) || 0 },
                    }))
                  }
                />
                <button
                  type="button"
                  className="cockpit-util-btn"
                  style={{ padding: 4 }}
                  title={t('移除因子', 'Remove factor')}
                  onClick={() =>
                    setPanelQuant((prev) => {
                      const next = { ...prev.factorWeights };
                      delete next[fid];
                      return { ...prev, factorWeights: next };
                    })
                  }
                >
                  <X size={13} color="var(--crimson)" />
                </button>
              </div>
            );
          })}
        </div>

        <div style={{ padding: '12px 16px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <span style={{ fontWeight: 700, fontSize: 12.5 }}>{t('硬过滤条件与股票池清洁规则', 'Hard Filters & Universe Hygiene')}</span>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() =>
                setPanelQuant((prev) => ({
                  ...prev,
                  filters: [...prev.filters, { field: 'pe_ttm', op: '<=', value: 30 }],
                }))
              }
            >
              <Plus size={12} /> {t('添加硬过滤规则', 'Add Hard Filter')}
            </button>
          </div>
          {panelQuant.filters.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginBottom: 10 }}>
              {panelQuant.filters.map((rule, idx) => (
                <div key={idx} style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                  <select
                    className="input"
                    style={{ width: 175, fontSize: 12 }}
                    value={rule.field}
                    onChange={(e) =>
                      setPanelQuant((prev) => ({
                        ...prev,
                        filters: prev.filters.map((r, i) => (i === idx ? { ...r, field: e.target.value } : r)),
                      }))
                    }
                  >
                    {HARD_FILTER_FIELDS.map((ff) => (
                      <option key={ff.value} value={ff.value}>
                        {lang === 'en' ? ff.labelEn : ff.label}
                      </option>
                    ))}
                  </select>
                  <select
                    className="input mono"
                    style={{ width: 76, fontSize: 12 }}
                    value={rule.op}
                    onChange={(e) =>
                      setPanelQuant((prev) => ({
                        ...prev,
                        filters: prev.filters.map((r, i) => (i === idx ? { ...r, op: e.target.value as any } : r)),
                      }))
                    }
                  >
                    {['>=', '<=', '>', '<', '==', '!='].map((op) => (
                      <option key={op} value={op}>
                        {op}
                      </option>
                    ))}
                  </select>
                  <input
                    type="number"
                    step="any"
                    className="input mono"
                    style={{ width: 105, fontSize: 12 }}
                    value={rule.value}
                    onChange={(e) =>
                      setPanelQuant((prev) => ({
                        ...prev,
                        filters: prev.filters.map((r, i) => (i === idx ? { ...r, value: Number(e.target.value) } : r)),
                      }))
                    }
                  />
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    onClick={() =>
                      setPanelQuant((prev) => ({
                        ...prev,
                        filters: prev.filters.filter((_, i) => i !== idx),
                      }))
                    }
                  >
                    <X size={13} color="var(--crimson)" />
                  </button>
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(135px, 1fr))', gap: 8, alignItems: 'end' }}>
            <div>
              <label className="field-label">{t('5日均成交额下限 (万)', 'Min 5D Avg Turnover (10k)')}</label>
              <input
                type="number"
                className="input mono"
                value={panelQuant.minAmountWan}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, minAmountWan: Number(e.target.value) }))}
              />
            </div>
            <div>
              <label className="field-label">{t('上市天数下限 (日)', 'Min Listing Days')}</label>
              <input
                type="number"
                className="input mono"
                value={panelQuant.minListDays}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, minListDays: Number(e.target.value) }))}
              />
            </div>
            <div>
              <label className="field-label">{t('股价下限 / 上限', 'Min / Max Price')}</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <input
                  type="number"
                  className="input mono"
                  style={{ minWidth: 0 }}
                  placeholder={t('下限', 'Min')}
                  value={panelQuant.minPrice || ''}
                  onChange={(e) => setPanelQuant((prev) => ({ ...prev, minPrice: Number(e.target.value) || 0 }))}
                />
                <input
                  type="number"
                  className="input mono"
                  style={{ minWidth: 0 }}
                  placeholder={t('上限', 'Max')}
                  value={panelQuant.maxPrice || ''}
                  onChange={(e) => setPanelQuant((prev) => ({ ...prev, maxPrice: Number(e.target.value) || 0 }))}
                />
              </div>
            </div>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, height: 34, fontSize: 12, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={panelQuant.excludeSt}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, excludeSt: e.target.checked }))}
              />
              {t('排除 ST / 退市警示股', 'Exclude ST / Delisting Risk')}
            </label>
          </div>
        </div>
      </section>

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <h2 className="cockpit-sheet-title">{t('调仓缓冲、组合权重分配与风控择时', 'Rebalancing Buffer, Allocation & Risk Timing')}</h2>
          <div className="cockpit-sheet-right" style={{ gap: 8 }}>
            <button type="button" className="btn btn-sm" disabled={icLoading || !env?.available} onClick={onRunFactorIc}>
              {icLoading ? <Loader2 size={12} className="spin" /> : <Activity size={12} />}
              {t('因子 IC / 5分组检验', 'Factor IC / Quantiles')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isReplaying || launchingWf || wfPolling || !env?.available}
              title={
                isReplaying
                  ? t(`历史回溯态（${replayLabel}）下已静默 Walk-Forward 滚动验证`, `Walk-Forward validation is muted in Replay Mode (${replayLabel})`)
                  : undefined
              }
              onClick={() =>
                holdoutBlocked
                  ? onToast(t('开发窗或家族状态禁止滚动验证', 'Walk-Forward is blocked by current dev window or family status'))
                  : onRunWalkForward(familySpec)
              }
            >
              {launchingWf || wfPolling ? <Loader2 size={12} className="spin" /> : <GitBranch size={12} />}
              {launchingWf
                ? t('正在启动…', 'Starting...')
                : wfPolling
                ? wfJob
                  ? `WF ${Math.round(wfJob.pct || 0)}%`
                  : t('查询验证进度…', 'Checking WF...')
                : t('Walk-Forward 验证', 'Walk-Forward')}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={holdoutBlocked || isReplaying || launchingBt || btJobActive || !env?.available}
              title={
                isReplaying
                  ? t(`历史回溯态（${replayLabel}）下禁止启动私募动态回测任务`, `Dynamic backtest is disabled in Replay Mode (${replayLabel})`)
                  : undefined
              }
              onClick={onRunBacktest}
            >
              {launchingBt || btJobActive ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
              {btJobActive ? runningBtLabel : t('启动私募动态回测', 'Run Dynamic Backtest')}
            </button>
          </div>
        </div>

        <div style={{ padding: '12px 16px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(145px, 1fr))', gap: 10 }}>
          <div>
            <label className="field-label">{t('调仓周期', 'Rebalance Schedule')}</label>
            <select
              className="input"
              value={panelQuant.rebalanceSchedule}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, rebalanceSchedule: e.target.value as any }))}
            >
              <option value="interval">{t('按固定交易日间隔', 'Fixed Trading Days')}</option>
              <option value="weekly">{t('每周首个交易日', 'Weekly (1st Trading Day)')}</option>
              <option value="monthly">{t('每月首个交易日', 'Monthly (1st Trading Day)')}</option>
              <option value="daily">{t('每日调仓', 'Daily Rebalance')}</option>
            </select>
          </div>
          {panelQuant.rebalanceSchedule === 'interval' && (
            <div>
              <label className="field-label">{t('调仓间隔 (交易日)', 'Interval (Trading Days)')}</label>
              <input
                type="number"
                min={1}
                max={120}
                className="input mono"
                value={panelQuant.rebalanceDays}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, rebalanceDays: Math.max(1, Number(e.target.value) || 5) }))}
              />
            </div>
          )}
          <div>
            <label className="field-label">{t('买入前 N / 缓冲保留 M', 'Buy Top N / Hold Buffer M')}</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                type="number"
                min={1}
                max={100}
                className="input mono"
                style={{ minWidth: 0 }}
                value={panelQuant.buyTopN}
                onChange={(e) => {
                  const n = Math.max(1, Number(e.target.value) || 10);
                  setPanelQuant((prev) => ({ ...prev, buyTopN: n, holdTopM: Math.max(n, prev.holdTopM) }));
                }}
              />
              <input
                type="number"
                min={panelQuant.buyTopN}
                max={200}
                className="input mono"
                style={{ minWidth: 0 }}
                value={panelQuant.holdTopM}
                onChange={(e) =>
                  setPanelQuant((prev) => ({ ...prev, holdTopM: Math.max(prev.buyTopN, Number(e.target.value) || prev.buyTopN) }))
                }
              />
            </div>
          </div>
          <div>
            <label className="field-label">{t('再平衡漂移阈值 (%)', 'Rebalance Drift Band (%)')}</label>
            <input
              type="number"
              step="0.5"
              min={0}
              max={20}
              className="input mono"
              value={panelQuant.driftBandPct}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, driftBandPct: Math.max(0, Number(e.target.value)) }))}
            />
          </div>
          <div>
            <label className="field-label">{t('权重分配器 (Allocator)', 'Portfolio Allocator')}</label>
            <select
              className="input"
              value={panelQuant.allocator}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, allocator: e.target.value as any }))}
            >
              <option value="equal_weight">{t('等权 (Equal Weight)', 'Equal Weight')}</option>
              <option value="score_weighted">{t('因子分数加权 (Score)', 'Score Weighted')}</option>
              <option value="inverse_volatility">{t('反波动率 (Inv-Vol)', 'Inverse Volatility')}</option>
              <option value="vol_target">{t('目标波动率 (Vol Target)', 'Volatility Target')}</option>
              <option value="risk_parity">{t('风险平价 (ERC Risk Parity)', 'ERC Risk Parity')}</option>
              <option value="fractional_kelly">{t('分数凯利 (Frac-Kelly)', 'Fractional Kelly')}</option>
            </select>
          </div>
          {(panelQuant.allocator === 'vol_target' || panelQuant.allocator === 'risk_parity') && (
            <div>
              <label className="field-label">{t('目标年化波动率 (%)', 'Target Ann. Volatility (%)')}</label>
              <input
                type="number"
                step="1"
                min={2}
                max={60}
                className="input mono"
                value={panelQuant.targetAnnualVolPct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, targetAnnualVolPct: Number(e.target.value) || 10 }))}
              />
            </div>
          )}
          {panelQuant.allocator === 'fractional_kelly' && (
            <div>
              <label className="field-label">{t('凯利缩放系数 (0~1)', 'Kelly Fraction (0~1)')}</label>
              <input
                type="number"
                step="0.05"
                min={0.05}
                max={1}
                className="input mono"
                value={panelQuant.kellyFraction}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, kellyFraction: Number(e.target.value) || 0.25 }))}
              />
            </div>
          )}
          <div>
            <label className="field-label">{t('单票 / 行业 / 总敞口 (%)', 'Pos / Sector / Gross Cap (%)')}</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('单票上限 %', 'Max single position %')}
                value={panelQuant.maxPositionPct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, maxPositionPct: Number(e.target.value) || 15 }))}
              />
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('行业上限 %', 'Max sector weight %')}
                value={panelQuant.maxSectorPct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, maxSectorPct: Number(e.target.value) || 25 }))}
              />
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('最大总敞口 %', 'Max gross exposure %')}
                value={panelQuant.maxGrossExposurePct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, maxGrossExposurePct: Number(e.target.value) || 95 }))}
              />
            </div>
          </div>
          <div>
            <label className="field-label">{t('大盘均线择时 / 防御仓位%', 'Regime MA / Defensive %')}</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                placeholder={t('MA窗口(0关)', 'MA win (0=off)')}
                value={panelQuant.regimeMaWindow}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, regimeMaWindow: Math.max(0, Number(e.target.value)) }))}
              />
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                placeholder={t('防御%', 'Def %')}
                value={panelQuant.defensiveExposurePct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, defensiveExposurePct: Number(e.target.value) || 30 }))}
              />
            </div>
          </div>
          <div>
            <label className="field-label">{t('防御资产 (可选)', 'Defensive Asset (Optional)')}</label>
            <input
              className="input mono"
              placeholder={market === 'US' ? t('如 SHY.US', 'e.g. SHY.US') : t('如 511010.SH', 'e.g. 511010.SH')}
              value={panelQuant.defensiveSymbol}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, defensiveSymbol: e.target.value }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="panel-dd-trigger">
              {t('回撤降仓触发 (%)', 'DD De-Risk Trigger (%)')}
            </label>
            <input
              type="number"
              className="input mono"
              id="panel-dd-trigger"
              min={0}
              step="any"
              title={t('0 表示关闭回撤降仓', '0 disables drawdown de-risking')}
              value={panelQuant.ddReduceTriggerPct}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, ddReduceTriggerPct: Math.max(0, Number(e.target.value)) }))}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="panel-dd-recovery">
              {t('回撤恢复线 (%)', 'DD Recovery Threshold (%)')}
            </label>
            <input
              id="panel-dd-recovery"
              type="number"
              min={0}
              max={panelQuant.ddReduceTriggerPct}
              step="any"
              className="input mono"
              placeholder={t('默认触发线的一半', 'Default: half of trigger')}
              value={panelQuant.ddRecoverPct}
              onChange={(e) =>
                setPanelQuant((prev) => ({
                  ...prev,
                  ddRecoverPct: e.target.value === '' ? '' : Number(e.target.value),
                }))
              }
            />
          </div>
          <div>
            <label className="field-label">{t('ADV上限% / 冲击bps / 重试天', 'ADV Cap% / Impact bps / Retry D')}</label>
            <div style={{ display: 'flex', gap: 4 }}>
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('单日成交额参与上限 %', 'Max daily ADV participation %')}
                value={panelQuant.maxAdvParticipationPct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, maxAdvParticipationPct: Number(e.target.value) }))}
              />
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('平方根冲击系数 bps', 'Square-root market impact coeff (bps)')}
                value={panelQuant.impactCoeffBps}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, impactCoeffBps: Number(e.target.value) }))}
              />
              <input
                type="number"
                className="input mono"
                style={{ minWidth: 0 }}
                title={t('涨跌停重试有效期 (交易日)', 'Limit-hit retry TTL (trading days)')}
                value={panelQuant.retryTtlDays}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, retryTtlDays: Math.max(0, Number(e.target.value)) }))}
              />
            </div>
          </div>
        </div>

        {market === 'US' && panelQuant.portfolioMode === 'long_short' && (
          <div
            style={{
              padding: '10px 16px',
              borderTop: '1px solid var(--border)',
              background: 'var(--bg-soft)',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
              gap: 8,
            }}
          >
            <div>
              <label className="field-label">{t('多头杠杆 (longGross)', 'Long Gross')}</label>
              <input
                type="number"
                step="0.1"
                className="input mono"
                value={panelQuant.longGross}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, longGross: Number(e.target.value) || 1 }))}
              />
            </div>
            <div>
              <label className="field-label">{t('空头杠杆 (shortGross)', 'Short Gross')}</label>
              <input
                type="number"
                step="0.1"
                className="input mono"
                value={panelQuant.shortGross}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, shortGross: Number(e.target.value) || 1 }))}
              />
            </div>
            <div>
              <label className="field-label">{t('年化融券费率 (%)', 'Annual Short Borrow Rate (%)')}</label>
              <input
                type="number"
                step="0.5"
                className="input mono"
                value={panelQuant.shortBorrowAnnualRatePct}
                onChange={(e) => setPanelQuant((prev) => ({ ...prev, shortBorrowAnnualRatePct: Number(e.target.value) || 0 }))}
              />
            </div>
            <div>
              <label className="field-label">{t('做空前 N / 缓冲 M', 'Short Top N / Buffer M')}</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <input
                  type="number"
                  className="input mono"
                  style={{ minWidth: 0 }}
                  value={panelQuant.shortTopN}
                  onChange={(e) => setPanelQuant((prev) => ({ ...prev, shortTopN: Math.max(1, Number(e.target.value) || 10) }))}
                />
                <input
                  type="number"
                  className="input mono"
                  style={{ minWidth: 0 }}
                  value={panelQuant.shortHoldTopM}
                  onChange={(e) =>
                    setPanelQuant((prev) => ({
                      ...prev,
                      shortHoldTopM: Math.max(prev.shortTopN, Number(e.target.value) || prev.shortTopN),
                    }))
                  }
                />
              </div>
            </div>
          </div>
        )}

        <div
          style={{
            padding: '9px 16px',
            borderTop: '1px solid var(--border)',
            display: 'flex',
            gap: 14,
            flexWrap: 'wrap',
            alignItems: 'center',
            fontSize: 11.5,
            color: 'var(--text-secondary)',
          }}
        >
          <span className="mono">
            {t('IC前瞻', 'IC Horizon')}
            <input
              type="number"
              min={1}
              max={60}
              className="input mono"
              style={{ width: 52, margin: '0 4px', padding: '2px 5px', fontSize: 11.5 }}
              value={icForwardDays}
              onChange={(e) => setIcForwardDays(Math.max(1, Number(e.target.value) || 5))}
            />
            {t('日', 'd')}
          </span>
          <span className="mono">
            {t('WF 训练/测试/步长', 'WF Train/Test/Step')}
            <input
              type="number"
              className="input mono"
              style={{ width: 56, margin: '0 3px', padding: '2px 5px', fontSize: 11.5 }}
              value={wfTrainDays}
              onChange={(e) => setWfTrainDays(Math.max(20, Number(e.target.value) || 126))}
            />
            /
            <input
              type="number"
              className="input mono"
              style={{ width: 52, margin: '0 3px', padding: '2px 5px', fontSize: 11.5 }}
              value={wfTestDays}
              onChange={(e) => setWfTestDays(Math.max(10, Number(e.target.value) || 63))}
            />
            /
            <input
              type="number"
              className="input mono"
              style={{ width: 52, margin: '0 3px', padding: '2px 5px', fontSize: 11.5 }}
              value={wfStepDays}
              onChange={(e) => setWfStepDays(Math.max(10, Number(e.target.value) || 63))}
            />
            {t('日', 'd')}
          </span>
          <select
            className="input"
            style={{ width: 125, padding: '2px 6px', fontSize: 11.5 }}
            value={wfObjective}
            onChange={(e) => setWfObjective(e.target.value as QuantWalkForwardObjective)}
          >
            <option value="sharpe">{t('目标: Sharpe', 'Obj: Sharpe')}</option>
            <option value="icir">{t('目标: ICIR', 'Obj: ICIR')}</option>
            <option value="rankIcir">{t('目标: RankICIR', 'Obj: RankICIR')}</option>
          </select>
          <span className="mono" title={t('训练集最小成交笔数门槛（防 1–2 笔成交刷出虚高夏普）', 'Min training trades threshold to prevent spurious high Sharpe')}>
            {t('最小成交', 'Min Trades')}
            <input
              type="number"
              min={0}
              className="input mono"
              style={{ width: 52, margin: '0 4px', padding: '2px 5px', fontSize: 11.5 }}
              value={wfMinTrades}
              onChange={(e) => setWfMinTrades(Math.max(0, Number(e.target.value) || 0))}
            />
            {t('笔', '')}
          </span>
          <label
            style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}
            title={t('开启后每折持久化至本地索引库，中断重跑自动续传', 'Persist each fold locally to allow resuming after interruption')}
          >
            <input type="checkbox" checked={wfEnableCheckpoint} onChange={(e) => setWfEnableCheckpoint(e.target.checked)} />
            {t('断点续传', 'Checkpoints')}
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer' }}>
            <input
              type="checkbox"
              checked={panelQuant.includeWalkForward}
              onChange={(e) => setPanelQuant((prev) => ({ ...prev, includeWalkForward: e.target.checked }))}
            />
            {t('回测附带 Walk-Forward 报告', 'Attach Walk-Forward Report')}
          </label>
        </div>

        {wfStatus &&
          (() => {
            const wfStatusSummary = wfResult ? summarizeWalkForwardResult(wfResult) : null;
            const statusColor =
              wfStatusSummary?.tone === 'error'
                ? 'var(--crimson)'
                : wfStatusSummary?.tone === 'warning'
                ? 'var(--amber)'
                : 'var(--text-secondary)';
            return (
              <div
                role="status"
                style={{
                  padding: '6px 16px',
                  color: statusColor,
                  fontWeight: wfStatusSummary && !wfStatusSummary.isComplete ? 600 : undefined,
                }}
              >
                {sanitizeUiJobText(wfStatus)}
              </div>
            );
          })()}

        <ActiveJobsProgressStrip
          isReplaying={isReplaying}
          btPollNotice={btPollNotice}
          btJob={btJob}
          btJobId={btJobId}
          wfJob={wfJob}
          sanitizeUiJobText={sanitizeUiJobText}
        />
      </section>

      {isReplaying &&
        ((icResult && !isIcResultAtOrBeforeCutoff(icResult, normalizedReplayCutoff)) ||
          (wfResult && !isWfResultAtOrBeforeCutoff(wfResult, normalizedReplayCutoff)) ||
          wfPolling ||
          Boolean(wfTarget)) && (
          <section className="cockpit-sheet" style={{ padding: 12 }}>
            <ReplayMuteNotice moduleName={t('因子 IC / Walk-Forward 样本外滚动验证', 'Factor IC / Walk-Forward Validation')} />
          </section>
        )}

      {icResult && (!isReplaying || isIcResultAtOrBeforeCutoff(icResult, normalizedReplayCutoff)) && (
        <FactorIcResultCard icResult={icResult} onClose={() => setIcResult(null)} />
      )}

      {!isReplaying && !holdoutBlocked && (
        <FactorResearchPanel
          key={workspaceRoot + market + panelQuant.universeId}
          spec={() => buildPanelPayload(familySpec)}
          holdoutStart={family?.holdoutStartDate}
        />
      )}
      {!isReplaying && <FrozenRankingPanel key={workspaceRoot + market} spec={() => buildPanelPayload()} />}

      {wfResult && (!isReplaying || isWfResultAtOrBeforeCutoff(wfResult, normalizedReplayCutoff)) && (
        <WalkForwardResultCard wfResult={wfResult} onClose={() => setWfResult(null)} />
      )}
    </>
  );
};
