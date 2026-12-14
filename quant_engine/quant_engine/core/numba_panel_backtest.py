"""Compiled Numba `@njit(parallel=True)` portfolio execution kernel for 1000x panel backtest, WFO & param sweeps.

Design invariants:
1. Exact numerical parity (< 1e-10 NAV diff, 100% identical trades & rejects count) against
   `PanelExecution` + `Broker` across A-share T+1, CN board price limits, lot rounding,
   suspended/unavailable skips, ADV participation caps, square-root market impact, fees/stamp duty,
   drift band, retry TTL, daily loss circuit breaker, share_factor reinvestment, regime scaling,
   defensive asset allocation, and US long-short + borrow fee accrual.
2. O(K) active-set tracking (K <= ~30 held positions) instead of O(N) full-market scans or
   string comparisons per order.
3. Single-process `prange` parallel execution across `(fold, candidate)` WFO grids and
   100+ combo parameter sweeps — zero Windows `spawn`, zero SharedMemory races, zero dict churn.
4. Graceful fallback to O(K)-optimized Python `PanelExecution` for exotic edge features
   (explicit corporate `actions` dividends/splits, `valuation_only_dates`, `trace`, or
   covariance-based allocators like `risk_parity` / `fractional_kelly` / `vol_target`).
"""

from __future__ import annotations

import math
import threading
from bisect import bisect_left, bisect_right
from dataclasses import dataclass
from typing import Any

import numpy as np

from ..protocol import infer_cn_board_type
from .accelerator import _load_numba, get_accel_config
from .broker import is_star_equity
from .risk import panel_risk_controls

# Reject reason codes (mapped back to exact Broker/PanelExecution strings when full output is requested)
REJ_NONE = 0
REJ_SUSPENDED = 1
REJ_NO_ADV = 2
REJ_EXEC_UNAVAIL = 3
REJ_LIMIT_UP = 4
REJ_LIMIT_DOWN = 5
REJ_T_PLUS_1 = 6
REJ_MIN_STEP = 7
REJ_NO_SHORT = 8
REJ_LOW_CASH = 9
REJ_DAILY_LOSS = 10
REJ_MAX_HOLDINGS = 11

# Order reason codes
ORD_REBAL = 0
ORD_INDEX_EXIT = 1
ORD_STOP_LOSS = 2
ORD_TAKE_PROFIT = 3
ORD_TRAILING_STOP = 4
ORD_DD_HALT = 5

# Allocator codes
ALLOC_EQUAL = 0
ALLOC_SCORE = 1

# Account event codes
EV_RETURN_FACTOR = 0
EV_CORP_ACTION = 1
EV_DELIST_ISOLATE = 2
EV_DELIST_SETTLE = 3


def _iso_to_ymd(s: str | None) -> int:
    if not s:
        return 0
    txt = str(s)[:10]
    if len(txt) < 10 or txt[4] != "-" or txt[7] != "-":
        return 0
    try:
        return int(txt[0:4]) * 10000 + int(txt[5:7]) * 100 + int(txt[8:10])
    except ValueError:
        return 0


@dataclass
class PreparedPanelArrays:
    """Contiguous C-order numeric arrays extracted once per MarketPanel and reused across runs."""

    t_len: int
    n_syms: int
    open_raw: np.ndarray
    high_raw: np.ndarray
    close_raw: np.ndarray
    pre_close: np.ndarray
    signal_close: np.ndarray
    atr14_raw: np.ndarray
    volume: np.ndarray
    amount: np.ndarray
    is_suspended: np.ndarray
    up_limit: np.ndarray
    down_limit: np.ndarray
    share_factor: np.ndarray
    has_share_factor: bool
    exec_unavail: np.ndarray
    has_exec_unavail: bool
    is_st: np.ndarray
    has_is_st: bool
    membership: np.ndarray
    has_membership: bool
    investable: np.ndarray
    sector_ids: np.ndarray
    num_sectors: int
    sector_vocab: list[str]
    day_ids: np.ndarray
    day_ymd: np.ndarray
    is_eod_bar: np.ndarray
    list_day_idx: np.ndarray
    delist_day_idx: np.ndarray
    delist_ymd: np.ndarray
    star_market: np.ndarray
    meta_lot_sizes: np.ndarray
    board_normal_rate: np.ndarray
    has_actions: bool
    act_offsets: np.ndarray
    act_ex_ymd: np.ndarray
    act_dividend: np.ndarray
    act_split: np.ndarray
    act_pay_ymd: np.ndarray
    act_recovery: np.ndarray
    act_ex_strs: list[str]
    act_pay_strs: list[str | None]
    bench_index: int
    defensive_index: int


def prepare_panel_arrays(panel: Any) -> PreparedPanelArrays:
    """Extract and cache contiguous Numba-ready arrays on `panel`."""
    from .panel_backtest import _compute_raw_atr14

    cache = panel._enc_cache_dict() if hasattr(panel, "_enc_cache_dict") else {}
    class_id = panel._class_identity() if hasattr(panel, "_class_identity") else ()
    data_map = getattr(panel, "data", None)
    atr_data_id = id(data_map.get("atr14_raw")) if isinstance(data_map, dict) else 0
    atr_field_id = id(panel.fields.get("atr14_raw"))
    key = ("nb_prepared", class_id, len(panel.dates), len(panel.symbols), id(panel.membership), atr_data_id, atr_field_id)
    hit = cache.get(key)
    if hit is not None:
        return hit

    t_len, n_syms = len(panel.dates), len(panel.symbols)
    f = panel.fields

    def _f64(name: str, default: float = np.nan) -> np.ndarray:
        arr = f.get(name)
        if arr is None:
            return np.full((t_len, n_syms), default, dtype=np.float64)
        return np.ascontiguousarray(arr, dtype=np.float64)

    open_raw = _f64("open")
    close_raw = _f64("close")
    high_raw = np.ascontiguousarray(f.get("high", close_raw), dtype=np.float64)
    pre_close = _f64("pre_close")
    signal_close = np.ascontiguousarray(f.get("signal_close", close_raw), dtype=np.float64)
    atr14_raw = _compute_raw_atr14(panel)
    volume = _f64("volume", 0.0)
    amount = _f64("amount", 0.0)
    is_suspended = np.ascontiguousarray(
        np.where(np.isfinite(f["is_suspended"]), f["is_suspended"] == 1, False)
        if "is_suspended" in f
        else np.zeros((t_len, n_syms), dtype=bool),
        dtype=np.uint8,
    )
    up_limit = _f64("up_limit")
    down_limit = _f64("down_limit")

    sf_raw = f.get("share_factor")
    has_sf = sf_raw is not None
    share_factor = np.ascontiguousarray(sf_raw, dtype=np.float64) if has_sf else np.empty((0, 0), dtype=np.float64)

    unavail_raw = f.get("execution_unavailable")
    has_unavail = unavail_raw is not None
    exec_unavail = (
        np.ascontiguousarray(unavail_raw == 1, dtype=np.uint8) if has_unavail else np.empty((0, 0), dtype=np.uint8)
    )

    st_raw = f.get("is_st")
    has_st = st_raw is not None
    if has_st:
        st_arr = np.full((t_len, n_syms), -1, dtype=np.int8)
        fin_st = np.isfinite(st_raw)
        st_arr[fin_st] = np.where(st_raw[fin_st] == 1, 1, 0).astype(np.int8)
    else:
        st_arr = np.empty((0, 0), dtype=np.int8)

    has_mem = panel.membership is not None
    membership = (
        np.ascontiguousarray(panel.membership, dtype=np.uint8) if has_mem else np.empty((0, 0), dtype=np.uint8)
    )
    investable = np.ascontiguousarray(panel.investable, dtype=np.uint8)

    sector_ids, sector_vocab = panel.encoded_sectors()
    num_sectors = max(1, len(sector_vocab))

    # Day IDs (monotonic integer per calendar date string YYYY-MM-DD) & YYYYMMDD int32
    day_strs = [str(d)[:10] for d in panel.dates]
    day_ids = np.empty(t_len, dtype=np.int32)
    day_ymd = np.empty(t_len, dtype=np.int32)
    cur_id = 0
    prev_day = ""
    for i, ds in enumerate(day_strs):
        if ds != prev_day:
            cur_id += 1
            prev_day = ds
        day_ids[i] = cur_id
        day_ymd[i] = _iso_to_ymd(ds)

    close_hhmm = {"CN": "15:00", "HK": "16:00", "US": "16:00"}.get(panel.market, "")
    is_eod_bar = np.array(
        [1 if (len(d) == 10 or (close_hhmm and d[11:16] == close_hhmm)) else 0 for d in panel.dates],
        dtype=np.uint8,
    )

    list_day_idx = np.zeros(n_syms, dtype=np.int32)
    delist_day_idx = np.full(n_syms, t_len, dtype=np.int32)
    delist_ymd = np.zeros(n_syms, dtype=np.int32)
    meta_lot_sizes = np.zeros(n_syms, dtype=np.float64)
    board_normal_rate = np.full(n_syms, 0.10, dtype=np.float64)
    has_actions = False

    act_offsets = np.zeros(n_syms + 1, dtype=np.int32)
    act_ex_ymd_l: list[int] = []
    act_div_l: list[float] = []
    act_spl_l: list[float] = []
    act_pay_ymd_l: list[int] = []
    act_rec_l: list[float] = []
    act_ex_strs: list[str] = []
    act_pay_strs: list[str | None] = []

    for j, sym in enumerate(panel.symbols):
        meta = panel.metadata.get(sym) or {}
        events = meta.get("actions")
        if events:
            has_actions = True
            for ex_day, act in sorted(events.items()):
                ex_s = str(ex_day)[:10]
                ex_y = _iso_to_ymd(ex_s)
                if ex_y <= 0:
                    continue
                div_v = float(act.get("dividend") or 0.0)
                spl_v = float(act.get("split") or 1.0)
                pay_raw = act.get("pay") or None
                pay_s = str(pay_raw)[:10] if pay_raw else None
                pay_y = _iso_to_ymd(pay_s) if pay_s else 0
                rec_raw = act.get("recovery")
                rec_v = float(rec_raw) if rec_raw is not None else math.nan
                act_ex_ymd_l.append(ex_y)
                act_div_l.append(div_v)
                act_spl_l.append(spl_v)
                act_pay_ymd_l.append(pay_y)
                act_rec_l.append(rec_v)
                act_ex_strs.append(ex_s)
                act_pay_strs.append(pay_s)
        act_offsets[j + 1] = len(act_ex_ymd_l)

        ld = str(meta["list_date"])[:10] if meta.get("list_date") else ""
        if ld:
            list_day_idx[j] = bisect_left(day_strs, ld)
        dd = str(meta["delist_date"])[:10] if meta.get("delist_date") else ""
        if dd:
            delist_day_idx[j] = bisect_right(day_strs, dd) - 1
            delist_ymd[j] = _iso_to_ymd(dd)
        ls = meta.get("lot_size")
        if ls:
            meta_lot_sizes[j] = float(ls)
        board = meta.get("board_type") or infer_cn_board_type(sym, False)
        if board == "ST":
            board = infer_cn_board_type(sym, False)
        if board == "INDEX":
            board_normal_rate[j] = np.nan
        elif board in ("STAR", "CHINEXT"):
            board_normal_rate[j] = 0.20
        elif board == "BSE":
            board_normal_rate[j] = 0.30
        else:
            board_normal_rate[j] = 0.10

    bench_index = panel.symbols.index(panel.benchmark) if panel.benchmark in panel.symbols else -1
    defensive_index = panel.symbols.index(panel.defensive) if panel.defensive in panel.symbols else -1

    prep = PreparedPanelArrays(
        t_len=t_len,
        n_syms=n_syms,
        open_raw=open_raw,
        high_raw=high_raw,
        close_raw=close_raw,
        pre_close=pre_close,
        signal_close=signal_close,
        atr14_raw=atr14_raw,
        volume=volume,
        amount=amount,
        is_suspended=is_suspended,
        up_limit=up_limit,
        down_limit=down_limit,
        share_factor=share_factor,
        has_share_factor=has_sf,
        exec_unavail=exec_unavail,
        has_exec_unavail=has_unavail,
        is_st=st_arr,
        has_is_st=has_st,
        membership=membership,
        has_membership=has_mem,
        investable=investable,
        sector_ids=np.ascontiguousarray(sector_ids, dtype=np.int32),
        num_sectors=num_sectors,
        sector_vocab=list(sector_vocab),
        day_ids=day_ids,
        day_ymd=day_ymd,
        is_eod_bar=is_eod_bar,
        list_day_idx=list_day_idx,
        delist_day_idx=delist_day_idx,
        delist_ymd=delist_ymd,
        meta_lot_sizes=meta_lot_sizes,
        star_market=np.array([is_star_equity(s, panel.market) for s in panel.symbols], dtype=np.bool_),
        board_normal_rate=board_normal_rate,
        has_actions=has_actions,
        act_offsets=act_offsets,
        act_ex_ymd=np.asarray(act_ex_ymd_l, dtype=np.int32),
        act_dividend=np.asarray(act_div_l, dtype=np.float64),
        act_split=np.asarray(act_spl_l, dtype=np.float64),
        act_pay_ymd=np.asarray(act_pay_ymd_l, dtype=np.int32),
        act_recovery=np.asarray(act_rec_l, dtype=np.float64),
        act_ex_strs=act_ex_strs,
        act_pay_strs=act_pay_strs,
        bench_index=bench_index,
        defensive_index=defensive_index,
    )
    if cache is not None:
        cache[key] = prep
    return prep


def can_use_numba_panel(panel: Any, cfg: dict[str, Any], *, trace: Any = None, prep: PreparedPanelArrays | None = None) -> bool:
    """Return True when the Numba kernel guarantees 100% semantic & numerical parity for this config."""
    if trace is not None:
        return False
    if not get_accel_config().use_numba():
        return False
    if panel.valuation_only_dates:
        return False
    method = cfg.get("allocator", cfg.get("allocationMethod", "equal_weight"))
    if method not in ("equal_weight", "score_weighted"):
        return False
    vol_goal = cfg.get("targetAnnualVol", 0.10 if method == "vol_target" else None)
    if vol_goal is not None:
        return False
    return True


_NB_PANEL_KERNELS: dict[str, Any] | None = None


prange = range

def _round_lot_qty(qty: float, step: float, allow_fractional: bool) -> float:
    if step <= 0.0:
        return qty if qty > 0.0 else 0.0
    if allow_fractional:
        steps = math.floor((qty + 1e-12) / step)
        val = steps * step
        if val < 0.0:
            val = 0.0
        return round(val, 8)
    steps = math.floor((qty + 1e-9) / step)
    if steps < 0:
        return 0.0
    return float(steps) * step

def _calc_fee(
    notional: float,
    side: int,
    commission_rate: float,
    min_commission: float,
    buy_stamp_duty: float,
    sell_stamp_duty: float,
) -> float:
    if notional <= 0.0:
        return 0.0
    comm = notional * commission_rate
    if min_commission > comm:
        comm = min_commission
    stamp = notional * (buy_stamp_duty if side == 1 else sell_stamp_duty)
    return round(comm + stamp, 4)

def _cn_fallback_limit(pre_close: float, normal_rate: float, is_st_val: int, is_up: bool) -> float:
    if not np.isfinite(pre_close) or pre_close <= 0.0 or not np.isfinite(normal_rate):
        return np.nan
    ratio = 0.05 if (normal_rate == 0.10 and is_st_val == 1) else normal_rate
    mult = (1.0 + ratio) if is_up else (1.0 - ratio)
    # Exact ROUND_HALF_UP to 0.01 matching Decimal.quantize(Decimal("0.01"), ROUND_HALF_UP)
    return math.floor(pre_close * mult * 100.0 + 0.5 + 1e-12) / 100.0

def _eff_field_val(
    i: int,
    j: int,
    use_open: bool,
    allow_adjusted: bool,
    held: bool,
    open_raw: np.ndarray,
    close_raw: np.ndarray,
    signal_close: np.ndarray,
    exec_unavail: np.ndarray,
    has_exec_unavail: bool,
) -> float:
    raw = open_raw[i, j] if use_open else close_raw[i, j]
    if not allow_adjusted:
        if has_exec_unavail and held and exec_unavail[i, j] == 1:
            return np.nan
        return raw
    if not use_open:
        return signal_close[i, j]
    bc = close_raw[i, j]
    sc = signal_close[i, j]
    if np.isfinite(bc) and bc > 0.0 and np.isfinite(sc):
        return raw * (sc / bc)
    return raw

def _last_valid_mark(
    cur_offset: int,
    j: int,
    indices: np.ndarray,
    allow_adjusted: bool,
    open_raw: np.ndarray,
    close_raw: np.ndarray,
    signal_close: np.ndarray,
    exec_unavail: np.ndarray,
    has_exec_unavail: bool,
) -> float:
    for k in range(cur_offset - 1, -1, -1):
        ti = indices[k]
        v = _eff_field_val(
            ti, j, False, allow_adjusted, False, open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail
        )
        if np.isfinite(v) and v > 0.0:
            return v
    return np.nan

def _last_known_sf(
    cur_offset: int,
    j: int,
    indices: np.ndarray,
    day_ymd: np.ndarray,
    share_factor: np.ndarray,
    exec_unavail: np.ndarray,
    has_exec_unavail: bool,
) -> tuple[float, int]:
    for k in range(cur_offset, -1, -1):
        ti = indices[k]
        if has_exec_unavail and exec_unavail[ti, j] == 1:
            continue
        v = share_factor[ti, j]
        if np.isfinite(v) and v > 0.0:
            return v, day_ymd[ti]
    return 1.0, 0

