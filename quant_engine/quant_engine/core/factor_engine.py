"""Daily NumPy panels, point-in-time data joins, and cross-sectional screening."""

from __future__ import annotations

from contextlib import ExitStack
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from datetime import date, timedelta
import logging
import math
import operator
import threading
from typing import Any
import warnings

import numpy as np
import pandas as pd

from ..protocol import default_benchmark_for_market, normalize_symbol, validate_edition_asset_inputs
from ..storage.adjust import close_price_basis, prepare_price_bases
from ..storage.calendar import accounting_tail_dates
from ..storage.industry_pit import industry_coverage, industry_mode, resolve_pit_industry_matrix
from ..storage.db_lock import DuckDBLockTimeoutError, acquire_db_locks
from ..storage.duckdb_store import DuckDBStore, resolve_duckdb_path
from ..storage.importers.baostock_sync import CN_INDEX_CODES
from ..storage.importers.universe_sync import UNIVERSE_MARKETS
from .iteration_ledger import NON_NAMED_UNIVERSES, extract_spec_family_scope, normalize_scope_symbols, scope_mismatch, symbol_scope
from .iteration_ledger import UNIVERSE_SCOPE_ALIASES
from .risk import sector_label

logger = logging.getLogger(__name__)

_FACTOR_DEFINITIONS = (
    ("mom_5d", "5日动量", "momentum", 1, "5个交易日累计收益率（%）"),
    ("mom_20d", "20日动量", "momentum", 1, "20个交易日累计收益率（%）"),
    ("mom_60d", "60日动量", "momentum", 1, "60个交易日累计收益率（%）"),
    ("mom_120d", "120日动量", "momentum", 1, "120个交易日累计收益率（%）"),
    ("mom_12_1", "12减1月动量", "momentum", 1, "从252日前到21日前的收益率（%）"),
    ("ma_bull_score", "均线多头", "momentum", 1, "收盘价、5/20/60日均线逐级多头条件达成比例"),
    ("breakout_20d", "20日突破", "momentum", 1, "相对过去20个交易日最高价的偏离（%）"),
    ("breakout_60d", "60日突破", "momentum", 1, "相对过去60个交易日最高价的偏离（%）"),
    ("bias_5d", "5日乖离", "momentum", 1, "收盘价相对5日均线偏离（%）"),
    ("bias_20d", "20日乖离", "momentum", 1, "收盘价相对20日均线偏离（%）"),
    ("rev_5d", "5日反转", "reversal", 1, "5日收益率取负（%）"),
    ("rsi_14", "14日RSI", "reversal", -1, "Wilder 相对强弱指标（0–100）"),
    ("bollinger_z_20d", "布林标准分", "reversal", -1, "收盘价相对20日均值的标准差倍数"),
    ("vol_20d", "20日波动率", "risk_liquidity", -1, "20日收益样本标准差年化（%）"),
    ("vol_60d", "60日波动率", "risk_liquidity", -1, "60日收益样本标准差年化（%）"),
    ("atr_pct_14", "14日ATR", "risk_liquidity", -1, "14日平均真实波幅占收盘价比例（%）"),
    ("turnover_20d", "20日换手率", "risk_liquidity", 1, "20日平均换手率（%）"),
    ("log_amount_20d", "20日成交额", "risk_liquidity", 1, "20日平均成交额的自然对数"),
    ("volume_ratio_20d", "20日量比", "risk_liquidity", 1, "当日成交量除以前20日均量"),
    ("amihud_illiq_20d", "Amihud非流动性", "risk_liquidity", -1, "近20日绝对收益率与成交额比值均值"),
    ("ep_ttm", "盈利收益率", "valuation", 1, "正PE TTM倒数"),
    ("bp_mrq", "账面市值比", "valuation", 1, "正PB MRQ倒数"),
    ("sp_ttm", "销售市值比", "valuation", 1, "正PS TTM倒数"),
    ("cfp_ttm", "现金流市值比", "valuation", 1, "正PCF TTM倒数"),
    ("log_mktcap", "对数总市值", "valuation", 1, "当日总市值的自然对数"),
    ("roe_pit", "披露ROE", "fundamentals", 1, "当时已披露的净资产收益率（%）"),
    ("gross_margin_pit", "披露毛利率", "fundamentals", 1, "当时已披露的毛利率（%）"),
    ("rev_yoy_pit", "披露营收增速", "fundamentals", 1, "当时已披露的营收同比（%）"),
    ("profit_yoy_pit", "披露净利增速", "fundamentals", 1, "当时已披露的归母净利润同比（%）"),
    ("ocf_to_profit_pit", "经营现金流/净利润", "fundamentals", 1, "同期间经营现金流除以正归母净利润"),
    ("rd_intensity_pit", "披露研发强度", "fundamentals", 1, "同期间研发费用占营收比（%）"),
    ("kronos_pred_5d", "Kronos 5日预测收益", "foundation_model", 1, "Kronos 金融K线基座模型严格因果5日预期收益率（%，需本地权重与PyTorch/CUDA）"),
)
OPT_IN_FACTORS = frozenset({"kronos_pred_5d"})
FACTOR_CATALOG = [{"id": fid, "name": name, "category": category, "direction": direction, "description": description,
                   **({"optIn": True} if fid in OPT_IN_FACTORS else {})}
                  for fid, name, category, direction, description in _FACTOR_DEFINITIONS]
DIRECTIONS = {row["id"]: row["direction"] for row in FACTOR_CATALOG}
VALUATION = ("pe_ttm", "pb_mrq", "ps_ttm", "pcf_ttm", "total_cap", "float_cap", "is_st")
PIT = tuple(fid for fid, _, category, _, _ in _FACTOR_DEFINITIONS if category == "fundamentals")
SNAPSHOT_WARNING = ("历史回测基于当前已同步指数成分快照与上市/退市日过滤，财报采用 notice_date PIT 对齐；"
                    "若无历史逐日成分变更表，指数成分仍存在一定静态快照偏差。")
SNAPSHOT_METADATA = {
    "universeSnapshotMode": "point_in_time_snapshot_static",
    "survivorshipNote": SNAPSHOT_WARNING,
}
PIT_NOTE = ("季度财报按 notice_date 生效。年度财报按对应 filing_date 生效，缺失时在年结后 120 天生效。"
            "缺少上市日期时用本地首根日线作为保守代理。")


_LAZY_FIELD_SENTINEL = object()


class _PanelFieldsDict(dict):
    """Dict subclass holding hot core MarketPanel arrays eagerly and gathering cold valuation/PIT fields on demand."""

    def __init__(
        self,
        eager: dict[str, np.ndarray],
        lazy_keys: tuple[str, ...],
        loader: Any,
        *,
        row_slice: slice | None = None,
    ) -> None:
        super().__init__(eager)
        self._loader = loader
        self._row_slice = row_slice
        self._lock = threading.RLock()
        for k in lazy_keys:
            if not super().__contains__(k):
                super().__setitem__(k, _LAZY_FIELD_SENTINEL)

    def __iter__(self):
        # Defining __iter__ in Python ensures CPython `{**d}` / `dict(d)` routes through `__getitem__`.
        return super().__iter__()

    def _resolve(self, key: str) -> np.ndarray:
        with self._lock:
            cur = super().__getitem__(key)
            if cur is not _LAZY_FIELD_SENTINEL:
                return cur
            arr = self._loader(key)
            if self._row_slice is not None:
                arr = arr[self._row_slice]
            super().__setitem__(key, arr)
            return arr

    def __getitem__(self, key: str) -> np.ndarray:
        val = super().__getitem__(key)
        if val is _LAZY_FIELD_SENTINEL:
            return self._resolve(key)
        return val

    def get(self, key: str, default: Any = None) -> Any:  # type: ignore[override]
        if not super().__contains__(key):
            return default
        return self[key]

    def pop(self, key: str, *args: Any) -> Any:  # type: ignore[override]
        if super().__contains__(key) and super().__getitem__(key) is _LAZY_FIELD_SENTINEL:
            _ = self._resolve(key)
        return super().pop(key, *args)

    def _materialize_all(self) -> None:
        for k in list(super().keys()):
            if super().__getitem__(k) is _LAZY_FIELD_SENTINEL:
                self._resolve(k)

    def values(self):  # type: ignore[override]
        self._materialize_all()
        return super().values()

    def items(self):  # type: ignore[override]
        self._materialize_all()
        return super().items()

    def copy(self) -> dict[str, np.ndarray]:  # type: ignore[override]
        self._materialize_all()
        return dict(super().items())

    def slice_up_to(self, cut: int) -> "_PanelFieldsDict":
        eager_sliced: dict[str, np.ndarray] = {}
        pending: list[str] = []
        for k in super().keys():
            v = super().__getitem__(k)
            if v is _LAZY_FIELD_SENTINEL:
                pending.append(k)
            else:
                eager_sliced[k] = v[:cut]
        prev_stop = self._row_slice.stop if self._row_slice is not None else None
        eff_cut = min(cut, prev_stop) if prev_stop is not None else cut
        return _PanelFieldsDict(eager_sliced, tuple(pending), self._loader, row_slice=slice(0, eff_cut))


@dataclass
class MarketPanel:
    dates: list[str]
    symbols: list[str]
    market: str
    fields: dict[str, np.ndarray]
    metadata: dict[str, dict]
    investable: np.ndarray
    benchmark: str = ""
    defensive: str = ""
    universe_id: str = "duckdb_all"
    fundamentals_attached: bool = False
    sources: tuple[str, ...] = ()
    industry_panel: np.ndarray | None = None
    membership: np.ndarray | None = None
    membership_mode: str | None = None
    membership_start: str | None = None
    valuation_only_dates: tuple[str, ...] = ()
    sector_panel: np.ndarray | None = None

    data_quality_flags: tuple = ()

    pit_industries: np.ndarray | None = None
    industry_pit_coverage: dict | None = None
    data_dir: str | None = None
    adjust: str = "hfq"

    def members_at(self, index):
        return self.investable if self.membership is None else self.membership[index] & self.investable

    def evaluation_start(self, requested):
        return max(requested or self.dates[0], self.membership_start or self.dates[0])

    def membership_metadata(self):
        disclosure = (dict(industryPitCoverage=self.industry_pit_coverage,
                           industryPitMode=industry_mode(self.industry_pit_coverage))
                      if self.industry_pit_coverage is not None else {})
        if self.membership_mode is None:
            return {**SNAPSHOT_METADATA, **disclosure}
        note = ("按已导入的调入日和调出日逐日取成分，调出日当日起排除。"
                if self.membership_mode == "historical_intervals" else
                "使用各交易日当时最近一次已记录的整池快照，快照之间的变更时点可能有偏差。")
        return {**disclosure, "universeSnapshotMode": self.membership_mode, "survivorshipNote":
                f"{note}最早生效日 {self.membership_start}，之前不回填，缺少成分的前段不计入回测区间。"}

    def __getitem__(self, key):
        return self.fields[key]

    @property
    def shape(self):
        return len(self.dates), len(self.symbols)

    @property
    def sectors(self):
        return self.sectors_at(-1)

    def _ensure_class_built(self) -> None:
        builder = self.__dict__.pop("_lazy_class_builder", None)
        if builder is not None:
            saved = {
                k: self.__dict__[k]
                for k in ("sector_panel", "industry_panel", "pit_industries")
                if k in self.__dict__
            }
            if len(saved) < 3:
                builder(self)
                for k, v in saved.items():
                    self.__dict__[k] = v
                    self.__dict__.pop(
                        {"sector_panel": "_lazy_sec", "industry_panel": "_lazy_ind", "pit_industries": "_lazy_pit"}[k],
                        None,
                    )

    def _set_lazy_class_builder(self, builder: Any) -> None:
        self.__dict__["_lazy_class_builder"] = builder
        self.__dict__.pop("sector_panel", None)
        self.__dict__.pop("industry_panel", None)
        self.__dict__.pop("pit_industries", None)

    def sectors_at(self, index):
        self._ensure_class_built()
        if "sector_panel" in self.__dict__:
            mat = self.__dict__["sector_panel"]
            if mat is not None:
                return mat[index]
        else:
            lazy_sec = self.__dict__.get("_lazy_sec")
            if lazy_sec is not None:
                vocab_arr, ids = lazy_sec
                return vocab_arr[ids[index]]
        labels = []
        for j, symbol in enumerate(self.symbols):
            if self.industry_panel is None and self.pit_industries is not None:
                pit = sector_label({"industry": self.pit_industries[index, j]})
                if pit != "Unknown":
                    labels.append(pit)
                    continue
            label = sector_label(self.metadata.get(symbol, {}))
            if label == "Unknown" and self.industry_panel is not None:
                stop = len(self.dates) if index == -1 else index + 1
                for observed in reversed(self.industry_panel[:stop, j]):
                    label = sector_label({"industry": observed})
                    if label != "Unknown":
                        break
            labels.append(label)
        return np.array(labels)

    def industries_at(self, index):
        self._ensure_class_built()
        if "pit_industries" in self.__dict__:
            mat_pit = self.__dict__["pit_industries"]
            if mat_pit is not None:
                return mat_pit[index] if mat_pit.ndim == 2 else mat_pit
        else:
            lazy_pit = self.__dict__.get("_lazy_pit")
            if lazy_pit is not None:
                vocab_arr, ids = lazy_pit
                return vocab_arr[ids[index]]
        groups = self.industries
        return groups[index] if groups.ndim == 2 else groups

    def _enc_cache_dict(self) -> dict:
        cache = self.__dict__.get("_enc_cache")
        if cache is None:
            cache = {}
            object.__setattr__(self, "_enc_cache", cache)
        return cache

    def _class_identity(self) -> tuple[Any, ...]:
        return (
            id(self.__dict__.get("pit_industries")),
            id(self.__dict__.get("sector_panel")),
            id(self.__dict__.get("industry_panel")),
            "pit_industries" in self.__dict__,
            "sector_panel" in self.__dict__,
            "industry_panel" in self.__dict__,
            id(self.__dict__.get("_lazy_pit")),
            id(self.__dict__.get("_lazy_sec")),
            id(self.__dict__.get("_lazy_ind")),
        )

    def _can_cache_encoded_classes(self) -> bool:
        for k in ("pit_industries", "sector_panel", "industry_panel"):
            arr = self.__dict__.get(k)
            if isinstance(arr, np.ndarray) and arr.flags.writeable:
                return False
        return True

    def _attach_lazy_classifications(
        self,
        vocab_arr: np.ndarray,
        sec_ids: np.ndarray,
        ind_ids: np.ndarray,
        pre_sec_ids: np.ndarray,
        sec_vocab: list[str],
        fwl_ind_ids: np.ndarray,
        num_fwl: int,
    ) -> None:
        self.__dict__.pop("sector_panel", None)
        self.__dict__.pop("industry_panel", None)
        self.__dict__.pop("pit_industries", None)
        self.__dict__["_lazy_sec"] = (vocab_arr, sec_ids)
        self.__dict__["_lazy_ind"] = (vocab_arr, ind_ids)
        self.__dict__["_lazy_pit"] = (vocab_arr, ind_ids)
        self.__dict__["_pre_sector_ids"] = pre_sec_ids
        self.__dict__["_pre_sector_vocab"] = sec_vocab
        self.__dict__["_pre_industry_ids"] = fwl_ind_ids
        self.__dict__["_pre_industry_num"] = int(num_fwl)
        cache = self._enc_cache_dict()
        cache.clear()
        cache["_pre_class_id"] = self._class_identity()

    def encoded_industries(self) -> tuple[np.ndarray, int]:
        """Cached int32 industry IDs (T, N) or (1, N) and unique valid count for FWL neutralization."""
        from .accelerator import encode_industry_codes

        self._ensure_class_built()
        cache = self._enc_cache_dict()
        can_cache = self._can_cache_encoded_classes()
        key = ("ind", self._class_identity())
        if can_cache:
            hit = cache.get(key)
            if hit is not None:
                return hit
        # Fast path if MarketFabric attached pre-encoded industry_ids directly
        pre_ids = self.__dict__.get("_pre_industry_ids")
        pre_num = self.__dict__.get("_pre_industry_num")
        if can_cache and pre_ids is not None and pre_num is not None and cache.get("_pre_class_id") == self._class_identity():
            res = (pre_ids, int(pre_num))
            cache[key] = res
            return res
        res = encode_industry_codes(self.industries, len(self.dates), len(self.symbols))
        if can_cache:
            cache[key] = res
        return res

    def encoded_sectors(self) -> tuple[np.ndarray, list[str]]:
        """Cached int32 sector IDs ((T, N) or (1, N)) and string vocabulary for O(1) exposure checks."""
        self._ensure_class_built()
        cache = self._enc_cache_dict()
        can_cache = self._can_cache_encoded_classes()
        key = ("sec", self._class_identity())
        if can_cache:
            hit = cache.get(key)
            if hit is not None:
                return hit
        pre_ids = self.__dict__.get("_pre_sector_ids")
        pre_vocab = self.__dict__.get("_pre_sector_vocab")
        if can_cache and pre_ids is not None and pre_vocab is not None and cache.get("_pre_class_id") == self._class_identity():
            res = (pre_ids, list(pre_vocab))
            cache[key] = res
            return res
        if self.sector_panel is not None:
            arr = np.asarray(self.sector_panel, dtype=object)
            if arr.ndim == 2 and arr.shape[0] > 1 and np.array_equal(arr[0], arr[-1]):
                # Fast check if static across all rows (true whenever PIT industry & multi-date timeline absent)
                if np.all(arr == arr[0:1, :]):
                    codes, uniques = pd.factorize(arr[0], sort=False)
                    vocab = [str(u) if u is not None else "Unknown" for u in uniques]
                    ids = codes.astype(np.int32, copy=True)
                    if (ids < 0).any():
                        if "Unknown" not in vocab:
                            vocab.append("Unknown")
                        ids[ids < 0] = vocab.index("Unknown")
                    res = (np.ascontiguousarray(ids.reshape(1, arr.shape[1]), dtype=np.int32), vocab)
                    if can_cache:
                        cache[key] = res
                    return res
            codes, uniques = pd.factorize(arr.ravel(), sort=False)
            vocab = [str(u) if u is not None else "Unknown" for u in uniques]
            ids = codes.astype(np.int32, copy=True)
            if (ids < 0).any():
                if "Unknown" not in vocab:
                    vocab.append("Unknown")
                unk_id = vocab.index("Unknown")
                ids[ids < 0] = unk_id
            res = (np.ascontiguousarray(ids.reshape(arr.shape), dtype=np.int32), vocab)
        elif self.industry_panel is None and self.pit_industries is None:
            labels = [sector_label(self.metadata.get(s, {})) for s in self.symbols]
            codes, uniques = pd.factorize(np.asarray(labels, dtype=object), sort=False)
            vocab = [str(u) for u in uniques]
            res = (np.ascontiguousarray(codes.astype(np.int32).reshape(1, len(self.symbols))), vocab)
        else:
            t_len, n_cols = len(self.dates), len(self.symbols)
            mat = np.empty((t_len, n_cols), dtype=object)
            for i in range(t_len):
                mat[i] = self.sectors_at(i)
            codes, uniques = pd.factorize(mat.ravel(), sort=False)
            vocab = [str(u) if u is not None else "Unknown" for u in uniques]
            ids = codes.astype(np.int32, copy=True)
            if (ids < 0).any():
                if "Unknown" not in vocab:
                    vocab.append("Unknown")
                ids[ids < 0] = vocab.index("Unknown")
            res = (np.ascontiguousarray(ids.reshape(t_len, n_cols), dtype=np.int32), vocab)
        if can_cache:
            cache[key] = res
        return res

    @property
    def industries(self):
        self._ensure_class_built()
        if self.pit_industries is not None:
            return self.pit_industries
        if self.sector_panel is not None:
            return self.industry_panel if self.industry_panel is not None else self.sector_panel
        cache = self._enc_cache_dict()
        can_cache = self._can_cache_encoded_classes()
        key = ("ind_obj", self._class_identity())
        if can_cache:
            hit = cache.get(key)
            if hit is not None:
                return hit
        snapshot = np.array([self.metadata.get(s, {}).get("industry") or self.metadata.get(s, {}).get("sector")
                             for s in self.symbols], dtype=object)
        out = snapshot if self.industry_panel is None else np.where(
            pd.notna(self.industry_panel), self.industry_panel, snapshot[None, :])
        if can_cache:
            cache[key] = out
        return out


