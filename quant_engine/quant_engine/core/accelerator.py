"""Adaptive CPU (Numba JIT + multi-process) & GPU (CUDA) acceleration engine.

Design invariants:
1. Zero hard runtime dependency on optional packages (`numba`, `torch`, `cupy`).
   Distributed builds without a GPU or optional libraries degrade seamlessly to NumPy.
2. Strict numerical equivalence (`atol <= 1e-11`) with pure-NumPy reference paths.
3. Automatic workload-aware routing in `auto` mode:
   - Small/medium matrices & sequential stateful loops -> CPU + Numba JIT (avoids PCIe transfer tax)
   - Large cross-sectional panels, batched OLS neutralization & batch sweeps -> GPU CUDA when available
   - Multi-fold Walk-Forward & Grid Search -> CPU multi-process pool with shared memory
4. Explicit user overrides via environment variables (or per-call config):
   - `SRW_ACCEL_MODE`: auto | cpu | gpu | off
   - `SRW_ACCEL_WORKERS`: 0 (auto) or 1..32
   - `SRW_ACCEL_NUMBA`: 1 | 0
   - `SRW_ACCEL_WORKER_CACHE`: 1 | 0
   - `SRW_ACCEL_GPU_THRESHOLD`: 0 (auto) or custom cell threshold
"""

from __future__ import annotations

import contextlib
import contextvars
import ctypes
import importlib.metadata
import importlib.util
import os
import platform
import subprocess
import threading
import time
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

# ---------------------------------------------------------------------------
# Lazy optional imports & hardware probe cache
# ---------------------------------------------------------------------------

_NUMBA_CHECKED = False
_NUMBA_MODULE = None
_NUMBA_VERSION: str | None = None

_TORCH_CHECKED = False
_TORCH_MODULE = None
_GPU_INFO_CACHE: dict[str, Any] | None = None
_GPU_FAST_CACHE: dict[str, Any] | None = None
_HW_CAPABILITIES_CACHE: dict[str, Any] | None = None

# Empirically calibrated crossover points (Ryzen 9 9950X3D Numba vs RTX 5090 D v2 CUDA):
# Below these cell counts, CPU multi-core Numba beats GPU due to PCIe host<->device transfer overhead.
_DEFAULT_GPU_PANEL_CELLS = 2_000_000
_DEFAULT_GPU_OLS_CELLS = 5_000_000
_DEFAULT_GPU_SWEEP_CELLS = 2_000_000
_FORCE_GPU_MIN_CELLS = 4_096

_TELEMETRY_VAR: contextvars.ContextVar[list[dict[str, Any]] | None] = contextvars.ContextVar(
    "srw_accel_telemetry", default=None
)


def _load_numba():
    global _NUMBA_CHECKED, _NUMBA_MODULE, _NUMBA_VERSION
    if not _NUMBA_CHECKED:
        _NUMBA_CHECKED = True
        try:
            import numba  # type: ignore

            _NUMBA_MODULE = numba
            _NUMBA_VERSION = getattr(numba, "__version__", None) or importlib.metadata.version("numba")
        except Exception:
            _NUMBA_MODULE = None
            _NUMBA_VERSION = None
    return _NUMBA_MODULE


def _load_torch():
    global _TORCH_CHECKED, _TORCH_MODULE
    if not _TORCH_CHECKED:
        _TORCH_CHECKED = True
        try:
            import torch  # type: ignore

            _TORCH_MODULE = torch
        except Exception:
            _TORCH_MODULE = None
    return _TORCH_MODULE


def _detect_ram_gb() -> float | None:
    try:
        if os.name == "nt":
            class _MEMORYSTATUSEX(ctypes.Structure):
                _fields_ = [
                    ("dwLength", ctypes.c_ulong),
                    ("dwMemoryLoad", ctypes.c_ulong),
                    ("ullTotalPhys", ctypes.c_ulonglong),
                    ("ullAvailPhys", ctypes.c_ulonglong),
                    ("ullTotalPageFile", ctypes.c_ulonglong),
                    ("ullAvailPageFile", ctypes.c_ulonglong),
                    ("ullTotalVirtual", ctypes.c_ulonglong),
                    ("ullAvailVirtual", ctypes.c_ulonglong),
                    ("ullAvailExtendedVirtual", ctypes.c_ulonglong),
                ]

            stat = _MEMORYSTATUSEX()
            stat.dwLength = ctypes.sizeof(_MEMORYSTATUSEX)
            if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(stat)):
                return round(stat.ullTotalPhys / (1024 ** 3), 2)
        else:
            if hasattr(os, "sysconf"):
                pages = os.sysconf("SC_PHYS_PAGES")
                page_size = os.sysconf("SC_PAGE_SIZE")
                if pages > 0 and page_size > 0:
                    return round((pages * page_size) / (1024 ** 3), 2)
    except Exception:
        return None
    return None


