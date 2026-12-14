"""Optional Kronos K-line foundation model inference & strictly causal factor adapter.

Clean pure-PyTorch inference implementation compatible with official MIT-licensed
NeoQuasar/Kronos weights (shiyu-coder/Kronos, arXiv:2508.02739), requiring zero
extra pip packages beyond the existing PyTorch/NumPy/Pandas stack:
  - Native .safetensors binary reader (no external `safetensors` package required)
  - Pure PyTorch BSQuantizer + Transformer/RoPE inference (no `einops` required)
  - Stdlib HTTPS HuggingFace weight cache under `<data_dir>/models/kronos/`
  - Strict causal sliding-window inference + pretraining-cutoff contamination flag
"""
from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import logging
import math
import mmap
import os
from pathlib import Path
import struct
import time
from typing import Any, Callable
import urllib.request
import warnings

import numpy as np
import pandas as pd

# Conservative pretraining corpus cutoff before arXiv:2508.02739 (2025-08-02).
KRONOS_PRETRAIN_CUTOFF = "2025-06-30"

KRONOS_MODEL_REGISTRY: dict[str, dict[str, Any]] = {
    "kronos-mini": {
        "repoId": "NeoQuasar/Kronos-mini",
        "tokenizerRepoId": "NeoQuasar/Kronos-Tokenizer-2k",
        "params": "4.1M",
        "maxContext": 2048,
        "approxMb": 17,
        "desc": "轻量极速版（4.1M 参数，2048 上下文，适合本地快速试点与批量扫描）",
    },
    "kronos-small": {
        "repoId": "NeoQuasar/Kronos-small",
        "tokenizerRepoId": "NeoQuasar/Kronos-Tokenizer-base",
        "params": "24.7M",
        "maxContext": 512,
        "approxMb": 100,
        "desc": "标准均衡版（24.7M 参数，512 上下文，RTX 5090 单批推理毫秒级）",
    },
    "kronos-base": {
        "repoId": "NeoQuasar/Kronos-base",
        "tokenizerRepoId": "NeoQuasar/Kronos-Tokenizer-base",
        "params": "102.3M",
        "maxContext": 512,
        "approxMb": 410,
        "desc": "高精度全量开源版（102.3M 参数，512 上下文，建议 CUDA GPU）",
    },
}


def kronos_pretrain_quality_flag(start_date: str | None, end_date: str | None, model_name: str = "kronos-mini") -> dict[str, Any] | None:
    """Emit an explicit data-contamination warning whenever evaluation overlaps pretraining."""
    start = str(start_date or "")[:10]
    end = str(end_date or "")[:10]
    if start and start <= KRONOS_PRETRAIN_CUTOFF:
        overlap_end = min(end, KRONOS_PRETRAIN_CUTOFF) if end else KRONOS_PRETRAIN_CUTOFF
        return {
            "code": "kronos_pretrain_window_overlap",
            "severity": "warning",
            "source": "kronos_signal",
            "modelName": model_name,
            "pretrainCutoff": KRONOS_PRETRAIN_CUTOFF,
            "overlapRange": [start, overlap_end],
            "message": (
                f"模型训练期重叠提示：{model_name} 预训练语料覆盖 45 家全球交易所历史 K 线（论文发布于 2025-08-02，"
                f"保守截断日 {KRONOS_PRETRAIN_CUTOFF}），当前回测区间起始于 {start}，存在训练期记忆污染可能；"
                f"仅 {KRONOS_PRETRAIN_CUTOFF} 之后的区间属严格发布后样本外（Post-Release OOS）。"
            ),
        }
    return None


def _try_import_torch():
    try:
        import torch  # type: ignore
        return torch
    except Exception:
        return None


def _model_cache_dir(data_dir: str | Path, repo_id: str) -> Path:
    slug = repo_id.replace("/", "__")
    return Path(data_dir) / "models" / "kronos" / slug


def _hf_base_url() -> str:
    return os.environ.get("HF_ENDPOINT", "https://huggingface.co").rstrip("/")


