"""Cost-sensitivity stress grid over a sealed archived backtest snapshot.

Replays a completed run's frozen CAS input manifest across a bounded matrix of
(fee_multiplier x slippage_bps) scenarios without refetching live market data,
exposing fee drag, Sharpe decay, and empirical breakeven brackets.
"""
from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from ..storage.snapshot_store import (
    SnapshotDataStore,
    execute,
    read,
    read_frozen_spec,
    resolve_run_data_dir,
    verify_frozen_spec_integrity,
    verify_manifest_digest,
)
from .factor_engine import _load_market_panel, is_panel_spec, panel_options, portfolio_uses_pit, score_market_panel
from .market_profiles import get_market_profile
from .panel_backtest import FEE_FIELDS, run_panel_backtest

DEFAULT_FEE_MULTIPLIERS = (1.0, 2.0, 3.0)
DEFAULT_SLIPPAGE_BPS = (0.0, 5.0, 10.0, 20.0)
MAX_SCENARIOS = 20


def _parse_numeric_grid(values: Any, default: tuple[float, ...], name: str, *, allow_zero: bool = True, max_value: float = 1000.0) -> list[float]:
    if values is None:
        return list(default)
    if isinstance(values, str):
        raw = [part.strip() for part in values.split(",") if part.strip()]
    elif isinstance(values, (list, tuple)):
        raw = list(values)
    else:
        raise ValueError(f"{name} 必须为数值列表或逗号分隔字符串")
    if not raw:
        raise ValueError(f"{name} 不能为空")
    parsed: list[float] = []
    for item in raw:
        if isinstance(item, bool):
            raise ValueError(f"{name} 不允许布尔值")
        try:
            num = float(item)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"{name} 含非法数值: {item!r}") from exc
        if not (num == num) or num < 0 or (not allow_zero and num == 0) or num > max_value:
            raise ValueError(f"{name} 数值超出合法范围: {num}")
        parsed.append(round(num, 6))
    return sorted(set(parsed))


def _resolve_baseline_fee_profile(spec: dict[str, Any]) -> tuple[dict[str, float], dict[str, Any]]:
    market = str(spec.get("market") or "CN").upper()
    raw_overrides = spec.get("feeOverrides") if isinstance(spec.get("feeOverrides"), dict) else {}
    mapped = {
        FEE_FIELDS[k]: v
        for k, v in raw_overrides.items()
        if k in FEE_FIELDS and v is not None
    }
    profile = get_market_profile(market, mapped)
    base_fees = {
        "commissionRate": float(profile.commission_rate),
        "minCommission": float(profile.min_commission),
        "buyStampDuty": float(profile.buy_stamp_duty),
        "sellStampDuty": float(profile.sell_stamp_duty),
        "slippageBps": float(profile.slippage_bps),
    }
    return base_fees, dict(raw_overrides)


def _extract_metrics(result: dict[str, Any], initial_cash: float) -> dict[str, Any]:
    m = result.get("metrics") or {}
    trades = result.get("trades") or []
    total_fees = sum(float(t.get("fee") or 0.0) for t in trades)
    total_ret = m.get("totalReturnPct")
    ann_ret = m.get("annualizedReturnPct")
    sharpe = m.get("sharpeRatio")
    max_dd = m.get("maxDrawdownPct")
    win_rate = m.get("winRatePct")
    calmar = m.get("calmarRatio")
    fee_drag_pct = round(total_fees / initial_cash * 100.0, 4) if initial_cash > 0 else 0.0
    return {
        "totalReturnPct": round(float(total_ret), 4) if total_ret is not None else None,
        "annualizedReturnPct": round(float(ann_ret), 4) if ann_ret is not None else None,
        "sharpeRatio": round(float(sharpe), 4) if sharpe is not None else None,
        "maxDrawdownPct": round(float(max_dd), 4) if max_dd is not None else None,
        "winRatePct": round(float(win_rate), 4) if win_rate is not None else None,
        "calmarRatio": round(float(calmar), 4) if calmar is not None else None,
        "tradeCount": len(trades),
        "totalFees": round(total_fees, 2),
        "feeDragPct": fee_drag_pct,
    }


