"""Strictly causal Market Stress Evidences engine (v2) backed by read-only DuckDB.

Aligned 100% with 00_行情温度与仓位公式.md Section 4:
- Evidence 1 (`sell_impact` 卖出冲击):
    For each eligible active stock i on trading day t:
        impact_i = max(0, -(close_t / close_{t-1} - 1)) / (amount_t / med20_amt_{t-20..t-1, i})
    Cross-sectional median `sell_impact_med_t` (requiring >=85% eligible coverage).
    Triggered iff strictly prior 252-obs empirical percentile Q_prior >= 90 AND down_ratio_t >= 0.65.
- Evidence 2 (`crowding_fade` 拥挤松动):
    `top10_share_t = sum(largest 10 amounts) / sum(all active amounts)` (>=85% coverage).
    Triggered iff strictly prior 252-obs Q_prior(top10_share_t) >= 90 AND (B_t - B_{t-5}) <= -10.
- Evidence 3 (`protection_credit` 保护/信用压力):
    Strictly local 30-day implied volatility series from `market_iv_daily`:
    - CN: `cn_300etf_qvix` (NEVER substitutes US VIX!)
    - HK: `hk_vhsi`
    - US: `us_vix`
    Triggered iff strictly prior 252-obs Q_prior(IV_t) >= 90 AND IV_t > IV_{t-5}.
    Dates beyond the latest published IV date honestly report `available: False` (zero forward-fill).
"""

from __future__ import annotations

from bisect import bisect_right
import logging
import warnings
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from ..storage.db_lock import DuckDBLockTimeoutError, acquire_db_lock

import duckdb
import numpy as np
import pandas as pd

logger = logging.getLogger(__name__)

from .accelerator import accel_nanmedian_axis1, accel_rolling_2d, accel_rolling_median_2d
from .breadth_temperature import (
    MA_LONG_WINDOW,
    MA_SHORT_WINDOW,
    MIN_COVERAGE_RATIO,
    _has_table,
    _normalize_as_of_date,
    _resolve_existing_db_file,
    _rolling_mean_2d,
    _round_clean,
    load_pool_panel,
)

PERCENTILE_WINDOW = 252
MED_AMOUNT_WINDOW = 20
MED_AMOUNT_MIN_PERIODS = 15
STRESS_PERCENTILE_THRESHOLD = 90.0
SELL_IMPACT_DOWN_RATIO_THRESHOLD = 0.65
CROWDING_BREADTH_DROP_THRESHOLD = -10.0

LOCAL_IV_SPECS: dict[str, tuple[str, str]] = {
    "CN": ("cn_300etf_qvix", "300ETF波动"),
    "HK": ("hk_vhsi", "恒指波幅"),
    "US": ("us_vix", "标普VIX"),
}


def compute_prior_percentile_series(values: np.ndarray, window: int = PERCENTILE_WINDOW) -> np.ndarray:
    """Strictly causal prior empirical percentile Q_prior(x_t) over last `window` valid obs strictly before t.

    Per 00_行情温度与仓位公式.md Section 2:
    Q = 100 * (count(prior < x_t) + 0.5 * count(prior == x_t)) / window; returns NaN if < window prior obs.
    """
    arr = np.asarray(values, dtype=np.float64)
    n = len(arr)
    out = np.full(n, np.nan, dtype=np.float64)
    if window <= 0 or n <= window:
        return out
    ring = np.empty(window, dtype=np.float64)
    count = 0
    inv_w = 100.0 / float(window)
    for i in range(n):
        cur = arr[i]
        if np.isfinite(cur):
            if count >= window:
                less = int(np.count_nonzero(ring < cur))
                equal = int(np.count_nonzero(ring == cur))
                out[i] = (less + 0.5 * equal) * inv_w
            ring[count % window] = cur
            count += 1
    return out