def _select_hysteresis_nb(
    scores_row: np.ndarray,
    sign: float,
    n_syms: int,
    eligible_mask: np.ndarray,
    forbidden_mask: np.ndarray,
    has_forbidden: bool,
    qty: np.ndarray,
    hold_sign: float,
    buy_top_n: int,
    hold_top_m: int,
    out_selected: np.ndarray,
) -> int:
    """Exact O(N + M log M) top-K hysteresis selection matching select_with_hysteresis bit-for-bit."""
    if buy_top_n <= 0:
        return 0
    m = hold_top_m if hold_top_m >= buy_top_n else buy_top_n
    if m > n_syms:
        m = n_syms
    buf_val = np.empty(m, dtype=np.float64)
    buf_idx = np.empty(m, dtype=np.int32)
    cnt = 0
    worst_pos = 0
    worst_v = 0.0
    worst_i = -1

    for j in range(n_syms):
        if eligible_mask[j] == 0:
            continue
        if has_forbidden and forbidden_mask[j] == 1:
            continue
        raw_s = scores_row[j]
        if not np.isfinite(raw_s):
            continue
        v = raw_s * sign
        if cnt < m:
            buf_val[cnt] = v
            buf_idx[cnt] = j
            cnt += 1
            if cnt == m:
                # Find worst element (smallest v, tie -> largest idx)
                wp = 0
                wv = buf_val[0]
                wi = buf_idx[0]
                for p in range(1, m):
                    pv = buf_val[p]
                    pi = buf_idx[p]
                    if pv < wv or (pv == wv and pi > wi):
                        wp = p
                        wv = pv
                        wi = pi
                worst_pos = wp
                worst_v = wv
                worst_i = wi
        else:
            # Since j > all indices currently in buf, tie v == worst_v strictly loses to smaller index!
            if v > worst_v:
                buf_val[worst_pos] = v
                buf_idx[worst_pos] = j
                wp = 0
                wv = buf_val[0]
                wi = buf_idx[0]
                for p in range(1, m):
                    pv = buf_val[p]
                    pi = buf_idx[p]
                    if pv < wv or (pv == wv and pi > wi):
                        wp = p
                        wv = pv
                        wi = pi
                worst_pos = wp
                worst_v = wv
                worst_i = wi

    if cnt == 0:
        return 0

    # Insertion sort the tiny cnt <= m buffer by (-val, +idx)
    for p in range(1, cnt):
        kv = buf_val[p]
        ki = buf_idx[p]
        q = p - 1
        while q >= 0 and (buf_val[q] < kv or (buf_val[q] == kv and buf_idx[q] > ki)):
            buf_val[q + 1] = buf_val[q]
            buf_idx[q + 1] = buf_idx[q]
            q -= 1
        buf_val[q + 1] = kv
        buf_idx[q + 1] = ki

    # Retain held positions inside top M first
    sel_cnt = 0
    used_flag = np.zeros(cnt, dtype=np.uint8)
    for p in range(cnt):
        j = buf_idx[p]
        is_held = (qty[j] > 1e-9) if hold_sign > 0.0 else (qty[j] < -1e-9)
        if is_held:
            out_selected[sel_cnt] = j
            used_flag[p] = 1
            sel_cnt += 1
            if sel_cnt >= buy_top_n:
                return sel_cnt

    # Backfill highest-ranked remaining up to buy_top_n
    for p in range(cnt):
        if used_flag[p] == 0:
            out_selected[sel_cnt] = buf_idx[p]
            sel_cnt += 1
            if sel_cnt >= buy_top_n:
                break
    return sel_cnt

def _apply_weight_constraints_nb(
    signed: np.ndarray,
    sec_ids: np.ndarray,
    n_act: int,
    num_sectors: int,
    max_pos: float,
    max_sec: float,
    target_gross: float,
    out_w: np.ndarray,
) -> None:
    """Exact iterative projection matching portfolio_allocator.apply_weight_constraints."""
    if n_act == 0:
        return
    desired = np.empty(n_act, dtype=np.float64)
    projected = np.zeros(n_act, dtype=np.float64)
    active = np.zeros(n_act, dtype=np.uint8)
    for k in range(n_act):
        d = abs(signed[k])
        desired[k] = d
        if d > 0.0:
            active[k] = 1

    # Map local unique sector IDs to compact 0..g_cnt-1
    g_map = np.full(num_sectors, -1, dtype=np.int32)
    group = np.empty(n_act, dtype=np.int32)
    g_cnt = 0
    for k in range(n_act):
        s = sec_ids[k]
        if g_map[s] < 0:
            g_map[s] = g_cnt
            g_cnt += 1
        group[k] = g_map[s]

    grouped = np.empty(g_cnt, dtype=np.float64)
    used = np.empty(g_cnt, dtype=np.float64)
    ratio = np.empty(g_cnt, dtype=np.float64)
    proposed = np.empty(n_act, dtype=np.float64)

    for _ in range(n_act + 1):
        proj_sum = 0.0
        act_des_sum = 0.0
        any_act = False
        for k in range(n_act):
            proj_sum += projected[k]
            if active[k] == 1:
                act_des_sum += desired[k]
                any_act = True
        remaining = target_gross - proj_sum
        if remaining <= 1e-10 or (not any_act) or act_des_sum <= 0.0:
            break
        scale_r = remaining / act_des_sum
        for g in range(g_cnt):
            grouped[g] = 0.0
            used[g] = 0.0
        for k in range(n_act):
            if active[k] == 1:
                prop = desired[k] * scale_r
                room_p = max_pos - projected[k]
                if room_p < 0.0:
                    room_p = 0.0
                if prop > room_p:
                    prop = room_p
                proposed[k] = prop
            else:
                proposed[k] = 0.0
            g = group[k]
            grouped[g] += proposed[k]
            used[g] += projected[k]
        for g in range(g_cnt):
            room_g = max_sec - used[g]
            if room_g < 0.0:
                room_g = 0.0
            if grouped[g] > 0.0:
                r_g = room_g / grouped[g]
                ratio[g] = 1.0 if r_g > 1.0 else r_g
            else:
                ratio[g] = 1.0
        for g in range(g_cnt):
            used[g] = 0.0
        for k in range(n_act):
            projected[k] += proposed[k] * ratio[group[k]]
            used[group[k]] += projected[k]
        changed = False
        for k in range(n_act):
            new_a = 1 if (
                active[k] == 1
                and projected[k] < max_pos - 1e-10
                and used[group[k]] < max_sec - 1e-10
            ) else 0
            if new_a != active[k]:
                changed = True
            active[k] = new_a
        if not changed:
            break

    for k in range(n_act):
        if signed[k] > 0.0:
            out_w[k] = projected[k]
        elif signed[k] < 0.0:
            out_w[k] = -projected[k]
        else:
            out_w[k] = 0.0

def _regime_scale_nb(
    bench_close: np.ndarray,
    has_bench: bool,
    i: int,
    drawdown: float,
    regime_ma_window: int,
    regime_vol_cap: float,
    defensive_exposure: float,
    dd_trigger: float,
    dd_recover: float,
    dd_factor: float,
    dd_reduced: bool,
) -> tuple[float, bool]:
    defensive = False
    if has_bench:
        if regime_ma_window > 0 and i + 1 >= regime_ma_window:
            start = i + 1 - regime_ma_window
            s = 0.0
            all_fin = True
            for p in range(start, i + 1):
                v = bench_close[p]
                if not np.isfinite(v):
                    all_fin = False
                    break
                s += v
            if all_fin and bench_close[i] < s / regime_ma_window:
                defensive = True
        if regime_vol_cap > 0.0 and i >= 20:
            all_pos = True
            for p in range(i - 20, i + 1):
                v = bench_close[p]
                if (not np.isfinite(v)) or v <= 0.0:
                    all_pos = False
                    break
            if all_pos:
                mean_r = 0.0
                rets = np.empty(20, dtype=np.float64)
                for k in range(20):
                    r = bench_close[i - 19 + k] / bench_close[i - 20 + k] - 1.0
                    rets[k] = r
                    mean_r += r
                mean_r /= 20.0
                var_r = 0.0
                for k in range(20):
                    d = rets[k] - mean_r
                    var_r += d * d
                vol = math.sqrt(var_r / 19.0) * math.sqrt(252.0)
                if vol > regime_vol_cap:
                    defensive = True
    if dd_trigger > 0.0:
        new_dd = (drawdown <= -dd_recover) if dd_reduced else (drawdown <= -dd_trigger)
    else:
        new_dd = False
    scale = defensive_exposure if defensive else 1.0
    if new_dd:
        scale *= dd_factor
    return scale, new_dd

