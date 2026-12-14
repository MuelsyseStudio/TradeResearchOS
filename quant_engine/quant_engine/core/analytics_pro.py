"""Portfolio diagnostics, forward factor evaluation and rolling out-of-sample validation."""

from __future__ import annotations

import hashlib
import itertools
import json
import sqlite3
import time
from pathlib import Path
from typing import Any, Callable

import numpy as np

from .factor_engine import (PIT_NOTE, average_ranks, factor_weight_entries, load_market_panel,
                            panel_options, safe_divide, score_market_panel)
from .metrics import compute_performance_metrics
from .factor_orthogonality import (compute_orthogonal_residual_test, evaluate_preregistered_family_bh_fdr,
                                   run_mom20_vs_breakout20_pilot)


def _correlation(x, y):
    x = x - x.mean()
    y = y - y.mean()
    denom = np.linalg.norm(x) * np.linalg.norm(y)
    return float((x @ y) / denom) if denom > 1e-15 else None


def _std(values):
    return float(np.std(values, ddof=1)) if len(values) > 1 else 0.0


def _recovery_days(equity):
    if len(equity) < 2:
        return 0
    peaks = np.maximum.accumulate(equity)
    depths = 1 - safe_divide(equity, peaks)
    trough = int(np.argmax(depths))
    if depths[trough] <= 0:
        return 0
    peak = np.flatnonzero(equity[:trough + 1] == peaks[trough])[-1]
    recovered = np.flatnonzero(equity[trough:] >= peaks[trough])
    return int(trough + recovered[0] - peak) if recovered.size else None


def compute_pro_metrics(equity_curve, holdings_history=None, *, total_turnover=0.0, total_impact_cost=0.0,
                        total_short_borrow_fee=0.0, retried_fills_count=0, expired_retry_count=0,
                        annual_days=252, risk_free_rate=0.02):
    equity = np.asarray([row["equity"] for row in equity_curve], dtype=float)
    benchmark = np.asarray([row.get("benchmarkNav") for row in equity_curve], dtype=float)
    rets = safe_divide(equity[1:], np.where(equity[:-1] > 0, equity[:-1], np.nan)) - 1
    refs = safe_divide(benchmark[1:], benchmark[:-1]) - 1
    valid = np.isfinite(rets) & np.isfinite(refs)
    paired, refs = rets[valid], refs[valid]
    excess = paired - refs
    te = _std(excess) * np.sqrt(annual_days)
    bench_var = _std(refs) ** 2
    daily_rf = risk_free_rate / annual_days
    beta = float(np.cov(paired, refs)[0, 1] / bench_var) if bench_var > 1e-20 else None
    alpha = ((paired.mean() - daily_rf) - beta * (refs.mean() - daily_rf)) * annual_days * 100 if beta is not None else None
    denom = equity.mean() if len(equity) else 0
    return {"informationRatio": float(excess.mean() * annual_days / te) if te > 1e-12 else None,
            "trackingErrorPct": float(te * 100) if len(excess) >= 2 else None,
            "alphaAnnualPct": float(alpha) if alpha is not None else None, "beta": beta,
            "annualVolatilityPct": float(_std(rets[np.isfinite(rets)]) * np.sqrt(annual_days) * 100),
            "maxDrawdownRecoveryDays": _recovery_days(equity),
            "avgHoldingsCount": float(np.mean([row["count"] for row in holdings_history])) if holdings_history else 0.0,
            "annualTurnoverRatio": float(total_turnover / denom * annual_days / max(len(equity) - 1, 1)) if denom > 0 else 0.0,
            "totalImpactCost": float(total_impact_cost), "totalShortBorrowFee": float(total_short_borrow_fee),
            "retriedFillsCount": retried_fills_count, "expiredRetryCount": expired_retry_count}


def _ic_summary(values):
    finite = np.array([v for v in values if v is not None])
    if not finite.size:
        return None, None, None
    mean, std = float(finite.mean()), _std(finite)
    return mean, std, mean / std if std > 1e-12 else None


def compute_factor_ic_and_quantiles(score_panel, close_panel, dates, forward_days=5, n_quantiles=5, *, signal_indices=None):
    """Compare scores with forward returns, then compound disjoint quantile holding periods."""
    from .accelerator import accel_ic_and_quantiles

    if forward_days < 1 or n_quantiles < 2:
        raise ValueError("forwardDays must be positive and nQuantiles at least two")
    scores, prices = np.asarray(score_panel, dtype=np.float64), np.asarray(close_panel, dtype=np.float64)
    if scores.shape != prices.shape or scores.ndim != 2 or len(dates) != len(scores):
        raise ValueError("Score and close panels must align with dates")
    labels = [f"Q{q + 1}" for q in range(n_quantiles)]
    series, curves, layers = [], [], []
    nav = np.ones(n_quantiles + 1)
    next_period = 0
    candidates = list(range(len(dates) - forward_days)) if signal_indices is None else sorted(set(signal_indices))
    valid_cands = [i for i in candidates if 0 <= i and i + forward_days < len(dates)]

    if valid_cands:
        sig_arr = np.asarray(valid_cands, dtype=np.int64)
        do_q_mask = np.ones(len(valid_cands), dtype=np.uint8)
        accel_res = accel_ic_and_quantiles(scores, prices, sig_arr, forward_days, n_quantiles, do_q_mask)
    else:
        accel_res = None

    if accel_res is not None:
        counts, ics_arr, rank_ics_arr, q_valid, q_rets = accel_res
        for k, i in enumerate(valid_cands):
            cnt = int(counts[k])
            if cnt < 2:
                continue
            j = i + forward_days
            ic_v = float(ics_arr[k]) if np.isfinite(ics_arr[k]) else None
            ric_v = float(rank_ics_arr[k]) if np.isfinite(rank_ics_arr[k]) else None
            series.append({"date": str(dates[i]), "forwardDate": str(dates[j]), "count": cnt, "ic": ic_v, "rankIc": ric_v})
            if i >= next_period and q_valid[k] == 1:
                ret = q_rets[k]
                layers.append(ret)
                if not curves:
                    curves.append({"date": str(dates[i]), **dict.fromkeys([*labels, "longShort"], 1.0)})
                nav *= np.r_[1 + ret, max(0, 1 + ret[-1] - ret[0])]
                curves.append({"date": str(dates[j]), **dict(zip([*labels, "longShort"], nav.tolist()))})
                next_period = j
    else:
        for i in valid_cands:
            j = i + forward_days
            valid = np.isfinite(scores[i]) & np.isfinite(prices[i]) & np.isfinite(prices[j]) & (prices[i] > 0) & (prices[j] > 0)
            x = scores[i, valid]
            y = prices[j, valid] / prices[i, valid] - 1
            if len(x) < 2:
                continue
            ic = _correlation(x, y)
            rank_ic = _correlation(average_ranks(x), average_ranks(y))
            series.append({"date": str(dates[i]), "forwardDate": str(dates[j]), "count": len(x), "ic": ic, "rankIc": rank_ic})
            if i >= next_period and len(x) >= n_quantiles and x.max() > x.min():
                ordered = y[np.argsort(x, kind="stable")]
                ret = np.array([part.mean() for part in np.array_split(ordered, n_quantiles)])
                layers.append(ret)
                if not curves:
                    curves.append({"date": str(dates[i]), **dict.fromkeys([*labels, "longShort"], 1.0)})
                nav *= np.r_[1 + ret, max(0, 1 + ret[-1] - ret[0])]
                curves.append({"date": str(dates[j]), **dict(zip([*labels, "longShort"], nav.tolist()))})
                next_period = j
    ics = [row["ic"] for row in series if row["ic"] is not None]
    mean, std, ir = _ic_summary(ics)
    r_mean, r_std, r_ir = _ic_summary(row["rankIc"] for row in series)
    monotonicity = _correlation(np.arange(n_quantiles, dtype=float), average_ranks(np.mean(layers, axis=0))) if layers else None
    return {"forwardDays": forward_days, "nQuantiles": n_quantiles, "icMean": mean, "icStd": std, "icir": ir,
            "rankIcMean": r_mean, "rankIcStd": r_std, "rankIcir": r_ir,
            "icPositiveRatePct": 100 * sum(ic > 0 for ic in ics) / len(ics) if ics else None,
            "icSeries": series, "quantileNav": curves, "monotonicityScore": monotonicity}


