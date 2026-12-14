import React from 'react';
import {
  Code2,
  Download,
  Loader2,
  Play,
  Plus,
  Radio,
  Save,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import { StrategyRuleBuilder } from '../../components/StrategyRuleBuilder';
import { CRYPTO_ENABLED } from '../../config/edition';
import { useI18n } from '../../i18n';
import type {
  BackgroundJobDetail,
  QuantSeriesItem,
  QuantEnvStatus,
  QuantFactorDef,
  QuantFactorIcResponse,
  QuantMarket,
  QuantPrivateFundTemplate as PrivateFundTemplateDef,
  QuantStrategyItem,
  QuantWalkForwardObjective,
  QuantWalkForwardResult,
  VisualRuleConfig,
} from '../../types';
import type { StrategyFamily } from '../../types/quant-v2';
import {
  CN_CORE_UNIVERSE_PRESETS,
  MARKET_PRESETS,
  type PanelQuantConfig,
  type SubTab,
  type WalkForwardTarget,
} from './backtestHelpers';
import { PanelQuantWorkbench } from './PanelQuantWorkbench';
import { ActiveJobsProgressStrip } from './WalkForwardResultsCard';

export interface StrategyWorkspaceTabProps {
  workspaceRoot: string;
  strategies: QuantStrategyItem[];
  selectedStrategyId: string;
  setSelectedStrategyId: (id: string) => void;
  strategyName: string;
  setStrategyName: (v: string) => void;
  strategyDesc: string;
  setStrategyDesc: (v: string) => void;
  strategyMode: 'python' | 'visual';
  setStrategyMode: (m: 'python' | 'visual') => void;
  strategyCode: string;
  setStrategyCode: (v: string) => void;
  setCardRefs: (refs: string[]) => void;
  visualRule: VisualRuleConfig;
  setVisualRule: (r: VisualRuleConfig) => void;
  setCardModalOpen: (v: boolean) => void;
  market: QuantMarket;
  universeMode: 'explicit' | 'duckdb_all' | 'screener' | 'panel_quant';
  setUniverseMode: (m: 'explicit' | 'duckdb_all' | 'screener' | 'panel_quant') => void;
  eventFullA: boolean;
  setEventFullA: (value: boolean) => void;
  symbolsText: string;
  setSymbolsText: (v: string) => void;
  storedSymbolsForMarket: QuantSeriesItem[];
  screenerTopK: number;
  setScreenerTopK: (v: number) => void;
  screenerRebalDays: number;
  setScreenerRebalDays: (v: number) => void;
  screenerRankBy: string;
  setScreenerRankBy: (v: string) => void;
  screenerRequireMaBull: boolean;
  setScreenerRequireMaBull: (v: boolean) => void;
  screenerPureRotation: boolean;
  setScreenerPureRotation: (v: boolean) => void;
  screenerMinAmtWan: number;
  setScreenerMinAmtWan: (v: number) => void;
  startDate: string;
  setStartDate: (v: string) => void;
  effectiveEndDate: string;
  setEndDate: (v: string) => void;
  initialCash: number;
  setInitialCash: (v: number) => void;
  benchmark: string;
  setBenchmark: (v: string) => void;
  matchMode: 'next_open' | 'close';
  setMatchMode: (v: 'next_open' | 'close') => void;
  freq: string;
  setFreq: (v: string) => void;
  adjust: string;
  setAdjust: (v: string) => void;
  maxPositionPct: number;
  setMaxPositionPct: (v: number) => void;
  maxTotalExposurePct: number;
  setMaxTotalExposurePct: (v: number) => void;
  maxSectorPct: string;
  setMaxSectorPct: (v: string) => void;
  maxDailyLossPct: string;
  setMaxDailyLossPct: (v: string) => void;
  rebalanceTolerancePct: string;
  setRebalanceTolerancePct: (v: string) => void;
  stopLossPct: string;
  setStopLossPct: (v: string) => void;
  takeProfitPct: string;
  setTakeProfitPct: (v: string) => void;
  trailingAtrMult: string;
  setTrailingAtrMult: (v: string) => void;
  enableCard174Guard: boolean;
  setEnableCard174Guard: (v: boolean) => void;
  enableSentimentCap: boolean;
  setEnableSentimentCap: (v: boolean) => void;
  publishingLive: boolean;
  savingStrategy: boolean;
  pfTemplates: PrivateFundTemplateDef[];
  pfFactors: QuantFactorDef[];
  factorMetaMap: Map<string, QuantFactorDef>;
  activePfTemplateId: string;
  panelQuant: PanelQuantConfig;
  setPanelQuant: React.Dispatch<React.SetStateAction<PanelQuantConfig>>;
  factorToAdd: string;
  setFactorToAdd: (v: string) => void;
  universeStatsMap: Map<string, { memberCount: number; syncedCount: number; updatedAt?: string }>;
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
  onSelectStrategy: (s: QuantStrategyItem) => void;
  onDeleteStrategy: (id: string) => void;
  onMarketSwitch: (mk: QuantMarket) => void;
  onSyncSymbolsBatch: (syms: string[], label: string) => void;
  onImportWatchlistForMarket: () => void;
  onPublishCurrentStrategyToLive: () => void;
  onSaveStrategy: () => void;
  onCancelJob: (jobId: string) => void;
  onLoadPrivateFundTemplate: (tpl: PrivateFundTemplateDef, targetMarket?: 'CN' | 'US', useUsLongShort?: boolean) => void;
  onRunFactorIc: () => void;
  onRunWalkForward: (researchWindow?: { strategyFamilyId?: string; holdoutStartDate?: string }) => void;
  onRunBacktest: () => void;
  buildPanelPayload: (researchWindow?: { strategyFamilyId?: string; holdoutStartDate?: string }) => Record<string, any>;
  onToast: (msg: string) => void;
}

export const StrategyWorkspaceTab: React.FC<StrategyWorkspaceTabProps> = ({
  workspaceRoot,
  strategies,
  selectedStrategyId,
  setSelectedStrategyId,
  strategyName,
  setStrategyName,
  strategyDesc,
  setStrategyDesc,
  strategyMode,
  setStrategyMode,
  strategyCode,
  setStrategyCode,
  setCardRefs,
  visualRule,
  setVisualRule,
  setCardModalOpen,
  market,
  universeMode,
  setUniverseMode,
  eventFullA,
  setEventFullA,
  symbolsText,
  setSymbolsText,
  storedSymbolsForMarket,
  screenerTopK,
  setScreenerTopK,
  screenerRebalDays,
  setScreenerRebalDays,
  screenerRankBy,
  setScreenerRankBy,
  screenerRequireMaBull,
  setScreenerRequireMaBull,
  screenerPureRotation,
  setScreenerPureRotation,
  screenerMinAmtWan,
  setScreenerMinAmtWan,
  startDate,
  setStartDate,
  effectiveEndDate,
  setEndDate,
  initialCash,
  setInitialCash,
  benchmark,
  setBenchmark,
  matchMode,
  setMatchMode,
  freq,
  setFreq,
  adjust,
  setAdjust,
  maxPositionPct,
  setMaxPositionPct,
  maxTotalExposurePct,
  setMaxTotalExposurePct,
  maxSectorPct,
  setMaxSectorPct,
  maxDailyLossPct,
  setMaxDailyLossPct,
  rebalanceTolerancePct,
  setRebalanceTolerancePct,
  stopLossPct,
  setStopLossPct,
  takeProfitPct,
  setTakeProfitPct,
  trailingAtrMult,
  setTrailingAtrMult,
  enableCard174Guard,
  setEnableCard174Guard,
  enableSentimentCap,
  setEnableSentimentCap,
  publishingLive,
  savingStrategy,
  pfTemplates,
  pfFactors,
  factorMetaMap,
  activePfTemplateId,
  panelQuant,
  setPanelQuant,
  factorToAdd,
  setFactorToAdd,
  universeStatsMap,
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
  onSelectStrategy,
  onDeleteStrategy,
  onMarketSwitch,
  onSyncSymbolsBatch,
  onImportWatchlistForMarket,
  onPublishCurrentStrategyToLive,
  onSaveStrategy,
  onCancelJob,
  onLoadPrivateFundTemplate,
  onRunFactorIc,
  onRunWalkForward,
  onRunBacktest,
  buildPanelPayload,
  onToast,
}) => {
  const { lang, t } = useI18n();
  const replayLabel = asOfDate || t('回溯中', 'Replaying');
  const activeMarketPreset = MARKET_PRESETS[market];

  return (
    <div className="cockpit-side-split" style={{ gap: 16 }}>
      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title">{t('策略模板与自建库', 'Strategy Templates & Library')}</h2>
            <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              {strategies.length}
            </span>
          </div>
          <button
            type="button"
            className="cockpit-util-btn"
            style={{ padding: '3px 6px' }}
            title={t('新建空白可视化/Python策略', 'New blank Visual / Python strategy')}
            onClick={() => {
              setSelectedStrategyId('');
              setStrategyName(t('我的新策略', 'My New Strategy'));
              setStrategyDesc('');
              setCardRefs([]);
            }}
          >
            <Plus size={14} />
          </button>
        </div>

        <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
          <button
            type="button"
            className="btn btn-sm"
            style={{ width: '100%', justifyContent: 'center' }}
            onClick={() => setCardModalOpen(true)}
          >
            <Sparkles size={13} /> {t('从方法论卡片 AI 生成策略', 'AI Generate Strategy from Cards')}
          </button>
        </div>

        <div className="cockpit-ledger-list" style={{ maxHeight: 'clamp(240px, 40vh, 520px)', overflowY: 'auto' }}>
          {strategies.map((s) => {
            const active = s.id === selectedStrategyId;
            return (
              <div
                key={s.id}
                style={{
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 6,
                  borderBottom: '1px solid var(--border)',
                  background: active ? 'var(--navy-soft)' : 'transparent',
                  transition: 'background 0.12s ease',
                }}
              >
                <button
                  type="button"
                  onClick={() => onSelectStrategy(s)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    textAlign: 'left',
                    background: 'transparent',
                    border: 'none',
                    padding: '9px 12px',
                    cursor: 'pointer',
                    fontFamily: 'inherit',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
                    <span className={`cockpit-dot ${active ? 'cockpit-dot-navy' : 'cockpit-dot-muted'}`} />
                    <span
                      style={{
                        fontWeight: active ? 700 : 600,
                        fontSize: 12.5,
                        lineHeight: 1.35,
                        color: active ? 'var(--navy)' : 'var(--text)',
                        overflow: 'hidden',
                        textOverflow: 'ellipsis',
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {s.name}
                    </span>
                  </div>
                  <div
                    className="mono"
                    style={{
                      display: 'flex',
                      gap: 8,
                      marginTop: 4,
                      paddingLeft: 13,
                      flexWrap: 'wrap',
                      fontSize: 10.5,
                      color: 'var(--text-muted)',
                    }}
                  >
                    <span>
                      {(s as any).isPrivateFundPreset || (s as any).engineMode === 'quant_multi_factor'
                        ? t('私募多因子', 'Multi-Factor')
                        : s.builtin
                        ? t('内置模板', 'Built-in')
                        : s.mode === 'visual'
                        ? t('可视化规则', 'Visual Rule')
                        : 'Python'}
                    </span>
                    {(s.cardRefs || []).length > 0 && (
                      <span style={{ color: 'var(--amber)' }}>
                        {(s.cardRefs || []).map((cid) => t(`卡${cid}`, `#${cid}`)).join(' ')}
                      </span>
                    )}
                  </div>
                </button>

                {!s.builtin && (
                  <button
                    type="button"
                    className="cockpit-util-btn"
                    style={{ padding: '8px 8px', marginRight: 2 }}
                    disabled={isReplaying}
                    onClick={() => onDeleteStrategy(s.id)}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${replayLabel}）下禁止删除策略`, `Deleting strategies is disabled in Replay Mode (${replayLabel})`)
                        : t('删除策略', 'Delete Strategy')
                    }
                  >
                    <Trash2 size={12} color="var(--crimson)" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
        <section className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <div className="cockpit-sheet-title-group">
              <h2 className="cockpit-sheet-title">{t('市场与标的池', 'Market & Universe')}</h2>
              <div className="cockpit-action-group" role="group" aria-label={t('市场选择', 'Market Selection')}>
                {(Object.keys(MARKET_PRESETS) as QuantMarket[]).map((mk) => (
                  <button
                    key={mk}
                    type="button"
                    className="cockpit-seg-btn"
                    style={market === mk ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                    onClick={() => onMarketSwitch(mk)}
                  >
                    {lang === 'en' ? MARKET_PRESETS[mk]?.labelEn : MARKET_PRESETS[mk]?.label}
                  </button>
                ))}
              </div>
            </div>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {lang === 'en' ? activeMarketPreset?.badgeEn : activeMarketPreset?.badge}
            </span>
          </div>

          <div
            style={{
              padding: '7px 16px',
              borderBottom: '1px solid var(--border)',
              background: 'var(--bg-soft)',
              fontSize: 11.5,
              color: 'var(--text-secondary)',
              display: 'flex',
              alignItems: 'center',
              gap: 6,
            }}
          >
            <ShieldCheck size={12} style={{ color: 'var(--text-muted)', flexShrink: 0 }} />
            <span>
              {t('当前市场撮合规则：', 'Market Matching Rules: ')}
              {lang === 'en' ? activeMarketPreset?.rulesHintEn : activeMarketPreset?.rulesHint}
            </span>
          </div>

          <div
            style={{
              padding: '0 16px',
              borderBottom: '1px solid var(--border)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 8,
            }}
          >
            <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
              {[
                { id: 'panel_quant', label: t('私募多因子动态调仓 (Panel Quant)', 'Multi-Factor Panel Quant') },
                { id: 'explicit', label: t('指定标的池', 'Explicit Symbols') },
                {
                  id: 'duckdb_all',
                  label: t(`本地行情仓全库 (${storedSymbolsForMarket.length}只)`, `All Local Store (${storedSymbolsForMarket.length})`),
                },
                { id: 'screener', label: t('动态横截面选股轮动 (Top-K)', 'Dynamic Top-K Rotation') },
              ].map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`seg-tab ${universeMode === m.id ? 'active' : ''}`}
                  style={{ fontSize: 12 }}
                  onClick={() => {
                    setUniverseMode(m.id as any);
                    if (m.id === 'panel_quant' && market !== 'CN' && market !== 'US') {
                      onMarketSwitch('CN');
                    }
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>
            {market === 'CN' && (
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', padding: '4px 0' }}>
                {CN_CORE_UNIVERSE_PRESETS.map((p) => {
                  const presetLabel = lang === 'en' ? p.labelEn : p.label;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      className="cockpit-link-btn"
                      style={{ fontSize: 11.5 }}
                      disabled={isReplaying}
                      title={
                        isReplaying
                          ? t(`历史回溯态（${replayLabel}）下禁止批量下载实时行情`, `Batch downloading is disabled in Replay Mode (${replayLabel})`)
                          : t(
                              '批量下载这组核心龙头股的历史日K至本地行情仓，方便直接运行动态选股轮动回测',
                              'Batch sync historical daily bars for this core preset to run dynamic rotation backtests'
                            )
                      }
                      onClick={() => onSyncSymbolsBatch(p.symbols, presetLabel)}
                    >
                      <Download size={11} /> {t(`同步${presetLabel}`, `Sync ${presetLabel}`)}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {market === 'CN' && (universeMode === 'screener' || universeMode === 'duckdb_all') && (
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 16px' }}>
              <input type="checkbox" checked={eventFullA} onChange={(e) => setEventFullA(e.target.checked)} />
              {t('使用沪深全 A 股（按历史上市、退市日期选取普通股）', 'Use all Shanghai and Shenzhen A-shares listed during the test period')}
            </label>
          )}
          {universeMode === 'screener' && (
            <div
              style={{
                padding: '12px 16px',
                borderBottom: '1px solid var(--border)',
                background: 'var(--bg-soft)',
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))',
                gap: 10,
                fontSize: 11.5,
              }}
            >
              <div>
                <label className="field-label">{t('每期入选 Top K (只)', 'Top K Selection')}</label>
                <input
                  type="number"
                  className="input mono"
                  min={1}
                  max={30}
                  value={screenerTopK}
                  onChange={(e) => setScreenerTopK(Math.max(1, Number(e.target.value) || 5))}
                />
              </div>
              <div>
                <label className="field-label">
                  {t('轮动调仓周期（开市日；分钟回测按前一完整交易日排名）', 'Rebalance Period (Trading Days; Intraday ranks on prev full day)')}
                </label>
                <input
                  type="number"
                  className="input mono"
                  min={1}
                  max={60}
                  value={screenerRebalDays}
                  onChange={(e) => setScreenerRebalDays(Math.max(1, Number(e.target.value) || 5))}
                />
              </div>
              <div>
                <label className="field-label">{t('横截面选股排序因子', 'Cross-Sectional Ranking Factor')}</label>
                <select className="input" value={screenerRankBy} onChange={(e) => setScreenerRankBy(e.target.value)}>
                  <option value="momentum_20d">{t('20日动量最强', 'Strongest 20D Momentum')}</option>
                  <option value="momentum_5d">{t('5日短线强势', 'Strongest 5D Momentum')}</option>
                  <option value="breakout_20d">{t('20日新高突破强度', '20D High Breakout Strength')}</option>
                  <option value="volume_ratio">{t('放量倍数最高', 'Highest Volume Surge')}</option>
                  <option value="rsi_low">{t('低 RSI 超跌反弹', 'Low RSI Oversold Rebound')}</option>
                  <option value="amount">{t('成交额容量最大', 'Largest Turnover Capacity')}</option>
                </select>
              </div>
              <div>
                <label className="field-label">{t('日均成交额下限 (万元)', 'Min Avg Daily Turnover (10k)')}</label>
                <input
                  type="number"
                  className="input mono"
                  value={screenerMinAmtWan}
                  onChange={(e) => setScreenerMinAmtWan(Number(e.target.value) || 0)}
                />
              </div>
              <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 16, flexWrap: 'wrap', alignItems: 'center' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', color: 'var(--text-secondary)' }}>
                  <input type="checkbox" checked={screenerRequireMaBull} onChange={(e) => setScreenerRequireMaBull(e.target.checked)} />
                  {t('仅选多头趋势（收盘>MA20 且 MA5≥MA20）', 'Bullish trend only (Close > MA20 and MA5 ≥ MA20)')}
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, cursor: 'pointer', color: 'var(--text-secondary)' }}>
                  <input type="checkbox" checked={screenerPureRotation} onChange={(e) => setScreenerPureRotation(e.target.checked)} />
                  {t(
                    '纯因子轮动（入选即等权持有、跌出 Top-K 即卖出；取消则仅把入选股喂给下方择时策略）',
                    'Pure factor rotation (equal-weight Top-K, sell on exit; uncheck to feed selected symbols into timing strategy below)'
                  )}
                </label>
              </div>
            </div>
          )}

          {universeMode !== 'panel_quant' && !(market === 'CN' && eventFullA && universeMode !== 'explicit') && (
            <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
                <label className="field-label" style={{ marginBottom: 0 }}>
                  {universeMode === 'explicit'
                    ? t('回测标的池（逗号分隔，仅读取本地行情仓）', 'Backtest Symbols (comma-separated, read from local store)')
                    : t('候选股票池（留空 = 自动使用本地行情仓该市场全部已同步标的）', 'Candidate Pool (blank = all locally synced symbols for market)')}
                </label>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <button type="button" className="cockpit-link-btn" onClick={onImportWatchlistForMarket}>
                    {t(`一键导入 ${market} 自选股`, `Import ${market} Watchlist`)}
                  </button>
                  <button type="button" className="cockpit-link-btn" onClick={() => setSubTab('screener')}>
                    {t('去全市场选股器挑选 →', 'Pick in Screener →')}
                  </button>
                </div>
              </div>
              <input
                className="input mono"
                value={symbolsText}
                onChange={(e) => setSymbolsText(e.target.value)}
                placeholder={
                  universeMode === 'explicit'
                    ? CRYPTO_ENABLED
                      ? t('例如：300308.SZ, 002384.SZ 或 NVDA.US 或 BTC_USDT.CRYPTO', 'e.g. 300308.SZ, 002384.SZ or NVDA.US or BTC_USDT.CRYPTO')
                      : t('例如：300308.SZ, 002384.SZ 或 NVDA.US 或 00700.HK', 'e.g. 300308.SZ, 002384.SZ or NVDA.US or 00700.HK')
                    : t(
                        '留空将自动扫描本地行情仓该市场所有已同步标的（也可填子集代码缩小候选池）',
                        'Leave blank to use all locally synced symbols for this market (or specify a subset)'
                      )
                }
              />
              {storedSymbolsForMarket.length > 0 && (
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginTop: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>{t('本地已入库快选：', 'Quick Pick Stored:')}</span>
                  {storedSymbolsForMarket.slice(0, 12).map((it) => {
                    const inPool = symbolsText.toUpperCase().includes(it.symbol.toUpperCase());
                    return (
                      <button
                        key={it.symbol}
                        type="button"
                        className="mono"
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '2px 7px',
                          fontSize: 11,
                          borderRadius: 'var(--radius-xs)',
                          cursor: 'pointer',
                          border: `1px solid ${inPool ? 'var(--navy)' : 'var(--border)'}`,
                          background: inPool ? 'var(--navy-soft)' : 'transparent',
                          color: inPool ? 'var(--navy)' : 'var(--text-secondary)',
                          fontWeight: inPool ? 600 : 500,
                        }}
                        onClick={() => {
                          const list = symbolsText
                            .split(/[\s,，;；]+/)
                            .map((s) => s.trim())
                            .filter(Boolean);
                          const next = inPool
                            ? list.filter((s) => s.toUpperCase() !== it.symbol.toUpperCase())
                            : [...list, it.symbol];
                          setSymbolsText(next.join(', '));
                        }}
                      >
                        {inPool && <span className="cockpit-dot cockpit-dot-navy" />}
                        {it.symbol} {it.name && it.name !== it.symbol ? `· ${it.name}` : ''}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          <div
            style={{
              padding: '12px 16px 14px',
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))',
              gap: 10,
            }}
          >
            <div>
              <label className="field-label">{t('开始日期', 'Start Date')}</label>
              <input
                type="date"
                className="input mono"
                value={startDate}
                max={isReplaying && asOfDate ? asOfDate : undefined}
                onChange={(e) => {
                  const val = e.target.value;
                  setStartDate(isReplaying && asOfDate && val > asOfDate ? asOfDate : val);
                }}
              />
            </div>
            <div>
              <label className="field-label">
                {t('结束日期', 'End Date')}
                {isReplaying && asOfDate ? ` (≤ ${asOfDate})` : ''}
              </label>
              <input
                type="date"
                className="input mono"
                value={effectiveEndDate}
                max={isReplaying && asOfDate ? asOfDate : undefined}
                onChange={(e) => {
                  const val = e.target.value;
                  setEndDate(isReplaying && asOfDate && val > asOfDate ? asOfDate : val);
                }}
              />
            </div>
            <div>
              <label className="field-label">{t('初始资金', 'Initial Capital')}</label>
              <input
                type="number"
                className="input mono"
                step={10000}
                value={initialCash}
                onChange={(e) => setInitialCash(Math.max(1000, Number(e.target.value) || 100000))}
              />
            </div>
            <div>
              <label className="field-label">{t('对比基准', 'Benchmark')}</label>
              <input
                className="input mono"
                value={benchmark}
                onChange={(e) => setBenchmark(e.target.value)}
                placeholder={t('如 000300.SH / SPY.US', 'e.g. 000300.SH / SPY.US')}
              />
            </div>
            <div>
              <label className="field-label">{t('撮合模式', 'Execution Mode')}</label>
              <select className="input" value={matchMode} onChange={(e) => setMatchMode(e.target.value as 'next_open' | 'close')}>
                <option value="next_open">{t('次日开盘 (零未来函数·推荐)', 'Next Open (No Lookahead · Recommended)')}</option>
                <option value="close">{t('当日收盘 (极速近似)', 'Same-Day Close (Fast Approx)')}</option>
              </select>
            </div>
            <div>
              <label className="field-label">{t('周期 / 复权', 'Freq / Adjust')}</label>
              <div style={{ display: 'flex', gap: 4 }}>
                <select className="input" style={{ minWidth: 0 }} value={freq} onChange={(e) => setFreq(e.target.value)}>
                  <option value="1d">1d</option>
                  <option value="60m">60m</option>
                  <option value="15m">15m</option>
                  <option value="5m">5m</option>
                </select>
                <select className="input" style={{ minWidth: 0 }} value={adjust} onChange={(e) => setAdjust(e.target.value)}>
                  <option value="qfq">{t('前复权', 'Fwd Adj')}</option>
                  <option value="none">{t('不复权', 'Raw')}</option>
                </select>
              </div>
            </div>
          </div>
        </section>

        {universeMode === 'panel_quant' ? (
          <PanelQuantWorkbench
            workspaceRoot={workspaceRoot}
            market={market}
            strategyName={strategyName}
            setStrategyName={setStrategyName}
            pfTemplates={pfTemplates}
            pfFactors={pfFactors}
            factorMetaMap={factorMetaMap}
            activePfTemplateId={activePfTemplateId}
            panelQuant={panelQuant}
            setPanelQuant={setPanelQuant}
            factorToAdd={factorToAdd}
            setFactorToAdd={setFactorToAdd}
            universeStatsMap={universeStatsMap}
            storedSymbolsCount={storedSymbolsForMarket.length}
            isReplaying={isReplaying}
            asOfDate={asOfDate}
            normalizedReplayCutoff={normalizedReplayCutoff}
            holdoutBlocked={holdoutBlocked}
            family={family}
            familySpec={familySpec}
            env={env}
            icLoading={icLoading}
            icResult={icResult}
            setIcResult={setIcResult}
            icForwardDays={icForwardDays}
            setIcForwardDays={setIcForwardDays}
            wfTrainDays={wfTrainDays}
            setWfTrainDays={setWfTrainDays}
            wfTestDays={wfTestDays}
            setWfTestDays={setWfTestDays}
            wfStepDays={wfStepDays}
            setWfStepDays={setWfStepDays}
            wfObjective={wfObjective}
            setWfObjective={setWfObjective}
            wfMinTrades={wfMinTrades}
            setWfMinTrades={setWfMinTrades}
            wfEnableCheckpoint={wfEnableCheckpoint}
            setWfEnableCheckpoint={setWfEnableCheckpoint}
            wfTarget={wfTarget}
            wfPolling={wfPolling}
            launchingWf={launchingWf}
            wfStatus={wfStatus}
            wfJob={wfJob}
            wfResult={wfResult}
            setWfResult={setWfResult}
            launchingBt={launchingBt}
            btJob={btJob}
            btJobId={btJobId}
            btJobActive={btJobActive}
            btPollNotice={btPollNotice}
            runningBtLabel={runningBtLabel}
            setSubTab={setSubTab}
            sanitizeUiJobText={sanitizeUiJobText}
            onLoadPrivateFundTemplate={onLoadPrivateFundTemplate}
            onRunFactorIc={onRunFactorIc}
            onRunWalkForward={onRunWalkForward}
            onRunBacktest={onRunBacktest}
            buildPanelPayload={buildPanelPayload}
            onToast={onToast}
          />
        ) : (
          <>
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <div className="cockpit-action-group" role="group" aria-label={t('策略编辑模式', 'Strategy Editor Mode')}>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={strategyMode === 'python' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                    onClick={() => setStrategyMode('python')}
                  >
                    <Code2 size={13} /> {t('Python 策略脚本模式', 'Python Strategy Script')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    style={strategyMode === 'visual' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                    onClick={() => setStrategyMode('visual')}
                  >
                    <SlidersHorizontal size={13} /> {t('零代码可视化规则构建器', 'No-Code Visual Rule Builder')}
                  </button>
                </div>

                <div className="cockpit-action-group" role="group" aria-label={t('策略持久化与盯盘同步', 'Save & Live Signal Publish')}>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    onClick={onPublishCurrentStrategyToLive}
                    disabled={publishingLive || isReplaying}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${replayLabel}）下禁止提取策略至实时盯盘`, `Publishing live signals is disabled in Replay Mode (${replayLabel})`)
                        : t(
                            '提取当前策略指标并实时叠加到全市场盯盘页面（自选看板 / 短线盯盘 / 全屏 K 线）显示「策B / 策S」点位',
                            'Publish strategy signals to live watchlists, intraday monitors, and fullscreen K-line charts as B/S markers'
                          )
                    }
                  >
                    {publishingLive ? <Loader2 size={12} className="spin" /> : <Radio size={12} />} {t('提取到盯盘 B/S 点', 'Publish Live B/S')}
                  </button>
                  <button
                    type="button"
                    className="cockpit-seg-btn"
                    onClick={onSaveStrategy}
                    disabled={savingStrategy || isReplaying}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${replayLabel}）下禁止保存或改写策略`, `Saving strategies is disabled in Replay Mode (${replayLabel})`)
                        : undefined
                    }
                  >
                    {savingStrategy ? <Loader2 size={12} className="spin" /> : <Save size={12} />} {t('保存为我的策略', 'Save Strategy')}
                  </button>
                </div>
              </div>

              <div style={{ padding: '14px 16px' }}>
                {strategyMode === 'visual' ? (
                  <StrategyRuleBuilder ruleConfig={visualRule} onChange={setVisualRule} />
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                      <input
                        className="input"
                        style={{ flex: '1 1 240px', fontWeight: 600 }}
                        value={strategyName}
                        onChange={(e) => setStrategyName(e.target.value)}
                        placeholder={t('策略名称', 'Strategy name')}
                      />
                      <input
                        className="input"
                        style={{ flex: '2 1 300px', fontSize: 12 }}
                        value={strategyDesc}
                        onChange={(e) => setStrategyDesc(e.target.value)}
                        placeholder={t('策略逻辑说明与适用市场', 'Strategy logic description & applicable markets')}
                      />
                    </div>
                    <textarea
                      className="input mono"
                      rows={14}
                      style={{
                        width: '100%',
                        fontSize: 12,
                        lineHeight: 1.55,
                        resize: 'vertical',
                        background: 'var(--bg-soft)',
                      }}
                      value={strategyCode}
                      onChange={(e) => setStrategyCode(e.target.value)}
                      spellCheck={false}
                    />
                    <div className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {t(
                        'AST 安全校验（禁止 os/subprocess/网络读写） · API: ctx.history(sym, n) / ctx.ind.sma|ema|rsi|macd|boll|atr|bias|crossover / ctx.order_target_percent / ctx.close_position',
                        'AST Sandbox (blocks os/subprocess/network I/O) · API: ctx.history(sym, n) / ctx.ind.sma|ema|rsi|macd|boll|atr|bias|crossover / ctx.order_target_percent / ctx.close_position'
                      )}
                    </div>
                  </div>
                )}
              </div>
            </section>

            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <h2 className="cockpit-sheet-title">{t('组合风控与三库纪律叠加', 'Portfolio Risk Controls & Discipline Guards')}</h2>
                <div className="cockpit-sheet-right">
                  {btJobActive && btJob && (
                    <button
                      type="button"
                      className="cockpit-util-btn"
                      style={{ color: 'var(--crimson)' }}
                      disabled={isReplaying}
                      title={
                        isReplaying
                          ? t(`历史回溯态（${replayLabel}）下禁止取消实时回测任务`, `Cancelling live jobs is disabled in Replay Mode (${replayLabel})`)
                          : undefined
                      }
                      onClick={() => onCancelJob(btJob.id)}
                    >
                      <Square size={12} /> {t('取消回测', 'Cancel')}
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={holdoutBlocked || isReplaying || launchingBt || btJobActive || !env?.available}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${replayLabel}）下禁止启动本地历史回测任务`, `Running backtests is disabled in Replay Mode (${replayLabel})`)
                        : undefined
                    }
                    onClick={onRunBacktest}
                  >
                    {launchingBt || btJobActive ? <Loader2 size={13} className="spin" /> : <Play size={13} />}
                    {btJobActive ? runningBtLabel : t('启动本地历史回测', 'Run Local Backtest')}
                  </button>
                </div>
              </div>

              <div
                style={{
                  padding: '12px 16px',
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 150px), 1fr))',
                  gap: 10,
                }}
              >
                <div>
                  <label className="field-label">{t('单票仓位上限 (%)', 'Max Single Position (%)')}</label>
                  <input
                    type="number"
                    className="input mono"
                    min={5}
                    max={100}
                    value={maxPositionPct}
                    onChange={(e) => setMaxPositionPct(Number(e.target.value) || 35)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('组合总仓上限 (%)', 'Max Total Exposure (%)')}</label>
                  <input
                    type="number"
                    className="input mono"
                    min={10}
                    max={100}
                    value={maxTotalExposurePct}
                    onChange={(e) => setMaxTotalExposurePct(Number(e.target.value) || 95)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('单笔硬止损 % (选填)', 'Hard Stop-Loss % (Opt)')}</label>
                  <input
                    type="number"
                    className="input mono"
                    placeholder={t('如 8', 'e.g. 8')}
                    value={stopLossPct}
                    onChange={(e) => setStopLossPct(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('单笔止盈 % (选填)', 'Take-Profit % (Opt)')}</label>
                  <input
                    type="number"
                    className="input mono"
                    placeholder={t('如 25', 'e.g. 25')}
                    value={takeProfitPct}
                    onChange={(e) => setTakeProfitPct(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('移动 ATR 止损倍数', 'Trailing ATR Stop Mult')}</label>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    placeholder={t('如 2.0', 'e.g. 2.0')}
                    value={trailingAtrMult}
                    onChange={(e) => setTrailingAtrMult(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('单日亏损熔断 % (选填)', 'Daily Loss Circuit Breaker %')}</label>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    placeholder={t('如 5', 'e.g. 5')}
                    value={maxDailyLossPct}
                    onChange={(e) => setMaxDailyLossPct(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('单行业集中度上限 %', 'Max Sector Cap %')}</label>
                  <input
                    type="number"
                    step="5"
                    className="input mono"
                    placeholder={t('如 25', 'e.g. 25')}
                    value={maxSectorPct}
                    onChange={(e) => setMaxSectorPct(e.target.value)}
                  />
                </div>
                <div>
                  <label className="field-label">{t('调仓容忍带 % (防碎单)', 'Rebalance Tolerance %')}</label>
                  <input
                    type="number"
                    step="0.5"
                    className="input mono"
                    placeholder={t('如 1.0', 'e.g. 1.0')}
                    value={rebalanceTolerancePct}
                    onChange={(e) => setRebalanceTolerancePct(e.target.value)}
                  />
                </div>
              </div>

              <div
                style={{
                  padding: '10px 16px',
                  borderTop: '1px solid var(--border)',
                  display: 'flex',
                  gap: 18,
                  flexWrap: 'wrap',
                  fontSize: 12.5,
                  color: 'var(--text-secondary)',
                }}
              >
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={enableCard174Guard} onChange={(e) => setEnableCard174Guard(e.target.checked)} />
                  {t('叠加《卡片 174》重点监管黑名单拦截', 'Apply Regulatory Watchlist Guard (Card 174)')}
                </label>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                  <input type="checkbox" checked={enableSentimentCap} onChange={(e) => setEnableSentimentCap(e.target.checked)} />
                  {t('叠加本地历史情绪周期仓位上限', 'Apply Local Historical Sentiment Position Cap')}
                </label>
              </div>

              <ActiveJobsProgressStrip
                isReplaying={isReplaying}
                btPollNotice={btPollNotice}
                btJob={btJob}
                btJobId={btJobId}
                sanitizeUiJobText={sanitizeUiJobText}
              />
            </section>
          </>
        )}
      </div>
    </div>
  );
};