class _LazyStrPanelAttr:
    """Non-data descriptor: stores public attributes directly in `vars(panel)` while materializing lazy Fabric views on demand."""

    __slots__ = ("pub_key", "lazy_key")

    def __init__(self, pub_key: str, lazy_key: str) -> None:
        self.pub_key = pub_key
        self.lazy_key = lazy_key

    def __get__(self, obj: MarketPanel | None, objtype: Any = None) -> Any:
        if obj is None:
            return None
        obj._ensure_class_built()
        if self.pub_key in obj.__dict__:
            return obj.__dict__[self.pub_key]
        lazy = obj.__dict__.pop(self.lazy_key, None)
        if lazy is not None:
            vocab_arr, ids = lazy
            val = vocab_arr[ids]
            obj.__dict__[self.pub_key] = val
            return val
        obj.__dict__[self.pub_key] = None
        return None


MarketPanel.sector_panel = _LazyStrPanelAttr("sector_panel", "_lazy_sec")  # type: ignore[assignment]
MarketPanel.industry_panel = _LazyStrPanelAttr("industry_panel", "_lazy_ind")  # type: ignore[assignment]
MarketPanel.pit_industries = _LazyStrPanelAttr("pit_industries", "_lazy_pit")  # type: ignore[assignment]


def panel_options(spec):
    """Use the same pool, auxiliaries and warm-up window for preflight and panel execution."""
    quant = spec.get("quantConfig")
    scope = {key: quant[key] for key in ("universeId", "defensiveSymbol", "volLookback", "regimeMaWindow")
             if isinstance(quant, dict) and key in quant}
    return {**(spec.get("screener") or {}), **(spec.get("portfolio") or {}), **scope, **spec}


def is_panel_spec(spec):
    return (spec.get("engineType") in ("panel_quant", "panel") or spec.get("universeMode") == "panel_quant"
            or spec.get("strategyMode") == "quant_multi_factor")


def panel_backtest_options(spec):
    cfg = panel_options(spec)
    cfg.setdefault("startDate", "2024-01-01")
    cfg.setdefault("endDate", date.today().isoformat())
    return cfg


class QuotaSymbolsExceededError(ValueError):
    code = "QUOTA_SYMBOLS_EXCEEDED"
    status = 429

    def __init__(self, message, *, actual_count, max_symbols_quota):
        super().__init__(message)
        self.actualCount = actual_count
        self.maxSymbolsQuota = max_symbols_quota


def enforce_symbol_quota(spec_or_cfg, symbols):
    if "maxSymbolsQuota" in spec_or_cfg:
        limit = spec_or_cfg["maxSymbolsQuota"]
    elif "max_symbols_quota" in spec_or_cfg:
        limit = spec_or_cfg["max_symbols_quota"]
    else:
        limit = (spec_or_cfg.get("quota") or {}).get("maxSymbols")
    if limit is None or limit == "" or (not isinstance(limit, bool) and limit == 0):
        return
    if isinstance(limit, float) and limit.is_integer():
        limit = int(limit)
    if isinstance(limit, bool) or not isinstance(limit, int) or limit <= 0:
        raise ValueError("maxSymbolsQuota 必须为有限正整数")
    count = len(set(symbols))
    if count > limit:
        raise QuotaSymbolsExceededError(f"QUOTA_SYMBOLS_EXCEEDED: 实际解析股票池包含 {count} 只标的，超过配额上限 {limit}",
                                        actual_count=count, max_symbols_quota=limit)


def _classification_panels(dates, symbols, metadata, industry, timeline, pit_matrix, pit_covered, bar_sessions=None):
    """Apply interval classifications after aligning the lower-priority daily disclosures."""
    n_dates = len(dates)
    n_syms = len(symbols)
    base_sec = np.empty(n_syms, dtype=object)
    base_ind = np.empty(n_syms, dtype=object)
    needs_patch: list[tuple[int, str, str]] = []
    for j, symbol in enumerate(symbols):
        fallback = metadata.get(symbol, {})
        label = sector_label(fallback)
        base_sec[j] = label
        base_ind[j] = fallback.get("industry") or (label if label != "Unknown" else None)
        if timeline.get(symbol) or (industry is not None and label == "Unknown"):
            needs_patch.append((j, symbol, label))
    sectors = np.tile(base_sec, (n_dates, 1)) if n_dates > 0 else np.empty((0, n_syms), dtype=object)
    industries = np.tile(base_ind, (n_dates, 1)) if n_dates > 0 else np.empty((0, n_syms), dtype=object)
    for j, symbol, label in needs_patch:
        changes = timeline.get(symbol, ())
        boundaries = [bisect_left(dates, day) for day, _ in changes] + [n_dates]
        if industry is not None and label == "Unknown":
            # Preserve valuation classifications from the optional fundamentals DB.
            end = boundaries[0]
            observed = industry[:end, j]
            known = [(i, sector_label({"industry": observed[i]})) for i in np.flatnonzero(pd.notna(observed))]
            known = [(i, value) for i, value in known if value != "Unknown"]
            for (first, value), (stop, _) in zip(known, [*known[1:], (end, None)]):
                sectors[first:stop, j] = industries[first:stop, j] = value
        for (_, labels), first, stop in zip(changes, boundaries, boundaries[1:]):
            sectors[first:stop, j] = sector_label(labels)
            industries[first:stop, j] = labels.get("industry") or labels.get("sector")
    if industry is not None:
        # The fallback matrix retains same-day valuation labels for neutralization.
        ind_valid = np.not_equal(industry, None)
        if ind_valid.any():
            np.copyto(industries, industry, where=ind_valid)
    if bar_sessions is not None:
        previous = bar_sessions - 1
        sectors = np.where(previous[:, None] >= 0, sectors[previous], "Unknown")
        industries = np.where(previous[:, None] >= 0, industries[previous], None)
        if pit_matrix is not None and pit_covered is not None:
            pit_matrix, pit_covered = pit_matrix[bar_sessions], pit_covered[bar_sessions]
    if pit_matrix is not None and pit_covered is not None and pit_covered.any():
        np.copyto(sectors, pit_matrix, where=pit_covered)
        np.copyto(industries, pit_matrix, where=pit_covered)
    return sectors, industries


def _scatter(frame, cols, dates, symbols):
    if frame is None or frame.empty or not dates or not symbols:
        return {name: np.full((len(dates), len(symbols)), np.nan) for name in cols}
    time = frame["bar_time"] if "bar_time" in frame and len(dates[0]) > 10 else frame["trade_date"].astype(str).str[:10]
    row = pd.Index(dates).get_indexer(time)
    col = pd.Index(symbols).get_indexer(frame["symbol"])
    valid = (row >= 0) & (col >= 0)
    output = {}
    for name in cols:
        mat = np.full((len(dates), len(symbols)), np.nan)
        if name in frame:
            mat[row[valid], col[valid]] = frame[name].to_numpy(dtype=np.float64, na_value=np.nan)[valid]
        output[name] = mat
    return output


def _valuation_panels(store, bars, dates, symbols, attached):
    local = store.query_daily_valuation(symbols, dates[0], dates[-1])
    if attached and store.has_table("daily_valuation", "fdb"):
        columns = ", ".join(f"any_value({field} ORDER BY source_name) AS {field}" for field in (*VALUATION, "industry"))
        external = store.conn.execute(
            f"""SELECT symbol, trade_date, {columns} FROM fdb.daily_valuation
                WHERE market = ? AND trade_date BETWEEN ? AND ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
                GROUP BY symbol, trade_date""", [bars["market"].iloc[0], dates[0], dates[-1], symbols],
        ).fetchdf()
    else:
        external = bars.iloc[:0]
    left = _scatter(local if not local.empty else bars.iloc[:0], VALUATION, dates, symbols)
    if not external.empty:
        right = _scatter(external, VALUATION, dates, symbols)
        for field in VALUATION:
            left[field] = np.where(np.isfinite(left[field]), left[field], right[field])
    industry = None
    for frame in (external, local):
        if not frame.empty and "industry" in frame:
            known = frame["industry"].notna() & ~frame["industry"].str.strip().str.upper().isin(["", "UNKNOWN"])
            if known.any():
                if industry is None:
                    industry = np.full((len(dates), len(symbols)), None, dtype=object)
                rows = pd.Index(dates).get_indexer(frame.loc[known, "trade_date"].astype(str).str[:10])
                cols = pd.Index(symbols).get_indexer(frame.loc[known, "symbol"])
                valid = (rows >= 0) & (cols >= 0)
                industry[rows[valid], cols[valid]] = frame.loc[known, "industry"].to_numpy()[valid]
    return left, industry


def _quarterly_sql():
    return """
        WITH visible AS (
            SELECT *, max(report_date) OVER (
                PARTITION BY symbol ORDER BY notice_date RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW
            ) AS latest_report
            FROM fdb.fundamentals_quarterly
            WHERE market = ? AND notice_date >= report_date AND notice_date <= CAST(? AS DATE)
                  AND symbol IN (SELECT unnest(?::VARCHAR[]))
        )
        SELECT symbol, notice_date AS effective, report_date AS report_period_end,
               roe_pct AS roe_pit, gross_margin_pct AS gross_margin_pit,
               revenue_yoy_pct AS rev_yoy_pit, net_profit_yoy_pct AS profit_yoy_pit,
               ocf / CASE WHEN net_profit_parent > 0 THEN net_profit_parent END AS ocf_to_profit_pit,
               rd_expense / CASE WHEN revenue > 0 THEN revenue END * 100 AS rd_intensity_pit,
               (rd_expense IS NULL OR revenue IS NULL) AS rd_undisclosed,
               (ocf IS NULL OR net_profit_parent IS NULL) AS ocf_undisclosed
        FROM visible WHERE report_date = latest_report
        QUALIFY row_number() OVER (PARTITION BY symbol, notice_date ORDER BY
            CASE WHEN lower(period_type) = 'annual' THEN 0 ELSE 1 END, source_name, period_type) = 1
    """


def _annual_sql(has_index):
    filing = (
        """(SELECT min(i.filing_date) FROM fdb.annual_report_index i
            WHERE (i.symbol, i.market, i.fiscal_year, i.report_version) =
                  (a.symbol, a.market, a.fiscal_year, a.report_version)
              AND i.filing_date >= a.fiscal_year_end)"""
        if has_index else "NULL::DATE"
    )
    return f"""
        WITH dated AS (
            SELECT a.*, {filing} AS filed FROM fdb.fundamentals_annual a
            WHERE market = ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
        ), known AS (
            SELECT *, coalesce(filed, fiscal_year_end + 120) AS effective
            FROM dated WHERE filed IS NOT NULL OR NOT coalesce(restated_flag, false)
        ), visible AS (
            SELECT *, max(fiscal_year) OVER (PARTITION BY symbol ORDER BY effective
                RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS latest_year
            FROM known WHERE effective <= CAST(? AS DATE)
        ), annual AS (
            SELECT * FROM visible WHERE fiscal_year = latest_year
            QUALIFY row_number() OVER (PARTITION BY symbol, effective ORDER BY fiscal_year DESC,
                source_name, report_version) = 1
        )
        SELECT a.symbol, a.effective,
               coalesce(a.fiscal_year_end, make_date(a.fiscal_year, 12, 31)) AS report_period_end,
               a.filed IS NULL AS proxy_used, a.roe_pct AS roe_pit, a.gross_margin_pct AS gross_margin_pit,
               (a.revenue - prev.revenue) / CASE WHEN prev.revenue > 0 THEN prev.revenue END * 100 AS rev_yoy_pit,
               (a.net_profit_parent - prev.net_profit_parent) / nullif(abs(prev.net_profit_parent), 0) * 100 AS profit_yoy_pit,
               a.ocf / CASE WHEN a.net_profit_parent > 0 THEN a.net_profit_parent END AS ocf_to_profit_pit,
               coalesce(a.rd_intensity_pct, a.rd_expense / CASE WHEN a.revenue > 0 THEN a.revenue END * 100) AS rd_intensity_pit
        FROM annual a LEFT JOIN LATERAL (
            SELECT p.revenue, p.net_profit_parent FROM known p
            WHERE p.symbol = a.symbol AND p.fiscal_year = a.fiscal_year - 1 AND p.effective <= a.effective
            ORDER BY p.effective DESC, p.source_name, p.report_version LIMIT 1
        ) prev ON true
    """


def _pit_panels(store, dates, symbols, market, attached, flags=None):
    shape = len(dates), len(symbols)
    output = {field: np.full(shape, np.nan) for field in PIT}
    if not attached or not dates or not symbols:
        return output
    from ..storage.market_fabric import _merge_pit_events_monotonic

    end_bound = max(str(d)[:10] for d in dates)
    annual_df = (
        store.conn.execute(
            _annual_sql(store.has_table("annual_report_index", "fdb")),
            [market, symbols, end_bound],
        ).fetchdf()
        if store.has_table("fundamentals_annual", "fdb")
        else None
    )
    quarterly_df = (
        store.conn.execute(
            _quarterly_sql(),
            [market, end_bound, symbols],
        ).fetchdf()
        if store.has_table("fundamentals_quarterly", "fdb")
        else None
    )
    output, proxy_used, _ = _merge_pit_events_monotonic(dates, symbols, annual_df, quarterly_df)
    if flags is not None and proxy_used.any():
        flags.add("annual_report_120d_proxy")
    return output


_UNIVERSE_ALIASES = tuple(UNIVERSE_SCOPE_ALIASES.values())


def _constituent_roster(store, universe, market, start, end, *, _fabric=None):
    if (
        _fabric is not None
        and (store is None or (not getattr(store, "cutoff", None) and not getattr(store, "scope", None)))
        and getattr(_fabric, "market", None) == str(market).upper()
        and hasattr(_fabric, "resolve_constituent_roster")
    ):
        return _fabric.resolve_constituent_roster(universe, start, end)
    aliases = next((group for group in _UNIVERSE_ALIASES if universe in group), ())
    ids = list(dict.fromkeys([universe, *aliases]))
    # Select one source and one universe ID. A historical roster takes precedence
    # over a static alias, and a snapshot expires on the next complete roster date.
    frozen_scope = getattr(store, "scope", {})
    raw_frozen_mode = frozen_scope.get("constituentRosterMode") or frozen_scope.get("universeResolutionMode")
    if universe == "cn_all" and raw_frozen_mode in ("explicit", "duckdb_all") and "actualSymbols" in frozen_scope:
        return set(frozen_scope["actualSymbols"]), raw_frozen_mode, universe, []
    if market == "CN" and universe in ("cn_all", "cn_etf") and raw_frozen_mode in (None, "historical_intervals", "subset_override"):
        from ..storage.cn_universes import listed_periods
        frozen_symbols = frozen_scope.get("constituentSymbols", frozen_scope.get("actualSymbols"))
        rows = listed_periods(store.conn, universe, frozen_symbols)
        active = {s for s, since, until in rows if since <= end and (not until or until > start)}
        return active, "historical_intervals", universe, rows
    frozen_mode = None if raw_frozen_mode == "subset_override" else raw_frozen_mode
    if frozen_scope.get("resolvedUniverseId"):
        ids = [frozen_scope["resolvedUniverseId"]]
    for table, mode in (("universe_member_intervals", "historical_intervals"),
                        ("universe_member_snapshots", "historical_snapshots"),
                        ("universe_members", "static_members")):
        if (frozen_mode and frozen_mode != mode) or not store.has_table(table):
            continue
        limit = " AND snapshot_date <= ?" if mode == "historical_snapshots" else ""
        for uid in ids:
            where = " WHERE universe_id=? AND market=?" + limit
            args = [uid, market, end] if limit else [uid, market]
            if mode == "historical_intervals":
                rows = store.conn.execute("SELECT symbol, valid_from::VARCHAR, valid_to::VARCHAR FROM " +
                                          table + where, args).fetchall()
            elif mode == "historical_snapshots":
                rows = store.conn.execute("""
                    WITH members AS (SELECT symbol, snapshot_date FROM universe_member_snapshots""" + where + """),
                    dates AS (SELECT DISTINCT snapshot_date FROM members UNION SELECT unnest(?::DATE[])),
                    periods AS (SELECT snapshot_date, lead(snapshot_date) OVER (ORDER BY snapshot_date) AS until FROM dates)
                    SELECT symbol, snapshot_date::VARCHAR, until::VARCHAR FROM members JOIN periods USING(snapshot_date)
                """, [*args, [d for d in frozen_scope.get("constituentSnapshotDates", []) if d <= end]]).fetchall()
            else:
                rows = store.conn.execute("SELECT symbol, NULL, NULL FROM " + table + where, args).fetchall()
            if rows:
                active = {s for s, since, until in rows if (not since or since <= end) and (not until or until > start)}
                return active, mode, uid, (rows if mode != "static_members" else [])
    return set(), frozen_mode, universe, []


def constituent_membership(periods):
    """Index half-open periods, retaining overlapping memberships until their last expiry."""
    from bisect import bisect_right
    from collections import Counter, defaultdict
    changes = defaultdict(Counter)
    for symbol, since, until in periods:
        changes[since][symbol] += 1
        if until:
            changes[until][symbol] -= 1
    days = sorted(changes)
    active = Counter()
    rosters = [frozenset()]
    for day in days:
        active += changes[day]
        rosters.append(frozenset(active))
    return lambda dt: rosters[bisect_right(days, dt[:10])]


def panel_warm_start(start, options):
    warmup = max(400, int(options.get("regimeMaWindow") or 0) * 2, int(options.get("volLookback") or 60) * 2)
    return (date.fromisoformat(start) - timedelta(days=warmup)).isoformat()


def present_market_symbols(store, market, requested):
    present = set()
    for table in ("bars_daily", "bars_minute", "security_meta"):
        if store.has_table(table):
            rows = store.conn.execute(f"SELECT DISTINCT symbol FROM {table} WHERE market=? "
                                      "AND symbol IN (SELECT unnest(?::VARCHAR[]))", [market, sorted(requested)])
            present.update(s for s, in rows.fetchall())
    return present


def market_bar_pool(store, market, freq, warm_start, end):
    if freq == "1d":
        rows = store.conn.execute("SELECT DISTINCT symbol FROM bars_daily WHERE market=? "
                                  "AND trade_date BETWEEN ? AND ?", [market, warm_start, end])
    else:
        rows = store.conn.execute("SELECT DISTINCT symbol FROM bars_minute WHERE market=? AND freq=? "
                                  "AND bar_time >= ? AND bar_time < CAST(? AS DATE) + INTERVAL 1 DAY",
                                  [market, freq, warm_start, end])
    return {symbol for symbol, in rows.fetchall()}


