"""Shared-memory CPU multi-process pool for Walk-Forward (WFO) & parameter grid sweeps.

Packs heavy float64/bool/encoded-string NumPy matrices of `MarketPanel` and candidate
score panels into a single OS `SharedMemory` segment so worker processes on Windows
(spawn) attach zero-copy read-only views instead of pickling gigabytes across pipes.

Key optimizations:
- Uses ONE single `SharedPanelBundle` + ONE single `ProcessPoolExecutor` across both
  WFO training folds and ex-post cross-fold evaluations (avoids paying Windows `spawn`
  overhead twice).
- Deduplicates identical string panels (`sector_panel`, `industry_panel`, `pit_industries`)
  and uses vectorized `pd.factorize` encoding instead of Python cell loops.
- Optionally keeps the worker pool warm inside `worker-daemon` (`SRW_PERSISTENT_MP_POOL=1`)
  so repeated WFO runs pay zero process spawn overhead.
"""

from __future__ import annotations

import atexit
import os
import pickle
import time
from concurrent.futures import ProcessPoolExecutor, as_completed
from multiprocessing import shared_memory
from typing import Any, Callable

import numpy as np
import pandas as pd

# Worker-process globals
_WORKER_STATE: dict[str, Any] = {}

# Optional persistent pool (only active when SRW_PERSISTENT_MP_POOL=1 inside worker-daemon)
_PERSISTENT_POOL: ProcessPoolExecutor | None = None
_PERSISTENT_POOL_WORKERS: int = 0


def shutdown_persistent_pool() -> None:
    global _PERSISTENT_POOL, _PERSISTENT_POOL_WORKERS
    if _PERSISTENT_POOL is not None:
        try:
            _PERSISTENT_POOL.shutdown(wait=True, cancel_futures=True)
        except Exception:
            pass
        _PERSISTENT_POOL = None
        _PERSISTENT_POOL_WORKERS = 0


atexit.register(shutdown_persistent_pool)


def _align_offset(offset: int, align: int = 8) -> int:
    rem = offset % align
    return offset if rem == 0 else offset + (align - rem)


def _encode_str_panel(arr: np.ndarray | None) -> tuple[list[Any], np.ndarray] | None:
    if arr is None:
        return None
    flat = np.asarray(arr, dtype=object).ravel()
    codes, uniques = pd.factorize(flat, sort=False)
    # Map -1 (None/NaN) to index len(uniques)
    u_list = list(uniques)
    idx = codes.astype(np.int32, copy=True)
    if (idx < 0).any():
        none_id = len(u_list)
        u_list.append(None)
        idx[idx < 0] = none_id
    return u_list, idx.reshape(arr.shape)


def _decode_str_panel(uniques: list[Any], idx: np.ndarray) -> np.ndarray:
    lut = np.empty(len(uniques), dtype=object)
    for i, val in enumerate(uniques):
        lut[i] = val
    return lut[idx]


def _detach_worker_shm() -> None:
    old_shm = _WORKER_STATE.get("shm")
    if old_shm is not None:
        try:
            old_shm.close()
        except Exception:
            pass
    _WORKER_STATE.clear()


def _init_persistent_worker() -> None:
    os.environ["SRW_ACCEL_MODE"] = "cpu"
    os.environ["SRW_ACCEL_WORKERS"] = "1"
    os.environ["SRW_PERSISTENT_MP_POOL"] = "0"


