"""Pre-registered residual Rank IC inference on matched daily cross sections."""
from datetime import datetime, timezone
import hashlib
import json
import math
from pathlib import Path
from contextlib import closing
import sqlite3
import uuid

import numpy as np
from .iteration_ledger import validate_research_family
from .factor_engine import (DIRECTIONS, panel_options, average_ranks, load_market_panel, compute_factor_panels, eligibility_mask,
                            standardize_panel)


def rank_corr(x, y):
    if len(x) < 2 or np.ptp(x) == 0 or np.ptp(y) == 0:
        return None
    return float(np.corrcoef(average_ranks(np.asarray(x)), average_ranks(np.asarray(y)))[0, 1])


def _scores(factor, panel, cfg, *, precomputed_raw=None, precomputed_eligible=None):
    if isinstance(factor, str):
        if factor not in DIRECTIONS:
            raise ValueError(f"Unknown factor: {factor}")
        if precomputed_raw is not None and factor in precomputed_raw and precomputed_eligible is not None:
            return np.where(precomputed_eligible, precomputed_raw[factor] * DIRECTIONS[factor], np.nan)
        selected = {factor}
        for rule in cfg.get("filters") or []:
            selected.add(rule.get("field") or rule.get("factor"))
        raw = compute_factor_panels(panel, selected & DIRECTIONS.keys())
        return np.where(eligibility_mask(panel, cfg, raw), raw[factor] * DIRECTIONS[factor], np.nan)
    return np.asarray(factor, dtype=float)


def _backtest_pair(panel, cfg, base, candidate):
    from .panel_backtest import run_panel_backtest
    # Both portfolios use the same information set at t. Never condition orders on t+h.
    common = np.isfinite(candidate) & np.isfinite(base)
    cfg = {**cfg, "matchMode": "next_open"}
    def run(score):
        out = run_panel_backtest(panel, cfg, scores=np.where(common, score, np.nan))
        return {**out["metrics"], "turnover": out["proMetrics"]["annualTurnoverRatio"]}
    base = standardize_panel(np.where(common,base,np.nan))
    candidate = standardize_panel(np.where(common,candidate,np.nan))
    baseline, combined = run(base), run((base + candidate) / 2)
    return dict(baseline=baseline, baselinePlusCandidate=combined,
                incrementalNetReturnPct=combined["totalReturnPct"] - baseline["totalReturnPct"],
                turnoverDelta=combined["turnover"] - baseline["turnover"],
                maxDrawdownDeltaPct=combined["maxDrawdownPct"] - baseline["maxDrawdownPct"])


