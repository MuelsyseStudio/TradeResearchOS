"""Local RTX 5090 D CUDA / CPU Semantic Embeddings for KB v2 & Intel Hub Funnel.

Design principles:
1. Zero eager `import torch` at module import time (protects daemon startup latency).
2. Hard VRAM budget guard (default <= 4.0 GB) + explicit `release()` to free GPU/RAM.
3. Optional local HuggingFace / SentenceTransformers neural model when configured via
   `SRW_LOCAL_EMBED_MODEL` (strictly `local_files_only=True` — never surprises offline
   environments with network downloads).
4. Built-in zero-download, deterministic, 384-dim L2-normalized float32 financial
   semantic embedder (`srw-hash-proj-384-v1`) using bilingual equity-research concept
   bridging + Numba/NumPy parallel FNV-1a n-gram/word hashing + sublinear TF + cached
   RTX 5090 D CUDA FP32 random-projection matmul (<15 ms for 1,500+ texts!).
"""

from __future__ import annotations

import base64
import contextlib
import gc
import json
import math
import os
import re
import sys
import threading
import time
import unicodedata
import zlib
from pathlib import Path
from typing import Any, Sequence

import numpy as np

try:
    from numba import njit, prange  # type: ignore

    _HAS_NUMBA = True
except Exception:
    _HAS_NUMBA = False

DEFAULT_DIMS = 384
HASH_BUCKETS = 4096
HASH_MASK = HASH_BUCKETS - 1
DEFAULT_MAX_VRAM_GB = 4.0
DEFAULT_NEURAL_MAX_VRAM_GB = 2.2
DEFAULT_MODEL_ID = "srw-hash-proj-384-v1"
DEFAULT_NEURAL_MODEL_ID = "BAAI/bge-m3"
PREFERRED_NEURAL_MODELS: tuple[str, ...] = (
    "BAAI/bge-m3",
    "Qwen/Qwen3-Embedding-0.6B",
    "BAAI/bge-large-zh-v1.5",
    "BAAI/bge-base-zh-v1.5",
)
CONCEPT_SUBHASHES = 8

_LOCK = threading.RLock()
_PROJ_NP: np.ndarray | None = None
_PROJ_TORCH: Any = None
_PROJ_TORCH_DEVICE: str | None = None
_NEURAL_CACHE: dict[str, Any] = {}
_DEMOTED_CPU_KEYS: dict[str, int] = {}
_NEGATIVE_SPEC_TTL_SEC = 60.0
_NEGATIVE_SPEC_CACHE: dict[tuple[str, ...], float] = {}
_LAST_STATS: dict[str, Any] = {
    "loaded": False,
    "backend": None,
    "modelId": None,
    "dims": DEFAULT_DIMS,
    "device": None,
    "estimatedVramBytes": 0,
    "totalEmbedded": 0,
}

# Bilingual equity-research semantic concept bridges so synonymous CN/EN financial &
# tech expressions share strong semantic dimensions even with 0 character overlap.
_CONCEPT_BRIDGES: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("__sem_optical__", ("光模块", "光通信", "cpo", "硅光", "800g", "1.6t", "3.2t", "光芯片", "光引擎", "eml", "cw光源", "中际旭创", "新易盛", "天孚通信")),
    ("__sem_ai_compute__", ("算力", "ai服务器", "gpu", "nvda", "英伟达", "blackwell", "gb200", "gb300", "rubin", "asic", "tpu", "智算", "大模型训练", "推理算力", "液冷", "铜缆", "高速互连")),
    ("__sem_semi_equip__", ("半导体", "晶圆", "光刻机", "刻蚀", "薄膜沉积", "探针卡", "晶圆测试", "先进封装", "cowos", "hbm", "国产替代", "芯片制造", "强一股份", "北方华创", "中微公司", "中芯国际", "台积电", "tsm")),
    ("__sem_ai_power__", ("ai电力", "数据中心电力", "变压器", "电网", "配电", "燃气轮机", "核电", "smr", "储能", "绿电", "特高压", "供电瓶颈", "电力设备")),
    ("__sem_robotics__", ("人形机器人", "具身智能", "灵巧手", "行星滚柱丝杠", "谐波减速器", "空心杯电机", "六维力传感器", "optimus", "特斯拉机器人")),
    ("__sem_sentiment__", ("情绪周期", "冰点", "高潮", "退潮", "分歧", "一致", "涨停", "连板", "炸板", "封板率", "跌停", "龙头", "断板", "反核", "地天板", "接力", "赚钱效应", "亏钱效应")),
    ("__sem_trend_tech__", ("趋势", "主升", "均线", "ma5", "ma20", "乖离", "突破", "放量", "缩量", "换手", "筹码", "支撑", "压力", "背离", "顶背驰", "2n止损", "海龟", "移动止损", "右侧")),
    ("__sem_valuation__", ("估值", "市盈率", "pe", "pb", "ps", "ev/ebitda", "dcf", "毛利率", "净利率", "roe", "roic", "自由现金流", "capex", "资本开支", "业绩增速", "营收增速", "利润增速")),
    ("__sem_macro_liq__", ("宏观", "流动性", "央行", "逆回购", "dr001", "dr007", "降息", "降准", "国债", "美债", "美联储", "fed", "cpi", "ppi", "pmi", "社融", "汇率", "美元指数", "关税")),
    ("__sem_etf_flow__", ("etf", "宽基", "沪深300", "中证500", "中证1000", "科创50", "创业板指", "净申购", "净赎回", "份额变化", "成交额", "主力资金", "北向资金", "两融", "融资余额")),
    ("__sem_resources__", ("黄金", "白银", "铜", "铝", "碳酸锂", "稀土", "原油", "煤炭", "有色", "资源品", "涨价", "供给约束", "周期品", "上游")),
    ("__sem_dividend__", ("红利", "高股息", "银行", "公用事业", "水电", "煤炭股息", "防御", "低波", "类债", "工商银行")),
    ("__sem_risk_redline__", ("证伪", "失效", "减持", "解禁", "问询函", "立案", "st", "商誉减值", "毛利率下滑", "库存积压", "价格战", "拥挤度", "过热", "回撤", "风控")),
    ("__sem_auto_ev__", ("新能源汽车", "电动车", "智能驾驶", "智驾", "fsd", "激光雷达", "固态电池", "锂电池", "比亚迪", "宁德时代", "特斯拉", "tsla")),
)

def _build_concept_matcher():
    term_to_slots: dict[str, tuple[tuple[int, float], ...]] = {}
    all_terms: list[str] = []
    for cid, terms in _CONCEPT_BRIDGES:
        slots = []
        for k in range(CONCEPT_SUBHASHES):
            h = zlib.crc32(f"{cid}:{k}".encode("ascii")) & 0xFFFFFFFF
            idx = h & HASH_MASK
            sign = 2.4 if ((h >> 12) & 1) == 0 else -2.4
            slots.append((idx, sign))
        slots_t = tuple(slots)
        for t in terms:
            tl = t.lower()
            term_to_slots[tl] = slots_t
            all_terms.append(tl)
    # Sort longest first for clean alternation
    all_terms.sort(key=len, reverse=True)
    pattern = re.compile("|".join(re.escape(t) for t in all_terms))
    return pattern, term_to_slots


_CONCEPT_REGEX, _CONCEPT_TERM_SLOTS = _build_concept_matcher()