def _compute_local_iv_evidence_map(
    resolved_db: Path,
    market: str,
    as_of_date: str | None = None,
) -> tuple[dict[str, dict[str, Any]], str | None]:
    """Compute strictly local Evidence 3 (`protection_credit`) per date from `market_iv_daily`."""
    spec = LOCAL_IV_SPECS.get(market)
    if spec is None:
        return {}, None
    series_id, display_name = spec

    resources = ExitStack()
    try:
        resources.enter_context(acquire_db_lock(resolved_db, "read"))
        conn = resources.enter_context(duckdb.connect(str(resolved_db), read_only=True))
        if not _has_table(conn, "market_iv_daily"):
            return {}, None
        if as_of_date is not None:
            df = conn.execute(
                """
                SELECT CAST(trade_date AS VARCHAR) AS trade_date, iv_close
                FROM market_iv_daily
                WHERE upper(market) = upper(?) AND lower(series_id) = lower(?)
                  AND trade_date <= CAST(? AS DATE)
                ORDER BY trade_date ASC
                """,
                [market, series_id, as_of_date],
            ).fetchdf()
        else:
            df = conn.execute(
                """
                SELECT CAST(trade_date AS VARCHAR) AS trade_date, iv_close
                FROM market_iv_daily
                WHERE upper(market) = upper(?) AND lower(series_id) = lower(?)
                ORDER BY trade_date ASC
                """,
                [market, series_id],
            ).fetchdf()
    except DuckDBLockTimeoutError:
        logger.warning("DuckDB lock timeout while reading local IV series (%s) from %s", market, resolved_db)
        raise
    except (duckdb.CatalogException, duckdb.BinderException) as exc:
        logger.warning("market_iv_daily catalog/schema unavailable in %s for %s: %s", resolved_db, market, exc)
        return {}, None
    except duckdb.Error as exc:
        logger.warning("DuckDB error while reading local IV series (%s) from %s: %s", market, resolved_db, exc)
        raise
    finally:
        resources.close()

    if df.empty:
        return {}, None

    dates = df["trade_date"].astype(str).str.slice(0, 10).tolist()
    vals = pd.to_numeric(df["iv_close"], errors="coerce").to_numpy(dtype=np.float64)
    q_iv = compute_prior_percentile_series(vals, PERCENTILE_WINDOW)
    max_iv_date = dates[-1] if dates else None

    out: dict[str, dict[str, Any]] = {}
    for i, d in enumerate(dates):
        cur = vals[i]
        q = q_iv[i]
        prev5 = vals[i - 5] if i >= 5 else np.nan
        if np.isfinite(cur) and np.isfinite(q) and np.isfinite(prev5):
            delta5 = cur - prev5
            triggered = bool(q >= STRESS_PERCENTILE_THRESHOLD and delta5 > 0.0)
            out[d] = {
                "id": "protection_credit",
                "label": "保护/信用压力",
                "available": True,
                "triggered": triggered,
                "value": f"{display_name} {cur:.2f}（分位 {q:.1f}%，5日 {delta5:+.2f}）",
                "threshold": "本地波动或信用分位≥90 且5日上行",
                "ivClose": _round_clean(cur, 2),
                "percentile": _round_clean(q, 2),
                "delta5d": _round_clean(delta5, 2),
            }
        elif np.isfinite(cur):
            out[d] = {
                "id": "protection_credit",
                "label": "保护/信用压力",
                "available": False,
                "triggered": False,
                "value": f"{display_name} {cur:.2f}（历史样本不足252日，分位预热中）",
                "threshold": "本地波动或信用分位≥90 且5日上行",
            }
    return out, max_iv_date