def _download_file(url: str, dest: Path, timeout: int = 120) -> Path:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    req = urllib.request.Request(url, headers={"User-Agent": "QuantWorkbench-Kronos/1.0"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp, tmp.open("wb") as out:
            while True:
                chunk = resp.read(1024 * 256)
                if not chunk:
                    break
                out.write(chunk)
        os.replace(tmp, dest)
        return dest
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def ensure_hf_weights(data_dir: str | Path, repo_id: str, *, auto_download: bool = False) -> Path:
    cache_dir = _model_cache_dir(data_dir, repo_id)
    cfg_path = cache_dir / "config.json"
    weights_path = cache_dir / "model.safetensors"
    if cfg_path.is_file() and weights_path.is_file():
        return cache_dir
    if not auto_download:
        raise FileNotFoundError(
            f"本地尚未缓存 Kronos 权重 {repo_id}（目录：{cache_dir}）。请先点击下载或传 --download 触发首次缓存。"
        )
    base = _hf_base_url()
    for filename in ("config.json", "model.safetensors"):
        target = cache_dir / filename
        if not target.is_file():
            _download_file(f"{base}/{repo_id}/resolve/main/{filename}", target)
    return cache_dir


def load_safetensors_state_dict(path: str | Path) -> dict[str, Any]:
    """Read a .safetensors checkpoint into PyTorch tensors via OS mmap (zero full-file copy)."""
    torch = _try_import_torch()
    if torch is None:
        raise RuntimeError("未安装 PyTorch，无法加载 Kronos 权重")

    dtype_map = {
        "F64": torch.float64,
        "F32": torch.float32,
        "F16": torch.float16,
        "BF16": torch.bfloat16,
        "I64": torch.int64,
        "I32": torch.int32,
        "I16": torch.int16,
        "I8": torch.int8,
        "U8": torch.uint8,
        "BOOL": torch.bool,
    }
    p = Path(path)
    file_size = p.stat().st_size
    if file_size < 8:
        raise ValueError(f"无效的 safetensors 文件: {path}")
    state: dict[str, Any] = {}
    with p.open("rb") as f, mmap.mmap(f.fileno(), 0, access=mmap.ACCESS_READ) as mm:
        header_len = struct.unpack("<Q", mm[:8])[0]
        header_end = 8 + header_len
        if header_end > file_size:
            raise ValueError(f"safetensors 头部长度损坏: {path}")
        header = json.loads(mm[8:header_end].decode("utf-8"))
        mv = memoryview(mm)
        try:
            for key, meta in header.items():
                if key == "__metadata__":
                    continue
                dt = dtype_map.get(meta["dtype"])
                if dt is None:
                    raise ValueError(f"不支持的 safetensors dtype: {meta['dtype']} ({key})")
                start, end = meta["data_offsets"]
                shape = tuple(meta["shape"])
                if end == start:
                    state[key] = torch.empty(shape, dtype=dt)
                else:
                    # Zero-copy slice into mmap, then .clone() directly into owned storage before closing mmap.
                    with warnings.catch_warnings():
                        warnings.simplefilter("ignore", UserWarning)
                        tensor = torch.frombuffer(
                            mv[header_end + start : header_end + end], dtype=dt
                        ).reshape(shape).clone()
                    state[key] = tensor
        finally:
            mv.release()
    return state


def get_kronos_status(data_dir: str | Path) -> dict[str, Any]:
    torch = _try_import_torch()
    cuda_available = bool(torch is not None and torch.cuda.is_available())
    gpu_name = torch.cuda.get_device_name(0) if cuda_available else None
    vram_gb = None
    if cuda_available:
        try:
            vram_gb = round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 2)
        except Exception:
            vram_gb = None

    models_info = []
    for name, meta in KRONOS_MODEL_REGISTRY.items():
        m_dir = _model_cache_dir(data_dir, meta["repoId"])
        t_dir = _model_cache_dir(data_dir, meta["tokenizerRepoId"])
        m_ready = (m_dir / "config.json").is_file() and (m_dir / "model.safetensors").is_file()
        t_ready = (t_dir / "config.json").is_file() and (t_dir / "model.safetensors").is_file()
        models_info.append({
            "name": name,
            "repoId": meta["repoId"],
            "tokenizerRepoId": meta["tokenizerRepoId"],
            "params": meta["params"],
            "maxContext": meta["maxContext"],
            "approxMb": meta["approxMb"],
            "desc": meta["desc"],
            "cached": bool(m_ready and t_ready),
            "cacheDir": str(m_dir),
        })

    return {
        "ok": True,
        "torchInstalled": torch is not None,
        "torchVersion": getattr(torch, "__version__", None) if torch is not None else None,
        "cudaAvailable": cuda_available,
        "device": "cuda:0" if cuda_available else ("cpu" if torch is not None else None),
        "gpuName": gpu_name,
        "vramGb": vram_gb,
        "pretrainCutoff": KRONOS_PRETRAIN_CUTOFF,
        "models": models_info,
    }


def _build_kronos_modules(torch):
    nn = torch.nn
    F = torch.nn.functional

    class BinarySphericalQuantizer(nn.Module):
        def __init__(self, embed_dim, beta, gamma0, gamma, zeta, group_size=9, l2_norm=True, inv_temperature=1):
            super().__init__()
            self.embed_dim = embed_dim
            self.beta = beta
            self.gamma0 = gamma0
            self.gamma = gamma
            self.zeta = zeta
            self.group_size = group_size
            self.l2_norm = l2_norm
            self.inv_temperature = inv_temperature
            self.register_buffer("basis", 2 ** torch.arange(embed_dim - 1, -1, -1))
            self.register_buffer("group_basis", 2 ** torch.arange(group_size - 1, -1, -1))

        def quantize(self, z):
            zhat = torch.where(z > 0, torch.ones_like(z), -torch.ones_like(z))
            return z + (zhat - z).detach()

        def forward(self, z, collect_metrics=False):
            zq = self.quantize(z)
            q_scale = 1.0 / (self.embed_dim ** 0.5) if self.l2_norm else 1.0
            zq = zq * q_scale
            return zq, zq.new_zeros(()), {}

    class BSQuantizer(nn.Module):
        def __init__(self, s1_bits, s2_bits, beta, gamma0, gamma, zeta, group_size):
            super().__init__()
            self.codebook_dim = s1_bits + s2_bits
            self.s1_bits = s1_bits
            self.s2_bits = s2_bits
            self.bsq = BinarySphericalQuantizer(self.codebook_dim, beta, gamma0, gamma, zeta, group_size=group_size)

        def bits_to_indices(self, bits):
            bits = (bits >= 0).to(torch.long)
            indices = 2 ** torch.arange(0, bits.shape[-1], 1, dtype=torch.long, device=bits.device)
            return (bits * indices).sum(-1)

        def forward(self, z, half=False, collect_metrics=False):
            z = F.normalize(z, dim=-1)
            quantized, bsq_loss, _ = self.bsq(z, collect_metrics=collect_metrics)
            if half:
                q_pre = quantized[:, :, : self.s1_bits]
                q_post = quantized[:, :, self.s1_bits :]
                z_indices = [self.bits_to_indices(q_pre), self.bits_to_indices(q_post)]
            else:
                z_indices = self.bits_to_indices(quantized)
            return bsq_loss, quantized, z_indices

    class RMSNorm(nn.Module):
        def __init__(self, dim: int, eps: float = 1e-5):
            super().__init__()
            self.eps = eps
            self.weight = nn.Parameter(torch.ones(dim))

        def forward(self, x):
            out = x.float() * torch.rsqrt(torch.mean(x.float() * x.float(), dim=-1, keepdim=True) + self.eps)
            return out.type_as(x) * self.weight

    class FeedForward(nn.Module):
        def __init__(self, d_model, ff_dim, ffn_dropout_p=0.0):
            super().__init__()
            self.w1 = nn.Linear(d_model, ff_dim, bias=False)
            self.w3 = nn.Linear(d_model, ff_dim, bias=False)
            self.w2 = nn.Linear(ff_dim, d_model, bias=False)
            self.ffn_dropout = nn.Dropout(ffn_dropout_p)

        def forward(self, x):
            return self.ffn_dropout(self.w2(F.silu(self.w1(x)) * self.w3(x)))

    class RotaryPositionalEmbedding(nn.Module):
        def __init__(self, dim, max_seq_len: int = 2048):
            super().__init__()
            inv_freq = 1.0 / (10000 ** (torch.arange(0, dim, 2).float() / dim))
            self.register_buffer("inv_freq", inv_freq)
            self.seq_len_cached = 0
            self.cos_cached = None
            self.sin_cached = None
            self._default_max_len = max(512, int(max_seq_len))

        def _ensure_cos_sin_cache(self, x, needed_len: int):
            if (
                self.cos_cached is None
                or needed_len > self.seq_len_cached
                or self.cos_cached.device != x.device
            ):
                cap = max(self._default_max_len, needed_len)
                self.seq_len_cached = cap
                t = torch.arange(cap, device=x.device).type_as(self.inv_freq)
                freqs = torch.einsum("i,j->ij", t, self.inv_freq)
                emb = torch.cat((freqs, freqs), dim=-1).to(x.device)
                self.cos_cached = emb.cos()[None, None, :, :]
                self.sin_cached = emb.sin()[None, None, :, :]
            return self.cos_cached, self.sin_cached

        def _rotate_half(self, x):
            x1, x2 = x.chunk(2, dim=-1)
            return torch.cat((-x2, x1), dim=-1)

        def forward(self, q, k, pos_offset: int = 0):
            q_len = q.shape[-2]
            cos_all, sin_all = self._ensure_cos_sin_cache(q, pos_offset + q_len)
            cos = cos_all[:, :, pos_offset : pos_offset + q_len, :]
            sin = sin_all[:, :, pos_offset : pos_offset + q_len, :]
            if cos.dtype != q.dtype:
                cos = cos.to(dtype=q.dtype)
                sin = sin.to(dtype=q.dtype)
            return (q * cos) + (self._rotate_half(q) * sin), (k * cos) + (self._rotate_half(k) * sin)

    class MultiHeadAttentionWithRoPE(nn.Module):
        def __init__(self, d_model, n_heads, attn_dropout_p=0.0, resid_dropout_p=0.0, max_seq_len: int = 2048):
            super().__init__()
            self.d_model = d_model
            self.n_heads = n_heads
            self.head_dim = d_model // n_heads
            self.q_proj = nn.Linear(d_model, d_model)
            self.k_proj = nn.Linear(d_model, d_model)
            self.v_proj = nn.Linear(d_model, d_model)
            self.out_proj = nn.Linear(d_model, d_model)
            self.rotary = RotaryPositionalEmbedding(self.head_dim, max_seq_len=max_seq_len)
            self.attn_dropout_p = attn_dropout_p
            self.resid_dropout = nn.Dropout(resid_dropout_p)

        def forward(self, x, key_padding_mask=None, past_kv=None, pos_offset: int = 0, use_cache: bool = False):
            bsz, seq_len, _ = x.shape
            q = self.q_proj(x).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            k = self.k_proj(x).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            v = self.v_proj(x).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            q, k = self.rotary(q, k, pos_offset=pos_offset)
            if past_kv is not None:
                past_k, past_v = past_kv
                k = torch.cat([past_k, k], dim=2)
                v = torch.cat([past_v, v], dim=2)
            present_kv = (k, v) if use_cache else None
            attn_mask = None
            if key_padding_mask is not None:
                attn_mask = key_padding_mask.unsqueeze(1).unsqueeze(2).expand(-1, self.n_heads, seq_len, -1)
            is_causal = (past_kv is None) and (seq_len > 1) and (attn_mask is None)
            out = F.scaled_dot_product_attention(q, k, v, attn_mask=attn_mask, dropout_p=0.0, is_causal=is_causal)
            out = out.transpose(1, 2).contiguous().view(bsz, seq_len, self.d_model)
            out = self.resid_dropout(self.out_proj(out))
            if use_cache:
                return out, present_kv
            return out

    class MultiHeadCrossAttentionWithRoPE(nn.Module):
        def __init__(self, d_model, n_heads, attn_dropout_p=0.0, resid_dropout=0.0, max_seq_len: int = 2048):
            super().__init__()
            self.d_model = d_model
            self.n_heads = n_heads
            self.head_dim = d_model // n_heads
            self.q_proj = nn.Linear(d_model, d_model)
            self.k_proj = nn.Linear(d_model, d_model)
            self.v_proj = nn.Linear(d_model, d_model)
            self.out_proj = nn.Linear(d_model, d_model)
            self.rotary = RotaryPositionalEmbedding(self.head_dim, max_seq_len=max_seq_len)
            self.attn_dropout_p = attn_dropout_p
            self.resid_dropout = nn.Dropout(resid_dropout)

        def forward(self, query, key, value, key_padding_mask=None, past_kv=None, use_cache: bool = False):
            bsz, q_len, _ = query.shape
            _, seq_len, _ = key.shape
            q = self.q_proj(query).view(bsz, q_len, self.n_heads, self.head_dim).transpose(1, 2)
            k = self.k_proj(key).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            v = self.v_proj(value).view(bsz, seq_len, self.n_heads, self.head_dim).transpose(1, 2)
            q, k = self.rotary(q, k, pos_offset=0)
            if past_kv is not None:
                past_k, past_v = past_kv
                k = torch.cat([past_k, k], dim=2)
                v = torch.cat([past_v, v], dim=2)
            present_kv = (k, v) if use_cache else None
            attn_mask = None
            if key_padding_mask is not None:
                attn_mask = key_padding_mask.unsqueeze(1).unsqueeze(2).expand(-1, self.n_heads, q_len, -1)
            out = F.scaled_dot_product_attention(q, k, v, attn_mask=attn_mask, dropout_p=0.0, is_causal=False)
            out = out.transpose(1, 2).contiguous().view(bsz, q_len, self.d_model)
            out = self.resid_dropout(self.out_proj(out))
            if use_cache:
                return out, present_kv
            return out

    class HierarchicalEmbedding(nn.Module):
        def __init__(self, s1_bits, s2_bits, d_model=256):
            super().__init__()
            self.s1_bits = s1_bits
            self.s2_bits = s2_bits
            self.emb_s1 = nn.Embedding(2 ** s1_bits, d_model)
            self.emb_s2 = nn.Embedding(2 ** s2_bits, d_model)
            self.d_model = d_model
            self.fusion_proj = nn.Linear(d_model * 2, d_model)

        def forward(self, token_ids):
            s1_ids, s2_ids = token_ids
            s1_emb = self.emb_s1(s1_ids) * math.sqrt(self.d_model)
            s2_emb = self.emb_s2(s2_ids) * math.sqrt(self.d_model)
            return self.fusion_proj(torch.cat([s1_emb, s2_emb], dim=-1))

    class DependencyAwareLayer(nn.Module):
        def __init__(self, d_model, n_heads=4, attn_dropout_p=0.0, resid_dropout=0.0):
            super().__init__()
            self.cross_attn = MultiHeadCrossAttentionWithRoPE(d_model, n_heads, attn_dropout_p, resid_dropout)
            self.norm = RMSNorm(d_model)

        def forward(self, hidden_states, sibling_embed, key_padding_mask=None):
            attn_out = self.cross_attn(query=sibling_embed, key=hidden_states, value=hidden_states, key_padding_mask=key_padding_mask)
            return self.norm(hidden_states + attn_out)

        def forward_last_cached(self, ctx_new, sibling_embed, past_kv=None, key_padding_mask=None):
            attn_out, present_kv = self.cross_attn(
                query=sibling_embed,
                key=ctx_new,
                value=ctx_new,
                key_padding_mask=key_padding_mask,
                past_kv=past_kv,
                use_cache=True,
            )
            return self.norm(ctx_new[:, -1:, :] + attn_out), present_kv

    class TransformerBlock(nn.Module):
        def __init__(self, d_model, n_heads, ff_dim=1024, ffn_dropout_p=0.0, attn_dropout_p=0.0, resid_dropout_p=0.0):
            super().__init__()
            self.norm1 = RMSNorm(d_model)
            self.self_attn = MultiHeadAttentionWithRoPE(d_model, n_heads, attn_dropout_p, resid_dropout_p)
            self.norm2 = RMSNorm(d_model)
            self.ffn = FeedForward(d_model, ff_dim, ffn_dropout_p)

        def forward(self, x, key_padding_mask=None, past_kv=None, pos_offset: int = 0, use_cache: bool = False):
            if use_cache:
                attn_out, present_kv = self.self_attn(
                    self.norm1(x),
                    key_padding_mask=key_padding_mask,
                    past_kv=past_kv,
                    pos_offset=pos_offset,
                    use_cache=True,
                )
                x = x + attn_out
                x = x + self.ffn(self.norm2(x))
                return x, present_kv
            x = x + self.self_attn(self.norm1(x), key_padding_mask=key_padding_mask)
            x = x + self.ffn(self.norm2(x))
            return x

    class DualHead(nn.Module):
        def __init__(self, s1_bits, s2_bits, d_model):
            super().__init__()
            self.vocab_s1 = 2 ** s1_bits
            self.vocab_s2 = 2 ** s2_bits
            self.proj_s1 = nn.Linear(d_model, self.vocab_s1)
            self.proj_s2 = nn.Linear(d_model, self.vocab_s2)

        def forward(self, x):
            return self.proj_s1(x)

        def cond_forward(self, x2):
            return self.proj_s2(x2)

    class FixedEmbedding(nn.Module):
        def __init__(self, c_in, d_model):
            super().__init__()
            w = torch.zeros(c_in, d_model).float()
            pos = torch.arange(0, c_in).float().unsqueeze(1)
            div = (torch.arange(0, d_model, 2).float() * -(math.log(10000.0) / d_model)).exp()
            w[:, 0::2] = torch.sin(pos * div)
            w[:, 1::2] = torch.cos(pos * div)
            self.emb = nn.Embedding(c_in, d_model)
            self.emb.weight = nn.Parameter(w, requires_grad=False)

        def forward(self, x):
            return self.emb(x).detach()

    class TemporalEmbedding(nn.Module):
        def __init__(self, d_model, learn_pe):
            super().__init__()
            embed_cls = FixedEmbedding if not learn_pe else nn.Embedding
            self.minute_embed = embed_cls(60, d_model)
            self.hour_embed = embed_cls(24, d_model)
            self.weekday_embed = embed_cls(7, d_model)
            self.day_embed = embed_cls(32, d_model)
            self.month_embed = embed_cls(13, d_model)

        def forward(self, x):
            x = x.long()
            return (
                self.hour_embed(x[:, :, 1])
                + self.weekday_embed(x[:, :, 2])
                + self.day_embed(x[:, :, 3])
                + self.month_embed(x[:, :, 4])
                + self.minute_embed(x[:, :, 0])
            )

    class KronosTokenizer(nn.Module):
        def __init__(self, d_in, d_model, n_heads, ff_dim, n_enc_layers, n_dec_layers,
                     ffn_dropout_p, attn_dropout_p, resid_dropout_p, s1_bits, s2_bits,
                     beta, gamma0, gamma, zeta, group_size):
            super().__init__()
            self.d_in = d_in
            self.d_model = d_model
            self.s1_bits = s1_bits
            self.s2_bits = s2_bits
            self.codebook_dim = s1_bits + s2_bits
            self.embed = nn.Linear(d_in, d_model)
            self.head = nn.Linear(d_model, d_in)
            self.encoder = nn.ModuleList([
                TransformerBlock(d_model, n_heads, ff_dim, ffn_dropout_p, attn_dropout_p, resid_dropout_p)
                for _ in range(n_enc_layers - 1)
            ])
            self.decoder = nn.ModuleList([
                TransformerBlock(d_model, n_heads, ff_dim, ffn_dropout_p, attn_dropout_p, resid_dropout_p)
                for _ in range(n_dec_layers - 1)
            ])
            self.quant_embed = nn.Linear(d_model, self.codebook_dim)
            self.post_quant_embed_pre = nn.Linear(s1_bits, d_model)
            self.post_quant_embed = nn.Linear(self.codebook_dim, d_model)
            self.tokenizer = BSQuantizer(s1_bits, s2_bits, beta, gamma0, gamma, zeta, group_size)

        def indices_to_bits(self, x, half=False):
            if half:
                x1, x2 = x[0], x[1]
                mask = 2 ** torch.arange(self.codebook_dim // 2, device=x1.device, dtype=torch.long)
                b1 = (x1.unsqueeze(-1) & mask) != 0
                b2 = (x2.unsqueeze(-1) & mask) != 0
                bits = torch.cat([b1, b2], dim=-1)
            else:
                mask = 2 ** torch.arange(self.codebook_dim, device=x.device, dtype=torch.long)
                bits = (x.unsqueeze(-1) & mask) != 0
            return (bits.float() * 2.0 - 1.0) / (self.codebook_dim ** 0.5)

        def encode(self, x, half=True):
            z = self.embed(x)
            for layer in self.encoder:
                z = layer(z)
            z = self.quant_embed(z)
            _, _, z_indices = self.tokenizer(z, half=half, collect_metrics=False)
            return z_indices

        def decode(self, x, half=True):
            quantized = self.indices_to_bits(x, half=half)
            z = self.post_quant_embed(quantized)
            for layer in self.decoder:
                z = layer(z)
            return self.head(z)

    class KronosModel(nn.Module):
        def __init__(self, s1_bits, s2_bits, n_layers, d_model, n_heads, ff_dim,
                     ffn_dropout_p, attn_dropout_p, resid_dropout_p, token_dropout_p, learn_te):
            super().__init__()
            self.s1_bits = s1_bits
            self.s2_bits = s2_bits
            self.s1_vocab_size = 2 ** s1_bits
            self.token_drop = nn.Dropout(token_dropout_p)
            self.embedding = HierarchicalEmbedding(s1_bits, s2_bits, d_model)
            self.time_emb = TemporalEmbedding(d_model, learn_te)
            self.transformer = nn.ModuleList([
                TransformerBlock(d_model, n_heads, ff_dim, ffn_dropout_p, attn_dropout_p, resid_dropout_p)
                for _ in range(n_layers)
            ])
            self.norm = RMSNorm(d_model)
            self.dep_layer = DependencyAwareLayer(d_model)
            self.head = DualHead(s1_bits, s2_bits, d_model)

        def decode_s1(self, s1_ids, s2_ids, stamp=None, past_kv=None, pos_offset: int = 0, use_cache: bool = False):
            x = self.embedding([s1_ids, s2_ids])
            if stamp is not None:
                x = x + self.time_emb(stamp)
            x = self.token_drop(x)
            if use_cache:
                present_kvs = []
                for idx, layer in enumerate(self.transformer):
                    layer_past = past_kv[idx] if past_kv is not None else None
                    x, layer_present = layer(x, past_kv=layer_past, pos_offset=pos_offset, use_cache=True)
                    present_kvs.append(layer_present)
                x = self.norm(x)
                return self.head(x[:, -1:, :]), x, present_kvs
            for layer in self.transformer:
                x = layer(x)
            x = self.norm(x)
            return self.head(x), x

        def decode_s2(self, context, s1_ids):
            sibling = self.embedding.emb_s1(s1_ids)
            x2 = self.dep_layer(context, sibling)
            return self.head.cond_forward(x2)

        def decode_s2_cached(self, ctx_new, s1_ids, cross_past_kv=None):
            sibling = self.embedding.emb_s1(s1_ids)
            x2, present_kv = self.dep_layer.forward_last_cached(ctx_new, sibling, past_kv=cross_past_kv)
            return self.head.cond_forward(x2), present_kv

    return KronosTokenizer, KronosModel


def _timestamps_to_matrix(dates: list[str] | pd.DatetimeIndex) -> np.ndarray:
    ts = pd.to_datetime(dates)
    return np.stack([
        ts.minute.to_numpy(dtype=np.float32),
        ts.hour.to_numpy(dtype=np.float32),
        ts.day_of_week.to_numpy(dtype=np.float32),
        ts.day.to_numpy(dtype=np.float32),
        ts.month.to_numpy(dtype=np.float32),
    ], axis=-1)


def _future_business_stamps(last_date: str, pred_len: int) -> np.ndarray:
    future = pd.bdate_range(start=pd.Timestamp(last_date) + pd.Timedelta(days=1), periods=pred_len)
    return _timestamps_to_matrix(future)


_MODEL_CACHE: dict[tuple[str, str, str], "LocalKronosPredictor"] = {}


class LocalKronosPredictor:
    """Loaded Kronos tokenizer + autoregressive model ready for batched GPU/CPU inference."""

    def __init__(self, model_name: str, data_dir: str | Path, *, device: str | None = None, auto_download: bool = False):
        torch = _try_import_torch()
        if torch is None:
            raise RuntimeError("未安装 PyTorch，无法运行 Kronos 推理")
        if model_name not in KRONOS_MODEL_REGISTRY:
            raise ValueError(f"未知 Kronos 模型: {model_name}，可选: {', '.join(KRONOS_MODEL_REGISTRY)}")

        meta = KRONOS_MODEL_REGISTRY[model_name]
        self.torch = torch
        self.model_name = model_name
        self.max_context = int(meta["maxContext"])
        self.clip = 5.0
        self.device = device or ("cuda:0" if torch.cuda.is_available() else "cpu")

        tok_dir = ensure_hf_weights(data_dir, meta["tokenizerRepoId"], auto_download=auto_download)
        mod_dir = ensure_hf_weights(data_dir, meta["repoId"], auto_download=auto_download)
        tok_cfg = json.loads((tok_dir / "config.json").read_text(encoding="utf-8"))
        mod_cfg = json.loads((mod_dir / "config.json").read_text(encoding="utf-8"))

        KronosTokenizer, KronosModel = _build_kronos_modules(torch)
        self.tokenizer = KronosTokenizer(**tok_cfg)
        self.model = KronosModel(**mod_cfg)

        tok_state = load_safetensors_state_dict(tok_dir / "model.safetensors")
        mod_state = load_safetensors_state_dict(mod_dir / "model.safetensors")
        self.tokenizer.load_state_dict(tok_state, strict=False)
        self.model.load_state_dict(mod_state, strict=False)

        self.tokenizer.to(self.device).eval()
        self.model.to(self.device).eval()

    def predict_batch_arrays(
        self,
        ohlcva_batch: np.ndarray,
        x_stamps: np.ndarray,
        y_stamps: np.ndarray,
        *,
        pred_len: int = 5,
        deterministic: bool = True,
        temperature: float = 0.6,
        top_p: float = 0.9,
        sample_count: int = 1,
        seed: int = 42,
        use_kv_cache: bool = True,
        use_bf16: bool | None = None,
    ) -> np.ndarray:
        """Causal batched autoregressive inference with KV-Cache + CUDA BF16 FlashAttention SDPA.

        Args:
            ohlcva_batch: float32 array of shape (B, lookback, 6) = [open, high, low, close, volume, amount]
            x_stamps: float32 array of shape (B, lookback, 5)
            y_stamps: float32 array of shape (B, pred_len, 5)
        Returns:
            denormalized predictions of shape (B, pred_len, 6)
        """
        from contextlib import nullcontext

        torch = self.torch
        F = torch.nn.functional

        x = np.asarray(ohlcva_batch, dtype=np.float32)
        if x.ndim != 3 or x.shape[2] != 6:
            raise ValueError(f"Expected ohlcva_batch shape (B, L, 6), got {x.shape}")
        if x.shape[1] > self.max_context:
            x = x[:, -self.max_context :, :]
            x_stamps = x_stamps[:, -self.max_context :, :]

        means = np.mean(x, axis=1, keepdims=True)
        stds = np.std(x, axis=1, keepdims=True)
        x_norm = np.clip((x - means) / (stds + 1e-5), -self.clip, self.clip)

        is_cuda = str(self.device).startswith("cuda")
        if use_bf16 is None:
            use_bf16 = is_cuda and os.environ.get("SRW_KRONOS_BF16", "1") != "0"
        autocast_ctx = (
            torch.amp.autocast("cuda", dtype=torch.bfloat16)
            if (is_cuda and use_bf16 and hasattr(torch, "amp"))
            else nullcontext()
        )

        sc = 1 if deterministic else max(1, int(sample_count))
        with torch.inference_mode(), autocast_ctx:
            gen = None
            if not deterministic:
                gen = torch.Generator(device=self.device)
                gen.manual_seed(int(seed))

            x_t = torch.from_numpy(np.ascontiguousarray(x_norm)).to(self.device, non_blocking=is_cuda)
            xs_t = torch.from_numpy(np.ascontiguousarray(x_stamps, dtype=np.float32)).to(self.device, non_blocking=is_cuda)
            ys_t = torch.from_numpy(np.ascontiguousarray(y_stamps, dtype=np.float32)).to(self.device, non_blocking=is_cuda)
            if sc > 1:
                x_t = x_t.unsqueeze(1).repeat(1, sc, 1, 1).reshape(-1, x_t.size(1), x_t.size(2))
                xs_t = xs_t.unsqueeze(1).repeat(1, sc, 1, 1).reshape(-1, xs_t.size(1), xs_t.size(2))
                ys_t = ys_t.unsqueeze(1).repeat(1, sc, 1, 1).reshape(-1, ys_t.size(1), ys_t.size(2))

            x_tok = self.tokenizer.encode(x_t, half=True)
            init_len = x_t.size(1)
            bsz = x_tok[0].size(0)
            total_len = init_len + pred_len
            full_stamp = torch.cat([xs_t, ys_t], dim=1)

            gen_pre = x_tok[0].new_empty(bsz, pred_len)
            gen_post = x_tok[1].new_empty(bsz, pred_len)

            def pick(logits):
                logits_f = logits.float() if logits.dtype != torch.float32 else logits
                if deterministic:
                    return torch.argmax(logits_f, dim=-1, keepdim=True)
                scaled = logits_f / max(1e-4, float(temperature))
                if top_p < 1.0:
                    sorted_logits, sorted_idx = torch.sort(scaled, descending=True)
                    cum_probs = torch.cumsum(F.softmax(sorted_logits, dim=-1), dim=-1)
                    remove = cum_probs > top_p
                    remove[..., 1:] = remove[..., :-1].clone()
                    remove[..., 0] = False
                    mask = remove.scatter(1, sorted_idx, remove)
                    scaled = scaled.masked_fill(mask, float("-inf"))
                probs = F.softmax(scaled, dim=-1)
                return torch.multinomial(probs, num_samples=1, generator=gen)

            # Fast O(L + P) KV-Cache path when total sequence fits inside max_context
            if use_kv_cache and total_len <= self.max_context:
                past_kv = None
                cross_past_kv = None
                cur_s1 = x_tok[0]
                cur_s2 = x_tok[1]
                for step in range(pred_len):
                    if step == 0:
                        pos_offset = 0
                        cur_stamp = full_stamp[:, :init_len, :].contiguous()
                    else:
                        pos_offset = init_len + step - 1
                        cur_stamp = full_stamp[:, pos_offset : pos_offset + 1, :].contiguous()
                    s1_logits, ctx_new, past_kv = self.model.decode_s1(
                        cur_s1,
                        cur_s2,
                        cur_stamp,
                        past_kv=past_kv,
                        pos_offset=pos_offset,
                        use_cache=True,
                    )
                    s1_next = pick(s1_logits[:, -1, :])
                    s2_logits, cross_past_kv = self.model.decode_s2_cached(
                        ctx_new, s1_next, cross_past_kv=cross_past_kv
                    )
                    s2_next = pick(s2_logits[:, -1, :])
                    gen_pre[:, step] = s1_next.squeeze(-1)
                    gen_post[:, step] = s2_next.squeeze(-1)
                    cur_s1 = s1_next
                    cur_s2 = s2_next
            else:
                pre_buf = x_tok[0].new_zeros(bsz, self.max_context)
                post_buf = x_tok[1].new_zeros(bsz, self.max_context)
                buf_len = min(init_len, self.max_context)
                start_idx = max(0, init_len - self.max_context)
                pre_buf[:, :buf_len] = x_tok[0][:, start_idx : start_idx + buf_len]
                post_buf[:, :buf_len] = x_tok[1][:, start_idx : start_idx + buf_len]

                for step in range(pred_len):
                    cur_len = init_len + step
                    win_len = min(cur_len, self.max_context)
                    inp = (pre_buf[:, :win_len], post_buf[:, :win_len]) if cur_len <= self.max_context else (pre_buf, post_buf)
                    c_start = max(0, cur_len - self.max_context)
                    cur_stamp = full_stamp[:, c_start:cur_len, :].contiguous()
                    s1_logits, ctx = self.model.decode_s1(inp[0], inp[1], cur_stamp)
                    s1_next = pick(s1_logits[:, -1, :])
                    s2_logits = self.model.decode_s2(ctx, s1_next)
                    s2_next = pick(s2_logits[:, -1, :])
                    gen_pre[:, step] = s1_next.squeeze(-1)
                    gen_post[:, step] = s2_next.squeeze(-1)
                    if cur_len < self.max_context:
                        pre_buf[:, cur_len] = s1_next.squeeze(-1)
                        post_buf[:, cur_len] = s2_next.squeeze(-1)
                    else:
                        pre_buf.copy_(torch.roll(pre_buf, shifts=-1, dims=1))
                        post_buf.copy_(torch.roll(post_buf, shifts=-1, dims=1))
                        pre_buf[:, -1] = s1_next.squeeze(-1)
                        post_buf[:, -1] = s2_next.squeeze(-1)

            full_pre = torch.cat([x_tok[0], gen_pre], dim=1)
            full_post = torch.cat([x_tok[1], gen_post], dim=1)
            dec_start = max(0, total_len - self.max_context)
            decoded = self.tokenizer.decode(
                [full_pre[:, dec_start:total_len].contiguous(), full_post[:, dec_start:total_len].contiguous()],
                half=True,
            )
            decoded = decoded[:, -pred_len:, :].float().reshape(x.shape[0], sc, pred_len, 6).mean(dim=1)
            preds = decoded.cpu().numpy()

        return preds * (stds + 1e-5) + means


def get_cached_predictor(
    data_dir: str | Path,
    model_name: str = "kronos-mini",
    *,
    device: str | None = None,
    auto_download: bool = False,
) -> LocalKronosPredictor:
    resolved_dir = str(Path(data_dir).resolve())
    torch = _try_import_torch()
    resolved_dev = device or ("cuda:0" if (torch is not None and torch.cuda.is_available()) else "cpu")
    key = (resolved_dir, model_name, resolved_dev)
    if key not in _MODEL_CACHE:
        _MODEL_CACHE[key] = LocalKronosPredictor(model_name, resolved_dir, device=resolved_dev, auto_download=auto_download)
    return _MODEL_CACHE[key]


def _resolve_kronos_batch_size(predictor: Any, model_name: str, batch_size: int | None) -> int:
    if batch_size is not None:
        return max(1, int(batch_size))
    dev = str(getattr(predictor, "device", "cpu"))
    if not dev.startswith("cuda"):
        return 128
    base_bs = 1024 if model_name == "kronos-base" else 2048
    torch = _try_import_torch()
    if torch is not None and torch.cuda.is_available():
        try:
            vram_gb = torch.cuda.get_device_properties(0).total_memory / (1024 ** 3)
            if vram_gb < 10.0:
                base_bs = min(base_bs, 512)
            elif vram_gb < 18.0:
                base_bs = min(base_bs, 1024)
        except Exception:
            pass
    return base_bs


def compute_kronos_factor_panel(
    panel: Any,
    *,
    data_dir: str | Path | None = None,
    model_name: str = "kronos-mini",
    lookback: int = 90,
    pred_len: int = 5,
    stride: int = 5,
    batch_size: int | None = None,
    auto_download: bool = False,
    predictor: Any = None,
) -> np.ndarray:
    """Compute strictly causal Kronos 5-day predicted return (%) panel of shape (T, N).

    At each evaluation index `t` (starting at `lookback - 1`, stepping by `stride`),
    only historical bars `[t - lookback + 1 : t + 1]` are fed into Kronos. Values on
    intermediate days between strides are strictly forward-filled from the most recent
    past prediction (never looking ahead).
    """
    p = panel.fields
    c = p.get("signal_close", p["close"])
    o = p.get("signal_open", p.get("open", c))
    h = p.get("signal_high", p["high"])
    low = p.get("signal_low", p["low"])
    vol = p.get("volume", np.zeros_like(c))
    amt = p.get("amount", vol * c)

    t_len, n_syms = c.shape
    out = np.full((t_len, n_syms), np.nan, dtype=float)
    lb = max(20, int(lookback))
    step = max(1, int(stride))
    if t_len < lb or n_syms == 0:
        return out

    if predictor is None:
        if data_dir is None:
            raise ValueError("启用 kronos_pred_5d 因子需要传入 data_dir 或本地缓存权重")
        predictor = get_cached_predictor(data_dir, model_name=model_name, auto_download=auto_download)

    eff_batch_size = _resolve_kronos_batch_size(predictor, model_name, batch_size)
    date_stamps = _timestamps_to_matrix([d[:10] for d in panel.dates])

    # Pre-pack clean (N, T, 6) float32 tensor + cumsum validity prefix once (zero per-symbol Python loop)
    c_f = np.asarray(c, dtype=np.float32)
    c_fin = np.isfinite(c_f)
    o_f = np.where(np.isfinite(o), o, c_f).astype(np.float32, copy=False)
    h_f = np.where(np.isfinite(h), h, c_f).astype(np.float32, copy=False)
    l_f = np.where(np.isfinite(low), low, c_f).astype(np.float32, copy=False)
    v_f = np.where(np.isfinite(vol), vol, 0.0).astype(np.float32, copy=False)
    a_f = np.where(np.isfinite(amt), amt, v_f * c_f).astype(np.float32, copy=False)
    feat_nt6 = np.ascontiguousarray(
        np.stack([o_f, h_f, l_f, c_f, v_f, a_f], axis=-1).transpose(1, 0, 2),
        dtype=np.float32,
    )
    fin_cs = np.zeros((t_len + 1, n_syms), dtype=np.int32)
    np.cumsum(c_fin.astype(np.int32), axis=0, out=fin_cs[1:])

    last_pred = np.full(n_syms, np.nan, dtype=float)
    for i in range(lb - 1, t_len):
        if (i - (lb - 1)) % step == 0:
            win_start = i - lb + 1
            win_end = i + 1
            valid_mask = ((fin_cs[win_end] - fin_cs[win_start]) == lb) & (c_f[i] > 0.0)
            valid_syms = np.flatnonzero(valid_mask)
            last_pred = np.full(n_syms, np.nan, dtype=float)
            if valid_syms.size > 0:
                x_stamp_single = date_stamps[win_start:win_end]
                y_stamp_single = _future_business_stamps(panel.dates[i][:10], pred_len)
                for b0 in range(0, int(valid_syms.size), eff_batch_size):
                    b1 = min(int(valid_syms.size), b0 + eff_batch_size)
                    chunk_syms = valid_syms[b0:b1]
                    chunk_n = b1 - b0
                    x_chunk = np.ascontiguousarray(feat_nt6[chunk_syms, win_start:win_end, :])
                    xs_chunk = np.broadcast_to(x_stamp_single[None, :, :], (chunk_n, lb, 5)).copy()
                    ys_chunk = np.broadcast_to(y_stamp_single[None, :, :], (chunk_n, pred_len, 5)).copy()
                    preds = predictor.predict_batch_arrays(
                        x_chunk, xs_chunk, ys_chunk, pred_len=pred_len, deterministic=True
                    )
                    # Predicted return (%) from last known close to predicted terminal close
                    pred_close = preds[:, -1, 3].astype(np.float64, copy=False)
                    base_close = c_f[i, chunk_syms].astype(np.float64, copy=False)
                    ok_p = np.isfinite(pred_close) & (base_close > 0.0)
                    if np.any(ok_p):
                        last_pred[chunk_syms[ok_p]] = (pred_close[ok_p] / base_close[ok_p] - 1.0) * 100.0
        out[i] = last_pred

    return out


logger = logging.getLogger(__name__)


def _reanchor_factors_causal_qfq(
    factors_df: pd.DataFrame | None,
    sym_cutoffs: dict[str, str],
) -> pd.DataFrame:
    """Truncate and re-anchor stock & ETF affine factors to each symbol's causal cutoff date (zero future leakage)."""
    if factors_df is None or factors_df.empty:
        return pd.DataFrame()
    work = factors_df.copy()
    work["trade_date"] = work["trade_date"].astype(str).str.slice(0, 10)
    cut_series = work["symbol"].map(sym_cutoffs)
    work = work[cut_series.notna() & (work["trade_date"] <= cut_series)]
    if work.empty:
        return work

    has_mode = "factor_mode" in work.columns and work["factor_mode"].notna().any()
    if has_mode:
        affine_raw = work[work["factor_mode"].notna()].copy()
        affine_syms = set(affine_raw["symbol"].unique())
        mult_raw = work[work["factor_mode"].isna() & ~work["symbol"].isin(affine_syms)].copy()
    else:
        affine_raw = pd.DataFrame()
        mult_raw = work.copy()

    parts: list[pd.DataFrame] = []
    if not mult_raw.empty:
        mult_groups: list[pd.DataFrame] = []
        for _, grp in mult_raw.groupby("symbol", sort=False):
            g = grp.sort_values("trade_date").copy()
            qfq = pd.to_numeric(g["qfq_factor"], errors="coerce") if "qfq_factor" in g else pd.Series(np.nan, index=g.index)
            hfq = pd.to_numeric(g["hfq_factor"], errors="coerce") if "hfq_factor" in g else pd.Series(np.nan, index=g.index)
            q_ok = qfq.notna() & np.isfinite(qfq) & (qfq > 0.0)
            h_ok = hfq.notna() & np.isfinite(hfq) & (hfq > 0.0)
            if h_ok.any():
                h_vals = hfq.loc[h_ok]
                h_varies = bool((float(h_vals.max()) - float(h_vals.min())) > 1e-12)
                q_varies = bool(q_ok.any() and (float(qfq.loc[q_ok].max()) - float(qfq.loc[q_ok].min())) > 1e-12)
                if h_ok.all() and (not q_ok.all() or (h_varies and not q_varies)):
                    g["qfq_factor"] = hfq / float(h_vals.iloc[-1])
                elif q_ok.any():
                    g["qfq_factor"] = qfq / float(qfq.loc[q_ok].iloc[-1])
            elif q_ok.any():
                g["qfq_factor"] = qfq / float(qfq.loc[q_ok].iloc[-1])
            mult_groups.append(g)
        if mult_groups:
            parts.append(pd.concat(mult_groups, ignore_index=True))

    if not affine_raw.empty:
        from ..storage.etf_adjust import affine_coefficients

        aff_rows: list[dict[str, Any]] = []
        for sym, grp in affine_raw.groupby("symbol", sort=False):
            hfq_sub = grp[grp["factor_mode"] == "hfq"]
            series = (hfq_sub if not hfq_sub.empty else grp[grp["factor_mode"] == "qfq"]).sort_values("trade_date")
            if series.empty:
                continue
            recs = series.to_dict("records")
            levels = np.array([affine_coefficients(r) for r in recs], dtype=np.float64)
            anchor_a, anchor_b = levels[-1].copy()
            a_new = levels[:, 0] / anchor_a
            b_new = (levels[:, 1] - anchor_b) / anchor_a
            for r, a_v, b_v in zip(recs, a_new, b_new):
                aff_rows.append(
                    {
                        **r,
                        "split_factor_s": float(1.0 / a_v),
                        "cash_offset_u": float(-b_v),
                        "factor_mode": "qfq",
                    }
                )
        if aff_rows:
            parts.append(pd.DataFrame(aff_rows))

    if not parts:
        return pd.DataFrame()
    if len(parts) == 1:
        return parts[0]
    return pd.concat(parts, ignore_index=True)


def predict_symbols_from_duckdb(
    data_dir: str | Path,
    symbols: list[str],
    *,
    market: str = "CN",
    model_name: str = "kronos-mini",
    lookback: int = 90,
    pred_len: int = 5,
    as_of_date: str | None = None,
    auto_download: bool = False,
    deterministic: bool = True,
    predictor: Any = None,
) -> dict[str, Any]:
    """Run causal Kronos multi-day K-line forecast on symbols stored in local DuckDB."""
    from ..protocol import normalize_symbol
    from ..storage.adjust import prepare_price_bases
    from ..storage.duckdb_store import DuckDBStore, resolve_duckdb_path
    from ..storage.db_lock import DuckDBLockTimeoutError, acquire_db_locks

    t0 = time.perf_counter()
    mkt = str(market or "CN").upper()
    norm_syms = [normalize_symbol(s, mkt)[0] for s in symbols if str(s).strip()]
    if not norm_syms:
        raise ValueError("请至少提供 1 个有效标的代码")

    db_path = resolve_duckdb_path(data_dir, create_dir=False)
    if not db_path.is_file():
        raise FileNotFoundError(f"本地行情库不存在：{db_path}")

    lb = max(20, min(512, int(lookback)))
    pl = max(1, min(30, int(pred_len)))
    end_cut = str(as_of_date)[:10] if as_of_date else "2099-12-31"

    series_map: dict[str, dict[str, Any]] = {}
    meta_map: dict[str, dict[str, Any]] = {}

    # Fast zero-DB-lock path if MarketFabric is already warm in memory (e.g. persistent daemon)
    used_fabric = False
    if os.environ.get("SRW_DISABLE_MARKET_FABRIC") != "1":
        try:
            from ..storage.market_fabric import get_market_fabric
            fabric = get_market_fabric(data_dir, market=mkt, auto_load=False)
            if fabric is not None and fabric.dates:
                hi = bisect_right(fabric.dates, end_cut)
                can_serve = True
                temp_series: dict[str, dict[str, Any]] = {}
                inv_act = getattr(fabric, "invalid_action_symbols", frozenset()) or frozenset()
                aff_syms = getattr(fabric, "affine_symbols", frozenset()) or frozenset()
                first_adj_map = getattr(fabric, "first_adj_date_by_sym", None) or {}
                fab_actions = getattr(fabric, "actions", None) or {}
                for sym in norm_syms:
                    if sym in inv_act:
                        can_serve = False
                        break
                    col = fabric.symbol_to_idx.get(sym)
                    if col is None:
                        continue
                    c_col = fabric.fields["close"][:hi, col]
                    amt_col = fabric.fields["amount"][:hi, col]
                    susp_col = fabric.fields["is_suspended"][:hi, col]
                    rows = np.flatnonzero(np.isfinite(c_col) | np.isfinite(amt_col) | susp_col)
                    if rows.size < lb and fabric.trimmed_oldest:
                        can_serve = False
                        break
                    if rows.size == 0:
                        continue
                    tail_r = rows[-lb:]
                    tail_dates = [fabric.dates[int(r)] for r in tail_r]
                    sym_cut = min(end_cut, tail_dates[-1])
                    if sym in aff_syms:
                        aff_sl = fabric.slice_arrays(
                            [sym],
                            start_date=tail_dates[0],
                            end_date=sym_cut,
                            adjust="qfq",
                            fields=("open", "high", "low", "close"),
                            include_metadata=False,
                        )
                        aff_dmap = {d: idx_a for idx_a, d in enumerate(aff_sl["dates"])}
                        if any(d not in aff_dmap for d in tail_dates):
                            can_serve = False
                            break
                        aff_idx = np.array([aff_dmap[d] for d in tail_dates], dtype=np.int64)
                        aff_f = aff_sl["fields"]
                        o_arr = aff_f["signal_open"][aff_idx, 0].astype(np.float32, copy=False)
                        h_arr = aff_f["signal_high"][aff_idx, 0].astype(np.float32, copy=False)
                        l_arr = aff_f["signal_low"][aff_idx, 0].astype(np.float32, copy=False)
                        c_arr = aff_f["signal_close"][aff_idx, 0].astype(np.float32, copy=False)
                    else:
                        first_adj = first_adj_map.get(sym)
                        sym_acts = fab_actions.get(sym)
                        if first_adj and first_adj > sym_cut and sym_acts and any(str(d)[:10] <= sym_cut for d in sym_acts):
                            can_serve = False
                            break
                        hfq_tail = fabric.fields["hfq_factor"][tail_r, col].astype(np.float64, copy=False)
                        qfq_tail = fabric.fields["qfq_factor"][tail_r, col].astype(np.float64, copy=False)
                        scale: np.ndarray | None = None
                        if np.isfinite(hfq_tail[-1]) and hfq_tail[-1] > 0.0 and np.any(hfq_tail != hfq_tail[-1]):
                            scale = hfq_tail / hfq_tail[-1]
                        elif (
                            (not first_adj or first_adj <= sym_cut)
                            and np.isfinite(qfq_tail[-1])
                            and qfq_tail[-1] > 0.0
                            and np.any(qfq_tail != qfq_tail[-1])
                        ):
                            scale = qfq_tail / qfq_tail[-1]
                        if scale is not None:
                            o_arr = (fabric.fields["open"][tail_r, col].astype(np.float64, copy=False) * scale).astype(np.float32)
                            h_arr = (fabric.fields["high"][tail_r, col].astype(np.float64, copy=False) * scale).astype(np.float32)
                            l_arr = (fabric.fields["low"][tail_r, col].astype(np.float64, copy=False) * scale).astype(np.float32)
                            c_arr = (fabric.fields["close"][tail_r, col].astype(np.float64, copy=False) * scale).astype(np.float32)
                        else:
                            o_arr = fabric.fields["open"][tail_r, col].astype(np.float32, copy=False)
                            h_arr = fabric.fields["high"][tail_r, col].astype(np.float32, copy=False)
                            l_arr = fabric.fields["low"][tail_r, col].astype(np.float32, copy=False)
                            c_arr = fabric.fields["close"][tail_r, col].astype(np.float32, copy=False)
                    temp_series[sym] = {
                        "dates": tail_dates,
                        "open": o_arr,
                        "high": h_arr,
                        "low": l_arr,
                        "close": c_arr,
                        "volume": fabric.fields["volume"][tail_r, col].astype(np.float32, copy=False),
                        "amount": fabric.fields["amount"][tail_r, col].astype(np.float32, copy=False),
                    }
                if can_serve:
                    series_map = temp_series
                    meta_map = {sym: dict(fabric.metadata.get(sym, {})) for sym in norm_syms}
                    used_fabric = True
        except DuckDBLockTimeoutError:
            raise
        except Exception as exc:
            logger.warning("Kronos MarketFabric fast-path fallback to DuckDB: %s", exc)
            used_fabric = False

    if not used_fabric:
        with acquire_db_locks([db_path]), DuckDBStore(data_dir, read_only=True) as store:
            # Fast window-pruned QUALIFY query instead of full 1990-01-01 history scan
            bars = store.conn.execute(
                """
                SELECT symbol, CAST(trade_date AS VARCHAR) AS trade_date,
                       open, high, low, close, volume, amount,
                       coalesce(source, '') AS source
                FROM bars_daily
                WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
                  AND upper(market) = ?
                  AND trade_date <= CAST(? AS DATE)
                QUALIFY row_number() OVER (PARTITION BY symbol ORDER BY trade_date DESC) <= ?
                ORDER BY symbol ASC, trade_date ASC
                """,
                [norm_syms, mkt, end_cut, lb],
            ).fetchdf()
            meta_map = store.query_security_meta(norm_syms)
            if not bars.empty:
                bars["trade_date"] = bars["trade_date"].astype(str).str.slice(0, 10)
                present_syms = list(bars["symbol"].unique())
                sym_cutoffs = {
                    str(s): min(end_cut, str(d)[:10])
                    for s, d in bars.groupby("symbol", sort=False)["trade_date"].max().items()
                }
                raw_factors = store.query_adjust_factors(present_syms)
                causal_factors = _reanchor_factors_causal_qfq(raw_factors, sym_cutoffs)
                max_sym_cut = max(sym_cutoffs.values()) if sym_cutoffs else end_cut
                raw_actions = store.query_security_actions(present_syms, max_sym_cut)
                causal_actions = {
                    s: {d: ev for d, ev in evs.items() if str(d)[:10] <= sym_cutoffs.get(s, end_cut)}
                    for s, evs in raw_actions.items()
                }
                causal_actions = {s: evs for s, evs in causal_actions.items() if evs}
                prepared = prepare_price_bases(bars, causal_factors, "qfq", actions=causal_actions)
                for sym, grp in prepared.groupby("symbol", sort=False):
                    series_map[str(sym)] = {
                        "dates": [str(d)[:10] for d in grp["trade_date"].tolist()],
                        "open": grp["signal_open"].to_numpy(dtype=np.float32, na_value=np.nan),
                        "high": grp["signal_high"].to_numpy(dtype=np.float32, na_value=np.nan),
                        "low": grp["signal_low"].to_numpy(dtype=np.float32, na_value=np.nan),
                        "close": grp["signal_close"].to_numpy(dtype=np.float32, na_value=np.nan),
                        "volume": grp["volume"].to_numpy(dtype=np.float32, na_value=np.nan),
                        "amount": grp["amount"].to_numpy(dtype=np.float32, na_value=np.nan),
                    }

    if predictor is None:
        predictor = get_cached_predictor(data_dir, model_name=model_name, auto_download=auto_download)

    items: list[dict[str, Any]] = []
    skipped: list[dict[str, Any]] = []
    batch_syms: list[str] = []
    batch_x: list[np.ndarray] = []
    batch_xs: list[np.ndarray] = []
    batch_ys: list[np.ndarray] = []
    batch_meta: list[tuple[str, float, list[str]]] = []

    for sym in norm_syms:
        rec = series_map.get(sym)
        n_rows = 0 if rec is None else len(rec["dates"])
        if rec is None or n_rows < 20:
            skipped.append({"symbol": sym, "reason": f"可用日线不足 20 根（当前 {n_rows} 根）"})
            continue
        c_arr = rec["close"]
        if not np.all(np.isfinite(c_arr)) or float(c_arr[-1]) <= 0:
            skipped.append({"symbol": sym, "reason": "收盘价含无效值"})
            continue
        o_arr = np.where(np.isfinite(rec["open"]), rec["open"], c_arr)
        h_arr = np.where(np.isfinite(rec["high"]), rec["high"], c_arr)
        l_arr = np.where(np.isfinite(rec["low"]), rec["low"], c_arr)
        v_arr = np.nan_to_num(rec["volume"], nan=0.0)
        a_arr = np.nan_to_num(rec["amount"], nan=0.0)
        mat = np.stack([o_arr, h_arr, l_arr, c_arr, v_arr, a_arr], axis=-1)
        dates_list = rec["dates"]
        xs = _timestamps_to_matrix(dates_list)
        future_dates = [d.strftime("%Y-%m-%d") for d in pd.bdate_range(start=pd.Timestamp(dates_list[-1]) + pd.Timedelta(days=1), periods=pl)]
        ys = _timestamps_to_matrix(future_dates)
        batch_syms.append(sym)
        batch_x.append(mat)
        batch_xs.append(xs)
        batch_ys.append(ys)
        batch_meta.append((dates_list[-1], float(c_arr[-1]), future_dates))

    # Group by identical sequence length for clean GPU batching (chunked by VRAM-safe batch size)
    by_len: dict[int, list[int]] = {}
    for idx, mat in enumerate(batch_x):
        by_len.setdefault(mat.shape[0], []).append(idx)

    eff_batch_size = _resolve_kronos_batch_size(predictor, model_name, None)
    pred_by_idx: dict[int, np.ndarray] = {}
    for seq_len, idxs in by_len.items():
        for b0 in range(0, len(idxs), eff_batch_size):
            sub_idxs = idxs[b0 : b0 + eff_batch_size]
            x_arr = np.stack([batch_x[k] for k in sub_idxs], axis=0)
            xs_arr = np.stack([batch_xs[k] for k in sub_idxs], axis=0)
            ys_arr = np.stack([batch_ys[k] for k in sub_idxs], axis=0)
            preds = predictor.predict_batch_arrays(x_arr, xs_arr, ys_arr, pred_len=pl, deterministic=deterministic)
            for pos, orig_idx in enumerate(sub_idxs):
                pred_by_idx[orig_idx] = preds[pos]

    earliest_asof = None
    latest_asof = None
    for idx, sym in enumerate(batch_syms):
        last_dt, last_close, future_dates = batch_meta[idx]
        earliest_asof = last_dt if earliest_asof is None else min(earliest_asof, last_dt)
        latest_asof = last_dt if latest_asof is None else max(latest_asof, last_dt)
        pred_mat = pred_by_idx[idx]
        pred_closes = [round(float(row[3]), 4) for row in pred_mat]
        end_ret = round((pred_closes[-1] / last_close - 1.0) * 100.0, 4)
        mean_ret = round((float(np.mean(pred_closes)) / last_close - 1.0) * 100.0, 4)
        items.append({
            "symbol": sym,
            "name": (meta_map.get(sym) or {}).get("name") or sym,
            "asOfDate": last_dt,
            "lookbackUsed": int(batch_x[idx].shape[0]),
            "lastClose": round(last_close, 4),
            "predictedEndClose": pred_closes[-1],
            "predictedReturnPct": end_ret,
            "predictedMeanReturnPct": mean_ret,
            "forecastSeries": [
                {
                    "date": future_dates[k],
                    "open": round(float(pred_mat[k, 0]), 4),
                    "high": round(float(pred_mat[k, 1]), 4),
                    "low": round(float(pred_mat[k, 2]), 4),
                    "close": pred_closes[k],
                }
                for k in range(pl)
            ],
        })

    items.sort(key=lambda r: r["predictedReturnPct"], reverse=True)
    flag = kronos_pretrain_quality_flag(earliest_asof, latest_asof, model_name=model_name)
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)

    return {
        "ok": True,
        "modelName": model_name,
        "device": getattr(predictor, "device", "unknown"),
        "predLen": pl,
        "lookback": lb,
        "deterministic": deterministic,
        "elapsedMs": elapsed_ms,
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "pretrainCutoff": KRONOS_PRETRAIN_CUTOFF,
        "dataQualityFlags": [flag] if flag else [],
        "items": items,
        "skipped": skipped,
    }