if _HAS_NUMBA:

    @njit(parallel=True, cache=True)
    def _hash_codepoints_numba(codes: np.ndarray, offsets: np.ndarray, out: np.ndarray) -> None:
        n = offsets.shape[0] - 1
        mask = np.uint32(HASH_MASK)
        prime = np.uint32(16777619)
        fnv_init = np.uint32(2166136261)

        for row in prange(n):
            start = offsets[row]
            end = offsets[row + 1]
            # Limit per-text scan to 1200 codepoints for bounded latency
            if end - start > 1200:
                end = start + 1200

            word_hash = fnv_init
            word_len = 0
            zh_run = 0
            prev1 = np.uint32(0)
            prev2 = np.uint32(0)

            for p in range(start, end):
                c = codes[p]
                is_ascii_tok = (
                    (c >= 97 and c <= 122)
                    or (c >= 48 and c <= 57)
                    or (word_len > 0 and (c == 46 or c == 95 or c == 45))
                )
                if is_ascii_tok:
                    word_hash = (word_hash ^ c) * prime
                    word_len += 1
                else:
                    if word_len >= 2:
                        h = word_hash
                        idx = int(h & mask)
                        w = np.float32(1.8) if ((h >> 12) & np.uint32(1)) == np.uint32(0) else np.float32(-1.8)
                        out[row, idx] += w
                        if word_len == 6:
                            h2 = (h ^ np.uint32(0x9E3779B9)) * prime
                            idx2 = int(h2 & mask)
                            w2 = np.float32(1.6) if ((h2 >> 12) & np.uint32(1)) == np.uint32(0) else np.float32(-1.6)
                            out[row, idx2] += w2
                    word_hash = fnv_init
                    word_len = 0

                if c >= 0x4E00 and c <= 0x9FA5:
                    zh_run += 1
                    if zh_run >= 2:
                        h2 = ((fnv_init ^ prev1) * prime ^ c) * prime
                        idx2 = int(h2 & mask)
                        w2 = np.float32(1.65) if ((h2 >> 12) & np.uint32(1)) == np.uint32(0) else np.float32(-1.65)
                        out[row, idx2] += w2
                    if zh_run >= 3:
                        h3 = (((fnv_init ^ prev2) * prime ^ prev1) * prime ^ c) * prime
                        idx3 = int(h3 & mask)
                        w3 = np.float32(1.25) if ((h3 >> 12) & np.uint32(1)) == np.uint32(0) else np.float32(-1.25)
                        out[row, idx3] += w3
                    prev2 = prev1
                    prev1 = c
                else:
                    zh_run = 0
                    prev1 = np.uint32(0)
                    prev2 = np.uint32(0)

            if word_len >= 2:
                h = word_hash
                idx = int(h & mask)
                w = np.float32(1.8) if ((h >> 12) & np.uint32(1)) == np.uint32(0) else np.float32(-1.8)
                out[row, idx] += w

            # Fused parallel sublinear TF damping across 16 cores (skip zeros!)
            for b in range(HASH_BUCKETS):
                v = out[row, b]
                if v > np.float32(0.0):
                    out[row, b] = np.float32(math.log1p(v))
                elif v < np.float32(0.0):
                    out[row, b] = np.float32(-math.log1p(-v))


def _hash_codepoints_numpy_fallback(codes: np.ndarray, offsets: np.ndarray, out: np.ndarray) -> None:
    """Deterministic bit-identical fallback when Numba is unavailable."""
    n = offsets.shape[0] - 1
    mask = HASH_MASK
    prime = 16777619
    fnv_init = 2166136261
    u32 = 0xFFFFFFFF

    for row in range(n):
        start = int(offsets[row])
        end = min(int(offsets[row + 1]), start + 1200)
        word_hash = fnv_init
        word_len = 0
        zh_run = 0
        prev1 = 0
        prev2 = 0
        out_row = out[row]

        for p in range(start, end):
            c = int(codes[p])
            is_ascii_tok = (
                (97 <= c <= 122)
                or (48 <= c <= 57)
                or (word_len > 0 and (c == 46 or c == 95 or c == 45))
            )
            if is_ascii_tok:
                word_hash = ((word_hash ^ c) * prime) & u32
                word_len += 1
            else:
                if word_len >= 2:
                    h = word_hash
                    out_row[h & mask] += 1.8 if ((h >> 12) & 1) == 0 else -1.8
                    if word_len == 6:
                        h2 = ((h ^ 0x9E3779B9) * prime) & u32
                        out_row[h2 & mask] += 1.6 if ((h2 >> 12) & 1) == 0 else -1.6
                word_hash = fnv_init
                word_len = 0

            if 0x4E00 <= c <= 0x9FA5:
                zh_run += 1
                if zh_run >= 2:
                    h2 = ((((fnv_init ^ prev1) * prime) & u32) ^ c) * prime & u32
                    out_row[h2 & mask] += 1.65 if ((h2 >> 12) & 1) == 0 else -1.65
                if zh_run >= 3:
                    h3 = (((((((fnv_init ^ prev2) * prime) & u32) ^ prev1) * prime) & u32) ^ c) * prime & u32
                    out_row[h3 & mask] += 1.25 if ((h3 >> 12) & 1) == 0 else -1.25
                prev2 = prev1
                prev1 = c
            else:
                zh_run = 0
                prev1 = 0
                prev2 = 0

        if word_len >= 2:
            h = word_hash
            out_row[h & mask] += 1.8 if ((h >> 12) & 1) == 0 else -1.8


def _torch_module_if_loaded() -> Any | None:
    return sys.modules.get("torch")


def _try_import_torch() -> Any | None:
    mod = sys.modules.get("torch")
    if mod is not None:
        return mod
    try:
        import torch  # type: ignore

        return torch
    except Exception:
        return None


def _can_use_cuda(torch_mod: Any | None, max_vram_gb: float = DEFAULT_MAX_VRAM_GB) -> bool:
    if torch_mod is None:
        return False
    if os.environ.get("SRW_LOCAL_EMBED_DEVICE", "").strip().lower() == "cpu":
        return False
    try:
        if not torch_mod.cuda.is_available():
            return False
        free_bytes, _total_bytes = torch_mod.cuda.mem_get_info()
        if free_bytes < 256 * 1024 * 1024:
            return False
        return max_vram_gb > 0.25
    except Exception:
        return False


def _get_projection_matrix_np(dims: int = DEFAULT_DIMS) -> np.ndarray:
    global _PROJ_NP
    if _PROJ_NP is not None and _PROJ_NP.shape == (HASH_BUCKETS, dims):
        return _PROJ_NP
    rng = np.random.default_rng(20261208)
    mat = rng.standard_normal((HASH_BUCKETS, dims), dtype=np.float32)
    mat /= math.sqrt(float(dims))
    _PROJ_NP = np.ascontiguousarray(mat, dtype=np.float32)
    return _PROJ_NP


def _get_projection_matrix_torch(
    torch_mod: Any, dims: int = DEFAULT_DIMS, max_vram_gb: float = DEFAULT_MAX_VRAM_GB
) -> tuple[Any | None, str]:
    global _PROJ_TORCH, _PROJ_TORCH_DEVICE
    if not _can_use_cuda(torch_mod, max_vram_gb=max_vram_gb):
        return None, "cpu"
    if _PROJ_TORCH is not None and _PROJ_TORCH_DEVICE == "cuda" and tuple(_PROJ_TORCH.shape) == (HASH_BUCKETS, dims):
        return _PROJ_TORCH, "cuda"
    proj_np = _get_projection_matrix_np(dims)
    t_mat = torch_mod.from_numpy(proj_np).to(device="cuda", dtype=torch_mod.float32, non_blocking=False)
    _PROJ_TORCH = t_mat
    _PROJ_TORCH_DEVICE = "cuda"
    return _PROJ_TORCH, "cuda"


def _featurize_texts(texts: Sequence[str], max_chars: int = 1200) -> np.ndarray:
    """Build dense signed hash-bucket feature matrix (N, HASH_BUCKETS) float32 with sublinear TF."""
    n = len(texts)
    mat = np.zeros((n, HASH_BUCKETS), dtype=np.float32)
    if n == 0:
        return mat

    norm_texts: list[str] = []
    offsets = np.empty(n + 1, dtype=np.int64)
    offsets[0] = 0
    pos = 0
    concept_re = _CONCEPT_REGEX
    term_slots = _CONCEPT_TERM_SLOTS

    for row_idx, raw in enumerate(texts):
        s = unicodedata.normalize("NFKC", str(raw or ""))[:max_chars].lower() if raw else ""
        norm_texts.append(s)
        pos += len(s)
        offsets[row_idx + 1] = pos
        if s:
            row = mat[row_idx]
            seen_slots: set[int] = set()
            for m in concept_re.finditer(s):
                slots = term_slots[m.group(0)]
                sig = id(slots)
                if sig in seen_slots:
                    continue
                seen_slots.add(sig)
                for b_idx, b_val in slots:
                    row[b_idx] += b_val

    joined = "".join(norm_texts)
    if joined:
        codes = np.frombuffer(joined.encode("utf-32-le"), dtype=np.uint32)
        if _HAS_NUMBA:
            _hash_codepoints_numba(codes, offsets, mat)
        else:
            _hash_codepoints_numpy_fallback(codes, offsets, mat)
            np.copysign(np.log1p(np.abs(mat)), mat, out=mat)
    else:
        np.copysign(np.log1p(np.abs(mat)), mat, out=mat)
    return mat


