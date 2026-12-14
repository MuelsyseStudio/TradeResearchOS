import type { BacktestAssetClass, BacktestRunMeta } from '../types';

const labels: Record<BacktestAssetClass, string> = { stock: '股票', etf: 'ETF', other: '其他或类型待核' };
const kinds: BacktestAssetClass[] = ['stock', 'etf', 'other'];

export function BacktestDailyCoverage({ meta }: { meta: BacktestRunMeta }) {
  const coverage = meta.listingCoverage;
  const warnings = meta.gapWarnings ?? [];
  if (!coverage) {
    if (!warnings.length) return null;
    return (
      <details className="muted">
        <summary>{meta.freq === '1d'
          ? `历史归档 · 全区间日历口径，${warnings.length} 只标的有缺日`
          : `行情缺失 · ${warnings.length} 只标的`}</summary>
        {meta.freq === '1d' && <p>原归档按整个回测区间统计，上市前、退市后的日期也可能计入。按挂牌期重新统计需使用新回测。</p>}
        <div className="mono" style={{ maxHeight: 160, overflowY: 'auto' }}>
          {warnings.map(g => `${g.symbol} ${g.note || `缺 ${g.missingDays} 天（覆盖 ${g.coveragePct}%）`}`).join('；')}
        </div>
      </details>
    );
  }
  return (
    <section aria-label="挂牌期日线覆盖">
      <h4>挂牌期日线覆盖</h4>
      <p className="muted">回测含 {coverage.calendarDays} 个市场交易日。每只证券从上市日起统计，有记录的挂牌期内停牌日计入覆盖。
        {coverage.version === 2
          ? 'ETF 自终止上市日起剔除，当日有成交凭据时计入。股票和其他证券计至登记结束日当天。'
          : '本归档的挂牌结束日计入统计。'}</p>
      {kinds.map(kind => {
        const group = coverage.groups[kind];
        if (!group.poolSymbols) return null;
        const title = `${labels[kind]} · ${group.poolSymbols} 只，已核挂牌期内缺行情 ${group.missingSymbols} 只、${group.missingDays.toLocaleString('zh-CN')} 个证券日`
          + `，挂牌期外剔除 ${group.outsideDays.toLocaleString('zh-CN')} 个证券日`;
        if (!group.missingSymbols) return <p key={kind}>{title}</p>;
        return (
          <details key={kind}>
            <summary style={{ cursor: 'pointer', color: 'var(--amber)' }}>{title}</summary>
            <div className="mono" style={{ maxHeight: 180, overflowY: 'auto' }}>
              {warnings.filter(g => g.assetClass === kind).map(g =>
                `${g.symbol} 缺 ${g.missingDays}/${g.expectedDays} 天（覆盖 ${g.coveragePct}%）`
              ).join('；')}
            </div>
          </details>
        );
      })}
      {!!coverage.unverified.length && (
        <details>
          <summary>挂牌日期待核 · {coverage.unverified.length} 只标的有缺行，另列待核</summary>
          <div className="mono" style={{ maxHeight: 180, overflowY: 'auto' }}>
            {coverage.unverified.map(row =>
              `${row.symbol}（${labels[row.assetClass]}）${row.reason}，${row.uncertainDays} 天待核`
            ).join('；')}
          </div>
        </details>
      )}
    </section>
  );
}
