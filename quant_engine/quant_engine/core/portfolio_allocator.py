"""Portfolio weights and exposure rules using NumPy."""

from __future__ import annotations

import numpy as np


def equal_weight(count):
    n = count if isinstance(count, (int, np.integer)) else len(count)
    return np.full(n, 1 / n) if n else np.empty(0)


def score_weighted(scores, floor=0.05):
    scores = np.asarray(scores, dtype=float)
    if not len(scores):
        return scores.copy()
    finite = np.isfinite(scores)
    if not finite.any():
        return equal_weight(scores)
    lower, upper = scores[finite].min(), scores[finite].max()
    scaled = (scores - lower) / (upper - lower) if upper > lower else np.ones_like(scores)
    weights = np.where(finite, np.maximum(scaled, max(float(floor), 1e-12)), 0.0)
    return weights / weights.sum()


def _return_stats(returns, shrinkage=0.2):
    values = np.array(returns, dtype=float, copy=True)
    if values.ndim != 2:
        raise ValueError("returns must be a (time, asset) matrix")
    if not 0 <= shrinkage <= 1:
        raise ValueError("covShrinkage must be in [0, 1]")
    valid = np.isfinite(values)
    counts = valid.sum(axis=0)
    mean = np.divide(np.where(valid, values, 0.0).sum(axis=0), counts,
                     out=np.zeros(values.shape[1]), where=counts > 0)
    centered = np.where(valid, values - mean, 0.0)
    # Per-column normalization preserves each sample variance with missing observations.
    normalized = centered / np.sqrt(np.maximum(counts - 1, 1))
    sample = normalized.T @ normalized
    variance = np.diag(sample).copy()
    reasonable = variance[(variance > 1e-12) & (counts >= 2)]
    fallback = float(np.median(reasonable)) if reasonable.size else 0.0001
    variance[counts < 2] = fallback
    variance = np.maximum(variance, fallback * 1e-4)
    covariance = (1 - shrinkage) * sample + shrinkage * np.diag(variance)
    np.fill_diagonal(covariance, variance)
    return mean, covariance


def shrunk_covariance(returns, shrinkage=0.2):
    return _return_stats(returns, shrinkage)[1]


def inverse_volatility(returns):
    covariance = shrunk_covariance(returns)
    weights = 1 / np.sqrt(np.diag(covariance))
    return weights / weights.sum() if weights.size else weights


def vol_target(weights, covariance, target_annual_vol=0.10, max_gross_exposure=1.0, annual_days=252):
    weights = np.asarray(weights, dtype=float)
    if target_annual_vol < 0 or max_gross_exposure < 0:
        raise ValueError("Volatility target and gross exposure limit must be nonnegative")
    gross = abs(weights).sum()
    annual_vol = np.sqrt(max(float(weights @ covariance @ weights) * annual_days, 0.0))
    if not gross:
        return weights.copy()
    factor = target_annual_vol / annual_vol if annual_vol > 1e-12 else 1.0
    return weights * min(factor, max_gross_exposure / gross)


def risk_parity(covariance, max_iter=500, tolerance=1e-8):
    """Solve x_i (Sigma x)_i = 1 before normalizing to equal risk contributions."""
    covariance = np.asarray(covariance, dtype=float)
    variances = np.diag(covariance)
    if not len(variances):
        return np.empty(0)
    if np.any(variances <= 0):
        raise ValueError("Risk parity requires positive variances")
    x = 1 / np.sqrt(variances)
    product = covariance @ x
    for _ in range(max_iter):
        for i, variance in enumerate(variances):
            cross = product[i] - variance * x[i]
            root = np.hypot(cross, 2 * np.sqrt(variance))
            updated = 2 / (root + cross) if cross >= 0 else (root - cross) / (2 * variance)
            product += (updated - x[i]) * covariance[:, i]
            x[i] = updated
        if np.max(abs(x * product - 1)) <= tolerance:
            break
    return x / x.sum()


def fractional_kelly(returns, kelly_fraction=0.25, allow_short=False, max_weight=1.0, shrinkage=0.2,
                     mean_shrinkage=0.5):
    if not 0 <= kelly_fraction <= 1 or not 0 <= mean_shrinkage <= 1 or max_weight < 0:
        raise ValueError("Invalid fractional Kelly bounds")
    mean, covariance = _return_stats(returns, shrinkage)
    if not len(mean):
        return mean
    mean *= 1 - mean_shrinkage
    raw = np.linalg.lstsq(covariance, mean, rcond=1e-8)[0]
    return np.clip(raw * kelly_fraction, -max_weight if allow_short else 0, max_weight)


