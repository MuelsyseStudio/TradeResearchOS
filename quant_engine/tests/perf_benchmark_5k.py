"""5,000-symbol 15m performance & RSS benchmark helper (extracted from core/lookahead_verifier.py)."""
from __future__ import annotations

from contextlib import ExitStack, redirect_stdout
from io import StringIO
from pathlib import Path
import ctypes
import os
import platform
import time

from quant_engine.core.engine import _run_backtest_spec
from quant_engine.core.lookahead_verifier import verify_lookahead
from quant_engine.storage.duckdb_store import DuckDBStore
from quant_engine.storage.snapshot_store import read


def hardware_and_rss():
    if os.name == "nt":
        from ctypes import wintypes

        class Memory(ctypes.Structure):
            _fields_ = [("cb", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
                (k, ctypes.c_size_t)
                for k in ("peak", "working", "peakPaged", "paged", "peakNonpaged", "nonpaged", "pagefile", "peakPagefile")
            ]

        class SystemMemory(ctypes.Structure):
            _fields_ = [("length", wintypes.DWORD), ("load", wintypes.DWORD)] + [
                (k, ctypes.c_uint64)
                for k in ("physical", "available", "pagefile", "availablePage", "virtual", "availableVirtual", "ext")
            ]

        m, s = Memory(), SystemMemory()
        m.cb, s.length = ctypes.sizeof(m), ctypes.sizeof(s)
        if not ctypes.windll.psapi.GetProcessMemoryInfo(wintypes.HANDLE(-1), ctypes.byref(m), m.cb) or not ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s)):
            raise ctypes.WinError()
        peak, ram = m.peak, s.physical
    else:
        import resource

        peak = resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (1 if platform.system() == "Darwin" else 1024)
        ram = os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES")
    processor = platform.processor() or platform.machine()
    if os.name == "nt":
        import winreg

        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as cpu:
            processor = winreg.QueryValueEx(cpu, "ProcessorNameString")[0].strip()
    return dict(
        platform=platform.platform(),
        processor=processor,
        cpuCount=os.cpu_count(),
        totalRamGiB=round(ram / 2**30, 2),
    ), peak


def run_5k_15m_perf_benchmark(data_dir):
    data_dir = Path(data_dir)
    if (data_dir / "duckdb").exists():
        raise ValueError("基准测试需要新的专用目录")
    days = ["2024-04-08", "2024-04-09", "2024-04-10", "2024-04-11", "2024-04-12"]
    with DuckDBStore(data_dir) as store:
        store.upsert_calendar("CN", days)
        store.conn.execute(
            """INSERT INTO bars_minute
            SELECT (600000+s)::VARCHAR || '.SH', 'CN', '15m',
                   d::DATE + INTERVAL '9 hours 45 minutes' + (i + CASE WHEN i>=8 THEN 6 ELSE 0 END)*INTERVAL '15 minutes',
                   p,p+.05,p-.05,p,100000,100000*p,'fixture'
            FROM range(5000) sy(s), unnest(?::VARCHAR[]) dates(d), range(16) bars(i),
            LATERAL (SELECT 10+s%50*.1+(i+day(d::DATE)*16)*.001*(1+s%7) AS p)""",
            [days],
        )
    spec = dict(
        universeMode="panel_quant",
        symbols=[f"{s}.SH" for s in range(600000, 605000)],
        market="CN",
        freq="15m",
        startDate=days[0],
        endDate=days[-1],
        dataDir=str(data_dir),
        benchmark="",
        adjust="none",
        factorWeights={"mom_5d": 1},
        excludeSt=False,
        buyTopN=5,
    )
    fixed = [days[1] + " 10:45:00", days[2] + " 14:00:00", days[4] + " 10:30:00"]
    report = dict(
        cutoffs=fixed,
        symbols=5000,
        bars=400000,
        concurrency=1,
        cacheBasis="new CAS pool / existing CAS pool; OS page cache unmanaged",
    )
    for label in ("cold", "warm"):
        out = data_dir / "runs" / label
        out.mkdir(parents=True)
        start = time.perf_counter()
        with ExitStack() as stack, redirect_stdout(StringIO()):
            _run_backtest_spec(dict(spec, runId=label), out, stack)
        main = time.perf_counter() - start
        baseline = read(out / "result.json")
        if (
            len(baseline["equityCurve"]) != 80
            or not baseline["trades"]
            or baseline["meta"]["marketDataCoverage"]["symbolsWithPrices"] != 5000
        ):
            raise AssertionError("Benchmark did not exercise the complete execution panel")
        report["tradeCount"] = len(baseline["trades"])
        report["equityPoints"] = len(baseline["equityCurve"])
        del baseline
        start = time.perf_counter()
        result = verify_lookahead(out, data_dir, cutoffs=fixed)
        elapsed = time.perf_counter() - start
        report[label] = dict(mainSec=main, lookaheadSec=elapsed, ratio=elapsed / main, status=result["status"])
        report["dataDigest"] = result["dataDigest"]
        if result["status"] != "clean_sampled":
            raise AssertionError(result)
    hw, peak = hardware_and_rss()
    return dict(report, hardware=hw, peakRssBytes=peak, peakRssMiB=peak / 2**20)
