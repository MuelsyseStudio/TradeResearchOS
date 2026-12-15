"""Golden regression tests for Sharpe Rf=0, avgWin/avgLoss, warmup preloading, benchmark fallback, new templates, and doctor."""

from __future__ import annotations

import json
import math
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from quant_engine.core.broker import TradeFill
from quant_engine.core.engine import run_backtest_core, run_backtest_from_spec_file
from quant_engine.core.lookahead_verifier import verify_lookahead
from quant_engine.core.metrics import compute_performance_metrics
from quant_engine.diagnostics import main as doctor_main
from quant_engine.storage.duckdb_store import DuckDBStore

_TEMPLATES_DIR = Path(__file__).resolve().parents[1] / "quant_engine" / "templates"


def _make_trend_bars(start: str, periods: int, base: float = 100.0, drift: float = 0.0006, vol: float = 0.012, seed: int = 7) -> pd.DataFrame:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range(start, periods=periods)
    rets = rng.normal(drift, vol, size=periods)
    close = base * np.cumprod(1.0 + rets)
    open_px = np.concatenate([[base], close[:-1]])
    high = np.maximum(open_px, close) * 1.005
    low = np.minimum(open_px, close) * 0.995
    return pd.DataFrame({
        "trade_date": [d.strftime("%Y-%m-%d") for d in dates],
        "open": open_px,
        "high": high,
        "low": low,
        "close": close,
        "volume": np.full(periods, 1_000_000.0),
        "amount": close * 1_000_000.0,
    })


def _seed_symbol(store: DuckDBStore, symbol: str, market: str, df: pd.DataFrame) -> None:
    rows = [
        (symbol, market, row.trade_date, float(row.open), float(row.high), float(row.low),
         float(row.close), float(row.volume), float(row.amount), "fixture")
        for row in df.itertuples(index=False)
    ]
    store.conn.executemany(
        "INSERT INTO bars_daily (symbol, market, trade_date, open, high, low, close, volume, amount, source) "
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows,
    )


def test_metrics_default_rf_zero_and_avg_win_loss():
    dates = pd.bdate_range("2025-01-02", periods=10)
    # Idle cash for 8 days, small gain on day 5: with Rf=0 Sharpe must be > 0 (not double-penalized by 2% Rf)
    eq = [100_000.0] * 5 + [100_200.0] * 5
    curve = [{"date": d.strftime("%Y-%m-%d"), "equity": v} for d, v in zip(dates, eq)]
    trades = [
        TradeFill("A.US", "2025-01-03", "SELL", 105.0, 100, 10500.0, 5.0, 495.0, 4.95, "tp"),
        TradeFill("A.US", "2025-01-06", "SELL", 110.0, 100, 11000.0, 5.0, 995.0, 9.95, "tp"),
        TradeFill("A.US", "2025-01-08", "SELL", 95.0, 100, 9500.0, 5.0, -505.0, -5.05, "sl"),
    ]
    metrics, _ = compute_performance_metrics(curve, trades, [], 100_000.0, 15.0, 31_000.0)
    assert metrics["riskFreeRate"] == 0.0
    assert metrics["sharpeRatio"] > 0.0
    assert metrics["winRatePct"] == pytest.approx(66.67, abs=0.01)
    assert metrics["avgWin"] == pytest.approx(745.0, abs=0.01)
    assert metrics["avgLoss"] == pytest.approx(505.0, abs=0.01)
    assert metrics["avgWinPct"] == pytest.approx(7.45, abs=0.01)
    assert metrics["avgLossPct"] == pytest.approx(5.05, abs=0.01)
    # Explicit non-zero risk_free_rate remains supported
    metrics_rf2, _ = compute_performance_metrics(curve, trades, [], 100_000.0, 15.0, 31_000.0, risk_free_rate=0.02)
    assert metrics_rf2["riskFreeRate"] == 0.02
    assert metrics_rf2["sharpeRatio"] < metrics["sharpeRatio"]


def test_warmup_uses_pre_start_bars_without_skipping_eval_window():
    df = _make_trend_bars("2022-01-03", periods=300, seed=11)
    start_date = df.iloc[220]["trade_date"]
    end_date = df.iloc[260]["trade_date"]
    seen_dates: list[str] = []

    def on_bar(ctx, dt):
        seen_dates.append(dt)

    # 220 pre-start bars >= 200 warmup -> strategy must fire on day 1 of start_date
    out_preloaded = run_backtest_core(
        {"SPX.US": df}, ["SPX.US"], "US", start_date, end_date,
        lambda ctx: None, on_bar, warmup_period=200,
    )
    assert out_preloaded["warmupBarsPreloaded"] == 220
    assert out_preloaded["effectiveWarmupBarsSkipped"] == 0
    assert seen_dates[0] == start_date

    # Without pre-start bars, warmup_period=10 still skips the first 10 eval bars
    seen_no_pre: list[str] = []
    sliced = df.iloc[220:261].reset_index(drop=True)
    out_no_pre = run_backtest_core(
        {"SPX.US": sliced}, ["SPX.US"], "US", start_date, end_date,
        lambda ctx: None, lambda ctx, dt: seen_no_pre.append(dt), warmup_period=10,
    )
    assert out_no_pre["warmupBarsPreloaded"] == 0
    assert out_no_pre["effectiveWarmupBarsSkipped"] == 10
    assert seen_no_pre[0] == sliced.iloc[10]["trade_date"]


