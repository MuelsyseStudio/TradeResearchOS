"""Recompute strategy and execution state from time zero on three closed-bar prefixes."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
import importlib.util
import random
import threading

import numpy as np

from ..storage.snapshot_store import SnapshotDataStore, UncoveredDependencyError, execute, read, resolve_run_data_dir, verify_manifest_digest, verify_frozen_spec_integrity, read_frozen_spec
from .factor_engine import _load_market_panel, panel_options, portfolio_uses_pit

RTOL, ATOL = 1e-6, 1e-7
_rng_lock = threading.RLock()


@contextmanager
def seeded(seed):
    with _rng_lock:
        py, np_state = random.getstate(), np.random.get_state()
        try:
            random.seed(seed)
            np.random.seed(seed % (2**32))
            yield
        finally:
            random.setstate(py)
            np.random.set_state(np_state)


def differences(a, b):
    fields = []
    maximum = [0., 0.]
    def mismatch(path, absolute=0., relative=0.):
        if len(fields) < 100:
            fields.append(path)
        maximum[0] = max(maximum[0], float(absolute))
        maximum[1] = max(maximum[1], float(relative))
    def walk(x, y, path):
        if isinstance(x, dict) and isinstance(y, dict):
            for key in sorted(x.keys() | y.keys()):
                if key not in x or key not in y:
                    mismatch(path + "." + str(key))
                else:
                    walk(x[key], y[key], path + "." + str(key))
        elif isinstance(x, (list,tuple)) and isinstance(y, (list,tuple)):
            if len(x) != len(y):
                mismatch(path + ".length")
            for i,(u,v) in enumerate(zip(x,y)):
                walk(u,v,f"{path}[{i}]")
        elif isinstance(x, np.ndarray):
            if not isinstance(y,np.ndarray) or x.shape != y.shape:
                mismatch(path)
            elif not np.allclose(x,y,rtol=RTOL,atol=ATOL,equal_nan=True):
                bad = ~np.isclose(x,y,rtol=RTOL,atol=ATOL,equal_nan=True)
                u,v = x[bad].astype(float), y[bad].astype(float)
                delta = np.nan_to_num(abs(u-v), nan=0.)
                mismatch(path + str(np.flatnonzero(bad)[:10].tolist()), delta.max(), (delta/np.maximum(abs(u),ATOL)).max(initial=0))
        elif isinstance(x,(int,float)) and isinstance(y,(int,float)):
            if not np.isclose(x,y,rtol=RTOL,atol=ATOL,equal_nan=True):
                mismatch(path, abs(x-y), abs(x-y)/max(abs(x),ATOL))
        elif x != y:
            mismatch(path)
    walk(a,b,"state")
    return dict(divergentFields=fields, maxAbsDiff=maximum[0], maxRelDiff=maximum[1])


def _prefix(panel, cutoff):
    end = np.searchsorted(panel.dates, cutoff, side="right")
    def prefix(value):
        return None if value is None else value[:end]
    return replace(panel, dates=panel.dates[:end], fields={k:v[:end] for k,v in panel.fields.items()},
                   pit_industries=prefix(panel.pit_industries), sector_panel=prefix(panel.sector_panel), industry_panel=prefix(panel.industry_panel),
                   membership=prefix(panel.membership), valuation_only_dates=tuple(d for d in panel.valuation_only_dates if d <= cutoff))


def verify_lookahead(run_dir, data_dir=None, seed=42, cutoffs=None, *, frozen_digests=None, **expected_digests):
    run_dir = Path(run_dir)
    manifest, archived = read(run_dir / "data_manifest.json"), read(run_dir / "result.json")
    data_dir = resolve_run_data_dir(run_dir, data_dir)
    disk_spec = read_frozen_spec(run_dir)
    verify_frozen_spec_integrity(manifest, disk_spec, archived.get("meta"), frozen_digests, **expected_digests)
    verify_manifest_digest(manifest)
    spec = dict(disk_spec, dataDir=str(data_dir), seed=seed)
    # Pre-align only row-local raw inputs. Adjustments, PIT reports, and historical
    # membership must be reloaded from truncated relations for every prefix.
    simple_panel = (manifest["engineType"] == "panel_quant" and not manifest["scope"]["includePit"] and
                    not any(r["kind"] not in ("bars_minute","bars_daily","trade_calendar","security_meta")
                            for r in manifest["slices"]) and bool(spec.get("symbols")))
    cache = None if simple_panel else {}
    with SnapshotDataStore(data_dir, manifest, _verified=cache, verify_slices=True) as store:
        return _verify_cutoffs(store, cache, simple_panel, data_dir, spec, archived, seed, cutoffs)


def _verify_cutoffs(store, cache, simple_panel, data_dir, spec, archived, seed, cutoffs):
    manifest = store.manifest
    original_days = [r["date"] for r in archived["equityCurve"]]
    if cutoffs is None:
        if len(original_days) < 3:
            raise ValueError("至少需要三根有效行情才能进行三截点抽检")
        indices = [min(len(original_days)-3+i, max(i,round((len(original_days)-1)*q)))
                   for i,q in enumerate((.25,.55,.85))]
        cutoffs = [original_days[i] for i in indices]
    if len(cutoffs) != 3 or sorted(set(cutoffs)) != list(cutoffs) or not set(cutoffs).issubset(original_days):
        raise ValueError("三个截点必须为升序、互异、已收盘的回测时点")
    response = dict(ok=True, seed=seed, cutoffs=list(cutoffs), results=[], dataQualityFlags=archived["meta"].get("dataQualityFlags", []),
                    rtol=RTOL, atol=ATOL, dataDigest=manifest["dataDigest"])
    def run(store, cfg, panel=None):
        trace = []
        with seeded(seed):
            result = execute(cfg, store=store, trace=trace, panel=panel)["result"]
        flags = {f["code"]:f for f in response["dataQualityFlags"]}
        flags.update({f["code"]:f for f in result["meta"].get("dataQualityFlags", [])})
        response["dataQualityFlags"] = [flags[k] for k in sorted(flags)]
        return {k:result.get(k,[]) for k in ("trades","rejects","accountEvents","screenerHistory","holdingsHistory","equityCurve")} | {"execution":trace}
    try:
        panel = _load_market_panel(data_dir, panel_options(spec), include_pit=False, snapshot_store=store) if simple_panel else None
        full = run(store,spec,panel)
        repeat = differences(full,run(store,spec,panel))
        if repeat["divergentFields"]:
            return dict(response,status="non_deterministic_uncertain",baselineDiff=repeat)
        for cutoff in cutoffs:
            cfg = dict(spec,endDate=cutoff[:10],asOfDate=cutoff[:10])
            if simple_panel:
                current = run(store,cfg,_prefix(panel,cutoff))
            else:
                with SnapshotDataStore(data_dir, manifest, cutoff=cutoff, _verified=cache, verify_slices=True) as view:
                    current = run(view,cfg)
            expected = {k:[r for r in rows if r.get("date",r.get("dt","")) <= cutoff] for k,rows in full.items()}
            response["results"].append(dict(cutoff_dt=cutoff, **differences(expected,current)))
    except UncoveredDependencyError as err:
        return dict(response,status="uncovered_dependency",dependency=err.as_dict())
    status = "lookahead_detected" if any(r["divergentFields"] for r in response["results"]) else "clean_sampled"
    return dict(response,status=status)


def _load_perf_benchmark_module():
    bench_path = Path(__file__).resolve().parents[2] / "tests" / "perf_benchmark_5k.py"
    spec = importlib.util.spec_from_file_location("_perf_benchmark_5k", bench_path)
    if spec is None or spec.loader is None:
        raise ImportError(f"Unable to locate {bench_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def hardware_and_rss():
    return _load_perf_benchmark_module().hardware_and_rss()


def run_5k_15m_perf_benchmark(data_dir):
    return _load_perf_benchmark_module().run_5k_15m_perf_benchmark(data_dir)
