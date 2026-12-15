"""Unit tests for the sealed-snapshot Cost-Sensitivity Stress Grid."""
from __future__ import annotations

import json
from datetime import date, timedelta
from pathlib import Path

import pandas as pd
import pytest

from quant_engine.core.cost_sensitivity import run_cost_sensitivity
from quant_engine.core.engine import run_backtest_from_spec_file
from quant_engine.storage.duckdb_store import DuckDBStore


def _seed_synthetic_cn_db(data_dir: Path) -> list[str]:
    dates: list[str] = []
    cur = date(2025, 1, 2)
    while len(dates) < 90:
        if cur.weekday() < 5:
            dates.append(cur.isoformat())
        cur += timedelta(days=1)

    with DuckDBStore(data_dir, read_only=False) as store:
        store.conn.executemany(
            "INSERT OR REPLACE INTO trade_calendar(market, trade_date, is_open) VALUES (?, ?, ?)",
            [("CN", d, True) for d in dates],
        )
        symbols = ["000001.SZ", "000002.SZ", "600519.SH"]
        for s_idx, sym in enumerate(symbols):
            rows = []
            price = 10.0 + s_idx * 5.0
            for i, d in enumerate(dates):
                # Deterministic alternating trend so dual-MA / rotation trades frequently
                drift = 0.008 if ((i // 10 + s_idx) % 2 == 0) else -0.005
                o = round(price, 4)
                c = round(price * (1.0 + drift), 4)
                h = round(max(o, c) * 1.01, 4)
                low = round(min(o, c) * 0.99, 4)
                vol = 2_000_000.0
                amt = round(vol * c, 2)
                rows.append({
                    "trade_date": d,
                    "open": o,
                    "high": h,
                    "low": low,
                    "close": c,
                    "pre_close": price,
                    "volume": vol,
                    "amount": amt,
                    "turnover_pct": 1.2,
                    "is_suspended": False,
                    "up_limit": round(price * 1.1, 4),
                    "down_limit": round(price * 0.9, 4),
                })
                price = c
            store.upsert_daily_bars(pd.DataFrame(rows), sym, "CN", "synthetic")
            store.upsert_security_meta({
                "symbol": sym,
                "market": "CN",
                "name": f"测试股{s_idx}",
                "board_type": "MAIN",
                "lot_size": 100.0,
                "list_date": "2020-01-01",
            })
    return dates


EVENT_CODE = """
STRATEGY_NAME = "成本测试均线策略"
WARMUP_PERIOD = 5

def init(ctx):
    ctx.step = 0

def on_bar(ctx, dt):
    ctx.step += 1
    sym = ctx.symbols[0]
    if ctx.step % 6 == 1:
        ctx.order_target_percent(sym, 0.85, reason="定期建仓")
    elif ctx.step % 6 == 4:
        ctx.close_position(sym, reason="定期清仓")
"""


def test_cost_sensitivity_event_driven_and_panel(tmp_path: Path):
    data_dir = tmp_path / "quant_data"
    dates = _seed_synthetic_cn_db(data_dir)
    runs_dir = data_dir / "runs"

    # 1. Event-driven archived run
    ev_run = runs_dir / "bt_ev_cost"
    ev_spec_path = tmp_path / "ev_spec.json"
    ev_spec_path.write_text(json.dumps({
        "runId": "bt_ev_cost",
        "dataDir": str(data_dir),
        "market": "CN",
        "symbols": ["000001.SZ"],
        "startDate": dates[15],
        "endDate": dates[-1],
        "freq": "1d",
        "adjust": "none",
        "initialCash": 500_000,
        "strategyMode": "python",
        "code": EVENT_CODE,
    }), encoding="utf-8")
    assert run_backtest_from_spec_file(str(ev_spec_path), str(ev_run)) == 0

    ev_res = run_cost_sensitivity(
        ev_run,
        data_dir,
        fee_multipliers=[1.0, 2.0, 3.0],
        slippage_bps_list=[0.0, 5.0, 20.0],
    )
    assert ev_res["ok"] is True
    assert ev_res["engineType"] == "event_driven"
    assert ev_res["scenarioCount"] == 9
    assert ev_res["baseline"]["tradeCount"] >= 4
    base_cell = next(s for s in ev_res["scenarios"] if s["isBaselineMatch"])
    assert abs(base_cell["returnDeltaPct"]) < 1e-3
    # Higher fee multiplier at same slippage must increase total fees and reduce return
    s1_5 = next(s for s in ev_res["scenarios"] if s["feeMultiplier"] == 1.0 and s["slippageBps"] == 5.0)
    s3_5 = next(s for s in ev_res["scenarios"] if s["feeMultiplier"] == 3.0 and s["slippageBps"] == 5.0)
    assert s3_5["totalFees"] > s1_5["totalFees"]
    assert s3_5["totalReturnPct"] < s1_5["totalReturnPct"]
    # Higher slippage at same fee multiplier must reduce return
    s1_0 = next(s for s in ev_res["scenarios"] if s["feeMultiplier"] == 1.0 and s["slippageBps"] == 0.0)
    s1_20 = next(s for s in ev_res["scenarios"] if s["feeMultiplier"] == 1.0 and s["slippageBps"] == 20.0)
    assert s1_20["totalReturnPct"] < s1_0["totalReturnPct"]
    assert ev_res["robustness"]["verdict"] in ("robust", "cost_sensitive", "fragile")

    # 2. Panel quant archived run
    panel_run = runs_dir / "bt_panel_cost"
    panel_spec_path = tmp_path / "panel_spec.json"
    panel_spec_path.write_text(json.dumps({
        "runId": "bt_panel_cost",
        "dataDir": str(data_dir),
        "market": "CN",
        "symbols": ["000001.SZ", "000002.SZ", "600519.SH"],
        "startDate": dates[25],
        "endDate": dates[-1],
        "freq": "1d",
        "adjust": "none",
        "initialCash": 500_000,
        "strategyMode": "quant_multi_factor",
        "factorWeights": {"mom_5d": 1.0},
        "rebalanceDays": 5,
        "buyTopN": 2,
        "holdTopM": 2,
        "driftBandPct": 0.0,
    }), encoding="utf-8")
    assert run_backtest_from_spec_file(str(panel_spec_path), str(panel_run)) == 0

    panel_res = run_cost_sensitivity(
        panel_run,
        data_dir,
        fee_multipliers=[1.0, 2.0],
        slippage_bps_list=[0.0, 5.0, 15.0],
    )
    assert panel_res["ok"] is True
    assert panel_res["engineType"] == "panel_quant"
    assert panel_res["scenarioCount"] == 6
    p_base = next(s for s in panel_res["scenarios"] if s["isBaselineMatch"])
    assert abs(p_base["returnDeltaPct"]) < 1e-3
    p_lo = next(s for s in panel_res["scenarios"] if s["feeMultiplier"] == 1.0 and s["slippageBps"] == 0.0)
    p_hi = next(s for s in panel_res["scenarios"] if s["feeMultiplier"] == 2.0 and s["slippageBps"] == 15.0)
    assert p_hi["totalReturnPct"] < p_lo["totalReturnPct"]

    # 3. Bound guard: > 20 scenarios rejected
    with pytest.raises(ValueError, match="最多支持 20"):
        run_cost_sensitivity(
            ev_run,
            data_dir,
            fee_multipliers=[1, 2, 3, 4, 5],
            slippage_bps_list=[0, 5, 10, 15, 20],
        )