def _find_breakeven_bracket(scenarios: list[dict[str, Any]], metric_key: str) -> dict[str, Any]:
    ordered = sorted(scenarios, key=lambda r: (r["feeMultiplier"], r["slippageBps"]))
    valid = [r for r in ordered if isinstance(r.get(metric_key), (int, float))]
    if not valid:
        return {"status": "unavailable", "label": "无有效指标"}
    first = valid[0]
    if first[metric_key] <= 0:
        return {
            "status": "negative_at_lowest_cost",
            "label": f"最低成本档（{first['feeMultiplier']:g}x / {first['slippageBps']:g} bps）即已为负",
            "threshold": {"feeMultiplier": first["feeMultiplier"], "slippageBps": first["slippageBps"]},
        }
    if all(r[metric_key] > 0 for r in valid):
        hardest = valid[-1]
        return {
            "status": "survives_max_stress",
            "label": f"全网格承压通过（最高 {hardest['feeMultiplier']:g}x 费用 / {hardest['slippageBps']:g} bps 仍为正）",
            "threshold": {"feeMultiplier": hardest["feeMultiplier"], "slippageBps": hardest["slippageBps"]},
        }
    # Locate first sign flip along slippage for each fee multiplier, preferring 1x then ascending
    brackets: list[dict[str, Any]] = []
    by_mult: dict[float, list[dict[str, Any]]] = {}
    for row in valid:
        by_mult.setdefault(row["feeMultiplier"], []).append(row)
    for mult in sorted(by_mult):
        rows = sorted(by_mult[mult], key=lambda r: r["slippageBps"])
        for prev_r, cur_r in zip(rows, rows[1:]):
            if prev_r[metric_key] > 0 >= cur_r[metric_key]:
                brackets.append({
                    "feeMultiplier": mult,
                    "fromSlippageBps": prev_r["slippageBps"],
                    "toSlippageBps": cur_r["slippageBps"],
                    "fromValue": prev_r[metric_key],
                    "toValue": cur_r[metric_key],
                })
                break
        else:
            if rows[0][metric_key] <= 0:
                brackets.append({
                    "feeMultiplier": mult,
                    "fromSlippageBps": None,
                    "toSlippageBps": rows[0]["slippageBps"],
                    "fromValue": None,
                    "toValue": rows[0][metric_key],
                })
    if brackets:
        b = brackets[0]
        if b["fromSlippageBps"] is not None:
            label = f"{b['feeMultiplier']:g}x 费用下，滑点 {b['fromSlippageBps']:g} → {b['toSlippageBps']:g} bps 之间转负"
        else:
            label = f"升至 {b['feeMultiplier']:g}x 费用（{b['toSlippageBps']:g} bps）即转负"
        return {"status": "sign_change_bracket", "label": label, "brackets": brackets}
    first_neg = next(r for r in valid if r[metric_key] <= 0)
    return {
        "status": "sign_change_bracket",
        "label": f"在 {first_neg['feeMultiplier']:g}x 费用 / {first_neg['slippageBps']:g} bps 转负",
        "threshold": {"feeMultiplier": first_neg["feeMultiplier"], "slippageBps": first_neg["slippageBps"]},
    }