def resolve_and_validate_universe_scope(store_or_data_dir, *, market, universe_id, universe_mode,
                                        engine_type, symbols, start_date, end_date,
                                        require_named_exact_for_panel=True, expected_symbols=None,
                                        freq="1d", benchmark=None, defensive=None, _roster=None, panel_lookbacks=None,
                                        _fabric=None):
    """Resolve the executable pool using the same transaction and dates as the engine."""
    mkt_norm = market.strip().upper()
    universe_norm = str(universe_id or ("duckdb_all" if universe_mode == "panel_quant" else universe_mode) or "explicit").strip().lower()
    is_live_fabric = (
        _fabric is not None
        and getattr(_fabric, "market", None) == mkt_norm
        and not getattr(store_or_data_dir, "cutoff", None)
        and not getattr(store_or_data_dir, "scope", None)
    )
    if not hasattr(store_or_data_dir, "conn"):
        # Avoid opening DuckDB when MarketFabric can resolve the entire scope in RAM (<0.2ms)
        can_skip_db_open = False
        if is_live_fabric and freq == "1d":
            if universe_norm not in NON_NAMED_UNIVERSES:
                can_skip_db_open = _roster is not None or hasattr(_fabric, "resolve_constituent_roster")
            elif universe_norm in {"duckdb_all", "cn_all", "all", "screener", "panel_quant"}:
                if symbols:
                    req_tmp = set(normalize_scope_symbols(symbols or [], mkt_norm))
                    known_all = getattr(_fabric, "all_known_symbols", None)
                    can_skip_db_open = known_all is not None and req_tmp.issubset(known_all)
                else:
                    panel_tmp = engine_type in ("panel_quant", "panel")
                    warm_tmp = (
                        panel_warm_start(start_date, panel_lookbacks or {})
                        if panel_tmp
                        else (pd.Timestamp(start_date) - pd.DateOffset(years=1)).date().isoformat()
                    )
                    can_skip_db_open = _fabric.covers_range(warm_tmp, end_date)
            else:
                can_skip_db_open = True
        if not can_skip_db_open:
            path = resolve_duckdb_path(store_or_data_dir, create_dir=False)
            if not path.is_file():
                raise scope_mismatch("行情数据库不存在，无法验证实际标的范围")
            with acquire_db_locks([path]), DuckDBStore(store_or_data_dir, read_only=True) as db, db.transaction():
                return resolve_and_validate_universe_scope(db, market=market, universe_id=universe_id,
                    universe_mode=universe_mode, engine_type=engine_type, symbols=symbols, start_date=start_date,
                    end_date=end_date, require_named_exact_for_panel=require_named_exact_for_panel,
                    expected_symbols=expected_symbols, freq=freq, benchmark=benchmark, defensive=defensive,
                    _roster=_roster, panel_lookbacks=panel_lookbacks, _fabric=_fabric)
    store = store_or_data_dir if hasattr(store_or_data_dir, "conn") else None
    market = mkt_norm
    universe = universe_norm
    requested = set(normalize_scope_symbols(symbols or [], market))
    panel = engine_type in ("panel_quant", "panel")
    auxiliary = {normalize_symbol(s, market)[0] for s in (benchmark, defensive) if s}
    roster_mode = None
    if universe not in NON_NAMED_UNIVERSES:
        members, mode, _, _ = _roster or _constituent_roster(store, universe, market, start_date, end_date, _fabric=_fabric if is_live_fabric else None)
        roster_mode = mode
        if not members:
            raise scope_mismatch("股票池缺少成分记录，无法验证实际标的范围")
        outside = requested - members
        if outside:
            raise scope_mismatch("请求标的超出登记股票池", outside)
        if requested and requested != members:
            mode = "subset_override"
        actual = requested or members
    elif universe in {"duckdb_all", "cn_all", "all", "screener", "panel_quant"}:
        mode = "duckdb_all"
        if requested:
            known_all = getattr(_fabric, "all_known_symbols", None) if is_live_fabric else None
            if known_all is not None and requested.issubset(known_all):
                present = requested
            else:
                present = present_market_symbols(store, market, requested)
            if requested - present:
                raise scope_mismatch("标的未在该市场入库", requested - present)
            actual = requested
        else:
            frozen_pool = getattr(store, "scope", {}).get("poolSymbols") if store is not None else None
            warm = (panel_warm_start(start_date, panel_lookbacks or {}) if panel else
                    (pd.Timestamp(start_date) - pd.DateOffset(years=1)).date().isoformat())
            if frozen_pool is not None:
                raw_pool = set(frozen_pool)
            elif is_live_fabric and freq == "1d" and _fabric.covers_range(warm, end_date):
                if hasattr(_fabric, "market_bar_pool_1d"):
                    raw_pool = _fabric.market_bar_pool_1d(warm, end_date)
                else:
                    lo_w = bisect_left(_fabric.dates, warm[:10])
                    hi_w = bisect_right(_fabric.dates, end_date[:10])
                    c_w = _fabric.fields["close"][lo_w:hi_w]
                    s_w = _fabric.fields["is_suspended"][lo_w:hi_w]
                    has_c = np.isfinite(c_w).any(axis=0) | s_w.any(axis=0)
                    raw_pool = {_fabric.symbols[j] for j in np.flatnonzero(has_c).tolist()}
            else:
                raw_pool = market_bar_pool(store, market, freq, warm, end_date)
            actual = raw_pool - auxiliary
            if panel and market == "CN":
                actual -= CN_INDEX_CODES
    else:
        actual, mode = requested, "explicit"
    if panel:
        actual = actual - auxiliary
    if not actual:
        raise scope_mismatch("股票池缺少可验证的实际标的")
    result = symbol_scope(actual, mode)
    if mode == "subset_override" and roster_mode:
        result["constituentRosterMode"] = roster_mode
    if expected_symbols is not None:
        expected = (expected_symbols if isinstance(expected_symbols, str) else
                    symbol_scope(normalize_scope_symbols(expected_symbols, market), mode)["actualSymbolsDigest"])
        if result["actualSymbolsDigest"] != expected:
            raise scope_mismatch("实际标的集合与冻结范围不符")
    return result


def load_market_panel(data_dir, spec, *, include_pit=True, snapshot_store=None, capture=None, for_screen=False,
                      state_dir=None, progress_cb=None) -> MarketPanel:
    from .iteration_ledger import validate_research_family
    cfg = validate_research_family(panel_options(spec), state_dir, data_dir)
    return _load_market_panel(data_dir, cfg, include_pit=include_pit, snapshot_store=snapshot_store,
                              capture=capture, for_screen=for_screen, progress_cb=progress_cb)


def _panel_scope_options(cfg):
    universe = str(cfg.get("universeId") or cfg.get("universe") or "duckdb_all").lower()
    universe_market = UNIVERSE_MARKETS.get(universe)
    raw_symbols = cfg.get("symbols") or []
    if isinstance(raw_symbols, str):
        raw_symbols = [value.strip() for value in raw_symbols.split(",") if value.strip()]
    inferred_market = normalize_symbol(raw_symbols[0])[1] if raw_symbols and not universe_market else None
    market = str(cfg.get("market") or universe_market or inferred_market or "CN").upper()
    if universe_market and universe_market != market:
        raise scope_mismatch("market does not match universeId")
    bench_in = cfg.get("benchmark")
    bench_in = default_benchmark_for_market(market) if bench_in is None else bench_in
    defense_in = cfg.get("defensiveSymbol") or ""
    inputs = [*raw_symbols, *(s for s in (bench_in, defense_in) if s)]
    error = validate_edition_asset_inputs(inputs, market, cfg.get("edition"))
    if error:
        raise ValueError(error)
    if any(normalize_symbol(s, market)[1] != market for s in inputs):
        raise scope_mismatch("A panel uses one market and currency", [s for s in inputs if normalize_symbol(s, market)[1] != market])
    benchmark, defensive = (normalize_symbol(s, market)[0] if s else "" for s in (bench_in, defense_in))

    end = str(cfg.get("asOfDate") or cfg.get("endDate") or date.today().isoformat())[:10]
    start = str(cfg.get("startDate") or end)[:10]
    if cfg.get("holdoutStartDate") and cfg.get("isFinalHoldoutUnseal") is not True:
        from .iteration_ledger import validate_dev_window
        validate_dev_window(start, end, cfg["holdoutStartDate"])
    if date.fromisoformat(start) > date.fromisoformat(end):
        raise ValueError("startDate must not be after the evaluation end date")
    return dict(market=market, universe_id=universe, universe_mode=cfg.get("universeMode"), engine_type="panel_quant",
                symbols=raw_symbols, start_date=start, end_date=end, freq=cfg.get("freq") or "1d",
                benchmark=benchmark, defensive=defensive, panel_lookbacks=cfg,
                expected_symbols=(cfg.get("holdoutBinding") or {}).get("actualSymbolsDigest"))


def event_scope_options(spec):
    market = str(spec.get("market") or "CN").upper()
    benchmark = spec.get("benchmark")
    return dict(market=market, universe_id=extract_spec_family_scope(spec)["universeId"],
                universe_mode=str(spec.get("universeMode") or "explicit").lower(), engine_type="event_driven",
                symbols=[normalize_symbol(s, market)[0] for s in (spec.get("symbols") or []) if str(s).strip()],
                start_date=str(spec.get("startDate") or "2024-01-01")[:10],
                end_date=str(spec.get("endDate") or date.today().isoformat())[:10], freq=str(spec.get("freq") or "1d"),
                benchmark=normalize_symbol(benchmark, market)[0] if benchmark else default_benchmark_for_market(market),
                expected_symbols=(spec.get("holdoutBinding") or {}).get("actualSymbolsDigest"))


def resolve_spec_universe_scope(store_or_data_dir, spec):
    """Resolve a backtest spec against the same store, pool and lookbacks as execution."""
    options = _panel_scope_options(panel_backtest_options(spec)) if is_panel_spec(spec) else event_scope_options(spec)
    scope = resolve_and_validate_universe_scope(store_or_data_dir, **options)
    return {**scope, "engineType": options["engine_type"], "count": len(scope["actualSymbols"])}


_FABRIC_CLASS_LOCK = threading.RLock()
_FABRIC_CLASS_CACHE: dict[tuple[int, int, str, str], dict[str, Any]] = {}


def _get_fabric_class_bundle(fabric: Any, resolved_id: str, universe: str) -> dict[str, Any]:
    """Build & cache integer-encoded classification vocabulary + merged metadata per (fabric, resolved_id, universe)."""
    key = (id(fabric), int(getattr(fabric, "epoch", 0)), str(resolved_id), str(universe))
    hit = _FABRIC_CLASS_CACHE.get(key)
    if hit is not None:
        return hit
    with _FABRIC_CLASS_LOCK:
        hit = _FABRIC_CLASS_CACHE.get(key)
        if hit is not None:
            return hit

        fab_syms = fabric.symbols
        n_fab = len(fab_syms)
        pre_meta_all = fabric.get_pre_classification_meta(fab_syms, resolved_id)
        full_tl_map = (
            {}
            if getattr(fabric, "sector_timeline_empty", False)
            else fabric.get_sector_timeline(universe_id=universe)
        )

        vocab_list: list[Any] = [None, "Unknown"]
        vocab_map: dict[str, int] = {"Unknown": 1}

        def _reg(val: Any) -> int:
            if val is None:
                return 0
            s = str(val)
            idx = vocab_map.get(s)
            if idx is None:
                idx = len(vocab_list)
                vocab_list.append(s)
                vocab_map[s] = idx
            return idx

        val_vocab = getattr(fabric, "val_industry_vocab", None) or [""]
        val_code_remap = np.zeros(len(val_vocab), dtype=np.int32)
        for kv, v_str in enumerate(val_vocab):
            if kv > 0 and v_str and v_str != "?":
                id_v = _reg(v_str)
                val_code_remap[kv] = id_v
                sl_v = sector_label({"industry": v_str})
                if sl_v != "Unknown":
                    _reg(sl_v)

        base_sec_all = np.ones(n_fab, dtype=np.int32)
        base_ind_all = np.zeros(n_fab, dtype=np.int32)
        for jf, sym in enumerate(fab_syms):
            fb = pre_meta_all.get(sym) or {}
            lbl = sector_label(fb)
            base_sec_all[jf] = _reg(lbl)
            ind_v = fb.get("industry") or (lbl if lbl != "Unknown" else None)
            base_ind_all[jf] = _reg(ind_v) if ind_v is not None else 0

        fab_dates = fabric.dates
        tl_by_sym: dict[str, list[tuple[str, int, int, int]]] = {}
        max_tl_date_by_sym: dict[str, str] = {}
        for sym, changes in full_tl_map.items():
            if not changes:
                continue
            encoded_ch: list[tuple[str, int, int, int]] = []
            for day_s, labels in changes:
                sv = _reg(sector_label(labels))
                ind_l = labels.get("industry") or labels.get("sector")
                iv = _reg(ind_l) if ind_l is not None else 0
                encoded_ch.append((day_s, bisect_left(fab_dates, day_s), sv, iv))
            tl_by_sym[sym] = encoded_ch
            max_tl_date_by_sym[sym] = changes[-1][0]

        # Ensure every sector_label({"industry": vocab_str}) is also registered
        v_initial_len = len(vocab_list)
        for i_v in range(2, v_initial_len):
            sl_s = sector_label({"industry": vocab_list[i_v]})
            if sl_s != "Unknown":
                _reg(sl_s)

        v_len = len(vocab_list)
        sec_label_of_vocab = np.ones(v_len, dtype=np.int32)
        fwl_of_vocab = np.full(v_len, -1, dtype=np.int32)
        num_fwl = 0
        for i_v in range(v_len):
            v_item = vocab_list[i_v]
            if i_v >= 2 and v_item is not None:
                sec_label_of_vocab[i_v] = vocab_map.get(sector_label({"industry": v_item}), 1)
            if v_item is not None and v_item not in ("", "Unknown", "未知", -1):
                fwl_of_vocab[i_v] = num_fwl
                num_fwl += 1

        if resolved_id == universe and hasattr(fabric, "panel_meta_by_universe"):
            full_merged_meta = fabric.panel_meta_by_universe[resolved_id]
        else:
            acts = fabric.actions
            full_merged_meta = {}
            all_m_syms = set(fabric.raw_security_meta) | set(pre_meta_all) | set(full_tl_map) | set(acts)
            raw_sec = fabric.raw_security_meta
            mem_map = ((getattr(fabric, "_universe_raw_tables", None) or {}).get("member_meta") or {}).get(
                str(resolved_id).lower()
            ) or {}
            for sym in all_m_syms:
                d = dict(raw_sec.get(sym) or {})
                if sym in mem_map:
                    d.update(mem_map[sym])
                ch = full_tl_map.get(sym)
                if ch:
                    d.update(ch[-1][1])
                ev = acts.get(sym)
                if ev:
                    d["actions"] = ev
                if d:
                    full_merged_meta[sym] = d

        bundle = {
            "vocab_list": vocab_list,
            "vocab_arr": np.asarray(vocab_list, dtype=object),
            "sec_vocab": [str(x) for x in vocab_list[1:]],
            "vocab_map": vocab_map,
            "val_code_remap": val_code_remap,
            "base_sec_all": base_sec_all,
            "base_ind_all": base_ind_all,
            "tl_by_sym": tl_by_sym,
            "full_tl_map": full_tl_map,
            "max_tl_date_by_sym": max_tl_date_by_sym,
            "sec_label_of_vocab": sec_label_of_vocab,
            "fwl_of_vocab": fwl_of_vocab,
            "num_fwl": int(num_fwl),
            "full_merged_meta": full_merged_meta,
        }
        if len(_FABRIC_CLASS_CACHE) >= 16:
            _FABRIC_CLASS_CACHE.pop(next(iter(_FABRIC_CLASS_CACHE)), None)
        _FABRIC_CLASS_CACHE[key] = bundle
        return bundle


def _numpy_gather_fallback(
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
    use_pit: bool,
) -> tuple[dict[str, np.ndarray], dict[str, np.ndarray], np.ndarray, bool]:
    """Pure-NumPy gather fallback when SRW_ACCEL_MODE=off."""
    n_out = int(col_idx.shape[0])
    valid_c = col_idx >= 0
    safe_c = np.where(valid_c, col_idx, 0)
    valid_k = (src_to_dst_row >= 0) & (src_to_dst_row < t_out)
    src_rows = np.flatnonzero(valid_k) + (lo + r_start)
    dst_rows = src_to_dst_row[valid_k]
    is_direct = (len(dst_rows) == t_out) and np.array_equal(dst_rows, np.arange(t_out, dtype=np.int32))
    row_sel = slice(lo + r_start, hi) if is_direct else src_rows

    _keep_native = frozenset(("volume", "amount", "turnover_pct", "pe_ttm", "pb_mrq", "ps_ttm", "pcf_ttm", "total_cap", "float_cap"))
    _bool_cols = frozenset(("is_suspended", "execution_unavailable", "is_st"))
    raw_cols = (
        "open", "high", "low", "close", "pre_close", "volume", "amount", "turnover_pct",
        "is_suspended", "up_limit", "down_limit", "share_factor", "execution_unavailable",
        *VALUATION,
    )
    gathered: dict[str, np.ndarray] = {}
    for name in raw_cols:
        src_arr = fabric_fields[name]
        dt_out = src_arr.dtype if (name in _keep_native and np.issubdtype(src_arr.dtype, np.floating)) else np.float64
        sub = np.asarray(src_arr[row_sel][:, safe_c], dtype=dt_out)
        if not np.all(valid_c):
            fill_v = 1.0 if name == "share_factor" else (0.0 if name in _bool_cols else np.nan)
            sub = sub.copy()
            sub[:, ~valid_c] = fill_v
        if is_direct:
            gathered[name] = np.ascontiguousarray(sub, dtype=dt_out)
        else:
            mat = np.full((t_out, n_out), np.nan, dtype=dt_out)
            mat[dst_rows] = sub
            gathered[name] = mat

    if adjust_mode in ("hfq", "qfq"):
        sc_sub = np.asarray(fabric_fields[f"{adjust_mode}_factor"][row_sel][:, safe_c], dtype=np.float64)
        if np.any(force_unit != 0) or not np.all(valid_c):
            sc_sub = sc_sub.copy()
            sc_sub[:, (force_unit != 0) | (~valid_c)] = 1.0
        if is_direct:
            scale_m = sc_sub
        else:
            scale_m = np.ones((t_out, n_out), dtype=np.float64)
            scale_m[dst_rows] = sc_sub
        gathered["signal_open"] = gathered["open"] * scale_m
        gathered["signal_close"] = gathered["close"] * scale_m
        gathered["signal_high"] = gathered["high"] * scale_m
        gathered["signal_low"] = gathered["low"] * scale_m
    else:
        gathered["signal_open"] = gathered["open"].copy()
        gathered["signal_close"] = gathered["close"].copy()
        gathered["signal_high"] = gathered["high"].copy()
        gathered["signal_low"] = gathered["low"].copy()

    valuation = {v: gathered.pop(v) for v in VALUATION}
    proxy_any = False
    if use_pit and pit_panels:
        for p_name in PIT:
            p_sub = np.asarray(pit_panels[p_name][row_sel][:, safe_c], dtype=np.float64)
            if not np.all(valid_c):
                p_sub = p_sub.copy()
                p_sub[:, ~valid_c] = np.nan
            if is_direct:
                valuation[p_name] = np.ascontiguousarray(p_sub, dtype=np.float64)
            else:
                mat = np.full((t_out, n_out), np.nan, dtype=np.float64)
                mat[dst_rows] = p_sub
                valuation[p_name] = mat
        if isinstance(pit_proxy, np.ndarray) and pit_proxy.ndim == 2 and np.any(valid_c):
            proxy_any = bool(pit_proxy[row_sel][:, col_idx[valid_c]].any())

    col_has_bar = np.isfinite(gathered["close"]).any(axis=0).astype(np.uint8)
    return gathered, valuation, col_has_bar, proxy_any