def nb_run_panel_core(
    # Panel arrays
    open_raw: np.ndarray,
    high_raw: np.ndarray,
    close_raw: np.ndarray,
    pre_close: np.ndarray,
    signal_close: np.ndarray,
    atr14_raw: np.ndarray,
    volume: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    up_limit: np.ndarray,
    down_limit: np.ndarray,
    share_factor: np.ndarray,
    has_share_factor: bool,
    exec_unavail: np.ndarray,
    has_exec_unavail: bool,
    is_st: np.ndarray,
    has_is_st: bool,
    membership: np.ndarray,
    has_membership: bool,
    investable: np.ndarray,
    sector_ids: np.ndarray,
    num_sectors: int,
    day_ids: np.ndarray,
    day_ymd: np.ndarray,
    is_eod_bar: np.ndarray,
    list_day_idx: np.ndarray,
    delist_day_idx: np.ndarray,
    delist_ymd: np.ndarray,
    step_sizes: np.ndarray,
    star_market: np.ndarray,
    board_normal_rate: np.ndarray,
    act_offsets: np.ndarray,
    act_ex_ymd: np.ndarray,
    act_dividend: np.ndarray,
    act_split: np.ndarray,
    act_pay_ymd: np.ndarray,
    act_recovery: np.ndarray,
    bench_close: np.ndarray,
    has_bench: bool,
    defensive_index: int,
    # Strategy & execution parameters
    scores: np.ndarray,
    indices: np.ndarray,
    rebal_flags: np.ndarray,
    initial_cash: float,
    match_close: bool,
    allow_short: bool,
    is_long_short: bool,
    allow_fractional: bool,
    is_cn_board: bool,
    is_cn_market: bool,
    exclude_st: bool,
    settlement_days: int,
    commission_rate: float,
    min_commission: float,
    buy_stamp_duty: float,
    sell_stamp_duty: float,
    slippage_bps: float,
    adv_limit: float,
    impact_coeff_bps: float,
    borrow_rate: float,
    retry_ttl: int,
    allow_adjusted: bool,
    max_daily_loss_pct: float,
    max_holdings: int,
    stop_loss_pct: float,
    take_profit_pct: float,
    trailing_atr_mult: float,
    max_drawdown_halt_pct: float,
    drift: float,
    max_gross: float,
    pos_cap: float,
    sector_cap: float,
    long_gross: float,
    short_gross: float,
    buy_top_n: int,
    hold_top_m: int,
    short_top_n: int,
    short_hold_top_m: int,
    alloc_code: int,
    score_weight_floor: float,
    regime_ma_window: int,
    regime_vol_cap: float,
    defensive_exposure: float,
    dd_trigger: float,
    dd_recover: float,
    dd_factor: float,
    annual_days: int,
    record_full: bool,
):
    """Run one complete daily panel simulation with O(K) active-set tracking."""
    n_days = indices.shape[0]
    n_syms = open_raw.shape[1]
    sec_has_rows = sector_ids.shape[0] >= open_raw.shape[0]

    # Portfolio state arrays (sparse active tracking)
    qty = np.zeros(n_syms, dtype=np.float64)
    locked_qty = np.zeros(n_syms, dtype=np.float64)
    avg_cost = np.zeros(n_syms, dtype=np.float64)
    entry_fees = np.zeros(n_syms, dtype=np.float64)
    entry_px = np.zeros(n_syms, dtype=np.float64)
    highest_px = np.zeros(n_syms, dtype=np.float64)
    stop_banned_cycle = np.full(n_syms, -1, dtype=np.int32)
    mark = np.full(n_syms, np.nan, dtype=np.float64)
    pos_sf = np.ones(n_syms, dtype=np.float64)
    pos_sf_ymd = np.zeros(n_syms, dtype=np.int32)
    factor_action_ymd = np.zeros(n_syms, dtype=np.int32)
    realized = np.zeros(n_syms, dtype=np.float64)
    activity = np.zeros(n_syms, dtype=np.uint8)

    # Active position set (dense list + O(1) index lookup)
    active_list = np.empty(n_syms, dtype=np.int32)
    active_pos = np.full(n_syms, -1, dtype=np.int32)
    active_cnt = 0

    # Corporate actions, receivables, and delisting claims state
    n_actions = act_ex_ymd.shape[0]
    act_booked = np.zeros(n_actions if n_actions > 0 else 1, dtype=np.uint8)
    retired_symbols = np.zeros(n_syms, dtype=np.uint8)
    retired_list = np.empty(n_syms, dtype=np.int32)
    retired_qty = np.zeros(n_syms, dtype=np.float64)
    retired_reserve = np.zeros(n_syms, dtype=np.float64)
    retired_cnt = 0
    acct_snap = np.empty(n_syms, dtype=np.int32)

    rec_cap = 64
    rec_pay_ymd = np.empty(rec_cap, dtype=np.int32)
    rec_amt = np.empty(rec_cap, dtype=np.float64)
    rec_cnt = 0
    unknown_pay_receivables = 0.0
    total_receivables = 0.0
    prev_account_ymd = 0

    # Traded today sparse list
    traded_today = np.zeros(n_syms, dtype=np.float64)
    traded_list = np.empty(n_syms, dtype=np.int32)
    traded_cnt = 0

    # Retry orders state
    retry_active = np.zeros(n_syms, dtype=np.uint8)
    retry_weight = np.zeros(n_syms, dtype=np.float64)
    retry_expires = np.zeros(n_syms, dtype=np.int32)
    retry_reason = np.zeros(n_syms, dtype=np.int8)
    retry_list = np.empty(n_syms, dtype=np.int32)
    retry_cnt = 0

    # Pending next_open plan
    pend_syms = np.empty(n_syms, dtype=np.int32)
    pend_weights = np.empty(n_syms, dtype=np.float64)
    pend_reasons = np.empty(n_syms, dtype=np.int8)
    pend_cnt = 0

    # Reusable scratch buffers for order execution & rebalance
    ord_syms = np.empty(n_syms, dtype=np.int32)
    ord_weights = np.empty(n_syms, dtype=np.float64)
    ord_expires = np.empty(n_syms, dtype=np.int32)
    ord_reasons = np.empty(n_syms, dtype=np.int8)
    ord_is_retry = np.empty(n_syms, dtype=np.uint8)
    ord_in_set = np.zeros(n_syms, dtype=np.int32)
    ord_init_val = np.empty(n_syms, dtype=np.float64)
    ord_px_cache = np.empty(n_syms, dtype=np.float64)

    sec_abs = np.zeros(num_sectors, dtype=np.float64)
    elig_mask = np.empty(n_syms, dtype=np.uint8)
    forbid_mask = np.zeros(n_syms, dtype=np.uint8)
    sel_longs = np.empty(max(1, buy_top_n), dtype=np.int32)
    sel_shorts = np.empty(max(1, short_top_n), dtype=np.int32)
    max_sel = max(1, buy_top_n + short_top_n + 2)
    act_syms_buf = np.empty(max_sel, dtype=np.int32)
    act_raw_w = np.empty(max_sel, dtype=np.float64)
    act_sec_buf = np.empty(max_sel, dtype=np.int32)
    act_cap_w = np.empty(max_sel, dtype=np.float64)
    target_w_full = np.zeros(n_syms, dtype=np.float64)
    target_touched = np.empty(n_syms, dtype=np.int32)
    plan_present = np.zeros(n_syms, dtype=np.uint8)
    plan_w_map = np.zeros(n_syms, dtype=np.float64)
    plan_reason_map = np.zeros(n_syms, dtype=np.int8)
    risk_exit_syms = np.empty(n_syms, dtype=np.int32)
    risk_exit_reasons = np.empty(n_syms, dtype=np.int8)
    mh_comb_score = np.empty(max_sel, dtype=np.float64)
    mh_comb_sym = np.empty(max_sel, dtype=np.int32)
    mh_comb_side = np.empty(max_sel, dtype=np.int8)

    # Output buffers
    equity_arr = np.empty(n_days, dtype=np.float64)
    cash_arr = np.empty(n_days, dtype=np.float64)
    gross_arr = np.empty(n_days, dtype=np.float64)
    net_arr = np.empty(n_days, dtype=np.float64)
    held_cnt_arr = np.empty(n_days, dtype=np.int32)

    # Dynamic growable arrays for full-mode trades, rejects, holdings, signals, account events
    tr_cap = 256 if record_full else 1
    tr_day = np.empty(tr_cap, dtype=np.int32)
    tr_sym = np.empty(tr_cap, dtype=np.int32)
    tr_side = np.empty(tr_cap, dtype=np.int8)
    tr_px = np.empty(tr_cap, dtype=np.float64)
    tr_sh = np.empty(tr_cap, dtype=np.float64)
    tr_amt = np.empty(tr_cap, dtype=np.float64)
    tr_fee = np.empty(tr_cap, dtype=np.float64)
    tr_pnl = np.empty(tr_cap, dtype=np.float64)
    tr_pnl_pct = np.empty(tr_cap, dtype=np.float64)
    tr_has_pnl = np.empty(tr_cap, dtype=np.uint8)
    tr_reason = np.empty(tr_cap, dtype=np.int8)
    tr_cnt = 0

    rj_cap = 256 if record_full else 1
    rj_day = np.empty(rj_cap, dtype=np.int32)
    rj_sym = np.empty(rj_cap, dtype=np.int32)
    rj_side = np.empty(rj_cap, dtype=np.int8)
    rj_sh = np.empty(rj_cap, dtype=np.float64)
    rj_code = np.empty(rj_cap, dtype=np.int8)
    rj_aux = np.empty(rj_cap, dtype=np.float64)
    rj_cnt = 0

    h_cap = max(1, n_days * 16) if record_full else 1
    hold_offsets = np.zeros(n_days + 1, dtype=np.int64)
    hold_syms = np.empty(h_cap, dtype=np.int32)
    hold_weights = np.empty(h_cap, dtype=np.float64)
    hold_total = 0

    sig_cap = max(1, n_days * 4) if record_full else 1
    sig_days = np.empty(n_days, dtype=np.int32)
    sig_scales = np.empty(n_days, dtype=np.float64)
    sig_offsets = np.zeros(n_days + 1, dtype=np.int64)
    sig_syms = np.empty(sig_cap, dtype=np.int32)
    sig_weights = np.empty(sig_cap, dtype=np.float64)
    sig_day_cnt = 0
    sig_item_cnt = 0

    ev_cap = 32 if record_full else 1
    ev_kind = np.empty(ev_cap, dtype=np.int8)
    ev_day = np.empty(ev_cap, dtype=np.int32)
    ev_sym = np.empty(ev_cap, dtype=np.int32)
    ev_idx = np.empty(ev_cap, dtype=np.int32)
    ev_f1 = np.empty(ev_cap, dtype=np.float64)
    ev_f2 = np.empty(ev_cap, dtype=np.float64)
    ev_f3 = np.empty(ev_cap, dtype=np.float64)
    ev_cnt = 0

    # Scalar accumulators
    cash = initial_cash
    total_fees = 0.0
    total_turnover = 0.0
    total_impact_cost = 0.0
    total_short_borrow_fee = 0.0
    retried_fills = 0
    expired_retries = 0
    trade_count_total = 0
    closed_trade_count = 0
    win_trade_count = 0
    win_pnl_sum = 0.0
    loss_trade_count = 0
    loss_pnl_sum = 0.0
    reject_count_total = 0

    last_unlocked_day = -1
    current_day_id = -1
    day_start_equity = initial_cash
    daily_loss_breached = False
    daily_loss_breach_pct = 0.0

    peak = initial_cash
    dd_reduced = False
    dd_halted = False
    rebal_cycle_id = 0
    no_expire = open_raw.shape[0] + 1_000_000
    has_prev_scale = False
    prev_scale = 0.0
    prev_def_scale = 0.0

    for offset in range(n_days):
        i = indices[offset]
        d_id = day_ids[i]
        sec_row = i if sec_has_rows else 0
        if rebal_flags[offset] == 1:
            rebal_cycle_id += 1

        # ---- begin_day(i) ----
        if d_id != last_unlocked_day:
            last_unlocked_day = d_id
            for a in range(active_cnt):
                locked_qty[active_list[a]] = 0.0

        for t_k in range(traded_cnt):
            traded_today[traded_list[t_k]] = 0.0
        traded_cnt = 0

        # ---- account_session(day) for corporate actions, delistings & receivables ----
        cur_ymd = day_ymd[i]
        if cur_ymd != prev_account_ymd:
            prev_ymd = prev_account_ymd
            prev_account_ymd = cur_ymd
            snap_cnt = active_cnt
            for a in range(snap_cnt):
                acct_snap[a] = active_list[a]
            for a in range(snap_cnt):
                j = acct_snap[a]
                e0 = act_offsets[j]
                e1 = act_offsets[j + 1]
                # 1. Book due dividends & splits (skipped when allow_adjusted=True)
                if (not allow_adjusted) and e0 < e1 and abs(qty[j]) > 0.0:
                    for e in range(e0, e1):
                        ex_y = act_ex_ymd[e]
                        due = (prev_ymd < ex_y <= cur_ymd) if prev_ymd > 0 else (ex_y == cur_ymd)
                        if (not due) or act_booked[e] == 1:
                            continue
                        div_v = act_dividend[e]
                        spl_v = act_split[e]
                        if div_v != 0.0 or spl_v != 1.0:
                            act_booked[e] = 1
                            factor_action_ymd[j] = ex_y
                            q_before = qty[j]
                            credit = q_before * div_v
                            pay_y = act_pay_ymd[e]
                            if credit != 0.0:
                                if pay_y == 0:
                                    unknown_pay_receivables += credit
                                else:
                                    merged_r = False
                                    for r_i in range(rec_cnt):
                                        if rec_pay_ymd[r_i] == pay_y:
                                            rec_amt[r_i] += credit
                                            merged_r = True
                                            break
                                    if not merged_r:
                                        if rec_cnt >= rec_cap:
                                            new_rc = rec_cap * 2
                                            npy = np.empty(new_rc, dtype=np.int32)
                                            nam = np.empty(new_rc, dtype=np.float64)
                                            npy[:rec_cnt] = rec_pay_ymd[:rec_cnt]
                                            nam[:rec_cnt] = rec_amt[:rec_cnt]
                                            rec_pay_ymd, rec_amt = npy, nam
                                            rec_cap = new_rc
                                        rec_pay_ymd[rec_cnt] = pay_y
                                        rec_amt[rec_cnt] = credit
                                        rec_cnt += 1
                                total_receivables += credit
                                realized[j] += credit
                            qty[j] *= spl_v
                            locked_qty[j] *= spl_v
                            if spl_v > 0.0:
                                avg_cost[j] /= spl_v
                                if entry_px[j] > 0.0:
                                    ep_n = (entry_px[j] - div_v) / spl_v
                                    entry_px[j] = ep_n if ep_n > 0.0 else 0.0
                                if highest_px[j] > 0.0:
                                    hp_n = (highest_px[j] - div_v) / spl_v
                                    highest_px[j] = hp_n if hp_n > 0.0 else 0.0
                            if np.isfinite(mark[j]):
                                m_new = (mark[j] - div_v) / spl_v
                                mark[j] = m_new if m_new > 0.0 else 0.0
                            fraction_cash = 0.0
                            if is_cn_board:
                                whole = math.trunc(round(qty[j], 9))
                                ex_mark = mark[j] if np.isfinite(mark[j]) else avg_cost[j]
                                fraction_cash = (qty[j] - whole) * ex_mark
                                cash += fraction_cash
                                qty[j] = whole
                                locked_qty[j] = min(max(0, whole), math.ceil(round(locked_qty[j], 9)))
                            if record_full:
                                if ev_cnt >= ev_cap:
                                    new_cap = ev_cap * 2
                                    nk = np.empty(new_cap, dtype=np.int8)
                                    nd = np.empty(new_cap, dtype=np.int32)
                                    ns = np.empty(new_cap, dtype=np.int32)
                                    ni = np.empty(new_cap, dtype=np.int32)
                                    nf1 = np.empty(new_cap, dtype=np.float64)
                                    nf2 = np.empty(new_cap, dtype=np.float64)
                                    nf3 = np.empty(new_cap, dtype=np.float64)
                                    nk[:ev_cnt] = ev_kind[:ev_cnt]
                                    nd[:ev_cnt] = ev_day[:ev_cnt]
                                    ns[:ev_cnt] = ev_sym[:ev_cnt]
                                    ni[:ev_cnt] = ev_idx[:ev_cnt]
                                    nf1[:ev_cnt] = ev_f1[:ev_cnt]
                                    nf2[:ev_cnt] = ev_f2[:ev_cnt]
                                    nf3[:ev_cnt] = ev_f3[:ev_cnt]
                                    ev_kind, ev_day, ev_sym, ev_idx = nk, nd, ns, ni
                                    ev_f1, ev_f2, ev_f3 = nf1, nf2, nf3
                                    ev_cap = new_cap
                                ev_kind[ev_cnt] = EV_CORP_ACTION
                                ev_day[ev_cnt] = i
                                ev_sym[ev_cnt] = j
                                ev_idx[ev_cnt] = e
                                ev_f1[ev_cnt] = q_before
                                ev_f2[ev_cnt] = fraction_cash
                                ev_f3[ev_cnt] = credit
                                ev_cnt += 1
                # 2. Check delisting isolation & same-day recovery
                has_rec = False
                best_rec_e = -1
                best_rec_y = -1
                for e in range(e0, e1):
                    if act_ex_ymd[e] <= cur_ymd and np.isfinite(act_recovery[e]):
                        if act_ex_ymd[e] >= best_rec_y:
                            best_rec_y = act_ex_ymd[e]
                            best_rec_e = e
                            has_rec = True
                del_y = delist_ymd[j]
                if abs(qty[j]) > 0.0 and ((del_y > 0 and cur_ymd > del_y) or has_rec):
                    last_px = mark[j] if np.isfinite(mark[j]) else avg_cost[j]
                    q_ret = qty[j]
                    val_ret = q_ret * last_px
                    reserve = val_ret if val_ret < 0.0 else 0.0
                    cash += reserve
                    retired_symbols[j] = 1
                    retired_qty[j] = q_ret
                    retired_reserve[j] = reserve
                    retired_list[retired_cnt] = j
                    retired_cnt += 1
                    realized[j] += reserve - q_ret * avg_cost[j] - entry_fees[j]
                    if record_full:
                        if ev_cnt >= ev_cap:
                            new_cap = ev_cap * 2
                            nk = np.empty(new_cap, dtype=np.int8)
                            nd = np.empty(new_cap, dtype=np.int32)
                            ns = np.empty(new_cap, dtype=np.int32)
                            ni = np.empty(new_cap, dtype=np.int32)
                            nf1 = np.empty(new_cap, dtype=np.float64)
                            nf2 = np.empty(new_cap, dtype=np.float64)
                            nf3 = np.empty(new_cap, dtype=np.float64)
                            nk[:ev_cnt] = ev_kind[:ev_cnt]
                            nd[:ev_cnt] = ev_day[:ev_cnt]
                            ns[:ev_cnt] = ev_sym[:ev_cnt]
                            ni[:ev_cnt] = ev_idx[:ev_cnt]
                            nf1[:ev_cnt] = ev_f1[:ev_cnt]
                            nf2[:ev_cnt] = ev_f2[:ev_cnt]
                            nf3[:ev_cnt] = ev_f3[:ev_cnt]
                            ev_kind, ev_day, ev_sym, ev_idx = nk, nd, ns, ni
                            ev_f1, ev_f2, ev_f3 = nf1, nf2, nf3
                            ev_cap = new_cap
                        ev_kind[ev_cnt] = EV_DELIST_ISOLATE
                        ev_day[ev_cnt] = i
                        ev_sym[ev_cnt] = j
                        ev_idx[ev_cnt] = -1
                        ev_f1[ev_cnt] = q_ret
                        ev_f2[ev_cnt] = last_px
                        ev_f3[ev_cnt] = reserve
                        ev_cnt += 1
                    qty[j] = 0.0
                    locked_qty[j] = 0.0
                    avg_cost[j] = 0.0
                    entry_fees[j] = 0.0
                    entry_px[j] = 0.0
                    highest_px[j] = 0.0
                    rm_pos = active_pos[j]
                    if rm_pos >= 0:
                        active_cnt -= 1
                        if rm_pos < active_cnt:
                            moved = active_list[active_cnt]
                            active_list[rm_pos] = moved
                            active_pos[moved] = rm_pos
                        active_pos[j] = -1
            # 3. Settle any retired claims that have a recovery <= cur_ymd
            if retired_cnt > 0:
                new_ret_cnt = 0
                for rk in range(retired_cnt):
                    j = retired_list[rk]
                    e0 = act_offsets[j]
                    e1 = act_offsets[j + 1]
                    has_rec = False
                    best_rec_e = -1
                    best_rec_y = -1
                    for e in range(e0, e1):
                        if act_ex_ymd[e] <= cur_ymd and np.isfinite(act_recovery[e]):
                            if act_ex_ymd[e] >= best_rec_y:
                                best_rec_y = act_ex_ymd[e]
                                best_rec_e = e
                                has_rec = True
                    if has_rec:
                        rec_px = act_recovery[best_rec_e]
                        settlement = retired_qty[j] * rec_px
                        delta_s = settlement - retired_reserve[j]
                        cash += delta_s
                        realized[j] += delta_s
                        retired_qty[j] = 0.0
                        retired_reserve[j] = 0.0
                        if record_full:
                            if ev_cnt >= ev_cap:
                                new_cap = ev_cap * 2
                                nk = np.empty(new_cap, dtype=np.int8)
                                nd = np.empty(new_cap, dtype=np.int32)
                                ns = np.empty(new_cap, dtype=np.int32)
                                ni = np.empty(new_cap, dtype=np.int32)
                                nf1 = np.empty(new_cap, dtype=np.float64)
                                nf2 = np.empty(new_cap, dtype=np.float64)
                                nf3 = np.empty(new_cap, dtype=np.float64)
                                nk[:ev_cnt] = ev_kind[:ev_cnt]
                                nd[:ev_cnt] = ev_day[:ev_cnt]
                                ns[:ev_cnt] = ev_sym[:ev_cnt]
                                ni[:ev_cnt] = ev_idx[:ev_cnt]
                                nf1[:ev_cnt] = ev_f1[:ev_cnt]
                                nf2[:ev_cnt] = ev_f2[:ev_cnt]
                                nf3[:ev_cnt] = ev_f3[:ev_cnt]
                                ev_kind, ev_day, ev_sym, ev_idx = nk, nd, ns, ni
                                ev_f1, ev_f2, ev_f3 = nf1, nf2, nf3
                                ev_cap = new_cap
                            ev_kind[ev_cnt] = EV_DELIST_SETTLE
                            ev_day[ev_cnt] = i
                            ev_sym[ev_cnt] = j
                            ev_idx[ev_cnt] = best_rec_e
                            ev_f1[ev_cnt] = rec_px
                            ev_f2[ev_cnt] = settlement
                            ev_f3[ev_cnt] = 0.0
                            ev_cnt += 1
                    else:
                        retired_list[new_ret_cnt] = j
                        new_ret_cnt += 1
                retired_cnt = new_ret_cnt
            # 4. Settle dated receivables with pay_date <= cur_ymd
            if rec_cnt > 0:
                new_rec_cnt = 0
                for r_i in range(rec_cnt):
                    if rec_pay_ymd[r_i] <= cur_ymd:
                        amt_r = rec_amt[r_i]
                        cash += amt_r
                        total_receivables -= amt_r
                    else:
                        rec_pay_ymd[new_rec_cnt] = rec_pay_ymd[r_i]
                        rec_amt[new_rec_cnt] = rec_amt[r_i]
                        new_rec_cnt += 1
                rec_cnt = new_rec_cnt

        if (not allow_adjusted) and has_share_factor:
            for a in range(active_cnt):
                j = active_list[a]
                if has_exec_unavail and exec_unavail[i, j] == 1:
                    continue
                sf_v = share_factor[i, j]
                if np.isfinite(sf_v) and sf_v > 0.0:
                    prev_sf = pos_sf[j]
                    if abs(sf_v - prev_sf) > 1e-10 * prev_sf and factor_action_ymd[j] <= pos_sf_ymd[j]:
                        ratio = sf_v / prev_sf
                        q_before_factor = qty[j]
                        qty[j] *= ratio
                        locked_qty[j] *= ratio
                        avg_cost[j] /= ratio
                        mark[j] /= ratio
                        fraction_cash = 0.0
                        if is_cn_board:
                            whole = math.trunc(round(qty[j], 9))
                            fraction_cash = (qty[j] - whole) * mark[j]
                            cash += fraction_cash
                            qty[j] = whole
                            locked_qty[j] = min(max(0, whole), math.ceil(round(locked_qty[j], 9)))
                        if ratio > 0.0:
                            if entry_px[j] > 0.0:
                                entry_px[j] /= ratio
                            if highest_px[j] > 0.0:
                                highest_px[j] /= ratio
                        if record_full:
                            if ev_cnt >= ev_cap:
                                new_cap = ev_cap * 2
                                nk = np.empty(new_cap, dtype=np.int8)
                                nd = np.empty(new_cap, dtype=np.int32)
                                ns = np.empty(new_cap, dtype=np.int32)
                                ni = np.empty(new_cap, dtype=np.int32)
                                nf1 = np.empty(new_cap, dtype=np.float64)
                                nf2 = np.empty(new_cap, dtype=np.float64)
                                nf3 = np.empty(new_cap, dtype=np.float64)
                                nk[:ev_cnt] = ev_kind[:ev_cnt]
                                nd[:ev_cnt] = ev_day[:ev_cnt]
                                ns[:ev_cnt] = ev_sym[:ev_cnt]
                                ni[:ev_cnt] = ev_idx[:ev_cnt]
                                nf1[:ev_cnt] = ev_f1[:ev_cnt]
                                nf2[:ev_cnt] = ev_f2[:ev_cnt]
                                nf3[:ev_cnt] = ev_f3[:ev_cnt]
                                ev_kind, ev_day, ev_sym, ev_idx = nk, nd, ns, ni
                                ev_f1, ev_f2, ev_f3 = nf1, nf2, nf3
                                ev_cap = new_cap
                            ev_kind[ev_cnt] = EV_RETURN_FACTOR
                            ev_day[ev_cnt] = i
                            ev_sym[ev_cnt] = j
                            ev_idx[ev_cnt] = -1
                            ev_f1[ev_cnt] = ratio
                            ev_f2[ev_cnt] = q_before_factor
                            ev_f3[ev_cnt] = fraction_cash
                            ev_cnt += 1
                    pos_sf[j] = sf_v
                    pos_sf_ymd[j] = cur_ymd

        mv_mark = 0.0
        for a in range(active_cnt):
            j = active_list[a]
            mk = mark[j]
            if np.isfinite(mk):
                mv_mark += qty[j] * mk
        eq_now = cash + total_receivables + mv_mark
        if d_id != current_day_id:
            current_day_id = d_id
            day_start_equity = eq_now if eq_now > 0.0 else 0.0
            daily_loss_breached = False
            daily_loss_breach_pct = 0.0
        if day_start_equity > 0.0 and max_daily_loss_pct > 0.0:
            loss_d = (day_start_equity - eq_now) / day_start_equity
            if loss_d >= max_daily_loss_pct:
                daily_loss_breached = True
                if loss_d > daily_loss_breach_pct:
                    daily_loss_breach_pct = loss_d

        # ---- execute(i, "next_open", pending) ----
        # Phase 0 = next_open; Phase 1 = close (later if match_close and plan non-empty)
        for phase in range(2):
            if phase == 0:
                use_open = True
                # Merge retry orders + pending plan
                ord_cnt = 0
                for r_k in range(retry_cnt):
                    j = retry_list[r_k]
                    if retry_active[j] == 1:
                        ord_in_set[j] = ord_cnt + 1
                        ord_syms[ord_cnt] = j
                        ord_weights[ord_cnt] = retry_weight[j]
                        ord_expires[ord_cnt] = retry_expires[j]
                        ord_reasons[ord_cnt] = retry_reason[j]
                        ord_is_retry[ord_cnt] = 1
                        ord_cnt += 1
                for p_k in range(pend_cnt):
                    j = pend_syms[p_k]
                    w_p = pend_weights[p_k]
                    r_p = pend_reasons[p_k]
                    e_p = no_expire if r_p == ORD_DD_HALT else (i + retry_ttl)
                    pos_exist = ord_in_set[j] - 1
                    if pos_exist >= 0:
                        ord_weights[pos_exist] = w_p
                        ord_expires[pos_exist] = e_p
                        ord_reasons[pos_exist] = r_p
                        ord_is_retry[pos_exist] = 0
                    else:
                        ord_in_set[j] = ord_cnt + 1
                        ord_syms[ord_cnt] = j
                        ord_weights[ord_cnt] = w_p
                        ord_expires[ord_cnt] = e_p
                        ord_reasons[ord_cnt] = r_p
                        ord_is_retry[ord_cnt] = 0
                        ord_cnt += 1
                for o_k in range(ord_cnt):
                    ord_in_set[ord_syms[o_k]] = 0
                pend_cnt = 0
            else:
                # ---- Mid-day close mark, highest_px tracking, risk exits, regime & rebalance ----
                for a in range(active_cnt):
                    j = active_list[a]
                    c_eff = _eff_field_val(
                        i, j, False, allow_adjusted, True,
                        open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                    )
                    if np.isfinite(c_eff) and c_eff > 0.0:
                        mark[j] = c_eff
                    if qty[j] > 1e-9 and retired_symbols[j] == 0:
                        ex_u_h = (not allow_adjusted) and has_exec_unavail and (exec_unavail[i, j] == 1)
                        if (
                            (not ex_u_h)
                            and is_suspended[i, j] == 0
                            and volume[i, j] > 0.0
                            and i >= list_day_idx[j]
                            and i <= delist_day_idx[j]
                            and np.isfinite(c_eff)
                            and c_eff > 0.0
                        ):
                            h_val = high_raw[i, j]
                            if allow_adjusted:
                                bc_h = close_raw[i, j]
                                sc_h = signal_close[i, j]
                                if np.isfinite(bc_h) and bc_h > 0.0 and np.isfinite(sc_h):
                                    h_val = h_val * (sc_h / bc_h)
                            hi_c = h_val if (np.isfinite(h_val) and h_val > 0.0) else c_eff
                            if c_eff > hi_c:
                                hi_c = c_eff
                            if hi_c > highest_px[j]:
                                highest_px[j] = hi_c

                mv_close = 0.0
                for a in range(active_cnt):
                    j = active_list[a]
                    mk = mark[j]
                    if np.isfinite(mk):
                        mv_close += qty[j] * mk
                eq_close = cash + total_receivables + mv_close
                if day_start_equity > 0.0 and max_daily_loss_pct > 0.0:
                    loss_d = (day_start_equity - eq_close) / day_start_equity
                    if loss_d >= max_daily_loss_pct:
                        daily_loss_breached = True
                        if loss_d > daily_loss_breach_pct:
                            daily_loss_breach_pct = loss_d
                if eq_close > peak:
                    peak = eq_close
                if max_drawdown_halt_pct > 0.0 and peak > 0.0 and (peak - eq_close) / peak >= max_drawdown_halt_pct:
                    dd_halted = True
                dd_val = (eq_close / peak - 1.0) if peak > 0.0 else 0.0
                scale, dd_reduced = _regime_scale_nb(
                    bench_close, has_bench, i, dd_val,
                    regime_ma_window, regime_vol_cap, defensive_exposure,
                    dd_trigger, dd_recover, dd_factor, dd_reduced,
                )
                dd_scale = dd_factor if dd_reduced else 1.0
                def_scale = dd_scale - scale
                if def_scale < 0.0:
                    def_scale = 0.0

                regime_changed = (not has_prev_scale) or (scale != prev_scale) or (def_scale != prev_def_scale)
                has_prev_scale = True
                prev_scale = scale
                prev_def_scale = def_scale

                ord_cnt = 0
                if dd_halted:
                    new_rc_h = 0
                    for r_k in range(retry_cnt):
                        j = retry_list[r_k]
                        if retry_active[j] == 0:
                            continue
                        if retry_weight[j] != 0.0:
                            retry_active[j] = 0
                        else:
                            retry_expires[j] = no_expire
                            retry_reason[j] = ORD_DD_HALT
                            retry_list[new_rc_h] = j
                            new_rc_h += 1
                    retry_cnt = new_rc_h
                    kept_cnt = 0
                    for a in range(active_cnt):
                        j = active_list[a]
                        if abs(qty[j]) > 1e-12:
                            if match_close:
                                retry_active[j] = 0
                                pend_syms[kept_cnt] = j
                                pend_weights[kept_cnt] = 0.0
                                pend_reasons[kept_cnt] = ORD_DD_HALT
                                kept_cnt += 1
                            elif retry_active[j] == 0:
                                pend_syms[kept_cnt] = j
                                pend_weights[kept_cnt] = 0.0
                                pend_reasons[kept_cnt] = ORD_DD_HALT
                                kept_cnt += 1
                    if match_close and kept_cnt > 0:
                        use_open = False
                        ord_cnt = kept_cnt
                        for p_k in range(kept_cnt):
                            ord_syms[p_k] = pend_syms[p_k]
                            ord_weights[p_k] = 0.0
                            ord_expires[p_k] = no_expire
                            ord_reasons[p_k] = ORD_DD_HALT
                            ord_is_retry[p_k] = 0
                        pend_cnt = 0
                    else:
                        pend_cnt = kept_cnt
                        ord_cnt = 0
                else:
                    # Evaluate single-stock daily risk exits (stop-loss, take-profit, ATR trailing stop)
                    risk_exit_cnt = 0
                    has_pos_risk = (stop_loss_pct > 0.0) or (take_profit_pct > 0.0) or (trailing_atr_mult > 0.0)
                    if has_pos_risk and active_cnt > 0:
                        for a in range(active_cnt):
                            j = active_list[a]
                            if qty[j] <= 1e-9 or entry_px[j] <= 0.0:
                                continue
                            if settlement_days >= 1:
                                sell_j = qty[j] - locked_qty[j]
                                if sell_j <= 1e-9:
                                    continue
                            ex_u_r = (not allow_adjusted) and has_exec_unavail and (exec_unavail[i, j] == 1)
                            if ex_u_r:
                                continue
                            c_px_r = _eff_field_val(
                                i, j, False, allow_adjusted, True,
                                open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                            )
                            if (
                                retired_symbols[j] == 1
                                or is_suspended[i, j] == 1
                                or (not np.isfinite(c_px_r))
                                or c_px_r <= 0.0
                                or (not (volume[i, j] > 0.0))
                                or i < list_day_idx[j]
                                or i > delist_day_idx[j]
                            ):
                                continue
                            scale_r = 1.0
                            if allow_adjusted and np.isfinite(close_raw[i, j]) and close_raw[i, j] > 0.0:
                                scale_r = signal_close[i, j] / close_raw[i, j]
                            if is_cn_board:
                                ul_r = up_limit[i, j] * scale_r
                                dl_r = down_limit[i, j] * scale_r
                                if (not np.isfinite(ul_r)) or (not np.isfinite(dl_r)):
                                    rate_r = board_normal_rate[j]
                                    if np.isfinite(rate_r):
                                        st_r = int(is_st[i, j]) if has_is_st else 0
                                        dl_r = _cn_fallback_limit(pre_close[i, j], rate_r, st_r, False) * scale_r
                                    else:
                                        dl_r = np.nan
                                if np.isfinite(dl_r) and dl_r > 0.0 and abs(c_px_r - dl_r) <= 1e-4:
                                    continue
                            r_code_hit = 0
                            if stop_loss_pct > 0.0 and c_px_r <= entry_px[j] * (1.0 - stop_loss_pct):
                                r_code_hit = ORD_STOP_LOSS
                            elif take_profit_pct > 0.0 and c_px_r >= entry_px[j] * (1.0 + take_profit_pct):
                                r_code_hit = ORD_TAKE_PROFIT
                            elif trailing_atr_mult > 0.0 and highest_px[j] > 0.0:
                                atr_v = atr14_raw[i, j] * scale_r
                                if np.isfinite(atr_v) and atr_v > 0.0 and c_px_r <= highest_px[j] - trailing_atr_mult * atr_v:
                                    r_code_hit = ORD_TRAILING_STOP
                            if r_code_hit > 0:
                                risk_exit_syms[risk_exit_cnt] = j
                                risk_exit_reasons[risk_exit_cnt] = r_code_hit
                                risk_exit_cnt += 1
                                stop_banned_cycle[j] = rebal_cycle_id
                                if retry_active[j] == 1 and retry_weight[j] != 0.0:
                                    retry_active[j] = 0

                    plan_cnt = 0
                    if rebal_flags[offset] == 1 or regime_changed:
                        # Build eligible mask for row i
                        avail_finite = 0
                        for j in range(n_syms):
                            ok_m = investable[j] == 1
                            if ok_m and has_membership:
                                ok_m = membership[i, j] == 1
                            if ok_m and is_cn_market and exclude_st:
                                if has_is_st and is_st[i, j] == 1:
                                    ok_m = False
                            if ok_m and has_pos_risk:
                                if stop_banned_cycle[j] == rebal_cycle_id:
                                    ok_m = False
                                elif retry_active[j] == 1 and retry_reason[j] >= ORD_STOP_LOSS:
                                    ok_m = False
                            if ok_m and np.isfinite(scores[i, j]):
                                elig_mask[j] = 1
                                avail_finite += 1
                            else:
                                elig_mask[j] = 0

                        top_use = buy_top_n
                        if is_long_short and top_use > 0 and short_top_n > 0:
                            if avail_finite < top_use + short_top_n:
                                scaled_top = int(round(avail_finite * top_use / float(top_use + short_top_n)))
                                if scaled_top < 1:
                                    scaled_top = 1
                                if scaled_top < top_use:
                                    top_use = scaled_top

                        n_long = _select_hysteresis_nb(
                            scores[i], 1.0, n_syms, elig_mask, forbid_mask, False,
                            qty, 1.0, top_use, hold_top_m, sel_longs,
                        )
                        n_short = 0
                        if is_long_short and short_top_n > 0:
                            for p in range(n_long):
                                forbid_mask[sel_longs[p]] = 1
                            n_short = _select_hysteresis_nb(
                                scores[i], -1.0, n_syms, elig_mask, forbid_mask, True,
                                qty, -1.0, short_top_n, short_hold_top_m, sel_shorts,
                            )
                            for p in range(n_long):
                                forbid_mask[sel_longs[p]] = 0

                        # S3-02 maxHoldings truncation by score before weight normalization
                        if max_holdings > 0:
                            if not is_long_short:
                                cap_n = max_holdings
                                if (
                                    defensive_index >= 0
                                    and def_scale > 0.0
                                    and long_gross > 0.0
                                    and np.isfinite(close_raw[i, defensive_index])
                                    and n_long >= max_holdings
                                ):
                                    def_in = False
                                    for p in range(n_long):
                                        if sel_longs[p] == defensive_index:
                                            def_in = True
                                            break
                                    if not def_in:
                                        cap_n = max_holdings - 1 if max_holdings > 1 else 0
                                if n_long > cap_n:
                                    for p in range(1, n_long):
                                        kj = sel_longs[p]
                                        ks = scores[i, kj]
                                        q = p - 1
                                        while q >= 0 and (
                                            scores[i, sel_longs[q]] < ks
                                            or (scores[i, sel_longs[q]] == ks and sel_longs[q] > kj)
                                        ):
                                            sel_longs[q + 1] = sel_longs[q]
                                            q -= 1
                                        sel_longs[q + 1] = kj
                                    n_long = cap_n
                            elif n_long + n_short > max_holdings:
                                c_tot = 0
                                for p in range(n_long):
                                    jj = sel_longs[p]
                                    mh_comb_score[c_tot] = scores[i, jj]
                                    mh_comb_sym[c_tot] = jj
                                    mh_comb_side[c_tot] = 1
                                    c_tot += 1
                                for p in range(n_short):
                                    jj = sel_shorts[p]
                                    mh_comb_score[c_tot] = -scores[i, jj]
                                    mh_comb_sym[c_tot] = jj
                                    mh_comb_side[c_tot] = -1
                                    c_tot += 1
                                for p in range(1, c_tot):
                                    kv = mh_comb_score[p]
                                    kj = mh_comb_sym[p]
                                    ksd = mh_comb_side[p]
                                    q = p - 1
                                    while q >= 0 and (
                                        mh_comb_score[q] < kv
                                        or (
                                            mh_comb_score[q] == kv
                                            and (mh_comb_sym[q] > kj or (mh_comb_sym[q] == kj and mh_comb_side[q] < ksd))
                                        )
                                    ):
                                        mh_comb_score[q + 1] = mh_comb_score[q]
                                        mh_comb_sym[q + 1] = mh_comb_sym[q]
                                        mh_comb_side[q + 1] = mh_comb_side[q]
                                        q -= 1
                                    mh_comb_score[q + 1] = kv
                                    mh_comb_sym[q + 1] = kj
                                    mh_comb_side[q + 1] = ksd
                                n_long = 0
                                n_short = 0
                                for p in range(max_holdings):
                                    if mh_comb_side[p] == 1:
                                        sel_longs[n_long] = mh_comb_sym[p]
                                        n_long += 1
                                    else:
                                        sel_shorts[n_short] = mh_comb_sym[p]
                                        n_short += 1

                        n_act = 0
                        # Allocate long leg
                        if n_long > 0 and long_gross > 0.0:
                            if alloc_code == ALLOC_SCORE:
                                s_min = scores[i, sel_longs[0]]
                                s_max = s_min
                                for p in range(1, n_long):
                                    sv = scores[i, sel_longs[p]]
                                    if sv < s_min:
                                        s_min = sv
                                    if sv > s_max:
                                        s_max = sv
                                floor_v = score_weight_floor if score_weight_floor > 1e-12 else 1e-12
                                w_sum = 0.0
                                for p in range(n_long):
                                    sv = scores[i, sel_longs[p]]
                                    sc_v = (sv - s_min) / (s_max - s_min) if s_max > s_min else 1.0
                                    if sc_v < floor_v:
                                        sc_v = floor_v
                                    act_raw_w[n_act + p] = sc_v
                                    w_sum += sc_v
                                for p in range(n_long):
                                    j = sel_longs[p]
                                    act_syms_buf[n_act] = j
                                    act_raw_w[n_act] = (act_raw_w[n_act] / w_sum) * long_gross
                                    act_sec_buf[n_act] = sector_ids[sec_row, j]
                                    n_act += 1
                            else:
                                eq_w = long_gross / float(n_long)
                                for p in range(n_long):
                                    j = sel_longs[p]
                                    act_syms_buf[n_act] = j
                                    act_raw_w[n_act] = eq_w
                                    act_sec_buf[n_act] = sector_ids[sec_row, j]
                                    n_act += 1

                        # Allocate short leg
                        if n_short > 0 and short_gross > 0.0:
                            if alloc_code == ALLOC_SCORE:
                                s_min = -scores[i, sel_shorts[0]]
                                s_max = s_min
                                for p in range(1, n_short):
                                    sv = -scores[i, sel_shorts[p]]
                                    if sv < s_min:
                                        s_min = sv
                                    if sv > s_max:
                                        s_max = sv
                                floor_v = score_weight_floor if score_weight_floor > 1e-12 else 1e-12
                                w_sum = 0.0
                                for p in range(n_short):
                                    sv = -scores[i, sel_shorts[p]]
                                    sc_v = (sv - s_min) / (s_max - s_min) if s_max > s_min else 1.0
                                    if sc_v < floor_v:
                                        sc_v = floor_v
                                    act_raw_w[n_act + p] = sc_v
                                    w_sum += sc_v
                                for p in range(n_short):
                                    j = sel_shorts[p]
                                    act_syms_buf[n_act] = j
                                    act_raw_w[n_act] = -(act_raw_w[n_act] / w_sum) * short_gross
                                    act_sec_buf[n_act] = sector_ids[sec_row, j]
                                    n_act += 1
                            else:
                                eq_w = -short_gross / float(n_short)
                                for p in range(n_short):
                                    j = sel_shorts[p]
                                    act_syms_buf[n_act] = j
                                    act_raw_w[n_act] = eq_w
                                    act_sec_buf[n_act] = sector_ids[sec_row, j]
                                    n_act += 1

                        raw_gross = 0.0
                        for k in range(n_act):
                            raw_gross += abs(act_raw_w[k])
                        gross = raw_gross if raw_gross < max_gross else max_gross

                        touched_cnt = 0
                        if n_act > 0:
                            _apply_weight_constraints_nb(
                                act_raw_w, act_sec_buf, n_act, num_sectors, pos_cap, sector_cap, gross, act_cap_w
                            )
                            if is_long_short and short_gross > 0.0 and long_gross > 0.0:
                                for leg_sign in (1.0, -1.0):
                                    desired_leg = long_gross if leg_sign > 0.0 else short_gross
                                    other_desired = short_gross if leg_sign > 0.0 else long_gross
                                    used_leg = 0.0
                                    used_other = 0.0
                                    for k in range(n_act):
                                        if act_cap_w[k] * leg_sign > 0.0:
                                            used_leg += abs(act_cap_w[k])
                                        elif act_cap_w[k] * leg_sign < 0.0:
                                            used_other += abs(act_cap_w[k])
                                    allowed_leg = used_other * desired_leg / other_desired
                                    if used_leg > allowed_leg and used_leg > 0.0:
                                        ratio_leg = allowed_leg / used_leg
                                        for k in range(n_act):
                                            if act_cap_w[k] * leg_sign > 0.0:
                                                act_cap_w[k] *= ratio_leg
                            for k in range(n_act):
                                w_s = act_cap_w[k] * scale
                                if w_s != 0.0:
                                    j = act_syms_buf[k]
                                    target_w_full[j] = w_s
                                    target_touched[touched_cnt] = j
                                    touched_cnt += 1

                        # Optional defensive asset allocation
                        if (
                            defensive_index >= 0
                            and (not is_long_short)
                            and def_scale > 0.0
                            and gross > 0.0
                            and np.isfinite(close_raw[i, defensive_index])
                        ):
                            dj = defensive_index
                            d_sec = sector_ids[sec_row, dj]
                            sec_used_d = 0.0
                            tot_used_d = 0.0
                            for k in range(touched_cnt):
                                tj = target_touched[k]
                                aw = abs(target_w_full[tj])
                                tot_used_d += aw
                                if sector_ids[sec_row, tj] == d_sec:
                                    sec_used_d += aw
                            room_d = pos_cap - target_w_full[dj]
                            r2 = sector_cap - sec_used_d
                            r3 = max_gross - tot_used_d
                            if r2 < room_d:
                                room_d = r2
                            if r3 < room_d:
                                room_d = r3
                            add_d = gross * def_scale
                            if room_d < add_d:
                                add_d = room_d
                            if add_d > 0.0:
                                if target_w_full[dj] == 0.0:
                                    target_touched[touched_cnt] = dj
                                    touched_cnt += 1
                                target_w_full[dj] += add_d

                        # Record screener signal history if full mode
                        if record_full:
                            sig_days[sig_day_cnt] = i
                            sig_scales[sig_day_cnt] = scale
                            sig_offsets[sig_day_cnt] = sig_item_cnt
                            for p in range(1, touched_cnt):
                                kv = target_touched[p]
                                q = p - 1
                                while q >= 0 and target_touched[q] > kv:
                                    target_touched[q + 1] = target_touched[q]
                                    q -= 1
                                target_touched[q + 1] = kv
                            for k in range(touched_cnt):
                                tj = target_touched[k]
                                if target_w_full[tj] != 0.0:
                                    if sig_item_cnt >= sig_cap:
                                        new_cap = sig_cap * 2
                                        ns = np.empty(new_cap, dtype=np.int32)
                                        nw = np.empty(new_cap, dtype=np.float64)
                                        ns[:sig_item_cnt] = sig_syms[:sig_item_cnt]
                                        nw[:sig_item_cnt] = sig_weights[:sig_item_cnt]
                                        sig_syms, sig_weights = ns, nw
                                        sig_cap = new_cap
                                    sig_syms[sig_item_cnt] = tj
                                    sig_weights[sig_item_cnt] = target_w_full[tj]
                                    sig_item_cnt += 1
                            sig_day_cnt += 1
                            sig_offsets[sig_day_cnt] = sig_item_cnt

                        # Build candidate rebalance plan over union(target_touched, active_list)
                        for k in range(touched_cnt):
                            j = target_touched[k]
                            tw = target_w_full[j]
                            cw = (qty[j] * mark[j] / eq_close) if (eq_close > 0.0 and np.isfinite(mark[j])) else 0.0
                            if abs(tw) > 1e-12 or abs(qty[j]) > 1e-12:
                                dl = abs(tw - cw)
                                if dl > 1e-12 and (dl >= drift or tw == 0.0 or cw == 0.0 or tw * cw < 0.0):
                                    plan_present[j] = 1
                                    plan_w_map[j] = tw
                                    plan_reason_map[j] = ORD_REBAL
                                    pend_syms[plan_cnt] = j
                                    plan_cnt += 1
                        for a in range(active_cnt):
                            j = active_list[a]
                            if plan_present[j] == 0 and abs(target_w_full[j]) <= 1e-12 and abs(qty[j]) > 1e-12:
                                cw = (qty[j] * mark[j] / eq_close) if (eq_close > 0.0 and np.isfinite(mark[j])) else 0.0
                                dl = abs(cw)
                                if dl > 1e-12:
                                    plan_present[j] = 1
                                    plan_w_map[j] = 0.0
                                    plan_reason_map[j] = ORD_REBAL
                                    pend_syms[plan_cnt] = j
                                    plan_cnt += 1

                        # Reset target_w_full sparse entries
                        for k in range(touched_cnt):
                            target_w_full[target_touched[k]] = 0.0

                        # Reconcile with existing retry queue (preserving risk-exit retries)
                        tol_agree = drift if drift > 1e-12 else 1e-12
                        new_retry_cnt = 0
                        for r_k in range(retry_cnt):
                            j = retry_list[r_k]
                            if retry_active[j] == 0:
                                continue
                            if retry_reason[j] >= ORD_STOP_LOSS:
                                plan_present[j] = 0
                                retry_list[new_retry_cnt] = j
                                new_retry_cnt += 1
                                continue
                            if plan_present[j] == 0 or abs(plan_w_map[j] - retry_weight[j]) >= tol_agree:
                                retry_active[j] = 0
                            else:
                                plan_present[j] = 0
                                retry_list[new_retry_cnt] = j
                                new_retry_cnt += 1
                        retry_cnt = new_retry_cnt

                    # Merge risk exits (taking priority over rebalance)
                    for rk in range(risk_exit_cnt):
                        j = risk_exit_syms[rk]
                        rc = risk_exit_reasons[rk]
                        if retry_active[j] == 1 and retry_weight[j] == 0.0:
                            retry_reason[j] = rc
                            plan_present[j] = 0
                        else:
                            retry_active[j] = 0
                            if plan_present[j] == 0:
                                pend_syms[plan_cnt] = j
                                plan_cnt += 1
                            plan_present[j] = 1
                            plan_w_map[j] = 0.0
                            plan_reason_map[j] = rc
                    if risk_exit_cnt > 0:
                        new_rc_rk = 0
                        for r_k in range(retry_cnt):
                            rj = retry_list[r_k]
                            if retry_active[rj] == 1:
                                retry_list[new_rc_rk] = rj
                                new_rc_rk += 1
                        retry_cnt = new_rc_rk

                    # Compact surviving plan into pend_syms / pend_weights / pend_reasons (or ord_* for close mode)
                    kept_cnt = 0
                    for p_k in range(plan_cnt):
                        j = pend_syms[p_k]
                        if plan_present[j] == 1:
                            plan_present[j] = 0
                            pend_syms[kept_cnt] = j
                            pend_weights[kept_cnt] = plan_w_map[j]
                            pend_reasons[kept_cnt] = plan_reason_map[j]
                            kept_cnt += 1

                    if match_close and kept_cnt > 0:
                        use_open = False
                        ord_cnt = kept_cnt
                        for p_k in range(kept_cnt):
                            ord_syms[p_k] = pend_syms[p_k]
                            ord_weights[p_k] = pend_weights[p_k]
                            ord_reasons[p_k] = pend_reasons[p_k]
                            ord_expires[p_k] = no_expire if pend_reasons[p_k] == ORD_DD_HALT else (i + retry_ttl)
                            ord_is_retry[p_k] = 0
                        pend_cnt = 0
                    else:
                        pend_cnt = kept_cnt
                        ord_cnt = 0

            # ---- Execute orders if any (both phase 0 next_open and phase 1 close) ----
            # Compute active mark-to-market & incremental exposure totals
            if ord_cnt == 0:
                continue

            mv_sum = 0.0
            gross_abs = 0.0
            for a in range(active_cnt):
                j = active_list[a]
                px_raw = _eff_field_val(
                    i, j, use_open, allow_adjusted, True,
                    open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                )
                px_j = px_raw if (np.isfinite(px_raw) and px_raw > 0.0) else mark[j]
                val_j = qty[j] * px_j if np.isfinite(px_j) else 0.0
                mv_sum += val_j
                av = abs(val_j)
                gross_abs += av
                sec_abs[sector_ids[sec_row, j]] += av

            eq_exec = cash + total_receivables + mv_sum
            if day_start_equity > 0.0 and max_daily_loss_pct > 0.0:
                loss_d = (day_start_equity - eq_exec) / day_start_equity
                if loss_d >= max_daily_loss_pct:
                    daily_loss_breached = True
                    if loss_d > daily_loss_breach_pct:
                        daily_loss_breach_pct = loss_d

            if eq_exec <= 0.0:
                for a in range(active_cnt):
                    sec_abs[sector_ids[sec_row, active_list[a]]] = 0.0
                continue

            # Cache initial prices & initial_values for each order symbol and sort orders
            for o_k in range(ord_cnt):
                j = ord_syms[o_k]
                is_held = abs(qty[j]) > 0.0
                px_raw = _eff_field_val(
                    i, j, use_open, allow_adjusted, is_held,
                    open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                )
                if np.isfinite(px_raw) and px_raw > 0.0:
                    px_j = px_raw
                else:
                    px_j = mark[j] if is_held else _last_valid_mark(
                        offset, j, indices, allow_adjusted,
                        open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                    )
                ord_px_cache[o_k] = px_j
                ord_init_val[o_k] = qty[j] * px_j if (is_held and np.isfinite(px_j)) else 0.0

            # Sort orders by (weight * eq_exec >= init_val, init_val == 0.0, sym_idx)
            for p in range(1, ord_cnt):
                ks = ord_syms[p]
                kw = ord_weights[p]
                ke = ord_expires[p]
                kr = ord_reasons[p]
                ki = ord_is_retry[p]
                kv = ord_init_val[p]
                kpx = ord_px_cache[p]
                k1 = 1 if (kw * eq_exec >= kv) else 0
                k2 = 1 if (kv == 0.0) else 0
                q = p - 1
                while q >= 0:
                    q1 = 1 if (ord_weights[q] * eq_exec >= ord_init_val[q]) else 0
                    q2 = 1 if (ord_init_val[q] == 0.0) else 0
                    if (q1 > k1) or (q1 == k1 and (q2 > k2 or (q2 == k2 and ord_syms[q] > ks))):
                        ord_syms[q + 1] = ord_syms[q]
                        ord_weights[q + 1] = ord_weights[q]
                        ord_expires[q + 1] = ord_expires[q]
                        ord_reasons[q + 1] = ord_reasons[q]
                        ord_is_retry[q + 1] = ord_is_retry[q]
                        ord_init_val[q + 1] = ord_init_val[q]
                        ord_px_cache[q + 1] = ord_px_cache[q]
                        q -= 1
                    else:
                        break
                ord_syms[q + 1] = ks
                ord_weights[q + 1] = kw
                ord_expires[q + 1] = ke
                ord_reasons[q + 1] = kr
                ord_is_retry[q + 1] = ki
                ord_init_val[q + 1] = kv
                ord_px_cache[q + 1] = kpx

            # Execute each order in sorted sequence
            for o_k in range(ord_cnt):
                j = ord_syms[o_k]
                ow = ord_weights[o_k]
                oexp = ord_expires[o_k]
                oreas = ord_reasons[o_k]
                is_ret = ord_is_retry[o_k] == 1
                px_j = ord_px_cache[o_k]

                if is_ret and i > oexp:
                    expired_retries += 1
                    retry_active[j] = 0
                    continue

                if dd_halted and ow != 0.0:
                    retry_active[j] = 0
                    continue

                if has_membership and investable[j] == 1 and membership[i, j] == 0:
                    ow = 0.0
                    oreas = ORD_INDEX_EXIT

                eq_cur = cash + total_receivables + mv_sum
                if day_start_equity > 0.0 and max_daily_loss_pct > 0.0:
                    loss_d = (day_start_equity - eq_cur) / day_start_equity
                    if loss_d >= max_daily_loss_pct:
                        daily_loss_breached = True
                        if loss_d > daily_loss_breach_pct:
                            daily_loss_breach_pct = loss_d
                if eq_cur <= 0.0:
                    break

                cur_val = qty[j] * px_j if np.isfinite(px_j) else 0.0
                target_val = ow * eq_cur
                delta = target_val - cur_val
                if abs(delta) < 1e-6:
                    retry_active[j] = 0
                    continue

                side = 1 if delta > 0.0 else -1
                is_held_j = abs(qty[j]) > 0.0
                raw_px = _eff_field_val(
                    i, j, use_open, allow_adjusted, is_held_j,
                    open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
                )

                # Daily loss halt enforcement
                if daily_loss_breached:
                    if cur_val * target_val < 0.0:
                        allowed = 0.0
                    elif abs(target_val) > abs(cur_val) + 1e-6:
                        allowed = cur_val
                    else:
                        allowed = target_val
                    if allowed != target_val:
                        open_sh = abs(target_val - allowed) / px_j if (np.isfinite(px_j) and px_j > 0.0) else 0.0
                        reject_count_total += 1
                        if record_full:
                            if rj_cnt >= rj_cap:
                                new_cap = rj_cap * 2
                                nd = np.empty(new_cap, dtype=np.int32)
                                ns = np.empty(new_cap, dtype=np.int32)
                                nsi = np.empty(new_cap, dtype=np.int8)
                                nsh = np.empty(new_cap, dtype=np.float64)
                                nc = np.empty(new_cap, dtype=np.int8)
                                na = np.empty(new_cap, dtype=np.float64)
                                nd[:rj_cnt] = rj_day[:rj_cnt]
                                ns[:rj_cnt] = rj_sym[:rj_cnt]
                                nsi[:rj_cnt] = rj_side[:rj_cnt]
                                nsh[:rj_cnt] = rj_sh[:rj_cnt]
                                nc[:rj_cnt] = rj_code[:rj_cnt]
                                na[:rj_cnt] = rj_aux[:rj_cnt]
                                rj_day, rj_sym, rj_side, rj_sh, rj_code, rj_aux = nd, ns, nsi, nsh, nc, na
                                rj_cap = new_cap
                            rj_day[rj_cnt] = i
                            rj_sym[rj_cnt] = j
                            rj_side[rj_cnt] = side
                            rj_sh[rj_cnt] = open_sh
                            rj_code[rj_cnt] = REJ_DAILY_LOSS
                            rj_aux[rj_cnt] = daily_loss_breach_pct
                            rj_cnt += 1
                        if allowed == cur_val:
                            retry_active[j] = 0
                            continue
                        ow = 0.0
                        delta = -cur_val

                # Bar tradability & market reject checks
                ex_unavail_j = (not allow_adjusted) and has_exec_unavail and (exec_unavail[i, j] == 1)
                susp_j = (
                    retired_symbols[j] == 1
                    or is_suspended[i, j] == 1
                    or (not np.isfinite(raw_px))
                    or raw_px <= 0.0
                    or (not (volume[i, j] > 0.0))
                    or i < list_day_idx[j]
                    or i > delist_day_idx[j]
                )
                ref_amt = (amount[i - 1, j] if i > 0 else 0.0) if use_open else amount[i, j]
                if (not np.isfinite(ref_amt)) or ref_amt <= 0.0:
                    ref_amt = 0.0

                rej_code = REJ_NONE
                rej_aux_val = 0.0
                bar_ul = np.nan
                bar_dl = np.nan
                if (not np.isfinite(raw_px)) or susp_j:
                    rej_code = REJ_SUSPENDED
                elif adv_limit > 0.0 and ref_amt <= 0.0:
                    rej_code = REJ_NO_ADV
                elif ex_unavail_j:
                    rej_code = REJ_EXEC_UNAVAIL
                elif is_cn_board:
                    scale_lim = 1.0
                    if allow_adjusted and np.isfinite(close_raw[i, j]) and close_raw[i, j] > 0.0:
                        scale_lim = signal_close[i, j] / close_raw[i, j]
                    ul = up_limit[i, j] * scale_lim
                    dl_lim = down_limit[i, j] * scale_lim
                    if (not np.isfinite(ul)) or (not np.isfinite(dl_lim)):
                        rate_j = board_normal_rate[j]
                        if np.isfinite(rate_j):
                            st_v = int(is_st[i, j]) if has_is_st else 0
                            ul = _cn_fallback_limit(pre_close[i, j], rate_j, st_v, True) * scale_lim
                            dl_lim = _cn_fallback_limit(pre_close[i, j], rate_j, st_v, False) * scale_lim
                        else:
                            ul = np.nan
                            dl_lim = np.nan
                    if (np.isfinite(dl_lim) and raw_px < dl_lim - 1e-4) or (np.isfinite(ul) and raw_px > ul + 1e-4):
                        ul = np.nan
                        dl_lim = np.nan
                    bar_ul = ul
                    bar_dl = dl_lim
                    if side == 1 and np.isfinite(ul) and ul > 0.0 and raw_px >= ul - 1e-4:
                        rej_code = REJ_LIMIT_UP
                        rej_aux_val = ul
                    elif side == -1 and np.isfinite(dl_lim) and dl_lim > 0.0 and raw_px <= dl_lim + 1e-4:
                        rej_code = REJ_LIMIT_DOWN
                        rej_aux_val = dl_lim

                original_qty = qty[j]
                locked = side == -1 and original_qty > 0.0 and locked_qty[j] > 1e-9
                sellable = (original_qty - locked_qty[j]) if original_qty > 0.0 else 0.0
                if sellable < 0.0:
                    sellable = 0.0
                if locked and sellable <= 1e-9:
                    rej_code = REJ_T_PLUS_1
                if (
                    rej_code == REJ_NONE
                    and max_holdings > 0
                    and abs(original_qty) <= 1e-12
                    and ow != 0.0
                    and active_cnt >= max_holdings
                ):
                    rej_code = REJ_MAX_HOLDINGS
                    rej_aux_val = float(max_holdings)

                filled = False
                filled_qty = 0.0
                cap = -1.0
                step_j = 1.0 if star_market[j] else step_sizes[j]

                if rej_code != REJ_NONE:
                    req_sh_r = abs(delta) / px_j if (np.isfinite(px_j) and px_j > 0.0) else 0.0
                    reject_count_total += 1
                    if record_full:
                        if rj_cnt >= rj_cap:
                            new_cap = rj_cap * 2
                            nd = np.empty(new_cap, dtype=np.int32)
                            ns = np.empty(new_cap, dtype=np.int32)
                            nsi = np.empty(new_cap, dtype=np.int8)
                            nsh = np.empty(new_cap, dtype=np.float64)
                            nc = np.empty(new_cap, dtype=np.int8)
                            na = np.empty(new_cap, dtype=np.float64)
                            nd[:rj_cnt] = rj_day[:rj_cnt]
                            ns[:rj_cnt] = rj_sym[:rj_cnt]
                            nsi[:rj_cnt] = rj_side[:rj_cnt]
                            nsh[:rj_cnt] = rj_sh[:rj_cnt]
                            nc[:rj_cnt] = rj_code[:rj_cnt]
                            na[:rj_cnt] = rj_aux[:rj_cnt]
                            rj_day, rj_sym, rj_side, rj_sh, rj_code, rj_aux = nd, ns, nsi, nsh, nc, na
                            rj_cap = new_cap
                        rj_day[rj_cnt] = i
                        rj_sym[rj_cnt] = j
                        rj_side[rj_cnt] = side
                        rj_sh[rj_cnt] = req_sh_r
                        rj_code[rj_cnt] = rej_code
                        rj_aux[rj_cnt] = rej_aux_val
                        rj_cnt += 1
                else:
                    if adv_limit > 0.0:
                        cap = adv_limit * ref_amt - traded_today[j]
                        if cap < 0.0:
                            cap = 0.0
                    sec_j = sector_ids[sec_row, j]
                    cur_abs = abs(cur_val)
                    r1 = eq_cur * pos_cap
                    r2 = eq_cur * max_gross - (gross_abs - cur_abs)
                    r3 = eq_cur * sector_cap - (sec_abs[sec_j] - cur_abs)
                    room_wo = r1
                    if r2 < room_wo:
                        room_wo = r2
                    if r3 < room_wo:
                        room_wo = r3
                    closing_v = cur_abs if cur_val * delta < 0.0 else 0.0
                    desired_v = abs(ow * eq_cur)
                    room_pos = room_wo if room_wo > 0.0 else 0.0
                    if desired_v > room_pos:
                        if closing_v > 0.0 and desired_v <= cur_abs and cur_val * ow >= 0.0:
                            permitted = abs(delta)
                        else:
                            rem_r = room_wo - (cur_abs - closing_v)
                            permitted = closing_v + (rem_r if rem_r > 0.0 else 0.0)
                        ad = abs(delta)
                        m_d = ad if ad < permitted else permitted
                        delta = m_d if delta >= 0.0 else -m_d

                    if abs(delta) > 1e-6:
                        req_shares = (-original_qty) if ow == 0.0 else (delta / raw_px)
                        b_side = 1 if req_shares > 0.0 else -1
                        ord_notional = abs(req_shares) * raw_px
                        if cap >= 0.0 and ord_notional > cap:
                            ord_notional = cap
                        imp_bps = 0.0
                        if impact_coeff_bps > 0.0 and ref_amt > 0.0:
                            max_imp = 200.0 - slippage_bps
                            if max_imp < 0.0:
                                max_imp = 0.0
                            denom_a = ref_amt if ref_amt > 1.0 else 1.0
                            imp_bps = impact_coeff_bps * math.sqrt(ord_notional / denom_a)
                            if imp_bps > max_imp:
                                imp_bps = max_imp
                        slip = (slippage_bps + imp_bps) / 10000.0
                        slip_px = raw_px * (1.0 + slip) if b_side == 1 else raw_px * (1.0 - slip)
                        friction_rate = slip if is_cn_board else 0.0
                        if is_cn_board:
                            slip_px = raw_px

                        closing_sh = (-original_qty if b_side == 1 else original_qty)
                        if closing_sh < 0.0:
                            closing_sh = 0.0
                        abs_req = abs(req_shares)
                        if closing_sh > 0.0 and abs_req >= closing_sh - 1e-9:
                            q_ord = closing_sh
                            if b_side == 1 or allow_short:
                                q_ord += _round_lot_qty(abs_req - closing_sh, step_j, allow_fractional)
                        else:
                            q_ord = _round_lot_qty(abs_req, step_j, allow_fractional)

                        if cap >= 0.0 and q_ord * slip_px > cap:
                            q_cap = _round_lot_qty(cap / slip_px, step_j, allow_fractional)
                            if q_cap < q_ord:
                                q_ord = q_cap

                        b_rej = REJ_NONE
                        b_rej_sh = 0.0
                        if star_market[j] and q_ord < 200 and not (b_side == -1 and q_ord == original_qty):
                            q_ord = 0.0
                        if q_ord <= 1e-12:
                            if abs_req > 0.0:
                                b_rej = REJ_MIN_STEP
                                b_rej_sh = abs_req
                        elif b_side == -1:
                            if original_qty > 0.0:
                                if settlement_days >= 1 and sellable <= 1e-9:
                                    b_rej = REJ_T_PLUS_1
                                    b_rej_sh = q_ord
                                elif settlement_days >= 1 and sellable < original_qty - 1e-9:
                                    if sellable < q_ord:
                                        q_ord = sellable
                                        if star_market[j] and q_ord < 200:
                                            b_rej = REJ_MIN_STEP
                                            b_rej_sh = q_ord
                                elif not allow_short:
                                    if original_qty < q_ord:
                                        q_ord = original_qty
                            elif not allow_short:
                                b_rej = REJ_NO_SHORT
                                b_rej_sh = q_ord

                        if b_rej == REJ_NONE and q_ord > 1e-12:
                            notional = q_ord * slip_px
                            fee = _calc_fee(
                                notional, b_side, commission_rate, min_commission, buy_stamp_duty, sell_stamp_duty
                            )
                            fee += notional * friction_rate
                            if b_side == 1 and notional + fee > cash + 1e-6:
                                eff_rate = 1.0 + commission_rate + buy_stamp_duty + friction_rate
                                avail = (cash - min_commission) / eff_rate
                                if avail < 0.0:
                                    avail = 0.0
                                q_aff = _round_lot_qty(avail / slip_px, step_j, allow_fractional)
                                if q_aff < q_ord:
                                    q_ord = q_aff
                                if q_ord <= 1e-12 or (star_market[j] and q_ord < 200):
                                    b_rej = REJ_LOW_CASH
                                    b_rej_sh = 0.0
                                else:
                                    notional = q_ord * slip_px
                                    fee = _calc_fee(
                                        notional, 1, commission_rate, min_commission, buy_stamp_duty, sell_stamp_duty
                                    ) + notional * friction_rate

                            if b_rej == REJ_NONE:
                                # ---- Commit Fill ----
                                filled = True
                                filled_qty = q_ord
                                if b_side == 1:
                                    cash -= notional + fee
                                else:
                                    cash += notional - fee
                                total_fees += fee
                                total_turnover += notional
                                total_impact_cost += q_ord * raw_px * imp_bps / 10000.0

                                # Position.allocate_fill exact parity
                                is_cl = (original_qty < 0.0) if b_side == 1 else (original_qty > 0.0)
                                cl_q = (q_ord if q_ord < abs(original_qty) else abs(original_qty)) if is_cl else 0.0
                                has_pnl = False
                                pnl_v = 0.0
                                pnl_pct_v = np.nan
                                if cl_q == 0.0:
                                    entry_fees[j] += fee
                                else:
                                    ef = entry_fees[j] * cl_q / abs(original_qty)
                                    xf = fee * cl_q / q_ord
                                    entry_fees[j] = entry_fees[j] - ef + (fee - xf)
                                    gross_p = (slip_px - avg_cost[j]) * cl_q * (1.0 if b_side == -1 else -1.0)
                                    pnl_v = gross_p - ef - xf
                                    basis = avg_cost[j] * cl_q + ef
                                    pnl_pct_v = (pnl_v / basis * 100.0) if basis > 0.0 else np.nan
                                    has_pnl = True

                                # Update quantity, avg_cost, locked_qty
                                if b_side == 1:
                                    if original_qty < 0.0:
                                        new_q = original_qty + q_ord
                                        if abs(new_q) <= 1e-9:
                                            qty[j] = 0.0
                                            avg_cost[j] = 0.0
                                        elif new_q > 0.0:
                                            qty[j] = new_q
                                            avg_cost[j] = slip_px
                                            if settlement_days >= 1:
                                                locked_qty[j] += new_q
                                        else:
                                            qty[j] = new_q
                                    else:
                                        new_q = original_qty + q_ord
                                        avg_cost[j] = (
                                            (original_qty * avg_cost[j] + notional) / new_q
                                            if new_q > 0.0
                                            else slip_px
                                        )
                                        qty[j] = new_q
                                        if settlement_days >= 1:
                                            locked_qty[j] += q_ord
                                else:
                                    if original_qty > 0.0:
                                        new_q = original_qty - q_ord
                                        if abs(new_q) <= 1e-9:
                                            qty[j] = 0.0
                                            locked_qty[j] = 0.0
                                            avg_cost[j] = 0.0
                                        elif new_q > 0.0:
                                            qty[j] = new_q
                                        else:
                                            qty[j] = new_q
                                            locked_qty[j] = 0.0
                                            avg_cost[j] = slip_px
                                    else:
                                        new_abs = abs(original_qty) + q_ord
                                        avg_cost[j] = (
                                            (abs(original_qty) * avg_cost[j] + notional) / new_abs
                                            if new_abs > 0.0
                                            else slip_px
                                        )
                                        qty[j] = -new_abs

                                # Track risk entry_px & highest_px (exact parity with PanelExecution)
                                if b_side == 1:
                                    if original_qty <= 1e-9 and qty[j] > 1e-9:
                                        entry_px[j] = slip_px
                                        highest_px[j] = slip_px
                                    elif original_qty > 1e-9 and qty[j] > 1e-9:
                                        entry_px[j] = (original_qty * entry_px[j] + notional) / qty[j]
                                        if slip_px > highest_px[j]:
                                            highest_px[j] = slip_px
                                    elif qty[j] <= 1e-9:
                                        entry_px[j] = 0.0
                                        highest_px[j] = 0.0
                                else:
                                    if qty[j] <= 1e-9:
                                        entry_px[j] = 0.0
                                        highest_px[j] = 0.0

                                # Maintain active position set & share_factor baseline
                                was_active = active_pos[j] >= 0
                                if abs(qty[j]) <= 1e-12:
                                    qty[j] = 0.0
                                    locked_qty[j] = 0.0
                                    avg_cost[j] = 0.0
                                    entry_fees[j] = 0.0
                                    entry_px[j] = 0.0
                                    highest_px[j] = 0.0
                                    if was_active:
                                        rm_pos = active_pos[j]
                                        active_cnt -= 1
                                        if rm_pos < active_cnt:
                                            moved = active_list[active_cnt]
                                            active_list[rm_pos] = moved
                                            active_pos[moved] = rm_pos
                                        active_pos[j] = -1
                                elif not was_active:
                                    active_pos[j] = active_cnt
                                    active_list[active_cnt] = j
                                    active_cnt += 1
                                    mark[j] = px_j
                                    if (not allow_adjusted) and has_share_factor:
                                        sf_init, sf_ymd_init = _last_known_sf(
                                            offset, j, indices, day_ymd, share_factor, exec_unavail, has_exec_unavail
                                        )
                                        pos_sf[j] = sf_init
                                        pos_sf_ymd[j] = sf_ymd_init

                                # Incremental O(1) exposure update
                                new_val = qty[j] * px_j if np.isfinite(px_j) else 0.0
                                mv_sum += new_val - cur_val
                                d_abs = abs(new_val) - cur_abs
                                gross_abs += d_abs
                                sec_abs[sec_j] += d_abs

                                # Book stats
                                activity[j] = 1
                                if has_pnl:
                                    realized[j] += pnl_v
                                    closed_trade_count += 1
                                    if pnl_v > 0.0:
                                        win_trade_count += 1
                                        win_pnl_sum += pnl_v
                                    elif pnl_v < 0.0:
                                        loss_trade_count += 1
                                        loss_pnl_sum += pnl_v
                                trade_count_total += 1
                                if traded_today[j] == 0.0:
                                    traded_list[traded_cnt] = j
                                    traded_cnt += 1
                                traded_today[j] += notional
                                if is_ret:
                                    retried_fills += 1

                                if record_full:
                                    if tr_cnt >= tr_cap:
                                        new_cap = tr_cap * 2
                                        n_day = np.empty(new_cap, dtype=np.int32)
                                        n_sym = np.empty(new_cap, dtype=np.int32)
                                        n_sd = np.empty(new_cap, dtype=np.int8)
                                        n_px = np.empty(new_cap, dtype=np.float64)
                                        n_sh = np.empty(new_cap, dtype=np.float64)
                                        n_am = np.empty(new_cap, dtype=np.float64)
                                        n_fe = np.empty(new_cap, dtype=np.float64)
                                        n_pn = np.empty(new_cap, dtype=np.float64)
                                        n_pp = np.empty(new_cap, dtype=np.float64)
                                        n_hp = np.empty(new_cap, dtype=np.uint8)
                                        n_re = np.empty(new_cap, dtype=np.int8)
                                        n_day[:tr_cnt] = tr_day[:tr_cnt]
                                        n_sym[:tr_cnt] = tr_sym[:tr_cnt]
                                        n_sd[:tr_cnt] = tr_side[:tr_cnt]
                                        n_px[:tr_cnt] = tr_px[:tr_cnt]
                                        n_sh[:tr_cnt] = tr_sh[:tr_cnt]
                                        n_am[:tr_cnt] = tr_amt[:tr_cnt]
                                        n_fe[:tr_cnt] = tr_fee[:tr_cnt]
                                        n_pn[:tr_cnt] = tr_pnl[:tr_cnt]
                                        n_pp[:tr_cnt] = tr_pnl_pct[:tr_cnt]
                                        n_hp[:tr_cnt] = tr_has_pnl[:tr_cnt]
                                        n_re[:tr_cnt] = tr_reason[:tr_cnt]
                                        tr_day, tr_sym, tr_side = n_day, n_sym, n_sd
                                        tr_px, tr_sh, tr_amt, tr_fee = n_px, n_sh, n_am, n_fe
                                        tr_pnl, tr_pnl_pct, tr_has_pnl, tr_reason = n_pn, n_pp, n_hp, n_re
                                        tr_cap = new_cap
                                    tr_day[tr_cnt] = i
                                    tr_sym[tr_cnt] = j
                                    tr_side[tr_cnt] = b_side
                                    tr_px[tr_cnt] = slip_px
                                    tr_sh[tr_cnt] = q_ord
                                    tr_amt[tr_cnt] = notional
                                    tr_fee[tr_cnt] = fee
                                    tr_pnl[tr_cnt] = pnl_v
                                    tr_pnl_pct[tr_cnt] = pnl_pct_v
                                    tr_has_pnl[tr_cnt] = 1 if has_pnl else 0
                                    tr_reason[tr_cnt] = oreas
                                    tr_cnt += 1

                        if b_rej != REJ_NONE:
                            reject_count_total += 1
                            if record_full:
                                if rj_cnt >= rj_cap:
                                    new_cap = rj_cap * 2
                                    nd = np.empty(new_cap, dtype=np.int32)
                                    ns = np.empty(new_cap, dtype=np.int32)
                                    nsi = np.empty(new_cap, dtype=np.int8)
                                    nsh = np.empty(new_cap, dtype=np.float64)
                                    nc = np.empty(new_cap, dtype=np.int8)
                                    na = np.empty(new_cap, dtype=np.float64)
                                    nd[:rj_cnt] = rj_day[:rj_cnt]
                                    ns[:rj_cnt] = rj_sym[:rj_cnt]
                                    nsi[:rj_cnt] = rj_side[:rj_cnt]
                                    nsh[:rj_cnt] = rj_sh[:rj_cnt]
                                    nc[:rj_cnt] = rj_code[:rj_cnt]
                                    na[:rj_cnt] = rj_aux[:rj_cnt]
                                    rj_day, rj_sym, rj_side, rj_sh, rj_code, rj_aux = nd, ns, nsi, nsh, nc, na
                                    rj_cap = new_cap
                                rj_day[rj_cnt] = i
                                rj_sym[rj_cnt] = j
                                rj_side[rj_cnt] = b_side
                                rj_sh[rj_cnt] = b_rej_sh
                                rj_code[rj_cnt] = b_rej
                                rj_aux[rj_cnt] = 200.0 if star_market[j] and b_rej == REJ_MIN_STEP else step_j
                                rj_cnt += 1

                # Retry queue update (lines 365-377 of panel_backtest.py)
                if ow == 0.0:
                    blocked = abs(qty[j]) > 1e-9
                else:
                    rem_notional = abs(delta) - (filled_qty * raw_px if filled else 0.0)
                    blocked = (rej_code != REJ_NONE) or (
                        (locked or (cap >= 0.0 and cap < abs(delta)))
                        and rem_notional >= step_j * raw_px
                    )
                if blocked and i < oexp and not ((not use_open) and oreas == ORD_DD_HALT):
                    if retry_active[j] == 0:
                        retry_list[retry_cnt] = j
                        retry_cnt += 1
                    retry_active[j] = 1
                    retry_weight[j] = ow
                    retry_expires[j] = oexp
                    retry_reason[j] = oreas
                else:
                    retry_active[j] = 0
                    if blocked and is_ret:
                        expired_retries += 1

            # Compact retry_list so inactive entries never cause retry_cnt >= n_syms
            new_rc_e = 0
            for r_k in range(retry_cnt):
                rj = retry_list[r_k]
                if retry_active[rj] == 1:
                    retry_list[new_rc_e] = rj
                    new_rc_e += 1
            retry_cnt = new_rc_e

            # Clean sparse sec_abs entries
            for a in range(active_cnt):
                sec_abs[sector_ids[sec_row, active_list[a]]] = 0.0
            for o_k in range(ord_cnt):
                sec_abs[sector_ids[sec_row, ord_syms[o_k]]] = 0.0

        # ---- close_day(i) ----
        mv_end = 0.0
        gross_end = 0.0
        for a in range(active_cnt):
            j = active_list[a]
            c_eff = _eff_field_val(
                i, j, False, allow_adjusted, True,
                open_raw, close_raw, signal_close, exec_unavail, has_exec_unavail,
            )
            if np.isfinite(c_eff) and c_eff > 0.0:
                mark[j] = c_eff
            mk = mark[j]
            if borrow_rate > 0.0 and is_eod_bar[i] == 1 and qty[j] < -1e-12:
                px_b = mk if np.isfinite(mk) else avg_cost[j]
                b_cost = abs(qty[j]) * px_b * borrow_rate / 252.0
                cash -= b_cost
                total_short_borrow_fee += b_cost
                realized[j] -= b_cost
            if np.isfinite(mk):
                v_j = qty[j] * mk
                mv_end += v_j
                gross_end += abs(v_j)

        eq_end = cash + total_receivables + mv_end
        if day_start_equity > 0.0 and max_daily_loss_pct > 0.0:
            loss_d = (day_start_equity - eq_end) / day_start_equity
            if loss_d >= max_daily_loss_pct:
                daily_loss_breached = True
                if loss_d > daily_loss_breach_pct:
                    daily_loss_breach_pct = loss_d
        if eq_end > peak:
            peak = eq_end
        if max_drawdown_halt_pct > 0.0 and peak > 0.0 and (peak - eq_end) / peak >= max_drawdown_halt_pct:
            dd_halted = True

        equity_arr[offset] = eq_end
        cash_arr[offset] = cash
        gross_arr[offset] = (gross_end / eq_end) if eq_end > 0.0 else 0.0
        net_arr[offset] = (mv_end / eq_end) if eq_end > 0.0 else 0.0
        held_cnt_arr[offset] = active_cnt

        if record_full:
            hold_offsets[offset] = hold_total
            if hold_total + active_cnt > h_cap:
                new_cap = max(h_cap * 2, hold_total + active_cnt + 256)
                ns = np.empty(new_cap, dtype=np.int32)
                nw = np.empty(new_cap, dtype=np.float64)
                ns[:hold_total] = hold_syms[:hold_total]
                nw[:hold_total] = hold_weights[:hold_total]
                hold_syms, hold_weights = ns, nw
                h_cap = new_cap
            for a in range(active_cnt):
                j = active_list[a]
                hold_syms[hold_total] = j
                mk = mark[j]
                hold_weights[hold_total] = (qty[j] * mk / eq_end) if (eq_end > 0.0 and np.isfinite(mk)) else 0.0
                hold_total += 1
            hold_offsets[offset + 1] = hold_total

    # ---- Compute scalar metrics inside Numba (exact match to metrics.py) ----
    final_eq = equity_arr[n_days - 1]
    total_ret = (final_eq / initial_cash - 1.0) if initial_cash > 0.0 else 0.0

    # Collapse intraday bars by day_id for daily closes (exact match to metrics.py:72-73)
    daily_closes = np.empty(n_days, dtype=np.float64)
    dc_cnt = 0
    for k in range(n_days):
        if k == n_days - 1 or day_ids[indices[k]] != day_ids[indices[k + 1]]:
            daily_closes[dc_cnt] = equity_arr[k]
            dc_cnt += 1

    n_periods = dc_cnt - 1 if dc_cnt > 1 else 1
    years = n_periods / float(annual_days)
    min_yr = 1.0 / float(annual_days)
    if years < min_yr:
        years = min_yr
    ann_ret = ((1.0 + total_ret) ** (1.0 / years) - 1.0) if total_ret > -0.999 else -1.0

    rf_bar = 0.02 / float(annual_days)
    if dc_cnt > 1:
        n_r = dc_cnt - 1
        rets_d = np.empty(n_r, dtype=np.float64)
        s_r = 0.0
        for k in range(n_r):
            prev_c = daily_closes[k]
            denom_c = prev_c if prev_c > 0.0 else 1.0
            r = (daily_closes[k + 1] - prev_c) / denom_c
            rets_d[k] = r
            s_r += r
        mean_r = s_r / n_r
        var_r = 0.0
        ds_sq = 0.0
        ds_cnt = 0
        for k in range(n_r):
            d = rets_d[k] - mean_r
            var_r += d * d
            if rets_d[k] < rf_bar:
                dd_r = rets_d[k] - rf_bar
                ds_sq += dd_r * dd_r
                ds_cnt += 1
        std_r = math.sqrt(var_r / (n_r - 1)) if n_r > 1 else 0.0
        down_std = math.sqrt(ds_sq / float(n_r)) if n_r > 0 else 0.0
    else:
        mean_r = 0.0
        std_r = 0.0
        down_std = 0.0

    sharpe = ((mean_r - rf_bar) / std_r * math.sqrt(float(annual_days))) if std_r > 1e-12 else 0.0
    sortino = (
        ((mean_r - rf_bar) / down_std * math.sqrt(float(annual_days)))
        if (std_r > 1e-12 and down_std > 1e-12)
        else 0.0
    )

    run_max = equity_arr[0]
    max_dd = 0.0
    eq_sum = 0.0
    for k in range(n_days):
        eq_k = equity_arr[k]
        eq_sum += eq_k
        if eq_k > run_max:
            run_max = eq_k
        if run_max > 0.0:
            dd_k = (run_max - eq_k) / run_max
            if dd_k > max_dd:
                max_dd = dd_k
    calmar = (ann_ret / max_dd) if max_dd > 1e-9 else 0.0
    win_rate = (win_trade_count / float(closed_trade_count) * 100.0) if closed_trade_count > 0 else 0.0
    avg_win = (win_pnl_sum / win_trade_count) if win_trade_count > 0 else 0.0
    avg_loss = abs(loss_pnl_sum / loss_trade_count) if loss_trade_count > 0 else 0.0
    pl_ratio = (avg_win / avg_loss) if avg_loss > 1e-9 else (avg_win if avg_win > 0.0 else 0.0)
    avg_eq = eq_sum / n_days if n_days > 0 else initial_cash
    turnover_ratio = (total_turnover / avg_eq) if avg_eq > 0.0 else 0.0
    ann_turnover = (
        total_turnover / avg_eq * annual_days / float(max(n_days - 1, 1)) if avg_eq > 0.0 else 0.0
    )

    # Pack 18 summary floats
    summary = np.empty(18, dtype=np.float64)
    summary[0] = round(total_ret * 100.0, 2)
    summary[1] = round(ann_ret * 100.0, 2)
    summary[2] = round(sharpe, 2)
    summary[3] = round(sortino, 2)
    summary[4] = round(max_dd * 100.0, 2)
    summary[5] = round(calmar, 2)
    summary[6] = round(win_rate, 2)
    summary[7] = round(pl_ratio, 2)
    summary[8] = float(trade_count_total)
    summary[9] = float(closed_trade_count)
    summary[10] = round(turnover_ratio, 2)
    summary[11] = round(total_fees, 2)
    summary[12] = float(reject_count_total)
    summary[13] = round(final_eq, 2)
    summary[14] = ann_turnover
    summary[15] = total_impact_cost
    summary[16] = total_short_borrow_fee
    summary[17] = float(retried_fills)

    extra_counts = np.empty(6, dtype=np.float64)
    extra_counts[0] = total_fees
    extra_counts[1] = total_turnover
    extra_counts[2] = float(expired_retries)
    extra_counts[3] = float(tr_cnt)
    extra_counts[4] = float(rj_cnt)
    extra_counts[5] = float(sig_day_cnt)

    return (
        summary,
        extra_counts,
        equity_arr,
        cash_arr,
        gross_arr,
        net_arr,
        held_cnt_arr,
        tr_day[:tr_cnt],
        tr_sym[:tr_cnt],
        tr_side[:tr_cnt],
        tr_px[:tr_cnt],
        tr_sh[:tr_cnt],
        tr_amt[:tr_cnt],
        tr_fee[:tr_cnt],
        tr_pnl[:tr_cnt],
        tr_pnl_pct[:tr_cnt],
        tr_has_pnl[:tr_cnt],
        tr_reason[:tr_cnt],
        rj_day[:rj_cnt],
        rj_sym[:rj_cnt],
        rj_side[:rj_cnt],
        rj_sh[:rj_cnt],
        rj_code[:rj_cnt],
        rj_aux[:rj_cnt],
        hold_offsets,
        hold_syms[:hold_total],
        hold_weights[:hold_total],
        sig_days[:sig_day_cnt],
        sig_scales[:sig_day_cnt],
        sig_offsets[: sig_day_cnt + 1],
        sig_syms[:sig_item_cnt],
        sig_weights[:sig_item_cnt],
        ev_kind[:ev_cnt],
        ev_day[:ev_cnt],
        ev_sym[:ev_cnt],
        ev_idx[:ev_cnt],
        ev_f1[:ev_cnt],
        ev_f2[:ev_cnt],
        ev_f3[:ev_cnt],
        qty,
        avg_cost,
        entry_fees,
        mark,
        realized,
        activity,
    )