def compute_orthogonal_residual_test(candidate_factor, baseline_factors, signal_close=None, dates=None, *,
                                     signal_indices=None, forward_days=5, min_cross_section=5, min_dates=10,
                                     min_return_coverage=0.8, top_k=30, panel=None, backtest_params=None,
                                     _precomputed_raw=None, _precomputed_eligible=None,
                                     _precomputed_bases=None, _precomputed_portfolio=None):
    cfg = backtest_params or {}
    if not baseline_factors or min(forward_days, min_dates, top_k) < 1 or min_cross_section < 2:
        raise ValueError("Invalid factor specification or coverage threshold")
    if not 0 <= min_return_coverage <= 1:
        raise ValueError("Invalid minimum return coverage")
    x = _scores(candidate_factor, panel, cfg, precomputed_raw=_precomputed_raw, precomputed_eligible=_precomputed_eligible)
    if _precomputed_bases is not None:
        bases = _precomputed_bases
    else:
        bases = np.stack(
            [_scores(b, panel, cfg, precomputed_raw=_precomputed_raw, precomputed_eligible=_precomputed_eligible)
             for b in baseline_factors],
            axis=-1,
        )
    closes = np.asarray(signal_close if signal_close is not None else panel.fields["signal_close"], dtype=float)
    dates = list(dates if dates is not None else panel.dates)
    if x.ndim != 2 or x.shape != closes.shape or x.shape != bases.shape[:2] or len(dates) != len(x):
        raise ValueError("Unaligned factor, price or date axes")
    if signal_indices is None:
        signal_indices = range(len(dates)-forward_days)
    daily, issues = [], []
    for i in sorted(set(signal_indices)):
        if not 0 <= i < len(dates):
            raise ValueError("Invalid signal index")
        universe = np.isfinite(x[i]) & np.all(np.isfinite(bases[i]), axis=1)
        if panel is not None:
            universe &= panel.members_at(i)
        candidate_today = x[i, universe]
        baseline_today = bases[i, universe].mean(axis=1)
        k = min(top_k, len(candidate_today))
        candidate_top = np.argsort(-candidate_today, kind="stable")[:k]
        baseline_top = np.argsort(-baseline_today, kind="stable")[:k]
        overlap = len(set(candidate_top).intersection(baseline_top))
        overlap_rate = overlap / k if k else None
        row = dict(date=dates[i], crossSection=0, returnCoverage=0., rawRankIc=None, residualRankIc=None,
                   topKOverlap=overlap if k else None, topKOverlapRatio=overlap_rate, overlapRate=overlap_rate,
                   factorRankCorr=rank_corr(candidate_today, baseline_today))
        daily.append(row)
        if i + forward_days >= len(dates):
            issues.append(dict(date=dates[i], dropReason="future_label_unavailable"))
            continue
        prices, exits = closes[i], closes[i+forward_days]
        valid = universe & np.isfinite(prices) & (prices > 0) & np.isfinite(exits) & (exits > 0)
        n = int(valid.sum())
        ratio = n / max(int(universe.sum()), 1)
        row.update(crossSection=n, returnCoverage=ratio)
        if n < min_cross_section or ratio < min_return_coverage:
            issues.append(dict(date=dates[i], crossSection=n, returnCoverage=ratio,
                               dropReason="low_return_coverage" if ratio < min_return_coverage else "small_cross_section"))
            continue
        candidate, base = x[i, valid], bases[i, valid]
        returns = exits[valid] / prices[valid] - 1
        design = np.column_stack((np.ones(n), base))
        residual = candidate - design @ np.linalg.lstsq(design, candidate, rcond=None)[0]
        raw = rank_corr(candidate, returns)
        zero = np.linalg.norm(residual) <= 1e-12 * max(np.linalg.norm(candidate), np.finfo(float).tiny)
        residual_ic = None if zero else rank_corr(residual, returns)
        row.update(rawRankIc=raw, residualRankIc=residual_ic)
        if residual_ic is None:
            issues.append(dict(date=dates[i],dropReason="constant_rank_or_residual"))
    def mean(key):
        values = [r[key] for r in daily if r[key] is not None]
        return float(np.mean(values)) if values else None
    count = sum(r["residualRankIc"] is not None for r in daily)
    if count < min_dates:
        issues.append(dict(dropReason="insufficient_valid_dates", observed=count, required=min_dates))
    result = dict(topK=top_k,baselineAggregation="equal_weight_mean",status="insufficient_coverage" if issues else "ok", validDates=count,
                  avgCrossSection=mean("crossSection"),rawRankIcMean=mean("rawRankIc"),
                  residualRankIcMean=mean("residualRankIc"),topKOverlap=mean("topKOverlap"),
                  topKOverlapRatio=mean("topKOverlapRatio"),factorRankCorr=mean("factorRankCorr"),
                  daily=daily,coverageIssues=issues,dropReason=issues[0]["dropReason"] if issues else None)
    result["overlapRate"] = result["topKOverlapRatio"]
    result["candidateDirection"] = DIRECTIONS[candidate_factor] if isinstance(candidate_factor, str) else None
    result["baselineDirections"] = {b: DIRECTIONS[b] for b in baseline_factors if isinstance(b, str)}
    if panel is not None and backtest_params is not None:
        if _precomputed_portfolio is not None:
            result["portfolioComparison"] = _precomputed_portfolio
        else:
            result["portfolioComparison"] = _backtest_pair(panel, cfg, bases.mean(axis=-1), x)
    return result