def _try_load_panel_from_fabric(
    data_dir: Any,
    cfg: dict[str, Any],
    options: dict[str, Any],
    fabric: Any,
    *,
    include_pit: bool,
    capture: Any,
    for_screen: bool,
    report: Any,
) -> MarketPanel | None:
    """Zero-DuckDB O(1) causal MarketPanel assembly directly from warm/mmap MarketFabric (<80ms on cn_all)."""
    if getattr(fabric, "has_pit_industry_table", False):
        return None
    if not getattr(fabric, "fdb_valuation_merged", False):
        return None
    if not (
        hasattr(fabric, "resolve_constituent_roster")
        and hasattr(fabric, "get_sector_timeline")
        and hasattr(fabric, "get_pre_classification_meta")
    ):
        return None
    if for_screen and not (hasattr(fabric, "close_price_basis_on") and "source_code" in fabric.fields):
        return None

    attached = bool(getattr(fabric, "fundamentals_attached", False))
    pit_panels_src = getattr(fabric, "pit_panels", None)
    if include_pit and attached and not (pit_panels_src and "roe_pit" in pit_panels_src):
        return None

    universe, market = options["universe_id"], options["market"]
    start, end = options["start_date"], options["end_date"]
    benchmark, defensive = options["benchmark"], options["defensive"]
    data_start = panel_warm_start(start, cfg)
    if not fabric.covers_range(data_start, end):
        return None

    adjust_mode = cfg.get("adjust", "hfq")
    flags: set[str] = set()

    named = universe not in NON_NAMED_UNIVERSES
    roster = fabric.resolve_constituent_roster(universe, start, end) if named else None
    resolved_id = roster[2] if roster else universe
    periods = roster[3] if roster else []
    membership_mode = (
        {"historical_snapshots": "dated_snapshots", "historical_intervals": "historical_intervals"}.get(roster[1])
        if roster
        else None
    )

    scope_opts = dict(options, benchmark=None, defensive=None) if for_screen else options
    pool_info = resolve_and_validate_universe_scope(data_dir, **scope_opts, _roster=roster, _fabric=fabric)
    pool = set(pool_info["actualSymbols"])
    enforce_symbol_quota(cfg, pool)
    symbols = sorted(pool | {s for s in (benchmark, defensive) if s})

    inv_act = getattr(fabric, "invalid_action_symbols", frozenset())
    if inv_act and any(s in inv_act for s in symbols):
        return None
    has_affine = bool(adjust_mode != "none" and fabric.affine_symbols and any(s in fabric.affine_symbols for s in symbols))

    lo = bisect_left(fabric.dates, data_start[:10])
    hi = bisect_right(fabric.dates, end[:10])
    if lo >= hi or not pool:
        raise ValueError("No local daily bars for the requested market or universe")

    sym_to_idx = fabric.symbol_to_idx
    col_idx = np.array([sym_to_idx.get(s, -1) for s in symbols], dtype=np.int64)
    valid_mask = col_idx >= 0
    valid_cols = col_idx[valid_mask]
    if valid_cols.size == 0:
        raise ValueError("No local daily bars for the requested market or universe")

    # 32-column short-circuit row_has_bar probe (~0.05ms on 753x7116 instead of 15ms full scan)
    close_win = fabric.fields["close"][lo:hi]
    probe_k = min(32, int(valid_cols.size))
    row_has_bar = np.isfinite(close_win[:, valid_cols[:probe_k]]).any(axis=1)
    if not np.all(row_has_bar) and valid_cols.size > probe_k:
        rem_r = np.flatnonzero(~row_has_bar)
        row_has_bar[rem_r] = np.isfinite(close_win[rem_r][:, valid_cols[probe_k:]]).any(axis=1)
    if not np.any(row_has_bar):
        raise ValueError("No local daily bars for the requested market or universe")

    first_bar_pos = int(np.argmax(row_has_bar))
    r0 = lo + first_bar_pos
    sub_dates = fabric.dates[lo:hi]
    trimmed_sub_dates = sub_dates[first_bar_pos:]
    first_bar_date = sub_dates[first_bar_pos]

    cal_open = fabric.calendar_open_dates
    c_lo = bisect_left(cal_open, first_bar_date)
    c_hi = bisect_right(cal_open, end[:10])
    cal_slice = cal_open[c_lo:c_hi]

    all_rows_active = bool(np.all(row_has_bar[first_bar_pos:]))
    if all_rows_active and (not cal_slice or cal_slice == trimmed_sub_dates):
        dates = list(trimmed_sub_dates)
        is_contiguous_dates = True
    else:
        bar_dates_set = {sub_dates[int(k)] for k in np.flatnonzero(row_has_bar)}
        dates = sorted(bar_dates_set | set(cal_slice))
        is_contiguous_dates = dates == trimmed_sub_dates

    actions = fabric.slice_actions(symbols, end)
    pre_meta = fabric.get_pre_classification_meta(symbols, resolved_id)
    if dates[-1][:10] >= end[:10]:
        valuation_only_dates: list[str] = []
    else:
        valuation_only_dates = accounting_tail_dates(dates, pre_meta, actions, start, end)
        if valuation_only_dates:
            dates = [*dates, *valuation_only_dates]
            is_contiguous_dates = False

    if not is_contiguous_dates and include_pit and attached:
        fab_date_map = fabric.date_to_idx
        if any(d not in fab_date_map for d in dates):
            return None

    from .engine import resolve_causal_qfq_state
    from .accelerator import (
        accel_build_classification_ids,
        accel_check_bool_any_sub,
        accel_gather_single_field,
        accel_panel_gather_core,
    )

    force_unit_syms, scale_overrides, share_overrides, qfq_ok = resolve_causal_qfq_state(
        fabric, symbols, lo, hi, end, adjust_mode
    )
    if not qfq_ok:
        return None

    report(5, f"从常驻张量底座切片加载（{len(symbols)} 只标的）")
    t_out = len(dates)
    if is_contiguous_dates:
        src_to_dst_row = np.arange(t_out, dtype=np.int32)
    else:
        dst_map = {d: idx for idx, d in enumerate(dates)}
        src_to_dst_row = np.array([dst_map.get(d, -1) for d in trimmed_sub_dates], dtype=np.int32)

    force_unit = (
        np.array([1 if s in force_unit_syms else 0 for s in symbols], dtype=np.uint8)
        if force_unit_syms
        else np.zeros(len(symbols), dtype=np.uint8)
    )
    use_pit = bool(include_pit and attached)
    pit_proxy_src = getattr(fabric, "pit_proxy_used", None) if use_pit else None

    core_gathered = accel_panel_gather_core(
        fabric.fields,
        lo,
        hi,
        first_bar_pos,
        src_to_dst_row,
        t_out,
        col_idx,
        force_unit,
        adjust_mode,
    )
    used_lazy_fields = core_gathered is not None
    if core_gathered is not None:
        core_fields, col_has_bar = core_gathered
        if use_pit and isinstance(pit_proxy_src, np.ndarray) and pit_proxy_src.ndim == 2:
            p_any = accel_check_bool_any_sub(pit_proxy_src, lo, hi, first_bar_pos, col_idx)
            pit_proxy_any = bool(p_any) if p_any is not None else False
        else:
            pit_proxy_any = False
    else:
        core_fields, valuation_fb, col_has_bar, pit_proxy_any = _numpy_gather_fallback(
            fabric.fields,
            pit_panels_src if use_pit else None,
            pit_proxy_src,
            lo,
            hi,
            first_bar_pos,
            src_to_dst_row,
            t_out,
            col_idx,
            force_unit,
            adjust_mode,
            use_pit,
        )
        if include_pit and not use_pit:
            for p_name in PIT:
                valuation_fb[p_name] = np.full((t_out, len(symbols)), np.nan, dtype=np.float64)
        core_fields.update(valuation_fb)

    if scale_overrides or share_overrides:
        valid_k = (src_to_dst_row >= 0) & (src_to_dst_row < t_out)
        dst_r = src_to_dst_row[valid_k]
        for cj, sc_col in scale_overrides.items():
            sym_o = fabric.symbols[cj]
            pos_j = bisect_left(symbols, sym_o)
            if pos_j < len(symbols) and symbols[pos_j] == sym_o:
                sc_v = sc_col[first_bar_pos:][valid_k]
                core_fields["signal_open"][dst_r, pos_j] = core_fields["open"][dst_r, pos_j] * sc_v
                core_fields["signal_close"][dst_r, pos_j] = core_fields["close"][dst_r, pos_j] * sc_v
                core_fields["signal_high"][dst_r, pos_j] = core_fields["high"][dst_r, pos_j] * sc_v
                core_fields["signal_low"][dst_r, pos_j] = core_fields["low"][dst_r, pos_j] * sc_v
        for cj, sh_col in share_overrides.items():
            sym_o = fabric.symbols[cj]
            pos_j = bisect_left(symbols, sym_o)
            if pos_j < len(symbols) and symbols[pos_j] == sym_o:
                core_fields["share_factor"][dst_r, pos_j] = sh_col[first_bar_pos:][valid_k]

    if has_affine:
        aff_syms = [s for s in symbols if s in fabric.affine_symbols]
        aff_sliced = fabric.slice_arrays(
            aff_syms,
            start_date=first_bar_date,
            end_date=end,
            adjust=adjust_mode,
            fields=("open", "close", "high", "low"),
        )
        aff_sf = aff_sliced["fields"]
        valid_k = (src_to_dst_row >= 0) & (src_to_dst_row < t_out)
        dst_r = src_to_dst_row[valid_k]
        for k_a, sym_a in enumerate(aff_syms):
            pos_j = bisect_left(symbols, sym_a)
            if pos_j < len(symbols) and symbols[pos_j] == sym_a:
                core_fields["signal_open"][dst_r, pos_j] = aff_sf["signal_open"][valid_k, k_a]
                core_fields["signal_close"][dst_r, pos_j] = aff_sf["signal_close"][valid_k, k_a]
                core_fields["signal_high"][dst_r, pos_j] = aff_sf["signal_high"][valid_k, k_a]
                core_fields["signal_low"][dst_r, pos_j] = aff_sf["signal_low"][valid_k, k_a]

    n_syms = len(symbols)
    if used_lazy_fields:
        lazy_aux_keys = (
            "turnover_pct",
            "pe_ttm",
            "pb_mrq",
            "ps_ttm",
            "pcf_ttm",
            "total_cap",
            "float_cap",
            *(PIT if include_pit else ()),
        )

        def _load_lazy_field(fname: str) -> np.ndarray:
            if fname in PIT:
                if not use_pit or not pit_panels_src or fname not in pit_panels_src:
                    return np.full((t_out, n_syms), np.nan, dtype=np.float64)
                src_m = pit_panels_src[fname]
            else:
                src_m = fabric.fields[fname]
            out_m = accel_gather_single_field(src_m, lo, hi, first_bar_pos, src_to_dst_row, t_out, col_idx)
            if out_m is not None:
                return out_m
            safe_c = np.where(valid_mask, col_idx, 0)
            valid_k_l = (src_to_dst_row >= 0) & (src_to_dst_row < t_out)
            src_r_l = np.flatnonzero(valid_k_l) + (lo + first_bar_pos)
            dst_r_l = src_to_dst_row[valid_k_l]
            sub_l = np.asarray(src_m[src_r_l][:, safe_c], dtype=src_m.dtype)
            if not np.all(valid_mask):
                sub_l = sub_l.copy()
                sub_l[:, ~valid_mask] = np.nan
            if len(dst_r_l) == t_out and is_contiguous_dates:
                return np.ascontiguousarray(sub_l)
            mat_l = np.full((t_out, n_syms), np.nan, dtype=src_m.dtype)
            mat_l[dst_r_l] = sub_l
            return mat_l

        fields: dict[str, np.ndarray] = _PanelFieldsDict(core_fields, lazy_aux_keys, _load_lazy_field)
    else:
        fields = core_fields

    report(6, "加载估值、行业分类与披露时点数据")
    if use_pit and pit_proxy_any:
        flags.add("annual_report_120d_proxy")
    if not membership_mode:
        flags.add("static_constituent_snapshot")

    taxonomy, level = cfg.get("industryTaxonomy", "sw"), int(cfg.get("industryLevel", 1))
    pool_no_idx = pool - set(CN_INDEX_CODES)
    cols_cov = [s for s in symbols if s in pool_no_idx]
    rows_cov = (bisect_right(dates, end[:10]) - bisect_left(dates, start[:10])) or t_out
    tot_cells = rows_cov * len(cols_cov)
    coverage = dict(
        taxonomy=taxonomy,
        level=level,
        totalCells=tot_cells,
        pitCoveredCells=0,
        fallbackCells=tot_cells,
        pitCoverageRatio=0.0,
        pitCoveredSymbols=0,
        fallbackSymbols=cols_cov if tot_cells > 0 else [],
        fallbackSymbolCount=len(cols_cov) if tot_cells > 0 else 0,
        totalPoolSymbols=len(cols_cov),
        hasFallback=True,
    )
    flags.add("static_industry_fallback")
    if int(cfg.get("minListDays") or 0) > 0:
        for j_s, s_sym in enumerate(symbols):
            if col_has_bar[j_s] != 0 and s_sym in pool and not pre_meta.get(s_sym, {}).get("list_date"):
                flags.add("first_bar_list_date_proxy")
                break

    bundle = _get_fabric_class_bundle(fabric, resolved_id, universe)
    cutoff = end[:10]
    need_cutoff = fabric.max_trade_date is not None and cutoff < fabric.max_trade_date

    def _make_class_builder(t_cap: int):
        def _build_onto(target_panel: MarketPanel) -> None:
            vocab_arr = bundle["vocab_arr"]
            sec_vocab = bundle["sec_vocab"]
            vocab_map = bundle["vocab_map"]
            sec_label_of_vocab = bundle["sec_label_of_vocab"]
            fwl_of_vocab = bundle["fwl_of_vocab"]
            num_fwl = bundle["num_fwl"]

            if np.all(valid_mask):
                base_sec_id = bundle["base_sec_all"][col_idx]
                base_ind_id = bundle["base_ind_all"][col_idx]
            else:
                base_sec_id = np.ones(n_syms, dtype=np.int32)
                base_ind_id = np.zeros(n_syms, dtype=np.int32)
                base_sec_id[valid_mask] = bundle["base_sec_all"][valid_cols]
                base_ind_id[valid_mask] = bundle["base_ind_all"][valid_cols]
                extra_vocab: list[Any] | None = None
                for j_m in np.flatnonzero(~valid_mask).tolist():
                    fb_m = pre_meta.get(symbols[j_m]) or {}
                    lbl_m = sector_label(fb_m)
                    ind_m = fb_m.get("industry") or (lbl_m if lbl_m != "Unknown" else None)
                    for cand_s in (lbl_m, ind_m):
                        if cand_s is not None and str(cand_s) not in vocab_map:
                            if extra_vocab is None:
                                extra_vocab = list(bundle["vocab_list"])
                                vocab_map = dict(vocab_map)
                            vocab_map[str(cand_s)] = len(extra_vocab)
                            extra_vocab.append(str(cand_s))
                    base_sec_id[j_m] = vocab_map.get(lbl_m, 1)
                    base_ind_id[j_m] = vocab_map.get(str(ind_m), 0) if ind_m is not None else 0
                if extra_vocab is not None:
                    vocab_arr = np.asarray(extra_vocab, dtype=object)
                    sec_vocab = [str(x) for x in extra_vocab[1:]]
                    v_len_e = len(extra_vocab)
                    sec_label_of_vocab = np.ones(v_len_e, dtype=np.int32)
                    fwl_of_vocab = np.full(v_len_e, -1, dtype=np.int32)
                    num_fwl = 0
                    for iv_e, vit_e in enumerate(extra_vocab):
                        if iv_e >= 2 and vit_e is not None:
                            sec_label_of_vocab[iv_e] = vocab_map.get(sector_label({"industry": vit_e}), 1)
                        if vit_e is not None and vit_e not in ("", "Unknown", "未知", -1):
                            fwl_of_vocab[iv_e] = num_fwl
                            num_fwl += 1

            eff_dates = dates[:t_cap]
            eff_hi = (r0 + t_cap) if is_contiguous_dates else bisect_right(fabric.dates, eff_dates[-1][:10]) if eff_dates else r0
            eff_cutoff = eff_dates[-1][:10] if (eff_dates and t_cap < t_out) else cutoff
            eff_need_cutoff = fabric.max_trade_date is not None and eff_cutoff < fabric.max_trade_date

            tl_by_sym = bundle["tl_by_sym"]
            tl_offsets = np.zeros(n_syms + 1, dtype=np.int32)
            tl_first_l: list[int] = []
            tl_stop_l: list[int] = []
            tl_sec_l: list[int] = []
            tl_ind_l: list[int] = []
            if tl_by_sym:
                cur_off = 0
                for j_s, s_sym in enumerate(symbols):
                    ch_enc = tl_by_sym.get(s_sym)
                    if ch_enc:
                        ch_vis = [it for it in ch_enc if it[0] <= eff_cutoff] if eff_need_cutoff else ch_enc
                        if ch_vis:
                            m_ch = len(ch_vis)
                            if is_contiguous_dates:
                                bounds = [max(0, min(t_cap, it[1] - r0)) for it in ch_vis]
                            else:
                                bounds = [bisect_left(eff_dates, it[0]) for it in ch_vis]
                            for k_c in range(m_ch):
                                tl_first_l.append(bounds[k_c])
                                tl_stop_l.append(bounds[k_c + 1] if (k_c + 1) < m_ch else t_cap)
                                tl_sec_l.append(ch_vis[k_c][2])
                                tl_ind_l.append(ch_vis[k_c][3])
                            cur_off += m_ch
                    tl_offsets[j_s + 1] = cur_off

            val_ind_mat: np.ndarray | None = None
            if not getattr(fabric, "sector_timeline_empty", False) and len(fabric.val_industry_rows) > 0:
                k0 = int(np.searchsorted(fabric.val_industry_rows, r0, side="left"))
                k1 = int(np.searchsorted(fabric.val_industry_rows, eff_hi, side="left"))
                if k0 < k1:
                    fab_to_sub = np.full(len(fabric.symbols), -1, dtype=np.int32)
                    v_pos = np.flatnonzero(valid_mask)
                    fab_to_sub[valid_cols] = v_pos.astype(np.int32)
                    raw_r = fabric.val_industry_rows[k0:k1] - r0
                    dst_r_v = raw_r if is_contiguous_dates else src_to_dst_row[raw_r]
                    dst_c_v = fab_to_sub[fabric.val_industry_cols[k0:k1]]
                    keep_v = (dst_r_v >= 0) & (dst_r_v < t_cap) & (dst_c_v >= 0)
                    if np.any(keep_v):
                        val_ind_mat = np.zeros((t_cap, n_syms), dtype=np.int32)
                        val_ind_mat[dst_r_v[keep_v], dst_c_v[keep_v]] = bundle["val_code_remap"][
                            fabric.val_industry_codes[k0:k1][keep_v]
                        ]

            class_ids = accel_build_classification_ids(
                t_cap,
                base_sec_id,
                base_ind_id,
                tl_offsets,
                np.asarray(tl_first_l, dtype=np.int32),
                np.asarray(tl_stop_l, dtype=np.int32),
                np.asarray(tl_sec_l, dtype=np.int32),
                np.asarray(tl_ind_l, dtype=np.int32),
                val_ind_mat,
                sec_label_of_vocab,
                fwl_of_vocab,
            )
            if class_ids is not None:
                sec_ids, ind_ids, pre_sec_ids, fwl_ind_ids = class_ids
                target_panel._attach_lazy_classifications(
                    vocab_arr, sec_ids, ind_ids, pre_sec_ids, sec_vocab, fwl_ind_ids, num_fwl
                )
            else:
                val_ind_obj = fabric.slice_val_industry_panel(r0, eff_hi, symbols)
                if val_ind_obj is not None:
                    q_mask = np.equal(val_ind_obj, "?")
                    if np.any(q_mask):
                        val_ind_obj = val_ind_obj.copy()
                        val_ind_obj[q_mask] = None
                    if not is_contiguous_dates:
                        mapped_ind = np.full((t_cap, n_syms), None, dtype=object)
                        valid_k = (src_to_dst_row[: len(val_ind_obj)] >= 0) & (src_to_dst_row[: len(val_ind_obj)] < t_cap)
                        mapped_ind[src_to_dst_row[: len(val_ind_obj)][valid_k]] = val_ind_obj[valid_k]
                        val_ind_obj = mapped_ind
                sector_tl = fabric.get_sector_timeline(symbols, universe_id=universe, end_date=eff_cutoff)
                e_sec, e_ind = _classification_panels(
                    eff_dates, symbols, pre_meta, val_ind_obj, sector_tl, None, None, None
                )
                target_panel.__dict__["sector_panel"] = e_sec
                target_panel.__dict__["industry_panel"] = e_ind
                target_panel.__dict__["pit_industries"] = e_ind

        _build_onto._slice_factory = _make_class_builder  # type: ignore[attr-defined]
        _build_onto._t_cap = t_cap  # type: ignore[attr-defined]
        return _build_onto

    # Fast shallow-cloned metadata dictionary with strictly causal cutoff patching (<1.5ms)
    full_merged_meta = bundle["full_merged_meta"]
    meta: dict[str, dict[str, Any]] = {
        s: dict(full_merged_meta[s]) if s in full_merged_meta else {} for s in symbols
    }
    if need_cutoff:
        max_act_map = getattr(fabric, "max_action_date_by_sym", None) or {}
        max_tl_map = bundle["max_tl_date_by_sym"]
        full_tl_map = bundle["full_tl_map"]
        for s in symbols:
            if max_act_map.get(s, "") > cutoff or max_tl_map.get(s, "") > cutoff:
                d_m = dict(pre_meta.get(s) or {})
                ch_m = full_tl_map.get(s)
                if ch_m:
                    vis_m = [it for it in ch_m if it[0] <= cutoff]
                    if vis_m:
                        d_m.update(vis_m[-1][1])
                if s in actions:
                    d_m["actions"] = actions[s]
                meta[s] = d_m

    if for_screen:
        for sym_b, basis_b in fabric.close_price_basis_on(end, symbols).items():
            if sym_b in meta:
                meta[sym_b]["closePriceBasis"] = basis_b

    if capture:
        report(7, "生成可复现输入数据快照")
        from ..storage import snapshot_store as _snap_mod
        from ..storage.snapshot_store import literal, make_scope

        scope = make_scope(
            dict(cfg, market=market, universeId=universe),
            symbols,
            benchmark,
            defensive,
            data_start,
            start,
            end,
            {options["freq"]: symbols},
            True,
            include_pit,
        )
        scope["poolSymbols"] = sorted(pool)
        scope.update(pool_info, resolvedUniverseId=resolved_id)
        if roster and roster[0] != pool:
            scope["constituentSymbols"] = sorted(roster[0])
        if membership_mode == "dated_snapshots":
            scope["constituentSnapshotDates"] = sorted({since for _, since, _ in periods})
        _should_exp = getattr(_snap_mod, "should_use_exploratory_snapshot", None)
        if _should_exp is not None and _should_exp(cfg):
            capture(None, scope)
        else:
            market_db = resolve_duckdb_path(data_dir, create_dir=False)
            fdb = market_db.with_name("fundamentals.duckdb")
            paths = [market_db, fdb] if fdb.is_file() else [market_db]
            with ExitStack() as cap_stack:
                locked = cap_stack.enter_context(acquire_db_locks(paths))
                cap_store = cap_stack.enter_context(DuckDBStore(data_dir, read_only=True))
                if locked and fdb in paths:
                    from ..storage.market_fabric import _attach_fdb_if_exists
                    _attach_fdb_if_exists(cap_store.conn, fdb)
                cap_stack.enter_context(cap_store.transaction())
                capture(cap_store.conn, scope)

    investable = np.array([s in pool and s not in CN_INDEX_CODES for s in symbols], dtype=bool)
    membership: np.ndarray | None = None
    membership_start: str | None = None
    if membership_mode:
        um_entry = (getattr(fabric, "universe_membership_cache", None) or {}).get(universe)
        um_mask = um_entry.get("mask") if um_entry is not None else None
        if (
            um_entry is not None
            and um_entry.get("resolved_id") == resolved_id
            and um_entry.get("membership_mode") == membership_mode
        ):
            membership_start = um_entry.get("first_snapshot_date") if periods else None
            if um_mask is not None and is_contiguous_dates:
                if np.all(valid_mask):
                    membership = np.ascontiguousarray(um_mask[r0:hi][:, col_idx])
                else:
                    safe_c = np.where(valid_mask, col_idx, 0)
                    membership = np.ascontiguousarray(um_mask[r0:hi][:, safe_c])
                    membership[:, ~valid_mask] = False
        if membership is None:
            if membership_start is None and periods:
                membership_start = min((row[1] for row in periods), default=None)
            date_index = pd.Index(dates)
            symbol_index = {s: j for j, s in enumerate(symbols)}
            membership = np.zeros((t_out, n_syms), dtype=bool)
            for symbol, since, until in periods:
                if symbol in symbol_index:
                    first = date_index.searchsorted(since)
                    stop = date_index.searchsorted(until) if until else t_out
                    membership[first:stop, symbol_index[symbol]] = True

    panel = MarketPanel(
        dates,
        symbols,
        market,
        fields,
        meta,
        investable,
        benchmark,
        defensive,
        universe,
        attached,
        tuple(fabric.sources),
        None,
        membership,
        membership_mode,
        membership_start,
        tuple(valuation_only_dates),
        sector_panel=None,
        pit_industries=None,
        industry_pit_coverage=coverage,
        data_quality_flags=tuple(quality_flag(code, coverage) for code in sorted(flags)),
        data_dir=str(data_dir),
        adjust=adjust_mode,
    )
    panel._set_lazy_class_builder(_make_class_builder(t_out))
    return panel