def nb_batch_panel_sweep_metrics(
    # Shared panel arrays (read-only across all threads!)
    open_raw: np.ndarray,
    high_raw: np.ndarray,
    close_raw: np.ndarray,
    pre_close: np.ndarray,
    signal_close: np.ndarray,
    atr14_raw: np.ndarray,
    volume: np.ndarray,
    amount: np.ndarray,
    is_suspended: np.ndarray,
    up_limit: np.ndarray,
    down_limit: np.ndarray,
    share_factor: np.ndarray,
    has_share_factor: bool,
    exec_unavail: np.ndarray,
    has_exec_unavail: bool,
    is_st: np.ndarray,
    has_is_st: bool,
    membership: np.ndarray,
    has_membership: bool,
    investable: np.ndarray,
    sector_ids: np.ndarray,
    num_sectors: int,
    day_ids: np.ndarray,
    day_ymd: np.ndarray,
    is_eod_bar: np.ndarray,
    list_day_idx: np.ndarray,
    delist_day_idx: np.ndarray,
    delist_ymd: np.ndarray,
    step_sizes: np.ndarray,
    star_market: np.ndarray,
    board_normal_rate: np.ndarray,
    act_offsets: np.ndarray,
    act_ex_ymd: np.ndarray,
    act_dividend: np.ndarray,
    act_split: np.ndarray,
    act_pay_ymd: np.ndarray,
    act_recovery: np.ndarray,
    bench_close: np.ndarray,
    has_bench: bool,
    defensive_index: int,
    # Stack of unique score matrices: shape (U, T, N)
    scores_stack: np.ndarray,
    # Per-task descriptors (length M)
    task_score_idx: np.ndarray,
    task_start_off: np.ndarray,
    task_end_off: np.ndarray,
    all_indices: np.ndarray,
    task_rebal_flags: np.ndarray,  # shape (M, max_days)
    task_buy_top_n: np.ndarray,
    task_hold_top_m: np.ndarray,
    task_short_top_n: np.ndarray,
    task_short_hold_top_m: np.ndarray,
    task_drift: np.ndarray,
    task_max_gross: np.ndarray,
    task_pos_cap: np.ndarray,
    task_sector_cap: np.ndarray,
    task_alloc_code: np.ndarray,
    task_score_floor: np.ndarray,
    task_match_close: np.ndarray,
    # Shared execution profile scalars
    initial_cash: float,
    allow_short: bool,
    is_long_short: bool,
    allow_fractional: bool,
    is_cn_board: bool,
    is_cn_market: bool,
    exclude_st: bool,
    settlement_days: int,
    commission_rate: float,
    min_commission: float,
    buy_stamp_duty: float,
    sell_stamp_duty: float,
    slippage_bps: float,
    adv_limit: float,
    impact_coeff_bps: float,
    borrow_rate: float,
    retry_ttl: int,
    allow_adjusted: bool,
    max_daily_loss_pct: float,
    max_holdings: int,
    stop_loss_pct: float,
    take_profit_pct: float,
    trailing_atr_mult: float,
    max_drawdown_halt_pct: float,
    long_gross: float,
    short_gross: float,
    regime_ma_window: int,
    regime_vol_cap: float,
    defensive_exposure: float,
    dd_trigger: float,
    dd_recover: float,
    dd_factor: float,
    annual_days: int,
) -> np.ndarray:
    """Evaluate M independent (window, parameter, score) backtests in parallel on CPU cores."""
    m_tasks = task_score_idx.shape[0]
    out_metrics = np.empty((m_tasks, 18), dtype=np.float64)
    for t in prange(m_tasks):
        sc_i = task_score_idx[t]
        s0 = task_start_off[t]
        s1 = task_end_off[t]
        sub_idx = all_indices[s0:s1]
        sub_reb = task_rebal_flags[t, : s1 - s0]
        res = nb_run_panel_core(
            open_raw,
            high_raw,
            close_raw,
            pre_close,
            signal_close,
            atr14_raw,
            volume,
            amount,
            is_suspended,
            up_limit,
            down_limit,
            share_factor,
            has_share_factor,
            exec_unavail,
            has_exec_unavail,
            is_st,
            has_is_st,
            membership,
            has_membership,
            investable,
            sector_ids,
            num_sectors,
            day_ids,
            day_ymd,
            is_eod_bar,
            list_day_idx,
            delist_day_idx,
            delist_ymd,
            step_sizes,
            star_market,
            board_normal_rate,
            act_offsets,
            act_ex_ymd,
            act_dividend,
            act_split,
            act_pay_ymd,
            act_recovery,
            bench_close,
            has_bench,
            defensive_index,
            scores_stack[sc_i],
            sub_idx,
            sub_reb,
            initial_cash,
            task_match_close[t] == 1,
            allow_short,
            is_long_short,
            allow_fractional,
            is_cn_board,
            is_cn_market,
            exclude_st,
            settlement_days,
            commission_rate,
            min_commission,
            buy_stamp_duty,
            sell_stamp_duty,
            slippage_bps,
            adv_limit,
            impact_coeff_bps,
            borrow_rate,
            retry_ttl,
            allow_adjusted,
            max_daily_loss_pct,
            max_holdings,
            stop_loss_pct,
            take_profit_pct,
            trailing_atr_mult,
            max_drawdown_halt_pct,
            task_drift[t],
            task_max_gross[t],
            task_pos_cap[t],
            task_sector_cap[t],
            long_gross,
            short_gross,
            int(task_buy_top_n[t]),
            int(task_hold_top_m[t]),
            int(task_short_top_n[t]),
            int(task_short_hold_top_m[t]),
            int(task_alloc_code[t]),
            task_score_floor[t],
            regime_ma_window,
            regime_vol_cap,
            defensive_exposure,
            dd_trigger,
            dd_recover,
            dd_factor,
            annual_days,
            False,
        )
        for c in range(18):
            out_metrics[t, c] = res[0][c]
    return out_metrics