def select_with_hysteresis(scores, current_holdings, buy_top_n, hold_top_m, eligible=None):
    """Accept indexed arrays or symbol-keyed mappings and return the selected keys."""
    if buy_top_n < 0 or hold_top_m < buy_top_n:
        raise ValueError("hold_top_m must be >= buy_top_n >= 0")
    if buy_top_n == 0:
        return []
    is_dict = isinstance(scores, dict)
    keys = list(scores) if is_dict else None
    values = np.asarray(list(scores.values()) if is_dict else scores, dtype=float)
    valid = np.isfinite(values)
    if eligible is not None:
        valid &= np.asarray(eligible, dtype=bool)
    order = np.flatnonzero(valid)
    n_valid = len(order)
    if n_valid == 0:
        return []
    k_cut = min(hold_top_m, n_valid)
    v = values[order]
    if n_valid > k_cut + 32:
        # O(N + K log K) partition preserving exact stable tie-breaking of np.argsort(-v, kind="stable")[:k_cut]
        part = np.argpartition(-v, k_cut - 1)
        thresh = v[part[k_cut - 1]]
        gt_mask = v > thresh
        n_gt = int(gt_mask.sum())
        if n_gt > 0:
            gt_ord = order[gt_mask]
            gt_ranked = gt_ord[np.argsort(-values[gt_ord], kind="stable")]
        else:
            gt_ranked = np.empty(0, dtype=order.dtype)
        need_eq = k_cut - n_gt
        if need_eq > 0:
            eq_ord = order[v == thresh][:need_eq]
            top_indices = np.concatenate((gt_ranked, eq_ord)) if n_gt > 0 else eq_ord
        else:
            top_indices = gt_ranked[:k_cut]
    else:
        top_indices = order[np.argsort(-v, kind="stable")[:k_cut]]
    ranked = [keys[i] for i in top_indices] if is_dict else top_indices.tolist()
    held = set(current_holdings)
    retained = [key for key in ranked if key in held][:buy_top_n]
    if len(retained) >= buy_top_n:
        return retained
    retained_set = set(retained)
    return retained + [key for key in ranked if key not in retained_set][:buy_top_n - len(retained)]


def apply_weight_constraints(weights, sectors=None, max_position_pct=1.0, max_sector_pct=1.0,
                             target_gross_exposure=None):
    """Redistribute gross in proportion to remaining desired sizes, subject to both caps."""
    signed = np.asarray(weights, dtype=float)
    desired = abs(signed)
    target = desired.sum() if target_gross_exposure is None else float(target_gross_exposure)
    if min(target, max_position_pct, max_sector_pct) < 0 or not np.all(np.isfinite(signed)):
        raise ValueError("Invalid portfolio weights or caps")
    if not len(desired):
        return signed.copy()
    labels = np.asarray(sectors, dtype=str) if sectors is not None else np.full(len(signed), "Unknown")
    _, group = np.unique(labels, return_inverse=True)
    projected = np.zeros_like(desired)
    active = desired > 0
    for _ in range(len(desired) + 1):
        remaining = target - projected.sum()
        if remaining <= 1e-10 or not active.any():
            break
        proposed = np.where(active, desired * (remaining / desired[active].sum()), 0)
        proposed = np.minimum(proposed, np.maximum(0, max_position_pct - projected))
        grouped = np.bincount(group, weights=proposed)
        used = np.bincount(group, weights=projected, minlength=len(grouped))
        room = np.maximum(0, max_sector_pct - used)
        ratio = np.minimum(1, np.divide(room, grouped, out=np.ones_like(room), where=grouped > 0))
        projected += proposed * ratio[group]
        used = np.bincount(group, weights=projected)
        newly_active = active & (projected < max_position_pct - 1e-10) & (used[group] < max_sector_pct - 1e-10)
        if np.array_equal(active, newly_active):
            break
        active = newly_active
    return projected * np.sign(signed)


def compute_regime_exposure_scale(benchmark_close, drawdown, spec, dd_reduced=False):
    """Return (combined scale, new drawdown latch) from closes observable at signal time."""
    bench = np.asarray(benchmark_close, dtype=float)
    window = int(spec.get("regimeMaWindow", 0) or 0)
    vol_cap = float(spec.get("regimeVolCap", 0) or 0)
    trend = bench[-window:] if window > 0 else np.empty(0)
    defensive = trend.size == window > 0 and np.isfinite(trend).all() and trend[-1] < trend.mean()
    recent = bench[-21:]
    if vol_cap > 0 and len(recent) == 21 and np.all(np.isfinite(recent) & (recent > 0)):
        vol = np.std(recent[1:] / recent[:-1] - 1, ddof=1) * np.sqrt(252)
        defensive |= vol > vol_cap
    trigger = float(spec.get("ddReduceTriggerPct", 0) or 0)
    recover = float(spec.get("ddRecoverPct", trigger / 2))
    if trigger > 0:
        if recover < 0 or recover > trigger:
            raise ValueError("ddRecoverPct must be between zero and ddReduceTriggerPct")
        dd_reduced = drawdown <= -recover if dd_reduced else drawdown <= -trigger
    else:
        dd_reduced = False
    scale = np.clip(float(spec.get("defensiveExposure", 0.3)), 0, 1) if defensive else 1.0
    if dd_reduced:
        scale *= np.clip(float(spec.get("ddReduceFactor", 0.5)), 0, 1)
    return float(scale), bool(dd_reduced)


def allocate_leg(scores, returns, config):
    """Allocate nonnegative leg weights. Kelly is allowed to keep capital uninvested."""
    method = config.get("allocator", config.get("allocationMethod", "equal_weight"))
    shrinkage = float(config.get("covShrinkage", 0.2))
    if method in {"equal_weight", "vol_target"}:
        return equal_weight(scores)
    if method == "score_weighted":
        return score_weighted(scores, float(config.get("scoreWeightFloor", 0.05)))
    if method == "inverse_volatility":
        return inverse_volatility(returns)
    if method == "risk_parity":
        return risk_parity(shrunk_covariance(returns, shrinkage))
    if method == "fractional_kelly":
        weights = fractional_kelly(returns, float(config.get("kellyFraction", 0.25)),
                                   max_weight=float(config.get("maxPositionPct", 1)),
                                   shrinkage=shrinkage, mean_shrinkage=float(config.get("kellyMeanShrinkage", 0.5)))
        return weights / max(1.0, weights.sum())
    raise ValueError(f"Unknown portfolio allocator: {method}")
