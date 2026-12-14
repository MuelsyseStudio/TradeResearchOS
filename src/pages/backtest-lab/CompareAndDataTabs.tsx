import React from 'react';
import { Loader2, Trash2 } from 'lucide-react';
import {
  formatOptionalDrawdownPct,
  formatOptionalQuantNumber,
  formatOptionalSignedPct,
  isFiniteQuantNumber,
} from '../../components/BacktestReportView';
import { QuantDataManagerPanel } from '../../components/QuantDataManagerPanel';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  BackgroundJobDetail,
  BacktestResultFull,
  BacktestRunSummary,
  QuantDataSummary,
  QuantEnvStatus,
} from '../../types';
import { COMPARE_COLORS } from './backtestHelpers';
import { SnapshotPoolCard } from './StrategyFamilyLedger';

export interface CompareRunsTabProps {
  comparedRuns: BacktestResultFull[];
  pitRuns: BacktestRunSummary[];
  visibleCompareIds: string[];
  loadingCompare: boolean;
  isReplaying: boolean;
  onToggleCompareId: (runId: string) => void;
  onInspectRun: (run: BacktestRunSummary) => void;
  onDeleteRun: (runId: string) => Promise<void>;
}

export const CompareRunsTab: React.FC<CompareRunsTabProps> = ({
  comparedRuns,
  pitRuns,
  visibleCompareIds,
  loadingCompare,
  isReplaying,
  onToggleCompareId,
  onInspectRun,
  onDeleteRun,
}) => {
  const { t, pctColor, downColor } = useI18n();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
      {comparedRuns.length >= 2 &&
        (() => {
          const W = 920;
          const H = 220;
          const PAD_L = 54;
          const PAD_R = 16;
          const PAD_T = 16;
          const PAD_B = 24;
          const allNavs = comparedRuns.flatMap((r) => (r.equityCurve || []).map((p) => p.nav));
          const minV = Math.min(...allNavs, 0.95) * 0.97;
          const maxV = Math.max(...allNavs, 1.05) * 1.03;
          const span = Math.max(0.01, maxV - minV);
          const maxLen = Math.max(...comparedRuns.map((r) => r.equityCurve?.length || 1), 2);
          const xOf = (i: number, len: number) => PAD_L + (len <= 1 ? 0 : (i / (len - 1)) * (W - PAD_L - PAD_R));
          const yOf = (v: number) => PAD_T + ((maxV - v) / span) * (H - PAD_T - PAD_B);
          return (
            <section className="cockpit-sheet">
              <div className="cockpit-sheet-head">
                <div className="cockpit-sheet-title-group">
                  <h2 className="cockpit-sheet-title">{t('多策略归一化净值叠加对比', 'Multi-Strategy Normalized Equity Comparison')}</h2>
                  <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                    {t(`${comparedRuns.length} 组`, `${comparedRuns.length} runs`)}
                  </span>
                </div>
                <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', fontSize: 11.5 }}>
                  {comparedRuns.map((r, idx) => (
                    <span key={r.runId} className="mono num" style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span
                        className="cockpit-dot"
                        style={{ background: COMPARE_COLORS[idx % COMPARE_COLORS.length] }}
                      />
                      <strong style={{ color: 'var(--text)' }}>
                        [{r.meta.market}] {r.meta.strategyName}
                      </strong>
                      <span style={{ color: pctColor(r.metrics.totalReturnPct) }}>
                        {r.metrics.totalReturnPct >= 0 ? '+' : ''}
                        {r.metrics.totalReturnPct.toFixed(1)}%
                      </span>
                    </span>
                  ))}
                </div>
              </div>

              <div style={{ padding: '12px 16px' }}>
                <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'clamp(195px, 24vh, 270px)', display: 'block' }}>
                  {[0, 0.25, 0.5, 0.75, 1].map((frac) => {
                    const val = minV + (1 - frac) * span;
                    const y = PAD_T + frac * (H - PAD_T - PAD_B);
                    return (
                      <g key={frac}>
                        <line x1={PAD_L} y1={y} x2={W - PAD_R} y2={y} stroke="var(--border)" strokeDasharray="3 3" />
                        <text x={PAD_L - 6} y={y + 3} textAnchor="end" fontSize="10" fill="var(--text-muted)" className="mono">
                          {val.toFixed(2)}
                        </text>
                      </g>
                    );
                  })}
                  {comparedRuns.map((r, idx) => {
                    const pts = r.equityCurve || [];
                    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${xOf(i, pts.length).toFixed(1)},${yOf(p.nav).toFixed(1)}`).join(' ');
                    return <path key={r.runId} d={d} fill="none" stroke={COMPARE_COLORS[idx % COMPARE_COLORS.length]} strokeWidth="2.1" />;
                  })}
                  <text x={W - PAD_R} y={H - 5} textAnchor="end" fontSize="10" fill="var(--text-muted)" className="mono">
                    {t(`按各自交易进度归一化对齐 (最长 ${maxLen} 根K线)`, `Aligned by normalized progress (up to ${maxLen} bars)`)}
                  </text>
                </svg>
              </div>

              <div style={{ overflowX: 'auto', borderTop: '1px solid var(--border)' }}>
                <table className="cockpit-table">
                  <thead>
                    <tr>
                      <th>{t('策略 / 市场', 'Strategy / Market')}</th>
                      <th>{t('标的池', 'Universe')}</th>
                      <th className="num-col">{t('累计收益', 'Total Return')}</th>
                      <th className="num-col">{t('年化收益', 'Ann. Return')}</th>
                      <th className="num-col">{t('超额 Alpha', 'Excess Alpha')}</th>
                      <th className="num-col">{t('最大回撤', 'Max Drawdown')}</th>
                      <th className="num-col">{t('夏普', 'Sharpe')}</th>
                      <th className="num-col">{t('胜率 / 盈亏比', 'Win Rate / P/L')}</th>
                      <th className="num-col">{t('成交笔数', 'Trades')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {comparedRuns.map((r, idx) => (
                      <tr key={r.runId}>
                        <td>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7 }}>
                            <span
                              className="cockpit-dot"
                              style={{ background: COMPARE_COLORS[idx % COMPARE_COLORS.length] }}
                            />
                            <strong>
                              [{r.meta.market}] {r.meta.strategyName}
                            </strong>
                          </span>
                        </td>
                        <td className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                          {r.meta.symbols.join(', ')}
                        </td>
                        <td className="num-col mono" style={{ fontWeight: 700, color: pctColor(r.metrics.totalReturnPct) }}>
                          {r.metrics.totalReturnPct >= 0 ? '+' : ''}
                          {r.metrics.totalReturnPct.toFixed(2)}%
                        </td>
                        <td className="num-col mono" style={{ color: pctColor(r.metrics.annualizedReturnPct) }}>
                          {r.metrics.annualizedReturnPct.toFixed(2)}%
                        </td>
                        <td
                          className="num-col mono"
                          style={{ color: r.metrics.excessReturnPct == null ? 'var(--text-muted)' : pctColor(r.metrics.excessReturnPct) }}
                        >
                          {r.metrics.excessReturnPct == null
                            ? '—'
                            : `${r.metrics.excessReturnPct >= 0 ? '+' : ''}${r.metrics.excessReturnPct.toFixed(2)}%`}
                        </td>
                        <td
                          className="num-col mono"
                          style={{ color: isFiniteQuantNumber(r.metrics?.maxDrawdownPct) ? downColor : 'var(--text-muted)' }}
                        >
                          {formatOptionalDrawdownPct(r.metrics?.maxDrawdownPct, 2)}
                        </td>
                        <td className="num-col mono" style={{ fontWeight: 700 }}>
                          {r.metrics.sharpeRatio.toFixed(2)}
                        </td>
                        <td className="num-col mono">
                          {r.metrics.winRatePct.toFixed(1)}% / {r.metrics.profitLossRatio.toFixed(2)}
                        </td>
                        <td className="num-col mono">{r.metrics.tradeCount}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          );
        })()}

      <section className="cockpit-sheet">
        <div className="cockpit-sheet-head">
          <div className="cockpit-sheet-title-group">
            <h2 className="cockpit-sheet-title">{t('历史回测归档记录', 'Historical Backtest Archive')}</h2>
            <span className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {t(`${pitRuns.length} 条`, `${pitRuns.length} runs`)}
            </span>
            <span className="cockpit-sheet-meta">{t('勾选 2–4 条叠加净值对比', 'Select 2–4 runs to overlay equity curves')}</span>
          </div>
          {loadingCompare && <Loader2 size={14} className="spin" />}
        </div>

        {isReplaying && pitRuns.length === 0 ? (
          <div style={{ padding: 16 }}>
            <ReplayMuteNotice moduleName={t('历史回测归档', 'Historical Backtest Archive')} />
          </div>
        ) : pitRuns.length === 0 ? (
          <div className="cockpit-calm-line" style={{ padding: '24px 16px', color: 'var(--text-muted)' }}>
            {t('暂无历史回测归档，请在「策略工作区」运行第一次回测。', 'No archived backtests yet. Run your first backtest in the Strategy Workspace.')}
          </div>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <table className="cockpit-table">
              <thead>
                <tr>
                  <th style={{ width: 40, textAlign: 'center' }}>{t('对比', 'Cmp')}</th>
                  <th>{t('时间 / RunID', 'Time / Run ID')}</th>
                  <th>{t('市场', 'Market')}</th>
                  <th>{t('策略名称', 'Strategy')}</th>
                  <th>{t('标的', 'Symbols')}</th>
                  <th className="num-col">{t('累计收益', 'Total Return')}</th>
                  <th className="num-col">{t('最大回撤', 'Max Drawdown')}</th>
                  <th className="num-col">{t('夏普', 'Sharpe')}</th>
                  <th className="num-col">{t('成交', 'Trades')}</th>
                  <th style={{ width: 110 }}>{t('操作', 'Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {pitRuns.map((r) => {
                  const checked = visibleCompareIds.includes(r.runId);
                  return (
                    <tr key={r.runId}>
                      <td style={{ textAlign: 'center' }}>
                        <input type="checkbox" checked={checked} onChange={() => onToggleCompareId(r.runId)} />
                      </td>
                      <td className="mono num" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                        {(r.createdAt || r.runId).slice(0, 19).replace('T', ' ')}
                      </td>
                      <td className="mono" style={{ fontSize: 11.5, fontWeight: 600, color: 'var(--navy)' }}>
                        {r.meta?.market || 'CN'}
                      </td>
                      <td style={{ fontWeight: 600, color: 'var(--text)' }}>{r.meta?.strategyName || '-'}</td>
                      <td className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                        {(r.meta?.symbols || []).slice(0, 3).join(', ')}
                      </td>
                      <td
                        className="num-col mono"
                        style={{
                          fontWeight: isFiniteQuantNumber(r.metrics?.totalReturnPct) ? 700 : 400,
                          color: isFiniteQuantNumber(r.metrics?.totalReturnPct) ? pctColor(r.metrics.totalReturnPct) : 'var(--text-muted)',
                        }}
                      >
                        {formatOptionalSignedPct(r.metrics?.totalReturnPct, 2)}
                      </td>
                      <td className="num-col mono" style={{ color: isFiniteQuantNumber(r.metrics?.maxDrawdownPct) ? downColor : 'var(--text-muted)' }}>
                        {formatOptionalDrawdownPct(r.metrics?.maxDrawdownPct, 2)}
                      </td>
                      <td className="num-col mono">{formatOptionalQuantNumber(r.metrics?.sharpeRatio, 2)}</td>
                      <td className="num-col mono">{r.tradeCount}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                          <button
                            type="button"
                            className="cockpit-link-btn"
                            style={{ color: 'var(--navy)', whiteSpace: 'nowrap' }}
                            onClick={() => onInspectRun(r)}
                          >
                            {t('查看报告', 'Report')}
                          </button>
                          <button
                            type="button"
                            className="cockpit-util-btn"
                            style={{ padding: '4px 5px' }}
                            disabled={isReplaying}
                            onClick={() => {
                              void onDeleteRun(r.runId);
                            }}
                            title={isReplaying ? t('回溯态下禁止删除回测归档', 'Deleting archives is disabled in Replay Mode') : t('删除归档', 'Delete Run')}
                          >
                            <Trash2 size={12} color="var(--crimson)" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

export interface DataWarehouseTabProps {
  isReplaying: boolean;
  env: QuantEnvStatus | null;
  summary: QuantDataSummary | null;
  syncJob: BackgroundJobDetail | null;
  watchlistSymbols: { cn: string[]; us: string[]; hk: string[]; crypto: string[] };
  onSyncJobStarted: (jid: string) => void;
  onCancelJob: (jid: string) => void;
  onDataDirSaved: (next: QuantEnvStatus) => void;
  onRefresh: () => void;
  onToast: (msg: string) => void;
}

export const DataWarehouseTab: React.FC<DataWarehouseTabProps> = ({
  isReplaying,
  env,
  summary,
  syncJob,
  watchlistSymbols,
  onSyncJobStarted,
  onCancelJob,
  onDataDirSaved,
  onRefresh,
  onToast,
}) => {
  const { t } = useI18n();

  if (isReplaying) {
    return (
      <section className="cockpit-sheet" style={{ padding: 16 }}>
        <ReplayMuteNotice moduleName={t('本地数据仓管理与实时行情同步', 'Local Market Store & Live Sync')} />
      </section>
    );
  }

  return (
    <>
      <SnapshotPoolCard />
      <QuantDataManagerPanel
        env={env}
        summary={summary}
        activeSyncJob={syncJob}
        watchlistSymbols={watchlistSymbols}
        onSyncJobStarted={onSyncJobStarted}
        onCancelJob={onCancelJob}
        onDataDirSaved={onDataDirSaved}
        onRefresh={onRefresh}
        onToast={onToast}
      />
    </>
  );
};