_NUMBA_COMPILE_LOCK = threading.Lock()


def _get_panel_kernels() -> dict[str, Any] | None:
    global _NB_PANEL_KERNELS
    if _NB_PANEL_KERNELS is not None:
        return _NB_PANEL_KERNELS
    with _NUMBA_COMPILE_LOCK:
        if _NB_PANEL_KERNELS is not None:
            return _NB_PANEL_KERNELS
        nb = _load_numba()
        if nb is None:
            return None

        g = globals()
        g["prange"] = nb.prange
        if not hasattr(g["_round_lot_qty"], "signatures"):
            g["_round_lot_qty"] = nb.njit(parallel=False, cache=True)(g["_round_lot_qty"])
        if not hasattr(g["_calc_fee"], "signatures"):
            g["_calc_fee"] = nb.njit(parallel=False, cache=True)(g["_calc_fee"])
        if not hasattr(g["_cn_fallback_limit"], "signatures"):
            g["_cn_fallback_limit"] = nb.njit(parallel=False, cache=True)(g["_cn_fallback_limit"])
        if not hasattr(g["_eff_field_val"], "signatures"):
            g["_eff_field_val"] = nb.njit(parallel=False, cache=True)(g["_eff_field_val"])
        if not hasattr(g["_last_valid_mark"], "signatures"):
            g["_last_valid_mark"] = nb.njit(parallel=False, cache=True)(g["_last_valid_mark"])
        if not hasattr(g["_last_known_sf"], "signatures"):
            g["_last_known_sf"] = nb.njit(parallel=False, cache=True)(g["_last_known_sf"])
        if not hasattr(g["_select_hysteresis_nb"], "signatures"):
            g["_select_hysteresis_nb"] = nb.njit(parallel=False, cache=True)(g["_select_hysteresis_nb"])
        if not hasattr(g["_apply_weight_constraints_nb"], "signatures"):
            g["_apply_weight_constraints_nb"] = nb.njit(parallel=False, cache=True)(g["_apply_weight_constraints_nb"])
        if not hasattr(g["_regime_scale_nb"], "signatures"):
            g["_regime_scale_nb"] = nb.njit(parallel=False, cache=True)(g["_regime_scale_nb"])
        if not hasattr(g["nb_run_panel_core"], "signatures"):
            g["nb_run_panel_core"] = nb.njit(parallel=False, cache=True)(g["nb_run_panel_core"])
        if not hasattr(g["nb_batch_panel_sweep_metrics"], "signatures"):
            g["nb_batch_panel_sweep_metrics"] = nb.njit(parallel=True, cache=True)(g["nb_batch_panel_sweep_metrics"])
        kernels = {
            "run_panel_core": nb_run_panel_core,
            "batch_panel_sweep_metrics": nb_batch_panel_sweep_metrics,
        }
        _NB_PANEL_KERNELS = kernels
        return _NB_PANEL_KERNELS