def factor_analytics(panel, spec, scores=None, processed=None):
    from .panel_backtest import rebalance_indices

    cfg = panel_options(spec)
    if scores is None or processed is None:
        scores, _, processed = score_market_panel(panel, cfg)
    start, end = panel.evaluation_start(cfg.get("startDate")), cfg.get("endDate") or panel.dates[-1]
    positions = [i for i, day in enumerate(panel.dates) if start <= day <= end]
    length = int(cfg.get("forwardDays", 5))
    buckets = int(cfg.get("nQuantiles", 5))
    if not positions:
        raise ValueError("No trading dates for factor analytics")
    sl = slice(positions[0], positions[-1] + 1)
    dates = panel.dates[sl]
    schedule = rebalance_indices(dates, cfg)
    close = panel.fields.get("signal_close", panel["close"])[sl]

    def evaluate(matrix):
        return compute_factor_ic_and_quantiles(matrix[sl], close, dates, length, buckets, signal_indices=schedule)

    entries = factor_weight_entries(cfg.get("factorWeights", {"mom_20d": 1}))
    by_factor = {key: evaluate(processed[key] * np.sign(weight) * direction) for key, weight, direction in entries}
    return {**evaluate(scores), "byFactor": by_factor, "pitNote": PIT_NOTE}


def _compare_values(lhs: Any, op: str, rhs: Any) -> bool:
    if lhs is None or rhs is None:
        return True
    if op == "<":
        return lhs < rhs
    if op == "<=":
        return lhs <= rhs
    if op == ">":
        return lhs > rhs
    if op == ">=":
        return lhs >= rhs
    if op == "==":
        return lhs == rhs
    if op == "!=":
        return lhs != rhs
    raise ValueError(f"Unsupported param constraint operator: {op}")


def _evaluate_param_constraints(
    params: dict[str, Any],
    constraints: list[dict[str, Any]] | None = None,
    constraint_fn: Callable[[dict[str, Any]], bool] | None = None,
) -> bool:
    """Validate parameter combinations via declarative rules (e.g. fast < slow) and/or a callable."""
    if callable(constraint_fn):
        if not bool(constraint_fn(params)):
            return False
    for rule in constraints or []:
        if not isinstance(rule, dict):
            continue
        lhs_key = rule.get("lhs")
        rhs_key = rule.get("rhs")
        op = str(rule.get("op") or "<=")
        lhs_val = params.get(lhs_key) if isinstance(lhs_key, str) and lhs_key in params else lhs_key
        if "rhsValue" in rule:
            rhs_val = rule["rhsValue"]
        elif isinstance(rhs_key, str) and rhs_key in params:
            rhs_val = params.get(rhs_key)
        else:
            rhs_val = rhs_key
        if not _compare_values(lhs_val, op, rhs_val):
            return False
    return True