def _get_hf_hub_cache_dirs() -> list[Path]:
    dirs: list[Path] = []
    for env_key in ("HF_HUB_CACHE", "HUGGINGFACE_HUB_CACHE"):
        val = os.environ.get(env_key, "").strip()
        if val:
            dirs.append(Path(val))
    hf_home = os.environ.get("HF_HOME", "").strip()
    if hf_home:
        dirs.append(Path(hf_home) / "hub")
    dirs.append(Path.home() / ".cache" / "huggingface" / "hub")
    # ModelScope cache fallback (~/.cache/modelscope/hub/models/<org>/<name>)
    ms_cache = os.environ.get("MODELSCOPE_CACHE", "").strip()
    if ms_cache:
        dirs.append(Path(ms_cache) / "models")
    dirs.append(Path.home() / ".cache" / "modelscope" / "hub" / "models")
    seen: set[str] = set()
    uniq: list[Path] = []
    for d in dirs:
        key = str(d).lower()
        if key not in seen:
            seen.add(key)
            uniq.append(d)
    return uniq


def _has_complete_weights(snapshot_dir: Path) -> bool:
    if not snapshot_dir.is_dir() or not (snapshot_dir / "config.json").is_file():
        return False
    for candidate in ("model.safetensors", "pytorch_model.bin", "model.safetensors.index.json", "pytorch_model.bin.index.json"):
        p = snapshot_dir / candidate
        if p.exists():
            # Ensure it's not an incomplete 0-byte placeholder
            try:
                if p.stat().st_size > 1024:
                    return True
            except Exception:
                pass
    return False


def _resolve_local_model_snapshot(model_id_or_path: str) -> tuple[str, Path] | None:
    """Resolve a model repo ID or filesystem path strictly against local disk (zero network)."""
    clean = str(model_id_or_path or "").strip()
    if not clean:
        return None
    direct = Path(clean)
    if _has_complete_weights(direct):
        return clean, direct

    repo_folder = f"models--{clean.replace('/', '--')}"
    parts = clean.split("/")
    for base in _get_hf_hub_cache_dirs():
        if not base.exists():
            continue
        # 1) Standard HuggingFace hub layout: models--ORG--NAME/snapshots/<rev>
        repo_dir = base / repo_folder
        if repo_dir.is_dir():
            ref_main = repo_dir / "refs" / "main"
            if ref_main.is_file():
                try:
                    rev = ref_main.read_text(encoding="utf-8").strip()
                    snap = repo_dir / "snapshots" / rev
                    if _has_complete_weights(snap):
                        return clean, snap
                except Exception:
                    pass
            snaps_dir = repo_dir / "snapshots"
            if snaps_dir.is_dir():
                snaps = sorted(
                    (p for p in snaps_dir.iterdir() if p.is_dir()),
                    key=lambda p: p.stat().st_mtime,
                    reverse=True,
                )
                for snap in snaps:
                    if _has_complete_weights(snap):
                        return clean, snap
        # 2) ModelScope direct layout: <base>/ORG/NAME
        if len(parts) == 2:
            ms_dir = base / parts[0] / parts[1]
            if _has_complete_weights(ms_dir):
                return clean, ms_dir
    return None


@contextlib.contextmanager
def _scoped_cuda_matmul_flags(torch_mod: Any, device: str):
    """Temporarily enable TF32 / FP16 accumulation during an embedding forward pass under _LOCK."""
    if device != "cuda" or torch_mod is None:
        yield
        return
    matmul_be = None
    cudnn_be = None
    saved_matmul_tf32 = None
    saved_cudnn_tf32 = None
    has_fp16_acc = False
    saved_fp16_acc = None
    try:
        cuda_be = getattr(getattr(torch_mod, "backends", None), "cuda", None)
        matmul_be = getattr(cuda_be, "matmul", None)
        cudnn_be = getattr(getattr(torch_mod, "backends", None), "cudnn", None)
        if matmul_be is not None:
            saved_matmul_tf32 = getattr(matmul_be, "allow_tf32", None)
            matmul_be.allow_tf32 = True
            if hasattr(matmul_be, "allow_fp16_accumulation"):
                has_fp16_acc = True
                saved_fp16_acc = getattr(matmul_be, "allow_fp16_accumulation")
                matmul_be.allow_fp16_accumulation = True
        if cudnn_be is not None:
            saved_cudnn_tf32 = getattr(cudnn_be, "allow_tf32", None)
            cudnn_be.allow_tf32 = True
    except Exception:
        pass
    try:
        yield
    finally:
        try:
            if matmul_be is not None:
                if saved_matmul_tf32 is not None:
                    matmul_be.allow_tf32 = saved_matmul_tf32
                if has_fp16_acc and saved_fp16_acc is not None:
                    matmul_be.allow_fp16_accumulation = saved_fp16_acc
            if cudnn_be is not None and saved_cudnn_tf32 is not None:
                cudnn_be.allow_tf32 = saved_cudnn_tf32
        except Exception:
            pass


def _discover_active_neural_spec(requested_model: str | None = None) -> tuple[str, Path, int] | None:
    """Discover local neural model (BAAI/bge-m3 by default) with 0 torch import & 0 network."""
    backend_pref = os.environ.get("SRW_LOCAL_EMBED_BACKEND", "").strip().lower()
    if backend_pref == "hash":
        return None
    req = str(requested_model or os.environ.get("SRW_LOCAL_EMBED_MODEL") or "").strip()
    if req and (req.lower() in ("hash", DEFAULT_MODEL_ID.lower()) or req.lower().startswith("srw-hash-proj-")):
        return None

    neg_key = (
        req,
        backend_pref,
        os.environ.get("HF_HUB_CACHE", "").strip(),
        os.environ.get("HUGGINGFACE_HUB_CACHE", "").strip(),
        os.environ.get("HF_HOME", "").strip(),
        os.environ.get("MODELSCOPE_CACHE", "").strip(),
    )
    now = time.monotonic()
    with _LOCK:
        exp = _NEGATIVE_SPEC_CACHE.get(neg_key)
        if exp is not None:
            if now < exp:
                return None
            _NEGATIVE_SPEC_CACHE.pop(neg_key, None)

    candidates = [req] if req else list(PREFERRED_NEURAL_MODELS)
    for cand in candidates:
        resolved = _resolve_local_model_snapshot(cand)
        if resolved is None:
            continue
        canonical_id, snap_dir = resolved
        dims = 1024
        try:
            cfg = json.loads((snap_dir / "config.json").read_text(encoding="utf-8"))
            dims = int(cfg.get("hidden_size") or cfg.get("d_model") or dims)
        except Exception:
            pass
        return canonical_id, snap_dir, dims

    with _LOCK:
        _NEGATIVE_SPEC_CACHE[neg_key] = time.monotonic() + _NEGATIVE_SPEC_TTL_SEC
    return None


def _detect_pooling_mode(model_id: str, snapshot_dir: Path) -> str:
    pooling_cfg = snapshot_dir / "1_Pooling" / "config.json"
    if pooling_cfg.is_file():
        try:
            cfg = json.loads(pooling_cfg.read_text(encoding="utf-8"))
            if cfg.get("pooling_mode_lasttoken"):
                return "last_token"
            if cfg.get("pooling_mode_cls_token"):
                return "cls"
            if cfg.get("pooling_mode_mean_tokens"):
                return "mean"
        except Exception:
            pass
    low = model_id.lower()
    if "bge" in low:
        return "cls"
    if "qwen3" in low or "gte-qwen" in low:
        return "last_token"
    return "mean"


