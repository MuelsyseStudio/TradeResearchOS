import React, { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';
import { quantV2 } from '../../services/quant-v2-client';
import type { BacktestRunSummary } from '../../types';
import type { PoolStats, StrategyFamily, Verdict } from '../../types/quant-v2';

export const SnapshotPoolCard: React.FC = () => {
  const { t } = useI18n();
  const [stats, setStats] = useState<PoolStats>();
  const [preview, setPreview] = useState<PoolStats>();
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    quantV2
      .stats()
      .then(setStats)
      .catch((e) => setMessage(e.message));
  }, []);

  async function collect(dry: boolean) {
    setBusy(true);
    try {
      const res = await quantV2.gc(dry);
      setPreview(dry ? res : undefined);
      setStats(await quantV2.stats());
      setMessage(
        dry
          ? t(
              `可回收 ${res.orphanCount} 个切片，合计 ${(res.orphanBytes / 1048576).toFixed(2)} MiB`,
              `Reclaimable: ${res.orphanCount} blobs (${(res.orphanBytes / 1048576).toFixed(2)} MiB)`
            )
          : t(
              `已回收 ${res.deletedCount} 个孤立切片`,
              `Reclaimed ${res.deletedCount} orphan blobs`
            )
      );
    } catch (e) {
      setMessage(String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="cockpit-sheet" style={{ padding: 16, marginBottom: 12 }}>
      <h2 className="cockpit-sheet-title">{t('快照池', 'Snapshot Pool')}</h2>
      <p>
        {stats
          ? t(
              `${stats.blobCount} 个切片 · ${(stats.totalBytes / 1048576).toFixed(2)} MiB`,
              `${stats.blobCount} blobs · ${(stats.totalBytes / 1048576).toFixed(2)} MiB`
            )
          : t('正在查询占用…', 'Checking storage usage...')}
      </p>
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => collect(true)}>
        {t('预览可回收切片', 'Preview Reclaimable Blobs')}
      </button>{' '}
      <button type="button" className="btn btn-sm" disabled={busy || !preview?.orphanCount} onClick={() => collect(false)}>
        {t('清理孤立切片 (GC)', 'Garbage Collect Orphans (GC)')}
      </button>
      <p role="status">{message}</p>
    </section>
  );
};

export interface FamilyLedgerProps {
  family: StrategyFamily | null;
  select: (f: StrategyFamily | null) => void;
  runs: BacktestRunSummary[];
  endDate: string;
  market: string;
  universe: string;
  startFinal: () => Promise<void>;
  canStartFinal: boolean;
  scopeMismatch: boolean;
}