def _load_market_panel(data_dir, cfg, *, include_pit=True, snapshot_store=None, capture=None, for_screen=False,
                       progress_cb=None):
    """Load panel data after the calling research or formal backtest entry point has checked its window."""
    def report(pct, stage):
        if progress_cb is not None:
            progress_cb(pct, stage)
    if cfg.get("adjust", "hfq") not in {"qfq", "hfq", "none"}:
        raise ValueError("adjust must be qfq, hfq or none")
    options = _panel_scope_options(cfg)
    universe, market = options["universe_id"], options["market"]
    start, end, freq = options["start_date"], options["end_date"], options["freq"]
    benchmark, defensive = options["benchmark"], options["defensive"]
    data_start = panel_warm_start(start, cfg)
    flags = set()
    adjust_mode = cfg.get("adjust", "hfq")

    # Acquire immutable MarketFabric snapshot BEFORE entering DB locks (zero lock nesting!)
    fabric = None
    if snapshot_store is None and freq == "1d":
        market_db_pre = resolve_duckdb_path(data_dir, create_dir=False)
        if not market_db_pre.is_file():
            raise ValueError("No local daily bars for the requested market or universe")
        import os as _os
        if _os.environ.get("SRW_DISABLE_MARKET_FABRIC") != "1" and not (for_screen and cfg.get("freezeLedger")):
            try:
                from ..storage.market_fabric import get_market_fabric
                fabric = get_market_fabric(data_dir, market=market, auto_load=True)
            except DuckDBLockTimeoutError:
                raise
            except Exception as exc:
                logger.warning("MarketFabric load failed for %s (%s); falling back to DuckDB: %s", data_dir, market, exc)
                fabric = None
        if fabric is not None:
            fast_panel = _try_load_panel_from_fabric(
                data_dir,
                cfg,
                options,
                fabric,
                include_pit=include_pit,
                capture=capture,
                for_screen=for_screen,
                report=report,
            )
            if fast_panel is not None:
                return fast_panel

    with ExitStack() as stack:
        if snapshot_store is not None:
            store = snapshot_store
            if include_pit and not store.scope["includePit"]:
                from ..storage.snapshot_store import UncoveredDependencyError
                raise UncoveredDependencyError("fundamentals", detail="快照未采集 PIT 财报")
            attached = store.attached
        else:
            market_db = resolve_duckdb_path(data_dir, create_dir=False)
            if not market_db.is_file():
                raise ValueError("No local daily bars for the requested market or universe")
            fdb = market_db.with_name("fundamentals.duckdb")
            paths = [market_db, fdb] if fdb.is_file() else [market_db]
            locked = stack.enter_context(acquire_db_locks(paths))
            store = stack.enter_context(DuckDBStore(data_dir, read_only=True))
            attached = bool(locked and fdb in paths)
            if attached:
                from ..storage.market_fabric import _attach_fdb_if_exists
                _attach_fdb_if_exists(store.conn, fdb)
        stack.enter_context(store.transaction())
        named = universe not in NON_NAMED_UNIVERSES
        roster = _constituent_roster(store, universe, market, start, end) if named else None
        resolved_id = roster[2] if roster else universe
        periods = roster[3] if roster else []
        membership_mode = ({"historical_snapshots": "dated_snapshots", "historical_intervals": "historical_intervals"}
                           .get(roster[1]) if roster else None)
        members = store.query_universe_members(resolved_id, market)
        member_meta = {row["symbol"]: row for row in members.where(members.notna(), None).to_dict("records")}
        # A prefix keeps the frozen matrix axes; membership masks still come only from visible rows.
        if snapshot_store is not None and snapshot_store.cutoff and "actualSymbols" in snapshot_store.scope:
            pool = set(snapshot_store.scope["actualSymbols"])
        else:
            if for_screen:
                options.update(benchmark=None, defensive=None)
            pool_info = resolve_and_validate_universe_scope(store, **options, _roster=roster)
            pool = set(pool_info["actualSymbols"])
        enforce_symbol_quota(cfg, pool)
        symbols = sorted(pool | {s for s in (benchmark, defensive) if s})
        actions = (
            fabric.slice_actions(symbols, end)
            if (fabric is not None and hasattr(fabric, "slice_actions"))
            else store.query_security_actions(symbols, end)
        )
        meta = store.query_security_meta(symbols)
        sector_timeline = (
            {}
            if (fabric is not None and getattr(fabric, "sector_timeline_empty", False))
            else store.query_symbol_sector_timeline(
                symbols, market=market, universe_id=universe, end_date=end, include_history=False
            )
        )
        for symbol in symbols:
            raw_m = meta.get(symbol)
            if raw_m:
                combined = {k: v for k, v in raw_m.items() if v is not None and v == v}
            else:
                combined = {}
            mem_m = member_meta.get(symbol)
            if mem_m:
                for k, v in mem_m.items():
                    if k not in ("sector", "industry") and v is not None and v == v:
                        combined[k] = v
            meta[symbol] = combined

        inv_act = getattr(fabric, "invalid_action_symbols", frozenset()) if fabric is not None else frozenset()
        can_use_fabric = (
            fabric is not None
            and bool(pool)
            and fabric.covers_range(data_start, end)
            and not (inv_act and any(s in inv_act for s in symbols))
            and (adjust_mode != "qfq" or (fabric.max_trade_date is not None and end >= fabric.max_trade_date))
            and not (
                adjust_mode != "none"
                and fabric.affine_symbols
                and fabric.max_trade_date is not None
                and end < fabric.max_trade_date
                and any(s in fabric.affine_symbols for s in symbols)
            )
        )

        if can_use_fabric:
            report(5, f"从常驻张量底座切片加载（{len(symbols)} 只标的）")
            req_fields = [
                "open", "high", "low", "close", "pre_close", "volume", "amount",
                "turnover_pct", "is_suspended", "up_limit", "down_limit",
                "share_factor", "execution_unavailable",
                *VALUATION,
            ]
            sliced = fabric.slice_arrays(
                symbols,
                start_date=data_start,
                end_date=end,
                adjust=adjust_mode,
                fields=tuple(req_fields),
            )
            sub_dates = sliced["dates"]
            sf = sliced["fields"]
            close_m = sf.get("close")
            if not sub_dates or close_m is None or not np.isfinite(close_m).any() or not pool:
                raise ValueError("No local daily bars for the requested market or universe")
            # Trim leading dates before the first bar observed across requested symbols
            row_has_bar = np.isfinite(close_m).any(axis=1)
            first_bar_pos = int(np.argmax(row_has_bar))
            first_bar_date = sub_dates[first_bar_pos]
            bar_dates_set = {sub_dates[k] for k in np.flatnonzero(row_has_bar)}
            date_rows = store.conn.execute(
                "SELECT trade_date::VARCHAR FROM trade_calendar WHERE market = ? AND is_open "
                "AND trade_date BETWEEN ? AND ?", [market, first_bar_date, end],
            ).fetchall()
            dates = sorted(bar_dates_set | {row[0] for row in date_rows})
            valuation_only_dates = accounting_tail_dates(dates, meta, actions, start, end)
            dates.extend(valuation_only_dates)

            wanted_cols = (
                "open", "high", "low", "close", "pre_close", "volume", "amount", "turnover_pct",
                "is_suspended", "up_limit", "down_limit",
                "signal_open", "signal_close", "signal_high", "signal_low", "share_factor", "execution_unavailable",
            )
            all_wanted = (*wanted_cols, *VALUATION)
            _keep_native = frozenset(("volume", "amount", "turnover_pct", "pe_ttm", "pb_mrq", "ps_ttm", "pcf_ttm", "total_cap", "float_cap"))
            if dates == sub_dates[first_bar_pos:]:
                fields = {}
                for c in all_wanted:
                    arr = sf[c][first_bar_pos:]
                    if c in _keep_native and arr.flags.c_contiguous:
                        fields[c] = arr
                    elif arr.dtype == np.float64 and arr.flags.c_contiguous:
                        fields[c] = arr
                    else:
                        fields[c] = np.ascontiguousarray(arr, dtype=np.float64)
            else:
                src_idx = pd.Index(dates).get_indexer(sub_dates[first_bar_pos:])
                valid_si = src_idx >= 0
                dst_rows = src_idx[valid_si]
                src_rows = np.flatnonzero(valid_si) + first_bar_pos
                fields = {}
                for c in all_wanted:
                    dt_out = sf[c].dtype if (c in _keep_native and np.issubdtype(sf[c].dtype, np.floating)) else np.float64
                    mat = np.full((len(dates), len(symbols)), np.nan, dtype=dt_out)
                    mat[dst_rows] = sf[c][src_rows].astype(dt_out, copy=False)
                    fields[c] = mat
            fabric_valuation = {v: fields.pop(v) for v in VALUATION}
            bar_sources = tuple(fabric.sources)
            syms_with_bars = {symbols[j] for j in np.flatnonzero(np.isfinite(close_m).any(axis=0))}
            bars_stub = pd.DataFrame({"market": [market], "trade_date": [""], "symbol": [""]})
        else:
            fabric_valuation = None
            bars = (store.query_daily_bars(symbols, data_start, end) if freq == "1d" else
                    store.query_minute_bars(symbols, freq, data_start, (snapshot_store.end_time if snapshot_store else None)
                                            or end + " 23:59:59.999999", trading_sessions_only=True))
            if freq != "1d":
                bars["trade_date"] = bars.bar_time.str[:10]
            bars = bars[bars["market"] == market] if not bars.empty else bars
            if bars.empty or not pool:
                raise ValueError("No local daily bars for the requested market or universe")
            dates = sorted(bars["trade_date" if freq == "1d" else "bar_time"].unique())
            date_rows = store.conn.execute(
                "SELECT trade_date::VARCHAR FROM trade_calendar WHERE market = ? AND is_open "
                "AND trade_date BETWEEN ? AND ?", [market, dates[0], end],
            ).fetchall()
            if freq == "1d":
                dates = sorted(set(dates) | {row[0] for row in date_rows})
            if for_screen:
                for row in bars.loc[bars.trade_date == end, ["symbol", "source"]].itertuples():
                    meta[row.symbol]["closePriceBasis"] = close_price_basis(row.source, row.symbol)
            valuation_only_dates = accounting_tail_dates(dates, meta, actions, start, end)
            dates.extend(valuation_only_dates)
            columns = ("open", "high", "low", "close", "pre_close", "volume", "amount", "turnover_pct",
                       "is_suspended", "up_limit", "down_limit")
            fields = _scatter(bars, columns, dates, symbols)
            report(5, f"计算复权价格与股本因子（{len(symbols)} 只标的）")
            factors = store.query_adjust_factors(symbols)
            if adjust_mode == "qfq" and not factors.empty and "factor_mode" in factors:
                td_s = factors["trade_date"].astype(str).str[:10]
                end_s = end[:10]
                trunc_aff_syms = set(factors.loc[(td_s > end_s) & factors["factor_mode"].notna(), "symbol"])
                factors = factors[td_s <= end_s]
                if trunc_aff_syms:
                    has_hfq_syms = set(
                        factors.loc[
                            factors["symbol"].isin(trunc_aff_syms) & (factors["factor_mode"] == "hfq"),
                            "symbol",
                        ]
                    )
                    if has_hfq_syms:
                        factors = factors[~(factors["symbol"].isin(has_hfq_syms) & (factors["factor_mode"] == "qfq"))]
            else:
                factors = factors[factors.trade_date.astype(str).str[:10] <= end]
            prepared = prepare_price_bases(bars, factors, adjust_mode, actions)
            fields.update(_scatter(prepared, ("signal_open", "signal_close", "signal_high", "signal_low", "share_factor", "execution_unavailable"), dates, symbols))
            bar_sources = tuple(sorted(bars["source"].dropna().unique()))
            syms_with_bars = set(bars.symbol)
            bars_stub = bars

        # Daily disclosure/valuation is known only after that session closes.
        report(6, "加载估值、行业分类与披露时点数据")
        sessions = sorted(set(d[:10] for d in dates))
        if fabric_valuation is not None:
            valuation = fabric_valuation
            industry = None
            sess_idx = pd.Index(sessions)
            sym_idx = pd.Index(symbols)
            if attached and store.has_table("daily_valuation", "fdb"):
                v_cols = ", ".join(f"any_value({field} ORDER BY source_name) AS {field}" for field in (*VALUATION, "industry"))
                ext_df = store.conn.execute(
                    f"""SELECT symbol, trade_date, {v_cols} FROM fdb.daily_valuation
                        WHERE market = ? AND trade_date BETWEEN ? AND ? AND symbol IN (SELECT unnest(?::VARCHAR[]))
                        GROUP BY symbol, trade_date""", [market, sessions[0], sessions[-1], symbols],
                ).fetchdf()
                if not ext_df.empty:
                    right = _scatter(ext_df, VALUATION, sessions, symbols)
                    for field in VALUATION:
                        if field == "is_st":
                            # Only overlay fdb is_st where local has no row or already ST
                            ext_st = right["is_st"]
                            if np.any(ext_st == 1.0):
                                st_syms = sorted({symbols[j] for j in np.flatnonzero(np.any(ext_st == 1.0, axis=0))})
                                loc_st = store.query_daily_valuation(st_syms, sessions[0], sessions[-1])
                                loc_sc = _scatter(loc_st, ("is_st",), sessions, st_syms)["is_st"]
                                for k_s, s_sym in enumerate(st_syms):
                                    j_s = sym_idx.get_loc(s_sym)
                                    valuation["is_st"][:, j_s] = np.where(np.isfinite(loc_sc[:, k_s]), loc_sc[:, k_s], ext_st[:, j_s])
                        else:
                            valuation[field] = np.where(np.isfinite(valuation[field]), valuation[field], right[field])
                    if "industry" in ext_df:
                        known = ext_df["industry"].notna() & ~ext_df["industry"].str.strip().str.upper().isin(["", "UNKNOWN"])
                        if known.any():
                            industry = np.full((len(sessions), len(symbols)), None, dtype=object)
                            er = sess_idx.get_indexer(ext_df.loc[known, "trade_date"].astype(str).str[:10])
                            ec = sym_idx.get_indexer(ext_df.loc[known, "symbol"])
                            ev = (er >= 0) & (ec >= 0)
                            industry[er[ev], ec[ev]] = ext_df.loc[known, "industry"].to_numpy()[ev]
            if not getattr(fabric, "sector_timeline_empty", False) and store.has_table("daily_valuation"):
                ind_raw = store.conn.execute(
                    "SELECT symbol, trade_date::VARCHAR AS td, industry FROM daily_valuation "
                    "WHERE market = ? AND trade_date BETWEEN ? AND ? "
                    "AND industry IS NOT NULL AND upper(trim(industry)) NOT IN ('', 'UNKNOWN')",
                    [market, sessions[0], sessions[-1]],
                ).fetchnumpy()
                if len(ind_raw["symbol"]) > 0:
                    ir = sess_idx.get_indexer(ind_raw["td"])
                    ic = sym_idx.get_indexer(ind_raw["symbol"])
                    iv = (ir >= 0) & (ic >= 0)
                    if iv.any():
                        if industry is None:
                            industry = np.full((len(sessions), len(symbols)), None, dtype=object)
                        industry[ir[iv], ic[iv]] = ind_raw["industry"][iv]
        else:
            valuation, industry = _valuation_panels(store, bars_stub, sessions, symbols, attached)
        if not membership_mode:
            flags.add("static_constituent_snapshot")
        taxonomy, level = cfg.get("industryTaxonomy", "sw"), int(cfg.get("industryLevel", 1))
        if can_use_fabric and not getattr(fabric, "has_pit_industry_table", True):
            pit, covered = None, None
            pool_no_idx = pool - set(CN_INDEX_CODES)
            cols_cov = [symbols[j] for j in range(len(symbols)) if symbols[j] in pool_no_idx]
            rows_cov = sum(1 for day in sessions if start <= day[:10] <= end) or len(sessions)
            tot_cells = rows_cov * len(cols_cov)
            coverage = dict(
                taxonomy=taxonomy,
                level=level,
                totalCells=tot_cells,
                pitCoveredCells=0,
                fallbackCells=tot_cells,
                pitCoverageRatio=0.0,
                pitCoveredSymbols=0,
                fallbackSymbols=cols_cov if tot_cells > 0 else [],
                fallbackSymbolCount=len(cols_cov) if tot_cells > 0 else 0,
                totalPoolSymbols=len(cols_cov),
                hasFallback=True,
            )
        else:
            pit, covered = resolve_pit_industry_matrix(store, sessions, symbols, taxonomy=taxonomy, level=level)
            coverage = industry_coverage(covered, sessions, symbols, pool - set(CN_INDEX_CODES), start, end, taxonomy, level)
        if coverage["hasFallback"]:
            flags.add("static_industry_fallback")
        if int(cfg.get("minListDays") or 0) > 0 and any(not meta[s].get("list_date") for s in syms_with_bars & pool):
            flags.add("first_bar_list_date_proxy")
        if include_pit:
            valuation.update(_pit_panels(store, sessions, symbols, market, attached, flags))
        bar_sessions = None
        if freq != "1d":
            bar_sessions = np.searchsorted(sessions, [d[:10] for d in dates])
            prior = bar_sessions - 1
            valuation = {k: np.where(prior[:, None] >= 0, v[prior], np.nan) for k, v in valuation.items()}
        sectors, industry = _classification_panels(sessions, symbols, meta, industry, sector_timeline,
                                                   pit, covered, bar_sessions)
        if freq == "1d":
            for symbol, changes in sector_timeline.items():
                meta[symbol].update(changes[-1][1])
        fields.update(valuation)
        if capture:
            report(7, "生成可复现输入数据快照")
            from ..storage.snapshot_store import make_scope
            scope = make_scope(dict(cfg, market=market, universeId=universe), symbols, benchmark, defensive,
                               data_start, start, end, {freq: symbols}, True, include_pit)
            scope["poolSymbols"] = sorted(pool)
            scope.update(pool_info, resolvedUniverseId=resolved_id)
            if roster and roster[0] != pool:
                scope["constituentSymbols"] = sorted(roster[0])
            if membership_mode == "dated_snapshots":
                scope["constituentSnapshotDates"] = sorted({since for _, since, _ in periods})
            capture(store.conn, scope)
        for symbol, events in actions.items():
            meta[symbol]["actions"] = events
    investable = np.array([s in pool and s not in CN_INDEX_CODES for s in symbols], dtype=bool)
    membership = None
    if membership_mode:
        date_index = pd.Index(dates)
        symbol_index = {s: j for j, s in enumerate(symbols)}
        membership = np.zeros((len(dates), len(symbols)), dtype=bool)
        for symbol, since, until in periods:
            if symbol in symbol_index:
                first = date_index.searchsorted(since)
                stop = date_index.searchsorted(until) if until else len(dates)
                membership[first:stop, symbol_index[symbol]] = True
    return MarketPanel(dates, symbols, market, fields, meta, investable, benchmark, defensive, universe,
                       attached, bar_sources, industry, membership,
                       membership_mode, min((row[1] for row in periods), default=None), tuple(valuation_only_dates),
                       sector_panel=sectors, pit_industries=industry, industry_pit_coverage=coverage,
                       data_quality_flags=tuple(quality_flag(code, coverage) for code in sorted(flags)),
                       data_dir=str(data_dir), adjust=adjust_mode)