def _decode_reject_reason(code: int, aux: float, max_daily_loss_pct: float) -> str:
    if code == REJ_SUSPENDED:
        return "标的停牌或无可成交行情"
    if code == REJ_NO_ADV:
        return "参与率限制：参考成交额缺失或为零，等待有效成交额"
    if code == REJ_EXEC_UNAVAIL:
        return "缺少可核实的未复权成交价，请补录未复权行情"
    if code == REJ_LIMIT_UP:
        return f"A股涨停板封死 ({aux:.2f})，买单无法成交"
    if code == REJ_LIMIT_DOWN:
        return f"A股跌停板封死 ({aux:.2f})，卖单无法成交"
    if code == REJ_T_PLUS_1:
        return "A股 T+1 制度限制：当日买入持仓不可当日卖出"
    if code == REJ_MIN_STEP:
        return f"委托数量不足最小交易步长 ({aux})"
    if code == REJ_NO_SHORT:
        return "当前市场模式不允许做空"
    if code == REJ_LOW_CASH:
        return "可用资金不足最小成交单位"
    if code == REJ_DAILY_LOSS:
        return f"触发单日最大亏损熔断 ({aux * 100:.1f}% >= {abs(max_daily_loss_pct) * 100:.1f}%)，当日暂停开新仓"
    if code == REJ_MAX_HOLDINGS:
        return f"超过最大同时持股数上限 ({int(round(aux))})"
    return "订单被拒"