def _compute_cn_equity_stress(
    resolved_db: Path,
    days: int,
    as_of_date: str | None = None,
) -> tuple[list[str], dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    """Compute CN Evidence 1 (`sell_impact`) & Evidence 2 (`crowding_fade`) on survivor-bias-free cn_all."""
    # Need MA200 (200d) + prior percentile warmup (252d) + target days
    fetch_limit = max(days, 300) + PERCENTILE_WINDOW + MA_LONG_WINDOW + 30
    panel = load_pool_panel(resolved_db, "cn_all", fetch_limit=fetch_limit, as_of_date=as_of_date)
    if not panel["ok"]:
        return [], {}, {}

    dates: list[str] = panel["dates"]
    active_close: np.ndarray = panel["activeClose"]
    active_amount: np.ndarray = panel["activeAmount"]
    expected_on_day: np.ndarray = panel["expectedOnDay"]
    n_dates, n_syms = active_close.shape
    if n_dates < PERCENTILE_WINDOW + 25 or n_syms < 10:
        return dates, {}, {}

    # 1) Daily returns & Breadth B (exact same definition as breadth_temperature.py)
    prev_close = np.empty_like(active_close)
    prev_close[0] = np.nan
    prev_close[1:] = active_close[:-1]
    with np.errstate(divide="ignore", invalid="ignore"):
        daily_ret = np.where(
            np.isfinite(active_close) & np.isfinite(prev_close) & (prev_close > 0.0),
            active_close / prev_close - 1.0,
            np.nan,
        )

    ma50 = _rolling_mean_2d(active_close, MA_SHORT_WINDOW)
    ma200 = _rolling_mean_2d(active_close, MA_LONG_WINDOW)
    ready_b = np.isfinite(active_close) & np.isfinite(ma50) & np.isfinite(ma200)
    n_breadth = np.sum(ready_b, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        cov_b = np.where(expected_on_day > 0.0, n_breadth / expected_on_day, 0.0)
        b50_pct = np.where(n_breadth > 0, (np.sum(ready_b & (active_close > ma50), axis=1) / n_breadth) * 100.0, np.nan)
        b200_pct = np.where(n_breadth > 0, (np.sum(ready_b & (active_close > ma200), axis=1) / n_breadth) * 100.0, np.nan)
    b_score = np.where(cov_b >= MIN_COVERAGE_RATIO, 0.6 * b50_pct + 0.4 * b200_pct, np.nan)

    # 2) Evidence 1 (`sell_impact`): strictly prior 20-day median amount (Numba parallel quickselect)
    med20_amt = accel_rolling_median_2d(
        active_amount, MED_AMOUNT_WINDOW, min_periods=MED_AMOUNT_MIN_PERIODS, shift=1
    )
    if med20_amt is None:
        med20_amt = (
            pd.DataFrame(active_amount)
            .shift(1)
            .rolling(MED_AMOUNT_WINDOW, min_periods=MED_AMOUNT_MIN_PERIODS)
            .median()
            .to_numpy(dtype=np.float64)
        )
    valid_ret = np.isfinite(daily_ret)
    n_valid_ret = np.sum(valid_ret, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        cov_ret = np.where(expected_on_day > 0.0, n_valid_ret / expected_on_day, 0.0)
        down_ratio = np.where(
            (cov_ret >= MIN_COVERAGE_RATIO) & (n_valid_ret > 0),
            np.sum(valid_ret & (daily_ret < 0.0), axis=1) / n_valid_ret,
            np.nan,
        )

    valid_imp = (
        valid_ret
        & np.isfinite(active_amount)
        & (active_amount > 0.0)
        & np.isfinite(med20_amt)
        & (med20_amt > 0.0)
    )
    n_valid_imp = np.sum(valid_imp, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        cov_imp = np.where(expected_on_day > 0.0, n_valid_imp / expected_on_day, 0.0)
        rel_vol = np.where(valid_imp, active_amount / med20_amt, np.nan)
        neg_ret = np.where(valid_imp, np.maximum(0.0, -daily_ret), np.nan)
        impact_mat = np.where(valid_imp & (rel_vol > 0.0), neg_ret / rel_vol, np.nan)

    sell_impact_med = accel_nanmedian_axis1(impact_mat)
    if sell_impact_med is None:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", category=RuntimeWarning)
            sell_impact_med = np.nanmedian(impact_mat, axis=1)
    sell_impact_med = np.where(cov_imp >= MIN_COVERAGE_RATIO, sell_impact_med, np.nan)
    q_impact = compute_prior_percentile_series(sell_impact_med, PERCENTILE_WINDOW)

    # 3) Evidence 2 (`crowding_fade`): top-10 amount concentration + 5-day breadth drop
    valid_amt = np.isfinite(active_amount) & (active_amount > 0.0)
    n_valid_amt = np.sum(valid_amt, axis=1)
    with np.errstate(divide="ignore", invalid="ignore"):
        cov_amt = np.where(expected_on_day > 0.0, n_valid_amt / expected_on_day, 0.0)

    top10_share = np.full(n_dates, np.nan, dtype=np.float64)
    for i in range(n_dates):
        if cov_amt[i] < MIN_COVERAGE_RATIO or n_valid_amt[i] < 10:
            continue
        amts = active_amount[i, valid_amt[i]]
        tot = float(np.sum(amts))
        if tot <= 0.0:
            continue
        top10_sum = float(np.sum(np.partition(amts, -10)[-10:]))
        top10_share[i] = top10_sum / tot

    q_top10 = compute_prior_percentile_series(top10_share, PERCENTILE_WINDOW)

    e1_map: dict[str, dict[str, Any]] = {}
    e2_map: dict[str, dict[str, Any]] = {}
    for i, d in enumerate(dates):
        imp_v = sell_impact_med[i]
        imp_q = q_impact[i]
        dr = down_ratio[i]
        if np.isfinite(imp_v) and np.isfinite(imp_q) and np.isfinite(dr):
            trig1 = bool(imp_q >= STRESS_PERCENTILE_THRESHOLD and dr >= SELL_IMPACT_DOWN_RATIO_THRESHOLD)
            e1_map[d] = {
                "id": "sell_impact",
                "label": "卖出冲击",
                "available": True,
                "triggered": trig1,
                "value": f"冲击中位 {imp_v * 100:.2f}%（分位 {imp_q:.1f}%，下跌 {dr * 100:.1f}%）",
                "threshold": "分位≥90 且下跌家数≥65%",
                "sellImpactMed": _round_clean(imp_v * 100.0, 4),
                "percentile": _round_clean(imp_q, 2),
                "downRatioPct": _round_clean(dr * 100.0, 2),
            }

        t10_v = top10_share[i]
        t10_q = q_top10[i]
        b_cur = b_score[i]
        b_prev5 = b_score[i - 5] if i >= 5 else np.nan
        if np.isfinite(t10_v) and np.isfinite(t10_q) and np.isfinite(b_cur) and np.isfinite(b_prev5):
            b_diff = b_cur - b_prev5
            trig2 = bool(t10_q >= STRESS_PERCENTILE_THRESHOLD and b_diff <= CROWDING_BREADTH_DROP_THRESHOLD)
            e2_map[d] = {
                "id": "crowding_fade",
                "label": "拥挤松动",
                "available": True,
                "triggered": trig2,
                "value": f"前十占比 {t10_v * 100:.2f}%（分位 {t10_q:.1f}%，广度5日 {b_diff:+.1f}分）",
                "threshold": "集中度分位≥90 且广度5日降≥10分",
                "top10SharePct": _round_clean(t10_v * 100.0, 2),
                "percentile": _round_clean(t10_q, 2),
                "breadthDiff5d": _round_clean(b_diff, 2),
            }

    return dates, e1_map, e2_map


def _default_unavailable(ev_id: str, market: str, max_iv_date: str | None = None) -> dict[str, Any]:
    if ev_id == "sell_impact":
        return {
            "id": "sell_impact",
            "label": "卖出冲击",
            "available": False,
            "triggered": False,
            "value": "待接入个股成交冲击序列",
            "threshold": "分位≥90 且下跌家数≥65%",
        }
    if ev_id == "crowding_fade":
        return {
            "id": "crowding_fade",
            "label": "拥挤松动",
            "available": False,
            "triggered": False,
            "value": "待接入前十成交集中度",
            "threshold": "集中度分位≥90 且广度5日降≥10分",
        }
    if market == "CN":
        val = (
            f"本地300ETF波动更新至 {max_iv_date}，当日暂缺"
            if max_iv_date
            else "本地隐含波动未接入（绝不代入美股VIX）"
        )
    else:
        val = (
            f"本地隐含波动更新至 {max_iv_date}，当日暂缺"
            if max_iv_date
            else "本地隐含波动与信用利差待接入"
        )
    return {
        "id": "protection_credit",
        "label": "保护/信用压力",
        "available": False,
        "triggered": False,
        "value": val,
        "threshold": "本地波动或信用分位≥90 且5日上行",
    }


def compute_market_stress_series(
    db_path: str | Path,
    market: str = "CN",
    days: int = 400,
    as_of_date: str | None = None,
) -> dict[str, Any]:
    """Compute per-date Market Stress Evidences (E1, E2, E3) for CN / HK / US from read-only DuckDB."""
    as_of_norm = _normalize_as_of_date(as_of_date)
    mkt = str(market or "CN").strip().upper()
    if mkt not in ("CN", "HK", "US"):
        mkt = "CN"
    target_days = max(1, int(days or 400))

    resolved_db = _resolve_existing_db_file(db_path)
    if resolved_db is None:
        return {
            "ok": True,
            "market": mkt,
            "maxIvDate": None,
            "series": [],
        }

    e3_map, max_iv_date = _compute_local_iv_evidence_map(resolved_db, mkt, as_of_date=as_of_norm)
    e1_map: dict[str, dict[str, Any]] = {}
    e2_map: dict[str, dict[str, Any]] = {}
    eq_dates: list[str] = []

    if mkt == "CN":
        eq_dates, e1_map, e2_map = _compute_cn_equity_stress(resolved_db, target_days, as_of_date=as_of_norm)

    all_dates = sorted(set(eq_dates) | set(e3_map.keys()))
    if not all_dates:
        return {
            "ok": True,
            "market": mkt,
            "maxIvDate": max_iv_date,
            "series": [],
        }

    iv_dates_sorted = sorted(e3_map.keys())
    out_dates = all_dates[-target_days:]
    series: list[dict[str, Any]] = []
    for d in out_dates:
        ev1 = e1_map.get(d) or _default_unavailable("sell_impact", mkt, None)
        ev2 = e2_map.get(d) or _default_unavailable("crowding_fade", mkt, None)
        idx = bisect_right(iv_dates_sorted, d)
        row_max_iv = iv_dates_sorted[idx - 1] if idx > 0 else None
        ev3 = e3_map.get(d) or _default_unavailable("protection_credit", mkt, row_max_iv)
        series.append(
            {
                "date": d,
                "evidences": [ev1, ev2, ev3],
            }
        )

    return {
        "ok": True,
        "market": mkt,
        "maxIvDate": max_iv_date,
        "series": series,
    }