def _normalize_drawdown_pct_limit(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    val = abs(float(raw))
    if not np.isfinite(val) or val <= 0:
        return None
    return val * 100.0 if val <= 1.0 else val


def _extract_trade_count(backtest_out: dict[str, Any]) -> int:
    raw = backtest_out.get("tradeCount")
    if raw is not None:
        return int(raw)
    metrics = backtest_out.get("metrics") or {}
    if metrics.get("tradeCount") is not None:
        return int(metrics["tradeCount"])
    trades = backtest_out.get("trades")
    return len(trades) if isinstance(trades, list) else 0


def _passes_result_filter(
    backtest_out: dict[str, Any],
    *,
    min_trades: int = 0,
    max_drawdown_pct: float | None = None,
    result_filter: Callable[[dict[str, Any]], bool] | None = None,
) -> tuple[bool, str | None]:
    metrics = backtest_out.get("metrics") or {}
    trade_count = _extract_trade_count(backtest_out)
    if min_trades > 0 and trade_count < min_trades:
        return False, f"trade_count({trade_count}) < min_trades({min_trades})"
    if max_drawdown_pct is not None:
        dd_abs = abs(float(metrics.get("maxDrawdownPct") or 0.0))
        if dd_abs > max_drawdown_pct:
            return False, f"max_drawdown_pct({dd_abs:.2f}%) > limit({max_drawdown_pct:.2f}%)"
    if callable(result_filter):
        enriched = {**metrics, "trade_count": trade_count, "max_drawdown_pct": abs(float(metrics.get("maxDrawdownPct") or 0.0)) / 100.0}
        if not bool(result_filter(enriched)):
            return False, "custom_result_filter"
    return True, None


def _compute_dynamic_warmup(params: dict[str, Any], warmup_calc: Callable[[dict[str, Any]], int] | int | None) -> int:
    if callable(warmup_calc):
        return max(0, int(warmup_calc(params)))
    if isinstance(warmup_calc, (int, float)) and warmup_calc > 0:
        return int(warmup_calc)
    return 0


class _OptimizationCheckpointStore:
    """SQLite-backed checkpoint store enabling resumable WFO folds and grid-search trials."""

    def __init__(self, db_path: str | Path) -> None:
        self.path = Path(db_path).expanduser().resolve()
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self._conn = sqlite3.connect(str(self.path))
        self._conn.execute(
            """
            CREATE TABLE IF NOT EXISTS optimization_checkpoints (
                run_sig TEXT NOT NULL,
                item_key TEXT NOT NULL,
                payload_json TEXT NOT NULL,
                updated_at REAL NOT NULL,
                PRIMARY KEY (run_sig, item_key)
            )
            """
        )
        self._conn.commit()

    def load(self, run_sig: str, item_key: str) -> dict[str, Any] | None:
        row = self._conn.execute(
            "SELECT payload_json FROM optimization_checkpoints WHERE run_sig = ? AND item_key = ?",
            (run_sig, item_key),
        ).fetchone()
        return json.loads(row[0]) if row else None

    def save(self, run_sig: str, item_key: str, payload: dict[str, Any]) -> None:
        self._conn.execute(
            """
            INSERT OR REPLACE INTO optimization_checkpoints (run_sig, item_key, payload_json, updated_at)
            VALUES (?, ?, ?, ?)
            """,
            (run_sig, item_key, json.dumps(payload, ensure_ascii=False, sort_keys=True), time.time()),
        )
        self._conn.commit()

    def close(self) -> None:
        self._conn.close()


def _stable_signature(obj: Any) -> str:
    raw = json.dumps(obj, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:24]


def _fingerprint_value(value):
    if isinstance(value, np.ndarray):
        array = np.ascontiguousarray(value)
        if array.dtype.hasobject:
            if array.size == 0:
                content = []
            else:
                try:
                    import pandas as pd
                    codes, uniques = pd.factorize(array.ravel(), sort=False)
                    vocab = [(type(u).__name__, _fingerprint_value(u)) for u in uniques.tolist()]
                    h = hashlib.sha256(json.dumps(vocab, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8"))
                    h.update(np.ascontiguousarray(codes, dtype="<i4").tobytes())
                    content = h.hexdigest()
                except TypeError:
                    content = _fingerprint_value(array.tolist())
        else:
            if np.issubdtype(array.dtype, np.floating) and np.isnan(array).any():
                array = array.copy()
                array[np.isnan(array)] = np.nan
            content = hashlib.sha256(array.tobytes()).hexdigest()
        return [str(array.dtype), array.shape, content]
    if isinstance(value, dict):
        return {key: _fingerprint_value(item) for key, item in value.items()}
    if isinstance(value, (tuple, list)):
        return [_fingerprint_value(item) for item in value]
    if callable(value):
        return {"callable": True}
    return value


_WFO_RUN_METADATA = frozenset("""
    wfId wf_id jobId job_id runId run_id requestId request_id outDir out_dir specPath spec_path
    dataDir data_dir workspaceId workspace_id strategyId strategy_id strategyName strategy_name
    checkpointDbPath checkpointPath checkpointDir enableCheckpoint createdAt updatedAt timestamp
    retriedFromJobId foldTimeoutSec totalTimeoutSec
    accelMode accelWorkers accelNumba accelWorkerCache accelGpuThreshold
""".split())


def _sanitize_wfo_cfg_for_signature(cfg):
    compute_cfg = {key: value for key, value in cfg.items() if key not in _WFO_RUN_METADATA}
    walk = compute_cfg.get("walkForward")
    if isinstance(walk, dict):
        compute_cfg["walkForward"] = {key: value for key, value in walk.items() if key not in _WFO_RUN_METADATA}
    return compute_cfg


def _panel_data_digest(panel):
    public_vars = {k: v for k, v in vars(panel).items() if not k.startswith("_")}
    return _stable_signature(_fingerprint_value({**public_vars, "sectors": panel.sectors}))


def _walk_candidates(cfg, settings):
    candidates = settings.get("candidates")
    if candidates is None:
        weights = settings.get("factorWeightCandidates") or [cfg.get("factorWeights", {"mom_20d": 1})]
        tops = settings.get("topNCandidates") or [cfg.get("buyTopN", cfg.get("topK", 15))]
        candidates = [{"factorWeights": weight, "buyTopN": top} for weight in weights for top in tops]
    if not candidates:
        raise ValueError("Walk-forward requires at least one candidate")
    constraints = settings.get("paramConstraints") if isinstance(settings.get("paramConstraints"), list) else []
    constraint_fn = settings.get("constraint") if callable(settings.get("constraint")) else None
    results = []
    skipped = 0
    for candidate in candidates:
        if not isinstance(candidate, dict) or set(candidate) - {"factorWeights", "buyTopN", "holdTopM"}:
            raise ValueError("Walk-forward candidates accept factorWeights, buyTopN and holdTopM")
        result = dict(candidate)
        if "buyTopN" in result and "holdTopM" not in result:
            top = int(result["buyTopN"])
            result["holdTopM"] = max(top, int(cfg.get("holdTopM", top + 5)))
        if not _evaluate_param_constraints(result, constraints, constraint_fn):
            skipped += 1
            continue
        results.append(result)
    if not results:
        raise ValueError("All walk-forward candidates were excluded by parameter constraints")
    return results, skipped


def _score_walk_candidates(panel, cfg, candidates):
    """Deduplicate factor computation across WFO candidates and batch composite scoring (GPU/CPU)."""
    from .accelerator import accel_fused_preprocess_factor, gpu_batch_composite_and_ic
    from .factor_engine import (
        DIRECTIONS,
        _filter_rules,
        compute_composite_score,
        compute_factor_panels,
        eligibility_mask,
        mad_winsorize_panel,
        neutralize_panel,
        standardize_panel,
    )

    if len(candidates) <= 1:
        return [(candidate, score_market_panel(panel, {**cfg, **candidate})[0]) for candidate in candidates]

    weight_specs = [
        factor_weight_entries(candidate.get("factorWeights", cfg.get("factorWeights", {"mom_20d": 1})))
        for candidate in candidates
    ]
    selected = {key for entries in weight_specs for key, _, _ in entries}
    selected |= {r.get("field") or r.get("factor") for r in _filter_rules(cfg)} & DIRECTIONS.keys()
    if cfg.get("neutralizeSize"):
        selected.add("log_mktcap")

    raw = compute_factor_panels(panel, selected)
    eligible = eligibility_mask(panel, cfg, raw)
    neut_ind = bool(cfg.get("neutralizeIndustry"))
    neut_size = bool(cfg.get("neutralizeSize"))
    industry = panel.industries if neut_ind else None
    encoded_ind = panel.encoded_industries() if (neut_ind and industry is not None) else None
    winsor = cfg.get("winsorMad", 3.0)
    std_method = cfg.get("standardize", "zscore")
    log_mktcap = raw.get("log_mktcap")
    processed = {}
    for key in sorted({k for entries in weight_specs for k, _, _ in entries}):
        fused = accel_fused_preprocess_factor(
            raw[key],
            eligible,
            winsor_mad=winsor,
            standardize=std_method,
            industry_codes=industry,
            log_mktcap_mat=log_mktcap,
            neutralize_industry=neut_ind,
            neutralize_size=neut_size,
            encoded_industry=encoded_ind,
        )
        if fused is not None:
            processed[key] = fused
            continue
        values = np.where(eligible, raw[key], np.nan)
        if winsor is not False and winsor is not None:
            values = mad_winsorize_panel(values, float(winsor))
        values = standardize_panel(values, std_method)
        if neut_ind or neut_size:
            values = neutralize_panel(
                values,
                industry,
                log_mktcap,
                neut_ind,
                neut_size,
                _encoded_industry=encoded_ind,
            )
        processed[key] = values

    min_cov = float(cfg.get("minFactorCoverage", 0))
    # Deduplicate identical factorWeight specs across different buyTopN/holdTopM combinations
    unique_keys: list[tuple[tuple[str, float, int], ...]] = []
    key_to_idx: dict[tuple[tuple[str, float, int], ...], int] = {}
    cand_to_unique: list[int] = []
    for entries in weight_specs:
        sig = tuple(entries)
        u_idx = key_to_idx.get(sig)
        if u_idx is None:
            u_idx = len(unique_keys)
            key_to_idx[sig] = u_idx
            unique_keys.append(sig)
        cand_to_unique.append(u_idx)

    if len(unique_keys) >= 2:
        close_mat = panel.fields.get("signal_close", panel["close"])
        batch = gpu_batch_composite_and_ic(
            processed,
            close_mat,
            [list(k) for k in unique_keys],
            min_coverage=min_cov,
            forward_days=1,
        )
        unique_scores = batch["scores"]
    else:
        unique_scores = [compute_composite_score(processed, [dict(factor=k, weight=w, direction=d) for k, w, d in unique_keys[0]], min_cov)]

    return [(candidate, unique_scores[cand_to_unique[idx]]) for idx, candidate in enumerate(candidates)]


def run_walk_forward_validation(data_dir, spec, *, panel=None, progress_cb=None):
    from concurrent.futures import as_completed
    from contextlib import ExitStack
    from .accelerator import get_accel_config, record_accel_stage, summarize_telemetry, telemetry_session
    from .parallel_pool import (
        WfoPoolSession,
        _eval_wfo_train_chunk,
        _eval_wfo_window_chunk,
        choose_wfo_workers,
    )
    from .panel_backtest import rebalance_indices, run_panel_backtest, serialize_panel_carry_state

    cfg = panel_options(spec)
    option = cfg.get("walkForward")
    settings = {**cfg, **(option if isinstance(option, dict) else {})}
    train_days, test_days = int(settings.get("trainDays", 126)), int(settings.get("testDays", 63))
    step = int(settings.get("stepDays", test_days))
    if min(train_days, test_days, step) < 1:
        raise ValueError("trainDays, testDays and stepDays must be positive")
    objective = str(settings.get("objective", "sharpe")).lower()
    if objective not in {"sharpe", "icir", "rankicir"}:
        raise ValueError("objective must be sharpe, icir or rankIcir")
    fold_boundary_mode = str(settings.get("foldBoundaryMode") or "continuous").strip().lower()
    if fold_boundary_mode not in {"continuous", "reset_cash"}:
        raise ValueError("foldBoundaryMode must be continuous or reset_cash")
    continuous_boundary = fold_boundary_mode == "continuous"
    min_trades = max(0, int(settings.get("minTrades", 0) or 0))
    max_train_dd_pct = _normalize_drawdown_pct_limit(settings.get("maxTrainDdPct", settings.get("maxTrainDrawdownPct")))
    result_filter = settings.get("resultFilter") if callable(settings.get("resultFilter")) else None
    fold_timeout_sec = float(settings.get("foldTimeoutSec") or 0.0)
    checkpoint_db_path = str(settings.get("checkpointDbPath") or "").strip() or None

    total_timeout_sec = float(settings.get("totalTimeoutSec") or 0.0)
    run_started = time.monotonic()
    candidates, skipped_by_constraint = _walk_candidates(cfg, settings)
    load_cb = (
        (lambda pct, stage: progress_cb(min(10.0, max(1.0, float(pct))), stage, None))
        if progress_cb is not None
        else None
    )
    panel = panel if panel is not None else load_market_panel(data_dir, cfg, progress_cb=load_cb)
    start, end = panel.evaluation_start(cfg.get("startDate")), cfg.get("endDate") or panel.dates[-1]
    indices = [i for i, day in enumerate(panel.dates) if start <= day <= end]
    offsets = list(range(0, len(indices) - train_days - test_days + 1, step))
    if not offsets:
        raise ValueError("Not enough trading dates for a complete walk-forward fold")

    with telemetry_session() as _wfo_telem, ExitStack() as wfo_pool_stack:
        # Every precomputed cell uses only data available on its own date.
        if progress_cb:
            progress_cb(12.0, f"预计算候选因子评分 ({len(candidates)}组)", None)
        scored = _score_walk_candidates(panel, cfg, candidates)
        score_cache: dict[str, np.ndarray] = {}
        for cand_item, mat_item in scored:
            score_cache[_stable_signature(cand_item.get("factorWeights", cfg.get("factorWeights")))] = mat_item
        initial = float(cfg.get("initialCash", 1_000_000))
        folds, stitched = [], []
        equity, peak = initial, initial
        turnover = impact = borrow = 0.0
        retry_fills = expired = 0
        holdings, trades = [], []
        bench_index = panel.symbols.index(panel.benchmark) if panel.benchmark in panel.symbols else None
        bench_closes = panel.fields.get("signal_close", panel["close"])
        date_indices = {day: i for i, day in enumerate(panel.dates)}
        benchmark_base = None

        resumed_folds = 0
        timed_out_folds = 0
        fingerprint = str(settings.get("inputFingerprint") or "").strip()
        opaque = result_filter is not None or callable(settings.get("constraint"))
        reuse = bool(checkpoint_db_path and (fingerprint or not opaque))
        run_sig = _stable_signature({
            "start": start, "end": end, "trainDays": train_days, "testDays": test_days, "step": step,
            "objective": objective, "foldBoundaryMode": fold_boundary_mode,
            "minTrades": min_trades, "maxTrainDdPct": max_train_dd_pct,
            "candidates": candidates, "panelDigest": _panel_data_digest(panel) if reuse else None,
            "cfg": _fingerprint_value(_sanitize_wfo_cfg_for_signature(cfg)), "inputFingerprint": fingerprint,
            "forwardDays": settings.get("forwardDays", 5),
        })

        accel_cfg = get_accel_config()
        resolved_workers = accel_cfg.resolved_workers()
        can_parallel_wfo = (
            resolved_workers > 1
            and result_filter is None
            and fold_timeout_sec <= 0
            and (len(offsets) * len(candidates) >= 6)
        )
        base_cfg_clean = {k: v for k, v in cfg.items() if k != "walkForward" and not callable(v)}
        settings_clean = {k: v for k, v in settings.items() if not callable(v)}

        ckpt_store = _OptimizationCheckpointStore(checkpoint_db_path) if reuse else None
        parallel_train_results: dict[tuple[int, int], dict[str, Any]] = {}
        wfo_session: WfoPoolSession | None = None
        try:
            # Check which folds need computation before launching any shared-memory worker pool
            cached_by_fold: dict[int, dict[str, Any]] = {}
            uncached_fold_nums: list[int] = []
            for fold_number, offset in enumerate(offsets, 1):
                train_start, train_end = indices[offset], indices[offset + train_days - 1]
                test_start, test_end = indices[offset + train_days], indices[offset + train_days + test_days - 1]
                fold_key = f"fold_{fold_number}_{panel.dates[train_start]}_{panel.dates[test_end]}"
                cached = ckpt_store.load(run_sig, fold_key) if ckpt_store else None
                if cached is not None:
                    cached_by_fold[fold_number] = cached
                else:
                    uncached_fold_nums.append(fold_number)

            # Prefer single-process Numba prange batch execution over Windows spawn ProcessPool!
            from .market_profiles import get_market_profile
            from .numba_panel_backtest import can_use_numba_panel, prepare_panel_arrays, run_numba_batch_sweep
            from .panel_backtest import FEE_FIELDS
            from .risk import portfolio_risk_caps

            total_train_tasks = len(uncached_fold_nums) * len(candidates)
            total_expected_tasks = total_train_tasks + len(offsets) * len(candidates)
            max_workers = choose_wfo_workers(resolved_workers, total_expected_tasks, panel.shape[1]) if can_parallel_wfo else 1

            prep_wfo = prepare_panel_arrays(panel) if can_use_numba_panel(panel, base_cfg_clean) else None
            use_numba_wfo = bool(
                prep_wfo is not None
                and can_parallel_wfo
                and total_train_tasks >= 4
                and not panel.valuation_only_dates
            )

            if use_numba_wfo:
                t_nb_wfo = time.perf_counter()
                try:
                    wfo_profile = get_market_profile(
                        panel.market,
                        {
                            FEE_FIELDS[key]: value
                            for key, value in (base_cfg_clean.get("feeOverrides") or {}).items()
                            if key in FEE_FIELDS
                        },
                    )
                    short_mode = base_cfg_clean.get("portfolioMode", "long_only") == "long_short"
                    long_g = float(base_cfg_clean.get("longGross", 1))
                    short_g = float(base_cfg_clean.get("shortGross", 1)) if short_mode else 0.0
                    risk_c = base_cfg_clean.get("risk") or {}
                    raw_d = base_cfg_clean.get(
                        "driftBandPct",
                        base_cfg_clean.get("rebalanceTolerance", risk_c.get("rebalanceTolerance", 0.02)),
                    )
                    drift_v = float(raw_d if raw_d is not None else 0.02)
                    caps_base = portfolio_risk_caps(base_cfg_clean, long_g + short_g)
                    alloc_base = base_cfg_clean.get("allocator", base_cfg_clean.get("allocationMethod", "equal_weight"))
                    floor_base = float(base_cfg_clean.get("scoreWeightFloor", 0.05))
                    mode_base = base_cfg_clean.get("matchMode", "next_open")

                    # Deduplicate score matrices by object identity
                    uniq_scores: list[np.ndarray] = []
                    id_to_sidx: dict[int, int] = {}
                    cand_sidx: list[int] = []
                    for _, sc_mat in scored:
                        sid = id(sc_mat)
                        idx_s = id_to_sidx.get(sid)
                        if idx_s is None:
                            idx_s = len(uniq_scores)
                            id_to_sidx[sid] = idx_s
                            uniq_scores.append(np.ascontiguousarray(sc_mat, dtype=np.float64))
                        cand_sidx.append(idx_s)
                    scores_stack = np.stack(uniq_scores, axis=0)

                    nb_tasks = []
                    nb_meta = []
                    for fold_number in uncached_fold_nums:
                        offset = offsets[fold_number - 1]
                        train_start, train_end = indices[offset], indices[offset + train_days - 1]
                        fold_indices = list(range(train_start, train_end + 1))
                        t_dates = panel.dates[train_start : train_end + 1]
                        fold_sched = rebalance_indices(t_dates, base_cfg_clean)
                        for cand_idx, (candidate, _) in enumerate(scored):
                            top = int(candidate.get("buyTopN", base_cfg_clean.get("buyTopN", base_cfg_clean.get("topK", 15))))
                            hold = int(candidate.get("holdTopM", base_cfg_clean.get("holdTopM", max(top, top + 5))))
                            bottom = int(candidate.get("shortTopN", base_cfg_clean.get("shortTopN", top)))
                            hold_short = int(candidate.get("shortHoldTopM", base_cfg_clean.get("shortHoldTopM", max(bottom, hold))))
                            nb_tasks.append({
                                "indices": fold_indices,
                                "schedule": fold_sched,
                                "scoreIdx": cand_sidx[cand_idx],
                                "buyTopN": top,
                                "holdTopM": hold,
                                "shortTopN": bottom,
                                "shortHoldTopM": hold_short,
                                "drift": drift_v,
                                "caps": caps_base,
                                "allocator": alloc_base,
                                "scoreWeightFloor": floor_base,
                                "matchMode": mode_base,
                            })
                            nb_meta.append((fold_number, cand_idx, candidate, train_start, train_end, t_dates, fold_sched))

                    nb_metrics = run_numba_batch_sweep(
                        panel, base_cfg_clean, wfo_profile, scores_stack, nb_tasks, prep=prep_wfo
                    )
                    if nb_metrics is not None:
                        prices_mat = panel.fields.get("signal_close", panel["close"])
                        fwd_days = int(settings.get("forwardDays", 5))
                        for m_out, (f_num, c_idx, candidate, tr_s, tr_e, t_dates, f_sched) in zip(nb_metrics, nb_meta):
                            sharpe = m_out.get("sharpeRatio")
                            criterion = sharpe
                            if objective != "sharpe":
                                sl = slice(tr_s, tr_e + 1)
                                ic = compute_factor_ic_and_quantiles(
                                    scored[c_idx][1][sl],
                                    prices_mat[sl],
                                    t_dates,
                                    fwd_days,
                                    signal_indices=f_sched,
                                )
                                criterion = ic["icir" if objective == "icir" else "rankIcir"]
                            train_stub = {"metrics": m_out, "trades": []}
                            passed, reject_reason = _passes_result_filter(
                                train_stub,
                                min_trades=min_trades,
                                max_drawdown_pct=max_train_dd_pct,
                                result_filter=None,
                            )
                            parallel_train_results[(f_num, c_idx)] = {
                                "config": candidate,
                                "objectiveValue": criterion if criterion is not None and np.isfinite(criterion) else None,
                                "trainSharpe": sharpe if sharpe is not None and np.isfinite(sharpe) else None,
                                "tradeCount": int(m_out.get("tradeCount") or 0),
                                "passedFilter": passed,
                                "filterReason": reject_reason,
                            }
                        record_accel_stage(
                            "wfo_train_grid",
                            "cpu_numba_prange",
                            (time.perf_counter() - t_nb_wfo) * 1000.0,
                            shape=(len(uncached_fold_nums), len(candidates)),
                            workers=resolved_workers,
                            reason="single_process_numba_prange",
                        )
                except Exception:
                    parallel_train_results.clear()

            if (not parallel_train_results) and can_parallel_wfo and max_workers > 1 and total_expected_tasks >= 12 and prep_wfo is None:
                try:
                    wfo_session = wfo_pool_stack.enter_context(
                        WfoPoolSession(panel, [s for _, s in scored], base_cfg_clean, settings_clean, max_workers)
                    )
                except Exception:
                    wfo_session = None

            if (not parallel_train_results) and wfo_session is not None and total_train_tasks >= 6:
                t_mp = time.perf_counter()
                tasks = []
                for fold_number in uncached_fold_nums:
                    offset = offsets[fold_number - 1]
                    train_start, train_end = indices[offset], indices[offset + train_days - 1]
                    start_d, end_d = panel.dates[train_start], panel.dates[train_end]
                    for cand_idx, (candidate, _) in enumerate(scored):
                        tasks.append((
                            fold_number, cand_idx, candidate, train_start, train_end,
                            start_d, end_d, objective, min_trades, max_train_dd_pct,
                        ))
                chunk_size = max(1, (len(tasks) + wfo_session.max_workers * 2 - 1) // (wfo_session.max_workers * 2))
                chunks = [tasks[k:k + chunk_size] for k in range(0, len(tasks), chunk_size)]
                desc_arg = None if wfo_session._owns_pool else wfo_session.descriptor
                try:
                    futures = [
                        wfo_session.pool.submit(_eval_wfo_train_chunk, (desc_arg, base_cfg_clean, settings_clean, ch))
                        for ch in chunks
                    ]
                    for fut in as_completed(futures):
                        if total_timeout_sec > 0 and (time.monotonic() - run_started) >= total_timeout_sec:
                            for pending in futures:
                                pending.cancel()
                            break
                        for f_num, c_idx, res_row in fut.result():
                            parallel_train_results[(f_num, c_idx)] = res_row
                    record_accel_stage(
                        "wfo_train_grid",
                        "cpu_multiprocess",
                        (time.perf_counter() - t_mp) * 1000.0,
                        shape=(len(uncached_fold_nums), len(candidates)),
                        workers=wfo_session.max_workers,
                        reason="shared_memory_pool",
                    )
                except Exception:
                    parallel_train_results.clear()

            continuous_carry: dict[str, Any] = {}
            prev_oos_end_idx: int | None = None
            for fold_number, offset in enumerate(offsets, 1):
                train_start, train_end = indices[offset], indices[offset + train_days - 1]
                test_start, test_end = indices[offset + train_days], indices[offset + train_days + test_days - 1]
                train_dates = panel.dates[train_start:train_end + 1]
                test_dates = panel.dates[test_start:test_end + 1]
                fold_key = f"fold_{fold_number}_{train_dates[0]}_{test_dates[-1]}"
                fold_started = time.monotonic()

                def expired_fold():
                    now = time.monotonic()
                    return ((fold_timeout_sec > 0 and now - fold_started >= fold_timeout_sec)
                            or (total_timeout_sec > 0 and now - run_started >= total_timeout_sec))

                cached = cached_by_fold.get(fold_number) if not expired_fold() else None

                if cached is not None and not expired_fold():
                    resumed_folds += 1
                    fold = cached["fold"]
                    out = cached["out"]
                    if continuous_boundary and cached.get("carrySnapshot") is not None:
                        continuous_carry = {"snapshot": cached["carrySnapshot"]}
                else:
                    timed_out = expired_fold()
                    train_results = []
                    if not timed_out and all((fold_number, ci) in parallel_train_results for ci in range(len(scored))):
                        train_results = [parallel_train_results[(fold_number, ci)] for ci in range(len(scored))]
                    else:
                        for candidate, scores in scored:
                            if timed_out or expired_fold():
                                timed_out = True
                                break
                            train_spec = {**cfg, **candidate, "startDate": train_dates[0], "endDate": train_dates[-1]}
                            train = run_panel_backtest(panel, train_spec, scores=scores, metrics_only=(result_filter is None))
                            if expired_fold():
                                timed_out = True
                                break
                            sharpe = train["metrics"].get("sharpeRatio")
                            criterion = sharpe
                            if objective != "sharpe":
                                sl = slice(train_start, train_end + 1)
                                prices = panel.fields.get("signal_close", panel["close"])
                                ic = compute_factor_ic_and_quantiles(scores[sl], prices[sl], train_dates,
                                                                     int(settings.get("forwardDays", 5)),
                                                                     signal_indices=rebalance_indices(train_dates, train_spec))
                                criterion = ic["icir" if objective == "icir" else "rankIcir"]
                            passed, reject_reason = _passes_result_filter(
                                train,
                                min_trades=min_trades,
                                max_drawdown_pct=max_train_dd_pct,
                                result_filter=result_filter,
                            )
                            train_results.append({
                                "config": candidate,
                                "objectiveValue": criterion if criterion is not None and np.isfinite(criterion) else None,
                                "trainSharpe": sharpe if sharpe is not None and np.isfinite(sharpe) else None,
                                "tradeCount": _extract_trade_count(train),
                                "passedFilter": passed,
                                "filterReason": reject_reason,
                            })

                            if expired_fold():
                                timed_out = True
                                break

                    eligible = [i for i, result in enumerate(train_results)
                                if result["passedFilter"] and result["objectiveValue"] is not None
                                and np.isfinite(result["objectiveValue"])]
                    fold = {"fold": fold_number, "trainStart": train_dates[0], "trainEnd": train_dates[-1],
                            "testStart": test_dates[0], "testEnd": test_dates[-1], "selectedConfig": None,
                            "trainSharpe": None, "trainCandidates": train_results, "filterFallback": False,
                            "testMetrics": None, "testProMetrics": None, "oosIncluded": False}
                    carry_backup_snap = None
                    if eligible and not timed_out:
                        winner = max(eligible, key=lambda i: train_results[i]["objectiveValue"])
                        best, scores = scored[winner]
                        if continuous_boundary:
                            date_floor_cur = stitched[-1]["date"] if stitched else ""
                            eff_test_start = test_start
                            if date_floor_cur:
                                while eff_test_start <= test_end and panel.dates[eff_test_start] <= date_floor_cur:
                                    eff_test_start += 1
                                if eff_test_start > test_end:
                                    eff_test_start = test_start
                            is_contiguous = (
                                prev_oos_end_idx is not None
                                and eff_test_start == prev_oos_end_idx + 1
                                and bool(continuous_carry)
                            )
                            if not is_contiguous:
                                continuous_carry = {}
                            elif (fold_timeout_sec > 0 or total_timeout_sec > 0) and continuous_carry.get("execution") is not None:
                                carry_backup_snap = serialize_panel_carry_state(continuous_carry)
                            test_spec = {
                                **cfg,
                                **best,
                                "startDate": panel.dates[eff_test_start],
                                "endDate": test_dates[-1],
                            }
                            out = run_panel_backtest(panel, test_spec, scores=scores, carry_state=continuous_carry)
                        else:
                            test_spec = {**cfg, **best, "startDate": test_dates[0], "endDate": test_dates[-1]}
                            out = run_panel_backtest(panel, test_spec, scores=scores)
                        timed_out = expired_fold()
                    if timed_out or not eligible:
                        if continuous_boundary:
                            continuous_carry = {"snapshot": carry_backup_snap} if carry_backup_snap is not None else {}
                        timed_out_folds += int(timed_out)
                        fold["status"] = "incomplete_timeout" if timed_out else "incomplete_no_eligible"
                        folds.append(fold)
                        continue
                    fold.update(status="completed", oosIncluded=True, selectedConfig=best,
                                trainSharpe=train_results[winner]["trainSharpe"], testMetrics=out["metrics"],
                                testProMetrics=out["proMetrics"])
                    if ckpt_store is not None:
                        ckpt_payload = {
                            "fold": fold,
                            "out": {
                                "equityCurve": out["equityCurve"],
                                "holdingsHistory": out["holdingsHistory"],
                                "trades": out["trades"],
                                "proMetrics": out["proMetrics"],
                                "retriedFillsCount": out["retriedFillsCount"],
                                "expiredRetryCount": out["expiredRetryCount"],
                                **({"foldStartEquity": out["foldStartEquity"]} if "foldStartEquity" in out else {}),
                            },
                        }
                        if continuous_boundary and continuous_carry.get("execution") is not None:
                            ckpt_payload["carrySnapshot"] = serialize_panel_carry_state(continuous_carry)
                        ckpt_store.save(run_sig, fold_key, ckpt_payload)

                folds.append(fold)
                local_prev = float(out.get("foldStartEquity", initial)) if continuous_boundary else initial
                date_floor = stitched[-1]["date"] if stitched else ""
                included_days = set()
                for point, holding in zip(out["equityCurve"], out["holdingsHistory"]):
                    local = point["equity"]
                    if point["date"] > date_floor:
                        included_days.add(point["date"])
                        equity *= local / local_prev if local_prev > 0 else 1
                        benchmark_nav = None
                        if bench_index is not None:
                            reference = bench_closes[date_indices[point["date"]], bench_index]
                            if np.isfinite(reference) and reference > 0:
                                benchmark_base = benchmark_base or float(reference)
                                benchmark_nav = float(reference) / benchmark_base
                        peak = max(peak, equity)
                        stitched.append({**point, "equity": float(equity), "nav": float(equity / initial),
                                         "benchmarkNav": benchmark_nav,
                                         "cash": float(point["cash"] * equity / local) if local else 0.0,
                                         "drawdownPct": float((equity / peak - 1) * 100)})
                        holdings.append(holding)
                    local_prev = local
                if stitched:
                    prev_oos_end_idx = date_indices.get(stitched[-1]["date"])
                fold_trades = [trade for trade in out["trades"] if trade["date"] in included_days]
                trades.extend(fold_trades)
                turnover += sum(trade["amount"] for trade in fold_trades)
                # Cost/retry totals are fold-specific. Report stitched costs only for disjoint folds.
                if len(included_days) == test_days:
                    impact += out["proMetrics"]["totalImpactCost"]
                    borrow += out["proMetrics"]["totalShortBorrowFee"]
                    retry_fills += out["retriedFillsCount"]
                    expired += out["expiredRetryCount"]
                if progress_cb:
                    progress_cb(15.0 + 85.0 * fold_number / len(offsets), "滚动样本外验证",
                                {"fold": fold_number, "totalFolds": len(offsets)})
        finally:
            if ckpt_store is not None:
                ckpt_store.close()

        completed = [fold for fold in folds if fold["oosIncluded"]]
        incomplete = len(folds) - len(completed)
        expected = {panel.dates[i] for offset in offsets for i in indices[offset + train_days:offset + train_days + test_days]}
        coverage = dict(completedFolds=len(completed), totalFolds=len(folds), coveredDates=len(stitched),
                        expectedDates=len(expected), ratio=len(stitched) / len(expected))
        status = ("completed" if not incomplete else "partial" if completed else
                  "incomplete_timeout" if timed_out_folds else "incomplete_no_eligible")
        metrics, pro, average = {}, {}, None
        if stitched:
            metrics, _ = compute_performance_metrics(stitched, [], [], initial, 0.0, turnover)
            nav_keys = ("totalReturnPct", "annualizedReturnPct", "benchmarkReturnPct", "excessReturnPct", "sharpeRatio",
                        "sortinoRatio", "maxDrawdownPct", "maxDrawdownStart", "maxDrawdownEnd", "calmarRatio", "finalEquity")
            metrics = {key: metrics.get(key) for key in nav_keys}
            sharpes = [f["trainSharpe"] for f in completed if f["trainSharpe"] is not None]
            average = float(np.mean(sharpes)) if sharpes else None
            pro = compute_pro_metrics(stitched, holdings, total_turnover=turnover, total_impact_cost=impact,
                                      total_short_borrow_fee=borrow, retried_fills_count=retry_fills, expired_retry_count=expired)
            if step < test_days:
                for key in ("totalImpactCost", "totalShortBorrowFee", "retriedFillsCount", "expiredRetryCount"):
                    pro[key] = None
        counts = dict(status=status, completedFolds=len(completed), incompleteFolds=incomplete, resumedFolds=resumed_folds,
                      timedOutFolds=timed_out_folds, noEligibleFolds=incomplete-timed_out_folds, filterFallbackCount=0)
        selected = dict(kind="in_fold_selected", label="当折入选", disclosure="训练窗内择优，存在跨折选参波动",
                        equityCurve=stitched, metrics=metrics, proMetrics=pro, coverage=coverage)
        base_cfg = {k:v for k,v in cfg.items() if k != "walkForward" and not callable(v)}
        fixed = dict(kind="fixed_baseline", label="固定基准", disclosure="不经网格择优，全样本外区间固定运行用户基础配置",
                     config=base_cfg, equityCurve=[], metrics={}, proMetrics={})
        post = dict(kind="ex_post_cross_fold", label="事后跨折补评（警示）", warning=True,
                    isExPostSelectionBiased=True, warningText="事后全折补评（受外层测试窗挑选影响，不可直接替代前瞻样本外结论）",
                    candidates=[], bestCandidate=None, metrics={})
        # Compare only dates present in the primary result. Restart at genuine gaps.
        segments = []
        for _, points in itertools.groupby(enumerate(stitched), lambda p: date_indices[p[1]["date"]] - p[0]):
            days = [point["date"] for _,point in points]
            segments.append((days[0],days[-1]))

        stitched_bench = {p["date"]: p.get("benchmarkNav") for p in stitched}

        def stitch_runs(window_runs, windows):
            if len(windows) == 1:
                run = window_runs[0]
                return {key:run[key] for key in ("equityCurve","metrics","proMetrics")}
            curve, history = [], []
            nav, high, traded = initial, initial, 0.
            impact_cost = short_fees = 0.
            retries = expired_retries = 0
            overlapping = False
            for (first, _last), run in zip(windows, window_runs):
                floor = curve[-1]["date"] if curve else ""
                overlapping |= first <= floor
                if first > floor:
                    scale = nav / initial
                    impact_cost += scale * run["proMetrics"]["totalImpactCost"]
                    short_fees += scale * run["proMetrics"]["totalShortBorrowFee"]
                    retries += run["retriedFillsCount"]
                    expired_retries += run["expiredRetryCount"]
                previous = initial
                trade_by_date = {}
                for trade in run["trades"]:
                    trade_by_date[trade["date"]] = trade_by_date.get(trade["date"],0.) + trade["amount"]
                for point, holding in zip(run["equityCurve"], run["holdingsHistory"]):
                    equity_local = point["equity"]
                    if point["date"] > floor:
                        traded += trade_by_date.get(point["date"],0.) * nav / previous if previous else 0.
                        nav *= equity_local / previous if previous else 1
                        high = max(high,nav)
                        curve.append({**point, "equity":nav,"nav":nav/initial,"drawdownPct":100*(nav/high-1),
                                      "cash":point["cash"]*nav/equity_local if equity_local else 0,
                                      "benchmarkNav":stitched_bench.get(point["date"])})
                        history.append(holding)
                    previous = equity_local
            metrics_out, _ = compute_performance_metrics(curve, [], [], initial, 0., traded)
            pro_out = compute_pro_metrics(curve,history,total_turnover=traded,total_impact_cost=impact_cost,
                                          total_short_borrow_fee=short_fees,retried_fills_count=retries,
                                          expired_retry_count=expired_retries)
            if overlapping:
                for key in ("totalImpactCost","totalShortBorrowFee","retriedFillsCount","expiredRetryCount"):
                    pro_out[key] = None
            return dict(equityCurve=curve,metrics={k:metrics_out.get(k) for k in metrics},proMetrics=pro_out)

        def comparison(config, scores, windows):
            window_runs = []
            for first, last in windows:
                began = time.monotonic()
                def check_budget(*unused):
                    now = time.monotonic()
                    if ((total_timeout_sec > 0 and now-run_started >= total_timeout_sec)
                            or (fold_timeout_sec > 0 and now-began >= fold_timeout_sec)):
                        raise TimeoutError("walk-forward comparison")
                check_budget()
                run = run_panel_backtest(panel, {**base_cfg, **config, "startDate":first,"endDate":last},
                                         scores=scores, progress_cb=check_budget)
                check_budget()
                window_runs.append(run)
            return stitch_runs(window_runs, windows)

        fixed["status"] = post["status"] = "incomplete_timeout" if timed_out_folds else "no_completed_folds"
        if completed and not timed_out_folds:
            try:
                base_w_key = _stable_signature(base_cfg.get("factorWeights"))
                base_scores = score_cache.get(base_w_key)
                if base_scores is None:
                    base_scores = score_market_panel(panel, base_cfg)[0]
                    score_cache[base_w_key] = base_scores
                fixed.update(comparison({}, base_scores, segments), status="completed")
                windows = [(fold["testStart"],fold["testEnd"]) for fold in completed]
                post_runs_map: dict[tuple[int, str, str], dict[str, Any]] = {}
                if wfo_session is not None and len(scored) * len(windows) >= 6:
                    t_post = time.perf_counter()
                    post_tasks = [
                        (ci, cand, first, last)
                        for ci, (cand, _) in enumerate(scored)
                        for first, last in windows
                    ]
                    chunk_size = max(1, (len(post_tasks) + wfo_session.max_workers * 2 - 1) // (wfo_session.max_workers * 2))
                    post_chunks = [post_tasks[k:k + chunk_size] for k in range(0, len(post_tasks), chunk_size)]
                    desc_arg = None if wfo_session._owns_pool else wfo_session.descriptor
                    try:
                        futs = [
                            wfo_session.pool.submit(_eval_wfo_window_chunk, (desc_arg, base_cfg, settings_clean, ch))
                            for ch in post_chunks
                        ]
                        for fut in as_completed(futs):
                            if total_timeout_sec > 0 and (time.monotonic() - run_started) >= total_timeout_sec:
                                for p in futs:
                                    p.cancel()
                                raise TimeoutError("walk-forward comparison")
                            for ci, first, last, run_out in fut.result():
                                post_runs_map[(ci, first, last)] = run_out
                        record_accel_stage(
                            "wfo_ex_post_eval",
                            "cpu_multiprocess",
                            (time.perf_counter() - t_post) * 1000.0,
                            shape=(len(scored), len(windows)),
                            workers=wfo_session.max_workers,
                        )
                    except TimeoutError:
                        raise
                    except Exception:
                        post_runs_map.clear()

                for ci, (candidate, scores) in enumerate(scored):
                    if post_runs_map and all((ci, f, l) in post_runs_map for f, l in windows):
                        result = stitch_runs([post_runs_map[(ci, f, l)] for f, l in windows], windows)
                    else:
                        result = comparison(candidate,scores,windows)
                    candidate_metrics = dict(result["metrics"])
                    # The general metrics API uses 0 as a sentinel on a flat NAV. Its Sharpe is undefined.
                    navs = [point["nav"] for point in result["equityCurve"]]
                    sharpe = candidate_metrics.get("sharpeRatio")
                    if not isinstance(sharpe, (int, float)) or not np.isfinite(sharpe) or not navs or max(navs) == min(navs):
                        candidate_metrics["sharpeRatio"] = None
                    post["candidates"].append(dict(config=candidate, metrics=candidate_metrics))
                finite = [r for r in post["candidates"] if r["metrics"]["sharpeRatio"] is not None]
                if finite:
                    best = max(finite, key=lambda r: r["metrics"]["sharpeRatio"])
                    post.update(bestCandidate=best, metrics=best["metrics"], status="completed", objective="stitched_oos_sharpe")
                else:
                    post.update(bestCandidate=None, metrics={}, status="incomplete_no_finite_sharpe")
            except TimeoutError:
                if fixed["status"] != "completed":
                    fixed["status"] = "incomplete_timeout"
                post["status"] = "incomplete_timeout"

    wfo_telemetry = summarize_telemetry(_wfo_telem)
    columns = dict(inFoldSelected=selected,fixedBaseline=fixed,exPostCrossFold=post)
    return {**columns, "threeColumnComparison":columns, "ok": bool(completed), **counts, "objective": objective,
            "foldBoundaryMode": fold_boundary_mode, "folds": folds, "oosEquityCurve": stitched,
            "equityCurve": stitched, "trades": trades, "holdingsHistory": holdings, "oosCoverage": coverage,
            "oosMetrics": metrics, "oosProMetrics": pro, "inSampleAvgSharpe": average,
            "overfitRatio": metrics["sharpeRatio"] / average if average and average > 1e-12 and metrics.get("sharpeRatio") is not None else None,
            "stitchMethod": "continuous_portfolio_ledger" if continuous_boundary else "independent_folds_earliest_oos_date_wins",
            "pitNote": PIT_NOTE,
            "guardrails": {**counts, "foldBoundaryMode": fold_boundary_mode, "skippedByConstraint": skipped_by_constraint,
                           "filteredByResultRule": sum(not r["passedFilter"] for f in folds for r in f["trainCandidates"]),
                           "minTrades": min_trades, "maxTrainDrawdownPct": max_train_dd_pct,
                           "checkpointEnabled": reuse, "oosCoverageRatio": coverage["ratio"]},
            "meta": {**panel.membership_metadata(), "computeTelemetry": wfo_telemetry}}


def run_grid_search_validation(
    evaluator: Callable[[dict[str, Any], int], dict[str, Any]],
    param_grid: dict[str, list[Any]],
    *,
    constraints: list[dict[str, Any]] | None = None,
    constraint: Callable[[dict[str, Any]], bool] | None = None,
    min_trades: int = 0,
    max_drawdown_pct: float | None = None,
    result_filter: Callable[[dict[str, Any]], bool] | None = None,
    warmup_calc: Callable[[dict[str, Any]], int] | int | None = None,
    sort_by: str | list[str] = "sharpeRatio",
    timeout_sec: float = 0.0,
    total_timeout_sec: float = 0.0,
    input_fingerprint: str | None = None,
    checkpoint_db_path: str | Path | None = None,
    workers: int | None = None,
) -> dict[str, Any]:
    """Generic parameter grid search with constraints, minimum-trade filtering, dynamic warmup & SQLite resume."""
    from .accelerator import get_accel_config
    from .parallel_pool import is_picklable, run_grid_tasks_parallel

    keys = list(param_grid.keys())
    if not keys:
        raise ValueError("param_grid must contain at least one parameter")
    combos = [dict(zip(keys, vals)) for vals in itertools.product(*(param_grid[k] for k in keys))]
    sort_keys = [sort_by] if isinstance(sort_by, str) else list(sort_by)
    dd_limit = _normalize_drawdown_pct_limit(max_drawdown_pct)
    started_run = time.monotonic()
    fingerprint = (input_fingerprint or "").strip()
    warmups = [_compute_dynamic_warmup(params, warmup_calc) for params in combos]
    reuse = bool(fingerprint and checkpoint_db_path)
    ckpt = _OptimizationCheckpointStore(checkpoint_db_path) if reuse else None
    run_sig = _stable_signature(dict(inputFingerprint=fingerprint, keys=keys, combos=combos, minTrades=min_trades,
                                     ddLimit=dd_limit, sortKeys=sort_keys, constraints=constraints, warmup=warmups,
                                     constraint=bool(constraint), resultFilter=bool(result_filter),
                                     timeoutSec=timeout_sec, totalTimeoutSec=total_timeout_sec))

    def timeout(now, started):
        return ((total_timeout_sec > 0 and now - started_run >= total_timeout_sec)
                or (timeout_sec > 0 and now - started >= timeout_sec))

    rows: list[dict[str, Any]] = []
    skipped_constraint = 0
    filtered_out = 0
    resumed = 0
    timed_out = 0

    eff_workers = get_accel_config().resolved_workers() if workers is None else max(1, int(workers))
    try:
        pending_parallel: list[tuple[int, dict[str, Any], int]] = []
        valid_entries: list[tuple[int, dict[str, Any], int, str, dict[str, Any] | None]] = []
        for idx, params in enumerate(combos):
            if not _evaluate_param_constraints(params, constraints, constraint):
                skipped_constraint += 1
                continue
            warmup = warmups[idx]
            item_key = f"trial_{idx}_{_stable_signature(params)}"
            cached = ckpt.load(run_sig, item_key) if ckpt else None
            valid_entries.append((idx, params, warmup, item_key, cached))
            if cached is None:
                pending_parallel.append((idx, params, warmup))

        parallel_out: dict[int, tuple[dict[str, Any], float]] = {}
        if (
            eff_workers > 1
            and timeout_sec <= 0
            and len(pending_parallel) >= 4
            and is_picklable(evaluator)
        ):
            try:
                parallel_out = run_grid_tasks_parallel(
                    evaluator,
                    pending_parallel,
                    eff_workers,
                    total_timeout_sec=total_timeout_sec,
                    started_run=started_run,
                )
            except Exception:
                parallel_out = {}

        for idx, params, warmup, item_key, cached in valid_entries:
            started = time.monotonic()
            if timeout(started, started):
                timed_out += 1
                continue
            if cached is not None:
                resumed += 1
                row = cached
            else:
                if idx in parallel_out:
                    out, elapsed = parallel_out[idx]
                    now = time.monotonic()
                else:
                    if timeout(time.monotonic(), started):
                        timed_out += 1
                        continue
                    out = evaluator(params, warmup)
                    now = time.monotonic()
                    elapsed = now - started
                if timeout(now, started):
                    timed_out += 1
                    continue
                passed, reason = _passes_result_filter(
                    out,
                    min_trades=min_trades,
                    max_drawdown_pct=dd_limit,
                    result_filter=result_filter,
                )
                if timeout(time.monotonic(), started):
                    timed_out += 1
                    continue
                row = {
                    "params": params,
                    "warmupPeriod": warmup,
                    "metrics": out.get("metrics") or {},
                    "tradeCount": _extract_trade_count(out),
                    "passedFilter": passed,
                    "filterReason": reason,
                    "elapsedSec": round(elapsed, 4),
                }
                if ckpt is not None:
                    ckpt.save(run_sig, item_key, row)
            if not row.get("passedFilter", True):
                filtered_out += 1
                continue
            rows.append(row)
    finally:
        if ckpt is not None:
            ckpt.close()

    def _sort_tuple(item: dict[str, Any]) -> tuple[float, ...]:
        m = item.get("metrics") or {}
        vals = []
        for k in sort_keys:
            v = m.get(k)
            vals.append(float(v) if v is not None and np.isfinite(float(v)) else -1e18)
        return tuple(vals)

    rows.sort(key=_sort_tuple, reverse=True)
    return {
        "ok": True,
        "status": "incomplete_timeout" if timed_out else "completed",
        "checkpointReuseEnabled": reuse,
        "checkpointReuseDisabledReason": None if reuse else ("missing_input_fingerprint" if not fingerprint else "no_checkpoint_db"),
        "totalCombos": len(combos),
        "acceptedCount": len(rows),
        "skippedByConstraint": skipped_constraint,
        "filteredByResultRule": filtered_out,
        "resumedTrials": resumed,
        "timedOutTrials": timed_out,
        "results": rows,
        "best": rows[0] if rows else None,
    }
