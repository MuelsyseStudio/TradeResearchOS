import type { IndexAnalysisDayPoint } from '../types';

type TrendBar = Pick<IndexAnalysisDayPoint, 'date' | 'signal' | 'tempState' | 'close' | 'ma20' | 'ma60' | 'basisSwitched'>;
export type TrendSignalRole = 'first' | 'repeat' | 'observation';

function confirmsMediumTrend(bar: TrendBar): boolean {
  const { close, ma20, ma60 } = bar;
  if (bar.basisSwitched || ma20 == null || ma60 == null ||
      ![close, ma20, ma60].every(value => Number.isFinite(value) && value > 0)) return false;

  return bar.signal === 'B'
    ? bar.tempState === '↑升温确认' && close >= ma20 && ma20 > ma60
    : bar.signal === 'S' && bar.tempState === '↓降温确认' && close <= ma20 && ma20 < ma60;
}

// Use the full chronological response. Zooming or selecting a replay date must not start a new trend.
export function classifyTrendSignals(bars: readonly TrendBar[]): ReadonlyMap<string, TrendSignalRole> {
  const roles = new Map<string, TrendSignalRole>();
  let lastConfirmed: TrendBar['signal'] = null;
  for (const bar of bars) {
    if (!bar.signal) continue;
    if (bar.signal === lastConfirmed) {
      roles.set(bar.date, 'repeat');
    } else if (confirmsMediumTrend(bar)) {
      roles.set(bar.date, 'first');
      lastConfirmed = bar.signal;
    } else {
      roles.set(bar.date, 'observation');
    }
  }
  return roles;
}