def _decode_order_reason(code: int) -> str:
    if code == ORD_INDEX_EXIT:
        return "指数成分已调出"
    if code == ORD_STOP_LOSS:
        return "触发固定止损"
    if code == ORD_TAKE_PROFIT:
        return "触发止盈离场"
    if code == ORD_TRAILING_STOP:
        return "触发移动止损"
    if code == ORD_DD_HALT:
        return "触发组合最大回撤熔断清仓"
    return "多因子组合调仓"


def _step_sizes_for_profile(prep: PreparedPanelArrays, profile: Any, cfg: dict[str, Any]) -> np.ndarray:
    use_meta = "stepSize" not in (cfg.get("feeOverrides") or {})
    default_step = float(profile.step_size)
    if not use_meta:
        return np.full(prep.n_syms, default_step, dtype=np.float64)
    return np.ascontiguousarray(
        np.where(prep.meta_lot_sizes > 0.0, prep.meta_lot_sizes, default_step),
        dtype=np.float64,
    )


def _summary_row_to_metrics(row: np.ndarray) -> dict[str, Any]:
    return {
        "totalReturnPct": float(row[0]),
        "annualizedReturnPct": float(row[1]),
        "benchmarkReturnPct": None,
        "excessReturnPct": None,
        "sharpeRatio": float(row[2]),
        "sortinoRatio": float(row[3]),
        "maxDrawdownPct": float(row[4]),
        "calmarRatio": float(row[5]),
        "winRatePct": float(row[6]),
        "tradePnlBasis": "round_trip_net",
        "profitLossRatio": float(row[7]),
        "tradeCount": int(round(row[8])),
        "closedTradeCount": int(round(row[9])),
        "turnoverRatio": float(row[10]),
        "totalFees": float(row[11]),
        "rejectCount": int(round(row[12])),
        "finalEquity": float(row[13]),
        "annualTurnoverRatio": float(row[14]),
    }