def _ensure_worker_panel(descriptor: dict[str, Any], base_cfg: dict[str, Any], settings: dict[str, Any]) -> None:
    """Attach (or reuse) shared memory panel in the current worker process."""
    shm_name = descriptor["shm_name"]
    if _WORKER_STATE.get("shm_name") == shm_name:
        _WORKER_STATE["cfg"] = base_cfg
        _WORKER_STATE["settings"] = settings
        return

    _detach_worker_shm()
    os.environ["SRW_ACCEL_MODE"] = "cpu"
    os.environ["SRW_ACCEL_WORKERS"] = "1"
    from .factor_engine import MarketPanel

    shm = shared_memory.SharedMemory(name=shm_name, create=False)
    layout = descriptor["layout"]

    def _view(key: str) -> np.ndarray:
        off, shape, dtype_str = layout[key]
        arr = np.ndarray(shape, dtype=np.dtype(dtype_str), buffer=shm.buf, offset=off)
        arr.flags.writeable = False
        return arr

    fields = {name: _view(f"field:{name}") for name in descriptor["field_names"]}
    membership = _view("membership") if "membership" in layout else None
    investable = _view("investable")

    decoded_str: dict[str, np.ndarray] = {}
    str_panels: dict[str, np.ndarray | None] = {}
    for attr in ("sector_panel", "industry_panel", "pit_industries"):
        alias = descriptor["str_aliases"].get(attr)
        if alias is None:
            str_panels[attr] = None
        else:
            if alias not in decoded_str:
                decoded_str[alias] = _decode_str_panel(
                    descriptor["encoded_str_meta"][alias], _view(f"str:{alias}")
                )
            str_panels[attr] = decoded_str[alias]

    mf = descriptor["meta_fields"]
    panel = MarketPanel(
        dates=mf["dates"],
        symbols=mf["symbols"],
        market=mf["market"],
        fields=fields,
        metadata=mf["metadata"],
        investable=investable,
        benchmark=mf["benchmark"],
        defensive=mf["defensive"],
        universe_id=mf["universe_id"],
        fundamentals_attached=mf["fundamentals_attached"],
        sources=mf["sources"],
        industry_panel=str_panels["industry_panel"],
        membership=membership,
        membership_mode=mf["membership_mode"],
        membership_start=mf["membership_start"],
        valuation_only_dates=mf["valuation_only_dates"],
        sector_panel=str_panels["sector_panel"],
        data_quality_flags=mf["data_quality_flags"],
        pit_industries=str_panels["pit_industries"],
        industry_pit_coverage=mf["industry_pit_coverage"],
    )
    scores = [_view(f"score:{k}") for k in range(descriptor["num_scores"])]
    _WORKER_STATE.update(
        shm_name=shm_name, shm=shm, panel=panel, scores=scores, cfg=base_cfg, settings=settings
    )


def _release_worker_shm(_unused: int = 0) -> bool:
    _detach_worker_shm()
    return True


class SharedPanelBundle:
    """Context manager holding a single SharedMemory segment backing a MarketPanel + score list."""

    def __init__(self, panel: Any, scored_matrices: list[np.ndarray]) -> None:
        self.panel = panel
        self.scored_matrices = scored_matrices
        self.shm: shared_memory.SharedMemory | None = None
        self.descriptor: dict[str, Any] = {}

    def __enter__(self) -> dict[str, Any]:
        arrays_to_pack: list[tuple[str, np.ndarray]] = []
        for name, mat in self.panel.fields.items():
            arrays_to_pack.append((f"field:{name}", np.ascontiguousarray(mat)))
        if self.panel.membership is not None:
            arrays_to_pack.append(("membership", np.ascontiguousarray(self.panel.membership)))
        arrays_to_pack.append(("investable", np.ascontiguousarray(self.panel.investable)))

        encoded_str_meta: dict[str, list[Any]] = {}
        str_aliases: dict[str, str | None] = {}
        seen_panels: list[tuple[str, np.ndarray]] = []
        for attr in ("sector_panel", "industry_panel", "pit_industries"):
            val = getattr(self.panel, attr, None)
            if val is None:
                str_aliases[attr] = None
                continue
            matched = None
            for prev_attr, prev_arr in seen_panels:
                if val is prev_arr or (val.shape == prev_arr.shape and np.array_equal(val, prev_arr)):
                    matched = prev_attr
                    break
            if matched is not None:
                str_aliases[attr] = matched
            else:
                enc = _encode_str_panel(val)
                if enc is not None:
                    uniques, idx_arr = enc
                    encoded_str_meta[attr] = uniques
                    arrays_to_pack.append((f"str:{attr}", np.ascontiguousarray(idx_arr)))
                    str_aliases[attr] = attr
                    seen_panels.append((attr, val))
                else:
                    str_aliases[attr] = None

        for k, sc in enumerate(self.scored_matrices):
            arrays_to_pack.append((f"score:{k}", np.ascontiguousarray(sc, dtype=np.float64)))

        layout: dict[str, tuple[int, tuple[int, ...], str]] = {}
        total_bytes = 0
        for key, arr in arrays_to_pack:
            total_bytes = _align_offset(total_bytes, 8)
            layout[key] = (total_bytes, arr.shape, arr.dtype.str)
            total_bytes += arr.nbytes

        total_bytes = max(total_bytes, 64)
        self.shm = shared_memory.SharedMemory(create=True, size=total_bytes)
        buf = self.shm.buf
        for key, arr in arrays_to_pack:
            off, _, _ = layout[key]
            raw = arr.view(np.uint8).ravel()
            buf[off : off + raw.nbytes] = raw

        self.descriptor = {
            "shm_name": self.shm.name,
            "layout": layout,
            "encoded_str_meta": encoded_str_meta,
            "str_aliases": str_aliases,
            "field_names": list(self.panel.fields.keys()),
            "num_scores": len(self.scored_matrices),
            "meta_fields": {
                "dates": list(self.panel.dates),
                "symbols": list(self.panel.symbols),
                "market": self.panel.market,
                "metadata": self.panel.metadata,
                "benchmark": self.panel.benchmark,
                "defensive": self.panel.defensive,
                "universe_id": self.panel.universe_id,
                "fundamentals_attached": self.panel.fundamentals_attached,
                "sources": self.panel.sources,
                "membership_mode": self.panel.membership_mode,
                "membership_start": self.panel.membership_start,
                "valuation_only_dates": self.panel.valuation_only_dates,
                "data_quality_flags": self.panel.data_quality_flags,
                "industry_pit_coverage": self.panel.industry_pit_coverage,
            },
        }
        return self.descriptor

    def __exit__(self, exc_type, exc, tb) -> None:
        if self.shm is not None:
            try:
                self.shm.close()
            except Exception:
                pass
            try:
                self.shm.unlink()
            except Exception:
                pass
            self.shm = None