def _classify_robustness(baseline_ret: float | None, scenarios: list[dict[str, Any]]) -> dict[str, str]:
    if baseline_ret is None or baseline_ret <= 0:
        return {
            "verdict": "fragile",
            "label": "基线收益非正",
            "detail": "原基线回测总收益已 ≤ 0%，需先改进策略信号质量再评估交易成本弹性。",
        }
    # Find a representative harsh scenario closest to (2x fee, >=10 bps slippage) or max stress
    harsh = [s for s in scenarios if s["feeMultiplier"] >= 2.0 and s["slippageBps"] >= 10.0]
    ref = sorted(harsh, key=lambda r: (r["feeMultiplier"], r["slippageBps"]))[0] if harsh else scenarios[-1]
    ref_ret = ref.get("totalReturnPct")
    ref_sharpe = ref.get("sharpeRatio")
    retention = (ref_ret / baseline_ret) if (ref_ret is not None and baseline_ret > 0) else 0.0
    if ref_ret is not None and ref_ret > 0 and retention >= 0.65 and (ref_sharpe is None or ref_sharpe > 0.3):
        return {
            "verdict": "robust",
            "label": "成本稳健",
            "detail": f"在 {ref['feeMultiplier']:g}x 费用 / {ref['slippageBps']:g} bps 压力下仍保留 {retention * 100:.1f}% 收益，策略不依赖极低费率假设。",
        }
    if ref_ret is not None and ref_ret > 0:
        return {
            "verdict": "cost_sensitive",
            "label": "成本敏感",
            "detail": f"在 {ref['feeMultiplier']:g}x 费用 / {ref['slippageBps']:g} bps 压力下收益衰减至基线的 {retention * 100:.1f}%，实盘需严控换手与冲击成本。",
        }
    return {
        "verdict": "fragile",
        "label": "低费率脆弱",
        "detail": f"在 {ref['feeMultiplier']:g}x 费用 / {ref['slippageBps']:g} bps 压力下收益已转负（{ref_ret}%），策略可能只活在理想低摩擦假设中。",
    }