def run_numba_panel_backtest(
    panel: Any,
    cfg: dict[str, Any],
    profile: Any,
    scores: np.ndarray,
    indices: list[int],
    schedule: set[int],
    caps: tuple[float, float, float],
    unavailable_summary: dict[str, Any],
    *,
    metrics_only: bool = False,
    prep: PreparedPanelArrays | None = None,
) -> dict[str, Any] | None:
    """Execute one panel backtest via the compiled Numba kernel and return exact legacy payload."""
    kernels = _get_panel_kernels()
    if kernels is None:
        return None
    if prep is None:
        prep = prepare_panel_arrays(panel)

    n_days = len(indices)
    idx_arr = np.asarray(indices, dtype=np.int32)
    rebal_flags = np.zeros(n_days, dtype=np.uint8)
    for off in schedule:
        if 0 <= off < n_days:
            rebal_flags[off] = 1

    mode = cfg.get("matchMode", "next_open")
    short = cfg.get("portfolioMode", "long_only") == "long_short"
    initial = float(cfg.get("initialCash", 1_000_000))
    long_gross = float(cfg.get("longGross", 1))
    short_gross = float(cfg.get("shortGross", 1)) if short else 0.0
    risk_cfg = cfg.get("risk") or {}
    raw_drift = cfg.get("driftBandPct", cfg.get("rebalanceTolerance", risk_cfg.get("rebalanceTolerance", 0.02)))
    drift = float(raw_drift if raw_drift is not None else 0.02)
    risk_ctrl = panel_risk_controls(cfg)
    max_daily_loss_pct = abs(float(risk_ctrl.max_daily_loss_pct)) if risk_ctrl.max_daily_loss_pct else 0.0
    max_holdings = int(risk_ctrl.max_holdings or 0)
    stop_loss_pct = float(risk_ctrl.stop_loss_pct or 0.0)
    take_profit_pct = float(risk_ctrl.take_profit_pct or 0.0)
    trailing_atr_mult = float(risk_ctrl.trailing_atr_mult or 0.0)
    max_drawdown_halt_pct = float(risk_ctrl.max_drawdown_halt_pct or 0.0)
    adv = float(cfg.get("maxAdvParticipation", 0.10) or 0.0)
    impact = float(cfg.get("impactCoeffBps", 0.0) or 0.0)
    borrow = float(cfg.get("shortBorrowAnnualRate", cfg.get("short_borrow_annual_rate", 0.03)))
    ttl = int(cfg.get("retryTtlDays", 3))
    allow_adjusted = bool(cfg.get("allowAdjustedExecution", False))
    exclude_st = bool(cfg.get("excludeSt", True))

    top = int(cfg.get("buyTopN", cfg.get("topK", 15)))
    hold = int(cfg.get("holdTopM", max(top, top + 5)))
    bottom = int(cfg.get("shortTopN", top))
    hold_short = int(cfg.get("shortHoldTopM", max(bottom, hold)))
    method = cfg.get("allocator", cfg.get("allocationMethod", "equal_weight"))
    alloc_code = ALLOC_SCORE if method == "score_weighted" else ALLOC_EQUAL
    score_floor = float(cfg.get("scoreWeightFloor", 0.05))

    regime_ma_window = int(cfg.get("regimeMaWindow", 0) or 0)
    regime_vol_cap = float(cfg.get("regimeVolCap", 0) or 0.0)
    defensive_exposure = float(np.clip(float(cfg.get("defensiveExposure", 0.3)), 0.0, 1.0))
    dd_trigger = float(cfg.get("ddReduceTriggerPct", 0) or 0.0)
    dd_recover = float(cfg.get("ddRecoverPct", dd_trigger / 2.0))
    if dd_trigger > 0.0 and (dd_recover < 0.0 or dd_recover > dd_trigger):
        raise ValueError("ddRecoverPct must be between zero and ddReduceTriggerPct")
    dd_factor = float(np.clip(float(cfg.get("ddReduceFactor", 0.5)), 0.0, 1.0))

    has_bench = prep.bench_index >= 0
    bench_close = (
        np.ascontiguousarray(prep.signal_close[:, prep.bench_index], dtype=np.float64)
        if has_bench
        else np.empty(0, dtype=np.float64)
    )
    step_sizes = _step_sizes_for_profile(prep, profile, cfg)

    out_tuple = kernels["run_panel_core"](
        prep.open_raw,
        prep.high_raw,
        prep.close_raw,
        prep.pre_close,
        prep.signal_close,
        prep.atr14_raw,
        prep.volume,
        prep.amount,
        prep.is_suspended,
        prep.up_limit,
        prep.down_limit,
        prep.share_factor,
        prep.has_share_factor,
        prep.exec_unavail,
        prep.has_exec_unavail,
        prep.is_st,
        prep.has_is_st,
        prep.membership,
        prep.has_membership,
        prep.investable,
        prep.sector_ids,
        prep.num_sectors,
        prep.day_ids,
        prep.day_ymd,
        prep.is_eod_bar,
        prep.list_day_idx,
        prep.delist_day_idx,
        prep.delist_ymd,
        step_sizes,
        prep.star_market,
        prep.board_normal_rate,
        prep.act_offsets,
        prep.act_ex_ymd,
        prep.act_dividend,
        prep.act_split,
        prep.act_pay_ymd,
        prep.act_recovery,
        bench_close,
        has_bench,
        prep.defensive_index,
        np.ascontiguousarray(scores, dtype=np.float64),
        idx_arr,
        rebal_flags,
        initial,
        mode == "close",
        bool(profile.allow_short),
        short,
        bool(profile.allow_fractional),
        profile.price_limit_mode == "cn_board",
        panel.market == "CN",
        exclude_st,
        int(profile.settlement_days),
        float(profile.commission_rate),
        float(profile.min_commission),
        float(profile.buy_stamp_duty),
        float(profile.sell_stamp_duty),
        float(profile.slippage_bps),
        adv,
        impact,
        borrow,
        ttl,
        allow_adjusted,
        max_daily_loss_pct,
        max_holdings,
        stop_loss_pct,
        take_profit_pct,
        trailing_atr_mult,
        max_drawdown_halt_pct,
        drift,
        float(caps[0]),
        float(caps[1]),
        float(caps[2]),
        long_gross,
        short_gross,
        top,
        hold,
        bottom,
        hold_short,
        alloc_code,
        score_floor,
        regime_ma_window,
        regime_vol_cap,
        defensive_exposure,
        dd_trigger,
        dd_recover,
        dd_factor,
        int(profile.annual_trading_days),
        not metrics_only,
    )

    summary = out_tuple[0]
    if metrics_only:
        metrics = _summary_row_to_metrics(summary)
        return {
            "metrics": metrics,
            "trades": [],
            "tradeCount": metrics["tradeCount"],
            "proMetrics": {
                "annualTurnoverRatio": float(summary[14]),
                "totalImpactCost": float(summary[15]),
                "totalShortBorrowFee": float(summary[16]),
                "retriedFillsCount": int(round(summary[17])),
                "expiredRetryCount": int(round(out_tuple[1][2])),
            },
            "retriedFillsCount": int(round(summary[17])),
            "expiredRetryCount": int(round(out_tuple[1][2])),
        }

    # Materialize exact full legacy dictionary payload
    from dataclasses import asdict
    from .analytics_pro import compute_pro_metrics
    from .broker import RejectRecord, TradeFill
    from .metrics import compute_performance_metrics

    (
        _summary,
        extra_counts,
        equity_arr,
        cash_arr,
        gross_arr,
        net_arr,
        held_cnt_arr,
        tr_day,
        tr_sym,
        tr_side,
        tr_px,
        tr_sh,
        tr_amt,
        tr_fee,
        tr_pnl,
        tr_pnl_pct,
        tr_has_pnl,
        tr_reason,
        rj_day,
        rj_sym,
        rj_side,
        rj_sh,
        rj_code,
        rj_aux,
        hold_offsets,
        hold_syms,
        hold_weights,
        sig_days,
        sig_scales,
        sig_offsets,
        sig_syms,
        sig_weights,
        ev_kind,
        ev_day,
        ev_sym,
        ev_idx,
        ev_f1,
        ev_f2,
        ev_f3,
        final_qty,
        final_avg_cost,
        final_entry_fees,
        final_mark,
        final_realized,
        activity,
    ) = out_tuple

    dates = panel.dates
    symbols = panel.symbols
    sec_vocab = prep.sector_vocab
    sec_ids = prep.sector_ids
    sec_has_rows = sec_ids.shape[0] >= prep.t_len

    # Reconstruct equityCurve
    equity_curve = []
    running_peak = initial
    bench_base = None
    for off in range(n_days):
        i = indices[off]
        eq = float(equity_arr[off])
        if eq > running_peak:
            running_peak = eq
        bp = float(bench_close[i]) if has_bench else np.nan
        if has_bench and np.isfinite(bp) and bp > 0.0:
            if bench_base is None:
                bench_base = bp
            b_nav = bp / bench_base
        else:
            b_nav = None
        equity_curve.append({
            "date": dates[i],
            "equity": eq,
            "nav": eq / initial,
            "benchmarkNav": b_nav,
            "drawdownPct": (eq / running_peak - 1.0) * 100.0,
            "positionPct": float(gross_arr[off]) * 100.0,
            "cash": float(cash_arr[off]),
        })

    # Reconstruct holdingsHistory
    holdings = []
    for off in range(n_days):
        i = indices[off]
        h0 = int(hold_offsets[off])
        h1 = int(hold_offsets[off + 1])
        s_row = i if sec_has_rows else 0
        ind_row = panel.industries_at(i)
        sectors_d: dict[str, float] = {}
        industries_d: dict[str, float] = {}
        pairs = []
        for k in range(h0, h1):
            j = int(hold_syms[k])
            w = float(hold_weights[k])
            sec_s = sec_vocab[int(sec_ids[s_row, j])]
            ind_s = ind_row[j] or sec_s
            industries_d[ind_s] = float(industries_d.get(ind_s, 0.0) + w)
            sectors_d[sec_s] = float(sectors_d.get(sec_s, 0.0) + w)
            pairs.append((j, w, sec_s))
        pairs.sort(key=lambda item: (-abs(item[1]), item[0]))
        holdings.append({
            "date": dates[i],
            "count": int(held_cnt_arr[off]),
            "grossExposure": float(gross_arr[off]),
            "netExposure": float(net_arr[off]),
            "industryWeights": industries_d,
            "sectorWeights": sectors_d,
            "topHoldings": [{"symbol": symbols[j], "weight": w, "sector": sec_s} for j, w, sec_s in pairs[:10]],
        })

    # Reconstruct trades & rejects
    trades_obj = []
    for k in range(len(tr_day)):
        pnl_v = float(tr_pnl[k]) if tr_has_pnl[k] == 1 else None
        pnl_p = float(tr_pnl_pct[k]) if (tr_has_pnl[k] == 1 and np.isfinite(tr_pnl_pct[k])) else None
        reason_s = _decode_order_reason(int(tr_reason[k]))
        trades_obj.append(
            TradeFill(
                symbols[int(tr_sym[k])],
                dates[int(tr_day[k])],
                "BUY" if int(tr_side[k]) == 1 else "SELL",
                float(tr_px[k]),
                float(tr_sh[k]),
                float(tr_amt[k]),
                float(tr_fee[k]),
                pnl_v,
                pnl_p,
                reason_s,
                max(0.0, float(tr_fee[k]) - _calc_fee(float(tr_amt[k]), int(tr_side[k]), profile.commission_rate,
                    profile.min_commission, profile.buy_stamp_duty, profile.sell_stamp_duty)) if profile.market == "CN" else 0.0,
            )
        )

    rejects_obj = [
        RejectRecord(
            symbols[int(rj_sym[k])],
            dates[int(rj_day[k])],
            "BUY" if int(rj_side[k]) == 1 else "SELL",
            float(rj_sh[k]),
            _decode_reject_reason(int(rj_code[k]), float(rj_aux[k]), max_daily_loss_pct),
        )
        for k in range(len(rj_day))
    ]

    # Reconstruct screenerHistory
    signals = []
    for d_k in range(len(sig_days)):
        s0 = int(sig_offsets[d_k])
        s1 = int(sig_offsets[d_k + 1])
        signals.append({
            "date": dates[int(sig_days[d_k])],
            "exposureScale": float(sig_scales[d_k]),
            "selected": [
                {"symbol": symbols[int(sig_syms[p])], "weight": float(sig_weights[p])} for p in range(s0, s1)
            ],
        })

    # Reconstruct accountEvents (exact match to Broker.account_session + apply_return_factor)
    account_events = []
    for k in range(len(ev_day)):
        ek = int(ev_kind[k])
        sym_s = symbols[int(ev_sym[k])]
        if ek == EV_RETURN_FACTOR:
            resulting = float(ev_f2[k]) * float(ev_f1[k])
            account_events.append({
                "date": dates[int(ev_day[k])],
                "symbol": sym_s,
                "kind": "总回报因子再投资估算",
                "shareRatio": float(ev_f1[k]), "sharesBefore": float(ev_f2[k]),
                "sharesAfter": math.trunc(round(resulting, 9)) if profile.market == "CN" else resulting,
                "cashInLieu": float(ev_f3[k]),
            })
        elif ek == EV_CORP_ACTION:
            e_i = int(ev_idx[k])
            pay_s = prep.act_pay_strs[e_i]
            credit_v = float(ev_f3[k])
            ratio = float(prep.act_split[e_i])
            resulting = float(ev_f1[k]) * ratio
            account_events.append({
                "date": prep.act_ex_strs[e_i],
                "symbol": sym_s,
                "kind": "公司行动",
                "sharesBefore": float(ev_f1[k]),
                "sharesAfter": math.trunc(round(resulting, 9)) if profile.market == "CN" else resulting,
                "shareRatio": ratio,
                "cashInLieu": float(ev_f2[k]),
                "cash": credit_v,
                "paymentDate": pay_s,
                "payDateUnknown": bool(credit_v and pay_s is None),
            })
        elif ek == EV_DELIST_ISOLATE:
            q_r = float(ev_f1[k])
            last_p = float(ev_f2[k])
            res_v = float(ev_f3[k])
            last_val = q_r * last_p
            account_events.append({
                "date": dates[int(ev_day[k])][:10],
                "symbol": sym_s,
                "kind": "退市敞口隔离",
                "shares": q_r,
                "lastPrice": last_p,
                "lastValue": last_val,
                "carriedValue": res_v,
                "navImpactPct": 100.0 * (res_v - last_val) / initial,
                "halfRecoveryValue": last_val * 0.5,
            })
        elif ek == EV_DELIST_SETTLE:
            e_i = int(ev_idx[k])
            account_events.append({
                "date": dates[int(ev_day[k])][:10],
                "symbol": sym_s,
                "kind": "退市实际结算",
                "effectiveDate": prep.act_ex_strs[e_i],
                "price": float(ev_f1[k]),
                "cash": float(ev_f2[k]),
            })

    # Reconstruct stCoverageGaps (CN + excludeSt only)
    st_gaps = []
    if panel.market == "CN" and exclude_st:
        for d_k in range(len(sig_days)):
            i = int(sig_days[d_k])
            members = panel.members_at(i)
            status = panel.fields.get("is_st")
            statuses = status[i] if status is not None else np.full(len(members), np.nan)
            missing = np.flatnonzero(members & np.isfinite(panel["close"][i]) & ~np.isfinite(statuses))
            if len(missing):
                st_gaps.append({"date": dates[i], "symbols": [symbols[j] for j in missing]})

    # Reconstruct attribution (using last day's sectors matching PanelExecution.attribution)
    last_sec_row = indices[-1] if sec_has_rows else 0
    by_symbol = []
    by_sector: dict[str, dict[str, Any]] = {}
    for j in np.flatnonzero(activity):
        sym = symbols[j]
        sec_s = sec_vocab[int(sec_ids[last_sec_row, j])]
        q_f = float(final_qty[j])
        unreal = float(q_f * (final_mark[j] - final_avg_cost[j]) - final_entry_fees[j]) if abs(q_f) > 1e-12 else 0.0
        real = float(final_realized[j])
        row_a = {"symbol": sym, "sector": sec_s, "realizedPnl": real, "unrealizedPnl": unreal, "totalPnl": real + unreal}
        by_symbol.append(row_a)
        grp = by_sector.setdefault(sec_s, {"sector": sec_s, "realizedPnl": 0.0, "unrealizedPnl": 0.0, "totalPnl": 0.0})
        grp["realizedPnl"] += real
        grp["unrealizedPnl"] += unreal
        grp["totalPnl"] += real + unreal

    total_fees_f = float(extra_counts[0])
    total_turnover_f = float(extra_counts[1])
    total_impact_f = float(summary[15])
    total_borrow_f = float(summary[16])
    retried_f = int(round(summary[17]))
    expired_f = int(round(extra_counts[2]))

    metrics, monthly = compute_performance_metrics(
        equity_curve, trades_obj, rejects_obj, initial, total_fees_f, total_turnover_f
    )
    pro = compute_pro_metrics(
        equity_curve,
        holdings,
        total_turnover=total_turnover_f,
        total_impact_cost=total_impact_f,
        total_short_borrow_fee=total_borrow_f,
        retried_fills_count=retried_f,
        expired_retry_count=expired_f,
    )
    return {
        "metrics": metrics,
        "monthlyReturns": monthly,
        "equityCurve": equity_curve,
        "accountEvents": account_events,
        "stCoverageGaps": st_gaps,
        "valuationOnlyDates": list(panel.valuation_only_dates),
        "trades": [t.to_dict() for t in trades_obj],
        "rejects": [r.to_dict() for r in rejects_obj],
        "profile": asdict(profile),
        "benchmarkSymbol": panel.benchmark,
        "proMetrics": pro,
        "holdingsHistory": holdings,
        "attribution": {"bySymbol": by_symbol, "bySector": list(by_sector.values())},
        "screenerHistory": signals,
        "retriedFillsCount": retried_f,
        "expiredRetryCount": expired_f,
        "executionUnavailable": unavailable_summary,
    }


def run_numba_batch_sweep(
    panel: Any,
    base_cfg: dict[str, Any],
    profile: Any,
    scores_stack: np.ndarray,
    tasks: list[dict[str, Any]],
    *,
    prep: PreparedPanelArrays | None = None,
) -> list[dict[str, Any]] | None:
    """Run M `(window, params, score_idx)` backtests in ONE single-process Numba `prange` call."""
    kernels = _get_panel_kernels()
    if kernels is None or not tasks:
        return None
    if prep is None:
        prep = prepare_panel_arrays(panel)

    m_tasks = len(tasks)
    max_days = max(len(t["indices"]) for t in tasks)
    total_idx_len = sum(len(t["indices"]) for t in tasks)

    all_indices = np.empty(total_idx_len, dtype=np.int32)
    task_start_off = np.empty(m_tasks, dtype=np.int64)
    task_end_off = np.empty(m_tasks, dtype=np.int64)
    task_rebal_flags = np.zeros((m_tasks, max_days), dtype=np.uint8)
    task_score_idx = np.empty(m_tasks, dtype=np.int32)
    task_buy_top_n = np.empty(m_tasks, dtype=np.int32)
    task_hold_top_m = np.empty(m_tasks, dtype=np.int32)
    task_short_top_n = np.empty(m_tasks, dtype=np.int32)
    task_short_hold_top_m = np.empty(m_tasks, dtype=np.int32)
    task_drift = np.empty(m_tasks, dtype=np.float64)
    task_max_gross = np.empty(m_tasks, dtype=np.float64)
    task_pos_cap = np.empty(m_tasks, dtype=np.float64)
    task_sector_cap = np.empty(m_tasks, dtype=np.float64)
    task_alloc_code = np.empty(m_tasks, dtype=np.int32)
    task_score_floor = np.empty(m_tasks, dtype=np.float64)
    task_match_close = np.empty(m_tasks, dtype=np.uint8)

    cursor = 0
    for k, t in enumerate(tasks):
        idxs = t["indices"]
        n_d = len(idxs)
        task_start_off[k] = cursor
        all_indices[cursor : cursor + n_d] = idxs
        cursor += n_d
        task_end_off[k] = cursor
        for off in t["schedule"]:
            if 0 <= off < n_d:
                task_rebal_flags[k, off] = 1
        task_score_idx[k] = int(t["scoreIdx"])
        task_buy_top_n[k] = int(t["buyTopN"])
        task_hold_top_m[k] = int(t["holdTopM"])
        task_short_top_n[k] = int(t["shortTopN"])
        task_short_hold_top_m[k] = int(t["shortHoldTopM"])
        task_drift[k] = float(t["drift"])
        task_max_gross[k] = float(t["caps"][0])
        task_pos_cap[k] = float(t["caps"][1])
        task_sector_cap[k] = float(t["caps"][2])
        task_alloc_code[k] = ALLOC_SCORE if t["allocator"] == "score_weighted" else ALLOC_EQUAL
        task_score_floor[k] = float(t["scoreWeightFloor"])
        task_match_close[k] = 1 if t["matchMode"] == "close" else 0

    short = base_cfg.get("portfolioMode", "long_only") == "long_short"
    initial = float(base_cfg.get("initialCash", 1_000_000))
    long_gross = float(base_cfg.get("longGross", 1))
    short_gross = float(base_cfg.get("shortGross", 1)) if short else 0.0
    risk_ctrl = panel_risk_controls(base_cfg)
    max_daily_loss_pct = abs(float(risk_ctrl.max_daily_loss_pct)) if risk_ctrl.max_daily_loss_pct else 0.0
    max_holdings = int(risk_ctrl.max_holdings or 0)
    stop_loss_pct = float(risk_ctrl.stop_loss_pct or 0.0)
    take_profit_pct = float(risk_ctrl.take_profit_pct or 0.0)
    trailing_atr_mult = float(risk_ctrl.trailing_atr_mult or 0.0)
    max_drawdown_halt_pct = float(risk_ctrl.max_drawdown_halt_pct or 0.0)
    adv = float(base_cfg.get("maxAdvParticipation", 0.10) or 0.0)
    impact = float(base_cfg.get("impactCoeffBps", 0.0) or 0.0)
    borrow = float(base_cfg.get("shortBorrowAnnualRate", base_cfg.get("short_borrow_annual_rate", 0.03)))
    ttl = int(base_cfg.get("retryTtlDays", 3))
    allow_adjusted = bool(base_cfg.get("allowAdjustedExecution", False))
    exclude_st = bool(base_cfg.get("excludeSt", True))

    regime_ma_window = int(base_cfg.get("regimeMaWindow", 0) or 0)
    regime_vol_cap = float(base_cfg.get("regimeVolCap", 0) or 0.0)
    defensive_exposure = float(np.clip(float(base_cfg.get("defensiveExposure", 0.3)), 0.0, 1.0))
    dd_trigger = float(base_cfg.get("ddReduceTriggerPct", 0) or 0.0)
    dd_recover = float(base_cfg.get("ddRecoverPct", dd_trigger / 2.0))
    dd_factor = float(np.clip(float(base_cfg.get("ddReduceFactor", 0.5)), 0.0, 1.0))

    has_bench = prep.bench_index >= 0
    bench_close = (
        np.ascontiguousarray(prep.signal_close[:, prep.bench_index], dtype=np.float64)
        if has_bench
        else np.empty(0, dtype=np.float64)
    )
    step_sizes = _step_sizes_for_profile(prep, profile, base_cfg)

    mat = kernels["batch_panel_sweep_metrics"](
        prep.open_raw,
        prep.high_raw,
        prep.close_raw,
        prep.pre_close,
        prep.signal_close,
        prep.atr14_raw,
        prep.volume,
        prep.amount,
        prep.is_suspended,
        prep.up_limit,
        prep.down_limit,
        prep.share_factor,
        prep.has_share_factor,
        prep.exec_unavail,
        prep.has_exec_unavail,
        prep.is_st,
        prep.has_is_st,
        prep.membership,
        prep.has_membership,
        prep.investable,
        prep.sector_ids,
        prep.num_sectors,
        prep.day_ids,
        prep.day_ymd,
        prep.is_eod_bar,
        prep.list_day_idx,
        prep.delist_day_idx,
        prep.delist_ymd,
        step_sizes,
        prep.star_market,
        prep.board_normal_rate,
        prep.act_offsets,
        prep.act_ex_ymd,
        prep.act_dividend,
        prep.act_split,
        prep.act_pay_ymd,
        prep.act_recovery,
        bench_close,
        has_bench,
        prep.defensive_index,
        np.ascontiguousarray(scores_stack, dtype=np.float64),
        task_score_idx,
        task_start_off,
        task_end_off,
        all_indices,
        task_rebal_flags,
        task_buy_top_n,
        task_hold_top_m,
        task_short_top_n,
        task_short_hold_top_m,
        task_drift,
        task_max_gross,
        task_pos_cap,
        task_sector_cap,
        task_alloc_code,
        task_score_floor,
        task_match_close,
        initial,
        bool(profile.allow_short),
        short,
        bool(profile.allow_fractional),
        profile.price_limit_mode == "cn_board",
        panel.market == "CN",
        exclude_st,
        int(profile.settlement_days),
        float(profile.commission_rate),
        float(profile.min_commission),
        float(profile.buy_stamp_duty),
        float(profile.sell_stamp_duty),
        float(profile.slippage_bps),
        adv,
        impact,
        borrow,
        ttl,
        allow_adjusted,
        max_daily_loss_pct,
        max_holdings,
        stop_loss_pct,
        take_profit_pct,
        trailing_atr_mult,
        max_drawdown_halt_pct,
        long_gross,
        short_gross,
        regime_ma_window,
        regime_vol_cap,
        defensive_exposure,
        dd_trigger,
        dd_recover,
        dd_factor,
        int(profile.annual_trading_days),
    )
    return [_summary_row_to_metrics(mat[k]) for k in range(m_tasks)]