def choose_wfo_workers(resolved_workers: int, total_tasks: int, n_stocks: int) -> int:
    """Size worker pool sensibly on Windows spawn so process startup never outweighs compute."""
    if resolved_workers <= 1 or total_tasks < 6:
        return 1
    if os.environ.get("SRW_PERSISTENT_MP_POOL") == "1":
        return max(1, min(resolved_workers, total_tasks))
    if os.name == "nt":
        # Empirical heuristic: each spawned Windows Python worker costs ~0.35s startup.
        # Cap workers for modest workloads so startup stays well below parallel compute savings.
        est_work = total_tasks * max(1.0, n_stocks / 200.0)
        if est_work < 60:
            cap = min(resolved_workers, 4)
        elif est_work < 250:
            cap = min(resolved_workers, 6)
        elif est_work < 600:
            cap = min(resolved_workers, 8)
        else:
            cap = resolved_workers
        return max(2, min(cap, total_tasks))
    return max(1, min(resolved_workers, total_tasks))


class WfoPoolSession:
    """Manages ONE ProcessPoolExecutor + SharedPanelBundle for an entire WFO run."""

    def __init__(
        self,
        panel: Any,
        scored_matrices: list[np.ndarray],
        base_cfg: dict[str, Any],
        settings: dict[str, Any],
        max_workers: int,
    ) -> None:
        self.bundle = SharedPanelBundle(panel, scored_matrices)
        self.base_cfg = base_cfg
        self.settings = settings
        self.max_workers = max(1, int(max_workers))
        self.descriptor: dict[str, Any] = {}
        self.pool: ProcessPoolExecutor | None = None
        self._owns_pool = True

    def __enter__(self) -> "WfoPoolSession":
        global _PERSISTENT_POOL, _PERSISTENT_POOL_WORKERS
        self.descriptor = self.bundle.__enter__()
        use_persistent = os.environ.get("SRW_PERSISTENT_MP_POOL") == "1"
        if use_persistent:
            if _PERSISTENT_POOL is None or _PERSISTENT_POOL_WORKERS < self.max_workers:
                shutdown_persistent_pool()
                _PERSISTENT_POOL = ProcessPoolExecutor(
                    max_workers=self.max_workers, initializer=_init_persistent_worker
                )
                _PERSISTENT_POOL_WORKERS = self.max_workers
            self.pool = _PERSISTENT_POOL
            self._owns_pool = False
        else:
            self.pool = ProcessPoolExecutor(
                max_workers=self.max_workers,
                initializer=_ensure_worker_panel,
                initargs=(self.descriptor, self.base_cfg, self.settings),
            )
            self._owns_pool = True
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        try:
            if self.pool is not None:
                if self._owns_pool:
                    self.pool.shutdown(wait=True)
                else:
                    # Detach worker views before unlinking SharedMemory on Windows
                    try:
                        futs = [self.pool.submit(_release_worker_shm, i) for i in range(_PERSISTENT_POOL_WORKERS)]
                        for f in futs:
                            f.result(timeout=5)
                    except Exception:
                        pass
        finally:
            self.pool = None
            self.bundle.__exit__(exc_type, exc, tb)