def quality_flag(code, coverage=None):
    if code == "static_industry_fallback" and coverage is not None:
        return dict(code=code, severity="warning", source="industry_membership_history", **coverage,
                    message=f"历史行业覆盖 {coverage['pitCoverageRatio']:.2%}，{coverage['fallbackSymbolCount']} 只标的存在回落，"
                            f"共 {coverage['fallbackCells']} 个交易日与标的组合使用备用分类。")
    messages = {"static_constituent_snapshot": "使用静态成分，历史样本存在幸存者偏差。",
                "annual_report_120d_proxy": "缺少实际披露日的年报按年结后 120 天生效。",
                "static_industry_fallback": "部分证券缺少区间起点的历史行业分类。",
                "first_bar_list_date_proxy": "缺少上市日期，以本地首根行情估计上市时长。"}
    return dict(code=code, severity="warning", message=messages[code], source="factor_engine")


def safe_divide(num, den):
    num, den = np.broadcast_arrays(np.asarray(num, dtype=float), np.asarray(den, dtype=float))
    with np.errstate(over="ignore", invalid="ignore"):
        return np.divide(num, den, out=np.full(num.shape, np.nan),
                         where=np.isfinite(num) & np.isfinite(den) & (den != 0))


def lag(mat, n=1):
    result = np.full_like(mat, np.nan, dtype=float)
    if n == 0:
        return mat.copy()
    if n < len(mat):
        result[n:] = mat[:-n]
    return result


def rolling(mat, window, operation="mean"):
    from .accelerator import accel_rolling_2d

    mat = np.asarray(mat, dtype=float)
    output = np.full_like(mat, np.nan)
    if window < 1 or operation not in ("mean", "max", "std"):
        raise ValueError("Invalid rolling operation or window")
    if len(mat) < window:
        return output
    if mat.ndim == 2:
        accelerated = accel_rolling_2d(mat, int(window), operation)
        if accelerated is not None:
            return accelerated
    if operation == "max":
        windows = np.lib.stride_tricks.sliding_window_view(mat, window, axis=0)
        output[window - 1:] = windows.max(axis=-1)
        return output

    def sums(values):
        cumulative = np.concatenate((np.zeros_like(values[:1]), np.cumsum(values, axis=0)))
        return cumulative[window:] - cumulative[:-window]

    finite = np.isfinite(mat)
    clean = np.where(finite, mat, 0)
    mean = sums(clean) / window
    valid = sums(finite) == window
    if operation == "std":
        if window < 2:
            return output
        centered = np.maximum(0, sums(clean ** 2) / window - mean ** 2)
        mean = np.sqrt(centered * window / (window - 1))
    output[window - 1:] = np.where(valid, mean, np.nan)
    return output


def _rsi(returns, window):
    from .accelerator import accel_rsi_panel

    gain = np.maximum(returns, 0)
    loss = np.maximum(-returns, 0)
    seeds_gain, seeds_loss = rolling(gain, window), rolling(loss, window)
    accelerated = accel_rsi_panel(returns, seeds_gain, seeds_loss, window)
    if accelerated is not None:
        return accelerated
    out = np.full_like(returns, np.nan)
    prev_gain = prev_loss = out[0].copy()
    for i in range(window, len(out)):
        prev_gain = np.where(np.isfinite(prev_gain), (prev_gain * (window - 1) + gain[i]) / window, seeds_gain[i])
        prev_loss = np.where(np.isfinite(prev_loss), (prev_loss * (window - 1) + loss[i]) / window, seeds_loss[i])
        total = prev_gain + prev_loss
        out[i] = np.where(total == 0, 50, safe_divide(prev_gain * 100, total))
    return out


def compute_factor_panels(panel, factor_ids=None, *, kronos_config=None):
    explicit = factor_ids is not None
    wanted = set(DIRECTIONS if factor_ids is None else factor_ids)
    unknown = wanted - DIRECTIONS.keys()
    if unknown:
        raise ValueError(f"Unknown factors: {', '.join(sorted(unknown))}")
    from .accelerator import accel_pct_change_lag_2d

    p = panel.fields
    c = p.get("signal_close", p["close"])
    h = p.get("signal_high", p["high"]) if ({"breakout_20d", "breakout_60d", "atr_pct_14"} & wanted) else None
    low = p.get("signal_low", p["low"]) if ("atr_pct_14" in wanted) else None
    out = {fid: p.get(fid, np.full(panel.shape, np.nan)) for fid in PIT if fid in wanted}
    if {"ma_bull_score", "bias_5d", "bias_20d", "bollinger_z_20d"} & wanted:
        ma5, ma20 = rolling(c, 5), rolling(c, 20)
        if "ma_bull_score" in wanted:
            ma60 = rolling(c, 60)
            out["ma_bull_score"] = np.where(np.isfinite(c + ma5 + ma20 + ma60),
                ((c > ma5).astype(float) + (ma5 > ma20) + (ma20 > ma60)) / 3, np.nan)
        if "bias_5d" in wanted:
            acc_b5 = accel_pct_change_lag_2d(c, ma5, 0, 0)
            out["bias_5d"] = acc_b5 if acc_b5 is not None else (safe_divide(c, ma5) - 1) * 100
        if "bias_20d" in wanted:
            acc_b20 = accel_pct_change_lag_2d(c, ma20, 0, 0)
            out["bias_20d"] = acc_b20 if acc_b20 is not None else (safe_divide(c, ma20) - 1) * 100
        if "bollinger_z_20d" in wanted:
            out["bollinger_z_20d"] = safe_divide(c - ma20, rolling(c, 20, "std"))
    for n in (5, 20, 60, 120):
        key = f"mom_{n}d"
        if key in wanted:
            acc_m = accel_pct_change_lag_2d(c, c, 0, n)
            out[key] = acc_m if acc_m is not None else (safe_divide(c, lag(c, n)) - 1) * 100
    if "mom_12_1" in wanted:
        acc_12_1 = accel_pct_change_lag_2d(c, c, 21, 252)
        out["mom_12_1"] = acc_12_1 if acc_12_1 is not None else (safe_divide(lag(c, 21), lag(c, 252)) - 1) * 100
    if "rev_5d" in wanted:
        acc_r5 = accel_pct_change_lag_2d(c, c, 0, 5, invert=True)
        out["rev_5d"] = acc_r5 if acc_r5 is not None else (1 - safe_divide(c, lag(c, 5))) * 100
    for n in (20, 60):
        key = f"breakout_{n}d"
        if key in wanted:
            assert h is not None
            h_max = rolling(h, n, "max")
            acc_br = accel_pct_change_lag_2d(c, h_max, 0, 1)
            out[key] = acc_br if acc_br is not None else (safe_divide(c, lag(h_max)) - 1) * 100
    need_prev = bool({"rsi_14", "vol_20d", "vol_60d", "atr_pct_14", "amihud_illiq_20d"} & wanted)
    need_returns = bool({"vol_20d", "vol_60d", "amihud_illiq_20d"} & wanted)
    prev = lag(c) if need_prev else None
    returns = (safe_divide(c, prev) - 1) if need_returns else None
    if "rsi_14" in wanted:
        assert prev is not None
        out["rsi_14"] = _rsi(c - prev, 14)
    for n in (20, 60):
        key = f"vol_{n}d"
        if key in wanted:
            assert returns is not None
            out[key] = rolling(returns, n, "std") * np.sqrt(252) * 100
    if "atr_pct_14" in wanted:
        assert h is not None and low is not None and prev is not None
        true_range = np.fmax(h - low, np.maximum(abs(h - prev), abs(low - prev)))
        out["atr_pct_14"] = safe_divide(rolling(true_range, 14), c) * 100
    if "turnover_20d" in wanted:
        out["turnover_20d"] = rolling(p["turnover_pct"], 20)
    if "log_amount_20d" in wanted:
        amount = rolling(p["amount"], 20)
        out["log_amount_20d"] = np.log(np.where(amount > 0, amount, np.nan))
    if "volume_ratio_20d" in wanted:
        out["volume_ratio_20d"] = safe_divide(p["volume"], lag(rolling(p["volume"], 20)))
    if "amihud_illiq_20d" in wanted:
        out["amihud_illiq_20d"] = rolling(safe_divide(abs(returns), p["amount"]), 20)
    for key, field in (("ep_ttm", "pe_ttm"), ("bp_mrq", "pb_mrq"), ("sp_ttm", "ps_ttm"), ("cfp_ttm", "pcf_ttm")):
        if key in wanted:
            vals = p.get(field, np.full(panel.shape, np.nan))
            out[key] = safe_divide(1, np.where(vals > 0, vals, np.nan))
    if "log_mktcap" in wanted:
        cap = p.get("total_cap", np.full(panel.shape, np.nan))
        out["log_mktcap"] = np.log(np.where(cap > 0, cap, np.nan))
    if "kronos_pred_5d" in wanted:
        if "kronos_pred_5d" in p:
            out["kronos_pred_5d"] = np.asarray(p["kronos_pred_5d"], dtype=float)
        elif not explicit and not kronos_config:
            # Default full-catalog scans stay lightweight and offline; explicit selection runs Kronos.
            out["kronos_pred_5d"] = np.full(panel.shape, np.nan, dtype=float)
        else:
            from ..extensions.kronos_signal import compute_kronos_factor_panel, kronos_pretrain_quality_flag

            kcfg = dict(kronos_config or {})
            model_name = str(kcfg.pop("modelName", kcfg.pop("model_name", "kronos-mini")))
            out["kronos_pred_5d"] = compute_kronos_factor_panel(
                panel,
                data_dir=kcfg.pop("data_dir", getattr(panel, "data_dir", None)),
                model_name=model_name,
                lookback=int(kcfg.pop("lookback", 90)),
                pred_len=int(kcfg.pop("predLen", kcfg.pop("pred_len", 5))),
                stride=int(kcfg.pop("stride", 5)),
                auto_download=bool(kcfg.pop("autoDownload", kcfg.pop("auto_download", False))),
                predictor=kcfg.pop("predictor", None),
            )
            if panel.dates:
                kflag = kronos_pretrain_quality_flag(panel.dates[0], panel.dates[-1], model_name=model_name)
                if kflag and not any(f.get("code") == kflag["code"] for f in panel.data_quality_flags):
                    panel.data_quality_flags = (*panel.data_quality_flags, kflag)
    return out


def average_ranks(values):
    """One-based average ranks, including ties, for a finite one-dimensional vector."""
    order = np.argsort(values, kind="stable")
    ordered = values[order]
    starts = np.r_[0, np.flatnonzero(ordered[1:] != ordered[:-1]) + 1] if len(order) else np.array([], dtype=int)
    ends = np.r_[starts[1:], len(order)] if len(starts) else starts
    ranks = np.empty(len(order), dtype=float)
    ranks[order] = np.repeat((starts + 1 + ends) / 2, ends - starts)
    return ranks


def mad_winsorize_panel(mat, n_mad=3.0):
    from .accelerator import accel_mad_winsorize_panel

    if n_mad < 0:
        raise ValueError("n_mad must be nonnegative")
    accelerated = accel_mad_winsorize_panel(mat, float(n_mad))
    if accelerated is not None:
        return accelerated
    mat = np.where(np.isfinite(mat), mat, np.nan)
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        median = np.nanmedian(mat, axis=1, keepdims=True)
        width = n_mad * 1.4826 * np.nanmedian(abs(mat - median), axis=1, keepdims=True)
    return np.clip(mat, median - width, median + width)


def standardize_panel(mat, method="zscore"):
    from .accelerator import accel_standardize_panel

    if method not in {"zscore", "rank"}:
        raise ValueError("standardization must be zscore or rank")
    accelerated = accel_standardize_panel(mat, method)
    if accelerated is not None:
        return accelerated
    mat = np.asarray(mat, dtype=float)
    out = np.full(np.shape(mat), np.nan)
    for i, row in enumerate(mat):
        valid = np.isfinite(row)
        values = row[valid]
        if values.size:
            if method == "rank":
                out[i, valid] = 2 * (average_ranks(values) - 1) / (len(values) - 1) - 1 if len(values) > 1 else 0
            else:
                scale = values.std()
                out[i, valid] = (values - values.mean()) / scale if scale > 1e-12 else 0
    return out


def neutralize_panel(
    mat,
    industry_codes,
    log_mktcap_mat,
    neutralize_industry=True,
    neutralize_size=True,
    *,
    _encoded_industry=None,
    _industry_getter=None,
):
    from .accelerator import accel_neutralize_panel

    accelerated = accel_neutralize_panel(
        mat,
        industry_codes,
        log_mktcap_mat,
        bool(neutralize_industry),
        bool(neutralize_size),
        encoded_industry=_encoded_industry,
    )
    if accelerated is not None:
        return accelerated
    if industry_codes is None and neutralize_industry and _industry_getter is not None:
        industry_codes = _industry_getter()
    out = np.asarray(mat, dtype=float).copy()
    groups = np.asarray(industry_codes, dtype=object) if industry_codes is not None else None
    for i, row in enumerate(out):
        valid = np.isfinite(row)
        if valid.sum() < 5:
            continue
        g = groups if groups is None or groups.ndim == 1 else groups[i]
        size = log_mktcap_mat[i] if neutralize_size and log_mktcap_mat is not None else None
        keep = valid.copy()
        if size is not None and np.sum(valid & np.isfinite(size)) >= 5:
            keep &= np.isfinite(size)
        else:
            size = None
        if neutralize_industry and g is not None:
            known = np.array([bool(pd.notna(code) and code not in ("", "Unknown", "未知", -1)) for code in g])
            if np.sum(keep & known) >= 5:
                keep &= known
            else:
                g = None
        else:
            g = None
        n_keep = int(keep.sum())
        if n_keep < 5:
            continue
        if size is not None or g is not None:
            row[valid & ~keep] = np.nan
        columns = [np.ones(n_keep)]
        if g is not None:
            categories = pd.unique(g[keep])
            dummies = [g[keep] == cat for cat in categories]
            columns += [col for col in dummies if 2 <= col.sum() < len(col)]
        if size is not None and np.std(size[keep]) > 1e-12:
            columns.append(size[keep] - size[keep].mean())
        if len(columns) == 1:
            continue
        X = np.column_stack(columns)
        coeff, _, rank, _ = np.linalg.lstsq(X, row[keep], rcond=None)
        if rank < len(X):
            resid = row[keep] - (X @ coeff)
            r_mean = float(np.mean(resid))
            r_std = float(np.std(resid))
            if r_std > 1e-12:
                row[keep] = (resid - r_mean) / r_std
            else:
                row[keep] = 0.0
    return out


def factor_weight_entries(weights):
    if isinstance(weights, dict):
        weights = [{"factor": key, "weight": weight} for key, weight in weights.items()]
    entries = []
    for entry in weights or []:
        key = entry["factor"]
        if key not in DIRECTIONS:
            raise ValueError(f"Unknown factor: {key}")
        weight = float(entry.get("weight", 1))
        direction = int(entry.get("direction", DIRECTIONS[key]))
        if not np.isfinite(weight) or direction not in (-1, 1):
            raise ValueError(f"Invalid factor weight or direction for {key}")
        if weight:
            entries.append((key, weight, direction))
    if not entries:
        raise ValueError("factorWeights needs at least one nonzero factor weight")
    return entries


def _weight_coverage(values, entries, min_coverage):
    if not 0 <= min_coverage <= 1:
        raise ValueError("minFactorCoverage must be in [0, 1]")
    scale = max(abs(weight) for _, weight, _ in entries)
    total = math.fsum(abs(weight) / scale for _, weight, _ in entries)
    denom = np.zeros_like(values[entries[0][0]], dtype=float)
    complete = np.ones(denom.shape, dtype=bool)
    for key, weight, _ in entries:
        if weight:
            present = np.isfinite(values[key])
            complete &= present
            denom += np.where(present, abs(weight) / scale, 0.0)
    if min_coverage == 1:
        return denom, (denom > 0) & complete
    threshold = np.nextafter(min_coverage * total, -np.inf)
    return denom, (denom > 0) & (denom >= threshold)