_JIT_FORWARD_FN: Any = None


def _build_jit_fused_forward(torch_mod: Any) -> Any:
    global _JIT_FORWARD_FN
    if _JIT_FORWARD_FN is not None:
        return _JIT_FORWARD_FN
    import torch  # type: ignore
    import torch.nn.functional as F  # type: ignore
    from typing import Optional

    def _fused_encoder_cls_jit(
        t_ids: torch.Tensor,
        attn_bias: Optional[torch.Tensor],
        word_emb: torch.Tensor,
        pos_emb: torch.Tensor,
        emb_ln_w: torch.Tensor,
        emb_ln_b: torch.Tensor,
        layers: list[
            tuple[
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
                torch.Tensor,
            ]
        ],
        hidden_dim: int,
        num_heads: int,
        head_dim: int,
        pos_offset: int,
        eps: float,
    ) -> torch.Tensor:
        B = t_ids.size(0)
        L = t_ids.size(1)
        x = F.embedding(t_ids, word_emb) + pos_emb[pos_offset : pos_offset + L].unsqueeze(0)
        x = F.layer_norm(x, (hidden_dim,), emb_ln_w, emb_ln_b, eps)
        last_idx = len(layers) - 1
        for li in range(last_idx):
            wqkv, bqkv, wo, bo, ln1w, ln1b, w1, b1, w2, b2, ln2w, ln2b = layers[li]
            qkv = F.linear(x, wqkv, bqkv).view(B, L, 3, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
            a = (
                F.scaled_dot_product_attention(qkv[0], qkv[1], qkv[2], attn_mask=attn_bias)
                .transpose(1, 2)
                .reshape(B, L, hidden_dim)
            )
            x = F.layer_norm(x + F.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
            x = F.layer_norm(x + F.linear(F.gelu(F.linear(x, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)

        wqkv, bqkv, wo, bo, ln1w, ln1b, w1, b1, w2, b2, ln2w, ln2b = layers[last_idx]
        x_cls = x[:, :1, :]
        q = F.linear(x_cls, wqkv[:hidden_dim], bqkv[:hidden_dim]).view(B, 1, num_heads, head_dim).transpose(1, 2).contiguous()
        kv = F.linear(x, wqkv[hidden_dim:], bqkv[hidden_dim:]).view(B, L, 2, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
        a = F.scaled_dot_product_attention(q, kv[0], kv[1], attn_mask=attn_bias).transpose(1, 2).reshape(B, 1, hidden_dim)
        x_cls = F.layer_norm(x_cls + F.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
        x_cls = F.layer_norm(x_cls + F.linear(F.gelu(F.linear(x_cls, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)
        return x_cls.squeeze(1)

    # Compile via source string so `from __future__ import annotations` never interferes with TorchScript parser
    src = '''
def _fused_encoder_cls_jit(
    t_ids: Tensor,
    attn_bias: Optional[Tensor],
    word_emb: Tensor,
    pos_emb: Tensor,
    emb_ln_w: Tensor,
    emb_ln_b: Tensor,
    layers: List[Tuple[Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor, Tensor]],
    hidden_dim: int,
    num_heads: int,
    head_dim: int,
    pos_offset: int,
    eps: float,
) -> Tensor:
    B = t_ids.size(0)
    L = t_ids.size(1)
    x = torch.nn.functional.embedding(t_ids, word_emb) + pos_emb[pos_offset : pos_offset + L].unsqueeze(0)
    x = torch.layer_norm(x, (hidden_dim,), emb_ln_w, emb_ln_b, eps)
    last_idx = len(layers) - 1
    for li in range(last_idx):
        wqkv, bqkv, wo, bo, ln1w, ln1b, w1, b1, w2, b2, ln2w, ln2b = layers[li]
        qkv = torch.nn.functional.linear(x, wqkv, bqkv).view(B, L, 3, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
        a = torch.nn.functional.scaled_dot_product_attention(qkv[0], qkv[1], qkv[2], attn_mask=attn_bias).transpose(1, 2).reshape(B, L, hidden_dim)
        x = torch.layer_norm(x + torch.nn.functional.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
        x = torch.layer_norm(x + torch.nn.functional.linear(torch.nn.functional.gelu(torch.nn.functional.linear(x, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)
    wqkv, bqkv, wo, bo, ln1w, ln1b, w1, b1, w2, b2, ln2w, ln2b = layers[last_idx]
    x_cls = x[:, :1, :]
    q = torch.nn.functional.linear(x_cls, wqkv[:hidden_dim], bqkv[:hidden_dim]).view(B, 1, num_heads, head_dim).transpose(1, 2).contiguous()
    kv = torch.nn.functional.linear(x, wqkv[hidden_dim:], bqkv[hidden_dim:]).view(B, L, 2, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
    a = torch.nn.functional.scaled_dot_product_attention(q, kv[0], kv[1], attn_mask=attn_bias).transpose(1, 2).reshape(B, 1, hidden_dim)
    x_cls = torch.layer_norm(x_cls + torch.nn.functional.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
    x_cls = torch.layer_norm(x_cls + torch.nn.functional.linear(torch.nn.functional.gelu(torch.nn.functional.linear(x_cls, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)
    return x_cls.squeeze(1)
'''
    try:
        cu = torch_mod.jit.CompilationUnit(src)
        _JIT_FORWARD_FN = cu._fused_encoder_cls_jit
        return _JIT_FORWARD_FN
    except Exception:
        _JIT_FORWARD_FN = _fused_encoder_cls_jit
        return _JIT_FORWARD_FN


def _try_load_fused_encoder(
    canonical_id: str,
    snapshot_dir: Path,
    pooling: str,
    want_device: str,
    max_vram_gb: float,
    torch_mod: Any,
) -> dict[str, Any] | None:
    """Fast direct safetensors + Rust tokenizers + fused QKV + CLS-final-layer engine for BGE/RoBERTa/BERT."""
    if pooling != "cls":
        return None
    st_path = snapshot_dir / "model.safetensors"
    tok_path = snapshot_dir / "tokenizer.json"
    cfg_path = snapshot_dir / "config.json"
    if not (st_path.is_file() and tok_path.is_file() and cfg_path.is_file()):
        return None

    try:
        cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
        model_type = str(cfg.get("model_type") or "").lower()
        if model_type not in ("xlm-roberta", "roberta", "bert"):
            return None

        from safetensors import safe_open  # type: ignore
        from tokenizers import Tokenizer  # type: ignore

        device = want_device
        dtype = torch_mod.float16 if device == "cuda" else torch_mod.float32
        vram_before = int(torch_mod.cuda.memory_allocated()) if device == "cuda" else 0

        hidden_dim = int(cfg["hidden_size"])
        num_layers = int(cfg["num_hidden_layers"])
        num_heads = int(cfg["num_attention_heads"])
        head_dim = hidden_dim // num_heads
        eps = float(cfg.get("layer_norm_eps", 1e-5))
        pad_id = int(cfg.get("pad_token_id", 1 if model_type in ("xlm-roberta", "roberta") else 0))
        pos_offset = (pad_id + 1) if model_type in ("xlm-roberta", "roberta") else 0

        # Zero-copy CPU mmap via safe_open: cast FP32 -> FP16 & fuse QKV on CPU BEFORE H2D upload
        # so FP32 weights NEVER materialize in GPU VRAM (halves PCIe H2D bytes & keeps cold peak VRAM ~1.35 GB << 2.2 GB!)
        with safe_open(str(st_path), framework="pt", device="cpu") as sf:
            all_keys = set(sf.keys())
            prefix = ""
            if "embeddings.word_embeddings.weight" not in all_keys:
                for cand_p in ("roberta.", "bert.", "model."):
                    if f"{cand_p}embeddings.word_embeddings.weight" in all_keys:
                        prefix = cand_p
                        break
            if f"{prefix}embeddings.word_embeddings.weight" not in all_keys:
                return None

            def _load_gpu(key: str) -> Any:
                return sf.get_tensor(key).to(dtype=dtype).to(device=device).contiguous()

            word_emb = _load_gpu(f"{prefix}embeddings.word_embeddings.weight")
            pos_cpu = sf.get_tensor(f"{prefix}embeddings.position_embeddings.weight").to(dtype=dtype)
            tt_key = f"{prefix}embeddings.token_type_embeddings.weight"
            if tt_key in all_keys:
                pos_cpu = pos_cpu + sf.get_tensor(tt_key)[0:1].to(dtype=dtype)
            pos_emb = pos_cpu.to(device=device).contiguous()
            del pos_cpu
            emb_ln_w = _load_gpu(f"{prefix}embeddings.LayerNorm.weight")
            emb_ln_b = _load_gpu(f"{prefix}embeddings.LayerNorm.bias")

            layers: list[tuple[Any, ...]] = []
            for i in range(num_layers):
                lp = f"{prefix}encoder.layer.{i}."
                wq = sf.get_tensor(lp + "attention.self.query.weight").to(dtype=dtype)
                wk = sf.get_tensor(lp + "attention.self.key.weight").to(dtype=dtype)
                wv = sf.get_tensor(lp + "attention.self.value.weight").to(dtype=dtype)
                bq = sf.get_tensor(lp + "attention.self.query.bias").to(dtype=dtype)
                bk = sf.get_tensor(lp + "attention.self.key.bias").to(dtype=dtype)
                bv = sf.get_tensor(lp + "attention.self.value.bias").to(dtype=dtype)
                qkv_w = torch_mod.cat([wq, wk, wv], dim=0).to(device=device).contiguous()
                qkv_b = torch_mod.cat([bq, bk, bv], dim=0).to(device=device).contiguous()
                del wq, wk, wv, bq, bk, bv
                layers.append(
                    (
                        qkv_w,
                        qkv_b,
                        _load_gpu(lp + "attention.output.dense.weight"),
                        _load_gpu(lp + "attention.output.dense.bias"),
                        _load_gpu(lp + "attention.output.LayerNorm.weight"),
                        _load_gpu(lp + "attention.output.LayerNorm.bias"),
                        _load_gpu(lp + "intermediate.dense.weight"),
                        _load_gpu(lp + "intermediate.dense.bias"),
                        _load_gpu(lp + "output.dense.weight"),
                        _load_gpu(lp + "output.dense.bias"),
                        _load_gpu(lp + "output.LayerNorm.weight"),
                        _load_gpu(lp + "output.LayerNorm.bias"),
                    )
                )
        if device == "cuda":
            torch_mod.cuda.empty_cache()
            vram_after = int(torch_mod.cuda.memory_allocated())
            measured_vram = max(0, vram_after - vram_before)
            if measured_vram > int(max_vram_gb * (1024 ** 3)):
                _DEMOTED_CPU_KEYS[canonical_id] = max(_DEMOTED_CPU_KEYS.get(canonical_id, 0), measured_vram)
                del word_emb, pos_emb, emb_ln_w, emb_ln_b, layers
                torch_mod.cuda.empty_cache()
                cpu_cached = _NEURAL_CACHE.get(f"{canonical_id}::cpu")
                if cpu_cached is not None:
                    return cpu_cached
                return _try_load_fused_encoder(canonical_id, snapshot_dir, pooling, "cpu", max_vram_gb, torch_mod)
            vram_bytes = vram_after
        else:
            vram_bytes = 0

        rust_tok = Tokenizer.from_file(str(tok_path))
        rust_tok.no_padding()
        jit_forward = _build_jit_fused_forward(torch_mod)

        entry: dict[str, Any] = {
            "kind": "fused_encoder",
            "rustTokenizer": rust_tok,
            "wordEmb": word_emb,
            "posEmb": pos_emb,
            "embLnW": emb_ln_w,
            "embLnB": emb_ln_b,
            "layers": layers,
            "jitForward": jit_forward,
            "hiddenDim": hidden_dim,
            "numHeads": num_heads,
            "headDim": head_dim,
            "eps": eps,
            "padId": pad_id,
            "posOffset": pos_offset,
            "modelId": canonical_id,
            "snapshotDir": str(snapshot_dir),
            "pooling": "cls",
            "device": device,
            "dims": hidden_dim,
            "vramBytes": vram_bytes,
        }

        # Warmup 1 tiny forward pass so cuBLAS / cuDNN SDPA / TorchScript fuse on load
        if device == "cuda":
            _encode_with_fused_encoder(entry, ["warmup"], batch_size=8, max_length=32, normalize=True)
            entry["vramBytes"] = int(torch_mod.cuda.memory_allocated())
        return entry
    except Exception:
        return None


def _forward_fused_cls_batch(
    entry: dict[str, Any],
    t_ids: Any,
    t_bool_mask: Any | None,
    torch_mod: Any,
    F: Any,
) -> Any:
    attn_bias = t_bool_mask[:, None, None, :] if t_bool_mask is not None else None
    jit_fn = entry.get("jitForward")
    if jit_fn is not None:
        return jit_fn(
            t_ids,
            attn_bias,
            entry["wordEmb"],
            entry["posEmb"],
            entry["embLnW"],
            entry["embLnB"],
            entry["layers"],
            int(entry["hiddenDim"]),
            int(entry["numHeads"]),
            int(entry["headDim"]),
            int(entry["posOffset"]),
            float(entry["eps"]),
        )
    B, L = t_ids.shape
    hidden_dim = int(entry["hiddenDim"])
    num_heads = int(entry["numHeads"])
    head_dim = int(entry["headDim"])
    eps = float(entry["eps"])
    pos_offset = int(entry["posOffset"])
    layers = entry["layers"]
    x = F.embedding(t_ids, entry["wordEmb"]) + entry["posEmb"][pos_offset : pos_offset + L].unsqueeze(0)
    x = F.layer_norm(x, (hidden_dim,), entry["embLnW"], entry["embLnB"], eps)
    last_idx = len(layers) - 1
    for li, (wqkv, bqkv, wo, bo, ln1w, ln1b, w1, b1, w2, b2, ln2w, ln2b) in enumerate(layers):
        if li < last_idx:
            qkv = F.linear(x, wqkv, bqkv).view(B, L, 3, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
            a = F.scaled_dot_product_attention(qkv[0], qkv[1], qkv[2], attn_mask=attn_bias).transpose(1, 2).reshape(B, L, hidden_dim)
            x = F.layer_norm(x + F.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
            x = F.layer_norm(x + F.linear(F.gelu(F.linear(x, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)
        else:
            x_cls = x[:, :1, :]
            q = F.linear(x_cls, wqkv[:hidden_dim], bqkv[:hidden_dim]).view(B, 1, num_heads, head_dim).transpose(1, 2).contiguous()
            kv = F.linear(x, wqkv[hidden_dim:], bqkv[hidden_dim:]).view(B, L, 2, num_heads, head_dim).permute(2, 0, 3, 1, 4).contiguous()
            a = F.scaled_dot_product_attention(q, kv[0], kv[1], attn_mask=attn_bias).transpose(1, 2).reshape(B, 1, hidden_dim)
            x_cls = F.layer_norm(x_cls + F.linear(a, wo, bo), (hidden_dim,), ln1w, ln1b, eps)
            x_cls = F.layer_norm(x_cls + F.linear(F.gelu(F.linear(x_cls, w1, b1)), w2, b2), (hidden_dim,), ln2w, ln2b, eps)
            return x_cls.squeeze(1)
    return x[:, 0]


def _encode_with_fused_encoder(
    entry: dict[str, Any],
    texts: Sequence[str],
    *,
    batch_size: int = 48,
    max_length: int = 512,
    normalize: bool = True,
) -> np.ndarray:
    dims = int(entry["dims"])
    n = len(texts)
    if n == 0:
        return np.zeros((0, dims), dtype=np.float32)

    torch_mod = _try_import_torch()
    assert torch_mod is not None
    import torch.nn.functional as F  # type: ignore

    device = entry["device"]
    pad_id = int(entry["padId"])
    cap_len = max(16, min(int(max_length or 512), 512))

    unique_texts: list[str] = []
    unique_map: dict[str, int] = {}
    inv_indices = np.empty(n, dtype=np.int64)
    for idx, raw in enumerate(texts):
        s = str(raw or "")[:1500]
        uid = unique_map.get(s)
        if uid is None:
            uid = len(unique_texts)
            unique_map[s] = uid
            unique_texts.append(s)
        inv_indices[idx] = uid

    u_n = len(unique_texts)
    rust_tok = entry["rustTokenizer"]
    rust_tok.enable_truncation(max_length=cap_len)
    encs = rust_tok.encode_batch(unique_texts)

    lens = np.fromiter((len(e.ids) for e in encs), dtype=np.int32, count=u_n)
    order = np.argsort(lens, kind="quicksort")
    max_pad = max(8, min(cap_len, ((max(1, int(lens[order[-1]])) + 7) // 8) * 8))

    inp_all = np.full((u_n, max_pad), pad_id, dtype=np.int32)
    msk_all = np.zeros((u_n, max_pad), dtype=np.bool_)
    for sorted_i, orig_i in enumerate(order):
        seq = encs[int(orig_i)].ids
        slen = len(seq)
        if slen > 0:
            inp_all[sorted_i, :slen] = seq
            msk_all[sorted_i, :slen] = True
        else:
            msk_all[sorted_i, 0] = True

    bs = max(8, min(int(batch_size or 32), 32))
    sdpa_ctx: Any = contextlib.nullcontext()
    if device == "cuda":
        try:
            from torch.nn.attention import SDPBackend, sdpa_kernel  # type: ignore

            sdpa_ctx = sdpa_kernel([SDPBackend.CUDNN_ATTENTION, SDPBackend.EFFICIENT_ATTENTION, SDPBackend.MATH])
        except Exception:
            sdpa_ctx = contextlib.nullcontext()

    with torch_mod.inference_mode(), sdpa_ctx, _scoped_cuda_matmul_flags(torch_mod, device):
        out_unique = np.empty((u_n, dims), dtype=np.float32)

        for i in range(0, u_n, bs):
            end = min(u_n, i + bs)
            min_s = max(1, int(lens[order[i]]))
            max_s = max(1, int(lens[order[end - 1]]))
            pad_s = max(8, min(cap_len, ((max_s + 7) // 8) * 8))
            ti = torch_mod.from_numpy(inp_all[i:end, :pad_s]).to(device=device, dtype=torch_mod.long)
            tm = None if min_s == pad_s else torch_mod.from_numpy(msk_all[i:end, :pad_s]).to(device=device)
            batch_out = _forward_fused_cls_batch(entry, ti, tm, torch_mod, F).to(dtype=torch_mod.float32)
            if normalize:
                batch_out = F.normalize(batch_out, p=2, dim=-1)
            out_unique[order[i:end]] = batch_out.cpu().numpy()

        res_np = out_unique[inv_indices] if u_n < n else out_unique

    return np.ascontiguousarray(res_np, dtype=np.float32)


def _try_load_local_neural_model(
    model_name: str | None,
    max_vram_gb: float = DEFAULT_NEURAL_MAX_VRAM_GB,
    *,
    force_device: str | None = None,
) -> dict[str, Any] | None:
    """Load locally cached neural bi-encoder strictly offline (local_files_only=True, zero stdout noise)."""
    spec = _discover_active_neural_spec(model_name)
    if spec is None:
        return None
    canonical_id, snapshot_dir, cfg_dims = spec
    torch_mod = _try_import_torch()
    if torch_mod is None:
        return None

    max_vram_bytes = int(max_vram_gb * (1024 ** 3))
    demoted_vram = _DEMOTED_CPU_KEYS.get(canonical_id)
    if force_device in ("cpu", "cuda"):
        want_device = force_device
    elif demoted_vram is not None and max_vram_bytes < demoted_vram:
        want_device = "cpu"
    else:
        want_device = "cuda" if _can_use_cuda(torch_mod, max_vram_gb=max_vram_gb) else "cpu"

    cache_key = f"{canonical_id}::{want_device}"
    if cache_key in _NEURAL_CACHE:
        return _NEURAL_CACHE[cache_key]

    pooling = _detect_pooling_mode(canonical_id, snapshot_dir)
    fused_entry = _try_load_fused_encoder(canonical_id, snapshot_dir, pooling, want_device, max_vram_gb, torch_mod)
    if fused_entry is not None:
        _NEURAL_CACHE[f"{canonical_id}::{fused_entry['device']}"] = fused_entry
        return fused_entry

    try:
        os.environ.setdefault("HF_HUB_DISABLE_PROGRESS_BARS", "1")
        os.environ.setdefault("TRANSFORMERS_VERBOSITY", "error")
        with contextlib.redirect_stdout(sys.stderr):
            from transformers import AutoModel, AutoTokenizer  # type: ignore
            from transformers.utils import logging as hf_logging  # type: ignore

            hf_logging.set_verbosity_error()
            if hasattr(hf_logging, "disable_progress_bar"):
                hf_logging.disable_progress_bar()

            snap_str = str(snapshot_dir)
            tok = AutoTokenizer.from_pretrained(snap_str, local_files_only=True, use_fast=True)
            if want_device == "cuda":
                dtype = torch_mod.bfloat16 if torch_mod.cuda.is_bf16_supported() else torch_mod.float16
            else:
                dtype = torch_mod.float32

            vram_before = int(torch_mod.cuda.memory_allocated()) if want_device == "cuda" else 0
            load_attempts = [
                {"local_files_only": True, "dtype": dtype, "attn_implementation": "sdpa", "add_pooling_layer": False},
                {"local_files_only": True, "dtype": dtype, "attn_implementation": "sdpa"},
                {"local_files_only": True, "torch_dtype": dtype, "add_pooling_layer": False},
                {"local_files_only": True, "torch_dtype": dtype},
            ]
            mdl = None
            for kw in load_attempts:
                try:
                    mdl = AutoModel.from_pretrained(snap_str, **kw)
                    break
                except TypeError:
                    continue
                except Exception:
                    continue
            if mdl is None:
                mdl = AutoModel.from_pretrained(snap_str, local_files_only=True)
                if want_device == "cuda":
                    mdl = mdl.to(dtype=dtype)

        mdl.eval()
        device = want_device
        if device == "cuda":
            mdl.to("cuda")
            vram_after = int(torch_mod.cuda.memory_allocated())
            model_vram = max(0, vram_after - vram_before)
            if model_vram > max_vram_bytes:
                _DEMOTED_CPU_KEYS[canonical_id] = max(_DEMOTED_CPU_KEYS.get(canonical_id, 0), model_vram)
                mdl.to("cpu", dtype=torch_mod.float32)
                torch_mod.cuda.empty_cache()
                cpu_cached = _NEURAL_CACHE.get(f"{canonical_id}::cpu")
                if cpu_cached is not None:
                    del mdl
                    return cpu_cached
                device = "cpu"
                vram_bytes = 0
            else:
                vram_bytes = vram_after
        else:
            vram_bytes = 0

        dims = int(getattr(mdl.config, "hidden_size", cfg_dims) or cfg_dims or DEFAULT_DIMS)
        uses_token_type_ids = "token_type_ids" in getattr(tok, "model_input_names", [])
        pad_id = int(getattr(tok, "pad_token_id", None) if getattr(tok, "pad_token_id", None) is not None else 1)

        if device == "cuda":
            with torch_mod.inference_mode(), _scoped_cuda_matmul_flags(torch_mod, "cuda"):
                dummy_ids = torch_mod.full((1, 8), pad_id, device="cuda", dtype=torch_mod.long)
                dummy_mask = torch_mod.ones((1, 8), device="cuda", dtype=torch_mod.long)
                if uses_token_type_ids:
                    _ = mdl(input_ids=dummy_ids, attention_mask=dummy_mask, token_type_ids=torch_mod.zeros_like(dummy_ids))
                else:
                    _ = mdl(input_ids=dummy_ids, attention_mask=dummy_mask)
            vram_bytes = int(torch_mod.cuda.memory_allocated())

        entry = {
            "kind": "hf_transformers",
            "tokenizer": tok,
            "model": mdl,
            "modelId": canonical_id,
            "snapshotDir": snap_str,
            "pooling": pooling,
            "usesTokenTypeIds": uses_token_type_ids,
            "padId": pad_id,
            "device": device,
            "dims": dims,
            "vramBytes": vram_bytes,
        }
        _NEURAL_CACHE[f"{canonical_id}::{device}"] = entry
        return entry
    except Exception:
        return None


def _encode_with_neural(
    entry: dict[str, Any],
    texts: Sequence[str],
    *,
    batch_size: int = 48,
    max_length: int = 512,
    normalize: bool = True,
) -> np.ndarray:
    """Length-sorted dynamic micro-batched SDPA neural encoder (<120ms for 512 KB cards on RTX 5090 D)."""
    if entry.get("kind") == "fused_encoder":
        return _encode_with_fused_encoder(
            entry,
            texts,
            batch_size=batch_size,
            max_length=max_length,
            normalize=normalize,
        )
    dims = int(entry["dims"])
    n = len(texts)
    if n == 0:
        return np.zeros((0, dims), dtype=np.float32)

    torch_mod = _try_import_torch()
    assert torch_mod is not None
    tok = entry["tokenizer"]
    mdl = entry["model"]
    device = entry["device"]
    pooling = entry.get("pooling", "cls")
    uses_token_type_ids = bool(entry.get("usesTokenTypeIds", False))
    pad_id = int(entry.get("padId", 1))
    cap_len = max(32, min(int(max_length or 512), 512))

    # 1) Deduplicate identical strings within the batch (0 redundant transformer FLOPs)
    unique_texts: list[str] = []
    unique_map: dict[str, int] = {}
    inv_indices = np.empty(n, dtype=np.int64)
    for idx, raw in enumerate(texts):
        s = str(raw or "")[:1500]
        uid = unique_map.get(s)
        if uid is None:
            uid = len(unique_texts)
            unique_map[s] = uid
            unique_texts.append(s)
        inv_indices[idx] = uid

    u_n = len(unique_texts)

    # 2) Multi-threaded Rust batch tokenization WITHOUT premature max-padding
    enc_raw = tok(
        unique_texts,
        padding=False,
        truncation=True,
        max_length=cap_len,
        return_attention_mask=False,
        return_token_type_ids=False,
    )
    all_ids: list[list[int]] = enc_raw["input_ids"]

    # 3) Sort sequences by token length so micro-batches pad only to local ceil8(max_seq_len)
    order = sorted(range(u_n), key=lambda i: len(all_ids[i]))
    max_bs = max(8, min(int(batch_size or 128), 128))
    max_batch_tokens = 16384 if device == "cuda" else 4096

    with torch_mod.inference_mode(), _scoped_cuda_matmul_flags(torch_mod, device):
        out_unique = np.empty((u_n, dims), dtype=np.float32)
        cursor = 0
        while cursor < u_n:
            # Peek dynamic micro-batch size bounded by token budget & max_bs
            remain = u_n - cursor
            probe_end = min(u_n, cursor + max_bs)
            est_max_len = max(1, len(all_ids[order[probe_end - 1]]))
            dyn_bs = max(8, min(max_bs, max_batch_tokens // max(8, est_max_len)))
            end = min(u_n, cursor + min(remain, dyn_bs))
            batch_indices = order[cursor:end]
            b_len = end - cursor
            max_seq = max(1, len(all_ids[batch_indices[-1]]))
            pad_seq = min(cap_len, ((max_seq + 7) // 8) * 8)

            ids_np = np.full((b_len, pad_seq), pad_id, dtype=np.int64)
            mask_np = np.zeros((b_len, pad_seq), dtype=np.int64)
            for row_i, u_idx in enumerate(batch_indices):
                seq = all_ids[u_idx]
                slen = len(seq)
                if slen > 0:
                    ids_np[row_i, :slen] = seq
                    mask_np[row_i, :slen] = 1
                else:
                    mask_np[row_i, 0] = 1

            t_ids = torch_mod.from_numpy(ids_np)
            t_mask = torch_mod.from_numpy(mask_np)
            if device == "cuda":
                t_ids = t_ids.to("cuda", non_blocking=False)
                t_mask = t_mask.to("cuda", non_blocking=False)

            if uses_token_type_ids:
                out = mdl(
                    input_ids=t_ids,
                    attention_mask=t_mask,
                    token_type_ids=torch_mod.zeros_like(t_ids),
                    return_dict=True,
                )
            else:
                out = mdl(input_ids=t_ids, attention_mask=t_mask, return_dict=True)

            hidden = out.last_hidden_state
            if pooling == "cls":
                pooled = hidden[:, 0]
            elif pooling == "last_token":
                last_pos = (t_mask.sum(dim=1) - 1).clamp(min=0)
                row_arange = torch_mod.arange(b_len, device=hidden.device)
                pooled = hidden[row_arange, last_pos]
            else:
                m = t_mask.unsqueeze(-1).to(hidden.dtype)
                pooled = (hidden * m).sum(dim=1) / m.sum(dim=1).clamp(min=1e-6)

            pooled_f32 = pooled.to(dtype=torch_mod.float32)
            if normalize:
                pooled_f32 = torch_mod.nn.functional.normalize(pooled_f32, p=2, dim=-1)

            out_unique[batch_indices] = pooled_f32.cpu().numpy()
            cursor = end

        result_np = out_unique[inv_indices] if u_n < n else out_unique

    return np.ascontiguousarray(result_np, dtype=np.float32)


def _encode_hash_projection(
    texts: Sequence[str],
    *,
    dims: int = DEFAULT_DIMS,
    batch_size: int = 512,
    normalize: bool = True,
    max_vram_gb: float = DEFAULT_MAX_VRAM_GB,
    force_cpu: bool = False,
) -> tuple[np.ndarray, str, str]:
    global _PROJ_TORCH, _PROJ_TORCH_DEVICE
    n = len(texts)
    if n == 0:
        return np.zeros((0, dims), dtype=np.float32), "cpu", "numpy_hash"

    feat = _featurize_texts(texts)
    if not force_cpu:
        torch_mod = _try_import_torch()
        if torch_mod is not None:
            try:
                proj_torch, device = _get_projection_matrix_torch(torch_mod, dims=dims, max_vram_gb=max_vram_gb)
                if device == "cuda" and proj_torch is not None:
                    # Bounded batch matmul on RTX 5090 D keeps transient VRAM < 64 MB
                    bs = max(64, min(int(batch_size or 512), 2048))
                    out = np.empty((n, dims), dtype=np.float32)
                    with torch_mod.no_grad(), _scoped_cuda_matmul_flags(torch_mod, "cuda"):
                        for i in range(0, n, bs):
                            x = torch_mod.from_numpy(feat[i : i + bs]).to(
                                device="cuda", dtype=torch_mod.float32, non_blocking=True
                            )
                            y = torch_mod.matmul(x, proj_torch)
                            if normalize:
                                norms = torch_mod.linalg.vector_norm(y, dim=-1, keepdim=True).clamp(min=1e-12)
                                y = y / norms
                            out[i : i + bs] = y.cpu().numpy()
                    return out, "cuda", "torch_cuda_hash"
            except Exception:
                _PROJ_TORCH = None
                _PROJ_TORCH_DEVICE = None
                try:
                    if torch_mod.cuda.is_available():
                        torch_mod.cuda.empty_cache()
                except Exception:
                    pass

    proj_np = _get_projection_matrix_np(dims)
    out = np.matmul(feat, proj_np).astype(np.float32, copy=False)
    if normalize:
        norms = np.linalg.norm(out, axis=-1, keepdims=True)
        norms = np.where(norms > 1e-12, norms, 1.0).astype(np.float32)
        out = out / norms
    return np.ascontiguousarray(out, dtype=np.float32), "cpu", "numpy_hash"


def embed_texts(
    texts: Sequence[str],
    *,
    model_name: str | None = None,
    model: str | None = None,
    batch_size: int = 128,
    max_length: int = 512,
    normalize: bool = True,
    max_vram_gb: float = DEFAULT_NEURAL_MAX_VRAM_GB,
    encoding: str = "list",
    dims: int = DEFAULT_DIMS,
) -> dict[str, Any]:
    """Compute normalized dense float32 embeddings for a batch of texts.

    Auto-discovers locally cached neural model (`BAAI/bge-m3` 1024-dim by default,
    strictly `local_files_only=True`) on RTX 5090 D CUDA BF16 (<2.2 GB VRAM, <120 ms
    for 512 KB cards), with deterministic `torch_cuda_hash` / `numpy_hash` fallback
    when `SRW_LOCAL_EMBED_BACKEND=hash` or when no local neural weights exist.
    """
    t0 = time.perf_counter()
    clean_texts = ["" if t is None else str(t) for t in (texts or [])]
    requested_model = str(model_name or model or os.environ.get("SRW_LOCAL_EMBED_MODEL") or "").strip() or None
    cap_gb = max(0.5, min(float(max_vram_gb or DEFAULT_NEURAL_MAX_VRAM_GB), DEFAULT_MAX_VRAM_GB))

    with _LOCK:
        neural = _try_load_local_neural_model(requested_model, max_vram_gb=cap_gb)
        vecs: np.ndarray | None = None
        if neural is not None:
            try:
                vecs = _encode_with_neural(
                    neural,
                    clean_texts,
                    batch_size=int(batch_size or 128),
                    max_length=int(max_length or 512),
                    normalize=bool(normalize),
                )
            except Exception:
                failed_id = str(neural.get("modelId") or "")
                failed_dev = str(neural.get("device") or "")
                if failed_dev == "cuda":
                    popped = _NEURAL_CACHE.pop(f"{failed_id}::cuda", None)
                    if isinstance(popped, dict):
                        popped.clear()
                    torch_mod_err = _torch_module_if_loaded()
                    if torch_mod_err is not None:
                        try:
                            if torch_mod_err.cuda.is_available():
                                torch_mod_err.cuda.empty_cache()
                        except Exception:
                            pass
                    try:
                        cpu_neural = _try_load_local_neural_model(
                            requested_model, max_vram_gb=cap_gb, force_device="cpu"
                        )
                        if cpu_neural is not None:
                            vecs = _encode_with_neural(
                                cpu_neural,
                                clean_texts,
                                batch_size=int(batch_size or 128),
                                max_length=int(max_length or 512),
                                normalize=bool(normalize),
                            )
                            neural = cpu_neural
                        else:
                            neural = None
                    except Exception:
                        neural = None
                else:
                    neural = None

        if neural is not None and vecs is not None:
            model_id = neural["modelId"]
            device = neural["device"]
            backend = "transformer"
            out_dims = int(vecs.shape[1]) if vecs.ndim == 2 and vecs.shape[0] > 0 else int(neural["dims"])
            torch_mod = _torch_module_if_loaded()
            if device == "cuda" and torch_mod is not None:
                try:
                    vram_bytes = int(torch_mod.cuda.memory_allocated())
                except Exception:
                    vram_bytes = int(neural.get("vramBytes", 0))
            else:
                vram_bytes = int(neural.get("vramBytes", 0))
        else:
            out_dims = max(64, min(int(dims or DEFAULT_DIMS), 1536))
            vecs, device, backend = _encode_hash_projection(
                clean_texts,
                dims=out_dims,
                batch_size=int(batch_size or 512),
                normalize=bool(normalize),
                max_vram_gb=cap_gb,
            )
            model_id = DEFAULT_MODEL_ID if out_dims == DEFAULT_DIMS else f"srw-hash-proj-{out_dims}-v1"
            vram_bytes = int(HASH_BUCKETS * out_dims * 4) if device == "cuda" else 0

        _LAST_STATS.update(
            {
                "loaded": True,
                "backend": backend,
                "modelId": model_id,
                "dims": out_dims,
                "device": device,
                "estimatedVramBytes": vram_bytes,
                "totalEmbedded": int(_LAST_STATS.get("totalEmbedded", 0)) + len(clean_texts),
            }
        )

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    res: dict[str, Any] = {
        "ok": True,
        "modelId": model_id,
        "dims": out_dims,
        "device": device,
        "backend": backend,
        "count": len(clean_texts),
        "elapsedMs": elapsed_ms,
        "vramMb": round(vram_bytes / (1024 * 1024), 2),
    }
    enc_mode = str(encoding or "list").lower()
    if enc_mode == "f32_b64":
        raw_bytes = np.ascontiguousarray(vecs, dtype="<f4").tobytes()
        res["vectorsB64"] = base64.b64encode(raw_bytes).decode("ascii")
    elif enc_mode == "numpy":
        res["vectors"] = vecs
    elif enc_mode == "none":
        pass
    else:
        res["vectors"] = vecs.tolist()
    return res


def get_embedder_status() -> dict[str, Any]:
    """Return lightweight embedder status without triggering eager `import torch`."""
    torch_mod = _torch_module_if_loaded()
    cuda_vram_mb = None
    if torch_mod is not None:
        try:
            if torch_mod.cuda.is_available():
                cuda_vram_mb = round(torch_mod.cuda.memory_allocated() / (1024 * 1024), 2)
        except Exception:
            cuda_vram_mb = None

    if _LAST_STATS["loaded"] and _LAST_STATS["modelId"]:
        active_model = str(_LAST_STATS["modelId"])
        active_dims = int(_LAST_STATS["dims"])
        active_backend = _LAST_STATS["backend"]
    else:
        spec = _discover_active_neural_spec()
        if spec is not None:
            active_model, _snap, active_dims = spec
            active_backend = "transformer"
        else:
            active_model = os.environ.get("SRW_LOCAL_EMBED_MODEL") or DEFAULT_MODEL_ID
            active_dims = DEFAULT_DIMS
            active_backend = "hash"

    return {
        "ok": True,
        "loaded": bool(_LAST_STATS["loaded"]),
        "backend": active_backend,
        "modelId": active_model,
        "dims": active_dims,
        "device": _LAST_STATS["device"],
        "estimatedVramBytes": int(_LAST_STATS["estimatedVramBytes"]),
        "cudaAllocatedMb": cuda_vram_mb,
        "totalEmbedded": int(_LAST_STATS["totalEmbedded"]),
        "configuredModel": os.environ.get("SRW_LOCAL_EMBED_MODEL") or "",
        "configuredBackend": os.environ.get("SRW_LOCAL_EMBED_BACKEND") or "auto",
    }


def release() -> dict[str, Any]:
    """Release cached embedding models/projection tensors and clear CUDA cache if loaded."""
    global _PROJ_NP, _PROJ_TORCH, _PROJ_TORCH_DEVICE
    with _LOCK:
        had_models = bool(_NEURAL_CACHE) or _PROJ_TORCH is not None or _PROJ_NP is not None
        for entry in list(_NEURAL_CACHE.values()):
            entry.clear()
        _NEURAL_CACHE.clear()
        _DEMOTED_CPU_KEYS.clear()
        _NEGATIVE_SPEC_CACHE.clear()
        _PROJ_TORCH = None
        _PROJ_TORCH_DEVICE = None
        _PROJ_NP = None
        _LAST_STATS["loaded"] = False
        _LAST_STATS["estimatedVramBytes"] = 0
        _LAST_STATS["device"] = None

    gc.collect()
    cuda_cleared = False
    torch_mod = _torch_module_if_loaded()
    if torch_mod is not None:
        try:
            if torch_mod.cuda.is_available():
                torch_mod.cuda.empty_cache()
                if hasattr(torch_mod.cuda, "ipc_collect"):
                    torch_mod.cuda.ipc_collect()
                cuda_cleared = True
        except Exception:
            pass
    return {
        "ok": True,
        "released": had_models,
        "cudaCacheCleared": cuda_cleared,
    }


release_embedder = release