def _eval_wfo_train_chunk(
    args: tuple[
        dict[str, Any] | None,
        dict[str, Any] | None,
        dict[str, Any] | None,
        list[tuple[int, int, dict[str, Any], int, int, str, str, str, int, float | None]],
    ]
):
    """Evaluate a chunk of (fold, candidate) training backtests inside one worker call."""
    from .analytics_pro import _passes_result_filter, compute_factor_ic_and_quantiles
    from .panel_backtest import rebalance_indices, run_panel_backtest

    descriptor, base_cfg, settings_in, chunk = args
    if descriptor is not None:
        _ensure_worker_panel(descriptor, base_cfg, settings_in)

    panel = _WORKER_STATE["panel"]
    cfg = _WORKER_STATE["cfg"]
    settings = _WORKER_STATE["settings"]
    all_scores = _WORKER_STATE["scores"]
    out_rows = []
    for fold_idx, cand_idx, candidate, train_start, train_end, start_d, end_d, objective, min_trades, max_dd_pct in chunk:
        scores = all_scores[cand_idx]
        train_spec = {**cfg, **candidate, "startDate": start_d, "endDate": end_d}
        train = run_panel_backtest(panel, train_spec, scores=scores, metrics_only=True)
        sharpe = train["metrics"].get("sharpeRatio")
        criterion = sharpe
        if objective != "sharpe":
            sl = slice(train_start, train_end + 1)
            train_dates = panel.dates[sl]
            prices = panel.fields.get("signal_close", panel["close"])
            ic = compute_factor_ic_and_quantiles(
                scores[sl],
                prices[sl],
                train_dates,
                int(settings.get("forwardDays", 5)),
                signal_indices=rebalance_indices(train_dates, train_spec),
            )
            criterion = ic["icir" if objective == "icir" else "rankIcir"]
        passed, reject_reason = _passes_result_filter(
            train,
            min_trades=min_trades,
            max_drawdown_pct=max_dd_pct,
            result_filter=None,
        )
        out_rows.append((
            fold_idx,
            cand_idx,
            {
                "config": candidate,
                "objectiveValue": criterion if criterion is not None and np.isfinite(criterion) else None,
                "trainSharpe": sharpe if sharpe is not None and np.isfinite(sharpe) else None,
                "tradeCount": int(train["metrics"].get("tradeCount") if train["metrics"].get("tradeCount") is not None else len(train.get("trades") or [])),
                "passedFilter": passed,
                "filterReason": reject_reason,
            },
        ))
    return out_rows


def _eval_wfo_window_chunk(
    args: tuple[
        dict[str, Any] | None,
        dict[str, Any] | None,
        dict[str, Any] | None,
        list[tuple[int, dict[str, Any], str, str]],
    ]
):
    """Evaluate a chunk of test/comparison window backtests inside one worker call."""
    from .panel_backtest import run_panel_backtest

    descriptor, base_cfg, settings_in, chunk = args
    if descriptor is not None:
        _ensure_worker_panel(descriptor, base_cfg, settings_in)

    panel = _WORKER_STATE["panel"]
    cfg = _WORKER_STATE["cfg"]
    all_scores = _WORKER_STATE["scores"]
    results = []
    for cand_idx, candidate, first, last in chunk:
        scores = all_scores[cand_idx] if cand_idx >= 0 else None
        spec = {**cfg, **candidate, "startDate": first, "endDate": last}
        run = run_panel_backtest(panel, spec, scores=scores)
        results.append((
            cand_idx,
            first,
            last,
            {
                "equityCurve": run["equityCurve"],
                "holdingsHistory": run["holdingsHistory"],
                "trades": run["trades"],
                "metrics": run["metrics"],
                "proMetrics": run["proMetrics"],
                "retriedFillsCount": run["retriedFillsCount"],
                "expiredRetryCount": run["expiredRetryCount"],
            },
        ))
    return results


def _eval_grid_trial(task: tuple[int, Callable, dict[str, Any], int]):
    idx, evaluator, params, warmup = task
    started = time.monotonic()
    out = evaluator(params, warmup)
    elapsed = time.monotonic() - started
    return idx, out, elapsed


def is_picklable(obj: Any) -> bool:
    try:
        pickle.dumps(obj)
        return True
    except Exception:
        return False


def run_grid_tasks_parallel(
    evaluator: Callable[[dict[str, Any], int], dict[str, Any]],
    tasks: list[tuple[int, dict[str, Any], int]],
    workers: int,
    *,
    total_timeout_sec: float = 0.0,
    started_run: float = 0.0,
) -> dict[int, tuple[dict[str, Any], float]]:
    """Evaluate picklable grid-search tasks across CPU processes; returns {idx: (out, elapsed)}."""
    results: dict[int, tuple[dict[str, Any], float]] = {}
    if not tasks:
        return results
    max_workers = max(1, min(int(workers), len(tasks)))
    with ProcessPoolExecutor(max_workers=max_workers) as pool:
        futures = {
            pool.submit(_eval_grid_trial, (idx, evaluator, params, warmup)): idx
            for idx, params, warmup in tasks
        }
        for fut in as_completed(futures):
            if total_timeout_sec > 0 and (time.monotonic() - started_run) >= total_timeout_sec:
                for pending in futures:
                    pending.cancel()
                break
            idx, out, elapsed = fut.result()
            results[idx] = (out, elapsed)
    return results