def _detect_physical_cores(logical: int) -> int:
    if logical <= 2:
        return max(1, logical)
    # Heuristic safe & instant without spawning subprocesses (e.g. 32 logical -> 16 physical)
    try:
        if os.name == "nt":
            # Query logical processor information only via fast heuristic or os.cpu_count
            # Most modern x86-64 desktop/server CPUs with >=8 logical threads use 2x SMT.
            if logical >= 8 and logical % 2 == 0:
                return logical // 2
    except Exception:
        pass
    return max(1, logical // 2 if logical >= 4 else logical)


def _pkg_installed_version(name: str) -> tuple[bool, str | None]:
    try:
        if importlib.util.find_spec(name) is None:
            return False, None
        try:
            return True, importlib.metadata.version(name)
        except importlib.metadata.PackageNotFoundError:
            return True, "installed"
    except Exception:
        return False, None


def _probe_nvidia_smi_fast() -> dict[str, Any] | None:
    try:
        res = subprocess.run(
            ["nvidia-smi", "--query-gpu=name,memory.total,compute_cap", "--format=csv,noheader,nounits"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=2.5,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if res.returncode != 0 or not res.stdout.strip():
            return None
        first_line = res.stdout.strip().splitlines()[0]
        parts = [p.strip() for p in first_line.split(",")]
        if len(parts) < 2:
            return None
        name = parts[0]
        vram_mb = float(parts[1]) if parts[1] else 0.0
        cap = parts[2] if len(parts) >= 3 and parts[2] else None
        sm_arch = f"sm_{cap.replace('.', '')}" if cap and "." in cap else None
        return {
            "deviceName": name,
            "vramGb": round(vram_mb / 1024.0, 2) if vram_mb > 0 else None,
            "computeCapability": cap,
            "smArch": sm_arch,
        }
    except Exception:
        return None


def probe_gpu(force_refresh: bool = False, *, fast_only: bool = False) -> dict[str, Any]:
    global _GPU_INFO_CACHE, _GPU_FAST_CACHE
    if _GPU_INFO_CACHE is not None and not force_refresh:
        return dict(_GPU_INFO_CACHE)
    if fast_only and _GPU_FAST_CACHE is not None and not force_refresh:
        return dict(_GPU_FAST_CACHE)

    info: dict[str, Any] = {
        "available": False,
        "backend": "none",
        "deviceName": None,
        "vramGb": None,
        "cudaVersion": None,
        "torchVersion": None,
        "computeCapability": None,
        "smArch": None,
        "error": None,
    }

    if fast_only:
        torch_ok, torch_ver = _pkg_installed_version("torch")
        info["torchVersion"] = torch_ver
        if torch_ok and torch_ver and "+cu" in torch_ver:
            cu_part = torch_ver.split("+cu", 1)[1]
            if len(cu_part) >= 3 and cu_part[:3].isdigit():
                info["cudaVersion"] = f"{cu_part[:-1]}.{cu_part[-1]}"
            smi = _probe_nvidia_smi_fast()
            if smi is not None:
                info.update(available=True, backend="pytorch_cuda", **smi)
        _GPU_FAST_CACHE = dict(info)
        return info

    torch = _load_torch()
    if torch is not None:
        info["torchVersion"] = getattr(torch, "__version__", None)
        info["cudaVersion"] = getattr(getattr(torch, "version", None), "cuda", None)
        try:
            if torch.cuda.is_available() and torch.cuda.device_count() > 0:
                props = torch.cuda.get_device_properties(0)
                cap = torch.cuda.get_device_capability(0)
                info.update(
                    available=True,
                    backend="pytorch_cuda",
                    deviceName=str(props.name),
                    vramGb=round(props.total_memory / (1024 ** 3), 2),
                    computeCapability=f"{cap[0]}.{cap[1]}",
                    smArch=f"sm_{cap[0]}{cap[1]}",
                )
        except Exception as exc:
            info["error"] = str(exc)[:240]

    _GPU_INFO_CACHE = dict(info)
    _GPU_FAST_CACHE = dict(info)
    return info


@dataclass(frozen=True)
class AccelConfig:
    mode: str = "auto"  # auto | cpu | gpu | off
    workers: int = 0  # 0 = auto
    numba_enabled: bool = True
    worker_cache_enabled: bool = True
    gpu_cell_threshold: int = 0  # 0 = auto

    def resolved_workers(self) -> int:
        import multiprocessing

        if multiprocessing.current_process().name != "MainProcess":
            return 1
        logical = os.cpu_count() or 1
        physical = _detect_physical_cores(logical)
        if self.mode == "off":
            return 1
        if self.workers and self.workers > 0:
            return max(1, min(int(self.workers), max(logical, 1)))
        # Leave headroom for OS/UI/DuckDB while saturating high-core CPUs (e.g. 16C -> 12 workers)
        if physical >= 12:
            return min(16, max(8, physical - 4))
        if physical >= 6:
            return max(2, physical - 2)
        return max(1, physical)

    def use_numba(self) -> bool:
        return self.mode != "off" and self.numba_enabled and (_load_numba() is not None)

    def should_use_gpu(self, workload: str, cells: int, *, cols: int = 0) -> tuple[bool, str]:
        if self.mode in ("off", "cpu"):
            return False, f"mode={self.mode}"
        # Fast check first so small workloads never trigger a 1.4s+ lazy `import torch`!
        if self.mode == "auto":
            # On consumer GPUs (e.g. RTX 5090 D v2), FP64 throughput is 1/64 of FP32 and single-pass
            # ops pay PCIe round-trip overhead; L3-cache-resident CPU Numba beats GPU unless user
            # explicitly sets SRW_ACCEL_GPU_THRESHOLD or forces SRW_ACCEL_MODE=gpu.
            if (
                self.gpu_cell_threshold == 0
                and workload in ("mad_winsorize", "standardize_zscore", "standardize_rank", "neutralize")
                and self.use_numba()
            ):
                return False, "auto_cpu_l3_numba_fp64"
            if self.gpu_cell_threshold > 0:
                threshold = self.gpu_cell_threshold
            elif workload == "neutralize":
                threshold = _DEFAULT_GPU_OLS_CELLS
            elif workload in ("batch_sweep", "batch_sweep_fp32", "factor_ic_batch"):
                threshold = _DEFAULT_GPU_SWEEP_CELLS
            else:
                threshold = _DEFAULT_GPU_PANEL_CELLS
            if cells < threshold or (cols != 0 and cols < 64):
                return False, f"auto_cpu_below_threshold(cells={cells}<{threshold})"
            gpu = probe_gpu()
            if not gpu["available"]:
                return False, "gpu_unavailable"
            return True, f"auto_gpu(cells={cells}>={threshold})"

        # Forced gpu mode
        min_cells = self.gpu_cell_threshold if self.gpu_cell_threshold > 0 else _FORCE_GPU_MIN_CELLS
        if cells < min_cells:
            return False, f"tiny_workload(cells={cells}<{min_cells})"
        gpu = probe_gpu()
        if not gpu["available"]:
            return False, "gpu_unavailable"
        return True, f"forced_gpu(cells={cells}>={min_cells})"

    def to_dict(self) -> dict[str, Any]:
        return {
            "accelMode": self.mode,
            "accelWorkers": self.workers,
            "resolvedWorkers": self.resolved_workers(),
            "accelNumba": self.numba_enabled,
            "accelWorkerCache": self.worker_cache_enabled,
            "accelGpuThreshold": self.gpu_cell_threshold,
        }


def _parse_bool_env(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    return str(raw).strip().lower() not in ("0", "false", "no", "off")


def _parse_int_env(name: str, default: int) -> int:
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        return max(0, int(raw))
    except Exception:
        return default


_ACCEL_CFG_CACHE_KEY: tuple[str | None, ...] | None = None
_ACCEL_CFG_CACHE_VAL: AccelConfig | None = None
_IND_KERNELS_CACHE_KEY: tuple[str | None, str | None] | None = None
_IND_KERNELS_CACHE_VAL: dict[str, Any] | None = None


def get_accel_config(override: dict[str, Any] | None = None) -> AccelConfig:
    global _ACCEL_CFG_CACHE_KEY, _ACCEL_CFG_CACHE_VAL
    env = os.environ
    env_key = (
        env.get("SRW_ACCEL_MODE"),
        env.get("SRW_ACCEL_WORKERS"),
        env.get("SRW_ACCEL_NUMBA"),
        env.get("SRW_ACCEL_WORKER_CACHE"),
        env.get("SRW_ACCEL_GPU_THRESHOLD"),
    )
    if env_key == _ACCEL_CFG_CACHE_KEY and _ACCEL_CFG_CACHE_VAL is not None:
        cfg = _ACCEL_CFG_CACHE_VAL
    else:
        raw_mode = str(env_key[0] or "auto").strip().lower()
        if raw_mode not in ("auto", "cpu", "gpu", "off"):
            raw_mode = "auto"
        cfg = AccelConfig(
            mode=raw_mode,
            workers=_parse_int_env("SRW_ACCEL_WORKERS", 0),
            numba_enabled=_parse_bool_env("SRW_ACCEL_NUMBA", True),
            worker_cache_enabled=_parse_bool_env("SRW_ACCEL_WORKER_CACHE", True),
            gpu_cell_threshold=_parse_int_env("SRW_ACCEL_GPU_THRESHOLD", 0),
        )
        _ACCEL_CFG_CACHE_KEY = env_key
        _ACCEL_CFG_CACHE_VAL = cfg
    if override and isinstance(override, dict):
        mode = str(override.get("accelMode") or override.get("mode") or cfg.mode).strip().lower()
        if mode not in ("auto", "cpu", "gpu", "off"):
            mode = cfg.mode
        workers = int(override["accelWorkers"]) if override.get("accelWorkers") is not None else cfg.workers
        numba_en = bool(override["accelNumba"]) if override.get("accelNumba") is not None else cfg.numba_enabled
        cache_en = (
            bool(override["accelWorkerCache"])
            if override.get("accelWorkerCache") is not None
            else cfg.worker_cache_enabled
        )
        thresh = (
            int(override["accelGpuThreshold"])
            if override.get("accelGpuThreshold") is not None
            else cfg.gpu_cell_threshold
        )
        cfg = AccelConfig(
            mode=mode,
            workers=max(0, workers),
            numba_enabled=numba_en,
            worker_cache_enabled=cache_en,
            gpu_cell_threshold=max(0, thresh),
        )
    return cfg


def detect_hardware_capabilities(force_refresh: bool = False, *, fast_only: bool = False) -> dict[str, Any]:
    global _HW_CAPABILITIES_CACHE
    cfg = get_accel_config()
    if _HW_CAPABILITIES_CACHE is None or force_refresh:
        logical = os.cpu_count() or 1
        physical = _detect_physical_cores(logical)
        if fast_only:
            nb_ok, nb_ver = _pkg_installed_version("numba")
        else:
            nb_ok = _load_numba() is not None
            nb_ver = _NUMBA_VERSION
        gpu = probe_gpu(force_refresh=force_refresh, fast_only=fast_only)
        _HW_CAPABILITIES_CACHE = {
            "cpuCount": logical,
            "cpuPhysicalCores": physical,
            "cpuArch": platform.machine() or platform.processor() or "unknown",
            "ramTotalGb": _detect_ram_gb(),
            "numba": {
                "installed": nb_ok,
                "version": nb_ver,
            },
            "gpu": gpu,
        }
    base = dict(_HW_CAPABILITIES_CACHE)
    gpu_ready = bool(base["gpu"]["available"])
    numba_ready = bool(base["numba"]["installed"])
    workers = cfg.resolved_workers()
    if cfg.mode == "off":
        routing = "已关闭加速：使用单核纯 NumPy/Pandas 兼容模式"
    elif cfg.mode == "cpu":
        routing = f"仅 CPU 加速：多进程 {workers} 核" + (" + Numba JIT" if (cfg.numba_enabled and numba_ready) else "")
    elif cfg.mode == "gpu":
        if gpu_ready:
            routing = f"优先 GPU 加速：{base['gpu']['deviceName']} ({base['gpu']['vramGb']} GB) + CPU {workers} 核"
        else:
            routing = f"GPU 不可用，已自动回退 CPU {workers} 核" + (" + Numba JIT" if (cfg.numba_enabled and numba_ready) else "")
    else:
        if gpu_ready:
            routing = (
                f"智能自动调度：常规/事件回测与 WFO 用 CPU {workers} 核"
                f"{' + Numba JIT' if numba_ready else ''}；"
                f"大矩阵因子(≥200万格)与批量海选自动切换 GPU ({base['gpu']['deviceName']})"
            )
        else:
            routing = (
                f"智能自动调度（无可用 CUDA 显卡）：CPU {workers} 核并行"
                f"{' + Numba JIT' if numba_ready else ''}"
            )
    return {
        **base,
        "recommendedWorkers": AccelConfig(mode="auto").resolved_workers(),
        "activeConfig": cfg.to_dict(),
        "effectiveCpuNumba": cfg.mode != "off" and cfg.numba_enabled and numba_ready,
        "effectiveGpuReady": gpu_ready and cfg.mode in ("auto", "gpu"),
        "autoRoutingSummary": routing,
    }


# ---------------------------------------------------------------------------
# Per-run execution telemetry
# ---------------------------------------------------------------------------


@contextlib.contextmanager
def telemetry_session():
    events: list[dict[str, Any]] = []
    token = _TELEMETRY_VAR.set(events)
    started = time.perf_counter()
    try:
        yield events
    finally:
        _TELEMETRY_VAR.reset(token)
        # Annotate total elapsed if consumer inspects after exiting
        elapsed_ms = round((time.perf_counter() - started) * 1000.0, 2)
        events.append({"_totalElapsedMs": elapsed_ms})


def record_accel_stage(
    stage: str,
    backend: str,
    elapsed_ms: float,
    *,
    shape: tuple[int, ...] | None = None,
    workers: int | None = None,
    reason: str = "",
) -> None:
    events = _TELEMETRY_VAR.get()
    if events is None:
        return
    entry: dict[str, Any] = {
        "stage": stage,
        "backend": backend,
        "elapsedMs": round(float(elapsed_ms), 2),
    }
    if shape is not None:
        entry["shape"] = list(shape)
    if workers is not None:
        entry["workers"] = int(workers)
    if reason:
        entry["reason"] = reason
    events.append(entry)


def summarize_telemetry(events: list[dict[str, Any]] | None) -> dict[str, Any]:
    cfg = get_accel_config()
    gpu = probe_gpu(fast_only=True)
    stages = [e for e in (events or []) if "stage" in e]
    total_ms = next((e["_totalElapsedMs"] for e in (events or []) if "_totalElapsedMs" in e), None)
    backends = {e["backend"] for e in stages}
    used_gpu = any(b.startswith("gpu") for b in backends)
    used_numba = any("numba" in b for b in backends)
    used_mp = any("multiprocess" in b or "prange" in b for b in backends)
    max_workers = max((int(e.get("workers") or 1) for e in stages), default=1)
    return {
        "mode": cfg.mode,
        "usedGpu": used_gpu,
        "usedNumba": used_numba,
        "usedMultiprocess": used_mp,
        "workersUsed": max_workers,
        "gpuDevice": gpu["deviceName"] if (used_gpu and gpu["available"]) else None,
        "gpuAvailable": bool(gpu["available"]),
        "totalMs": total_ms,
        "stages": stages[-24:],
    }


# ---------------------------------------------------------------------------
# Numba CPU kernels (compiled lazily only when numba is installed & enabled)
# ---------------------------------------------------------------------------

_NB_KERNELS: dict[str, Any] | None = None


prange = range

def nb_ema(arr: np.ndarray, period: int) -> np.ndarray:
    n = arr.shape[0]
    out = np.empty(n, dtype=np.float64)
    out[:] = np.nan
    if period <= 0 or n == 0:
        return out
    alpha = 2.0 / (period + 1.0)
    one_m = 1.0 - alpha
    out[0] = arr[0]
    for i in range(1, n):
        out[i] = alpha * arr[i] + one_m * out[i - 1]
    return out

def _nb_select_kth(arr: np.ndarray, n: int, k: int) -> float:
    lo = 0
    hi = n - 1
    while lo < hi:
        mid = (lo + hi) >> 1
        a = arr[lo]
        b = arr[mid]
        c = arr[hi]
        if a > b:
            a, b = b, a
        if b > c:
            b = c
            if a > b:
                b = a
        pivot = b
        lt = lo
        i = lo
        gt = hi
        while i <= gt:
            v = arr[i]
            if v < pivot:
                arr[lt], arr[i] = v, arr[lt]
                lt += 1
                i += 1
            elif v > pivot:
                arr[i], arr[gt] = arr[gt], v
                gt -= 1
            else:
                i += 1
        if k < lt:
            hi = lt - 1
        elif k > gt:
            lo = gt + 1
        else:
            return pivot
    return arr[lo]

def _nb_quickselect_median(buf: np.ndarray, cnt: int) -> float:
    if cnt <= 0:
        return np.nan
    if cnt == 1:
        return buf[0]
    half = cnt >> 1
    upper = _nb_select_kth(buf, cnt, half)
    if (cnt & 1) == 1:
        return upper
    lower = buf[0]
    for p in range(1, half):
        if buf[p] > lower:
            lower = buf[p]
    return 0.5 * (lower + upper)

def nb_boll(arr: np.ndarray, period: int, k: float):
    n = arr.shape[0]
    mid = np.empty(n, dtype=np.float64)
    upper = np.empty(n, dtype=np.float64)
    lower = np.empty(n, dtype=np.float64)
    mid[:] = np.nan
    upper[:] = np.nan
    lower[:] = np.nan
    if period <= 0 or n < period:
        return upper, mid, lower
    if period == 1:
        for i in range(n):
            mid[i] = arr[i]
        return upper, mid, lower
    reanchor = 256 if period * 4 < 256 else period * 4
    nan_cnt = 0
    mean = 0.0
    m2 = 0.0
    valid_state = False
    inv_p = 1.0 / period
    for i in range(period):
        v = arr[i]
        if not np.isfinite(v):
            nan_cnt += 1
    if nan_cnt == 0:
        s = 0.0
        for j in range(period):
            s += arr[j]
        mean = s * inv_p
        v_sum = 0.0
        for j in range(period):
            d = arr[j] - mean
            v_sum += d * d
        m2 = v_sum
        valid_state = True
        sd = np.sqrt(m2 * inv_p)
        mid[period - 1] = mean
        upper[period - 1] = mean + k * sd
        lower[period - 1] = mean - k * sd
    steps_since_anchor = 0
    for i in range(period, n):
        x_old = arr[i - period]
        x_new = arr[i]
        if not np.isfinite(x_old):
            nan_cnt -= 1
        if not np.isfinite(x_new):
            nan_cnt += 1
        if nan_cnt > 0:
            valid_state = False
            continue
        steps_since_anchor += 1
        if (not valid_state) or steps_since_anchor >= reanchor:
            s = 0.0
            for j in range(i - period + 1, i + 1):
                s += arr[j]
            mean = s * inv_p
            v_sum = 0.0
            for j in range(i - period + 1, i + 1):
                d = arr[j] - mean
                v_sum += d * d
            m2 = v_sum
            valid_state = True
            steps_since_anchor = 0
        else:
            old_mean = mean
            delta = x_new - x_old
            mean = old_mean + delta * inv_p
            m2 += delta * ((x_new - mean) + (x_old - old_mean))
            if m2 < 0.0:
                v_sum = 0.0
                for j in range(i - period + 1, i + 1):
                    d = arr[j] - mean
                    v_sum += d * d
                m2 = v_sum
                steps_since_anchor = 0
        sd = np.sqrt(m2 * inv_p)
        mid[i] = mean
        upper[i] = mean + k * sd
        lower[i] = mean - k * sd
    return upper, mid, lower

def nb_rsi_1d(arr: np.ndarray, period: int) -> np.ndarray:
    n = arr.shape[0]
    out = np.empty(n, dtype=np.float64)
    out[:] = np.nan
    if period <= 0 or n <= period:
        return out
    sum_g = 0.0
    sum_l = 0.0
    for i in range(period):
        d = arr[i + 1] - arr[i]
        if d > 0.0:
            sum_g += d
        elif d < 0.0:
            sum_l += -d
    avg_g = sum_g / period
    avg_l = sum_l / period
    tot = avg_g + avg_l
    out[period] = 50.0 if tot == 0.0 else 100.0 * avg_g / tot
    for i in range(period, n - 1):
        d = arr[i + 1] - arr[i]
        g = d if d > 0.0 else 0.0
        lo = -d if d < 0.0 else 0.0
        avg_g = (avg_g * (period - 1) + g) / period
        avg_l = (avg_l * (period - 1) + lo) / period
        tot = avg_g + avg_l
        out[i + 1] = 50.0 if tot == 0.0 else 100.0 * avg_g / tot
    return out

def nb_kdj(h: np.ndarray, l: np.ndarray, c: np.ndarray, n: int, m1: int, m2: int):
    length = c.shape[0]
    k_arr = np.full(length, 50.0, dtype=np.float64)
    d_arr = np.full(length, 50.0, dtype=np.float64)
    j_arr = np.full(length, 50.0, dtype=np.float64)
    min_dq = np.empty(length, dtype=np.int64)
    max_dq = np.empty(length, dtype=np.int64)
    min_head = 0
    min_tail = 0
    max_head = 0
    max_tail = 0
    last_nan_l = -1
    last_nan_h = -1
    for i in range(length):
        start = i - n + 1
        if start < 0:
            start = 0
        lv = l[i]
        hv = h[i]
        if np.isnan(lv):
            last_nan_l = i
            min_head = min_tail
        else:
            while min_tail > min_head and l[min_dq[min_tail - 1]] >= lv:
                min_tail -= 1
            min_dq[min_tail] = i
            min_tail += 1
            while min_head < min_tail and min_dq[min_head] < start:
                min_head += 1
        if np.isnan(hv):
            last_nan_h = i
            max_head = max_tail
        else:
            while max_tail > max_head and h[max_dq[max_tail - 1]] <= hv:
                max_tail -= 1
            max_dq[max_tail] = i
            max_tail += 1
            while max_head < max_tail and max_dq[max_head] < start:
                max_head += 1
        lo = np.nan if last_nan_l >= start else l[min_dq[min_head]]
        hi = np.nan if last_nan_h >= start else h[max_dq[max_head]]
        rsv = 50.0 if hi == lo else ((c[i] - lo) / (hi - lo)) * 100.0
        prev_k = 50.0 if i == 0 else k_arr[i - 1]
        prev_d = 50.0 if i == 0 else d_arr[i - 1]
        kv = ((m1 - 1) * prev_k + rsv) / m1
        dv = ((m2 - 1) * prev_d + kv) / m2
        k_arr[i] = kv
        d_arr[i] = dv
        j_arr[i] = 3.0 * kv - 2.0 * dv
    return k_arr, d_arr, j_arr

def nb_atr(h: np.ndarray, l: np.ndarray, c: np.ndarray, period: int) -> np.ndarray:
    length = c.shape[0]
    out = np.empty(length, dtype=np.float64)
    out[:] = np.nan
    if length == 0:
        return out
    tr = np.empty(length, dtype=np.float64)
    tr[0] = h[0] - l[0]
    for i in range(1, length):
        a = h[i] - l[i]
        b = abs(h[i] - c[i - 1])
        d = abs(l[i] - c[i - 1])
        m = a if a >= b else b
        tr[i] = m if m >= d else d
    if length < period:
        return out
    s = 0.0
    for i in range(period):
        s += tr[i]
    out[period - 1] = s / period
    for i in range(period, length):
        out[i] = (out[i - 1] * (period - 1) + tr[i]) / period
    return out

def nb_rsi_panel(returns: np.ndarray, seeds_gain: np.ndarray, seeds_loss: np.ndarray, window: int) -> np.ndarray:
    t_len, n_cols = returns.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    for j in prange(n_cols):
        prev_g = np.nan
        prev_l = np.nan
        for i in range(window, t_len):
            r = returns[i, j]
            g = r if r > 0.0 else (0.0 if r == r else np.nan)
            lo = -r if r < 0.0 else (0.0 if r == r else np.nan)
            if np.isfinite(prev_g):
                prev_g = (prev_g * (window - 1) + g) / window
            else:
                prev_g = seeds_gain[i, j]
            if np.isfinite(prev_l):
                prev_l = (prev_l * (window - 1) + lo) / window
            else:
                prev_l = seeds_loss[i, j]
            tot = prev_g + prev_l
            if tot == 0.0:
                out[i, j] = 50.0
            elif np.isfinite(prev_g) and np.isfinite(tot) and tot != 0.0:
                out[i, j] = (prev_g * 100.0) / tot
    return out

def nb_mad_winsorize_panel(mat: np.ndarray, n_mad: float) -> np.ndarray:
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    scale_c = n_mad * 1.4826
    for i in prange(t_len):
        buf = np.empty(n_cols, dtype=np.float64)
        cnt = 0
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                buf[cnt] = v
                cnt += 1
        if cnt == 0:
            continue
        med = _nb_quickselect_median(buf, cnt)
        for p in range(cnt):
            buf[p] = abs(buf[p] - med)
        mad = _nb_quickselect_median(buf, cnt)
        w = scale_c * mad
        lo = med - w
        hi = med + w
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                if v < lo:
                    out[i, j] = lo
                elif v > hi:
                    out[i, j] = hi
                else:
                    out[i, j] = v
    return out

def nb_standardize_zscore(mat: np.ndarray) -> np.ndarray:
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    for i in prange(t_len):
        cnt = 0
        s = 0.0
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                s += v
                cnt += 1
        if cnt == 0:
            continue
        mean = s / cnt
        var = 0.0
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                d = v - mean
                var += d * d
        sd = np.sqrt(var / cnt)
        if sd > 1e-12:
            inv = 1.0 / sd
            for j in range(n_cols):
                v = mat[i, j]
                if np.isfinite(v):
                    out[i, j] = (v - mean) * inv
        else:
            for j in range(n_cols):
                if np.isfinite(mat[i, j]):
                    out[i, j] = 0.0
    return out

def nb_standardize_rank(mat: np.ndarray) -> np.ndarray:
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    for i in prange(t_len):
        cnt = 0
        for j in range(n_cols):
            if np.isfinite(mat[i, j]):
                cnt += 1
        if cnt == 0:
            continue
        if cnt == 1:
            for j in range(n_cols):
                if np.isfinite(mat[i, j]):
                    out[i, j] = 0.0
            continue
        vals = np.empty(cnt, dtype=np.float64)
        idxs = np.empty(cnt, dtype=np.int64)
        k = 0
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                vals[k] = v
                idxs[k] = j
                k += 1
        order = np.argsort(vals)
        denom = float(cnt - 1)
        p = 0
        while p < cnt:
            q = p + 1
            v0 = vals[order[p]]
            while q < cnt and vals[order[q]] == v0:
                q += 1
            avg_rank = 0.5 * ((p + 1) + q)
            scaled = 2.0 * (avg_rank - 1.0) / denom - 1.0
            for r in range(p, q):
                out[i, idxs[order[r]]] = scaled
            p = q
    return out

def nb_neutralize_fwl(
    mat: np.ndarray,
    ind_ids: np.ndarray,
    num_ind: int,
    size_mat: np.ndarray,
    use_ind_flag: bool,
    use_size_flag: bool,
) -> np.ndarray:
    """Exact Frisch-Waugh-Lovell OLS residual matching factor_engine.neutralize_panel."""
    t_len, n_cols = mat.shape
    out = mat.copy()
    ind_has_rows = ind_ids.shape[0] >= t_len
    ind_valid_shape = ind_ids.shape[0] >= 1 and ind_ids.shape[1] == n_cols
    has_size_mat = size_mat.shape[0] == t_len and size_mat.shape[1] == n_cols
    for i in prange(t_len):
        valid_cnt = 0
        for j in range(n_cols):
            if np.isfinite(out[i, j]):
                valid_cnt += 1
        if valid_cnt < 5:
            continue

        keep = np.zeros(n_cols, dtype=np.uint8)
        for j in range(n_cols):
            if np.isfinite(out[i, j]):
                keep[j] = 1

        row_use_size = False
        if use_size_flag and has_size_mat:
            both = 0
            for j in range(n_cols):
                if keep[j] == 1 and np.isfinite(size_mat[i, j]):
                    both += 1
            if both >= 5:
                row_use_size = True
                for j in range(n_cols):
                    if keep[j] == 1 and not np.isfinite(size_mat[i, j]):
                        keep[j] = 0

        row_use_ind = False
        if use_ind_flag and num_ind > 0 and ind_valid_shape:
            both_i = 0
            for j in range(n_cols):
                gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                if keep[j] == 1 and 0 <= gid < num_ind:
                    both_i += 1
            if both_i >= 5:
                row_use_ind = True
                for j in range(n_cols):
                    gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                    if keep[j] == 1 and not (0 <= gid < num_ind):
                        keep[j] = 0

        n_keep = 0
        for j in range(n_cols):
            if keep[j] == 1:
                n_keep += 1
        if n_keep < 5:
            continue

        if row_use_size or row_use_ind:
            for j in range(n_cols):
                if keep[j] == 0 and np.isfinite(out[i, j]):
                    out[i, j] = np.nan

        # Check size variance on keep
        s_mean_all = 0.0
        s_active = False
        if row_use_size:
            for j in range(n_cols):
                if keep[j] == 1:
                    s_mean_all += size_mat[i, j]
            s_mean_all /= n_keep
            s_var = 0.0
            for j in range(n_cols):
                if keep[j] == 1:
                    d = size_mat[i, j] - s_mean_all
                    s_var += d * d
            if np.sqrt(s_var / n_keep) > 1e-12:
                s_active = True

        # Count industries on keep
        g_active = 0
        n_single = 0
        buckets = num_ind + 1
        g_cnt = np.zeros(buckets, dtype=np.int64)
        raw_cnt = np.zeros(num_ind if num_ind > 0 else 1, dtype=np.int64)
        if row_use_ind:
            for j in range(n_cols):
                if keep[j] == 1:
                    gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                    raw_cnt[gid] += 1
            for c_idx in range(num_ind):
                c_val = raw_cnt[c_idx]
                if 2 <= c_val < n_keep:
                    g_active += 1
                elif c_val == 1:
                    n_single += 1

        if g_active == 0 and not s_active:
            continue

        # Assign each kept element to its FWL partition bucket
        # Active industries -> gid; singletons / pooled -> num_ind
        g_sum_y = np.zeros(buckets, dtype=np.float64)
        g_sum_s = np.zeros(buckets, dtype=np.float64)
        elem_bucket = np.full(n_cols, num_ind, dtype=np.int64)

        if g_active > 0:
            for j in range(n_cols):
                if keep[j] == 1:
                    gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                    b = gid if (2 <= raw_cnt[gid] < n_keep) else num_ind
                    elem_bucket[j] = b
                    g_cnt[b] += 1
                    g_sum_y[b] += out[i, j]
                    if s_active:
                        g_sum_s[b] += size_mat[i, j] - s_mean_all
        else:
            # Single pooled group (intercept + size)
            for j in range(n_cols):
                if keep[j] == 1:
                    elem_bucket[j] = num_ind
                    g_cnt[num_ind] += 1
                    g_sum_y[num_ind] += out[i, j]
                    g_sum_s[num_ind] += size_mat[i, j] - s_mean_all

        # Compute FWL demeaned y and s, plus size regression
        m_groups = g_active + (1 if g_cnt[num_ind] > 0 else 0)
        s_norm2 = 0.0
        sy = 0.0
        if s_active:
            for j in range(n_cols):
                if keep[j] == 1:
                    b = elem_bucket[j]
                    cnt_b = float(g_cnt[b])
                    yt = out[i, j] - g_sum_y[b] / cnt_b
                    st = (size_mat[i, j] - s_mean_all) - g_sum_s[b] / cnt_b
                    s_norm2 += st * st
                    sy += st * yt

        s_indep = s_active and (s_norm2 > 1e-18)
        rank = m_groups + (1 if s_indep else 0)
        if rank >= n_keep:
            continue

        beta = (sy / s_norm2) if s_indep else 0.0
        r_sum = 0.0
        for j in range(n_cols):
            if keep[j] == 1:
                b = elem_bucket[j]
                cnt_b = float(g_cnt[b])
                yt = out[i, j] - g_sum_y[b] / cnt_b
                if s_indep:
                    st = (size_mat[i, j] - s_mean_all) - g_sum_s[b] / cnt_b
                    rv = yt - beta * st
                else:
                    rv = yt
                out[i, j] = rv
                r_sum += rv
        r_mean = r_sum / n_keep
        r_var = 0.0
        for j in range(n_cols):
            if keep[j] == 1:
                d = out[i, j] - r_mean
                r_var += d * d
        r_std = np.sqrt(r_var / n_keep)
        if r_std > 1e-12:
            inv_r_std = 1.0 / r_std
            for j in range(n_cols):
                if keep[j] == 1:
                    out[i, j] = (out[i, j] - r_mean) * inv_r_std
        else:
            for j in range(n_cols):
                if keep[j] == 1:
                    out[i, j] = 0.0
    return out

def nb_rolling_max_2d(mat: np.ndarray, window: int) -> np.ndarray:
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if window < 1 or t_len < window:
        return out
    for j in prange(n_cols):
        dq = np.empty(t_len, dtype=np.int64)
        head = 0
        tail = 0
        last_nan = -1
        for i in range(t_len):
            v = mat[i, j]
            if not np.isfinite(v):
                # Preserve exact NumPy semantics: NaN propagates; +inf/-inf behave naturally
                if np.isnan(v):
                    last_nan = i
                    head = tail
                    continue
            while tail > head and mat[dq[tail - 1], j] <= v:
                tail -= 1
            dq[tail] = i
            tail += 1
            start = i - window + 1
            while head < tail and dq[head] < start:
                head += 1
            if start >= 0:
                if last_nan >= start:
                    out[i, j] = np.nan
                else:
                    out[i, j] = mat[dq[head], j]
    return out

def nb_rolling_mean_std_2d(mat: np.ndarray, window: int, is_std: bool) -> np.ndarray:
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if window < 1 or t_len < window or (is_std and window < 2):
        return out
    inv_w = 1.0 / window
    inv_wm1 = 1.0 / (window - 1) if window > 1 else 0.0
    reanchor = 256 if window * 4 < 256 else window * 4
    for j in prange(n_cols):
        nan_cnt = 0
        mean = 0.0
        m2 = 0.0
        valid_state = False
        steps = 0
        for i in range(window):
            if not np.isfinite(mat[i, j]):
                nan_cnt += 1
        if nan_cnt == 0:
            s = 0.0
            for p in range(window):
                s += mat[p, j]
            mean = s * inv_w
            if is_std:
                v_sum = 0.0
                for p in range(window):
                    d = mat[p, j] - mean
                    v_sum += d * d
                m2 = v_sum
                out[window - 1, j] = np.sqrt(m2 * inv_wm1)
            else:
                out[window - 1, j] = mean
            valid_state = True
        for i in range(window, t_len):
            x_old = mat[i - window, j]
            x_new = mat[i, j]
            if not np.isfinite(x_old):
                nan_cnt -= 1
            if not np.isfinite(x_new):
                nan_cnt += 1
            if nan_cnt > 0:
                valid_state = False
                continue
            steps += 1
            if (not valid_state) or steps >= reanchor:
                s = 0.0
                for p in range(i - window + 1, i + 1):
                    s += mat[p, j]
                mean = s * inv_w
                if is_std:
                    v_sum = 0.0
                    for p in range(i - window + 1, i + 1):
                        d = mat[p, j] - mean
                        v_sum += d * d
                    m2 = v_sum
                valid_state = True
                steps = 0
            else:
                old_mean = mean
                delta = x_new - x_old
                mean = old_mean + delta * inv_w
                if is_std:
                    m2 += delta * ((x_new - mean) + (x_old - old_mean))
                    if m2 < 0.0:
                        v_sum = 0.0
                        for p in range(i - window + 1, i + 1):
                            d = mat[p, j] - mean
                            v_sum += d * d
                        m2 = v_sum
                        steps = 0
            if is_std:
                out[i, j] = np.sqrt(m2 * inv_wm1) if m2 > 0.0 else 0.0
            else:
                out[i, j] = mean
    return out

def nb_rolling_median_2d(mat: np.ndarray, window: int, min_periods: int, shift: int) -> np.ndarray:
    """Fast parallel rolling median along axis=0 (matching pandas shift(shift).rolling(window, min_periods).median())."""
    t_len, n_cols = mat.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if window < 1 or min_periods < 1:
        return out
    for j in prange(n_cols):
        buf = np.empty(window, dtype=np.float64)
        for i in range(t_len):
            end = i - shift
            if end < 0:
                continue
            start = end - window + 1
            if start < 0:
                start = 0
            if end - start + 1 < min_periods:
                continue
            cnt = 0
            for p in range(start, end + 1):
                v = mat[p, j]
                if np.isfinite(v):
                    buf[cnt] = v
                    cnt += 1
            if cnt >= min_periods:
                out[i, j] = _nb_quickselect_median(buf, cnt)
    return out

def nb_fused_preprocess_factor(
    raw: np.ndarray,
    eligible: np.ndarray,
    n_mad: float,
    do_winsor: bool,
    std_rank: bool,
    ind_ids: np.ndarray,
    num_ind: int,
    size_mat: np.ndarray,
    use_ind_flag: bool,
    use_size_flag: bool,
) -> np.ndarray:
    """L2/L3-cache-resident single-pass mask -> MAD winsorize -> standardize -> FWL neutralize."""
    t_len, n_cols = raw.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    scale_c = n_mad * 1.4826
    ind_has_rows = ind_ids.shape[0] >= t_len
    ind_valid_shape = ind_ids.shape[0] >= 1 and ind_ids.shape[1] == n_cols
    has_size_mat = size_mat.shape[0] == t_len and size_mat.shape[1] == n_cols
    do_neut = use_ind_flag or use_size_flag

    for i in prange(t_len):
        row_val = np.full(n_cols, np.nan, dtype=np.float64)
        buf = np.empty(n_cols, dtype=np.float64)
        cnt = 0
        for j in range(n_cols):
            if eligible[i, j]:
                v = raw[i, j]
                if np.isfinite(v):
                    row_val[j] = v
                    buf[cnt] = v
                    cnt += 1
        if cnt == 0:
            continue

        # 1. Optional MAD winsorize via O(N) quickselect
        if do_winsor:
            med = _nb_quickselect_median(buf, cnt)
            for p in range(cnt):
                buf[p] = abs(buf[p] - med)
            mad = _nb_quickselect_median(buf, cnt)
            w = scale_c * mad
            lo = med - w
            hi = med + w
            for j in range(n_cols):
                v = row_val[j]
                if np.isfinite(v):
                    if v < lo:
                        row_val[j] = lo
                    elif v > hi:
                        row_val[j] = hi

        # 2. Standardize (rank or zscore)
        if std_rank:
            if cnt == 1:
                for j in range(n_cols):
                    if np.isfinite(row_val[j]):
                        row_val[j] = 0.0
            else:
                vals = np.empty(cnt, dtype=np.float64)
                idxs = np.empty(cnt, dtype=np.int64)
                k = 0
                for j in range(n_cols):
                    v = row_val[j]
                    if np.isfinite(v):
                        vals[k] = v
                        idxs[k] = j
                        k += 1
                order = np.argsort(vals)
                denom = float(cnt - 1)
                p = 0
                while p < cnt:
                    q = p + 1
                    v0 = vals[order[p]]
                    while q < cnt and vals[order[q]] == v0:
                        q += 1
                    avg_rank = 0.5 * ((p + 1) + q)
                    scaled = 2.0 * (avg_rank - 1.0) / denom - 1.0
                    for r in range(p, q):
                        row_val[idxs[order[r]]] = scaled
                    p = q
        else:
            s = 0.0
            for j in range(n_cols):
                v = row_val[j]
                if np.isfinite(v):
                    s += v
            mean = s / cnt
            var = 0.0
            for j in range(n_cols):
                v = row_val[j]
                if np.isfinite(v):
                    d = v - mean
                    var += d * d
            sd = np.sqrt(var / cnt)
            if sd > 1e-12:
                inv_sd = 1.0 / sd
                for j in range(n_cols):
                    v = row_val[j]
                    if np.isfinite(v):
                        row_val[j] = (v - mean) * inv_sd
            else:
                for j in range(n_cols):
                    if np.isfinite(row_val[j]):
                        row_val[j] = 0.0

        # 3. Optional FWL neutralization (exact match to nb_neutralize_fwl)
        if do_neut and cnt >= 5:
            keep = np.zeros(n_cols, dtype=np.uint8)
            for j in range(n_cols):
                if np.isfinite(row_val[j]):
                    keep[j] = 1

            row_use_size = False
            if use_size_flag and has_size_mat:
                both = 0
                for j in range(n_cols):
                    if keep[j] == 1 and np.isfinite(size_mat[i, j]):
                        both += 1
                if both >= 5:
                    row_use_size = True
                    for j in range(n_cols):
                        if keep[j] == 1 and not np.isfinite(size_mat[i, j]):
                            keep[j] = 0

            row_use_ind = False
            if use_ind_flag and num_ind > 0 and ind_valid_shape:
                both_i = 0
                for j in range(n_cols):
                    gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                    if keep[j] == 1 and 0 <= gid < num_ind:
                        both_i += 1
                if both_i >= 5:
                    row_use_ind = True
                    for j in range(n_cols):
                        gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                        if keep[j] == 1 and not (0 <= gid < num_ind):
                            keep[j] = 0

            n_keep = 0
            for j in range(n_cols):
                if keep[j] == 1:
                    n_keep += 1

            if n_keep >= 5:
                if row_use_size or row_use_ind:
                    for j in range(n_cols):
                        if keep[j] == 0 and np.isfinite(row_val[j]):
                            row_val[j] = np.nan

                s_mean_all = 0.0
                s_active = False
                if row_use_size:
                    for j in range(n_cols):
                        if keep[j] == 1:
                            s_mean_all += size_mat[i, j]
                    s_mean_all /= n_keep
                    s_var = 0.0
                    for j in range(n_cols):
                        if keep[j] == 1:
                            d = size_mat[i, j] - s_mean_all
                            s_var += d * d
                    if np.sqrt(s_var / n_keep) > 1e-12:
                        s_active = True

                g_active = 0
                buckets = num_ind + 1
                g_cnt = np.zeros(buckets, dtype=np.int64)
                raw_cnt = np.zeros(num_ind if num_ind > 0 else 1, dtype=np.int64)
                if row_use_ind:
                    for j in range(n_cols):
                        if keep[j] == 1:
                            gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                            raw_cnt[gid] += 1
                    for c_idx in range(num_ind):
                        c_val = raw_cnt[c_idx]
                        if 2 <= c_val < n_keep:
                            g_active += 1

                if g_active > 0 or s_active:
                    g_sum_y = np.zeros(buckets, dtype=np.float64)
                    g_sum_s = np.zeros(buckets, dtype=np.float64)
                    elem_bucket = np.full(n_cols, num_ind, dtype=np.int64)
                    if g_active > 0:
                        for j in range(n_cols):
                            if keep[j] == 1:
                                gid = ind_ids[i, j] if ind_has_rows else ind_ids[0, j]
                                b = gid if (2 <= raw_cnt[gid] < n_keep) else num_ind
                                elem_bucket[j] = b
                                g_cnt[b] += 1
                                g_sum_y[b] += row_val[j]
                                if s_active:
                                    g_sum_s[b] += size_mat[i, j] - s_mean_all
                    else:
                        for j in range(n_cols):
                            if keep[j] == 1:
                                elem_bucket[j] = num_ind
                                g_cnt[num_ind] += 1
                                g_sum_y[num_ind] += row_val[j]
                                g_sum_s[num_ind] += size_mat[i, j] - s_mean_all

                    m_groups = g_active + (1 if g_cnt[num_ind] > 0 else 0)
                    s_norm2 = 0.0
                    sy = 0.0
                    if s_active:
                        for j in range(n_cols):
                            if keep[j] == 1:
                                b = elem_bucket[j]
                                cnt_b = float(g_cnt[b])
                                yt = row_val[j] - g_sum_y[b] / cnt_b
                                st = (size_mat[i, j] - s_mean_all) - g_sum_s[b] / cnt_b
                                s_norm2 += st * st
                                sy += st * yt

                    s_indep = s_active and (s_norm2 > 1e-18)
                    rank = m_groups + (1 if s_indep else 0)
                    if rank < n_keep:
                        beta = (sy / s_norm2) if s_indep else 0.0
                        r_sum = 0.0
                        for j in range(n_cols):
                            if keep[j] == 1:
                                b = elem_bucket[j]
                                cnt_b = float(g_cnt[b])
                                yt = row_val[j] - g_sum_y[b] / cnt_b
                                if s_indep:
                                    st = (size_mat[i, j] - s_mean_all) - g_sum_s[b] / cnt_b
                                    rv = yt - beta * st
                                else:
                                    rv = yt
                                row_val[j] = rv
                                r_sum += rv
                        r_mean = r_sum / n_keep
                        r_var = 0.0
                        for j in range(n_cols):
                            if keep[j] == 1:
                                d = row_val[j] - r_mean
                                r_var += d * d
                        r_std = np.sqrt(r_var / n_keep)
                        if r_std > 1e-12:
                            inv_r_std = 1.0 / r_std
                            for j in range(n_cols):
                                if keep[j] == 1:
                                    row_val[j] = (row_val[j] - r_mean) * inv_r_std
                        else:
                            for j in range(n_cols):
                                if keep[j] == 1:
                                    row_val[j] = 0.0

        for j in range(n_cols):
            out[i, j] = row_val[j]
    return out

def _nb_corr_1d(x: np.ndarray, y: np.ndarray, n: int) -> float:
    if n < 2:
        return np.nan
    mx = 0.0
    my = 0.0
    for i in range(n):
        mx += x[i]
        my += y[i]
    mx /= n
    my /= n
    xx = 0.0
    yy = 0.0
    xy = 0.0
    for i in range(n):
        dx = x[i] - mx
        dy = y[i] - my
        xx += dx * dx
        yy += dy * dy
        xy += dx * dy
    denom = np.sqrt(xx) * np.sqrt(yy)
    return xy / denom if denom > 1e-15 else np.nan

def _nb_avg_ranks_into(vals: np.ndarray, n: int, out_ranks: np.ndarray, order: np.ndarray) -> None:
    p = 0
    while p < n:
        q = p + 1
        v0 = vals[order[p]]
        while q < n and vals[order[q]] == v0:
            q += 1
        avg_r = 0.5 * ((p + 1) + q)
        for r in range(p, q):
            out_ranks[order[r]] = avg_r
        p = q

def nb_ic_and_quantiles_panel(
    scores: np.ndarray,
    closes: np.ndarray,
    sig_indices: np.ndarray,
    forward_days: int,
    n_quantiles: int,
    do_quantile_mask: np.ndarray,
):
    """Compute cross-sectional IC, RankIC, counts and disjoint quantile returns in parallel."""
    t_len, n_cols = scores.shape
    m = sig_indices.shape[0]
    counts = np.zeros(m, dtype=np.int64)
    ics = np.full(m, np.nan, dtype=np.float64)
    rank_ics = np.full(m, np.nan, dtype=np.float64)
    q_valid = np.zeros(m, dtype=np.uint8)
    q_rets = np.full((m, n_quantiles), np.nan, dtype=np.float64)

    for k in prange(m):
        i = sig_indices[k]
        j_idx = i + forward_days
        if i < 0 or j_idx >= t_len:
            continue
        x = np.empty(n_cols, dtype=np.float64)
        y = np.empty(n_cols, dtype=np.float64)
        cnt = 0
        for c in range(n_cols):
            sv = scores[i, c]
            p0 = closes[i, c]
            p1 = closes[j_idx, c]
            if np.isfinite(sv) and np.isfinite(p0) and np.isfinite(p1) and p0 > 0.0 and p1 > 0.0:
                x[cnt] = sv
                y[cnt] = p1 / p0 - 1.0
                cnt += 1
        counts[k] = cnt
        if cnt < 2:
            continue
        x_sub = x[:cnt]
        y_sub = y[:cnt]
        ics[k] = _nb_corr_1d(x_sub, y_sub, cnt)

        ox = np.argsort(x_sub, kind="mergesort")
        oy = np.argsort(y_sub, kind="mergesort")
        rx = np.empty(cnt, dtype=np.float64)
        ry = np.empty(cnt, dtype=np.float64)
        _nb_avg_ranks_into(x_sub, cnt, rx, ox)
        _nb_avg_ranks_into(y_sub, cnt, ry, oy)
        rank_ics[k] = _nb_corr_1d(rx, ry, cnt)

        if do_quantile_mask[k] == 1 and cnt >= n_quantiles and x_sub[ox[cnt - 1]] > x_sub[ox[0]]:
            q_valid[k] = 1
            base_sz = cnt // n_quantiles
            rem = cnt % n_quantiles
            pos = 0
            for q in range(n_quantiles):
                sz = base_sz + (1 if q < rem else 0)
                s_y = 0.0
                for p in range(pos, pos + sz):
                    s_y += y_sub[ox[p]]
                q_rets[k, q] = s_y / sz
                pos += sz
    return counts, ics, rank_ics, q_valid, q_rets


def nb_nanmedian_axis1(mat: np.ndarray) -> np.ndarray:
    """Parallel O(T*N) row-wise nanmedian using in-place quickselect (replaces slow np.nanmedian)."""
    t_len, n_cols = mat.shape
    out = np.full(t_len, np.nan, dtype=np.float64)
    for i in prange(t_len):
        buf = np.empty(n_cols, dtype=np.float64)
        cnt = 0
        for j in range(n_cols):
            v = mat[i, j]
            if np.isfinite(v):
                buf[cnt] = v
                cnt += 1
        if cnt > 0:
            out[i] = _nb_quickselect_median(buf, cnt)
    return out


def nb_find_last_bar_rows(
    raw_close: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    col_idx: np.ndarray,
    end_hi: int,
    fetch_limit: int,
) -> np.ndarray:
    """Scan backwards from end_hi-1 to find the last `fetch_limit` rows having any bar in `col_idx`."""
    n_p = col_idx.shape[0]
    lim = fetch_limit if fetch_limit > 0 else end_hi
    if lim > end_hi:
        lim = end_hi
    found = np.empty(lim, dtype=np.int32)
    cnt = 0
    for r in range(end_hi - 1, -1, -1):
        has_any = False
        for k in range(n_p):
            cj = col_idx[k]
            if is_suspended[r, cj] != 0 or np.isfinite(raw_close[r, cj]) or np.isfinite(amount[r, cj]):
                has_any = True
                break
        if has_any:
            found[cnt] = r
            cnt += 1
            if cnt >= lim:
                break
    out = np.empty(cnt, dtype=np.int32)
    for p in range(cnt):
        out[p] = found[cnt - 1 - p]
    return out


def nb_fused_breadth_bf(
    raw_close: np.ndarray,
    hfq_factor: np.ndarray,
    has_hfq_factor: np.ndarray,
    is_raw_hfq: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    col_idx: np.ndarray,
    row_map: np.ndarray,
    list_row: np.ndarray,
    delist_row: np.ndarray,
    ma_short: int,
    ma_long: int,
):
    """Single-pass L1/L3-cache-resident breadth B + flow F + daily_ret kernel on zero-copy fabric views."""
    t_out = row_map.shape[0]
    n_p = col_idx.shape[0]
    ret_start = ma_long - 1
    if ret_start < 0:
        ret_start = 0
    n_ret_rows = t_out - ret_start if t_out > ret_start else 0

    n_chunks = 32 if n_p >= 64 else (n_p if n_p > 0 else 1)
    c_nb = np.zeros((n_chunks, t_out), dtype=np.int64)
    c_a50 = np.zeros((n_chunks, t_out), dtype=np.int64)
    c_a200 = np.zeros((n_chunks, t_out), dtype=np.int64)
    c_nf = np.zeros((n_chunks, t_out), dtype=np.int64)
    c_tot_amt = np.zeros((n_chunks, t_out), dtype=np.float64)
    c_up_amt = np.zeros((n_chunks, t_out), dtype=np.float64)
    c_pre_cov = np.zeros(n_chunks, dtype=np.int64)
    c_post_cov = np.zeros(n_chunks, dtype=np.int64)
    daily_ret = np.full((n_ret_rows, n_p), np.nan, dtype=np.float64)

    inv_s = 1.0 / float(ma_short)
    inv_l = 1.0 / float(ma_long)

    for b in prange(n_chunks):
        j0 = (b * n_p) // n_chunks
        j1 = ((b + 1) * n_p) // n_chunks
        ring_s = np.empty(ma_short, dtype=np.float64)
        ring_l = np.empty(ma_long, dtype=np.float64)
        pre_cnt_b = 0
        post_cnt_b = 0

        for j in range(j0, j1):
            cj = col_idx[j]
            lr = list_row[j]
            dr = delist_row[j]
            has_pre = False
            has_post = False
            nan_s = 0
            sum_s = 0.0
            steps_s = 0
            nan_l = 0
            sum_l = 0.0
            steps_l = 0
            prev_c = np.nan

            for r in range(t_out):
                sr = row_map[r]
                c_act = np.nan
                a_act = np.nan
                if sr >= 0:
                    c_raw = raw_close[sr, cj]
                    raw_ok = np.isfinite(c_raw) and c_raw > 0.0
                    if raw_ok:
                        has_pre = True
                    if is_raw_hfq[sr, cj] != 0:
                        if raw_ok and has_hfq_factor[sr, cj] != 0:
                            hf = hfq_factor[sr, cj]
                            if np.isfinite(hf) and hf > 0.0:
                                c_hfq = c_raw * hf
                                has_post = True
                            else:
                                c_hfq = np.nan
                        else:
                            c_hfq = np.nan
                    else:
                        if raw_ok:
                            c_hfq = c_raw
                            has_post = True
                        else:
                            c_hfq = np.nan

                    if is_suspended[sr, cj] == 0 and lr <= r < dr:
                        c_act = c_hfq
                        av = float(amount[sr, cj])
                        if np.isfinite(av) and av > 0.0:
                            a_act = av

                # Update MA50 ring
                ps = r % ma_short
                if r >= ma_short:
                    old_s = ring_s[ps]
                    if np.isfinite(old_s):
                        sum_s -= old_s
                    else:
                        nan_s -= 1
                ring_s[ps] = c_act
                c_fin = np.isfinite(c_act)
                if c_fin:
                    sum_s += c_act
                    steps_s += 1
                else:
                    nan_s += 1
                    steps_s = 128

                # Update MA200 ring
                pl = r % ma_long
                if r >= ma_long:
                    old_l = ring_l[pl]
                    if np.isfinite(old_l):
                        sum_l -= old_l
                    else:
                        nan_l -= 1
                ring_l[pl] = c_act
                if c_fin:
                    sum_l += c_act
                    steps_l += 1
                else:
                    nan_l += 1
                    steps_l = 128

                if r >= ma_long - 1 and c_fin and nan_s == 0 and nan_l == 0:
                    if steps_s >= 128:
                        s_acc = 0.0
                        for q in range(ma_short):
                            s_acc += ring_s[q]
                        sum_s = s_acc
                        steps_s = 0
                    if steps_l >= 128:
                        l_acc = 0.0
                        for q in range(ma_long):
                            l_acc += ring_l[q]
                        sum_l = l_acc
                        steps_l = 0
                    ma50_v = sum_s * inv_s
                    ma200_v = sum_l * inv_l
                    c_nb[b, r] += 1
                    if c_act > ma50_v:
                        c_a50[b, r] += 1
                    if c_act > ma200_v:
                        c_a200[b, r] += 1

                if r > 0 and c_fin and np.isfinite(prev_c):
                    if np.isfinite(a_act):
                        c_nf[b, r] += 1
                        c_tot_amt[b, r] += a_act
                        if c_act > prev_c:
                            c_up_amt[b, r] += a_act
                        elif c_act == prev_c:
                            c_up_amt[b, r] += 0.5 * a_act
                    if r >= ret_start and prev_c > 0.0:
                        daily_ret[r - ret_start, j] = (c_act / prev_c - 1.0) * 100.0
                prev_c = c_act

            if has_pre:
                pre_cnt_b += 1
            if has_post:
                post_cnt_b += 1
        c_pre_cov[b] = pre_cnt_b
        c_post_cov[b] = post_cnt_b

    n_breadth = np.zeros(t_out, dtype=np.int64)
    above50 = np.zeros(t_out, dtype=np.int64)
    above200 = np.zeros(t_out, dtype=np.int64)
    n_flow = np.zeros(t_out, dtype=np.int64)
    total_amount = np.zeros(t_out, dtype=np.float64)
    up_amount = np.zeros(t_out, dtype=np.float64)
    pre_covered = 0
    post_covered = 0
    for b in range(n_chunks):
        pre_covered += c_pre_cov[b]
        post_covered += c_post_cov[b]
        for r in range(t_out):
            n_breadth[r] += c_nb[b, r]
            above50[r] += c_a50[b, r]
            above200[r] += c_a200[b, r]
            n_flow[r] += c_nf[b, r]
            total_amount[r] += c_tot_amt[b, r]
            up_amount[r] += c_up_amt[b, r]

    median_ret = np.full(t_out, np.nan, dtype=np.float64)
    if n_ret_rows > 0:
        med_sub = nb_nanmedian_axis1(daily_ret)
        for k in range(n_ret_rows):
            median_ret[ret_start + k] = med_sub[k]

    return n_breadth, above50, above200, n_flow, total_amount, up_amount, median_ret, pre_covered, post_covered


def nb_causal_bias_2d(close: np.ndarray, period: int) -> np.ndarray:
    """Strictly causal per-symbol BIAS(%) over non-NaN bar sequences (matching ctx.history per-symbol dropna)."""
    t_len, n_cols = close.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if period <= 0:
        return out
    inv_p = 1.0 / float(period)
    for j in prange(n_cols):
        ring = np.empty(period, dtype=np.float64)
        cnt = 0
        s = 0.0
        steps = 0
        for i in range(t_len):
            v = close[i, j]
            if not np.isfinite(v):
                continue
            pos = cnt % period
            if cnt >= period:
                s -= ring[pos]
            ring[pos] = v
            s += v
            cnt += 1
            steps += 1
            if cnt >= period:
                if steps >= 128:
                    acc = 0.0
                    for q in range(period):
                        acc += ring[q]
                    s = acc
                    steps = 0
                ma = s * inv_p
                if ma != 0.0:
                    out[i, j] = ((v - ma) / ma) * 100.0
    return out


def nb_causal_sma_2d(close: np.ndarray, period: int) -> np.ndarray:
    """Strictly causal per-symbol SMA over non-NaN bar sequences (matching ctx.history per-symbol bars)."""
    t_len, n_cols = close.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if period <= 0:
        return out
    inv_p = 1.0 / float(period)
    for j in prange(n_cols):
        ring = np.empty(period, dtype=np.float64)
        cnt = 0
        s = 0.0
        steps = 0
        for i in range(t_len):
            v = close[i, j]
            if not np.isfinite(v):
                continue
            pos = cnt % period
            if cnt >= period:
                s -= ring[pos]
            ring[pos] = v
            s += v
            cnt += 1
            steps += 1
            if cnt >= period:
                if steps >= 128:
                    acc = 0.0
                    for q in range(period):
                        acc += ring[q]
                    s = acc
                    steps = 0
                out[i, j] = s * inv_p
    return out


def nb_causal_rsi_2d(close: np.ndarray, period: int) -> np.ndarray:
    """Strictly causal per-symbol Wilder RSI over non-NaN bar sequences (matching indicators.rsi)."""
    t_len, n_cols = close.shape
    out = np.full((t_len, n_cols), np.nan, dtype=np.float64)
    if period <= 0:
        return out
    for j in prange(n_cols):
        cnt = 0
        prev_v = 0.0
        sum_g = 0.0
        sum_l = 0.0
        avg_g = 0.0
        avg_l = 0.0
        for i in range(t_len):
            v = close[i, j]
            if not np.isfinite(v):
                continue
            if cnt == 0:
                prev_v = v
                cnt = 1
                continue
            d = v - prev_v
            prev_v = v
            g = d if d > 0.0 else 0.0
            lo = -d if d < 0.0 else 0.0
            if cnt < period:
                sum_g += g
                sum_l += lo
            elif cnt == period:
                sum_g += g
                sum_l += lo
                avg_g = sum_g / period
                avg_l = sum_l / period
                tot = avg_g + avg_l
                out[i, j] = 50.0 if tot == 0.0 else (100.0 * avg_g / tot)
            else:
                avg_g = (avg_g * (period - 1) + g) / period
                avg_l = (avg_l * (period - 1) + lo) / period
                tot = avg_g + avg_l
                out[i, j] = 50.0 if tot == 0.0 else (100.0 * avg_g / tot)
            cnt += 1
    return out


def nb_bias_2n_entry_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    ma_n: int,
    bias_max: float,
    min_bars: int,
):
    """Strictly causal fused bias_2n_stop entry scanner over zero-copy (T, N) panel views.

    Matches `ctx.causal_indicator_at` bit-for-bit (including carry-forward on missing-bar rows).
    Returns `(entry_mask: uint8[T_eval, N_sym], bias5_out: float64[T_eval, N_sym])`.
    """
    t_len = raw_close.shape[0]
    n_sym = col_idx.shape[0]
    ev0 = eval_start if eval_start >= 0 else 0
    if ev0 > t_len:
        ev0 = t_len
    t_eval = t_len - ev0
    entry_mask = np.zeros((t_eval, n_sym), dtype=np.uint8)
    bias5_out = np.full((t_eval, n_sym), np.nan, dtype=np.float64)
    if t_eval <= 0 or n_sym <= 0 or ma_n <= 0:
        return entry_mask, bias5_out

    has_scale = scale_mat.shape[0] == t_len
    ma_f = float(ma_n)
    block_w = 32
    n_blocks = (n_sym + block_w - 1) // block_w

    for blk in prange(n_blocks):
        j0 = blk * block_w
        j1 = j0 + block_w
        if j1 > n_sym:
            j1 = n_sym
        b_len = j1 - j0
        cjs = np.empty(b_len, dtype=np.int64)
        use_scs = np.zeros(b_len, dtype=np.uint8)
        for k in range(b_len):
            cjs[k] = col_idx[j0 + k]
            if has_scale and force_unit[j0 + k] == 0:
                use_scs[k] = np.uint8(1)
        csum = np.zeros((t_len + 1, b_len), dtype=np.float64)
        cnt = np.zeros(b_len, dtype=np.int32)
        last_hit = np.zeros(b_len, dtype=np.uint8)
        last_bias5 = np.full(b_len, np.nan, dtype=np.float64)

        for i in range(t_len):
            for k in range(b_len):
                cj = cjs[k]
                if cj < 0:
                    continue
                c = raw_close[i, cj]
                if np.isfinite(c):
                    v = c * scale_mat[i, cj] if use_scs[k] != 0 else c
                    ck = cnt[k] + 1
                    cnt[k] = ck
                    csum[ck, k] = csum[ck - 1, k] + v
                    if ck >= min_bars and ck >= ma_n + 1 and ck >= 5:
                        cur_ma5 = (csum[ck, k] - csum[ck - 5, k]) / 5.0
                        cur_ma20 = (csum[ck, k] - csum[ck - ma_n, k]) / ma_f
                        prev_ma20 = (csum[ck - 1, k] - csum[ck - 1 - ma_n, k]) / ma_f
                        cur_bias5 = ((v - cur_ma5) / cur_ma5) * 100.0 if cur_ma5 != 0.0 else np.nan
                        if (
                            v > cur_ma20
                            and cur_ma20 >= prev_ma20
                            and v >= cur_ma5
                            and cur_bias5 <= bias_max
                        ):
                            last_hit[k] = np.uint8(1)
                        else:
                            last_hit[k] = np.uint8(0)
                        last_bias5[k] = cur_bias5
                    else:
                        last_hit[k] = np.uint8(0)
                        last_bias5[k] = np.nan
            if i >= ev0:
                ev_r = i - ev0
                for k in range(b_len):
                    if cjs[k] >= 0:
                        entry_mask[ev_r, j0 + k] = last_hit[k]
                        bias5_out[ev_r, j0 + k] = last_bias5[k]
    return entry_mask, bias5_out


def nb_dual_ma_signal_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    fast: int,
    slow: int,
    min_bars: int,
) -> np.ndarray:
    """Strictly causal fused dual_ma crossover scanner (+1 golden cross, -1 death cross, 0 none)."""
    t_len = raw_close.shape[0]
    n_sym = col_idx.shape[0]
    ev0 = eval_start if eval_start >= 0 else 0
    if ev0 > t_len:
        ev0 = t_len
    t_eval = t_len - ev0
    sig_mat = np.zeros((t_eval, n_sym), dtype=np.int8)
    if t_eval <= 0 or n_sym <= 0 or fast <= 0 or slow <= 0:
        return sig_mat

    has_scale = scale_mat.shape[0] == t_len
    fast_f = float(fast)
    slow_f = float(slow)
    req = min_bars
    if fast + 1 > req:
        req = fast + 1
    if slow + 1 > req:
        req = slow + 1

    for j in prange(n_sym):
        cj = col_idx[j]
        if cj < 0:
            continue
        use_sc = has_scale and (force_unit[j] == 0)
        csum = np.empty(t_len + 1, dtype=np.float64)
        csum[0] = 0.0
        cnt = 0
        last_sig = np.int8(0)
        for i in range(t_len):
            c = raw_close[i, cj]
            if np.isfinite(c):
                v = c * scale_mat[i, cj] if use_sc else c
                cnt += 1
                csum[cnt] = csum[cnt - 1] + v
                if cnt >= req:
                    f1 = (csum[cnt] - csum[cnt - fast]) / fast_f
                    f0 = (csum[cnt - 1] - csum[cnt - 1 - fast]) / fast_f
                    s1 = (csum[cnt] - csum[cnt - slow]) / slow_f
                    s0 = (csum[cnt - 1] - csum[cnt - 1 - slow]) / slow_f
                    if np.isfinite(f0) and np.isfinite(f1) and np.isfinite(s0) and np.isfinite(s1):
                        if f0 <= s0 and f1 > s1:
                            last_sig = np.int8(1)
                        elif f0 >= s0 and f1 < s1:
                            last_sig = np.int8(-1)
                        else:
                            last_sig = np.int8(0)
                    else:
                        last_sig = np.int8(0)
                else:
                    last_sig = np.int8(0)
            if i >= ev0:
                sig_mat[i - ev0, j] = last_sig
    return sig_mat


def nb_rsi_rebound_signal_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    period: int,
    oversold: float,
    overbought: float,
    min_bars: int,
):
    """Strictly causal fused rsi_rebound scanner (bit 0 = oversold buy, bit 1 = overbought sell)."""
    t_len = raw_close.shape[0]
    n_sym = col_idx.shape[0]
    ev0 = eval_start if eval_start >= 0 else 0
    if ev0 > t_len:
        ev0 = t_len
    t_eval = t_len - ev0
    sig_mat = np.zeros((t_eval, n_sym), dtype=np.uint8)
    rsi_out = np.full((t_eval, n_sym), np.nan, dtype=np.float64)
    if t_eval <= 0 or n_sym <= 0 or period <= 0:
        return sig_mat, rsi_out

    has_scale = scale_mat.shape[0] == t_len
    p_f = float(period)
    pm1_f = float(period - 1)

    for j in prange(n_sym):
        cj = col_idx[j]
        if cj < 0:
            continue
        use_sc = has_scale and (force_unit[j] == 0)
        cnt = 0
        prev_v = 0.0
        sum_g = 0.0
        sum_l = 0.0
        avg_g = 0.0
        avg_l = 0.0
        last_sig = np.uint8(0)
        last_rsi = np.nan
        for i in range(t_len):
            c = raw_close[i, cj]
            if np.isfinite(c):
                v = c * scale_mat[i, cj] if use_sc else c
                if cnt == 0:
                    prev_v = v
                    cnt = 1
                    cur_rsi = np.nan
                else:
                    d = v - prev_v
                    prev_v = v
                    g = d if d > 0.0 else 0.0
                    lo = -d if d < 0.0 else 0.0
                    if cnt < period:
                        sum_g += g
                        sum_l += lo
                        cur_rsi = np.nan
                    elif cnt == period:
                        sum_g += g
                        sum_l += lo
                        avg_g = sum_g / p_f
                        avg_l = sum_l / p_f
                        tot = avg_g + avg_l
                        cur_rsi = 50.0 if tot == 0.0 else (100.0 * avg_g / tot)
                    else:
                        avg_g = (avg_g * pm1_f + g) / p_f
                        avg_l = (avg_l * pm1_f + lo) / p_f
                        tot = avg_g + avg_l
                        cur_rsi = 50.0 if tot == 0.0 else (100.0 * avg_g / tot)
                    cnt += 1
                if cnt >= min_bars and np.isfinite(cur_rsi):
                    bits = np.uint8(0)
                    if cur_rsi <= oversold:
                        bits = np.uint8(bits | np.uint8(1))
                    if cur_rsi >= overbought:
                        bits = np.uint8(bits | np.uint8(2))
                    last_sig = bits
                    last_rsi = cur_rsi
                else:
                    last_sig = np.uint8(0)
                    last_rsi = np.nan
            if i >= ev0:
                ev_r = i - ev0
                sig_mat[ev_r, j] = last_sig
                rsi_out[ev_r, j] = last_rsi
    return sig_mat, rsi_out


def nb_panel_gather_and_scale(
    open_s: np.ndarray,
    high_s: np.ndarray,
    low_s: np.ndarray,
    close_s: np.ndarray,
    pre_close_s: np.ndarray,
    up_s: np.ndarray,
    down_s: np.ndarray,
    sf_s: np.ndarray,
    scale_s: np.ndarray,
    vol_s: np.ndarray,
    amt_s: np.ndarray,
    turn_s: np.ndarray,
    pe_s: np.ndarray,
    pb_s: np.ndarray,
    ps_s: np.ndarray,
    pcf_s: np.ndarray,
    tcap_s: np.ndarray,
    fcap_s: np.ndarray,
    susp_s: np.ndarray,
    unav_s: np.ndarray,
    st_s: np.ndarray,
    roe_s: np.ndarray,
    gm_s: np.ndarray,
    revy_s: np.ndarray,
    profy_s: np.ndarray,
    ocf_s: np.ndarray,
    rd_s: np.ndarray,
    pit_proxy_s: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
):
    """Multi-core single-pass MarketFabric -> MarketPanel gather + causal QFQ/HFQ signal scaling."""
    t_src = close_s.shape[0]
    n_out = col_idx.shape[0]
    n_src_rows = src_to_dst_row.shape[0]
    has_scale = scale_s.shape[0] == t_src
    has_pit = roe_s.shape[0] == t_src
    has_proxy = pit_proxy_s.shape[0] == t_src

    open_o = np.empty((t_out, n_out), dtype=np.float64)
    high_o = np.empty((t_out, n_out), dtype=np.float64)
    low_o = np.empty((t_out, n_out), dtype=np.float64)
    close_o = np.empty((t_out, n_out), dtype=np.float64)
    pre_o = np.empty((t_out, n_out), dtype=np.float64)
    up_o = np.empty((t_out, n_out), dtype=np.float64)
    down_o = np.empty((t_out, n_out), dtype=np.float64)
    sf_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_o_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_c_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_h_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_l_o = np.empty((t_out, n_out), dtype=np.float64)
    susp_o = np.empty((t_out, n_out), dtype=np.float64)
    unav_o = np.empty((t_out, n_out), dtype=np.float64)
    st_o = np.empty((t_out, n_out), dtype=np.float64)

    vol_o = np.empty((t_out, n_out), dtype=vol_s.dtype)
    amt_o = np.empty((t_out, n_out), dtype=amt_s.dtype)
    turn_o = np.empty((t_out, n_out), dtype=turn_s.dtype)
    pe_o = np.empty((t_out, n_out), dtype=pe_s.dtype)
    pb_o = np.empty((t_out, n_out), dtype=pb_s.dtype)
    ps_o = np.empty((t_out, n_out), dtype=ps_s.dtype)
    pcf_o = np.empty((t_out, n_out), dtype=pcf_s.dtype)
    tcap_o = np.empty((t_out, n_out), dtype=tcap_s.dtype)
    fcap_o = np.empty((t_out, n_out), dtype=fcap_s.dtype)

    pit_t = t_out if has_pit else 0
    pit_n = n_out if has_pit else 0
    roe_o = np.empty((pit_t, pit_n), dtype=np.float64)
    gm_o = np.empty((pit_t, pit_n), dtype=np.float64)
    revy_o = np.empty((pit_t, pit_n), dtype=np.float64)
    profy_o = np.empty((pit_t, pit_n), dtype=np.float64)
    ocf_o = np.empty((pit_t, pit_n), dtype=np.float64)
    rd_o = np.empty((pit_t, pit_n), dtype=np.float64)

    # Identify and NaN-fill only gap rows (e.g. valuation_only_dates / calendar-only sessions)
    row_hit = np.zeros(t_out, dtype=np.uint8)
    for k in range(n_src_rows):
        rd = src_to_dst_row[k]
        if 0 <= rd < t_out:
            row_hit[rd] = np.uint8(1)
    for rd in range(t_out):
        if row_hit[rd] == 0:
            for j in range(n_out):
                open_o[rd, j] = np.nan
                high_o[rd, j] = np.nan
                low_o[rd, j] = np.nan
                close_o[rd, j] = np.nan
                pre_o[rd, j] = np.nan
                up_o[rd, j] = np.nan
                down_o[rd, j] = np.nan
                sf_o[rd, j] = np.nan
                sig_o_o[rd, j] = np.nan
                sig_c_o[rd, j] = np.nan
                sig_h_o[rd, j] = np.nan
                sig_l_o[rd, j] = np.nan
                susp_o[rd, j] = np.nan
                unav_o[rd, j] = np.nan
                st_o[rd, j] = np.nan
                vol_o[rd, j] = np.nan
                amt_o[rd, j] = np.nan
                turn_o[rd, j] = np.nan
                pe_o[rd, j] = np.nan
                pb_o[rd, j] = np.nan
                ps_o[rd, j] = np.nan
                pcf_o[rd, j] = np.nan
                tcap_o[rd, j] = np.nan
                fcap_o[rd, j] = np.nan
                if has_pit:
                    roe_o[rd, j] = np.nan
                    gm_o[rd, j] = np.nan
                    revy_o[rd, j] = np.nan
                    profy_o[rd, j] = np.nan
                    ocf_o[rd, j] = np.nan
                    rd_o[rd, j] = np.nan

    row_proxy = np.zeros(n_src_rows, dtype=np.uint8)

    for k in prange(n_src_rows):
        rd = src_to_dst_row[k]
        if rd < 0 or rd >= t_out:
            continue
        rs = r_start + k
        p_hit = np.uint8(0)
        for j in range(n_out):
            cj = col_idx[j]
            if cj >= 0:
                op = open_s[rs, cj]
                hi = high_s[rs, cj]
                lo = low_s[rs, cj]
                cl = close_s[rs, cj]
                open_o[rd, j] = op
                high_o[rd, j] = hi
                low_o[rd, j] = lo
                close_o[rd, j] = cl
                pre_o[rd, j] = pre_close_s[rs, cj]
                up_o[rd, j] = up_s[rs, cj]
                down_o[rd, j] = down_s[rs, cj]
                sf_o[rd, j] = sf_s[rs, cj]
                if has_scale and force_unit[j] == 0:
                    sc = scale_s[rs, cj]
                    sig_o_o[rd, j] = op * sc
                    sig_c_o[rd, j] = cl * sc
                    sig_h_o[rd, j] = hi * sc
                    sig_l_o[rd, j] = lo * sc
                else:
                    sig_o_o[rd, j] = op
                    sig_c_o[rd, j] = cl
                    sig_h_o[rd, j] = hi
                    sig_l_o[rd, j] = lo
                susp_o[rd, j] = 1.0 if susp_s[rs, cj] != 0 else 0.0
                unav_o[rd, j] = 1.0 if unav_s[rs, cj] != 0 else 0.0
                st_o[rd, j] = 1.0 if st_s[rs, cj] != 0 else 0.0
                vol_o[rd, j] = vol_s[rs, cj]
                amt_o[rd, j] = amt_s[rs, cj]
                turn_o[rd, j] = turn_s[rs, cj]
                pe_o[rd, j] = pe_s[rs, cj]
                pb_o[rd, j] = pb_s[rs, cj]
                ps_o[rd, j] = ps_s[rs, cj]
                pcf_o[rd, j] = pcf_s[rs, cj]
                tcap_o[rd, j] = tcap_s[rs, cj]
                fcap_o[rd, j] = fcap_s[rs, cj]
                if has_pit:
                    roe_o[rd, j] = roe_s[rs, cj]
                    gm_o[rd, j] = gm_s[rs, cj]
                    revy_o[rd, j] = revy_s[rs, cj]
                    profy_o[rd, j] = profy_s[rs, cj]
                    ocf_o[rd, j] = ocf_s[rs, cj]
                    rd_o[rd, j] = rd_s[rs, cj]
                    if has_proxy and p_hit == 0 and pit_proxy_s[rs, cj] != 0:
                        p_hit = np.uint8(1)
            else:
                open_o[rd, j] = np.nan
                high_o[rd, j] = np.nan
                low_o[rd, j] = np.nan
                close_o[rd, j] = np.nan
                pre_o[rd, j] = np.nan
                up_o[rd, j] = np.nan
                down_o[rd, j] = np.nan
                sf_o[rd, j] = 1.0
                sig_o_o[rd, j] = np.nan
                sig_c_o[rd, j] = np.nan
                sig_h_o[rd, j] = np.nan
                sig_l_o[rd, j] = np.nan
                susp_o[rd, j] = 0.0
                unav_o[rd, j] = 0.0
                st_o[rd, j] = 0.0
                vol_o[rd, j] = np.nan
                amt_o[rd, j] = np.nan
                turn_o[rd, j] = np.nan
                pe_o[rd, j] = np.nan
                pb_o[rd, j] = np.nan
                ps_o[rd, j] = np.nan
                pcf_o[rd, j] = np.nan
                tcap_o[rd, j] = np.nan
                fcap_o[rd, j] = np.nan
                if has_pit:
                    roe_o[rd, j] = np.nan
                    gm_o[rd, j] = np.nan
                    revy_o[rd, j] = np.nan
                    profy_o[rd, j] = np.nan
                    ocf_o[rd, j] = np.nan
                    rd_o[rd, j] = np.nan
        row_proxy[k] = p_hit

    col_has_bar = np.zeros(n_out, dtype=np.uint8)
    for j in prange(n_out):
        for rd in range(t_out):
            if np.isfinite(close_o[rd, j]):
                col_has_bar[j] = np.uint8(1)
                break

    proxy_any = False
    if has_proxy:
        for k in range(n_src_rows):
            if row_proxy[k] != 0:
                proxy_any = True
                break

    return (
        open_o, high_o, low_o, close_o, pre_o, up_o, down_o, sf_o,
        sig_o_o, sig_c_o, sig_h_o, sig_l_o, susp_o, unav_o, st_o,
        vol_o, amt_o, turn_o, pe_o, pb_o, ps_o, pcf_o, tcap_o, fcap_o,
        roe_o, gm_o, revy_o, profy_o, ocf_o, rd_o,
        col_has_bar, proxy_any,
    )


def nb_build_classification_ids(
    n_dates: int,
    base_sec_id: np.ndarray,
    base_ind_id: np.ndarray,
    tl_offsets: np.ndarray,
    tl_first: np.ndarray,
    tl_stop: np.ndarray,
    tl_sec_id: np.ndarray,
    tl_ind_id: np.ndarray,
    val_ind_mat: np.ndarray,
    sec_label_of_vocab: np.ndarray,
    fwl_of_vocab: np.ndarray,
):
    """Build exact (T, N) int32 sector, pit_industry, pre_sector (0-based), and FWL industry matrices."""
    n_syms = base_sec_id.shape[0]
    has_val = val_ind_mat.shape[0] == n_dates and n_dates > 0
    sec_out = np.empty((n_dates, n_syms), dtype=np.int32)
    ind_out = np.empty((n_dates, n_syms), dtype=np.int32)
    pre_sec_out = np.empty((n_dates, n_syms), dtype=np.int32)
    fwl_ind_out = np.empty((n_dates, n_syms), dtype=np.int32)
    if n_dates == 0 or n_syms == 0:
        return sec_out, ind_out, pre_sec_out, fwl_ind_out

    for j in prange(n_syms):
        b_sec = base_sec_id[j]
        b_ind = base_ind_id[j]
        for r in range(n_dates):
            sec_out[r, j] = b_sec
            ind_out[r, j] = b_ind

        k0 = tl_offsets[j]
        k1 = tl_offsets[j + 1]
        if has_val and b_sec == 1:
            end_r = tl_first[k0] if k1 > k0 else n_dates
            if end_r > n_dates:
                end_r = n_dates
            prev_first = -1
            prev_val = np.int32(1)
            for r in range(end_r):
                vid = val_ind_mat[r, j]
                if vid != 0:
                    sl = sec_label_of_vocab[vid]
                    if sl != 1:
                        if prev_first >= 0:
                            for q in range(prev_first, r):
                                sec_out[q, j] = prev_val
                                ind_out[q, j] = prev_val
                        prev_first = r
                        prev_val = sl
            if prev_first >= 0:
                for q in range(prev_first, end_r):
                    sec_out[q, j] = prev_val
                    ind_out[q, j] = prev_val

        for k in range(k0, k1):
            f_r = tl_first[k]
            s_r = tl_stop[k]
            if f_r < 0:
                f_r = 0
            if s_r > n_dates:
                s_r = n_dates
            sv = tl_sec_id[k]
            iv = tl_ind_id[k]
            for r in range(f_r, s_r):
                sec_out[r, j] = sv
                ind_out[r, j] = iv

        if has_val:
            for r in range(n_dates):
                vid = val_ind_mat[r, j]
                if vid != 0:
                    ind_out[r, j] = vid

        for r in range(n_dates):
            pre_sec_out[r, j] = sec_out[r, j] - 1
            fwl_ind_out[r, j] = fwl_of_vocab[ind_out[r, j]]

    return sec_out, ind_out, pre_sec_out, fwl_ind_out


def nb_panel_gather_core(
    open_s: np.ndarray,
    high_s: np.ndarray,
    low_s: np.ndarray,
    close_s: np.ndarray,
    pre_close_s: np.ndarray,
    up_s: np.ndarray,
    down_s: np.ndarray,
    sf_s: np.ndarray,
    scale_s: np.ndarray,
    vol_s: np.ndarray,
    amt_s: np.ndarray,
    susp_s: np.ndarray,
    unav_s: np.ndarray,
    st_s: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
):
    """L1-DTLB-friendly multi-core gather of core 16 MarketPanel arrays (<=8 concurrent streams per pass)."""
    t_src = close_s.shape[0]
    n_out = col_idx.shape[0]
    n_src_rows = src_to_dst_row.shape[0]
    has_scale = scale_s.shape[0] == t_src

    open_o = np.empty((t_out, n_out), dtype=np.float64)
    high_o = np.empty((t_out, n_out), dtype=np.float64)
    low_o = np.empty((t_out, n_out), dtype=np.float64)
    close_o = np.empty((t_out, n_out), dtype=np.float64)
    pre_o = np.empty((t_out, n_out), dtype=np.float64)
    up_o = np.empty((t_out, n_out), dtype=np.float64)
    down_o = np.empty((t_out, n_out), dtype=np.float64)
    sf_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_o_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_c_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_h_o = np.empty((t_out, n_out), dtype=np.float64)
    sig_l_o = np.empty((t_out, n_out), dtype=np.float64)
    susp_o = np.empty((t_out, n_out), dtype=np.float64)
    unav_o = np.empty((t_out, n_out), dtype=np.float64)
    st_o = np.empty((t_out, n_out), dtype=np.float64)
    vol_o = np.empty((t_out, n_out), dtype=vol_s.dtype)
    amt_o = np.empty((t_out, n_out), dtype=amt_s.dtype)

    row_hit = np.zeros(t_out, dtype=np.uint8)
    for k in range(n_src_rows):
        rd = src_to_dst_row[k]
        if 0 <= rd < t_out:
            row_hit[rd] = np.uint8(1)
    for rd in range(t_out):
        if row_hit[rd] == 0:
            for j in range(n_out):
                open_o[rd, j] = np.nan
                high_o[rd, j] = np.nan
                low_o[rd, j] = np.nan
                close_o[rd, j] = np.nan
                pre_o[rd, j] = np.nan
                up_o[rd, j] = np.nan
                down_o[rd, j] = np.nan
                sf_o[rd, j] = np.nan
                sig_o_o[rd, j] = np.nan
                sig_c_o[rd, j] = np.nan
                sig_h_o[rd, j] = np.nan
                sig_l_o[rd, j] = np.nan
                susp_o[rd, j] = np.nan
                unav_o[rd, j] = np.nan
                st_o[rd, j] = np.nan
                vol_o[rd, j] = np.nan
                amt_o[rd, j] = np.nan

    # Pass 1: close/high/low + signal_close/signal_high/signal_low (reuses scale_s in L1 cache; 7 streams!)
    for k in prange(n_src_rows):
        rd = src_to_dst_row[k]
        if rd < 0 or rd >= t_out:
            continue
        rs = r_start + k
        for j in range(n_out):
            cj = col_idx[j]
            if cj >= 0:
                hi = high_s[rs, cj]
                lo = low_s[rs, cj]
                cl = close_s[rs, cj]
                high_o[rd, j] = hi
                low_o[rd, j] = lo
                close_o[rd, j] = cl
                if has_scale and force_unit[j] == 0:
                    sc = scale_s[rs, cj]
                    sig_c_o[rd, j] = cl * sc
                    sig_h_o[rd, j] = hi * sc
                    sig_l_o[rd, j] = lo * sc
                else:
                    sig_c_o[rd, j] = cl
                    sig_h_o[rd, j] = hi
                    sig_l_o[rd, j] = lo
            else:
                high_o[rd, j] = np.nan
                low_o[rd, j] = np.nan
                close_o[rd, j] = np.nan
                sig_c_o[rd, j] = np.nan
                sig_h_o[rd, j] = np.nan
                sig_l_o[rd, j] = np.nan

    # Pass 2: open, signal_open, pre_close, up_limit, down_limit, share_factor (6 write streams!)
    for k in prange(n_src_rows):
        rd = src_to_dst_row[k]
        if rd < 0 or rd >= t_out:
            continue
        rs = r_start + k
        for j in range(n_out):
            cj = col_idx[j]
            if cj >= 0:
                op = open_s[rs, cj]
                open_o[rd, j] = op
                if has_scale and force_unit[j] == 0:
                    sig_o_o[rd, j] = op * scale_s[rs, cj]
                else:
                    sig_o_o[rd, j] = op
                pre_o[rd, j] = pre_close_s[rs, cj]
                up_o[rd, j] = up_s[rs, cj]
                down_o[rd, j] = down_s[rs, cj]
                sf_o[rd, j] = sf_s[rs, cj]
            else:
                open_o[rd, j] = np.nan
                sig_o_o[rd, j] = np.nan
                pre_o[rd, j] = np.nan
                up_o[rd, j] = np.nan
                down_o[rd, j] = np.nan
                sf_o[rd, j] = 1.0

    # Pass 3: volume, amount, is_suspended, execution_unavailable, is_st (5 write streams!)
    for k in prange(n_src_rows):
        rd = src_to_dst_row[k]
        if rd < 0 or rd >= t_out:
            continue
        rs = r_start + k
        for j in range(n_out):
            cj = col_idx[j]
            if cj >= 0:
                vol_o[rd, j] = vol_s[rs, cj]
                amt_o[rd, j] = amt_s[rs, cj]
                susp_o[rd, j] = 1.0 if susp_s[rs, cj] != 0 else 0.0
                unav_o[rd, j] = 1.0 if unav_s[rs, cj] != 0 else 0.0
                st_o[rd, j] = 1.0 if st_s[rs, cj] != 0 else 0.0
            else:
                vol_o[rd, j] = np.nan
                amt_o[rd, j] = np.nan
                susp_o[rd, j] = 0.0
                unav_o[rd, j] = 0.0
                st_o[rd, j] = 0.0

    col_has_bar = np.zeros(n_out, dtype=np.uint8)
    for j in prange(n_out):
        for rd in range(t_out):
            if np.isfinite(close_o[rd, j]):
                col_has_bar[j] = np.uint8(1)
                break

    return (
        open_o, high_o, low_o, close_o, pre_o, up_o, down_o, sf_o,
        sig_o_o, sig_c_o, sig_h_o, sig_l_o, susp_o, unav_o, st_o,
        vol_o, amt_o, col_has_bar,
    )


def nb_gather_single_field(
    src: np.ndarray,
    col_idx: np.ndarray,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
) -> np.ndarray:
    """On-demand 16-core gather of a single float32/float64 2D field from MarketFabric (~1.5ms)."""
    n_out = col_idx.shape[0]
    n_src_rows = src_to_dst_row.shape[0]
    out = np.empty((t_out, n_out), dtype=src.dtype)
    row_hit = np.zeros(t_out, dtype=np.uint8)
    for k in range(n_src_rows):
        rd = src_to_dst_row[k]
        if 0 <= rd < t_out:
            row_hit[rd] = np.uint8(1)
    for rd in range(t_out):
        if row_hit[rd] == 0:
            for j in range(n_out):
                out[rd, j] = np.nan
    for k in prange(n_src_rows):
        rd = src_to_dst_row[k]
        if rd < 0 or rd >= t_out:
            continue
        rs = r_start + k
        for j in range(n_out):
            cj = col_idx[j]
            out[rd, j] = src[rs, cj] if cj >= 0 else np.nan
    return out


def nb_check_bool_any_sub(
    src_bool: np.ndarray,
    col_idx: np.ndarray,
    r_start: int,
    n_src_rows: int,
) -> bool:
    """Zero-allocation multi-core boolean any() check on a [r_start:r_start+n_src_rows, col_idx] view."""
    n_out = col_idx.shape[0]
    if n_src_rows <= 0 or n_out <= 0 or src_bool.shape[0] < r_start + n_src_rows:
        return False
    hits = np.zeros(n_src_rows, dtype=np.uint8)
    for k in prange(n_src_rows):
        rs = r_start + k
        for j in range(n_out):
            cj = col_idx[j]
            if cj >= 0 and src_bool[rs, cj] != 0:
                hits[k] = np.uint8(1)
                break
    for k in range(n_src_rows):
        if hits[k] != 0:
            return True
    return False


def nb_pct_change_lag_2d(
    num: np.ndarray,
    den_base: np.ndarray,
    num_lag: int,
    den_lag: int,
    invert: bool,
) -> np.ndarray:
    """Single-allocation 16-core percentage change: ((num[i-num_lag] / den[i-den_lag]) - 1)*100 (or (1 - r)*100)."""
    t_len, n_cols = num.shape
    out = np.empty((t_len, n_cols), dtype=np.float64)
    min_i = num_lag if num_lag >= den_lag else den_lag
    if min_i > t_len:
        min_i = t_len
    for i in range(min_i):
        for j in range(n_cols):
            out[i, j] = np.nan
    for i in prange(min_i, t_len):
        in_r = i - num_lag
        id_r = i - den_lag
        for j in range(n_cols):
            nv = float(num[in_r, j])
            dv = float(den_base[id_r, j])
            if np.isfinite(nv) and np.isfinite(dv) and dv != 0.0:
                ratio = nv / dv
                out[i, j] = (1.0 - ratio) * 100.0 if invert else (ratio - 1.0) * 100.0
            else:
                out[i, j] = np.nan
    return out


def nb_composite_score_2d(
    stack: np.ndarray,
    weights: np.ndarray,
    directions: np.ndarray,
    abs_weights: np.ndarray,
    min_cov_thresh: float,
    require_all: bool = False,
) -> np.ndarray:
    """Single-allocation 16-core weighted composite factor score with min_coverage threshold."""
    n_f, t_len, n_cols = stack.shape
    out = np.empty((t_len, n_cols), dtype=np.float64)
    for i in prange(t_len):
        for j in range(n_cols):
            denom = 0.0
            numer = 0.0
            missing = False
            for k in range(n_f):
                v = stack[k, i, j]
                if np.isfinite(v):
                    denom += abs_weights[k]
                    numer += (v * weights[k]) * directions[k]
                elif abs_weights[k] > 0.0:
                    missing = True
            covered = not missing if require_all else denom >= min_cov_thresh
            if denom > 0.0 and covered and np.isfinite(numer) and np.isfinite(denom):
                out[i, j] = numer / denom
            else:
                out[i, j] = np.nan
    return out


def nb_audit_listing_counts(
    raw_close: np.ndarray,
    valid_cal_pos: np.ndarray,
    valid_cal_rows: np.ndarray,
    u_cols: np.ndarray,
    starts: np.ndarray,
    stops: np.ndarray,
) -> np.ndarray:
    """L1-cache-friendly row-major tiled count of finite daily bars within [start, stop) per symbol."""
    n_u = u_cols.shape[0]
    n_vc = valid_cal_pos.shape[0]
    present = np.zeros(n_u, dtype=np.int32)
    if n_u == 0 or n_vc == 0:
        return present
    block_w = 64
    n_blocks = (n_u + block_w - 1) // block_w
    for b_idx in prange(n_blocks):
        j0 = b_idx * block_w
        j1 = j0 + block_w
        if j1 > n_u:
            j1 = n_u
        for k in range(n_vc):
            cal_p = valid_cal_pos[k]
            rs = valid_cal_rows[k]
            for u in range(j0, j1):
                cj = u_cols[u]
                if cj >= 0 and starts[u] <= cal_p < stops[u]:
                    if np.isfinite(raw_close[rs, cj]):
                        present[u] += 1
    return present


def nb_fabric_eval_scan(
    raw_close: np.ndarray,
    exec_unav: np.ndarray,
    eval_start: int,
    col_idx: np.ndarray,
    check_unav: bool,
):
    """Zero-allocation row-major scan for eval_observed_dts and execution_unavailable summary."""
    t_tot = raw_close.shape[0]
    n_sym = col_idx.shape[0]
    t_eval = t_tot - eval_start if t_tot > eval_start else 0
    any_row = np.zeros(t_eval, dtype=np.uint8)
    unav_days = np.zeros(n_sym, dtype=np.int32)
    unav_first = np.full(n_sym, -1, dtype=np.int32)
    unav_last = np.full(n_sym, -1, dtype=np.int32)
    if t_eval <= 0 or n_sym <= 0:
        return any_row, unav_days, unav_first, unav_last

    for r in prange(t_eval):
        rs = eval_start + r
        for j in range(n_sym):
            cj = col_idx[j]
            if cj >= 0 and np.isfinite(raw_close[rs, cj]):
                any_row[r] = np.uint8(1)
                break

    if check_unav:
        block_w = 64
        n_blocks = (n_sym + block_w - 1) // block_w
        for b_idx in prange(n_blocks):
            j0 = b_idx * block_w
            j1 = j0 + block_w
            if j1 > n_sym:
                j1 = n_sym
            for r in range(t_eval):
                rs = eval_start + r
                for j in range(j0, j1):
                    cj = col_idx[j]
                    if cj >= 0 and exec_unav[rs, cj] != 0 and np.isfinite(raw_close[rs, cj]):
                        if unav_days[j] == 0:
                            unav_first[j] = r
                        unav_days[j] += 1
                        unav_last[j] = r

    return any_row, unav_days, unav_first, unav_last


def nb_eval_batch_buys_day(
    hits_j: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    list_row: np.ndarray,
    delist_row: np.ndarray,
    step_arr: np.ndarray,
    retired_mask: np.ndarray,
    r_today: int,
    r_close: np.ndarray,
    r_open: np.ndarray,
    r_low: np.ndarray,
    r_up: np.ndarray,
    r_vol: np.ndarray,
    r_susp: np.ndarray,
    r_unav: np.ndarray,
    r_scale: np.ndarray,
    allow_adj_exec: bool,
    is_cn_board: bool,
    delta_hi: float,
    budget_hi: float,
    slip_mult: float,
):
    """Single-pass zero-temp-array evaluation of daily batch buy candidates."""
    n_h = hits_j.shape[0]
    defer_buf = np.empty(n_h, dtype=np.int64)
    keep_j = np.empty(n_h, dtype=np.int64)
    keep_op = np.empty(n_h, dtype=np.float64)
    keep_qty = np.empty(n_h, dtype=np.float64)
    keep_status = np.empty(n_h, dtype=np.uint8)
    keep_up = np.empty(n_h, dtype=np.float64)
    n_defer = 0
    n_keep = 0
    has_scale_arr = allow_adj_exec and r_scale.shape[0] > 0

    for idx in range(n_h):
        j = hits_j[idx]
        cj = col_idx[j]
        if cj < 0 or retired_mask[j] != 0 or r_today >= delist_row[j]:
            continue
        if r_today < list_row[j]:
            defer_buf[n_defer] = j
            n_defer += 1
            continue
        c_val = float(r_close[cj])
        if not np.isfinite(c_val):
            defer_buf[n_defer] = j
            n_defer += 1
            continue

        op = float(r_open[cj])
        use_sc = has_scale_arr and force_unit[j] == 0
        sc = float(r_scale[cj]) if use_sc else 1.0
        if allow_adj_exec:
            if use_sc:
                op *= sc
            is_unav = False
        else:
            is_unav = r_unav[cj] != 0

        if is_unav:
            keep_j[n_keep] = j
            keep_op[n_keep] = op
            keep_qty[n_keep] = 0.0
            keep_status[n_keep] = np.uint8(1)
            keep_up[n_keep] = 0.0
            n_keep += 1
            continue

        if (not np.isfinite(op)) or op <= 0.0 or delta_hi < 1e-6:
            continue
        req = budget_hi / (op * slip_mult)
        step = step_arr[j]
        if step > 0.0 and req < step - 1e-8:
            continue
        if step > 0.0:
            fl = np.floor((req + 1e-9) / step)
            qty = (fl if fl > 0.0 else 0.0) * step
        else:
            qty = req if req > 0.0 else 0.0
        if qty <= 1e-12:
            continue

        vol = float(r_vol[cj])
        if r_susp[cj] != 0 or (not np.isfinite(vol)) or vol <= 0.0:
            st_code = np.uint8(2)
            up_out = 0.0
        elif is_cn_board:
            up_v = float(r_up[cj])
            if use_sc:
                up_v *= sc
            if np.isfinite(up_v) and up_v > 0.0:
                if abs(op - up_v) <= 1e-4:
                    st_code = np.uint8(3)
                    up_out = up_v
                else:
                    st_code = np.uint8(0)
                    up_out = 0.0
            else:
                st_code = np.uint8(0)
                up_out = 0.0
        else:
            st_code = np.uint8(0)
            up_out = 0.0

        keep_j[n_keep] = j
        keep_op[n_keep] = op
        keep_qty[n_keep] = np.round(qty, 6)
        keep_status[n_keep] = st_code
        keep_up[n_keep] = up_out
        n_keep += 1

    return (
        defer_buf[:n_defer],
        keep_j[:n_keep],
        keep_op[:n_keep],
        keep_qty[:n_keep],
        keep_status[:n_keep],
        keep_up[:n_keep],
    )


def nb_accum_reject_summary(
    js: np.ndarray,
    status: np.ndarray,
    dt_idx: int,
    mh_cnt: np.ndarray,
    mh_first: np.ndarray,
    mh_last: np.ndarray,
) -> bool:
    """Accumulate status==0 (maxHoldings) reject counts & date bounds in O(1) integer arrays."""
    has_other = False
    n = js.shape[0]
    for k in range(n):
        if status[k] == 0:
            j = js[k]
            if mh_cnt[j] == 0:
                mh_first[j] = dt_idx
            mh_cnt[j] += 1
            mh_last[j] = dt_idx
        else:
            has_other = True
    return has_other


_NUMBA_COMPILE_LOCK = threading.Lock()


def _get_numba_kernels() -> dict[str, Any] | None:
    global _NB_KERNELS
    if _NB_KERNELS is not None:
        return _NB_KERNELS
    with _NUMBA_COMPILE_LOCK:
        if _NB_KERNELS is not None:
            return _NB_KERNELS
        nb = _load_numba()
        if nb is None:
            return None

        g = globals()
        g["prange"] = nb.prange
        if not hasattr(g["nb_ema"], "signatures"):
            g["nb_ema"] = nb.njit(parallel=False, cache=True)(g["nb_ema"])
        if not hasattr(g["_nb_select_kth"], "signatures"):
            g["_nb_select_kth"] = nb.njit(parallel=False, cache=True)(g["_nb_select_kth"])
        if not hasattr(g["_nb_quickselect_median"], "signatures"):
            g["_nb_quickselect_median"] = nb.njit(parallel=False, cache=True)(g["_nb_quickselect_median"])
        if not hasattr(g["nb_boll"], "signatures"):
            g["nb_boll"] = nb.njit(parallel=False, cache=True)(g["nb_boll"])
        if not hasattr(g["nb_rsi_1d"], "signatures"):
            g["nb_rsi_1d"] = nb.njit(parallel=False, cache=True)(g["nb_rsi_1d"])
        if not hasattr(g["nb_kdj"], "signatures"):
            g["nb_kdj"] = nb.njit(parallel=False, cache=True)(g["nb_kdj"])
        if not hasattr(g["nb_atr"], "signatures"):
            g["nb_atr"] = nb.njit(parallel=False, cache=True)(g["nb_atr"])
        if not hasattr(g["nb_rsi_panel"], "signatures"):
            g["nb_rsi_panel"] = nb.njit(parallel=True, cache=True)(g["nb_rsi_panel"])
        if not hasattr(g["nb_mad_winsorize_panel"], "signatures"):
            g["nb_mad_winsorize_panel"] = nb.njit(parallel=True, cache=True)(g["nb_mad_winsorize_panel"])
        if not hasattr(g["nb_standardize_zscore"], "signatures"):
            g["nb_standardize_zscore"] = nb.njit(parallel=True, cache=True)(g["nb_standardize_zscore"])
        if not hasattr(g["nb_standardize_rank"], "signatures"):
            g["nb_standardize_rank"] = nb.njit(parallel=True, cache=True)(g["nb_standardize_rank"])
        if not hasattr(g["nb_neutralize_fwl"], "signatures"):
            g["nb_neutralize_fwl"] = nb.njit(parallel=True, cache=True)(g["nb_neutralize_fwl"])
        if not hasattr(g["nb_rolling_max_2d"], "signatures"):
            g["nb_rolling_max_2d"] = nb.njit(parallel=True, cache=True)(g["nb_rolling_max_2d"])
        if not hasattr(g["nb_rolling_mean_std_2d"], "signatures"):
            g["nb_rolling_mean_std_2d"] = nb.njit(parallel=True, cache=True)(g["nb_rolling_mean_std_2d"])
        if not hasattr(g["nb_rolling_median_2d"], "signatures"):
            g["nb_rolling_median_2d"] = nb.njit(parallel=True, cache=True)(g["nb_rolling_median_2d"])
        if not hasattr(g["nb_fused_preprocess_factor"], "signatures"):
            g["nb_fused_preprocess_factor"] = nb.njit(parallel=True, cache=True)(g["nb_fused_preprocess_factor"])
        if not hasattr(g["_nb_corr_1d"], "signatures"):
            g["_nb_corr_1d"] = nb.njit(parallel=False, cache=True)(g["_nb_corr_1d"])
        if not hasattr(g["_nb_avg_ranks_into"], "signatures"):
            g["_nb_avg_ranks_into"] = nb.njit(parallel=False, cache=True)(g["_nb_avg_ranks_into"])
        if not hasattr(g["nb_ic_and_quantiles_panel"], "signatures"):
            g["nb_ic_and_quantiles_panel"] = nb.njit(parallel=True, cache=True)(g["nb_ic_and_quantiles_panel"])
        if not hasattr(g["nb_nanmedian_axis1"], "signatures"):
            g["nb_nanmedian_axis1"] = nb.njit(parallel=True, cache=True)(g["nb_nanmedian_axis1"])
        if not hasattr(g["nb_find_last_bar_rows"], "signatures"):
            g["nb_find_last_bar_rows"] = nb.njit(parallel=False, cache=True)(g["nb_find_last_bar_rows"])
        if not hasattr(g["nb_fused_breadth_bf"], "signatures"):
            g["nb_fused_breadth_bf"] = nb.njit(parallel=True, cache=True)(g["nb_fused_breadth_bf"])
        if not hasattr(g["nb_causal_bias_2d"], "signatures"):
            g["nb_causal_bias_2d"] = nb.njit(parallel=True, cache=True)(g["nb_causal_bias_2d"])
        if not hasattr(g["nb_causal_sma_2d"], "signatures"):
            g["nb_causal_sma_2d"] = nb.njit(parallel=True, cache=True)(g["nb_causal_sma_2d"])
        if not hasattr(g["nb_causal_rsi_2d"], "signatures"):
            g["nb_causal_rsi_2d"] = nb.njit(parallel=True, cache=True)(g["nb_causal_rsi_2d"])
        if not hasattr(g["nb_bias_2n_entry_scan"], "signatures"):
            g["nb_bias_2n_entry_scan"] = nb.njit(parallel=True, cache=True)(g["nb_bias_2n_entry_scan"])
        if not hasattr(g["nb_dual_ma_signal_scan"], "signatures"):
            g["nb_dual_ma_signal_scan"] = nb.njit(parallel=True, cache=True)(g["nb_dual_ma_signal_scan"])
        if not hasattr(g["nb_rsi_rebound_signal_scan"], "signatures"):
            g["nb_rsi_rebound_signal_scan"] = nb.njit(parallel=True, cache=True)(g["nb_rsi_rebound_signal_scan"])
        if not hasattr(g["nb_panel_gather_and_scale"], "signatures"):
            g["nb_panel_gather_and_scale"] = nb.njit(parallel=True, cache=True)(g["nb_panel_gather_and_scale"])
        if not hasattr(g["nb_build_classification_ids"], "signatures"):
            g["nb_build_classification_ids"] = nb.njit(parallel=True, cache=True)(g["nb_build_classification_ids"])
        if not hasattr(g["nb_audit_listing_counts"], "signatures"):
            g["nb_audit_listing_counts"] = nb.njit(parallel=True, cache=True)(g["nb_audit_listing_counts"])
        if not hasattr(g["nb_panel_gather_core"], "signatures"):
            g["nb_panel_gather_core"] = nb.njit(parallel=True, cache=True)(g["nb_panel_gather_core"])
        if not hasattr(g["nb_gather_single_field"], "signatures"):
            g["nb_gather_single_field"] = nb.njit(parallel=True, cache=True)(g["nb_gather_single_field"])
        if not hasattr(g["nb_check_bool_any_sub"], "signatures"):
            g["nb_check_bool_any_sub"] = nb.njit(parallel=True, cache=True)(g["nb_check_bool_any_sub"])
        if not hasattr(g["nb_pct_change_lag_2d"], "signatures"):
            g["nb_pct_change_lag_2d"] = nb.njit(parallel=True, cache=True)(g["nb_pct_change_lag_2d"])
        if not hasattr(g["nb_composite_score_2d"], "signatures"):
            g["nb_composite_score_2d"] = nb.njit(parallel=True, cache=True)(g["nb_composite_score_2d"])
        if not hasattr(g["nb_fabric_eval_scan"], "signatures"):
            g["nb_fabric_eval_scan"] = nb.njit(parallel=True, cache=True)(g["nb_fabric_eval_scan"])
        if not hasattr(g["nb_eval_batch_buys_day"], "signatures"):
            g["nb_eval_batch_buys_day"] = nb.njit(parallel=False, cache=True)(g["nb_eval_batch_buys_day"])
        if not hasattr(g["nb_accum_reject_summary"], "signatures"):
            g["nb_accum_reject_summary"] = nb.njit(parallel=False, cache=True)(g["nb_accum_reject_summary"])
        kernels = {
            "ema": nb_ema,
            "boll": nb_boll,
            "rsi_1d": nb_rsi_1d,
            "kdj": nb_kdj,
            "atr": nb_atr,
            "rsi_panel": nb_rsi_panel,
            "mad_winsorize_panel": nb_mad_winsorize_panel,
            "standardize_zscore": nb_standardize_zscore,
            "standardize_rank": nb_standardize_rank,
            "neutralize_fwl": nb_neutralize_fwl,
            "rolling_max_2d": nb_rolling_max_2d,
            "rolling_mean_std_2d": nb_rolling_mean_std_2d,
            "rolling_median_2d": nb_rolling_median_2d,
            "fused_preprocess_factor": nb_fused_preprocess_factor,
            "ic_and_quantiles_panel": nb_ic_and_quantiles_panel,
            "nanmedian_axis1": nb_nanmedian_axis1,
            "find_last_bar_rows": nb_find_last_bar_rows,
            "fused_breadth_bf": nb_fused_breadth_bf,
            "causal_bias_2d": nb_causal_bias_2d,
            "causal_sma_2d": nb_causal_sma_2d,
            "causal_rsi_2d": nb_causal_rsi_2d,
            "bias_2n_entry_scan": nb_bias_2n_entry_scan,
            "dual_ma_signal_scan": nb_dual_ma_signal_scan,
            "rsi_rebound_signal_scan": nb_rsi_rebound_signal_scan,
            "panel_gather_and_scale": nb_panel_gather_and_scale,
            "panel_gather_core": nb_panel_gather_core,
            "gather_single_field": nb_gather_single_field,
            "check_bool_any_sub": nb_check_bool_any_sub,
            "pct_change_lag_2d": nb_pct_change_lag_2d,
            "composite_score_2d": nb_composite_score_2d,
            "build_classification_ids": nb_build_classification_ids,
            "audit_listing_counts": nb_audit_listing_counts,
            "fabric_eval_scan": nb_fabric_eval_scan,
            "eval_batch_buys_day": nb_eval_batch_buys_day,
            "accum_reject_summary": nb_accum_reject_summary,
        }
        _NB_KERNELS = kernels
        return _NB_KERNELS


# ---------------------------------------------------------------------------
# PyTorch CUDA GPU kernels (RTX 5090 D v2 / Blackwell sm_120 ready)
# ---------------------------------------------------------------------------


def _gpu_nanmedian(x, torch):
    """Exact NaN-aware row median matching np.nanmedian (averages two middle values for even N)."""
    finite = torch.isfinite(x)
    counts = finite.sum(dim=1)
    safe = torch.where(finite, x, torch.tensor(float("inf"), dtype=x.dtype, device=x.device))
    sorted_v, _ = torch.sort(safe, dim=1)
    t_len = x.shape[0]
    row_idx = torch.arange(t_len, device=x.device)
    lo = ((counts - 1) // 2).clamp(min=0)
    hi = (counts // 2).clamp(min=0)
    med = 0.5 * (sorted_v[row_idx, lo] + sorted_v[row_idx, hi])
    nan_val = torch.tensor(float("nan"), dtype=x.dtype, device=x.device)
    return torch.where(counts > 0, med, nan_val).unsqueeze(1)


def _gpu_mad_winsorize(mat: np.ndarray, n_mad: float) -> np.ndarray:
    torch = _load_torch()
    device = torch.device("cuda")
    x = torch.as_tensor(np.ascontiguousarray(mat, dtype=np.float64), dtype=torch.float64, device=device)
    finite = torch.isfinite(x)
    x = torch.where(finite, x, torch.tensor(float("nan"), dtype=torch.float64, device=device))
    med = _gpu_nanmedian(x, torch)
    mad = _gpu_nanmedian(torch.abs(x - med), torch)
    width = (float(n_mad) * 1.4826) * mad
    clamped = torch.clamp(x, min=med - width, max=med + width)
    out = torch.where(finite, clamped, torch.tensor(float("nan"), dtype=torch.float64, device=device))
    return out.cpu().numpy()


def _gpu_standardize(mat: np.ndarray, method: str) -> np.ndarray:
    torch = _load_torch()
    device = torch.device("cuda")
    x = torch.as_tensor(np.ascontiguousarray(mat, dtype=np.float64), dtype=torch.float64, device=device)
    finite = torch.isfinite(x)
    counts = finite.sum(dim=1, keepdim=True)
    nan_val = torch.tensor(float("nan"), dtype=torch.float64, device=device)

    if method == "zscore":
        clean = torch.where(finite, x, 0.0)
        mean = clean.sum(dim=1, keepdim=True) / counts.clamp(min=1)
        diff = torch.where(finite, x - mean, 0.0)
        var = (diff * diff).sum(dim=1, keepdim=True) / counts.clamp(min=1)
        scale = torch.sqrt(var)
        z = torch.where(scale > 1e-12, diff / scale.clamp(min=1e-12), 0.0)
        out = torch.where(finite, z, nan_val)
        return out.cpu().numpy()

    # Exact tie-averaged rank matching average_ranks()
    t_len, n_cols = x.shape
    inf_val = torch.tensor(float("inf"), dtype=torch.float64, device=device)
    sorted_v, order = torch.sort(torch.where(finite, x, inf_val), dim=1, stable=True)
    pos = torch.arange(1, n_cols + 1, dtype=torch.float64, device=device).unsqueeze(0).expand(t_len, n_cols)
    is_new = torch.ones((t_len, n_cols), dtype=torch.bool, device=device)
    if n_cols > 1:
        is_new[:, 1:] = (sorted_v[:, 1:] != sorted_v[:, :-1]) | (~torch.isfinite(sorted_v[:, 1:]))
    gid = torch.cumsum(is_new.to(torch.int64), dim=1) - 1
    g_sum = torch.zeros((t_len, n_cols), dtype=torch.float64, device=device).scatter_add_(1, gid, pos)
    g_cnt = torch.zeros((t_len, n_cols), dtype=torch.float64, device=device).scatter_add_(
        1, gid, torch.ones_like(pos)
    )
    avg_r = (g_sum / g_cnt.clamp(min=1.0)).gather(1, gid)
    ranks = torch.empty_like(avg_r).scatter_(1, order, avg_r)
    denom = (counts - 1).clamp(min=1).to(torch.float64)
    scaled = torch.where(counts > 1, 2.0 * (ranks - 1.0) / denom - 1.0, 0.0)
    out = torch.where(finite, scaled, nan_val)
    return out.cpu().numpy()


def encode_industry_codes(industry_codes: Any, t_len: int, n_cols: int) -> tuple[np.ndarray, int]:
    """Encode 1D or 2D object/string industry labels into compact int32 IDs (-1 for missing/Unknown)."""
    if industry_codes is None:
        return np.empty((0, 0), dtype=np.int32), 0
    arr = np.asarray(industry_codes, dtype=object)
    if arr.ndim == 1:
        arr2 = arr.reshape(1, -1)
    else:
        arr2 = arr
    flat = arr2.ravel()
    # Map invalid markers to None before pd.factorize
    codes_raw, uniques = pd.factorize(flat, sort=False)
    invalid_ids = set()
    for idx, val in enumerate(uniques):
        if val is None or val in ("", "Unknown", "未知", -1) or (isinstance(val, float) and not np.isfinite(val)):
            invalid_ids.add(idx)
    codes = codes_raw.astype(np.int32, copy=True)
    if invalid_ids:
        bad_mask = np.isin(codes, list(invalid_ids))
        codes[bad_mask] = -1
        # Re-compact valid IDs to 0..num_ind-1
        valid = codes >= 0
        if valid.any():
            re_codes, re_u = pd.factorize(codes[valid], sort=False)
            codes[valid] = re_codes.astype(np.int32)
            num_ind = len(re_u)
        else:
            num_ind = 0
    else:
        num_ind = len(uniques)
    return codes.reshape(arr2.shape), int(num_ind)


def _gpu_neutralize_fwl(
    mat: np.ndarray,
    ind_ids: np.ndarray,
    num_ind: int,
    size_mat: np.ndarray | None,
    use_ind_flag: bool,
    use_size_flag: bool,
) -> np.ndarray:
    """Batched GPU Frisch-Waugh-Lovell neutralization across all T days simultaneously (float64)."""
    torch = _load_torch()
    device = torch.device("cuda")
    t_len, n_cols = mat.shape
    y = torch.as_tensor(np.ascontiguousarray(mat, dtype=np.float64), dtype=torch.float64, device=device)
    valid = torch.isfinite(y)
    keep = valid.clone()

    # Size availability per row
    has_size_mat = bool(use_size_flag and size_mat is not None and size_mat.shape == (t_len, n_cols))
    if has_size_mat:
        s_raw = torch.as_tensor(np.ascontiguousarray(size_mat, dtype=np.float64), dtype=torch.float64, device=device)
        s_fin = torch.isfinite(s_raw)
        row_use_size = (keep & s_fin).sum(dim=1) >= 5
        keep = torch.where(row_use_size.unsqueeze(1), keep & s_fin, keep)
    else:
        s_raw = torch.zeros_like(y)
        row_use_size = torch.zeros(t_len, dtype=torch.bool, device=device)

    # Industry availability per row
    has_ind_mat = bool(use_ind_flag and num_ind > 0 and ind_ids.size > 0)
    if has_ind_mat:
        ind_t = torch.as_tensor(np.ascontiguousarray(ind_ids, dtype=np.int64), dtype=torch.int64, device=device)
        if ind_t.shape[0] == 1 and t_len > 1:
            ind_t = ind_t.expand(t_len, n_cols)
        ind_known = ind_t >= 0
        row_use_ind = (keep & ind_known).sum(dim=1) >= 5
        keep = torch.where(row_use_ind.unsqueeze(1), keep & ind_known, keep)
    else:
        ind_t = torch.full((t_len, n_cols), -1, dtype=torch.int64, device=device)
        row_use_ind = torch.zeros(t_len, dtype=torch.bool, device=device)

    n_keep = keep.sum(dim=1)
    row_ok = n_keep >= 5
    if not bool(row_ok.any().item()):
        return mat.copy()

    keep_f = keep.to(torch.float64)
    n_keep_f = n_keep.clamp(min=1).to(torch.float64).unsqueeze(1)

    # Size std check on kept elements
    s_clean = torch.where(keep & row_use_size.unsqueeze(1), s_raw, 0.0)
    s_mean_all = s_clean.sum(dim=1, keepdim=True) / n_keep_f
    s_centered = torch.where(keep & row_use_size.unsqueeze(1), s_raw - s_mean_all, 0.0)
    s_std = torch.sqrt((s_centered * s_centered).sum(dim=1) / n_keep.clamp(min=1).to(torch.float64))
    s_active = row_use_size & (s_std > 1e-12)

    buckets = max(1, num_ind) + 1
    singleton_bucket = buckets - 1

    if has_ind_mat:
        safe_ind = torch.where(keep & row_use_ind.unsqueeze(1), ind_t.clamp(min=0), singleton_bucket)
        raw_cnt = torch.zeros((t_len, buckets), dtype=torch.int64, device=device).scatter_add_(
            1, safe_ind, (keep & row_use_ind.unsqueeze(1)).to(torch.int64)
        )
        # Active industries have 2 <= count < n_keep (excluding singleton bucket)
        ind_counts_only = raw_cnt[:, :num_ind]
        active_ind_mask = (ind_counts_only >= 2) & (ind_counts_only < n_keep.unsqueeze(1))
        g_active = active_ind_mask.sum(dim=1)
        cell_cnt = raw_cnt.gather(1, safe_ind)
        cell_is_active = (
            keep
            & row_use_ind.unsqueeze(1)
            & (safe_ind < num_ind)
            & (cell_cnt >= 2)
            & (cell_cnt < n_keep.unsqueeze(1))
        )
        elem_bucket = torch.where(cell_is_active, safe_ind, singleton_bucket)
    else:
        g_active = torch.zeros(t_len, dtype=torch.int64, device=device)
        elem_bucket = torch.full((t_len, n_cols), singleton_bucket, dtype=torch.int64, device=device)

    y_clean = torch.where(keep, y, 0.0)
    g_cnt = torch.zeros((t_len, buckets), dtype=torch.float64, device=device).scatter_add_(1, elem_bucket, keep_f)
    g_sum_y = torch.zeros((t_len, buckets), dtype=torch.float64, device=device).scatter_add_(1, elem_bucket, y_clean)
    g_sum_s = torch.zeros((t_len, buckets), dtype=torch.float64, device=device).scatter_add_(
        1, elem_bucket, s_centered
    )

    g_mean_y = (g_sum_y / g_cnt.clamp(min=1.0)).gather(1, elem_bucket)
    g_mean_s = (g_sum_s / g_cnt.clamp(min=1.0)).gather(1, elem_bucket)

    y_tilde = torch.where(keep, y_clean - g_mean_y, 0.0)
    s_tilde = torch.where(keep & s_active.unsqueeze(1), s_centered - g_mean_s, 0.0)

    s_norm2 = (s_tilde * s_tilde).sum(dim=1)
    sy = (s_tilde * y_tilde).sum(dim=1)
    s_indep = s_active & (s_norm2 > 1e-18)

    has_singleton = g_cnt[:, singleton_bucket] > 0.5
    m_groups = g_active + has_singleton.to(torch.int64)
    rank = m_groups + s_indep.to(torch.int64)

    do_row = row_ok & ((g_active > 0) | s_active) & (rank < n_keep)
    beta = torch.where(s_indep, sy / s_norm2.clamp(min=1e-30), 0.0).unsqueeze(1)
    res = y_tilde - beta * s_tilde
    res_clean = torch.where(keep, res, 0.0)
    r_mean = res_clean.sum(dim=1, keepdim=True) / n_keep_f
    r_centered = torch.where(keep, res - r_mean, 0.0)
    r_std = torch.sqrt((r_centered * r_centered).sum(dim=1, keepdim=True) / n_keep_f)
    res_norm = torch.where(r_std > 1e-12, r_centered / r_std.clamp(min=1e-30), 0.0)

    drop_mask = row_ok.unsqueeze(1) & (row_use_size | row_use_ind).unsqueeze(1) & valid & (~keep)
    base_y = torch.where(drop_mask, torch.tensor(float("nan"), dtype=torch.float64, device=device), y)
    out = torch.where(keep & do_row.unsqueeze(1), res_norm, base_y)
    return out.cpu().numpy()


def _scale_batch_weights(abs_weights, signed_weights):
    nonzero = abs_weights > 0
    scale = abs_weights.max(axis=1, keepdims=True)
    scale[scale == 0] = 1
    abs_weights /= scale
    signed_weights /= scale
    # The complete-coverage test must retain even a factor below the representable weight ratio.
    abs_weights[nonzero & (abs_weights == 0)] = np.nextafter(0.0, 1.0)


def _batch_weight_coverage(abs_weights, finite, denom, min_coverage, *, torch=None):
    """Use factor presence for full coverage and float64 weights for fractional coverage."""
    if min_coverage <= 0:
        return denom > 0
    if torch is None:
        if min_coverage == 1:
            missing = (abs_weights > 0).astype(finite.dtype) @ (1 - finite)
            return (denom > 0) & (missing.reshape(denom.shape) == 0)
        available = abs_weights @ finite.astype(np.float64, copy=False)
        threshold = np.nextafter(min_coverage * abs_weights.sum(axis=1), -np.inf)
        return (denom > 0) & (available.reshape(denom.shape) >= threshold[:, None, None])
    if min_coverage == 1:
        support = torch.as_tensor(abs_weights > 0, dtype=finite.dtype, device=finite.device)
        return (denom > 0) & ((support @ (1 - finite)).reshape(denom.shape) == 0)
    weights = torch.as_tensor(abs_weights, dtype=torch.float64, device=finite.device)
    threshold = np.nextafter(min_coverage * abs_weights.sum(axis=1), -np.inf)
    threshold = torch.as_tensor(threshold, dtype=torch.float64, device=finite.device)
    return (denom > 0) & ((weights @ finite.double()).reshape(denom.shape) >= threshold[:, None, None])


def gpu_batch_composite_and_ic(
    processed_factors: dict[str, np.ndarray],
    close_panel: np.ndarray,
    weight_specs: list[list[tuple[str, float, int]]],
    min_coverage: float = 0.0,
    forward_days: int = 5,
    *,
    return_scores: bool = True,
) -> dict[str, Any]:
    """Stage 2 GPU batch engine: score K candidate weight specs & evaluate IC simultaneously.

    Chunks candidates to stay well inside GPU VRAM (avoiding WDDM shared-memory paging),
    and skips downloading massive 3D score tensors to CPU when `return_scores=False`.
    """
    started = time.perf_counter()
    cfg = get_accel_config()
    factor_names = sorted({k for entries in weight_specs for k, _, _ in entries})
    if not factor_names or not weight_specs:
        return {"scores": [], "icMeans": [], "backend": "cpu_numpy", "elapsedMs": 0.0}

    sample = processed_factors[factor_names[0]]
    t_len, n_cols = sample.shape
    k_cnt = len(weight_specs)
    total_cells = k_cnt * t_len * n_cols
    use_gpu, reason = cfg.should_use_gpu("batch_sweep", total_cells, cols=n_cols)

    f_idx = {name: i for i, name in enumerate(factor_names)}
    signed_w = np.zeros((k_cnt, len(factor_names)), dtype=np.float64)
    abs_w = np.zeros((k_cnt, len(factor_names)), dtype=np.float64)
    for k, entries in enumerate(weight_specs):
        for name, weight, direction in entries:
            idx = f_idx[name]
            signed_w[k, idx] += float(weight) * int(direction)
            abs_w[k, idx] += abs(float(weight))
    _scale_batch_weights(abs_w, signed_w)

    stack = np.stack([np.asarray(processed_factors[name], dtype=np.float64) for name in factor_names], axis=0)

    if use_gpu:
        try:
            torch = _load_torch()
            device = torch.device("cuda")
            f_t = torch.as_tensor(np.ascontiguousarray(stack), dtype=torch.float64, device=device)
            fin_t = torch.isfinite(f_t).to(torch.float64)
            clean_t = torch.where(torch.isfinite(f_t), f_t, 0.0)
            # Flatten (F, T*N) so BLAS GEMM (`sw @ clean_flat`) runs at peak Tensor/FP64 throughput!
            f_count = len(factor_names)
            tn = t_len * n_cols
            clean_2d = clean_t.view(f_count, tn)
            fin_2d = fin_t.view(f_count, tn)

            nan_val = torch.tensor(float("nan"), dtype=torch.float64, device=device)
            fwd_ret = None
            if t_len > forward_days:
                c_t = torch.as_tensor(np.ascontiguousarray(close_panel, dtype=np.float64), dtype=torch.float64, device=device)
                p0 = c_t[:-forward_days]
                p1 = c_t[forward_days:]
                p_ok = torch.isfinite(p0) & torch.isfinite(p1) & (p0 > 0) & (p1 > 0)
                fwd_ret = torch.where(p_ok, p1 / p0.clamp(min=1e-30) - 1.0, nan_val).unsqueeze(0)

            # Bound per-chunk working set to ~256 MB (32M float64 cells across chunk) to avoid WDDM spill
            max_chunk_cells = 16_000_000
            chunk_k = max(1, min(k_cnt, max_chunk_cells // max(1, tn)))
            scores_out: list[np.ndarray] = []
            ic_means: list[float | None] = []

            for c0 in range(0, k_cnt, chunk_k):
                c1 = min(k_cnt, c0 + chunk_k)
                ck = c1 - c0
                sw_t = torch.as_tensor(signed_w[c0:c1], dtype=torch.float64, device=device)
                aw_t = torch.as_tensor(abs_w[c0:c1], dtype=torch.float64, device=device)

                num = (sw_t @ clean_2d).view(ck, t_len, n_cols)
                den = (aw_t @ fin_2d).view(ck, t_len, n_cols)
                covered = _batch_weight_coverage(abs_w[c0:c1], fin_2d, den, min_coverage, torch=torch)
                scores_t = torch.where(covered, num / den, nan_val)

                if fwd_ret is not None:
                    s_sub = scores_t[:, :-forward_days, :]
                    pair_ok = torch.isfinite(s_sub) & torch.isfinite(fwd_ret)
                    cnt = pair_ok.sum(dim=2, keepdim=True)
                    cnt_f = cnt.clamp(min=1).to(torch.float64)
                    sx = torch.where(pair_ok, s_sub, 0.0)
                    sy = torch.where(pair_ok, fwd_ret, 0.0)
                    mx = sx.sum(dim=2, keepdim=True) / cnt_f
                    my = sy.sum(dim=2, keepdim=True) / cnt_f
                    dx = torch.where(pair_ok, sx - mx, 0.0)
                    dy = torch.where(pair_ok, sy - my, 0.0)
                    cov = (dx * dy).sum(dim=2)
                    denom = torch.sqrt((dx * dx).sum(dim=2)) * torch.sqrt((dy * dy).sum(dim=2))
                    ic_mat = torch.where((cnt.squeeze(2) >= 2) & (denom > 1e-15), cov / denom.clamp(min=1e-30), nan_val)
                    ic_cpu = ic_mat.cpu().numpy()
                    for k in range(ck):
                        row = ic_cpu[k]
                        fin_ic = row[np.isfinite(row)]
                        ic_means.append(float(fin_ic.mean()) if fin_ic.size else None)
                else:
                    ic_means.extend([None] * ck)

                if return_scores:
                    chunk_np = scores_t.cpu().numpy()
                    for k in range(ck):
                        scores_out.append(chunk_np[k])

            torch.cuda.synchronize()
            elapsed = (time.perf_counter() - started) * 1000.0
            record_accel_stage("batch_composite_ic", "gpu_cuda", elapsed, shape=(k_cnt, t_len, n_cols), reason=reason)
            return {
                "scores": scores_out,
                "icMeans": ic_means,
                "backend": "gpu_cuda",
                "elapsedMs": round(elapsed, 2),
            }
        except Exception:
            pass

    # CPU NumPy BLAS GEMM fallback
    f_count = len(factor_names)
    tn = t_len * n_cols
    fin_2d = np.isfinite(stack).astype(np.float64).reshape(f_count, tn)
    clean_2d = np.where(np.isfinite(stack), stack, 0.0).reshape(f_count, tn)
    num = (signed_w @ clean_2d).reshape(k_cnt, t_len, n_cols)
    den = (abs_w @ fin_2d).reshape(k_cnt, t_len, n_cols)
    covered = _batch_weight_coverage(abs_w, fin_2d, den, min_coverage)
    with np.errstate(divide="ignore", invalid="ignore"):
        scores_np = np.where(covered, num / np.where(den > 0, den, np.nan), np.nan)
    ic_means = []
    if t_len > forward_days:
        p0 = close_panel[:-forward_days]
        p1 = close_panel[forward_days:]
        p_ok = np.isfinite(p0) & np.isfinite(p1) & (p0 > 0) & (p1 > 0)
        with np.errstate(divide="ignore", invalid="ignore"):
            fwd_ret = np.where(p_ok, p1 / p0 - 1.0, np.nan)
        for k in range(k_cnt):
            s_sub = scores_np[k, :-forward_days]
            pair_ok = np.isfinite(s_sub) & np.isfinite(fwd_ret)
            cnt = pair_ok.sum(axis=1)
            sx = np.where(pair_ok, s_sub, 0.0)
            sy = np.where(pair_ok, fwd_ret, 0.0)
            safe_cnt = np.maximum(cnt, 1)[:, None]
            dx = np.where(pair_ok, sx - sx.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
            dy = np.where(pair_ok, sy - sy.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
            denom = np.sqrt((dx * dx).sum(axis=1)) * np.sqrt((dy * dy).sum(axis=1))
            valid_day = (cnt >= 2) & (denom > 1e-15)
            ics = (dx * dy).sum(axis=1)[valid_day] / denom[valid_day]
            ic_means.append(float(ics.mean()) if ics.size else None)
    else:
        ic_means = [None] * k_cnt
    elapsed = (time.perf_counter() - started) * 1000.0
    record_accel_stage("batch_composite_ic", "cpu_numpy", elapsed, shape=(k_cnt, t_len, n_cols), reason=reason)
    return {
        "scores": [scores_np[k] for k in range(k_cnt)] if return_scores else [],
        "icMeans": ic_means,
        "backend": "cpu_numpy",
        "elapsedMs": round(elapsed, 2),
    }


# ---------------------------------------------------------------------------
# Public auto-dispatching entry points used by indicators / factor_engine
# ---------------------------------------------------------------------------


def accel_mad_winsorize_panel(mat: np.ndarray, n_mad: float = 3.0) -> np.ndarray | None:
    """Return accelerated MAD-winsorized panel, or None to fall back to reference NumPy."""
    cfg = get_accel_config()
    if cfg.mode == "off":
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size == 0:
        return None
    t_len, n_cols = arr.shape
    started = time.perf_counter()
    use_gpu, reason = cfg.should_use_gpu("mad_winsorize", arr.size, cols=n_cols)
    if use_gpu:
        try:
            out = _gpu_mad_winsorize(arr, float(n_mad))
            record_accel_stage(
                "mad_winsorize", "gpu_cuda", (time.perf_counter() - started) * 1000.0, shape=arr.shape, reason=reason
            )
            return out
        except Exception:
            pass
    if cfg.use_numba() and arr.size >= 4_096:
        kernels = _get_numba_kernels()
        if kernels is not None:
            out = kernels["mad_winsorize_panel"](np.ascontiguousarray(arr, dtype=np.float64), float(n_mad))
            record_accel_stage(
                "mad_winsorize", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=arr.shape, reason=reason
            )
            return out
    return None


def accel_standardize_panel(mat: np.ndarray, method: str = "zscore") -> np.ndarray | None:
    """Return accelerated standardized panel (zscore or rank), or None for reference fallback."""
    cfg = get_accel_config()
    if cfg.mode == "off":
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size == 0:
        return None
    t_len, n_cols = arr.shape
    started = time.perf_counter()
    use_gpu, reason = cfg.should_use_gpu(f"standardize_{method}", arr.size, cols=n_cols)
    if use_gpu:
        try:
            out = _gpu_standardize(arr, method)
            record_accel_stage(
                f"standardize_{method}",
                "gpu_cuda",
                (time.perf_counter() - started) * 1000.0,
                shape=arr.shape,
                reason=reason,
            )
            return out
        except Exception:
            pass
    if cfg.use_numba() and arr.size >= 4_096:
        kernels = _get_numba_kernels()
        if kernels is not None:
            fn = kernels["standardize_rank"] if method == "rank" else kernels["standardize_zscore"]
            out = fn(np.ascontiguousarray(arr, dtype=np.float64))
            record_accel_stage(
                f"standardize_{method}",
                "cpu_numba",
                (time.perf_counter() - started) * 1000.0,
                shape=arr.shape,
                reason=reason,
            )
            return out
    return None


def accel_neutralize_panel(
    mat: np.ndarray,
    industry_codes: Any,
    log_mktcap_mat: np.ndarray | None,
    neutralize_industry: bool = True,
    neutralize_size: bool = True,
    *,
    encoded_industry: tuple[np.ndarray, int] | None = None,
) -> np.ndarray | None:
    """Return FWL-accelerated neutralized panel (auto GPU/Numba), or None for reference fallback."""
    cfg = get_accel_config()
    if cfg.mode == "off":
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size == 0:
        return None
    t_len, n_cols = arr.shape
    started = time.perf_counter()

    if encoded_industry is not None:
        ind_ids, num_ind = encoded_industry
    elif neutralize_industry and industry_codes is not None:
        ind_ids, num_ind = encode_industry_codes(industry_codes, t_len, n_cols)
    else:
        ind_ids, num_ind = np.empty((0, 0), dtype=np.int32), 0

    size_arr = (
        np.ascontiguousarray(log_mktcap_mat, dtype=np.float64)
        if (neutralize_size and log_mktcap_mat is not None)
        else np.empty((0, 0), dtype=np.float64)
    )

    use_gpu, reason = cfg.should_use_gpu("neutralize", arr.size, cols=n_cols)
    if use_gpu:
        try:
            out = _gpu_neutralize_fwl(
                arr, ind_ids, num_ind, size_arr if size_arr.size else None, neutralize_industry, neutralize_size
            )
            record_accel_stage(
                "neutralize_panel",
                "gpu_cuda",
                (time.perf_counter() - started) * 1000.0,
                shape=arr.shape,
                reason=reason,
            )
            return out
        except Exception:
            pass

    if cfg.use_numba() and arr.size >= 256:
        kernels = _get_numba_kernels()
        if kernels is not None:
            ind_2d = ind_ids if ind_ids.size else np.empty((0, 0), dtype=np.int32)
            out = kernels["neutralize_fwl"](
                np.ascontiguousarray(arr, dtype=np.float64),
                np.ascontiguousarray(ind_2d, dtype=np.int32),
                int(num_ind),
                size_arr,
                bool(neutralize_industry),
                bool(neutralize_size),
            )
            record_accel_stage(
                "neutralize_panel",
                "cpu_numba",
                (time.perf_counter() - started) * 1000.0,
                shape=arr.shape,
                reason=reason,
            )
            return out
    return None


def accel_rsi_panel(returns: np.ndarray, seeds_gain: np.ndarray, seeds_loss: np.ndarray, window: int) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    if returns.ndim != 2 or returns.size < 4_096:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    out = kernels["rsi_panel"](
        np.ascontiguousarray(returns, dtype=np.float64),
        np.ascontiguousarray(seeds_gain, dtype=np.float64),
        np.ascontiguousarray(seeds_loss, dtype=np.float64),
        int(window),
    )
    record_accel_stage("rsi_panel", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=returns.shape)
    return out


def accel_rolling_2d(mat: np.ndarray, window: int, operation: str = "mean") -> np.ndarray | None:
    """Fast O(T*N) Numba parallel rolling max/mean/std along axis=0."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size < 4_096:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    c_arr = np.ascontiguousarray(arr, dtype=np.float64)
    if operation == "max":
        out = kernels["rolling_max_2d"](c_arr, int(window))
    elif operation == "mean":
        out = kernels["rolling_mean_std_2d"](c_arr, int(window), False)
    elif operation == "std":
        out = kernels["rolling_mean_std_2d"](c_arr, int(window), True)
    else:
        return None
    record_accel_stage(f"rolling_{operation}", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=arr.shape)
    return out


def accel_rolling_median_2d(
    mat: np.ndarray, window: int, min_periods: int = 1, shift: int = 0
) -> np.ndarray | None:
    """Fast parallel rolling median along axis=0 (replaces slow pandas rolling().median())."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size < 1_024:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    out = kernels["rolling_median_2d"](
        np.ascontiguousarray(arr, dtype=np.float64), int(window), int(min_periods), int(shift)
    )
    record_accel_stage("rolling_median", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=arr.shape)
    return out


def accel_fused_preprocess_factor(
    raw: np.ndarray,
    eligible: np.ndarray,
    *,
    winsor_mad: float | bool | None = 3.0,
    standardize: str = "zscore",
    industry_codes: Any = None,
    log_mktcap_mat: np.ndarray | None = None,
    neutralize_industry: bool = False,
    neutralize_size: bool = False,
    encoded_industry: tuple[np.ndarray, int] | None = None,
) -> np.ndarray | None:
    """Fused L2/L3-cache-resident single-pass factor preprocessing (mask->winsor->std->FWL)."""
    cfg = get_accel_config()
    if cfg.mode in ("off", "gpu") or not cfg.use_numba():
        return None
    arr = np.asarray(raw, dtype=np.float64)
    if arr.ndim != 2 or arr.size < 1_024:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    t_len, n_cols = arr.shape
    started = time.perf_counter()

    do_winsor = winsor_mad is not False and winsor_mad is not None
    n_mad = float(winsor_mad) if do_winsor else 0.0
    std_rank = standardize == "rank"

    if encoded_industry is not None:
        ind_ids, num_ind = encoded_industry
    elif neutralize_industry and industry_codes is not None:
        ind_ids, num_ind = encode_industry_codes(industry_codes, t_len, n_cols)
    else:
        ind_ids, num_ind = np.empty((0, 0), dtype=np.int32), 0

    ind_2d = np.ascontiguousarray(ind_ids, dtype=np.int32) if ind_ids.size else np.empty((0, 0), dtype=np.int32)
    size_arr = (
        np.ascontiguousarray(log_mktcap_mat, dtype=np.float64)
        if (neutralize_size and log_mktcap_mat is not None)
        else np.empty((0, 0), dtype=np.float64)
    )
    elig_b = np.ascontiguousarray(eligible, dtype=np.bool_)
    out = kernels["fused_preprocess_factor"](
        np.ascontiguousarray(arr, dtype=np.float64),
        elig_b,
        n_mad,
        bool(do_winsor),
        bool(std_rank),
        ind_2d,
        int(num_ind),
        size_arr,
        bool(neutralize_industry),
        bool(neutralize_size),
    )
    record_accel_stage(
        "fused_factor_pipeline",
        "cpu_numba",
        (time.perf_counter() - started) * 1000.0,
        shape=arr.shape,
        reason="l3_fused_single_pass",
    )
    return out


def accel_ic_and_quantiles(
    scores: np.ndarray,
    closes: np.ndarray,
    sig_indices: np.ndarray,
    forward_days: int,
    n_quantiles: int,
    do_quantile_mask: np.ndarray,
):
    """Fast Numba parallel cross-sectional IC, RankIC, and quantile bucket returns."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    if scores.ndim != 2 or scores.size < 2_048 or len(sig_indices) < 4:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    res = kernels["ic_and_quantiles_panel"](
        np.ascontiguousarray(scores, dtype=np.float64),
        np.ascontiguousarray(closes, dtype=np.float64),
        np.ascontiguousarray(sig_indices, dtype=np.int64),
        int(forward_days),
        int(n_quantiles),
        np.ascontiguousarray(do_quantile_mask, dtype=np.uint8),
    )
    record_accel_stage("factor_ic_quantiles", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=scores.shape)
    return res


def accel_nanmedian_axis1(mat: np.ndarray) -> np.ndarray | None:
    """Fast parallel Numba row-wise nanmedian (replaces slow np.nanmedian along axis=1)."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    arr = np.asarray(mat, dtype=np.float64)
    if arr.ndim != 2 or arr.size < 2_048:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    out = kernels["nanmedian_axis1"](np.ascontiguousarray(arr, dtype=np.float64))
    record_accel_stage("nanmedian_axis1", "cpu_numba", (time.perf_counter() - started) * 1000.0, shape=arr.shape)
    return out


def accel_find_last_bar_rows(
    raw_close: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    col_idx: np.ndarray,
    end_hi: int,
    fetch_limit: int,
) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    return kernels["find_last_bar_rows"](
        raw_close,
        amount,
        is_suspended.view(np.uint8) if is_suspended.dtype == np.bool_ else np.ascontiguousarray(is_suspended, dtype=np.uint8),
        np.ascontiguousarray(col_idx, dtype=np.int64),
        int(end_hi),
        int(fetch_limit),
    )


def accel_fused_breadth_bf(
    raw_close: np.ndarray,
    hfq_factor: np.ndarray,
    has_hfq_factor: np.ndarray,
    is_raw_hfq: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    col_idx: np.ndarray,
    row_map: np.ndarray,
    list_row: np.ndarray,
    delist_row: np.ndarray,
    ma_short: int = 50,
    ma_long: int = 200,
):
    """Single-pass L1/L3-cache-resident breadth B + flow F + daily_ret kernel on zero-copy MarketFabric views."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    res = kernels["fused_breadth_bf"](
        raw_close,
        hfq_factor,
        has_hfq_factor.view(np.uint8) if has_hfq_factor.dtype == np.bool_ else np.ascontiguousarray(has_hfq_factor, dtype=np.uint8),
        is_raw_hfq.view(np.uint8) if is_raw_hfq.dtype == np.bool_ else np.ascontiguousarray(is_raw_hfq, dtype=np.uint8),
        amount,
        is_suspended.view(np.uint8) if is_suspended.dtype == np.bool_ else np.ascontiguousarray(is_suspended, dtype=np.uint8),
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(row_map, dtype=np.int32),
        np.ascontiguousarray(list_row, dtype=np.int32),
        np.ascontiguousarray(delist_row, dtype=np.int32),
        int(ma_short),
        int(ma_long),
    )
    record_accel_stage(
        "fused_breadth_bf",
        "cpu_numba",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(row_map.shape[0]), int(col_idx.shape[0])),
    )
    return res


def accel_causal_panel_indicator(close: np.ndarray, kind: str, period: int) -> np.ndarray | None:
    """Strictly causal per-symbol 2D panel indicator ('bias', 'sma', 'rsi') over non-NaN sequences."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    c_arr = np.ascontiguousarray(close, dtype=np.float64)
    if kind == "bias":
        return kernels["causal_bias_2d"](c_arr, int(period))
    if kind == "sma":
        return kernels["causal_sma_2d"](c_arr, int(period))
    if kind == "rsi":
        return kernels["causal_rsi_2d"](c_arr, int(period))
    return None


def accel_bias_2n_entry_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray | None,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    ma_n: int,
    bias_max: float,
    min_bars: int,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Strictly causal Numba panel entry scanner for bias_2n_stop (zero-copy views)."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    sc = scale_mat if scale_mat is not None else np.empty((0, 0), dtype=np.float64)
    res = kernels["bias_2n_entry_scan"](
        raw_close,
        sc,
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(force_unit, dtype=np.uint8),
        int(eval_start),
        int(ma_n),
        float(bias_max),
        int(min_bars),
    )
    record_accel_stage(
        "bias_2n_entry_scan",
        "cpu_numba",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(raw_close.shape[0]), int(col_idx.shape[0])),
    )
    return res


def accel_dual_ma_signal_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray | None,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    fast: int,
    slow: int,
    min_bars: int,
) -> np.ndarray | None:
    """Strictly causal Numba panel crossover scanner for dual_ma (zero-copy views)."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    sc = scale_mat if scale_mat is not None else np.empty((0, 0), dtype=np.float64)
    res = kernels["dual_ma_signal_scan"](
        raw_close,
        sc,
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(force_unit, dtype=np.uint8),
        int(eval_start),
        int(fast),
        int(slow),
        int(min_bars),
    )
    record_accel_stage(
        "dual_ma_signal_scan",
        "cpu_numba",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(raw_close.shape[0]), int(col_idx.shape[0])),
    )
    return res


def accel_rsi_rebound_signal_scan(
    raw_close: np.ndarray,
    scale_mat: np.ndarray | None,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    eval_start: int,
    period: int,
    oversold: float,
    overbought: float,
    min_bars: int,
) -> tuple[np.ndarray, np.ndarray] | None:
    """Strictly causal Numba panel RSI scanner for rsi_rebound (zero-copy views)."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    sc = scale_mat if scale_mat is not None else np.empty((0, 0), dtype=np.float64)
    res = kernels["rsi_rebound_signal_scan"](
        raw_close,
        sc,
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(force_unit, dtype=np.uint8),
        int(eval_start),
        int(period),
        float(oversold),
        float(overbought),
        int(min_bars),
    )
    record_accel_stage(
        "rsi_rebound_signal_scan",
        "cpu_numba",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(raw_close.shape[0]), int(col_idx.shape[0])),
    )
    return res


def accel_panel_gather_and_scale(
    fabric_fields: dict[str, np.ndarray],
    pit_panels: dict[str, np.ndarray] | None,
    pit_proxy: np.ndarray | None,
    lo: int,
    hi: int,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    adjust_mode: str,
    include_pit: bool,
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray], np.ndarray, bool] | None:
    """Multi-core Numba gather + causal QFQ/HFQ scaling from MarketFabric [lo:hi] views."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    empty_f64 = np.empty((0, 0), dtype=np.float64)
    empty_b = np.empty((0, 0), dtype=np.bool_)
    scale_s = (
        fabric_fields[f"{adjust_mode}_factor"][lo:hi]
        if adjust_mode in ("hfq", "qfq")
        else empty_f64
    )
    use_pit = bool(include_pit and pit_panels and "roe_pit" in pit_panels)
    roe_s = pit_panels["roe_pit"][lo:hi] if use_pit else empty_f64
    gm_s = pit_panels["gross_margin_pit"][lo:hi] if use_pit else empty_f64
    revy_s = pit_panels["rev_yoy_pit"][lo:hi] if use_pit else empty_f64
    profy_s = pit_panels["profit_yoy_pit"][lo:hi] if use_pit else empty_f64
    ocf_s = pit_panels["ocf_to_profit_pit"][lo:hi] if use_pit else empty_f64
    rd_s = pit_panels["rd_intensity_pit"][lo:hi] if use_pit else empty_f64
    proxy_s = (
        pit_proxy[lo:hi]
        if (use_pit and isinstance(pit_proxy, np.ndarray) and pit_proxy.ndim == 2)
        else empty_b
    )

    out = kernels["panel_gather_and_scale"](
        fabric_fields["open"][lo:hi],
        fabric_fields["high"][lo:hi],
        fabric_fields["low"][lo:hi],
        fabric_fields["close"][lo:hi],
        fabric_fields["pre_close"][lo:hi],
        fabric_fields["up_limit"][lo:hi],
        fabric_fields["down_limit"][lo:hi],
        fabric_fields["share_factor"][lo:hi],
        scale_s,
        fabric_fields["volume"][lo:hi],
        fabric_fields["amount"][lo:hi],
        fabric_fields["turnover_pct"][lo:hi],
        fabric_fields["pe_ttm"][lo:hi],
        fabric_fields["pb_mrq"][lo:hi],
        fabric_fields["ps_ttm"][lo:hi],
        fabric_fields["pcf_ttm"][lo:hi],
        fabric_fields["total_cap"][lo:hi],
        fabric_fields["float_cap"][lo:hi],
        fabric_fields["is_suspended"][lo:hi],
        fabric_fields["execution_unavailable"][lo:hi],
        fabric_fields["is_st"][lo:hi],
        roe_s,
        gm_s,
        revy_s,
        profy_s,
        ocf_s,
        rd_s,
        proxy_s,
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(force_unit, dtype=np.uint8),
        int(r_start),
        np.ascontiguousarray(src_to_dst_row, dtype=np.int32),
        int(t_out),
    )
    (
        open_o, high_o, low_o, close_o, pre_o, up_o, down_o, sf_o,
        sig_o_o, sig_c_o, sig_h_o, sig_l_o, susp_o, unav_o, st_o,
        vol_o, amt_o, turn_o, pe_o, pb_o, ps_o, pcf_o, tcap_o, fcap_o,
        roe_o, gm_o, revy_o, profy_o, ocf_o, rd_o,
        col_has_bar, proxy_any,
    ) = out
    fields = {
        "open": open_o,
        "high": high_o,
        "low": low_o,
        "close": close_o,
        "pre_close": pre_o,
        "volume": vol_o,
        "amount": amt_o,
        "turnover_pct": turn_o,
        "is_suspended": susp_o,
        "up_limit": up_o,
        "down_limit": down_o,
        "signal_open": sig_o_o,
        "signal_close": sig_c_o,
        "signal_high": sig_h_o,
        "signal_low": sig_l_o,
        "share_factor": sf_o,
        "execution_unavailable": unav_o,
    }
    valuation = {
        "pe_ttm": pe_o,
        "pb_mrq": pb_o,
        "ps_ttm": ps_o,
        "pcf_ttm": pcf_o,
        "total_cap": tcap_o,
        "float_cap": fcap_o,
        "is_st": st_o,
    }
    if use_pit:
        valuation["roe_pit"] = roe_o
        valuation["gross_margin_pit"] = gm_o
        valuation["rev_yoy_pit"] = revy_o
        valuation["profit_yoy_pit"] = profy_o
        valuation["ocf_to_profit_pit"] = ocf_o
        valuation["rd_intensity_pit"] = rd_o
    record_accel_stage(
        "panel_gather_and_scale",
        "cpu_numba_prange",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(t_out), int(col_idx.shape[0])),
    )
    return fields, valuation, col_has_bar, bool(proxy_any)


def accel_build_classification_ids(
    n_dates: int,
    base_sec_id: np.ndarray,
    base_ind_id: np.ndarray,
    tl_offsets: np.ndarray,
    tl_first: np.ndarray,
    tl_stop: np.ndarray,
    tl_sec_id: np.ndarray,
    tl_ind_id: np.ndarray,
    val_ind_mat: np.ndarray | None,
    sec_label_of_vocab: np.ndarray,
    fwl_of_vocab: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    vmat = val_ind_mat if val_ind_mat is not None else np.empty((0, 0), dtype=np.int32)
    return kernels["build_classification_ids"](
        int(n_dates),
        np.ascontiguousarray(base_sec_id, dtype=np.int32),
        np.ascontiguousarray(base_ind_id, dtype=np.int32),
        np.ascontiguousarray(tl_offsets, dtype=np.int32),
        np.ascontiguousarray(tl_first, dtype=np.int32),
        np.ascontiguousarray(tl_stop, dtype=np.int32),
        np.ascontiguousarray(tl_sec_id, dtype=np.int32),
        np.ascontiguousarray(tl_ind_id, dtype=np.int32),
        vmat,
        np.ascontiguousarray(sec_label_of_vocab, dtype=np.int32),
        np.ascontiguousarray(fwl_of_vocab, dtype=np.int32),
    )


def accel_panel_gather_core(
    fabric_fields: dict[str, np.ndarray],
    lo: int,
    hi: int,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    adjust_mode: str,
) -> tuple[dict[str, np.ndarray], np.ndarray] | None:
    """L1-DTLB-friendly multi-core Numba gather of core 16 MarketPanel arrays from MarketFabric."""
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    started = time.perf_counter()
    empty_f64 = np.empty((0, 0), dtype=np.float64)
    scale_s = (
        fabric_fields[f"{adjust_mode}_factor"][lo:hi]
        if adjust_mode in ("hfq", "qfq")
        else empty_f64
    )
    out = kernels["panel_gather_core"](
        fabric_fields["open"][lo:hi],
        fabric_fields["high"][lo:hi],
        fabric_fields["low"][lo:hi],
        fabric_fields["close"][lo:hi],
        fabric_fields["pre_close"][lo:hi],
        fabric_fields["up_limit"][lo:hi],
        fabric_fields["down_limit"][lo:hi],
        fabric_fields["share_factor"][lo:hi],
        scale_s,
        fabric_fields["volume"][lo:hi],
        fabric_fields["amount"][lo:hi],
        fabric_fields["is_suspended"][lo:hi],
        fabric_fields["execution_unavailable"][lo:hi],
        fabric_fields["is_st"][lo:hi],
        np.ascontiguousarray(col_idx, dtype=np.int64),
        np.ascontiguousarray(force_unit, dtype=np.uint8),
        int(r_start),
        np.ascontiguousarray(src_to_dst_row, dtype=np.int32),
        int(t_out),
    )
    (
        open_o, high_o, low_o, close_o, pre_o, up_o, down_o, sf_o,
        sig_o_o, sig_c_o, sig_h_o, sig_l_o, susp_o, unav_o, st_o,
        vol_o, amt_o, col_has_bar,
    ) = out
    fields = {
        "open": open_o,
        "high": high_o,
        "low": low_o,
        "close": close_o,
        "pre_close": pre_o,
        "volume": vol_o,
        "amount": amt_o,
        "is_suspended": susp_o,
        "up_limit": up_o,
        "down_limit": down_o,
        "signal_open": sig_o_o,
        "signal_close": sig_c_o,
        "signal_high": sig_h_o,
        "signal_low": sig_l_o,
        "share_factor": sf_o,
        "execution_unavailable": unav_o,
        "is_st": st_o,
    }
    record_accel_stage(
        "panel_gather_core",
        "cpu_numba_prange",
        (time.perf_counter() - started) * 1000.0,
        shape=(int(t_out), int(col_idx.shape[0])),
    )
    return fields, col_has_bar


def accel_gather_single_field(
    src_full: np.ndarray,
    lo: int,
    hi: int,
    r_start: int,
    src_to_dst_row: np.ndarray,
    t_out: int,
    col_idx: np.ndarray,
) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    return kernels["gather_single_field"](
        src_full[lo:hi],
        np.ascontiguousarray(col_idx, dtype=np.int64),
        int(r_start),
        np.ascontiguousarray(src_to_dst_row, dtype=np.int32),
        int(t_out),
    )


def accel_check_bool_any_sub(
    src_bool: np.ndarray,
    lo: int,
    hi: int,
    r_start: int,
    col_idx: np.ndarray,
) -> bool | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    sub = src_bool[lo:hi]
    n_src_rows = max(0, sub.shape[0] - int(r_start))
    return bool(
        kernels["check_bool_any_sub"](
            sub.view(np.uint8) if sub.dtype == np.bool_ else np.ascontiguousarray(sub, dtype=np.uint8),
            np.ascontiguousarray(col_idx, dtype=np.int64),
            int(r_start),
            int(n_src_rows),
        )
    )


def accel_pct_change_lag_2d(
    num: np.ndarray,
    den_base: np.ndarray,
    num_lag: int,
    den_lag: int,
    *,
    invert: bool = False,
) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba() or num.ndim != 2 or num.size < 4_096:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    return kernels["pct_change_lag_2d"](
        num,
        den_base,
        int(num_lag),
        int(den_lag),
        bool(invert),
    )


def accel_composite_score_2d(
    factor_panels: dict[str, np.ndarray],
    entries: list[tuple[str, float, int]],
    min_coverage: float = 0.0,
) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba() or not entries:
        return None
    sample = factor_panels[entries[0][0]]
    if sample.ndim != 2 or sample.size < 4_096:
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    stack = np.stack([np.asarray(factor_panels[k], dtype=np.float64) for k, _, _ in entries], axis=0)
    weights = np.array([float(w) for _, w, _ in entries], dtype=np.float64)
    nonzero = weights != 0
    scale = np.max(np.abs(weights))
    if not scale:
        return None
    weights /= scale
    directions = np.array([float(d) for _, _, d in entries], dtype=np.float64)
    abs_w = np.abs(weights)
    abs_w[nonzero & (abs_w == 0)] = np.nextafter(0.0, 1.0)
    total_w = float(abs_w.sum())
    return kernels["composite_score_2d"](
        stack,
        weights,
        directions,
        abs_w,
        np.nextafter(float(min_coverage) * total_w, -np.inf),
        min_coverage == 1,
    )


def accel_audit_listing_counts(
    raw_close: np.ndarray,
    valid_cal_pos: np.ndarray,
    valid_cal_rows: np.ndarray,
    u_cols: np.ndarray,
    starts: np.ndarray,
    stops: np.ndarray,
) -> np.ndarray | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    return kernels["audit_listing_counts"](
        raw_close,
        np.ascontiguousarray(valid_cal_pos, dtype=np.int32),
        np.ascontiguousarray(valid_cal_rows, dtype=np.int32),
        np.ascontiguousarray(u_cols, dtype=np.int64),
        np.ascontiguousarray(starts, dtype=np.int32),
        np.ascontiguousarray(stops, dtype=np.int32),
    )


def accel_fabric_eval_scan(
    raw_close: np.ndarray,
    exec_unav: np.ndarray,
    eval_start: int,
    col_idx: np.ndarray,
    check_unav: bool,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray] | None:
    cfg = get_accel_config()
    if not cfg.use_numba():
        return None
    kernels = _get_numba_kernels()
    if kernels is None:
        return None
    unav_u8 = exec_unav.view(np.uint8) if exec_unav.dtype == np.bool_ else np.ascontiguousarray(exec_unav, dtype=np.uint8)
    return kernels["fabric_eval_scan"](
        raw_close,
        unav_u8,
        int(eval_start),
        np.ascontiguousarray(col_idx, dtype=np.int64),
        bool(check_unav),
    )


_EMPTY_F64_1D = np.empty(0, dtype=np.float64)


def accel_eval_batch_buys_day(
    hits_j: np.ndarray,
    col_idx: np.ndarray,
    force_unit: np.ndarray,
    list_row: np.ndarray,
    delist_row: np.ndarray,
    step_arr: np.ndarray,
    retired_mask: np.ndarray,
    r_today: int,
    r_close: np.ndarray,
    r_open: np.ndarray,
    r_low: np.ndarray,
    r_up: np.ndarray,
    r_vol: np.ndarray,
    r_susp: np.ndarray,
    r_unav: np.ndarray,
    r_scale: np.ndarray | None,
    allow_adj_exec: bool,
    is_cn_board: bool,
    delta_hi: float,
    budget_hi: float,
    slip_mult: float,
):
    kernels = _NB_KERNELS
    if kernels is None:
        cfg = get_accel_config()
        if not cfg.use_numba():
            return None
        kernels = _get_numba_kernels()
        if kernels is None:
            return None
    susp_u8 = r_susp.view(np.uint8) if r_susp.dtype == np.bool_ else r_susp
    unav_u8 = r_unav.view(np.uint8) if r_unav.dtype == np.bool_ else r_unav
    sc_in = r_scale if (allow_adj_exec and r_scale is not None) else _EMPTY_F64_1D
    return kernels["eval_batch_buys_day"](
        hits_j,
        col_idx,
        force_unit,
        list_row,
        delist_row,
        step_arr,
        retired_mask,
        int(r_today),
        r_close,
        r_open,
        r_low,
        r_up,
        r_vol,
        susp_u8,
        unav_u8,
        sc_in,
        bool(allow_adj_exec),
        bool(is_cn_board),
        float(delta_hi),
        float(budget_hi),
        float(slip_mult),
    )


def accel_accum_reject_summary(
    js: np.ndarray,
    status: np.ndarray,
    dt_idx: int,
    mh_cnt: np.ndarray,
    mh_first: np.ndarray,
    mh_last: np.ndarray,
) -> bool | None:
    kernels = _NB_KERNELS
    if kernels is None:
        cfg = get_accel_config()
        if not cfg.use_numba():
            return None
        kernels = _get_numba_kernels()
        if kernels is None:
            return None
    return bool(kernels["accum_reject_summary"](js, status, int(dt_idx), mh_cnt, mh_first, mh_last))


def gpu_batch_sweep_fp32(
    processed_factors: dict[str, np.ndarray],
    close_panel: np.ndarray,
    weight_specs: list[list[tuple[str, float, int]]],
    min_coverage: float = 0.0,
    forward_days: int = 5,
    *,
    top_verify_k: int = 20,
    verify_fp64: bool = True,
) -> dict[str, Any]:
    """GPU-resident FP32 Tensor Core massive weight sweep with automatic exact FP64 verification.

    Uploads the `(F, T*N)` factor stack and forward returns ONCE into GDDR7 in float32,
    sweeps hundreds or thousands of candidate weight combinations with zero intermediate PCIe
    round-trips, then automatically verifies the top `top_verify_k` candidates in exact FP64.
    """
    started = time.perf_counter()
    cfg = get_accel_config()
    factor_names = sorted({k for entries in weight_specs for k, _, _ in entries})
    if not factor_names or not weight_specs:
        return {
            "icMeans": [],
            "icirs": [],
            "verifiedTop": [],
            "backend": "cpu_numpy",
            "elapsedMs": 0.0,
        }

    sample = processed_factors[factor_names[0]]
    t_len, n_cols = sample.shape
    k_cnt = len(weight_specs)
    total_cells = k_cnt * t_len * n_cols
    use_gpu, reason = cfg.should_use_gpu("batch_sweep_fp32", total_cells, cols=n_cols)

    f_idx = {name: i for i, name in enumerate(factor_names)}
    signed_w = np.zeros((k_cnt, len(factor_names)), dtype=np.float64)
    abs_w = np.zeros((k_cnt, len(factor_names)), dtype=np.float64)
    for k, entries in enumerate(weight_specs):
        for name, weight, direction in entries:
            idx = f_idx[name]
            signed_w[k, idx] += float(weight) * int(direction)
            abs_w[k, idx] += abs(float(weight))
    _scale_batch_weights(abs_w, signed_w)

    stack_f64 = np.stack([np.asarray(processed_factors[name], dtype=np.float64) for name in factor_names], axis=0)
    f_count = len(factor_names)
    tn = t_len * n_cols
    ic_means: list[float | None] = []
    icirs: list[float | None] = []
    backend = "cpu_fp32_blas"

    if use_gpu:
        try:
            torch = _load_torch()
            device = torch.device("cuda")
            f_t = torch.as_tensor(np.ascontiguousarray(stack_f64, dtype=np.float32), dtype=torch.float32, device=device)
            fin_t = torch.isfinite(f_t).to(torch.float32)
            clean_t = torch.where(torch.isfinite(f_t), f_t, 0.0)
            clean_2d = clean_t.view(f_count, tn)
            fin_2d = fin_t.view(f_count, tn)

            nan_val = torch.tensor(float("nan"), dtype=torch.float32, device=device)
            fwd_ret = None
            if t_len > forward_days:
                c_t = torch.as_tensor(
                    np.ascontiguousarray(close_panel, dtype=np.float32), dtype=torch.float32, device=device
                )
                p0 = c_t[:-forward_days]
                p1 = c_t[forward_days:]
                p_ok = torch.isfinite(p0) & torch.isfinite(p1) & (p0 > 0) & (p1 > 0)
                fwd_ret = torch.where(p_ok, p1 / p0.clamp(min=1e-20) - 1.0, nan_val).unsqueeze(0)

            # Float32 uses half the VRAM of float64 -> 64M cells per chunk (~256 MB)
            max_chunk_cells = 64_000_000
            chunk_k = max(1, min(k_cnt, max_chunk_cells // max(1, tn)))
            for c0 in range(0, k_cnt, chunk_k):
                c1 = min(k_cnt, c0 + chunk_k)
                ck = c1 - c0
                sw_t = torch.as_tensor(signed_w[c0:c1].astype(np.float32), dtype=torch.float32, device=device)
                aw_t = torch.as_tensor(abs_w[c0:c1].astype(np.float32), dtype=torch.float32, device=device)

                num = (sw_t @ clean_2d).view(ck, t_len, n_cols)
                den = (aw_t @ fin_2d).view(ck, t_len, n_cols)
                covered = _batch_weight_coverage(abs_w[c0:c1], fin_2d, den, min_coverage, torch=torch)
                scores_t = torch.where(covered, num / den, nan_val)

                if fwd_ret is not None:
                    s_sub = scores_t[:, :-forward_days, :]
                    pair_ok = torch.isfinite(s_sub) & torch.isfinite(fwd_ret)
                    cnt = pair_ok.sum(dim=2, keepdim=True)
                    cnt_f = cnt.clamp(min=1).to(torch.float32)
                    sx = torch.where(pair_ok, s_sub, 0.0)
                    sy = torch.where(pair_ok, fwd_ret, 0.0)
                    mx = sx.sum(dim=2, keepdim=True) / cnt_f
                    my = sy.sum(dim=2, keepdim=True) / cnt_f
                    dx = torch.where(pair_ok, sx - mx, 0.0)
                    dy = torch.where(pair_ok, sy - my, 0.0)
                    cov = (dx * dy).sum(dim=2)
                    denom = torch.sqrt((dx * dx).sum(dim=2)) * torch.sqrt((dy * dy).sum(dim=2))
                    ic_mat = torch.where(
                        (cnt.squeeze(2) >= 2) & (denom > 1e-12), cov / denom.clamp(min=1e-20), nan_val
                    )
                    ic_cpu = ic_mat.cpu().numpy()
                    for k in range(ck):
                        row = ic_cpu[k]
                        fin_ic = row[np.isfinite(row)]
                        if fin_ic.size:
                            m_v = float(fin_ic.mean())
                            s_v = float(np.std(fin_ic, ddof=1)) if fin_ic.size > 1 else 0.0
                            ic_means.append(m_v)
                            icirs.append(m_v / s_v if s_v > 1e-12 else None)
                        else:
                            ic_means.append(None)
                            icirs.append(None)
                else:
                    ic_means.extend([None] * ck)
                    icirs.extend([None] * ck)

            torch.cuda.synchronize()
            backend = "gpu_cuda_fp32"
        except Exception:
            ic_means.clear()
            icirs.clear()

    if not ic_means:
        stack_f32 = stack_f64.astype(np.float32, copy=False)
        fin_2d = np.isfinite(stack_f32).astype(np.float32).reshape(f_count, tn)
        clean_2d = np.where(np.isfinite(stack_f32), stack_f32, 0.0).reshape(f_count, tn)
        sw_f32 = signed_w.astype(np.float32)
        aw_f32 = abs_w.astype(np.float32)
        fwd_ret = None
        if t_len > forward_days:
            p0 = close_panel[:-forward_days].astype(np.float32, copy=False)
            p1 = close_panel[forward_days:].astype(np.float32, copy=False)
            p_ok = np.isfinite(p0) & np.isfinite(p1) & (p0 > 0) & (p1 > 0)
            with np.errstate(divide="ignore", invalid="ignore"):
                fwd_ret = np.where(p_ok, p1 / p0 - 1.0, np.nan)
        chunk_k = max(1, min(k_cnt, 16_000_000 // max(1, tn)))
        for c0 in range(0, k_cnt, chunk_k):
            c1 = min(k_cnt, c0 + chunk_k)
            ck = c1 - c0
            num = (sw_f32[c0:c1] @ clean_2d).reshape(ck, t_len, n_cols)
            den = (aw_f32[c0:c1] @ fin_2d).reshape(ck, t_len, n_cols)
            covered = _batch_weight_coverage(abs_w[c0:c1], fin_2d, den, min_coverage)
            with np.errstate(divide="ignore", invalid="ignore"):
                scores_c = np.where(covered, num / np.where(den > 0, den, np.nan), np.nan)
            if fwd_ret is not None:
                for k in range(ck):
                    s_sub = scores_c[k, :-forward_days]
                    pair_ok = np.isfinite(s_sub) & np.isfinite(fwd_ret)
                    cnt = pair_ok.sum(axis=1)
                    sx = np.where(pair_ok, s_sub, 0.0)
                    sy = np.where(pair_ok, fwd_ret, 0.0)
                    safe_cnt = np.maximum(cnt, 1)[:, None]
                    dx = np.where(pair_ok, sx - sx.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
                    dy = np.where(pair_ok, sy - sy.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
                    denom = np.sqrt((dx * dx).sum(axis=1)) * np.sqrt((dy * dy).sum(axis=1))
                    valid_day = (cnt >= 2) & (denom > 1e-12)
                    ics = (dx * dy).sum(axis=1)[valid_day] / denom[valid_day]
                    if ics.size:
                        m_v = float(ics.mean())
                        s_v = float(np.std(ics, ddof=1)) if ics.size > 1 else 0.0
                        ic_means.append(m_v)
                        icirs.append(m_v / s_v if s_v > 1e-12 else None)
                    else:
                        ic_means.append(None)
                        icirs.append(None)
            else:
                ic_means.extend([None] * ck)
                icirs.extend([None] * ck)

    verified_top: list[dict[str, Any]] = []
    if verify_fp64 and top_verify_k > 0 and t_len > forward_days:
        ranked_idxs = sorted(
            [i for i, v in enumerate(ic_means) if v is not None and np.isfinite(v)],
            key=lambda i: ic_means[i],
            reverse=True,
        )[: min(int(top_verify_k), k_cnt)]
        if ranked_idxs:
            sub_specs = [weight_specs[i] for i in ranked_idxs]
            # Exact FP64 CPU verification on selected top candidates
            fin_64 = np.isfinite(stack_f64).astype(np.float64).reshape(f_count, tn)
            clean_64 = np.where(np.isfinite(stack_f64), stack_f64, 0.0).reshape(f_count, tn)
            sw_sub = signed_w[ranked_idxs]
            aw_sub = abs_w[ranked_idxs]
            num_64 = (sw_sub @ clean_64).reshape(len(ranked_idxs), t_len, n_cols)
            den_64 = (aw_sub @ fin_64).reshape(len(ranked_idxs), t_len, n_cols)
            cov_64 = _batch_weight_coverage(aw_sub, fin_64, den_64, min_coverage)
            with np.errstate(divide="ignore", invalid="ignore"):
                sc_64 = np.where(cov_64, num_64 / np.where(den_64 > 0, den_64, np.nan), np.nan)
            p0 = close_panel[:-forward_days].astype(np.float64, copy=False)
            p1 = close_panel[forward_days:].astype(np.float64, copy=False)
            p_ok = np.isfinite(p0) & np.isfinite(p1) & (p0 > 0) & (p1 > 0)
            with np.errstate(divide="ignore", invalid="ignore"):
                fwd_64 = np.where(p_ok, p1 / p0 - 1.0, np.nan)
            for pos, orig_idx in enumerate(ranked_idxs):
                s_sub = sc_64[pos, :-forward_days]
                pair_ok = np.isfinite(s_sub) & np.isfinite(fwd_64)
                cnt = pair_ok.sum(axis=1)
                sx = np.where(pair_ok, s_sub, 0.0)
                sy = np.where(pair_ok, fwd_64, 0.0)
                safe_cnt = np.maximum(cnt, 1)[:, None]
                dx = np.where(pair_ok, sx - sx.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
                dy = np.where(pair_ok, sy - sy.sum(axis=1, keepdims=True) / safe_cnt, 0.0)
                denom = np.sqrt((dx * dx).sum(axis=1)) * np.sqrt((dy * dy).sum(axis=1))
                valid_day = (cnt >= 2) & (denom > 1e-15)
                ics = (dx * dy).sum(axis=1)[valid_day] / denom[valid_day]
                ic_exact = float(ics.mean()) if ics.size else None
                std_exact = float(np.std(ics, ddof=1)) if ics.size > 1 else 0.0
                icir_exact = (ic_exact / std_exact) if (ic_exact is not None and std_exact > 1e-12) else None
                verified_top.append({
                    "index": int(orig_idx),
                    "weights": sub_specs[pos],
                    "icMeanFp32": ic_means[orig_idx],
                    "icMeanFp64": ic_exact,
                    "icirFp64": icir_exact,
                })

    elapsed = (time.perf_counter() - started) * 1000.0
    record_accel_stage("batch_sweep_fp32", backend, elapsed, shape=(k_cnt, t_len, n_cols), reason=reason)
    return {
        "icMeans": ic_means,
        "icirs": icirs,
        "verifiedTop": verified_top,
        "backend": backend,
        "elapsedMs": round(elapsed, 2),
    }


_RAW_ENV_DATA = getattr(os.environ, "_data", os.environ)
_ENV_KEY_MODE = "SRW_ACCEL_MODE" if os.name == "nt" else "SRW_ACCEL_MODE"
_ENV_KEY_NUMBA = "SRW_ACCEL_NUMBA" if os.name == "nt" else "SRW_ACCEL_NUMBA"


def get_indicator_kernels() -> dict[str, Any] | None:
    global _IND_KERNELS_CACHE_KEY, _IND_KERNELS_CACHE_VAL
    key = (_RAW_ENV_DATA.get(_ENV_KEY_MODE), _RAW_ENV_DATA.get(_ENV_KEY_NUMBA))
    if key == _IND_KERNELS_CACHE_KEY:
        return _IND_KERNELS_CACHE_VAL
    cfg = get_accel_config()
    val = _get_numba_kernels() if cfg.use_numba() else None
    _IND_KERNELS_CACHE_KEY = key
    _IND_KERNELS_CACHE_VAL = val
    return val


# ---------------------------------------------------------------------------
# Built-in hardware benchmark for UI & CLI verification
# ---------------------------------------------------------------------------


def run_hardware_benchmark(t_days: int = 1000, n_stocks: int = 1000, n_industries: int = 31) -> dict[str, Any]:
    """Run a deterministic self-contained CPU baseline vs CPU Numba vs GPU CUDA benchmark."""
    from . import indicators as ind
    from .factor_engine import mad_winsorize_panel, neutralize_panel, standardize_panel

    rng = np.random.default_rng(42)
    mat = rng.standard_normal((t_days, n_stocks)).astype(np.float64)
    mat[rng.random(mat.shape) < 0.05] = np.nan
    size = (22.0 + rng.standard_normal((t_days, n_stocks))).astype(np.float64)
    ind_labels = np.array([f"SW_{i % n_industries:02d}" for i in range(n_stocks)], dtype=object)
    close_1d = 10.0 * np.cumprod(1.0 + rng.normal(0.0, 0.02, size=50_000))
    high_1d = close_1d * 1.02
    low_1d = close_1d * 0.98

    # Subset for reference pure-Python lstsq timing (extrapolated safely if huge, or exact on 200 days)
    ref_days = min(t_days, 200)
    scale_factor = t_days / float(ref_days)

    prev_mode = os.environ.get("SRW_ACCEL_MODE")
    results: dict[str, Any] = {
        "ok": True,
        "matrixShape": [t_days, n_stocks],
        "indicatorBars": len(close_1d),
        "hardware": detect_hardware_capabilities(force_refresh=True),
        "benchmarks": [],
    }

    def _set_mode(mode: str):
        os.environ["SRW_ACCEL_MODE"] = mode

    try:
        # 1. Technical indicators (50,000 bars: EMA + BOLL + RSI + KDJ + ATR)
        _set_mode("off")
        t0 = time.perf_counter()
        ind.ema(close_1d, 20)
        ind.boll(close_1d, 20)
        ind.rsi(close_1d, 14)
        ind.kdj(high_1d, low_1d, close_1d, 9)
        ind.atr(high_1d, low_1d, close_1d, 14)
        ind_base_ms = (time.perf_counter() - t0) * 1000.0

        ind_numba_ms = None
        if _load_numba() is not None:
            _set_mode("cpu")
            # Warmup JIT once
            ind.ema(close_1d[:100], 20)
            ind.boll(close_1d[:100], 20)
            ind.rsi(close_1d[:100], 14)
            ind.kdj(high_1d[:100], low_1d[:100], close_1d[:100], 9)
            ind.atr(high_1d[:100], low_1d[:100], close_1d[:100], 14)
            t0 = time.perf_counter()
            ind.ema(close_1d, 20)
            ind.boll(close_1d, 20)
            ind.rsi(close_1d, 14)
            ind.kdj(high_1d, low_1d, close_1d, 9)
            ind.atr(high_1d, low_1d, close_1d, 14)
            ind_numba_ms = (time.perf_counter() - t0) * 1000.0

        results["benchmarks"].append({
            "id": "indicators_50k",
            "label": "技术指标套件 (50,000 根 K 线 · EMA/BOLL/RSI/KDJ/ATR)",
            "recommended": "CPU + Numba JIT",
            "baselineMs": round(ind_base_ms, 2),
            "cpuAccelMs": round(ind_numba_ms, 2) if ind_numba_ms is not None else None,
            "gpuAccelMs": None,
            "speedup": round(ind_base_ms / ind_numba_ms, 1) if ind_numba_ms and ind_numba_ms > 0 else 1.0,
        })

        # 2. Panel MAD Winsorize + Rank Standardize
        _set_mode("off")
        t0 = time.perf_counter()
        w_ref = mad_winsorize_panel(mat[:ref_days], 3.0)
        s_ref = standardize_panel(w_ref, "rank")
        panel_base_ms = (time.perf_counter() - t0) * 1000.0 * scale_factor

        panel_cpu_ms = None
        if _load_numba() is not None:
            _set_mode("cpu")
            mad_winsorize_panel(mat[:10], 3.0)
            standardize_panel(mat[:10], "rank")
            t0 = time.perf_counter()
            w_cpu = mad_winsorize_panel(mat, 3.0)
            s_cpu = standardize_panel(w_cpu, "rank")
            panel_cpu_ms = (time.perf_counter() - t0) * 1000.0
            max_err_cpu = float(np.nanmax(np.abs(s_cpu[:ref_days] - s_ref)))
        else:
            max_err_cpu = 0.0

        panel_gpu_ms = None
        max_err_gpu = None
        if probe_gpu()["available"]:
            _set_mode("gpu")
            # Warmup CUDA context
            mad_winsorize_panel(mat[:16], 3.0)
            standardize_panel(mat[:16], "rank")
            torch = _load_torch()
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            w_gpu = mad_winsorize_panel(mat, 3.0)
            s_gpu = standardize_panel(w_gpu, "rank")
            torch.cuda.synchronize()
            panel_gpu_ms = (time.perf_counter() - t0) * 1000.0
            max_err_gpu = float(np.nanmax(np.abs(s_gpu[:ref_days] - s_ref)))

        best_panel = min(x for x in (panel_base_ms, panel_cpu_ms, panel_gpu_ms) if x is not None and x > 0)
        results["benchmarks"].append({
            "id": "panel_winsor_rank",
            "label": f"横截面去极值 + 排序标准化 ({t_days}日 × {n_stocks}股)",
            "recommended": "GPU CUDA" if (panel_gpu_ms and (not panel_cpu_ms or panel_gpu_ms < panel_cpu_ms)) else "CPU + Numba JIT",
            "baselineMs": round(panel_base_ms, 2),
            "cpuAccelMs": round(panel_cpu_ms, 2) if panel_cpu_ms is not None else None,
            "gpuAccelMs": round(panel_gpu_ms, 2) if panel_gpu_ms is not None else None,
            "speedup": round(panel_base_ms / best_panel, 1),
            "maxAbsDiffCpu": round(max_err_cpu, 12),
            "maxAbsDiffGpu": round(max_err_gpu, 12) if max_err_gpu is not None else None,
        })

        # 3. Industry + Market-Cap Neutralization (OLS vs FWL CPU Numba vs FWL GPU CUDA)
        _set_mode("off")
        t0 = time.perf_counter()
        n_ref = neutralize_panel(mat[:ref_days], ind_labels, size[:ref_days], True, True)
        neut_base_ms = (time.perf_counter() - t0) * 1000.0 * scale_factor

        neut_cpu_ms = None
        neut_err_cpu = None
        if _load_numba() is not None:
            _set_mode("cpu")
            neutralize_panel(mat[:10], ind_labels, size[:10], True, True)
            t0 = time.perf_counter()
            n_cpu = neutralize_panel(mat, ind_labels, size, True, True)
            neut_cpu_ms = (time.perf_counter() - t0) * 1000.0
            neut_err_cpu = float(np.nanmax(np.abs(n_cpu[:ref_days] - n_ref)))

        neut_gpu_ms = None
        neut_err_gpu = None
        if probe_gpu()["available"]:
            _set_mode("gpu")
            neutralize_panel(mat[:16], ind_labels, size[:16], True, True)
            torch = _load_torch()
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            n_gpu = neutralize_panel(mat, ind_labels, size, True, True)
            torch.cuda.synchronize()
            neut_gpu_ms = (time.perf_counter() - t0) * 1000.0
            neut_err_gpu = float(np.nanmax(np.abs(n_gpu[:ref_days] - n_ref)))

        best_neut = min(x for x in (neut_base_ms, neut_cpu_ms, neut_gpu_ms) if x is not None and x > 0)
        results["benchmarks"].append({
            "id": "panel_neutralize",
            "label": f"行业 + 市值中性化 OLS ({t_days}日 × {n_stocks}股 × {n_industries}行业)",
            "recommended": "GPU CUDA" if (neut_gpu_ms and (not neut_cpu_ms or neut_gpu_ms < neut_cpu_ms)) else "CPU + Numba JIT",
            "baselineMs": round(neut_base_ms, 2),
            "cpuAccelMs": round(neut_cpu_ms, 2) if neut_cpu_ms is not None else None,
            "gpuAccelMs": round(neut_gpu_ms, 2) if neut_gpu_ms is not None else None,
            "speedup": round(neut_base_ms / best_neut, 1),
            "maxAbsDiffCpu": round(neut_err_cpu, 12) if neut_err_cpu is not None else None,
            "maxAbsDiffGpu": round(neut_err_gpu, 12) if neut_err_gpu is not None else None,
        })

        # 4. Stage 2 Batch Factor Weight Sweep (64 candidates x 8 factors x T x N)
        n_factors = 8
        n_cands = 64
        f_names = [f"f{k}" for k in range(n_factors)]
        proc = {name: rng.standard_normal((t_days, n_stocks)).astype(np.float64) for name in f_names}
        close_mat = 10.0 * np.cumprod(1.0 + rng.normal(0.0, 0.015, size=(t_days, n_stocks)), axis=0)
        w_specs = [
            [(f_names[j], float(rng.uniform(0.1, 1.0)), 1 if j % 2 == 0 else -1) for j in range(n_factors)]
            for _ in range(n_cands)
        ]

        _set_mode("cpu")
        cpu_sweep = gpu_batch_composite_and_ic(proc, close_mat, w_specs, 0.0, 5, return_scores=False)
        sweep_cpu_ms = cpu_sweep["elapsedMs"]

        sweep_gpu_ms = None
        sweep_err = None
        if probe_gpu()["available"]:
            _set_mode("gpu")
            # Warmup
            gpu_batch_composite_and_ic(
                {k: v[:32, :64] for k, v in proc.items()}, close_mat[:32, :64], w_specs[:4], 0.0, 5, return_scores=False
            )
            gpu_sweep = gpu_batch_composite_and_ic(proc, close_mat, w_specs, 0.0, 5, return_scores=False)
            sweep_gpu_ms = gpu_sweep["elapsedMs"]
            diffs = [
                abs((a or 0.0) - (b or 0.0))
                for a, b in zip(cpu_sweep["icMeans"], gpu_sweep["icMeans"])
                if a is not None and b is not None
            ]
            sweep_err = max(diffs) if diffs else 0.0

        results["benchmarks"].append({
            "id": "batch_sweep_64",
            "label": f"批量因子权重海选与 IC ({n_cands}组权重 × {n_factors}因子 × {t_days}日 × {n_stocks}股)",
            "recommended": "GPU CUDA" if (sweep_gpu_ms and sweep_gpu_ms < sweep_cpu_ms) else "CPU 向量化",
            "baselineMs": round(sweep_cpu_ms, 2),
            "cpuAccelMs": round(sweep_cpu_ms, 2),
            "gpuAccelMs": round(sweep_gpu_ms, 2) if sweep_gpu_ms is not None else None,
            "speedup": round(sweep_cpu_ms / sweep_gpu_ms, 1) if (sweep_gpu_ms and sweep_gpu_ms > 0) else 1.0,
            "maxAbsDiffGpu": round(sweep_err, 12) if sweep_err is not None else None,
        })
    finally:
        if prev_mode is None:
            os.environ.pop("SRW_ACCEL_MODE", None)
        else:
            os.environ["SRW_ACCEL_MODE"] = prev_mode

    return results