def test_missing_default_benchmark_falls_back_to_first_symbol_buy_and_hold(tmp_path):
    df = _make_trend_bars("2022-01-03", periods=320, seed=19)
    with DuckDBStore(tmp_path) as store:
        _seed_symbol(store, "SPX.US", "US", df)

    start_date = df.iloc[220]["trade_date"]
    end_date = df.iloc[-1]["trade_date"]
    spec_path = tmp_path / "spec.json"
    spec_path.write_text(json.dumps({
        "dataDir": str(tmp_path),
        "market": "US",
        "symbols": ["SPX.US"],
        "startDate": start_date,
        "endDate": end_date,
        "strategyMode": "python",
        "code": (_TEMPLATES_DIR / "trend_filter_200.py").read_text(encoding="utf-8"),
        "risk": {"maxPositionPct": 0.95, "maxTotalExposurePct": 0.95},
    }), encoding="utf-8")

    out_dir = tmp_path / "run_fallback"
    assert run_backtest_from_spec_file(str(spec_path), str(out_dir)) == 0
    res = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
    assert res["meta"]["benchmark"] == "SPX.US (买入持有)"
    assert "SPY.US" in (res["meta"].get("benchmarkFallbackReason") or "")
    assert res["metrics"]["benchmarkReturnPct"] is not None
    assert res["metrics"]["benchmarkCoverage"]["observed"] == len(res["equityCurve"])
    assert res["meta"]["warmupBarsPreloaded"] >= 200
    assert res["meta"]["effectiveWarmupBarsSkipped"] == 0


@pytest.mark.parametrize("tpl_file", ["rsi_rebound.py", "trend_filter_200.py", "vol_targeted_trend.py"])
def test_new_and_updated_templates_execute_and_pass_lookahead(tmp_path, tpl_file):
    df = _make_trend_bars("2021-01-04", periods=420, drift=0.0005, vol=0.015, seed=29)
    # Inject a drawdown leg in the middle so stop/trend exits exercise cleanly
    mid = df.index[280:315]
    df.loc[mid, "close"] = df.loc[mid, "close"] * np.linspace(1.0, 0.78, len(mid))
    df.loc[mid, "open"] = df.loc[mid, "close"] * 1.002
    df.loc[mid, "high"] = df.loc[mid, "close"] * 1.008
    df.loc[mid, "low"] = df.loc[mid, "close"] * 0.992

    with DuckDBStore(tmp_path) as store:
        _seed_symbol(store, "SPX.US", "US", df)

    spec_path = tmp_path / f"spec_{tpl_file}.json"
    spec_path.write_text(json.dumps({
        "dataDir": str(tmp_path),
        "market": "US",
        "symbols": ["SPX.US"],
        "benchmark": "SPX.US",
        "startDate": df.iloc[230]["trade_date"],
        "endDate": df.iloc[-1]["trade_date"],
        "strategyMode": "python",
        "code": (_TEMPLATES_DIR / tpl_file).read_text(encoding="utf-8"),
        "risk": {"maxPositionPct": 0.95, "maxTotalExposurePct": 0.95},
        "formalRun": True,
    }), encoding="utf-8")

    out_dir = tmp_path / f"out_{tpl_file}"
    assert run_backtest_from_spec_file(str(spec_path), str(out_dir)) == 0
    res = json.loads((out_dir / "result.json").read_text(encoding="utf-8"))
    assert res["metrics"]["riskFreeRate"] == 0.0
    assert "avgWin" in res["metrics"] and "avgLoss" in res["metrics"]
    assert len(res["trades"]) >= 2, f"{tpl_file} should execute entry and exit on trend+drawdown series"

    audit = verify_lookahead(out_dir, data_dir=tmp_path)
    assert audit["status"] == "clean_sampled", f"Lookahead verification failed for {tpl_file}: {audit}"
    assert all(not r.get("divergentFields") for r in audit["results"])


def test_doctor_reports_beautifulsoup4_and_lxml(tmp_path, capsys):
    rc = doctor_main(["--data-dir", str(tmp_path)])
    assert rc == 0
    payload = json.loads(capsys.readouterr().out)
    assert payload["ok"] is True
    assert payload["dependencies"]["beautifulsoup4"]["installed"] is True
    assert payload["dependencies"]["lxml"]["installed"] is True


def test_doctor_cli_survives_cp1252_stdout(tmp_path):
    """`python -m quant_engine doctor` must not crash on cp1252 Windows consoles with non-ASCII output."""
    pkg_root = Path(__file__).resolve().parents[1]
    data_dir = tmp_path / "投研数据"
    env = {**os.environ, "PYTHONIOENCODING": "cp1252", "PYTHONUTF8": "0"}
    prev_py = env.get("PYTHONPATH", "")
    env["PYTHONPATH"] = f"{pkg_root}{os.pathsep}{prev_py}" if prev_py else str(pkg_root)
    proc = subprocess.run(
        [sys.executable, "-m", "quant_engine", "doctor", "--data-dir", str(data_dir)],
        cwd=str(pkg_root),
        env=env,
        capture_output=True,
        check=False,
    )
    assert proc.returncode == 0, f"stderr={proc.stderr.decode('utf-8', 'replace')}"
    payload = json.loads(proc.stdout.decode("utf-8"))
    assert payload["ok"] is True
    assert Path(payload["dataDir"]).name == "投研数据"