def evaluate_preregistered_family_bh_fdr(family_id, family_members, *, alpha=0.05, hac_lags=None):
    """Each registration is retained. BH uses the full registered m including missing tests."""
    if not family_id or not family_members or not 0 < alpha < 1:
        raise ValueError("Invalid preregistered family")
    members, keys = [], set()
    for registration in family_members:
        row = dict(registration)
        key = row["candidateFactor"], int(row["forwardDays"])
        if key in keys or key[1] < 1:
            raise ValueError("Duplicate family member or invalid horizon")
        keys.add(key)
        series = [d["residualRankIc"] for d in row.get("daily", [])]
        values = np.asarray(row.pop("residualRankIcSeries", series), dtype=float)
        values = values[np.isfinite(values)]
        n = len(values)
        lag = max(key[1]-1, int(hac_lags if hac_lags is not None else row.get("hacLags", key[1]-1)))
        row.update(memberId=row.get("memberId") or f"{key[0]}:{key[1]}", hacLags=lag,
                   hacStdError=None,tStat=None,rawPValue=None,adjustedQValue=None,rejected=False)
        row.setdefault("validDates", n)
        row.setdefault("dropReason", None)
        row.setdefault("avgCrossSection", None)
        row.setdefault("rawRankIcMean", None)
        row.setdefault("residualRankIcMean", float(np.mean(values)) if n else None)
        if row.get("status", "ok") == "ok" and n >= max(3, lag+2):
            centered = values - values.mean()
            omega = float(centered @ centered / n)
            for k in range(1,lag+1):
                omega += 2 * (1-k/(lag+1)) * float(centered[k:] @ centered[:-k]) / n
            if np.ptp(values) > 0 and omega > 0:
                se = math.sqrt(omega/n)
                stat = float(values.mean()/se)
                row.update(status="ok",hacStdError=se,tStat=stat,rawPValue=math.erfc(abs(stat)/math.sqrt(2)))
        if row["rawPValue"] is None:
            row.update(status="insufficient_coverage",dropReason=row["dropReason"] or "insufficient_hac_variance_or_dates")
        members.append(row)
    ordered = sorted([r for r in members if r["rawPValue"] is not None], key=lambda r:r["rawPValue"])
    q = 1.
    for rank in range(len(ordered), 0, -1):
        row = ordered[rank-1]
        q = min(q, row["rawPValue"] * len(members) / rank)
        row.update(adjustedQValue=q,rejected=q <= alpha,dropReason=None if q <= alpha else "above_fdr_threshold")
    views = {name:[r[key] for r in members] for name,key in
             [("rawPValues","rawPValue"),("hacLags","hacLags"),("adjustedQValues","adjustedQValue"),
              ("rejectedFlags","rejected"),("dropReasons","dropReason")]}
    return dict(familyId=family_id,algorithmVersion="bh_fdr_newey_west_hac_normal_full_registered_m_v1",
                alpha=alpha,totalRegistered=len(members),validTests=len(ordered),familyMembers=members,**views)