def compute_composite_score(factor_panels, factor_weights, min_coverage=0.0):
    from .accelerator import accel_composite_score_2d

    entries = factor_weight_entries(factor_weights)
    if not 0 <= min_coverage <= 1:
        raise ValueError("minFactorCoverage must be in [0, 1]")
    scale = max(abs(weight) for _, weight, _ in entries)
    acc = accel_composite_score_2d(factor_panels, entries, float(min_coverage))
    if acc is not None:
        return acc
    denom, covered = _weight_coverage(factor_panels, entries, min_coverage)
    numerator = np.zeros_like(denom)
    for key, weight, direction in entries:
        values = factor_panels[key]
        numerator += np.where(np.isfinite(values), values * (weight / scale) * direction, 0.0)
    return np.divide(numerator, denom, out=np.full_like(denom, np.nan), where=covered)


_COMPARISONS = {"<": operator.lt, "<=": operator.le, ">": operator.gt, ">=": operator.ge,
                "==": operator.eq, "!=": operator.ne}


def _filter_rules(cfg):
    return cfg.get("filters") or cfg.get("filterRules") or cfg.get("numericFilters") or []


def portfolio_uses_pit(cfg):
    # Walk-forward validation may select a different candidate's factors.
    if cfg.get("walkForward"):
        return True
    factors = {key for key, _, _ in factor_weight_entries(cfg.get("factorWeights", {"mom_20d": 1}))}
    factors.update(rule.get("field") or rule.get("factor") for rule in _filter_rules(cfg))
    return bool(factors.intersection(PIT))


def eligibility_mask(panel, spec, factor_panels=None, *, daily_reasons=None, reason_index=-1):
    cfg = panel_options(spec)
    p = panel.fields
    price = p["close"]
    mask = np.ones_like(price, dtype=bool)
    def require(condition, reason):
        mask[:] &= condition
        if daily_reasons is not None:
            failed = ~np.broadcast_to(condition, price.shape)[reason_index]
            for j in np.flatnonzero(failed):
                daily_reasons[j].append(reason)
    members = panel.investable[None, :] if panel.membership is None else panel.membership & panel.investable
    require(members,"not_member")
    require((price > 0) & np.isfinite(price),"missing_price")
    require(p["volume"] > 0,"zero_volume")
    require(p["is_suspended"] != 1,"suspended")
    if cfg.get("excludeSt", True) and "is_st" in p:
        require(p["is_st"] != 1,"st_excluded")
    min_price = float(cfg.get("minPrice", 0) or 0)
    max_price = float(cfg.get("maxPrice", 0) or 0)
    min_amount = float(cfg.get("minAmountWan", 0) or 0) * 10_000
    if min_price:
        require(price >= min_price,"price_filter")
    if max_price:
        require(price <= max_price,"price_filter")
    if min_amount > 0:
        require(rolling(p["amount"], 5) >= min_amount,"liquidity_filter")
    meta = [panel.metadata.get(symbol, {}) for symbol in panel.symbols]
    enc_cache = panel._enc_cache_dict()
    elig_sig = (
        len(panel.dates),
        panel.dates[0] if panel.dates else "",
        panel.dates[-1] if panel.dates else "",
        tuple((row.get("list_date"), row.get("delist_date")) for row in meta),
    )
    elig_cached = enc_cache.get("_elig_dates")
    if elig_cached is not None and elig_cached[0] == elig_sig:
        _, days, first_base, last = elig_cached
    else:
        days = np.asarray(panel.dates, dtype="datetime64[D]")[:, None]
        first_base = np.array(
            [str(row["list_date"])[:10] if row.get("list_date") else "NaT" for row in meta],
            dtype="datetime64[D]",
        )
        last = np.array(
            [str(row["delist_date"])[:10] if row.get("delist_date") else "NaT" for row in meta],
            dtype="datetime64[D]",
        )
        enc_cache["_elig_dates"] = (elig_sig, days, first_base, last)
    min_days = int(cfg.get("minListDays", 0) or 0)
    first = first_base.copy() if min_days > 0 else first_base
    if min_days > 0:
        observed = np.isfinite(price) & (price > 0)
        unknown = np.isnat(first) & observed.any(axis=0)
        first[unknown] = days[observed.argmax(axis=0)[unknown], 0]
    require((np.isnat(first) | (days >= first + np.timedelta64(min_days, "D"))) &
            (np.isnat(last) | (days <= last)),"list_days_filter")
    rules = _filter_rules(cfg)
    if rules:
        fp = factor_panels or {}
        for rule in rules:
            field = rule.get("field") or rule.get("factor")
            op = _COMPARISONS.get(rule.get("op"))
            has_field = (field in fp) or (field in p)
            if not has_field or op is None:
                raise ValueError(f"Invalid numeric filter: {rule}")
            values = fp[field] if field in fp else p[field]
            require(np.isfinite(values) & op(values, float(rule["value"])), "custom_filter")
    return mask


def score_market_panel(panel, spec, *, latest_price_mask=None):
    from .accelerator import accel_fused_preprocess_factor

    cfg = panel_options(spec)
    weights = cfg.get("factorWeights", {"mom_20d": 1})
    entries = factor_weight_entries(weights)
    selected = {key for key, _, _ in entries}
    selected |= {r.get("field") or r.get("factor") for r in _filter_rules(cfg)} & DIRECTIONS.keys()
    if cfg.get("neutralizeSize"):
        selected.add("log_mktcap")
    raw = compute_factor_panels(panel, selected, kronos_config=cfg.get("kronosConfig"))
    eligible = eligibility_mask(panel, cfg, raw)
    if latest_price_mask is not None:
        eligible[-1] &= latest_price_mask
    processed = {}
    neut_ind = bool(cfg.get("neutralizeIndustry"))
    neut_size = bool(cfg.get("neutralizeSize"))
    encoded_ind = panel.encoded_industries() if neut_ind else None
    winsor = cfg.get("winsorMad", 3.0)
    std_method = cfg.get("standardize", "zscore")
    if std_method not in {"zscore", "rank"}:
        raise ValueError("standardization must be zscore or rank")
    if winsor is not False and winsor is not None and float(winsor) < 0:
        raise ValueError("n_mad must be nonnegative")
    log_mktcap = raw.get("log_mktcap")
    for key, _, _ in entries:
        if key in processed:
            continue
        fused = accel_fused_preprocess_factor(
            raw[key],
            eligible,
            winsor_mad=winsor,
            standardize=std_method,
            industry_codes=None,
            log_mktcap_mat=log_mktcap,
            neutralize_industry=neut_ind,
            neutralize_size=neut_size,
            encoded_industry=encoded_ind,
        )
        if fused is not None:
            processed[key] = fused
            continue
        values = np.where(eligible, raw[key], np.nan)
        if winsor is not False and winsor is not None:
            values = mad_winsorize_panel(values, float(winsor))
        values = standardize_panel(values, std_method)
        if neut_ind or neut_size:
            values = neutralize_panel(
                values,
                None,
                log_mktcap,
                neut_ind,
                neut_size,
                _encoded_industry=encoded_ind,
                _industry_getter=(lambda: panel.industries) if neut_ind else None,
            )
        processed[key] = values
    score = compute_composite_score(processed, weights, float(cfg.get("minFactorCoverage", 0)))
    return score, eligible, processed


def _slice_panel_up_to(panel: MarketPanel, max_date: str) -> MarketPanel:
    """Return a zero-copy causal slice of `panel` restricted to dates <= max_date."""
    cutoff = str(max_date)[:10]
    if not panel.dates or panel.dates[-1][:10] <= cutoff:
        return panel
    from bisect import bisect_left, bisect_right

    day_strs = [d[:10] for d in panel.dates]
    cut = bisect_right(day_strs, cutoff)
    if cut <= 0:
        return panel

    p_dict = panel.__dict__
    lazy_builder = p_dict.get("_lazy_class_builder")
    lazy_sec = p_dict.get("_lazy_sec")
    lazy_ind = p_dict.get("_lazy_ind")
    lazy_pit = p_dict.get("_lazy_pit")
    no_eager_mats = (
        "sector_panel" not in p_dict
        and "industry_panel" not in p_dict
        and "pit_industries" not in p_dict
    )
    has_unbuilt_class = lazy_builder is not None and no_eager_mats
    all_lazy = (
        lazy_sec is not None
        and lazy_ind is not None
        and lazy_pit is not None
        and no_eager_mats
    )
    skip_obj_class = has_unbuilt_class or all_lazy

    if isinstance(panel.fields, _PanelFieldsDict):
        sliced_fields: dict[str, np.ndarray] = panel.fields.slice_up_to(cut)
    else:
        sliced_fields = {k: v[:cut] for k, v in panel.fields.items()}

    out_dates = panel.dates[:cut]
    out_day_strs = day_strs[:cut]
    fabric = None
    if panel.data_dir:
        import os as _os

        if _os.environ.get("SRW_DISABLE_MARKET_FABRIC") != "1":
            try:
                from ..storage.market_fabric import get_market_fabric

                fabric = get_market_fabric(panel.data_dir, market=panel.market, auto_load=False)
            except DuckDBLockTimeoutError:
                raise
            except Exception as exc:
                logger.warning("MarketFabric lookup failed during panel slice for %s: %s", panel.data_dir, exc)
                fabric = None

    copied_sig_keys: set[str] = set()

    def _writable_sig(sig_key: str) -> np.ndarray:
        arr = sliced_fields[sig_key]
        if sig_key not in copied_sig_keys:
            arr = np.array(arr, dtype=np.float64, copy=True)
            sliced_fields[sig_key] = arr
            copied_sig_keys.add(sig_key)
        return arr

    # Causal QFQ re-anchoring when slicing a QFQ panel strictly before panel.dates[-1]
    if getattr(panel, "adjust", "hfq") == "qfq" and cut < len(panel.dates):
        sym_to_j = {s: idx for idx, s in enumerate(panel.symbols)}
        handled_cols: set[int] = set()
        partial_covered_rows: dict[int, np.ndarray] = {}
        # Snapshot pre-override anchor ratio (signal_close / close at last valid bar <= cutoff)
        # so partially overlapping date slices can still re-anchor uncovered rows accurately.
        pre_anchor_ratio: dict[int, float] = {}
        if "close" in sliced_fields and "signal_close" in sliced_fields:
            base_c_mat = sliced_fields["close"]
            base_sc_mat = sliced_fields["signal_close"]
            for j_pre in range(len(panel.symbols)):
                c_col = base_c_mat[:, j_pre]
                sc_col = base_sc_mat[:, j_pre]
                vr = np.flatnonzero(np.isfinite(c_col) & (c_col > 0) & np.isfinite(sc_col) & (sc_col > 0))
                if vr.size > 0:
                    lv = int(vr[-1])
                    rt = float(sc_col[lv] / c_col[lv])
                    if math.isfinite(rt) and rt > 0.0 and abs(rt - 1.0) > 1e-12:
                        pre_anchor_ratio[j_pre] = rt

        if fabric is not None and out_dates:
            n_out_days = len(out_day_strs)
            # 1) Affine ETF symbols: re-anchor causally from events <= cutoff via MarketFabric.slice_arrays
            if fabric.affine_symbols:
                aff_pairs = [(j, s) for j, s in enumerate(panel.symbols) if s in fabric.affine_symbols]
                if aff_pairs:
                    aff_syms = [s for _, s in aff_pairs]
                    aff_sl = fabric.slice_arrays(
                        aff_syms,
                        start_date=out_day_strs[0],
                        end_date=cutoff,
                        adjust="qfq",
                        fields=("open", "high", "low", "close"),
                        include_metadata=False,
                    )
                    aff_dates = aff_sl["dates"]
                    aff_sf = aff_sl["fields"]
                    if aff_dates == out_day_strs:
                        src_r: Any = slice(None)
                        dst_r: Any = slice(None)
                        aff_cov_count = n_out_days
                    else:
                        dmap = {d: idx for idx, d in enumerate(out_day_strs)}
                        pairs_r = [(k_r, dmap[d_a]) for k_r, d_a in enumerate(aff_dates) if d_a in dmap]
                        src_r = np.array([p[0] for p in pairs_r], dtype=np.int32)
                        dst_r = np.array([p[1] for p in pairs_r], dtype=np.int32)
                        aff_cov_count = len(pairs_r)
                    if aff_cov_count > 0:
                        for k_a, (j_col, _sym_a) in enumerate(aff_pairs):
                            for pf in ("open", "high", "low", "close"):
                                sk = f"signal_{pf}"
                                if sk in sliced_fields and sk in aff_sf:
                                    dst_arr = _writable_sig(sk)
                                    dst_arr[dst_r, j_col] = aff_sf[sk][src_r, k_a]
                            if aff_cov_count == n_out_days:
                                handled_cols.add(j_col)
                            else:
                                partial_covered_rows[j_col] = dst_r

            # 2) Unpublished-action & post-cutoff-only published factor symbols via resolve_causal_qfq_state
            from .engine import resolve_causal_qfq_state

            aff_set = fabric.affine_symbols or frozenset()
            non_aff_syms = [
                s for j, s in enumerate(panel.symbols) if j not in handled_cols and s not in aff_set
            ]
            fab_lo = bisect_left(fabric.dates, out_day_strs[0])
            fab_hi = bisect_right(fabric.dates, cutoff)
            if fab_hi > fab_lo and non_aff_syms:
                force_unit_syms, scale_overrides, share_overrides, qfq_ok = resolve_causal_qfq_state(
                    fabric, non_aff_syms, fab_lo, fab_hi, cutoff, "qfq"
                )
                if qfq_ok:
                    for s_fu in force_unit_syms:
                        j_col = sym_to_j.get(s_fu, -1)
                        if j_col >= 0 and j_col not in handled_cols and j_col not in partial_covered_rows:
                            handled_cols.add(j_col)
                            for pf in ("open", "high", "low", "close"):
                                sk = f"signal_{pf}"
                                if sk in sliced_fields and pf in sliced_fields:
                                    _writable_sig(sk)[:, j_col] = np.asarray(sliced_fields[pf][:, j_col], dtype=np.float64)
                    if scale_overrides or share_overrides:
                        fab_sub_dates = fabric.dates[fab_lo:fab_hi]
                        if fab_sub_dates == out_day_strs:
                            src_ro: Any = slice(None)
                            dst_ro: Any = slice(None)
                            ov_cov_count = n_out_days
                        else:
                            dmap_o = {d: idx for idx, d in enumerate(out_day_strs)}
                            pairs_o = [(k_r, dmap_o[d_f]) for k_r, d_f in enumerate(fab_sub_dates) if d_f in dmap_o]
                            src_ro = np.array([p[0] for p in pairs_o], dtype=np.int32)
                            dst_ro = np.array([p[1] for p in pairs_o], dtype=np.int32)
                            ov_cov_count = len(pairs_o)
                        if ov_cov_count > 0:
                            for cj_ov, sc_col in scale_overrides.items():
                                sym_o = fabric.symbols[cj_ov]
                                if sym_o in aff_set:
                                    continue
                                j_col = sym_to_j.get(sym_o, -1)
                                if j_col >= 0 and j_col not in handled_cols and j_col not in partial_covered_rows:
                                    sc_v = sc_col[src_ro]
                                    for pf in ("open", "high", "low", "close"):
                                        sk = f"signal_{pf}"
                                        if sk in sliced_fields and pf in sliced_fields:
                                            _writable_sig(sk)[dst_ro, j_col] = (
                                                np.asarray(sliced_fields[pf][dst_ro, j_col], dtype=np.float64) * sc_v
                                            )
                                    if ov_cov_count == n_out_days:
                                        handled_cols.add(j_col)
                                    else:
                                        partial_covered_rows[j_col] = dst_ro
                            for cj_sh, sh_col in share_overrides.items():
                                sym_o = fabric.symbols[cj_sh]
                                if sym_o in aff_set:
                                    continue
                                j_col = sym_to_j.get(sym_o, -1)
                                if j_col >= 0 and j_col not in handled_cols and "share_factor" in sliced_fields:
                                    _writable_sig("share_factor")[dst_ro, j_col] = sh_col[src_ro]

        # 3) Fallback re-anchoring for in-memory / unpublished-action / partially-overlapping symbols
        if "close" in sliced_fields and "signal_close" in sliced_fields:
            has_pub_set = getattr(fabric, "has_published_factors", frozenset()) if fabric is not None else frozenset()
            aff_pub_set = getattr(fabric, "affine_symbols", frozenset()) if fabric is not None else frozenset()
            reg_pub_set = has_pub_set - (aff_pub_set or frozenset())
            for j_col, sym_s in enumerate(panel.symbols):
                if j_col in handled_cols:
                    continue
                cov_rows = partial_covered_rows.get(j_col)
                if cov_rows is None and sym_s in reg_pub_set:
                    continue
                ratio = pre_anchor_ratio.get(j_col)
                if ratio is None:
                    continue
                m_s = panel.metadata.get(sym_s) or {}
                acts_s = m_s.get("actions")
                has_future_act = bool(acts_s and any(str(d_a)[:10] > cutoff for d_a in acts_s))
                if has_future_act or fabric is None or cov_rows is not None or sym_s in (aff_pub_set or frozenset()):
                    if cov_rows is not None:
                        uncov_mask = np.ones(len(out_day_strs), dtype=np.bool_)
                        uncov_mask[cov_rows] = False
                        if not np.any(uncov_mask):
                            continue
                        for pf in ("open", "high", "low", "close"):
                            sk = f"signal_{pf}"
                            if sk in sliced_fields:
                                _writable_sig(sk)[uncov_mask, j_col] /= ratio
                    else:
                        for pf in ("open", "high", "low", "close"):
                            sk = f"signal_{pf}"
                            if sk in sliced_fields:
                                _writable_sig(sk)[:, j_col] /= ratio

    # Update per-symbol causal metadata (actions <= cutoff & closePriceBasis at last valid close <= cutoff)
    sliced_meta: dict[str, dict[str, Any]] = {}
    close_cut = sliced_fields.get("close")
    if close_cut is not None and cut > 0 and len(panel.symbols) > 0:
        valid_close_mat = np.isfinite(close_cut) & (close_cut > 0)
        any_valid_col = valid_close_mat.any(axis=0)
        last_valid_by_col = np.where(any_valid_col, (cut - 1) - np.argmax(valid_close_mat[::-1], axis=0), -1)
    else:
        last_valid_by_col = None

    fab_src_codes = fabric.fields.get("source_code") if fabric is not None else None
    fab_sources = fabric.sources if fabric is not None else ()
    unav_cut = sliced_fields.get("execution_unavailable")

    for j_col, sym_s in enumerate(panel.symbols):
        orig_m = panel.metadata.get(sym_s) or {}
        new_m = dict(orig_m)
        acts_m = orig_m.get("actions")
        if acts_m and any(str(d_a)[:10] > cutoff for d_a in acts_m):
            filt_a = {d_a: v_a for d_a, v_a in acts_m.items() if str(d_a)[:10] <= cutoff}
            if filt_a:
                new_m["actions"] = filt_a
            else:
                new_m.pop("actions", None)
        if last_valid_by_col is not None:
            r_last = int(last_valid_by_col[j_col])
            if r_last < 0:
                new_m.pop("closePriceBasis", None)
            else:
                basis_val: str | None = None
                if fabric is not None and fab_src_codes is not None and fab_sources:
                    fab_r = fabric.date_to_idx.get(out_day_strs[r_last], -1)
                    fab_c = fabric.symbol_to_idx.get(sym_s, -1)
                    if fab_r >= 0 and fab_c >= 0:
                        scode = int(fab_src_codes[fab_r, fab_c])
                        if 0 < scode <= len(fab_sources):
                            basis_val = close_price_basis(fab_sources[scode - 1], sym_s)
                if basis_val is None:
                    if len(panel.sources) == 1:
                        basis_val = close_price_basis(panel.sources[0], sym_s)
                    elif unav_cut is not None and not bool(unav_cut[r_last, j_col]) and (panel.sources or "closePriceBasis" in orig_m):
                        basis_val = "raw"
                    else:
                        basis_val = orig_m.get("closePriceBasis")
                if basis_val is not None:
                    new_m["closePriceBasis"] = basis_val
        sliced_meta[sym_s] = new_m

    out = MarketPanel(
        dates=out_dates,
        symbols=panel.symbols,
        market=panel.market,
        fields=sliced_fields,
        metadata=sliced_meta,
        investable=panel.investable,
        benchmark=panel.benchmark,
        defensive=panel.defensive,
        universe_id=panel.universe_id,
        fundamentals_attached=panel.fundamentals_attached,
        sources=panel.sources,
        industry_panel=None if skip_obj_class else (panel.industry_panel[:cut] if panel.industry_panel is not None else None),
        membership=panel.membership[:cut] if panel.membership is not None else None,
        membership_mode=panel.membership_mode,
        membership_start=panel.membership_start,
        valuation_only_dates=tuple(d for d in panel.valuation_only_dates if d[:10] <= cutoff),
        sector_panel=None if skip_obj_class else (panel.sector_panel[:cut] if panel.sector_panel is not None else None),
        data_quality_flags=panel.data_quality_flags,
        pit_industries=None if skip_obj_class else (panel.pit_industries[:cut] if panel.pit_industries is not None else None),
        industry_pit_coverage=panel.industry_pit_coverage,
        data_dir=panel.data_dir,
        adjust=getattr(panel, "adjust", "hfq"),
    )
    if has_unbuilt_class and hasattr(lazy_builder, "_slice_factory"):
        out._set_lazy_class_builder(lazy_builder._slice_factory(cut))
    elif all_lazy:
        vocab_arr, sec_ids = lazy_sec
        _, ind_ids = lazy_ind
        pre_sec = p_dict.get("_pre_sector_ids")
        pre_sec_vocab = p_dict.get("_pre_sector_vocab") or []
        pre_ind = p_dict.get("_pre_industry_ids")
        pre_ind_num = int(p_dict.get("_pre_industry_num") or 0)
        out._attach_lazy_classifications(
            vocab_arr,
            sec_ids[:cut],
            ind_ids[:cut],
            pre_sec[:cut] if (pre_sec is not None and pre_sec.shape[0] > 1) else pre_sec,
            list(pre_sec_vocab),
            pre_ind[:cut] if (pre_ind is not None and pre_ind.shape[0] > 1) else pre_ind,
            pre_ind_num,
        )
    return out


