import React from 'react';
import { Activity, AlertTriangle, GitBranch } from 'lucide-react';
import {
  describeWalkForwardFoldStatus,
  formatOptionalDrawdownPct,
  formatOptionalQuantNumber,
  formatOptionalSignedPct,
  isFiniteQuantNumber,
  quantileNavPath,
  summarizeWalkForwardResult,
  type WalkForwardResultExtended,
} from '../../components/BacktestReportView';
import { WalkComparison } from '../../components/Phase2QuantPanels';
import { useI18n } from '../../i18n';
import type {
  BackgroundJobDetail,
  QuantFactorIcResponse,
  QuantWalkForwardResult,
} from '../../types';
import type { WalkColumns } from '../../types/phase2-quant';

export interface ActiveJobsProgressStripProps {
  isReplaying: boolean;
  btPollNotice: string;
  btJob: BackgroundJobDetail | null;
  btJobId: string | null;
  wfJob?: BackgroundJobDetail | null;
  sanitizeUiJobText: (raw: string | null | undefined) => string;
}

export const ActiveJobsProgressStrip: React.FC<ActiveJobsProgressStripProps> = ({
  isReplaying,
  btPollNotice,
  btJob,
  btJobId,
  wfJob = null,
  sanitizeUiJobText,
}) => {
  const { t } = useI18n();
  const jobs = [btJob, wfJob].filter(Boolean) as BackgroundJobDetail[];

  return (
    <>
      {!isReplaying && btPollNotice && (
        <div role="status" style={{ padding: '8px 16px', color: 'var(--amber)' }}>
          {btPollNotice}
        </div>
      )}
      {!isReplaying && jobs.length > 0 && (
        <div style={{ borderTop: '1px solid var(--border)', padding: '10px 16px', background: 'var(--bg-soft)' }}>
          {jobs.map((job) => (
            <div key={job.id} style={{ marginBottom: 6 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 4 }}>
                <span style={{ color: 'var(--text)' }}>{sanitizeUiJobText(job.stage || job.title)}</span>
                <span className="mono num" style={{ color: 'var(--text-muted)' }}>
                  {Math.round(job.pct || 0)}% / {job.id === btJobId && btPollNotice ? t('上次进度', 'Last known') : job.status}
                </span>
              </div>
              <div className="cockpit-cred-track">
                <div
                  className="cockpit-cred-fill"
                  style={{
                    width: `${Math.min(100, Math.max(4, job.pct || 0))}%`,
                    background: job.status === 'failed' ? 'var(--crimson)' : 'var(--navy)',
                  }}
                />
              </div>
              {job.error && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 6,
                    fontSize: 11.5,
                    color: 'var(--crimson)',
                    marginTop: 4,
                  }}
                >
                  <AlertTriangle size={13} />
                  <span>{sanitizeUiJobText(job.error)}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
};

export interface FactorIcResultCardProps {
  icResult: QuantFactorIcResponse;
  onClose: () => void;
}

export const FactorIcResultCard: React.FC<FactorIcResultCardProps> = ({ icResult, onClose }) => {
  const { t, pctColor, upColor, downColor } = useI18n();

  return (
    <section className="cockpit-sheet">
      <div className="cockpit-sheet-head">
        <div className="cockpit-sheet-title-group">
          <h2 className="cockpit-sheet-title">
            <Activity size={14} />{' '}
            {t(
              `因子 IC 与 ${icResult.nQuantiles || 5} 分组即时检验结果`,
              `Factor IC & ${icResult.nQuantiles || 5}-Quantile Test Results`
            )}
          </h2>
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t(`前瞻 ${icResult.forwardDays} 日 · 池 ${icResult.universeId}`, `Forward ${icResult.forwardDays}D · Pool ${icResult.universeId}`)}
          </span>
        </div>
        <button type="button" className="cockpit-link-btn" onClick={onClose}>
          {t('关闭', 'Close')}
        </button>
      </div>
      <div style={{ padding: '12px 16px' }}>
        <div className="mono" style={{ display: 'flex', gap: 16, flexWrap: 'wrap', fontSize: 12, marginBottom: 10 }}>
          <span>
            {t('IC均值', 'IC Mean')}: <b>{isFiniteQuantNumber(icResult.icMean) ? icResult.icMean.toFixed(4) : '—'}</b>
          </span>
          <span>
            Rank IC:{' '}
            <b style={{ color: isFiniteQuantNumber(icResult.rankIcMean) ? pctColor(icResult.rankIcMean) : 'var(--text-muted)' }}>
              {isFiniteQuantNumber(icResult.rankIcMean) ? icResult.rankIcMean.toFixed(4) : '—'}
            </b>
          </span>
          <span>
            ICIR: <b>{isFiniteQuantNumber(icResult.icir) ? icResult.icir.toFixed(2) : '—'}</b>
          </span>
          <span>
            Rank ICIR: <b style={{ color: 'var(--navy)' }}>{isFiniteQuantNumber(icResult.rankIcir) ? icResult.rankIcir.toFixed(2) : '—'}</b>
          </span>
          <span>
            {t('IC胜率', 'IC Win Rate')}:{' '}
            <b>{isFiniteQuantNumber(icResult.icPositiveRatePct) ? `${icResult.icPositiveRatePct.toFixed(1)}%` : '—'}</b>
          </span>
          <span>
            {t('单调性', 'Monotonicity')}:{' '}
            <b>{isFiniteQuantNumber(icResult.monotonicityScore) ? icResult.monotonicityScore.toFixed(2) : '—'}</b>
          </span>
        </div>
        {icResult.quantileNav &&
          icResult.quantileNav.length >= 2 &&
          (() => {
            const qData = icResult.quantileNav;
            const nQ = icResult.nQuantiles || 5;
            const qKeys = Array.from({ length: nQ }, (_, i) => `Q${i + 1}` as const);
            const colors = [downColor, '#0ea5e9', '#64748b', '#f59e0b', upColor];
            const keys = [...qKeys, 'longShort'] as const;
            const vals = qData.flatMap((pt) => keys.map((k) => pt[k]).filter(isFiniteQuantNumber));
            if (!vals.length) return <p>{t('有效分组净值不足。', 'Insufficient valid quantile NAV data.')}</p>;
            const minV = Math.min(...vals, 0.96) * 0.98;
            const maxV = Math.max(...vals, 1.04) * 1.02;
            const span = Math.max(0.01, maxV - minV);
            const W = 760;
            const H = 150;
            const xOf = (i: number) => 42 + (i / (qData.length - 1)) * (W - 56);
            const yOf = (v: number) => 12 + ((maxV - v) / span) * (H - 32);
            return (
              <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 150, display: 'block' }}>
                {qKeys.map((k, idx) => (
                  <path
                    key={k}
                    d={quantileNavPath(qData, k, xOf, yOf)}
                    fill="none"
                    stroke={colors[idx % colors.length]}
                    strokeWidth={idx === nQ - 1 ? 2.1 : 1.3}
                  />
                ))}
                <path
                  d={quantileNavPath(qData, 'longShort', xOf, yOf)}
                  fill="none"
                  stroke="var(--navy)"
                  strokeWidth={1.8}
                  strokeDasharray="4 2"
                />
                <text x={42} y={H - 4} fontSize="10" fill="var(--text-muted)" className="mono">
                  {qData[0].date}
                </text>
                <text x={W - 14} y={H - 4} textAnchor="end" fontSize="10" fill="var(--text-muted)" className="mono">
                  {qData[qData.length - 1].date}
                </text>
              </svg>
            );
          })()}
      </div>
    </section>
  );
};

export interface WalkForwardResultCardProps {
  wfResult: QuantWalkForwardResult;
  onClose: () => void;
}

export const WalkForwardResultCard: React.FC<WalkForwardResultCardProps> = ({ wfResult, onClose }) => {
  const { t, pctColor } = useI18n();
  const wfSummary = summarizeWalkForwardResult(wfResult);
  const wfExt = wfResult as WalkForwardResultExtended;
  const oosMetrics = wfExt.oosMetrics;
  const oosRet = oosMetrics?.totalReturnPct;
  const oosSharpe = oosMetrics?.sharpeRatio;
  const oosDd = oosMetrics?.maxDrawdownPct;
  const borderStyle =
    wfSummary.tone === 'error'
      ? { borderColor: 'color-mix(in srgb, var(--crimson) 45%, var(--border))' }
      : wfSummary.tone === 'warning'
      ? { borderColor: 'color-mix(in srgb, var(--amber) 50%, var(--border))' }
      : undefined;

  return (
    <section className="cockpit-sheet" style={borderStyle}>
      <WalkComparison columns={(wfResult as { threeColumnComparison?: WalkColumns }).threeColumnComparison} />
      <div className="cockpit-sheet-head">
        <div className="cockpit-sheet-title-group" style={{ flexWrap: 'wrap', gap: 8 }}>
          <h2 className="cockpit-sheet-title">
            <GitBranch size={14} /> {t('Walk-Forward 样本外验证结果', 'Walk-Forward Out-of-Sample Results')}
          </h2>
          <span
            className={`badge ${wfSummary.badgeClass} mono`}
            style={{ fontSize: 11 }}
            data-wf-status={wfSummary.rawStatus || wfSummary.kind}
          >
            {wfSummary.badgeLabel}
          </span>
          <span className="badge badge-navy mono" style={{ fontSize: 11 }}>
            {t(`有效 ${wfSummary.completedFolds}/${wfSummary.totalFolds} Folds`, `Valid ${wfSummary.completedFolds}/${wfSummary.totalFolds} Folds`)}
            {wfSummary.oosCoveragePctText ? t(` · OOS 覆盖 ${wfSummary.oosCoveragePctText}`, ` · OOS Coverage ${wfSummary.oosCoveragePctText}`) : ''}
          </span>
          <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
            {t('OOS夏普', 'OOS Sharpe')}{' '}
            <b style={{ color: isFiniteQuantNumber(oosSharpe) ? 'var(--navy)' : 'var(--text-muted)' }}>
              {formatOptionalQuantNumber(oosSharpe, 2)}
            </b>
            {' / '}
            {t('OOS收益', 'OOS Return')}{' '}
            <b
              style={{
                color: isFiniteQuantNumber(oosRet) ? pctColor(oosRet) : 'var(--text-muted)',
              }}
            >
              {formatOptionalSignedPct(oosRet, 2)}
            </b>
            {' / '}
            {t('OOS回撤', 'OOS MaxDD')}{' '}
            <b style={{ color: isFiniteQuantNumber(oosDd) ? 'var(--text)' : 'var(--text-muted)' }}>
              {formatOptionalDrawdownPct(oosDd, 2)}
            </b>
            {' / '}
            {t('样本内均值', 'IS Avg Sharpe')} <b>{formatOptionalQuantNumber(wfExt.inSampleAvgSharpe, 2)}</b>
            {' / '}
            {t('过拟合比', 'Overfit Ratio')} <b>{formatOptionalQuantNumber(wfExt.overfitRatio, 2)}</b>
          </span>
        </div>
        <button type="button" className="cockpit-link-btn" onClick={onClose}>
          {t('关闭', 'Close')}
        </button>
      </div>
      {!wfSummary.isComplete && (
        <div
          role="alert"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '8px 16px',
            fontSize: 12,
            borderBottom: '1px solid var(--border)',
            background:
              wfSummary.tone === 'error'
                ? 'color-mix(in srgb, var(--crimson) 7%, var(--bg-soft))'
                : 'color-mix(in srgb, var(--amber) 9%, var(--bg-soft))',
            color: wfSummary.tone === 'error' ? 'var(--crimson)' : 'var(--amber)',
          }}
        >
          <AlertTriangle size={14} style={{ flexShrink: 0 }} />
          <span>{wfSummary.bannerText}</span>
        </div>
      )}
      <div style={{ overflowX: 'auto' }}>
        <table className="cockpit-table mono" style={{ fontSize: 11.5 }}>
          <thead>
            <tr>
              <th>Fold</th>
              <th>{t('状态', 'Status')}</th>
              <th>{t('训练期', 'Train Window')}</th>
              <th>{t('样本外测试期', 'OOS Test Window')}</th>
              <th className="num-col">{t('训练夏普', 'Train Sharpe')}</th>
              <th className="num-col">{t('OOS 收益', 'OOS Return')}</th>
              <th className="num-col">{t('OOS 夏普', 'OOS Sharpe')}</th>
              <th className="num-col">{t('OOS 回撤', 'OOS MaxDD')}</th>
            </tr>
          </thead>
          <tbody>
            {(wfExt.folds || []).map((f) => {
              const foldStatus = describeWalkForwardFoldStatus(f);
              const foldRet = f.testMetrics?.totalReturnPct;
              const foldSharpe = f.testMetrics?.sharpeRatio;
              const foldDd = f.testMetrics?.maxDrawdownPct;
              return (
                <tr key={f.fold}>
                  <td>#{f.fold}</td>
                  <td>
                    <span className={`badge ${foldStatus.badgeClass}`} style={{ fontSize: 10.5 }}>
                      {foldStatus.label}
                    </span>
                  </td>
                  <td>
                    {f.trainStart} ~ {f.trainEnd}
                  </td>
                  <td>
                    {f.testStart} ~ {f.testEnd}
                  </td>
                  <td className="num-col" style={{ color: isFiniteQuantNumber(f.trainSharpe) ? undefined : 'var(--text-muted)' }}>
                    {formatOptionalQuantNumber(f.trainSharpe, 2)}
                  </td>
                  <td
                    className="num-col"
                    style={{
                      color: isFiniteQuantNumber(foldRet) ? pctColor(foldRet) : 'var(--text-muted)',
                      fontWeight: isFiniteQuantNumber(foldRet) ? 700 : 400,
                    }}
                  >
                    {formatOptionalSignedPct(foldRet, 2)}
                  </td>
                  <td
                    className="num-col"
                    style={{
                      fontWeight: isFiniteQuantNumber(foldSharpe) ? 700 : 400,
                      color: isFiniteQuantNumber(foldSharpe) ? undefined : 'var(--text-muted)',
                    }}
                  >
                    {formatOptionalQuantNumber(foldSharpe, 2)}
                  </td>
                  <td className="num-col" style={{ color: isFiniteQuantNumber(foldDd) ? undefined : 'var(--text-muted)' }}>
                    {formatOptionalDrawdownPct(foldDd, 2)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
};