def run_cost_sensitivity(
    run_dir: str | Path,
    data_dir: str | Path | None = None,
    *,
    fee_multipliers: Any = None,
    slippage_bps_list: Any = None,
    frozen_digests: dict[str, Any] | None = None,
    **expected_digests: Any,
) -> dict[str, Any]:
    """Run a bounded (fee_multiplier x slippage_bps) stress grid on a sealed snapshot archive."""
    run_path = Path(run_dir)
    manifest = read(run_path / "data_manifest.json")
    archived = read(run_path / "result.json")
    spec = read_frozen_spec(run_path)
    verify_frozen_spec_integrity(manifest, spec, archived.get("meta"), frozen_digests, **expected_digests)
    verify_manifest_digest(manifest)

    mults = _parse_numeric_grid(fee_multipliers, DEFAULT_FEE_MULTIPLIERS, "feeMultipliers", allow_zero=True, max_value=20.0)
    slips = _parse_numeric_grid(slippage_bps_list, DEFAULT_SLIPPAGE_BPS, "slippageBps", allow_zero=True, max_value=500.0)
    if len(mults) * len(slips) > MAX_SCENARIOS:
        raise ValueError(f"成本压力网格最多支持 {MAX_SCENARIOS} 个场景，当前请求 {len(mults) * len(slips)} 个")

    resolved_data_dir = resolve_run_data_dir(run_path, data_dir)
    base_fees, raw_overrides = _resolve_baseline_fee_profile(spec)
    initial_cash = float(spec.get("initialCash") or archived.get("meta", {}).get("initialCash") or 1_000_000.0)
    baseline_metrics = _extract_metrics(archived, initial_cash)
    baseline_ret = baseline_metrics["totalReturnPct"]

    exec_base = dict(spec, dataDir=str(resolved_data_dir), runId=manifest["runId"])
    exec_base.pop("snapshotManifestPath", None)
    # Cost sensitivity evaluates the frozen strategy execution only; skip WFO re-runs inside scenarios.
    if isinstance(exec_base.get("walkForward"), dict):
        exec_base["walkForward"] = {**exec_base["walkForward"], "enabled": False}
    elif exec_base.get("walkForward") is True:
        exec_base["walkForward"] = False

    scenarios: list[dict[str, Any]] = []
    cache: dict[str, Any] = {}
    with SnapshotDataStore(resolved_data_dir, manifest, _verified=cache, verify_slices=True) as store:
        if is_panel_spec(exec_base):
            cfg = panel_options(exec_base)
            panel = _load_market_panel(
                str(resolved_data_dir),
                cfg,
                include_pit=portfolio_uses_pit(cfg),
                snapshot_store=store,
            )
            scores, _, _ = score_market_panel(panel, cfg)
            for mult in mults:
                for slip in slips:
                    fee_ov = {
                        **raw_overrides,
                        "commissionRate": round(base_fees["commissionRate"] * mult, 8),
                        "minCommission": round(base_fees["minCommission"] * mult, 4),
                        "buyStampDuty": round(base_fees["buyStampDuty"] * mult, 8),
                        "sellStampDuty": round(base_fees["sellStampDuty"] * mult, 8),
                        "slippageBps": float(slip),
                    }
                    sc_spec = dict(exec_base, feeOverrides=fee_ov)
                    core = run_panel_backtest(panel, sc_spec, scores=scores)
                    metrics = _extract_metrics(core, initial_cash)
                    ret_delta = (
                        round(metrics["totalReturnPct"] - baseline_ret, 4)
                        if (metrics["totalReturnPct"] is not None and baseline_ret is not None)
                        else None
                    )
                    scenarios.append({
                        "feeMultiplier": mult,
                        "slippageBps": slip,
                        "isBaselineMatch": (abs(mult - 1.0) < 1e-9 and abs(slip - base_fees["slippageBps"]) < 1e-9),
                        "effectiveCommissionRate": fee_ov["commissionRate"],
                        "effectiveSellStampDuty": fee_ov["sellStampDuty"],
                        "returnDeltaPct": ret_delta,
                        **metrics,
                    })
        else:
            for mult in mults:
                for slip in slips:
                    fee_ov = {
                        **raw_overrides,
                        "commissionRate": round(base_fees["commissionRate"] * mult, 8),
                        "minCommission": round(base_fees["minCommission"] * mult, 4),
                        "buyStampDuty": round(base_fees["buyStampDuty"] * mult, 8),
                        "sellStampDuty": round(base_fees["sellStampDuty"] * mult, 8),
                        "slippageBps": float(slip),
                    }
                    sc_spec = dict(exec_base, feeOverrides=fee_ov)
                    res = execute(sc_spec, store=store)["result"]
                    metrics = _extract_metrics(res, initial_cash)
                    ret_delta = (
                        round(metrics["totalReturnPct"] - baseline_ret, 4)
                        if (metrics["totalReturnPct"] is not None and baseline_ret is not None)
                        else None
                    )
                    scenarios.append({
                        "feeMultiplier": mult,
                        "slippageBps": slip,
                        "isBaselineMatch": (abs(mult - 1.0) < 1e-9 and abs(slip - base_fees["slippageBps"]) < 1e-9),
                        "effectiveCommissionRate": fee_ov["commissionRate"],
                        "effectiveSellStampDuty": fee_ov["sellStampDuty"],
                        "returnDeltaPct": ret_delta,
                        **metrics,
                    })

    return {
        "ok": True,
        "runId": manifest["runId"],
        "engineType": manifest["engineType"],
        "dataDigest": manifest["dataDigest"],
        "createdAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "baseline": {
            **base_fees,
            **baseline_metrics,
        },
        "feeMultipliers": mults,
        "slippageBpsList": slips,
        "scenarioCount": len(scenarios),
        "scenarios": scenarios,
        "breakevenReturn": _find_breakeven_bracket(scenarios, "totalReturnPct"),
        "breakevenSharpe": _find_breakeven_bracket(scenarios, "sharpeRatio"),
        "robustness": _classify_robustness(baseline_ret, scenarios),
    }