def _latest_browsing_session(data_dir, cfg, market, cutoff, panel=None):
    """Find a closed day with prices for a strict majority of its own investable roster."""
    from .frozen_ranking_ledger import _market_now, _session_is_open, _verified_calendar_records, confirmed_daily_closes
    from ..storage.calendar import equity_calendar
    from ..storage.download_coverage import first_unconfirmed_day, VALID_DAILY_OHLC

    now = _market_now(market)
    end = min(date.fromisoformat(cutoff), first_unconfirmed_day(market, now) - timedelta(days=1))
    closures = equity_calendar(market)[0] if market in {"CN", "HK", "US"} else {}
    def is_session(day, records):
        if market == "CRYPTO":
            return True
        known = _session_is_open(day, closures, records)
        return day.weekday() < 5 if known is None else known

    fallback = (None, set(), False)
    if panel is not None:
        for i in reversed(range(len(panel.dates))):
            day = date.fromisoformat(panel.dates[i][:10])
            if day > end or not is_session(day, {}):
                continue
            members = panel.members_at(i)
            op, hi, lo, cl = (panel[key][i] for key in ("open", "high", "low", "close"))
            valid = (members & np.isfinite(op) & np.isfinite(hi) & np.isfinite(lo) & np.isfinite(cl)
                     & (lo > 0) & (lo <= np.minimum(op, cl)) & (hi >= np.maximum(op, cl)))
            symbols = {panel.symbols[j] for j in np.flatnonzero(valid)}
            if symbols and fallback[0] is None:
                fallback = (day.isoformat(), symbols, False)
            if len(symbols) * 2 > int(members.sum()):
                return day.isoformat(), symbols, True
        return fallback

    if not resolve_duckdb_path(data_dir, create_dir=False).is_file():
        return fallback
    with DuckDBStore(data_dir, read_only=True) as store, store.transaction():
        if not store.has_table("bars_daily"):
            return fallback
        # Skip empty years or weekends in one index lookup. Read at most one month of rows per pass.
        while True:
            latest = store.conn.execute("SELECT max(trade_date) FROM bars_daily WHERE market=? AND trade_date<=?",
                                        [market, end]).fetchone()[0]
            if latest is None:
                return fallback
            start = latest - timedelta(days=30)
            records = _verified_calendar_records(data_dir, market, start, latest, store=store)
            rows = store.conn.execute("SELECT trade_date, list(DISTINCT symbol) FROM bars_daily "
                                      "WHERE market=? AND trade_date BETWEEN ? AND ? AND close>0 AND "
                                      + VALID_DAILY_OHLC + " GROUP BY trade_date ORDER BY trade_date DESC",
                                      [market, start, latest]).fetchall()
            for day, prices in rows:
                if not is_session(day, records):
                    continue
                day_text = day.isoformat()
                scope = _panel_scope_options({**cfg, "startDate": day_text, "asOfDate": day_text})
                try:
                    resolved = resolve_and_validate_universe_scope(store, **scope)
                except ValueError as exc:
                    if str(exc).startswith(("股票池缺少成分记录", "股票池缺少可验证的实际标的")):
                        continue
                    raise
                members = set(resolved["actualSymbols"])
                valid = members.intersection(prices)
                if day == now.date() and valid:
                    valid.intersection_update(confirmed_daily_closes(store, market, day_text, sorted(valid), now=now))
                if valid and fallback[0] is None:
                    fallback = (day_text, valid, False)
                if len(valid) * 2 > len(members):
                    return day_text, valid, True
            end = start - timedelta(days=1)


def screen_market_panel(data_dir, spec, *, ledger_dir=None, panel=None):
    from .frozen_ranking_ledger import confirmed_daily_closes, make_snapshot, freeze_ranking_batch, market_today
    cfg = panel_options(spec)
    weights = cfg.get("factorWeights")
    custom_weights = isinstance(weights, (dict, list)) and bool(weights)
    if cfg.get("minFactorCoverage") is None:
        cfg["minFactorCoverage"] = 1.0 if custom_weights else 0.0
    if not weights:
        cfg["factorWeights"] = {"mom_20d": 1}
    limit_option = cfg.get("limit", cfg.get("topK"))
    if limit_option is not None and int(limit_option) < 0:
        raise ValueError("limit must be nonnegative")
    market = str(cfg.get("market", "CN")).upper()
    requested_date = str(cfg.get("asOfDate") or cfg.get("signalDate") or cfg.get("endDate")
                         or market_today(market))[:10]
    if cfg.get("freezeLedger") and cfg.get("signalDate") and cfg["signalDate"] != requested_date:
        raise ValueError("Conflicting freeze signalDate and asOfDate")
    cutoff_date = requested_date
    implicit = not any(cfg.get(k) for k in ("asOfDate", "endDate", "signalDate", "freezeLedger", "isReplay", "isReplaying", "replayActive", "replayAsOfDate"))
    session_symbols, session_covered = None, True
    if implicit:
        session_day, session_symbols, session_covered = _latest_browsing_session(data_dir, cfg, market, cutoff_date, panel)
        requested_date = session_day or cutoff_date
    requested = {**cfg, "startDate": requested_date, "asOfDate": requested_date}
    universe = cfg.get("universeId") or "duckdb_all"
    weighted_entries = factor_weight_entries(cfg["factorWeights"])
    weighted = {key for key, _, _ in weighted_entries}
    hard_required = {rule.get("field") or rule.get("factor") for rule in _filter_rules(cfg)}
    needs_liquidity = float(cfg.get("minAmountWan", 0) or 0) > 0
    if needs_liquidity:
        hard_required.add("amount_5d")
    if cfg.get("neutralizeSize"):
        hard_required.add("log_mktcap")
    if cfg.get("neutralizeIndustry"):
        hard_required.add("industry")
    required = weighted | hard_required
    try:
        if panel is not None:
            if not panel.dates or panel.dates[0][:10] > requested_date:
                raise ValueError("No local daily bars before cutoff")
            panel = _slice_panel_up_to(panel, requested_date)
        else:
            panel = load_market_panel(data_dir, requested, for_screen=True)
    except ValueError as exc:
        if not str(exc).startswith(("No local daily bars", "No members for ", "股票池缺少成分记录", "股票池缺少可验证的实际标的")):
            raise
        if panel is not None:
            registered_rows = [{"symbol": sym} for sym, member in zip(panel.symbols, panel.investable) if member]
        else:
            with DuckDBStore(data_dir, read_only=True) as store:
                active, resolution, resolved, _ = _constituent_roster(store,universe,market,requested_date,requested_date)
                registered = store.query_universe_members(resolved, market)
            names = {row["symbol"]: row for row in registered.to_dict("records")}
            registered_rows = [names.get(s, {"symbol": s}) for s in sorted(active)] if resolution else list(names.values())
        if cfg.get("symbols") and universe in NON_NAMED_UNIVERSES:
            by_symbol = {row["symbol"]:row for row in registered_rows}
            raw_symbols = cfg["symbols"].split(",") if isinstance(cfg["symbols"],str) else cfg["symbols"]
            symbols = dict.fromkeys(normalize_symbol(s.strip(),market)[0] for s in raw_symbols)
            registered_rows = [by_symbol.get(s,{"symbol":s}) for s in symbols]
        total = len(registered_rows)
        pool = [row["symbol"] for row in registered_rows]
        coverage = industry_coverage(np.zeros((0, total), dtype=bool), [], pool, set(pool),
                                     requested_date, requested_date, cfg.get("industryTaxonomy", "sw"),
                                     int(cfg.get("industryLevel", 1)))
        disclosure = dict(pitNote=PIT_NOTE, snapshotWarning=SNAPSHOT_WARNING,
                          meta=dict(SNAPSHOT_METADATA, industryPitCoverage=coverage, industryPitMode=industry_mode(coverage)),
                          dataQualityFlags=[quality_flag("static_industry_fallback", coverage)])
        members = [dict(symbol=row["symbol"], name=row.get("name") or row["symbol"],isMember=True,
                        hasValidPrice=False,isEligible=False,compositeScore=None,fullPoolRank=None,
                        excludedReasons=["no_daily_bars"],missingFields=sorted(required | {"close"}),
                        priceDate=None,closePriceBasis=None,close=None,preClose=None,amount=None,factorScores={}) for row in registered_rows]
        snapshot = make_snapshot(cfg,requested_date,None,members,"insufficient_bars")
        frozen = {"frozenBatch": freeze_ranking_batch(ledger_dir or data_dir, snapshot, data_dir=data_dir)} if cfg.get("freezeLedger") else {}
        return {"fullUniverseSnapshot":snapshot, **frozen, "ok": True, "items": [], "totalPoolScanned": total, "eligibleCount": 0,
                "requestedAsOfDate": cutoff_date, "asOfDate": None, **disclosure, "universeStats": {
                    "universeId": universe, "market": market, "memberCount": total, "validPriceCount": 0,
                    "rankedCount": 0, "fundamentalsAttached": False,
                    "requiredFactorCoverage": {"count": 0, "ratio": 0.0},
                    "dataCoverageStatus": "insufficient_bars", "missingRequiredFields": sorted(required),
                }}

    i = len(panel.dates) - 1
    membership_meta = panel.membership_metadata()
    disclosure = {"pitNote": PIT_NOTE, "snapshotWarning": membership_meta["survivorshipNote"], "meta": membership_meta,
                  "dataQualityFlags": list(panel.data_quality_flags)}
    membership = panel.members_at(i)
    total = int(membership.sum())
    last_bar_date = panel.dates[i][:10]
    price_history = np.isfinite(panel["close"][:i+1]) & (panel["close"][:i+1] > 0)
    valid_price = membership & (last_bar_date == requested_date) & price_history[i]
    if session_symbols is not None:
        valid_price &= np.array([s in session_symbols for s in panel.symbols], dtype=bool)
    confirmed = None
    unconfirmed = np.zeros_like(valid_price)
    if cfg.get("freezeLedger") and cfg.get("sourceLayer", "live_frozen") == "live_frozen":
        with DuckDBStore(data_dir, read_only=True) as store:
            closes = confirmed_daily_closes(store, market, requested_date, list(panel.symbols))
        confirmed = np.array([closes.get(s) == panel["close"][i,j] for j,s in enumerate(panel.symbols)])
        unconfirmed = valid_price & ~confirmed
        valid_price &= confirmed
    valid_price_count = int(valid_price.sum())
    computed_factors = compute_factor_panels(panel, required & DIRECTIONS.keys())
    raw = {**panel.fields, **computed_factors}
    if needs_liquidity:
        raw["amount_5d"] = rolling(panel["amount"], 5)
    reasons = [[] for _ in panel.symbols]
    eligible = eligibility_mask(panel, cfg, raw, daily_reasons=reasons, reason_index=i)
    eligible_latest = eligible[i].copy()
    if confirmed is not None:
        eligible_latest &= confirmed
    latest_industries = panel.industries_at(i)
    latest_sectors = panel.sectors_at(i)
    # Score only the target cross-section row i (winsorization, standardization & neutralization are row-independent).
    row_sl = slice(i, i + 1)
    neut_ind = bool(cfg.get("neutralizeIndustry"))
    neut_size = bool(cfg.get("neutralizeSize"))
    industry_row = latest_industries[None, :] if neut_ind else None
    log_mktcap_row = raw["log_mktcap"][row_sl] if (neut_size and "log_mktcap" in raw) else None
    winsor = cfg.get("winsorMad", 3.0)
    std_method = cfg.get("standardize", "zscore")
    factors_row = {}
    for key, _, _ in weighted_entries:
        if key in factors_row:
            continue
        values = np.where(eligible_latest[None, :], raw[key][row_sl], np.nan)
        if winsor is not False and winsor is not None:
            values = mad_winsorize_panel(values, float(winsor))
        values = standardize_panel(values, std_method)
        if neut_ind or neut_size:
            values = neutralize_panel(values, industry_row, log_mktcap_row, neut_ind, neut_size)
        factors_row[key] = values
    score_row = compute_composite_score(factors_row, cfg["factorWeights"], float(cfg.get("minFactorCoverage", 0)))[0]
    weighted_values = {key: raw[key][i] for key in weighted}
    _, weighted_ok = _weight_coverage(weighted_values, weighted_entries, float(cfg["minFactorCoverage"]))
    joint = valid_price & weighted_ok
    blocking_fields = {}
    for field in sorted(required):
        if field == "industry":
            present = pd.notna(latest_industries) & ~np.isin(latest_industries, ["", "未知", "Unknown", -1])
        else:
            present = np.isfinite(raw[field][i])
        if field in hard_required:
            joint &= present
            blocking_fields[field] = ~present
        else:
            blocking_fields[field] = ~present & ~weighted_ok
    missing = [field for field, blocked in blocking_fields.items() if (valid_price & blocked).any()]
    covered = int(joint.sum())
    minimum = max(1, int(cfg.get("minRequired", 5)))
    status = ("insufficient_bars" if not session_covered or valid_price_count < minimum else
              "insufficient_factor_data" if required and covered == 0 else "ready")
    # Capture the complete axes before score filtering, top-K truncation and display limits.
    def finite(value):
        return float(value) if np.isfinite(value) else None
    rankable_scores = np.where(joint & eligible_latest, score_row, np.nan)
    members = []
    for j,symbol in enumerate(panel.symbols):
        fields_missing = [field for field, blocked in blocking_fields.items() if blocked[j]]
        if fields_missing:
            reasons[j].append("missing_required_factor")
        price_day = last_bar_date if valid_price[j] else None
        if membership[j] and not valid_price[j]:
            if unconfirmed[j]:
                reasons[j].append("unconfirmed_close")
            observed = np.flatnonzero(price_history[:, j])
            if observed.size:
                price_day = panel.dates[observed[-1]][:10]
                if price_day < requested_date:
                    reasons[j].append("stale_price")
            reasons[j].append("missing_signal_date_price")
            if "close" not in fields_missing:
                fields_missing.append("close")
        if not np.isfinite(rankable_scores[j]):
            reasons[j].append("non_finite_score")
        members.append(dict(symbol=symbol,name=panel.metadata.get(symbol,{}).get("name") or symbol,
                       industry=latest_industries[j],sector=latest_sectors[j],
                       isMember=bool(membership[j]),hasValidPrice=bool(valid_price[j]),priceDate=price_day,
                       closePriceBasis=panel.metadata.get(symbol, {}).get("closePriceBasis") if valid_price[j] else None,
                       isEligible=bool(eligible_latest[j] and joint[j]),compositeScore=finite(rankable_scores[j]),
                       fullPoolRank=None,excludedReasons=list(dict.fromkeys(reasons[j])),missingFields=fields_missing,
                       close=finite(panel["close"][i,j]) if valid_price[j] else None,preClose=finite(panel["pre_close"][i,j]),
                       amount=finite(panel["amount"][i,j]),factorScores={k:finite(v[0,j]) for k,v in factors_row.items()}))
    valid = np.flatnonzero(np.isfinite(rankable_scores))
    all_ranked = valid[np.argsort(-score_row[valid], kind="stable")]
    ranked = all_ranked if status == "ready" else np.array([], dtype=int)
    for rank,j in enumerate(all_ranked,1):
        members[j]["fullPoolRank"] = rank
    actual_days = np.flatnonzero(np.any(price_history & membership, axis=1))
    effective_date = panel.dates[actual_days[-1]][:10] if actual_days.size else None
    snapshot = make_snapshot(cfg,requested_date,effective_date,members,status)
    frozen = {"frozenBatch": freeze_ranking_batch(ledger_dir or data_dir, snapshot, data_dir=data_dir)} if cfg.get("freezeLedger") else {}
    limit = int(limit_option) if limit_option is not None else len(ranked)
    def number(value):
        return float(value) if np.isfinite(value) else None

    items = []
    for rank, j in enumerate(ranked[:limit], 1):
        symbol = panel.symbols[j]
        meta = panel.metadata.get(symbol, {})
        close, previous = panel["close"][i, j], panel["pre_close"][i, j]
        item_factors = {key: number(values[0, j]) for key, values in factors_row.items()}
        items.append({
            "symbol": symbol, "name": meta.get("name") or symbol, "market": panel.market,
            "industry": latest_industries[j], "sector": latest_sectors[j], "close": number(close),
            "pct": number((close / previous - 1) * 100) if previous > 0 else None,
            "amount": number(panel["amount"][i, j]), "peTtm": number(panel["pe_ttm"][i, j]),
            "pbMrq": number(panel["pb_mrq"][i, j]), "roePct": number(panel["roe_pit"][i, j]),
            "revYoyPct": number(panel["rev_yoy_pit"][i, j]), "compositeScore": float(score_row[j]),
            "rank": rank, "factorScores": item_factors,
            "reason": f"综合排名 {rank}，有效因子 {sum(v is not None for v in item_factors.values())}/{len(factors_row)}",
        })
    return {"fullUniverseSnapshot":snapshot, **frozen, "ok": True, "items": items, "totalPoolScanned": total, "eligibleCount": snapshot["eligibleCount"],
            "requestedAsOfDate": cutoff_date, "asOfDate": panel.dates[i], **disclosure,
            "universeStats": {"universeId": panel.universe_id, "market": panel.market, "memberCount": total,
                              "validPriceCount": valid_price_count, "rankedCount": len(ranked),
                              "fundamentalsAttached": panel.fundamentals_attached,
                              "requiredFactorCoverage": {"count": covered, "ratio": covered / valid_price_count
                                                         if valid_price_count else 0.0},
                              "dataCoverageStatus": status, "missingRequiredFields": missing}}