export const FamilyLedger: React.FC<FamilyLedgerProps> = ({
  family,
  select,
  runs,
  endDate,
  market,
  universe,
  startFinal,
  canStartFinal,
  scopeMismatch,
}) => {
  const { t } = useI18n();
  const [families, setFamilies] = useState<StrategyFamily[]>([]);
  const [name, setName] = useState('');
  const [hypothesis, setHypothesis] = useState('');
  const [holdout, setHoldout] = useState('');
  const [variable, setVariable] = useState('');
  const [verdict, setVerdict] = useState<Verdict>('flat');
  const [note, setNote] = useState('');
  const [runId, setRun] = useState('');
  const [passed, setPassed] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    quantV2
      .families()
      .then((v) => {
        if (live) setFamilies(v.families);
      })
      .catch((e) => {
        if (live) setError(e.message);
      });
    return () => {
      live = false;
    };
  }, []);

  useEffect(() => {
    if (family?.unsealReservation?.status !== 'reserved') return;
    let active = true;
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      quantV2
        .family(family.strategyFamilyId)
        .then(({ family: f }) => {
          if (active && f.unsealReservation?.status !== 'reserved') {
            setFamilies((prev) => prev.map((row) => (row.strategyFamilyId === f.strategyFamilyId ? f : row)));
            select(f);
          }
        })
        .catch((e) => {
          if (active) setError(e.message);
        });
    }, 2500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [family, select]);

  async function update(fn: () => Promise<{ family: StrategyFamily }>) {
    setBusy(true);
    setError('');
    try {
      const { family: f } = await fn();
      setFamilies((prev) => [...prev.filter((x) => x.strategyFamilyId !== f.strategyFamilyId), f]);
      select(f);
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }

  const verdictLabel = (v: Verdict) => {
    switch (v) {
      case 'improved':
        return t('改善 (improved)', 'Improved');
      case 'flat':
        return t('持平 (flat)', 'Flat');
      case 'regressed':
        return t('退步 (regressed)', 'Regressed');
      case 'rejected_invalid':
        return t('作废 (rejected_invalid)', 'Rejected / Invalid');
      default:
        return v;
    }
  };

  const layout: React.CSSProperties = {
    display: 'flex',
    flexWrap: 'wrap',
    gap: 10,
    alignItems: 'center',
    margin: '10px 0',
  };

  return (
    <section className="cockpit-sheet" style={{ padding: 16, marginBottom: 12 }}>
      <h2 className="cockpit-sheet-title">{t('策略迭代台账', 'Strategy Iteration Ledger')}</h2>
      <div style={layout}>
        <label>
          {t('策略家族', 'Strategy Family')}{' '}
          <select
            value={family?.strategyFamilyId || ''}
            onChange={(e) => select(families.find((f) => f.strategyFamilyId === e.target.value) || null)}
          >
            <option value="">{t('未选择', 'Not Selected')}</option>
            {families.map((f) => (
              <option key={f.strategyFamilyId} value={f.strategyFamilyId}>
                {f.name}
              </option>
            ))}
          </select>
        </label>
        {family && (
          <span>
            {t('留出集从', 'Holdout locked from')} <b className="mono">{family.holdoutStartDate}</b>{' '}
            {t(`起锁定 · ${family.totalRounds} 轮`, `· ${family.totalRounds} rounds`)}
          </span>
        )}
      </div>
      {scopeMismatch && (
        <p role="alert" className="badge">
          {t(
            `当前市场/股票池与已选策略家族范围不一致 · 家族 ${family?.market} / ${family?.universeId}，当前 ${market} / ${universe}`,
            `Market/universe mismatch with selected family · Family ${family?.market} / ${family?.universeId}, current ${market} / ${universe}`
          )}
        </p>
      )}
      <details>
        <summary>{t('建立策略家族', 'Create Strategy Family')}</summary>
        <form
          style={layout}
          onSubmit={(e) => {
            e.preventDefault();
            update(() => quantV2.create({ name, hypothesis, holdoutStartDate: holdout, market, universeId: universe }));
          }}
        >
          <label>
            {t('名称', 'Name')} <input required value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <span>
            {t('登记范围', 'Scope')} {market} / {universe}
          </span>
          <label>
            {t('研究假设', 'Hypothesis')} <input required value={hypothesis} onChange={(e) => setHypothesis(e.target.value)} />
          </label>
          <label>
            {t('留出集起日', 'Holdout Start')} <input type="date" required value={holdout} onChange={(e) => setHoldout(e.target.value)} />
          </label>
          <button type="submit" className="btn btn-sm" disabled={busy}>
            {t('建立并锁定日期', 'Create & Lock Date')}
          </button>
        </form>
      </details>
      {family && (
        <>
          <p role="status">
            {endDate >= family.holdoutStartDate
              ? t(
                  '开发窗已触及留出集，已阻止该家族启动开发回测。',
                  'Dev window touches holdout period; dev backtests are blocked for this family.'
                )
              : t(
                  `开发窗止日 ${endDate} 早于留出集起日。`,
                  `Dev window end ${endDate} is before holdout start.`
                )}
          </p>
          {family.stopRecommended && (
            <p role="alert">
              {t('已停止开发 · ', 'Development stopped · ')}
              {family.stopReasons
                .map((r) =>
                  r === 'max_rounds_8'
                    ? t('累计 8 轮', 'Reached 8 rounds')
                    : t('连续 2 轮无改善', '2 consecutive rounds without improvement')
                )
                .join(' / ')}
            </p>
          )}
          {family.rounds.map((r) => (
            <div key={r.roundId}>
              {t(`第 ${r.roundNo} 轮`, `Round ${r.roundNo}`)} · {r.variableChanged}{' '}
              <span className="badge">{verdictLabel(r.verdict)}</span>
            </div>
          ))}
          {family.negativeKnowledge.length > 0 && (
            <details>
              <summary>
                {t(`已记录的失败经验（${family.negativeKnowledge.length}）`, `Recorded Negative Findings (${family.negativeKnowledge.length})`)}
              </summary>
              <ul>
                {family.negativeKnowledge.map((r) => (
                  <li key={r.roundId}>
                    {r.variableChanged} · {r.failureCategory || r.notes || verdictLabel(r.verdict)}
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!family.unsealHistory && (
            <>
              <div style={layout}>
                <label>
                  {t('归档报告', 'Archived Run')}{' '}
                  <select value={runId} onChange={(e) => setRun(e.target.value)}>
                    <option value="">{t('选择报告', 'Select Run')}</option>
                    {runs.map((r) => (
                      <option key={r.runId} value={r.runId}>
                        {r.runId}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('本轮主变量', 'Primary Variable')} <input value={variable} onChange={(e) => setVariable(e.target.value)} />
                </label>
                <label>
                  {t('判定', 'Verdict')}{' '}
                  <select value={verdict} onChange={(e) => setVerdict(e.target.value as Verdict)}>
                    {(['improved', 'flat', 'regressed', 'rejected_invalid'] as Verdict[]).map((v) => (
                      <option key={v} value={v}>
                        {verdictLabel(v)}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t('复盘记录', 'Review Notes')}{' '}
                  <input
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t('失效原因或排除的参数区间', 'Failure reason or excluded parameter range')}
                  />
                </label>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy || !runId || !variable || family.status !== 'active'}
                  onClick={() =>
                    update(() =>
                      quantV2.round(family.strategyFamilyId, {
                        runId,
                        hypothesis: family.hypothesis,
                        variableChanged: variable,
                        verdict,
                        notes: note,
                      })
                    )
                  }
                >
                  {t('登记开发轮次', 'Log Dev Round')}
                </button>
              </div>
              <details>
                <summary>{t('最终留出集检验', 'Final Holdout Unseal')}</summary>
                {family.unsealReservation ? (
                  <p role="status">
                    {family.unsealReservation.runId} ·{' '}
                    {
                      {
                        reserved: t('已锁定规格，正在终审', 'Spec locked, final review running'),
                        completed: t('运行已完成，可登记判定', 'Run completed, ready to record verdict'),
                        failed: t('运行失败，名额已使用', 'Run failed, one-time slot consumed'),
                      }[family.unsealReservation.status]
                    }{' '}
                    {family.unsealReservation.error}
                  </p>
                ) : (
                  <>
                    <p>
                      {t(
                        '启动即冻结该家族的策略、参数与输入版本，并永久占用唯一名额。回测起止日须在留出期内。',
                        'Starting freezes strategy, parameters, and input versions and permanently consumes the single unseal slot. Dates must lie within holdout.'
                      )}
                    </p>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy || !canStartFinal}
                      onClick={() =>
                        update(async () => {
                          await startFinal();
                          return quantV2.family(family.strategyFamilyId);
                        })
                      }
                    >
                      {t('冻结并运行唯一终审', 'Freeze & Run Final Holdout')}
                    </button>
                  </>
                )}
                {family.unsealReservation?.status === 'completed' && (
                  <>
                    <label>
                      <input type="checkbox" checked={passed} onChange={(e) => setPassed(e.target.checked)} />{' '}
                      {t('终审达标', 'Passed Final Review')}
                    </label>{' '}
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={busy || scopeMismatch}
                      onClick={() =>
                        update(() =>
                          quantV2.unseal(family.strategyFamilyId, {
                            runId: family.unsealReservation!.runId,
                            passed,
                            notes: note,
                          })
                        )
                      }
                    >
                      {t('确认唯一终审解封', 'Confirm Holdout Unseal')}
                    </button>
                  </>
                )}
              </details>
            </>
          )}
          {family.unsealHistory && (
            <p>
              {t('已解封', 'Unsealed')} · {family.unsealHistory.runId} ·{' '}
              {family.unsealHistory.passed ? t('达标', 'Passed') : t('未达标', 'Failed')}
            </p>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
};