def _persist(root, family_id, registration, result=None):
    path = Path(root) / "factor_research" / "families.sqlite"
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(registration, sort_keys=True, ensure_ascii=False)
    spec_hash = hashlib.sha256(text.encode("utf-8")).hexdigest()
    res_json = json.dumps(result, allow_nan=False) if result is not None else None
    updated_at = datetime.now(timezone.utc).isoformat()
    with closing(sqlite3.connect(path)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS families(id TEXT PRIMARY KEY, registration TEXT NOT NULL, result TEXT)")
        db.execute(
            "CREATE TABLE IF NOT EXISTS family_versions("
            "family_id TEXT NOT NULL, spec_hash TEXT NOT NULL, registration TEXT NOT NULL, "
            "result TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(family_id, spec_hash))"
        )
        db.execute(
            "INSERT INTO family_versions(family_id, spec_hash, registration, result, updated_at) "
            "VALUES (?, ?, ?, ?, ?) "
            "ON CONFLICT(family_id, spec_hash) DO UPDATE SET "
            "result = COALESCE(excluded.result, family_versions.result), updated_at = excluded.updated_at",
            (family_id, spec_hash, text, res_json, updated_at),
        )
        db.execute(
            "INSERT INTO families(id, registration, result) VALUES (?, ?, ?) "
            "ON CONFLICT(id) DO UPDATE SET "
            "registration = excluded.registration, "
            "result = CASE WHEN excluded.result IS NOT NULL THEN excluded.result ELSE families.result END",
            (family_id, text, res_json),
        )


def run_factor_family(data_dir, spec, *, panel=None, state_dir=None):
    spec = validate_research_family(panel_options(spec), state_dir, data_dir)
    bases = spec.get("baselineFactors",["mom_20d"])
    candidates = spec.get("candidateFactors",["breakout_20d"])
    horizons = spec.get("forwardDays",[5,10,20])
    if (not bases or not candidates or not horizons or len(set(horizons))!=len(horizons)
            or len(set(candidates))!=len(candidates) or any(not isinstance(h,int) or h<1 for h in horizons)):
        raise ValueError("Invalid candidate × horizon registration")
    family = spec.get("familyId") or uuid.uuid4().hex
    root = state_dir or data_dir
    unavailable = None
    try:
        panel = panel if panel is not None else load_market_panel(data_dir,spec,include_pit=True,state_dir=state_dir)
    except ValueError as exc:
        if not str(exc).startswith(("No local daily bars","No members for","股票池缺少成分记录","股票池缺少可验证的实际标的")):
            raise
        unavailable = "missing_price_or_universe_history"
    if spec.get("requirePit") and panel is not None:
        if panel.membership_mode not in ("dated_snapshots","historical_intervals"):
            unavailable = "missing_pit_constituents"
    def persist(result=None):
        validate_research_family(spec, state_dir, data_dir)
        _persist(root, family, spec, result)

    persist()  # Register the full family before evaluating any candidate.
    if unavailable:
        members = [dict(candidateFactor=c,baselineFactors=bases,forwardDays=h,status="insufficient_coverage",
                        candidateDirection=DIRECTIONS.get(c), baselineDirections={b:DIRECTIONS.get(b) for b in bases},
                        coverageIssues=[dict(dropReason=unavailable)],dropReason=unavailable,topKOverlap=None,
                        topKOverlapRatio=None,overlapRate=None,purgedBoundarySampleCount=0,purgedDates=[])
                   for c in candidates for h in horizons]
        out = evaluate_preregistered_family_bh_fdr(family,members,alpha=spec.get("alpha",.05),hac_lags=spec.get("hacLags"))
        persist(out)
        return out
    end = spec["endDate"]
    indices = [i for i, day in enumerate(panel.dates) if spec["startDate"] <= day <= end]
    # Hoist factor computation, eligibility mask, and baseline stack ONCE outside candidate x horizon loops!
    needed_factors = {f for f in (*bases, *candidates) if isinstance(f, str)}
    unknown = needed_factors - DIRECTIONS.keys()
    if unknown:
        raise ValueError(f"Unknown factor: {next(iter(sorted(unknown)))}")
    for rule in spec.get("filters") or []:
        fld = rule.get("field") or rule.get("factor")
        if fld in DIRECTIONS:
            needed_factors.add(fld)
    pre_raw = compute_factor_panels(panel, needed_factors) if needed_factors else {}
    pre_elig = eligibility_mask(panel, spec, pre_raw)
    pre_bases = np.stack(
        [_scores(b, panel, spec, precomputed_raw=pre_raw, precomputed_eligible=pre_elig) for b in bases],
        axis=-1,
    )
    bases_mean = pre_bases.mean(axis=-1)
    members = []
    for candidate in candidates:
        cand_scores = _scores(candidate, panel, spec, precomputed_raw=pre_raw, precomputed_eligible=pre_elig)
        # _backtest_pair depends only on (panel, spec, bases_mean, cand_scores), NOT on forward horizon h!
        # Run ONCE per candidate and reuse across all horizons (eliminates 3x duplicate backtests).
        shared_portfolio = _backtest_pair(panel, spec, bases_mean, cand_scores) if indices else None
        for h in horizons:
            purge = [i for i in indices if i + h >= len(panel.dates) or panel.dates[i + h] > end]
            accepted = sorted(set(indices) - set(purge))
            port_copy = json.loads(json.dumps(shared_portfolio)) if shared_portfolio is not None else None
            result = compute_orthogonal_residual_test(
                cand_scores,
                bases,
                panel=panel,
                forward_days=h,
                min_cross_section=int(spec.get("minCrossSection", 5)),
                min_dates=int(spec.get("minDates", 10)),
                min_return_coverage=spec.get("minReturnCoverage", 0.8),
                top_k=spec.get("topK", 30),
                signal_indices=accepted,
                backtest_params=spec if indices else None,
                _precomputed_raw=pre_raw,
                _precomputed_eligible=pre_elig,
                _precomputed_bases=pre_bases,
                _precomputed_portfolio=port_copy,
            )
            if isinstance(candidate, str):
                result["candidateDirection"] = DIRECTIONS[candidate]
            if not indices:
                result["dropReason"] = "no_trading_dates"
            members.append(dict(candidateFactor=candidate, baselineFactors=bases, forwardDays=h,
                                purgedBoundarySampleCount=len(purge), purgedDates=[panel.dates[i] for i in purge], **result))
    family_result = evaluate_preregistered_family_bh_fdr(family,members,alpha=spec.get("alpha",0.05),
                                                         hac_lags=spec.get("hacLags"))
    persist(family_result)
    return family_result


def run_mom20_vs_breakout20_pilot(data_dir, spec, *, panel=None, state_dir=None):
    from datetime import date
    pilot_scope = {"universeId": "hs300", "market": "CN"}
    spec = validate_research_family({**panel_options(spec), **pilot_scope}, state_dir, data_dir)
    dev_end, hold_start = [date.fromisoformat(spec[key]).isoformat() for key in ("devEndDate","holdoutStartDate")]
    date.fromisoformat(spec["startDate"])
    if not spec["startDate"] <= dev_end < hold_start:
        raise ValueError("Expected startDate <= devEndDate < holdoutStartDate")
    fixed = dict(**pilot_scope,requirePit=True,baselineFactors=["mom_20d"],
                 candidateFactors=["breakout_20d"],forwardDays=[5,10,20],topK=30,buyTopN=30,holdTopM=30,
                 matchMode="next_open",rebalanceDays=5,feeOverrides=dict(commissionRate=0.0003,
                 minCommission=5,sellStampDuty=0.0005,slippageBps=5))
    family = spec.get("familyId") or uuid.uuid4().hex
    binding = {key: spec[key] for key in ("strategyFamilyId", "holdoutStartDate") if spec.get("strategyFamilyId")}
    dev = run_factor_family(data_dir,dict(**fixed,**binding,startDate=spec["startDate"],endDate=dev_end,familyId=family),
                            panel=panel,state_dir=state_dir)
    supported = any(m["rejected"] and m["residualRankIcMean"] > 0 and
                    m["portfolioComparison"]["incrementalNetReturnPct"] > 0 for m in dev["familyMembers"])
    hold = None
    if spec.get("evaluateHoldout") is True:
        if spec["holdoutEndDate"] < hold_start:
            raise ValueError("Invalid holdout window")
        hold = run_factor_family(data_dir,dict(**fixed,startDate=hold_start,endDate=spec["holdoutEndDate"],
                                 familyId=family+"-holdout"),panel=panel,state_dir=state_dir)
    return dict(development=dev,holdout=hold,specification=fixed,conclusion="freeze_forward_comparison"
                if supported else "keep_as_observation_only")
