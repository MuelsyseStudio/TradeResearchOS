"""Strictly causal Bottom Diagnostics breadth engine (Direction 2) backed by read-only DuckDB.

Reuses ``breadth_temperature.load_pool_panel`` (MIN_COVERAGE_RATIO = 0.85, HFQ-adjusted,
calendar-aligned, survivor-bias-free ``cn_all`` panel, zero forward-fill) and
``market_stress.compute_prior_percentile_series`` (PERCENTILE_WINDOW = 252).

Computes strictly point-in-time (zero lookahead):
- 250-trading-day (52-week) New Highs (NH) and New Lows (NL) on active eligible stocks.
- ``hl = (NH - NL) / max(NH + NL, 1)`` and 5-day moving average ``hl5`` (plus 1d/5d slope).
- New-low exhaustion: ``nl_exhaust = 1 - NL_5d_avg / max(NL_60d_peak, 1)`` (0 when 60d peak == 0).
- Strictly prior 252-obs empirical percentiles ``Q_prior(hl)``, ``Q_prior(hl5)``, ``Q_prior(nl_exhaust)``.
- 20-trading-day causal panic extreme check (``hl <= -0.80`` or ``hl5 <= -0.60`` or ``Q_prior(hl) <= 5%``).
- Value-weighted up-amount flow ``F`` (``fRaw``, ``f5d``, 1d/5d deltas, ``Q_prior(f5dSlope5d)``)
  using the exact same definition as ``breadth_temperature.py``.

CLI usage:
    python -B -m quant_engine.core.bottom_diagnostics --data-dir <dir> [--days 60] [--as-of YYYY-MM-DD]
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from .breadth_temperature import (
    FLOW_SMOOTH_WINDOW,
    MIN_COVERAGE_RATIO,
    _normalize_as_of_date,
    _resolve_existing_db_file,
    _round_clean,
    load_pool_panel,
)
from .market_stress import PERCENTILE_WINDOW, compute_prior_percentile_series

NEW_HL_WINDOW = 250
MIN_HL_WINDOW_RATIO = 0.80
HL_SMOOTH_WINDOW = 5
NL_PEAK_WINDOW = 60
NL_PEAK_MIN_PERIODS = 5
PANIC_LOOKBACK_WINDOW = 20
PANIC_HL_THRESHOLD = -0.80
PANIC_HL5_THRESHOLD = -0.60
PANIC_Q_PRIOR_THRESHOLD = 5.0
HISTORY_DAYS_DEFAULT = 20


def _opt_round(val: float, ndigits: int) -> float | None:
    if not np.isfinite(val):
        return None
    return _round_clean(val, ndigits)


def _insufficient_result(
    pool_id: str,
    covered_count: int,
    expected_count: int,
    *,
    as_of_date: str | None = None,
    panel_last_date: str | None = None,
    latest_date_coverage_ratio: float | None = None,
    reason: str = "coverage_or_history_insufficient",
) -> dict[str, Any]:
    ratio = _round_clean(covered_count / expected_count, 4) if expected_count > 0 else 0.0
    return {
        "ok": True,
        "poolId": pool_id,
        "basis": "insufficient",
        "coveredCount": int(covered_count),
        "expectedCount": int(expected_count),
        "coverageRatio": float(ratio),
        "isPit": False,
        "newHlWindow": int(NEW_HL_WINDOW),
        "percentileWindow": int(PERCENTILE_WINDOW),
        "asOfDate": as_of_date,
        "panelLastDate": panel_last_date,
        "latestValidDate": None,
        "latestDayInsufficient": True,
        "latestDateCoverageRatio": latest_date_coverage_ratio,
        "reason": reason,
        "latest": None,
        "series": [],
        "history20d": [],
    }


def compute_bottom_diagnostics_series(
    db_path: str | Path,
    days: int = 60,
    as_of_date: str | None = None,
    pool_id: str = "cn_all",
) -> dict[str, Any]:
    """Compute strictly PIT 250-day NH/NL breadth reversal & up-flow diagnostics from read-only DuckDB."""
    as_of_norm = _normalize_as_of_date(as_of_date)
    target_days = max(HISTORY_DAYS_DEFAULT, int(days or 60))

    # Warmup covers 250d NH/NL window + 252d Q_prior window + 60d peak/buffer + target output window
    fetch_limit = max(target_days, NL_PEAK_WINDOW) + NEW_HL_WINDOW + PERCENTILE_WINDOW + 40

    resolved_db = _resolve_existing_db_file(db_path)
    if resolved_db is None:
        return _insufficient_result(
            str(pool_id or "cn_all"),
            0,
            0,
            as_of_date=as_of_norm,
            reason="duckdb_not_found",
        )

    panel = load_pool_panel(
        resolved_db,
        pool_id,
        fetch_limit=fetch_limit,
        as_of_date=as_of_norm,
    )
    canonical = str(panel.get("canonical") or pool_id or "cn_all")
    covered_count = int(panel.get("coveredCount") or 0)
    expected_count = int(panel.get("expectedCount") or 0)
    if not panel.get("ok"):
        return _insufficient_result(
            canonical,
            covered_count,
            expected_count,
            as_of_date=as_of_norm,
            reason="pool_panel_insufficient",
        )

    dates: list[str] = panel["dates"]
    active_close: np.ndarray = panel["activeClose"]
    active_amount: np.ndarray = panel["activeAmount"]
    expected_on_day: np.ndarray = panel["expectedOnDay"]
    member_mask: np.ndarray | None = panel.get("memberMask")
    has_snapshot_mask: np.ndarray | None = panel.get("hasSnapshotMask")
    is_pit: bool = bool(panel.get("isPit", False))

    n_dates, n_syms = active_close.shape
    panel_last_date = dates[-1] if dates else None
    if n_dates < NEW_HL_WINDOW or n_syms == 0:
        return _insufficient_result(
            canonical,
            covered_count,
            expected_count,
            as_of_date=as_of_norm,
            panel_last_date=panel_last_date,
            reason="insufficient_trading_days_for_250d_window",
        )

    close_df = pd.DataFrame(active_close)

    # 1) Strictly causal 250-day (52-week) NH / NL (zero forward-fill, zero lookahead)
    # Require stock to be actively trading today AND have >= 80% valid observations in the prior 249 sessions
    # so short suspensions do not drop stocks permanently, while newly listed IPOs and suspended stocks are excluded.
    prior_win = max(1, int(NEW_HL_WINDOW) - 1)
    min_prior_obs = max(1, int(round(prior_win * MIN_HL_WINDOW_RATIO)))
    shifted_close = close_df.shift(1)
    prior_max = shifted_close.rolling(prior_win, min_periods=min_prior_obs).max().to_numpy(dtype=np.float64)
    prior_min = shifted_close.rolling(prior_win, min_periods=min_prior_obs).min().to_numpy(dtype=np.float64)

    ready_hl = np.isfinite(active_close) & np.isfinite(prior_max) & np.isfinite(prior_min)
    if member_mask is not None:
        ready_hl = ready_hl & member_mask

    n_valid = np.sum(ready_hl, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        coverage_hl = np.where(expected_on_day > 0.0, n_valid / expected_on_day, 0.0)

    nh_raw = np.sum(ready_hl & (active_close > prior_max), axis=1).astype(np.float64)
    nl_raw = np.sum(ready_hl & (active_close < prior_min), axis=1).astype(np.float64)

    day_valid_hl = (coverage_hl >= MIN_COVERAGE_RATIO) & (n_valid > 0)
    if has_snapshot_mask is not None:
        day_valid_hl = day_valid_hl & has_snapshot_mask

    nh_arr = np.where(day_valid_hl, nh_raw, np.nan)
    nl_arr = np.where(day_valid_hl, nl_raw, np.nan)
    with np.errstate(divide="ignore", invalid="ignore"):
        denom_hl = np.maximum(nh_arr + nl_arr, 1.0)
        hl_arr = np.where(day_valid_hl, (nh_arr - nl_arr) / denom_hl, np.nan)
        nh_pct_arr = np.where(day_valid_hl & (n_valid > 0), (nh_arr / n_valid) * 100.0, np.nan)
        nl_pct_arr = np.where(day_valid_hl & (n_valid > 0), (nl_arr / n_valid) * 100.0, np.nan)

    # 2) Rolling 5d averages & 60d new-low peak exhaustion (zero forward-fill across missing/low-coverage days)
    hl5_arr = (
        pd.Series(hl_arr)
        .rolling(HL_SMOOTH_WINDOW, min_periods=HL_SMOOTH_WINDOW)
        .mean()
        .to_numpy(dtype=np.float64)
    )
    hl5_delta1d = np.full(n_dates, np.nan, dtype=np.float64)
    hl5_slope5d = np.full(n_dates, np.nan, dtype=np.float64)
    if n_dates > 1:
        hl5_delta1d[1:] = hl5_arr[1:] - hl5_arr[:-1]
    if n_dates > 5:
        hl5_slope5d[5:] = hl5_arr[5:] - hl5_arr[:-5]

    nl_5d_avg = (
        pd.Series(nl_arr)
        .rolling(HL_SMOOTH_WINDOW, min_periods=HL_SMOOTH_WINDOW)
        .mean()
        .to_numpy(dtype=np.float64)
    )
    nl_60d_peak = (
        pd.Series(nl_arr)
        .rolling(NL_PEAK_WINDOW, min_periods=NL_PEAK_MIN_PERIODS)
        .max()
        .to_numpy(dtype=np.float64)
    )
    nl_exhaust = np.full(n_dates, np.nan, dtype=np.float64)
    valid_exh = np.isfinite(nl_5d_avg) & np.isfinite(nl_60d_peak)
    for i in range(n_dates):
        if not valid_exh[i]:
            continue
        peak = float(nl_60d_peak[i])
        if peak <= 0.0:
            # No new lows occurred in the 60d lookback window -> zero exhaustion (not a panic washout)
            nl_exhaust[i] = 0.0
        else:
            raw_ex = 1.0 - float(nl_5d_avg[i]) / max(peak, 1.0)
            nl_exhaust[i] = float(np.clip(raw_ex, 0.0, 1.0))

    # 3) Strictly causal 252-day prior empirical percentiles Q_prior
    q_prior_hl = compute_prior_percentile_series(hl_arr, PERCENTILE_WINDOW)
    q_prior_hl5 = compute_prior_percentile_series(hl5_arr, PERCENTILE_WINDOW)
    q_prior_exhaust = compute_prior_percentile_series(nl_exhaust, PERCENTILE_WINDOW)

    # 4) Value-weighted up-amount flow participation F (identical definition to breadth_temperature.py)
    prev_close = shifted_close.to_numpy(dtype=np.float64)
    ready_f = np.isfinite(active_close) & np.isfinite(prev_close) & np.isfinite(active_amount)
    if member_mask is not None:
        ready_f = ready_f & member_mask
    n_flow = np.sum(ready_f, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        flow_coverage = np.where(expected_on_day > 0.0, n_flow / expected_on_day, 0.0)
    diff = active_close - prev_close
    up_weight = np.where(diff > 0.0, 1.0, np.where(diff == 0.0, 0.5, 0.0))
    total_amount = np.sum(np.where(ready_f, active_amount, 0.0), axis=1)
    up_amount = np.sum(np.where(ready_f, up_weight * active_amount, 0.0), axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        f_raw = np.where(
            (flow_coverage >= MIN_COVERAGE_RATIO) & (total_amount > 0.0),
            (up_amount / total_amount) * 100.0,
            np.nan,
        )
    f_5d = (
        pd.Series(f_raw)
        .rolling(FLOW_SMOOTH_WINDOW, min_periods=FLOW_SMOOTH_WINDOW)
        .mean()
        .to_numpy(dtype=np.float64)
    )
    f5d_delta1d = np.full(n_dates, np.nan, dtype=np.float64)
    f5d_prev_delta1d = np.full(n_dates, np.nan, dtype=np.float64)
    f5d_slope5d = np.full(n_dates, np.nan, dtype=np.float64)
    if n_dates > 1:
        f5d_delta1d[1:] = f_5d[1:] - f_5d[:-1]
    if n_dates > 2:
        f5d_prev_delta1d[2:] = f_5d[1:-1] - f_5d[:-2]
    if n_dates > 5:
        f5d_slope5d[5:] = f_5d[5:] - f_5d[:-5]
    q_prior_f5d_slope = compute_prior_percentile_series(f5d_slope5d, PERCENTILE_WINDOW)

    # 5) Assemble strictly causal per-day records (fail-closed on <85% coverage days)
    series: list[dict[str, Any]] = []
    last_valid_idx = -1
    for i in range(n_dates):
        if not day_valid_hl[i] or not np.isfinite(hl_arr[i]):
            continue
        last_valid_idx = i

        # 20-trading-day causal panic extreme check (strictly <= i)
        win_start = max(0, i - PANIC_LOOKBACK_WINDOW + 1)
        panic_in_20d = False
        panic_trigger_date: str | None = None
        min_hl_20d = np.nan
        min_hl5_20d = np.nan
        min_q_hl_20d = np.nan
        for k in range(win_start, i + 1):
            hk = hl_arr[k]
            h5k = hl5_arr[k]
            qk = q_prior_hl[k]
            if np.isfinite(hk):
                min_hl_20d = hk if not np.isfinite(min_hl_20d) else min(min_hl_20d, hk)
            if np.isfinite(h5k):
                min_hl5_20d = h5k if not np.isfinite(min_hl5_20d) else min(min_hl5_20d, h5k)
            if np.isfinite(qk):
                min_q_hl_20d = qk if not np.isfinite(min_q_hl_20d) else min(min_q_hl_20d, qk)
            is_panic_day = (
                (np.isfinite(hk) and hk <= PANIC_HL_THRESHOLD)
                or (np.isfinite(h5k) and h5k <= PANIC_HL5_THRESHOLD)
                or (np.isfinite(qk) and qk <= PANIC_Q_PRIOR_THRESHOLD)
            )
            if is_panic_day:
                panic_in_20d = True
                panic_trigger_date = dates[k]

        f5d_turned_pos = bool(
            np.isfinite(f5d_delta1d[i])
            and np.isfinite(f5d_prev_delta1d[i])
            and f5d_delta1d[i] > 0.0
            and f5d_prev_delta1d[i] <= 0.0
        )

        series.append(
            {
                "date": dates[i],
                "nValid": int(n_valid[i]),
                "nExpected": int(round(expected_on_day[i])),
                "coverageRatio": _round_clean(coverage_hl[i], 4),
                "nh": int(round(nh_arr[i])),
                "nl": int(round(nl_arr[i])),
                "nhPct": _opt_round(nh_pct_arr[i], 2),
                "nlPct": _opt_round(nl_pct_arr[i], 2),
                "hl": _opt_round(hl_arr[i], 4),
                "hl5": _opt_round(hl5_arr[i], 4),
                "hl5Delta1d": _opt_round(hl5_delta1d[i], 4),
                "hl5Slope5d": _opt_round(hl5_slope5d[i], 4),
                "nl5dAvg": _opt_round(nl_5d_avg[i], 2),
                "nl60dPeak": _opt_round(nl_60d_peak[i], 2),
                "nlExhaustion": _opt_round(nl_exhaust[i], 4),
                "qPriorHl": _opt_round(q_prior_hl[i], 2),
                "qPriorHl5": _opt_round(q_prior_hl5[i], 2),
                "qPriorNlExhaust": _opt_round(q_prior_exhaust[i], 2),
                "panicIn20d": panic_in_20d,
                "panicTriggerDate": panic_trigger_date,
                "minHl20d": _opt_round(min_hl_20d, 4),
                "minHl5_20d": _opt_round(min_hl5_20d, 4),
                "minQPriorHl20d": _opt_round(min_q_hl_20d, 2),
                "fRaw": _opt_round(f_raw[i], 2),
                "f5d": _opt_round(f_5d[i], 2),
                "f5dDelta1d": _opt_round(f5d_delta1d[i], 2),
                "f5dPrevDelta1d": _opt_round(f5d_prev_delta1d[i], 2),
                "f5dSlope5d": _opt_round(f5d_slope5d[i], 2),
                "qPriorF5dSlope": _opt_round(q_prior_f5d_slope[i], 2),
                "f5dTurnedPositive": f5d_turned_pos,
                "flowCoverageRatio": _round_clean(flow_coverage[i], 4),
            }
        )

    latest_day_cov = _round_clean(coverage_hl[-1], 4) if n_dates > 0 else 0.0
    if not series:
        return _insufficient_result(
            canonical,
            covered_count,
            expected_count,
            as_of_date=as_of_norm,
            panel_last_date=panel_last_date,
            latest_date_coverage_ratio=latest_day_cov,
            reason="no_days_passed_85pct_coverage",
        )

    latest_valid_date = series[-1]["date"]
    latest_day_insufficient = bool(
        (panel_last_date is not None and latest_valid_date != panel_last_date)
        or (as_of_norm is not None and panel_last_date == as_of_norm and latest_valid_date != as_of_norm)
    )

    out_expected = int(round(expected_on_day[last_valid_idx])) if last_valid_idx >= 0 else expected_count
    out_covered = int(n_valid[last_valid_idx]) if last_valid_idx >= 0 else covered_count
    out_ratio = _round_clean(coverage_hl[last_valid_idx], 4) if last_valid_idx >= 0 else 0.0
    out_basis = "historical_constituents" if is_pit else "current_roster_breadth"

    sliced = series[-target_days:]
    return {
        "ok": True,
        "poolId": canonical,
        "basis": out_basis,
        "coveredCount": out_covered,
        "expectedCount": out_expected,
        "coverageRatio": float(out_ratio),
        "isPit": is_pit,
        "newHlWindow": int(NEW_HL_WINDOW),
        "percentileWindow": int(PERCENTILE_WINDOW),
        "asOfDate": as_of_norm or panel_last_date,
        "panelLastDate": panel_last_date,
        "latestValidDate": latest_valid_date,
        "latestDayInsufficient": latest_day_insufficient,
        "latestDateCoverageRatio": float(latest_day_cov),
        "latest": sliced[-1] if sliced else None,
        "series": sliced,
        "history20d": sliced[-HISTORY_DAYS_DEFAULT:],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Compute strictly PIT 250-day NH/NL breadth diagnostics from read-only DuckDB."
    )
    parser.add_argument("--data-dir", required=True, help="Quant data directory or path to market.duckdb")
    parser.add_argument("--pool", default="cn_all", help="Universe pool id (default: cn_all)")
    parser.add_argument("--days", type=int, default=60, help="Number of recent trading days to return")
    parser.add_argument("--as-of", dest="as_of_date", default=None, help="Optional YYYY-MM-DD PIT cutoff")
    args = parser.parse_args(argv)

    try:
        result = compute_bottom_diagnostics_series(
            args.data_dir,
            days=args.days,
            as_of_date=args.as_of_date,
            pool_id=args.pool,
        )
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False) + "\n")
        return 1

    sys.stdout.write(json.dumps(result, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
