"""Close signals and daily portfolio execution over aligned market panels."""

from __future__ import annotations

from dataclasses import asdict, dataclass
from datetime import date

import numpy as np

from ..protocol import infer_cn_board_type, validate_edition_asset_inputs
from ..storage.importers.baostock_sync import _compute_limits
from .broker import Broker, OrderIntent, Position, RejectRecord
from .factor_engine import load_market_panel, panel_options, score_market_panel, safe_divide, lag
from .market_profiles import get_market_profile
from .metrics import compute_performance_metrics
from .portfolio_allocator import (allocate_leg, apply_weight_constraints, compute_regime_exposure_scale,
                                  select_with_hysteresis, shrunk_covariance, vol_target)
from .risk import daily_loss_reason, halted_target, panel_risk_controls, portfolio_risk_caps

FEE_FIELDS = {
    "commissionRate": "commission_rate", "minCommission": "min_commission",
    "sellStampDuty": "sell_stamp_duty", "buyStampDuty": "buy_stamp_duty",
    "slippageBps": "slippage_bps", "allowShort": "allow_short",
    "allowFractional": "allow_fractional", "stepSize": "step_size",
}

REASON_REBAL = "多因子组合调仓"
REASON_INDEX_EXIT = "指数成分已调出"
REASON_STOP_LOSS = "触发固定止损"
REASON_TAKE_PROFIT = "触发止盈离场"
REASON_TRAILING_STOP = "触发移动止损"
REASON_DD_HALT = "触发组合最大回撤熔断清仓"
RISK_EXIT_REASONS = frozenset({
    REASON_STOP_LOSS,
    REASON_TAKE_PROFIT,
    REASON_TRAILING_STOP,
    REASON_DD_HALT,
})


def _compute_raw_atr14(panel, *, period: int = 14) -> np.ndarray:
    """Strictly causal 14-day Average True Range on raw (unadjusted) price scale."""
    data_map = getattr(panel, "data", None)
    if isinstance(data_map, dict) and data_map.get("atr14_raw") is not None:
        return np.ascontiguousarray(data_map["atr14_raw"], dtype=np.float64)
    fields = getattr(panel, "fields", None) or {}
    if fields.get("atr14_raw") is not None:
        return np.ascontiguousarray(fields["atr14_raw"], dtype=np.float64)

    close = np.asarray(fields["close"], dtype=np.float64)
    t_len, n_syms = close.shape
    out = np.full((t_len, n_syms), np.nan, dtype=np.float64)
    if t_len == 0 or n_syms == 0:
        return out

    high = np.asarray(fields.get("high", close), dtype=np.float64)
    low = np.asarray(fields.get("low", close), dtype=np.float64)
    pre_close_raw = fields.get("pre_close")
    lag_close = lag(close, 1)
    if pre_close_raw is not None:
        pre_arr = np.asarray(pre_close_raw, dtype=np.float64)
        ref_close = np.where(np.isfinite(pre_arr) & (pre_arr > 0.0), pre_arr, lag_close)
    else:
        pre_arr = None
        ref_close = lag_close

    sf_raw = fields.get("share_factor")
    sf_arr = np.asarray(sf_raw, dtype=np.float64) if sf_raw is not None else None

    p = max(1, int(period))
    cnt = np.zeros(n_syms, dtype=np.int32)
    acc = np.zeros(n_syms, dtype=np.float64)
    cur = np.full(n_syms, np.nan, dtype=np.float64)
    last_sf = np.ones(n_syms, dtype=np.float64)
    has_sf_seen = np.zeros(n_syms, dtype=bool)

    for t in range(t_len):
        ref_t = ref_close[t]
        if sf_arr is not None:
            sf_t = sf_arr[t]
            valid_sf = np.isfinite(sf_t) & (sf_t > 0.0)
            changed = valid_sf & has_sf_seen & (np.abs(sf_t - last_sf) > 1e-10 * last_sf)
            if changed.any():
                ratio = np.where(changed, sf_t / last_sf, 1.0)
                cur = np.where(changed & np.isfinite(cur), cur / ratio, cur)
                acc = np.where(changed, acc / ratio, acc)
                if t > 0:
                    prev_c = close[t - 1]
                    unadj_ref = changed & np.isfinite(prev_c) & (
                        (pre_arr is None) | (np.abs(ref_t - prev_c) <= 1e-9)
                    )
                    if unadj_ref.any():
                        ref_t = np.where(unadj_ref, ref_t / ratio, ref_t)
            if valid_sf.any():
                last_sf = np.where(valid_sf, sf_t, last_sf)
                has_sf_seen = has_sf_seen | valid_sf

        h_t = high[t]
        l_t = low[t]
        fin_hl = np.isfinite(h_t) & np.isfinite(l_t)
        hl = np.where(fin_hl, np.maximum(0.0, h_t - l_t), np.nan)
        has_ref = fin_hl & np.isfinite(ref_t) & (ref_t > 0.0)
        hc = np.where(has_ref, np.abs(h_t - ref_t), 0.0)
        lc = np.where(has_ref, np.abs(l_t - ref_t), 0.0)
        tr_t = np.where(fin_hl, np.maximum(hl, np.maximum(hc, lc)), np.nan)

        fin = np.isfinite(tr_t)
        if fin.any():
            seeded = np.isfinite(cur)
            upd = seeded & fin
            if upd.any():
                cur[upd] = (cur[upd] * (p - 1) + tr_t[upd]) / float(p)
            init_m = (~seeded) & fin
            if init_m.any():
                acc[init_m] += tr_t[init_m]
                cnt[init_m] += 1
                ready = init_m & (cnt >= p)
                if ready.any():
                    cur[ready] = acc[ready] / float(p)
        out[t] = cur
    return np.ascontiguousarray(out, dtype=np.float64)


@dataclass
class RetryOrder:
    weight: float
    expires: int
    reason: str


def rebalance_indices(dates, config):
    period = config.get("rebalanceSchedule", config.get("rebalanceFrequency", "interval"))
    if period in ("interval", "daily", None):
        return set(range(0, len(dates), 1 if period == "daily" else max(1, int(config.get("rebalanceDays", 5)))))
    if period not in {"weekly", "monthly"}:
        raise ValueError("rebalanceSchedule must be interval, daily, weekly or monthly")
    indices = set()
    previous = None
    for i, day in enumerate(dates):
        bucket = date.fromisoformat(day[:10]).isocalendar()[:2] if period == "weekly" else day[:7]
        if bucket != previous:
            indices.add(i)
        previous = bucket
    return indices


def _target_weights(scores, returns, quantities, sectors, cfg, short, scale, defensive_scale, defensive_index, gross_limits):
    max_gross, position_cap, sector_cap = gross_limits
    risk_ctrl = panel_risk_controls(cfg)
    max_holdings = risk_ctrl.max_holdings
    top = int(cfg.get("buyTopN", cfg.get("topK", 15)))
    hold = int(cfg.get("holdTopM", max(top, top + 5)))
    bottom = int(cfg.get("shortTopN", top))
    hold_short = int(cfg.get("shortHoldTopM", max(bottom, hold)))
    if short and top and bottom:
        available = int(np.isfinite(scores).sum())
        if available < top + bottom:
            top = min(top, max(1, round(available * top / (top + bottom))))
    selected = select_with_hysteresis(scores, np.flatnonzero(quantities > 1e-9), top, hold)
    forbidden = np.ones(len(scores), dtype=bool)
    forbidden[selected] = False
    shorts = select_with_hysteresis(-scores, np.flatnonzero(quantities < -1e-9), bottom, hold_short, forbidden) if short else []
    long_gross = float(cfg.get("longGross", 1.0))
    short_gross = float(cfg.get("shortGross", 1.0)) if short else 0.0
    if max_holdings is not None and max_holdings > 0:
        if not short:
            cap_n = max_holdings
            if (
                defensive_index is not None
                and defensive_scale > 0
                and long_gross > 0
                and defensive_index not in selected
                and len(selected) >= max_holdings
            ):
                cap_n = max(0, max_holdings - 1)
            if len(selected) > cap_n:
                selected = sorted(selected, key=lambda j: (-float(scores[j]), int(j)))[:cap_n]
        else:
            if len(selected) + len(shorts) > max_holdings:
                combined = [(-float(scores[j]), int(j), 1) for j in selected] + [
                    (float(scores[j]), int(j), -1) for j in shorts
                ]
                combined.sort(key=lambda item: (item[0], item[1], -item[2]))
                kept = combined[:max_holdings]
                selected = [j for _, j, side in kept if side == 1]
                shorts = [j for _, j, side in kept if side == -1]
    weights = np.zeros(len(scores))
    if selected:
        sel_ret = returns[:, selected] if returns is not None else None
        weights[selected] = allocate_leg(scores[selected], sel_ret, cfg) * long_gross
    if shorts:
        sh_ret = -returns[:, shorts] if returns is not None else None
        weights[shorts] = -allocate_leg(-scores[shorts], sh_ret, cfg) * short_gross

    active = np.flatnonzero(weights)
    method = cfg.get("allocator", cfg.get("allocationMethod", "equal_weight"))
    vol_goal = cfg.get("targetAnnualVol", 0.10 if method == "vol_target" else None)
    if active.size and vol_goal is not None:
        cov = shrunk_covariance(returns[:, active], float(cfg.get("covShrinkage", 0.2)))
        weights[active] = vol_target(weights[active], cov, float(vol_goal), max_gross)
    gross = min(abs(weights).sum(), max_gross)
    capped = np.zeros(len(scores))
    if active.size:
        capped[active] = apply_weight_constraints(weights[active], sectors[active], position_cap, sector_cap, gross)
        if short and short_gross > 0 and long_gross > 0:
            for sign, desired in ((1, long_gross), (-1, short_gross)):
                leg = capped * sign > 0
                other = capped * sign < 0
                other_desired = short_gross if sign == 1 else long_gross
                allowed = abs(capped[other]).sum() * desired / other_desired
                used = abs(capped[leg]).sum()
                if used > allowed:
                    capped[leg] *= allowed / used
    capped *= scale
    if defensive_index is not None and not short and defensive_scale > 0 and gross > 0:
        group = sectors[defensive_index]
        room = min(position_cap - capped[defensive_index],
                   sector_cap - abs(capped[sectors == group]).sum(), max_gross - abs(capped).sum())
        capped[defensive_index] += max(0, min(room, gross * defensive_scale))
    if active.size and vol_goal is not None:
        actual = np.flatnonzero(capped)
        if actual.size:
            cov = shrunk_covariance(returns[:, actual], float(cfg.get("covShrinkage", 0.2)))
            gross_cap = min(max_gross, abs(capped[actual]).sum())
            scaled = vol_target(capped[actual], cov, float(vol_goal), gross_cap)
            capped[actual] = apply_weight_constraints(
                scaled,
                sectors[actual],
                position_cap,
                sector_cap,
                min(gross_cap, abs(scaled).sum()),
            )
    return capped


class PanelExecution:
    def __init__(self, panel, profile, cfg, cash, caps):
        self.panel = panel
        self.cfg = cfg
        self.symbols = panel.symbols
        self.sectors = None
        self.index = {s: i for i, s in enumerate(self.symbols)}
        lots = {s: panel.metadata[s]["lot_size"] for s in self.symbols
                if panel.metadata.get(s, {}).get("lot_size")} if "stepSize" not in (cfg.get("feeOverrides") or {}) else {}
        self.broker = Broker(profile, cash, lots)
        self.caps = caps
        self.mark = np.full(len(self.symbols), np.nan)
        self.share_factor = np.ones(len(self.symbols))
        self.factor_days = np.full(len(self.symbols), "", dtype="U10")
        self.qty = np.zeros(len(self.symbols))
        self.active: set[int] = set()
        self._sector_ids, self._sector_vocab = panel.encoded_sectors()
        self._sec_has_rows = self._sector_ids.shape[0] >= len(panel.dates)
        self._sec_row = 0
        self.activity = set()
        self.realized = np.zeros(len(self.symbols))
        self.retry = {}
        self.retried_fills = self.expired = 0
        self.adv = float(cfg.get("maxAdvParticipation", 0.10) or 0)
        self.impact = float(cfg.get("impactCoeffBps", 0) or 0)
        self.borrow = float(cfg.get("shortBorrowAnnualRate", cfg.get("short_borrow_annual_rate", 0.03)))
        self.ttl = int(cfg.get("retryTtlDays", 3))
        self.traded_today = {}
        self.allow_adjusted = bool(cfg.get("allowAdjustedExecution", False))
        self.exec_meta = (
            {
                sym: {
                    **meta,
                    "actions": {
                        d: {"recovery": act["recovery"]}
                        for d, act in (meta.get("actions") or {}).items()
                        if act.get("recovery") is not None
                    },
                }
                for sym, meta in panel.metadata.items()
            }
            if self.allow_adjusted
            else panel.metadata
        )
        risk_ctrl = panel_risk_controls(cfg)
        self.max_holdings = risk_ctrl.max_holdings
        self.stop_loss_pct = risk_ctrl.stop_loss_pct
        self.take_profit_pct = risk_ctrl.take_profit_pct
        self.trailing_atr_mult = risk_ctrl.trailing_atr_mult
        self.max_drawdown_halt_pct = risk_ctrl.max_drawdown_halt_pct
        self.max_daily_loss_pct = risk_ctrl.max_daily_loss_pct
        self.entry_px = np.zeros(len(self.symbols), dtype=np.float64)
        self.highest_px = np.zeros(len(self.symbols), dtype=np.float64)
        self.stop_banned_cycle = np.full(len(self.symbols), -1, dtype=np.int32)
        self.dd_halted = False
        self.current_day = ""
        self.daily_loss_breached = False
        self.daily_loss_breach_pct = 0.0
        self.day_start_equity = float(cash)
        if not all(np.isfinite(value) and value >= 0 for value in (self.adv, self.impact, self.borrow)) or self.ttl < 0:
            raise ValueError("Participation, impact, borrow rate and retry TTL must be finite and nonnegative")

    def update_fold_config(self, cfg, profile, caps):
        """Switch target/risk configuration across continuous WFO fold boundaries without resetting positions."""
        self.cfg = cfg
        self.caps = caps
        self.broker.profile = profile
        self.adv = float(cfg.get("maxAdvParticipation", 0.10) or 0)
        self.impact = float(cfg.get("impactCoeffBps", 0) or 0)
        self.borrow = float(cfg.get("shortBorrowAnnualRate", cfg.get("short_borrow_annual_rate", 0.03)))
        self.ttl = int(cfg.get("retryTtlDays", 3))
        risk_ctrl = panel_risk_controls(cfg)
        self.max_holdings = risk_ctrl.max_holdings
        self.stop_loss_pct = risk_ctrl.stop_loss_pct
        self.take_profit_pct = risk_ctrl.take_profit_pct
        self.trailing_atr_mult = risk_ctrl.trailing_atr_mult
        self.max_drawdown_halt_pct = risk_ctrl.max_drawdown_halt_pct
        self.max_daily_loss_pct = risk_ctrl.max_daily_loss_pct

    def _observe_daily_equity(self, day, equity):
        day_key = str(day)[:10]
        if day_key != self.current_day:
            self.current_day = day_key
            self.day_start_equity = max(0.0, equity)
            self.daily_loss_breached = False
            self.daily_loss_breach_pct = 0.0
        loss = max(0.0, (self.day_start_equity - equity) / self.day_start_equity) if self.day_start_equity else 0.0
        if self.max_daily_loss_pct and loss >= abs(self.max_daily_loss_pct):
            self.daily_loss_breached = True
            self.daily_loss_breach_pct = max(self.daily_loss_breach_pct, loss)
        return loss

    def begin_day(self, i):
        self._sec_row = i if self._sec_has_rows else 0
        self.sectors = self.panel.sectors_at(i)
        self.industries = self.panel.industries_at(i)
        self.broker.on_new_day(self.panel.dates[i][:10])
        self.traded_today.clear()
        day = self.panel.dates[i]
        marks = {self.symbols[j]: self.mark[j] for j in self.active}
        ev_before = len(self.broker.account_events)
        realized = self.broker.account_session(day, self.exec_meta, marks)
        for ev in self.broker.account_events[ev_before:]:
            kind = ev.get("kind")
            sym_ev = ev.get("symbol")
            if sym_ev not in self.index:
                continue
            j_ev = self.index[sym_ev]
            if kind == "公司行动":
                q_before = float(ev.get("sharesBefore") or 0.0)
                ratio_ev = float(ev.get("shareRatio") or 1.0)
                div_ev = (float(ev.get("cash") or 0.0) / q_before) if abs(q_before) > 1e-12 else 0.0
                if ratio_ev > 0.0:
                    if self.entry_px[j_ev] > 0.0:
                        self.entry_px[j_ev] = max(0.0, (self.entry_px[j_ev] - div_ev) / ratio_ev)
                    if self.highest_px[j_ev] > 0.0:
                        self.highest_px[j_ev] = max(0.0, (self.highest_px[j_ev] - div_ev) / ratio_ev)
            elif kind == "退市敞口隔离":
                self.entry_px[j_ev] = 0.0
                self.highest_px[j_ev] = 0.0
        for sym, value in marks.items():
            j = self.index[sym]
            self.mark[j] = value
            pos = self.broker.positions.get(sym)
            q_val = pos.quantity if pos else 0.0
            self.qty[j] = q_val
            if abs(q_val) <= 1e-12:
                self.active.discard(j)
                self.entry_px[j] = 0.0
                self.highest_px[j] = 0.0
            else:
                self.active.add(j)
        for sym, amount in realized.items():
            self.realized[self.index[sym]] += amount
        factors = None if self.allow_adjusted else self.panel.fields.get("share_factor")
        unavail = None if self.allow_adjusted else self.panel.fields.get("execution_unavailable")
        if factors is not None:
            known = np.isfinite(factors[i]) & (factors[i] > 0)
            if unavail is not None:
                known = known & (unavail[i] != 1)
            for j in list(self.active):
                if known[j] and abs(factors[i, j] - self.share_factor[j]) > 1e-10 * self.share_factor[j]:
                    ratio = factors[i, j] / self.share_factor[j]
                    sym = self.symbols[j]
                    if self.broker.factor_action_days.get(sym, "") > self.factor_days[j]:
                        continue
                    self.broker.apply_return_factor(sym, ratio, day, self.mark[j])
                    self.qty[j] = self.broker.positions[sym].quantity
                    self.mark[j] /= ratio
                    if ratio > 0.0:
                        if self.entry_px[j] > 0.0:
                            self.entry_px[j] /= ratio
                        if self.highest_px[j] > 0.0:
                            self.highest_px[j] /= ratio
            self.share_factor[known] = factors[i, known]
            self.factor_days[known] = day[:10]
        mv_mark = sum(self.qty[j] * self.mark[j] for j in self.active if np.isfinite(self.mark[j]))
        self._observe_daily_equity(day, self.broker.cash + self.broker.total_receivables() + mv_mark)

    def _effective_field_row(self, i, field):
        raw = self.panel[field][i]
        if not self.allow_adjusted:
            unavail = self.panel.fields.get("execution_unavailable")
            if unavail is not None:
                held_unavail = (unavail[i] == 1) & (self.qty != 0)
                if held_unavail.any():
                    raw = np.where(held_unavail, np.nan, raw)
            return raw
        sig_close = self.panel.fields.get("signal_close")
        if sig_close is None:
            return raw
        if field == "close":
            return sig_close[i]
        base_close = self.panel["close"][i]
        scale = np.where(np.isfinite(base_close) & (base_close > 0) & np.isfinite(sig_close[i]),
                         sig_close[i] / base_close, 1.0)
        return raw * scale

    def prices_at(self, i, field):
        raw = self._effective_field_row(i, field)
        return np.where(np.isfinite(raw) & (raw > 0), raw, self.mark)

    def values(self, prices):
        return np.where(np.isfinite(prices), self.qty * prices, 0.0)

    def _bar(self, i, j, mode, previous_amount):
        p = self.panel
        symbol = self.symbols[j]
        field = "open" if mode == "next_open" else "close"
        price = self._effective_field_row(i, field)[j]
        today = p.dates[i][:10]
        meta = p.metadata.get(symbol, {})
        list_date = str(meta["list_date"])[:10] if meta.get("list_date") else ""
        delist_date = str(meta["delist_date"])[:10] if meta.get("delist_date") else ""
        unavail_field = p.fields.get("execution_unavailable")
        exec_unavail = bool(not self.allow_adjusted and unavail_field is not None and unavail_field[i, j] == 1)
        suspended = (symbol in self.broker.retired_symbols or p["is_suspended"][i, j] == 1 or not np.isfinite(price) or price <= 0
                     or not (p["volume"][i, j] > 0) or today < list_date or (delist_date and today > delist_date))
        amount = (previous_amount[j] if previous_amount is not None else 0.0) if mode == "next_open" else p["amount"][i, j]
        scale = 1.0
        if self.allow_adjusted and "signal_close" in p.fields and np.isfinite(p["close"][i, j]) and p["close"][i, j] > 0:
            scale = float(p.fields["signal_close"][i, j] / p["close"][i, j])
        bar = {"open": price, "close": price, "high": price, "low": price,
               "volume": 0.0 if suspended else 1.0, "is_suspended": bool(suspended),
               "execution_unavailable": exec_unavail,
               "up_limit": p["up_limit"][i, j] * scale, "down_limit": p["down_limit"][i, j] * scale}
        if self.broker.profile.price_limit_mode == "cn_board" and (not np.isfinite(bar["up_limit"]) or not np.isfinite(bar["down_limit"])):
            board = meta.get("board_type") or infer_cn_board_type(symbol, False)
            if board == "ST":
                board = infer_cn_board_type(symbol, False)
            if board == "INDEX":
                bar["up_limit"], bar["down_limit"] = None, None
            else:
                st_rows = p.fields.get("is_st")
                st = st_rows is not None and st_rows[i, j] == 1
                ul_fb, dl_fb = _compute_limits(p["pre_close"][i, j], board, st)
                bar["up_limit"] = (ul_fb * scale) if ul_fb is not None else None
                bar["down_limit"] = (dl_fb * scale) if dl_fb is not None else None
        return bar, float(amount) if np.isfinite(amount) and amount > 0 else 0.0

    def update_highest_prices(self, i):
        if not self.active:
            return
        p = self.panel
        today = p.dates[i][:10]
        close_row = self._effective_field_row(i, "close")
        high_row = self._effective_field_row(i, "high") if "high" in p.fields else close_row
        unavail_field = p.fields.get("execution_unavailable")
        for j in self.active:
            if self.qty[j] <= 1e-9:
                continue
            symbol = self.symbols[j]
            if symbol in self.broker.retired_symbols:
                continue
            if not self.allow_adjusted and unavail_field is not None and unavail_field[i, j] == 1:
                continue
            meta = p.metadata.get(symbol, {})
            list_date = str(meta["list_date"])[:10] if meta.get("list_date") else ""
            delist_date = str(meta["delist_date"])[:10] if meta.get("delist_date") else ""
            if p["is_suspended"][i, j] == 1 or not (p["volume"][i, j] > 0) or today < list_date or (delist_date and today > delist_date):
                continue
            c_eff = float(close_row[j])
            if not np.isfinite(c_eff) or c_eff <= 0.0:
                continue
            h_eff = float(high_row[j])
            hi = h_eff if (np.isfinite(h_eff) and h_eff > 0.0) else c_eff
            if c_eff > hi:
                hi = c_eff
            if hi > self.highest_px[j]:
                self.highest_px[j] = hi

    def evaluate_risk_exits(self, i, atr14_raw, rebal_cycle_id):
        """Evaluate daily stop-loss, take-profit and ATR trailing-stop exits (long positions)."""
        if not (self.stop_loss_pct or self.take_profit_pct or self.trailing_atr_mult) or not self.active:
            return {}
        exits: dict[int, str] = {}
        p = self.panel
        is_cn_board = self.broker.profile.price_limit_mode == "cn_board"
        need_t1 = self.broker.profile.settlement_days >= 1
        for j in sorted(self.active):
            if self.qty[j] <= 1e-9 or self.entry_px[j] <= 0.0:
                continue
            symbol = self.symbols[j]
            if need_t1:
                pos = self.broker.positions.get(symbol)
                if pos is None or pos.sellable_qty <= 1e-9:
                    continue
            bar, _ = self._bar(i, j, "close", None)
            close_px = float(bar["close"])
            if bar["execution_unavailable"] or bar["is_suspended"] or not np.isfinite(close_px) or close_px <= 0.0:
                continue
            if is_cn_board:
                dl_lim = bar.get("down_limit")
                if dl_lim is not None and np.isfinite(dl_lim) and float(dl_lim) > 0.0 and abs(close_px - float(dl_lim)) <= 1e-4:
                    continue
            reason = None
            if self.stop_loss_pct and close_px <= self.entry_px[j] * (1.0 - self.stop_loss_pct):
                reason = REASON_STOP_LOSS
            elif self.take_profit_pct and close_px >= self.entry_px[j] * (1.0 + self.take_profit_pct):
                reason = REASON_TAKE_PROFIT
            elif self.trailing_atr_mult and atr14_raw is not None and self.highest_px[j] > 0.0:
                scale = 1.0
                if self.allow_adjusted and "signal_close" in p.fields and np.isfinite(p["close"][i, j]) and p["close"][i, j] > 0.0:
                    scale = float(p.fields["signal_close"][i, j] / p["close"][i, j])
                atr_val = float(atr14_raw[i, j]) * scale
                if np.isfinite(atr_val) and atr_val > 0.0 and close_px <= self.highest_px[j] - self.trailing_atr_mult * atr_val:
                    reason = REASON_TRAILING_STOP
            if reason is not None:
                exits[j] = reason
                self.stop_banned_cycle[j] = rebal_cycle_id
        return exits

    def execute(self, i, mode, plan, previous_amount):
        day = self.panel.dates[i]
        no_expire = len(self.panel.dates) + 1_000_000
        open_only = mode == "next_open"
        orders = dict(self.retry) if open_only else {}
        retried = set(orders) - (plan or {}).keys()
        orders.update({
            j: RetryOrder(weight, no_expire if reason == REASON_DD_HALT else i + self.ttl, reason)
            for j, (weight, reason) in (plan or {}).items()
        })
        prices = self.prices_at(i, "open" if open_only else "close")
        sec_ids_row = self._sector_ids[self._sec_row]
        mv_sum = 0.0
        gross_abs = 0.0
        sector_abs: dict[int, float] = {}
        active_vals: dict[int, float] = {}
        for k in self.active:
            pk = prices[k]
            vk = float(self.qty[k] * pk) if np.isfinite(pk) else 0.0
            active_vals[k] = vk
            mv_sum += vk
            av = abs(vk)
            gross_abs += av
            sk = int(sec_ids_row[k])
            sector_abs[sk] = sector_abs.get(sk, 0.0) + av
        receivables = self.broker.total_receivables()
        equity = self.broker.cash + receivables + mv_sum
        self._observe_daily_equity(day, equity)
        if not orders or equity <= 0:
            return
        # Trim existing longs and open shorts first, then cover shorts before adding longs.
        ordered = sorted(orders, key=lambda j: (orders[j].weight * equity >= active_vals.get(j, 0.0),
                                                active_vals.get(j, 0.0) == 0.0, j))
        max_gross, pos_cap, sector_cap = self.caps
        for j in ordered:
            order = orders[j]
            if j in retried and i > order.expires:
                self.expired += 1
                del self.retry[j]
                continue
            if self.dd_halted and order.weight != 0.0:
                self.retry.pop(j, None)
                continue
            symbol = self.symbols[j]
            if self.panel.membership is not None and self.panel.investable[j] and not self.panel.membership[i, j]:
                # A pending add or retry must not reopen an index member after its exit.
                order = RetryOrder(0.0, order.expires, REASON_INDEX_EXIT)
            equity = self.broker.cash + receivables + mv_sum
            self._observe_daily_equity(day, equity)
            if equity <= 0:
                break
            cur_val = active_vals.get(j, 0.0)
            target = order.weight * equity
            delta = target - cur_val
            if abs(delta) < 1e-6:
                self.retry.pop(j, None)
                continue
            side = "BUY" if delta > 0 else "SELL"
            bar, amount = self._bar(i, j, mode, previous_amount)
            price = bar["open"] if open_only else bar["close"]
            if self.daily_loss_breached:
                allowed = halted_target(cur_val, target, tolerance=1e-6)
                if allowed != target:
                    opening_shares = float(abs(target - allowed) / prices[j]) if prices[j] > 0 else 0.0
                    reason = daily_loss_reason(self.daily_loss_breach_pct, self.max_daily_loss_pct)
                    self.broker.rejects.append(RejectRecord(symbol, day, side, opening_shares, reason))
                    if allowed == cur_val:
                        self.retry.pop(j, None)
                        continue
                    # Only a flat target may survive as a retry after a prohibited reversal.
                    order = RetryOrder(0.0, order.expires, order.reason)
                    delta = -cur_val
            if not np.isfinite(price) or bar["is_suspended"]:
                rejected = "标的停牌或无可成交行情"
            elif self.adv and amount <= 0:
                rejected = "参与率限制：参考成交额缺失或为零，等待有效成交额"
            else:
                rejected = self.broker._check_market_reject(bar, side, price, open_only=open_only)
            pos = self.broker.positions.get(symbol)
            original = self.qty[j]
            locked = side == "SELL" and original > 0 and pos.locked_qty > 1e-9
            if locked and pos.sellable_qty <= 1e-9:
                rejected = "A股 T+1 制度限制：当日买入持仓不可当日卖出"
            if (
                not rejected
                and self.max_holdings
                and abs(original) <= 1e-12
                and order.weight != 0.0
                and len(self.active) >= self.max_holdings
            ):
                rejected = f"超过最大同时持股数上限 ({self.max_holdings})"
            fill = None
            cap = None
            if rejected:
                requested = float(abs(delta) / prices[j]) if prices[j] > 0 else 0.0
                self.broker.rejects.append(RejectRecord(symbol, day, side, requested, rejected))
            else:
                cap = max(0.0, self.adv * amount - self.traded_today.get(j, 0.0)) if self.adv else None
                sec_j = int(sec_ids_row[j])
                current_abs = abs(cur_val)
                room_without_current = min(
                    equity * pos_cap,
                    equity * max_gross - (gross_abs - current_abs),
                    equity * sector_cap - (sector_abs.get(sec_j, 0.0) - current_abs),
                )
                # Crossing through zero can reuse the exposure released by closing the existing leg.
                closing = current_abs if cur_val * delta < 0 else 0.0
                desired = abs(order.weight * equity)
                if desired > max(0.0, room_without_current):
                    if closing and desired <= current_abs and cur_val * order.weight >= 0:
                        permitted = abs(delta)
                    else:
                        permitted = closing + max(0.0, room_without_current - (current_abs - closing))
                    delta = float(np.copysign(min(abs(delta), permitted), delta))
                if abs(delta) > 1e-6:
                    mark_map = {self.symbols[k]: float(prices[k]) for k in self.active if np.isfinite(prices[k])}
                    mark_map[symbol] = float(price)
                    shares = float(-original) if order.weight == 0 else float(delta / price)
                    fill = self.broker.execute_order(
                        OrderIntent(symbol, "shares", shares, order.reason, day),
                        day, bar, mark_map, match_mode=mode, max_trade_notional=cap,
                        impact_coeff_bps=self.impact, participation_amount=amount, strict_open=open_only,
                    )
            if fill is not None:
                self.activity.add(j)
                new_q = self.broker.positions[symbol].quantity
                self.qty[j] = new_q
                self.realized[j] += fill.pnl or 0.0
                self.traded_today[j] = self.traded_today.get(j, 0.0) + fill.amount
                self.retried_fills += int(j in retried)
                if fill.side == "BUY":
                    if original <= 1e-9 and new_q > 1e-9:
                        self.entry_px[j] = float(fill.price)
                        self.highest_px[j] = float(fill.price)
                    elif original > 1e-9 and new_q > 1e-9:
                        self.entry_px[j] = float((original * self.entry_px[j] + fill.amount) / new_q)
                        if fill.price > self.highest_px[j]:
                            self.highest_px[j] = float(fill.price)
                    elif new_q <= 1e-9:
                        self.entry_px[j] = 0.0
                        self.highest_px[j] = 0.0
                else:
                    if new_q <= 1e-9:
                        self.entry_px[j] = 0.0
                        self.highest_px[j] = 0.0
                if abs(new_q) <= 1e-12:
                    del self.broker.positions[symbol]
                    self.qty[j] = 0.0
                    self.active.discard(j)
                    self.entry_px[j] = 0.0
                    self.highest_px[j] = 0.0
                    new_val = 0.0
                    active_vals.pop(j, None)
                else:
                    self.active.add(j)
                    new_val = float(new_q * prices[j]) if np.isfinite(prices[j]) else 0.0
                    active_vals[j] = new_val
                mv_sum += new_val - cur_val
                d_abs = abs(new_val) - abs(cur_val)
                gross_abs += d_abs
                sec_j = int(sec_ids_row[j])
                sector_abs[sec_j] = sector_abs.get(sec_j, 0.0) + d_abs
            if order.weight == 0:
                # A partial close can leave an odd lot smaller than the normal opening step.
                blocked = abs(self.qty[j]) > 1e-9
            else:
                remaining = abs(delta) - (fill.shares * price if fill else 0.0)
                blocked = rejected or ((locked or cap is not None and cap < abs(delta))
                                       and remaining >= self.broker.step_size_for(symbol) * price)
            if blocked and i < order.expires and not (not open_only and order.reason == REASON_DD_HALT):
                self.retry[j] = order
            else:
                self.retry.pop(j, None)
                if blocked and j in retried:
                    self.expired += 1

    def close_day(self, i):
        self.mark = self.prices_at(i, "close")
        if self.borrow and (len(self.panel.dates[i]) == 10 or self.panel.dates[i][11:16] == {"CN":"15:00","HK":"16:00","US":"16:00"}.get(self.panel.market)):
            prices = {self.symbols[j]: float(self.mark[j]) for j in self.active if self.qty[j] < 0}
            if prices:
                for symbol, cost in self.broker.accrue_short_borrow(prices, self.borrow).items():
                    self.realized[self.index[symbol]] -= cost
        mv_end = sum(self.qty[j] * self.mark[j] for j in self.active if np.isfinite(self.mark[j]))
        return self.broker.cash + self.broker.total_receivables() + mv_end

    def snapshot(self, day, equity):
        held = sorted(self.active)
        if not held:
            return {"date": day, "count": 0, "grossExposure": 0.0, "netExposure": 0.0,
                    "industryWeights": {}, "sectorWeights": {}, "topHoldings": []}
        weights_map = {}
        gross = 0.0
        net = 0.0
        sectors: dict[str, float] = {}
        industries: dict[str, float] = {}
        for j in held:
            mk = self.mark[j]
            w = float(self.qty[j] * mk / equity) if (equity > 0 and np.isfinite(mk)) else 0.0
            weights_map[j] = w
            gross += abs(w)
            net += w
            sec_s = str(self.sectors[j])
            ind_s = self.industries[j] or sec_s
            industries[ind_s] = float(industries.get(ind_s, 0.0) + w)
            sectors[sec_s] = float(sectors.get(sec_s, 0.0) + w)
        top = sorted(held, key=lambda j: (-abs(weights_map[j]), j))[:10]
        return {"date": day, "count": len(held), "grossExposure": float(gross),
                "netExposure": float(net), "industryWeights": industries,
                "sectorWeights": sectors,
                "topHoldings": [{"symbol": self.symbols[j], "weight": weights_map[j], "sector": str(self.sectors[j])}
                                for j in top]}

    def attribution(self):
        by_symbol, by_sector = [], {}
        for j in sorted(self.activity):
            symbol, sector = self.symbols[j], str(self.sectors[j])
            pos = self.broker.positions.get(symbol)
            unrealized = float(pos.quantity * (self.mark[j] - pos.avg_cost) - pos.entry_fees) if pos else 0.0
            realized = float(self.realized[j])
            by_symbol.append({"symbol": symbol, "sector": sector, "realizedPnl": realized,
                              "unrealizedPnl": unrealized, "totalPnl": realized + unrealized})
            group = by_sector.setdefault(sector, {"sector": sector, "realizedPnl": 0.0, "unrealizedPnl": 0.0, "totalPnl": 0.0})
            for name in ("realizedPnl", "unrealizedPnl", "totalPnl"):
                group[name] += by_symbol[-1][name]
        return {"bySymbol": by_symbol, "bySector": list(by_sector.values())}


def serialize_panel_carry_state(state: dict) -> dict:
    """Serialize live PanelExecution + loop state for SQLite WFO checkpoint resume."""
    execution: PanelExecution = state["execution"]
    broker = execution.broker
    keep_idx = sorted(
        execution.active
        | set(execution.retry.keys())
        | set((state.get("pending") or {}).keys())
        | execution.activity
    )
    return {
        "broker": {
            "initial_cash": float(broker.initial_cash),
            "cash": float(broker.cash),
            "total_fees": float(broker.total_fees),
            "total_turnover": float(broker.total_turnover),
            "total_impact_cost": float(broker.total_impact_cost),
            "total_short_borrow_fee": float(broker.total_short_borrow_fee),
            "_last_unlocked_day": str(broker._last_unlocked_day),
            "_account_day": str(broker._account_day),
            "receivables": {str(k): float(v) for k, v in broker.receivables.items()},
            "unknown_pay_receivables": float(broker.unknown_pay_receivables),
            "booked_action_keys": [[str(s), str(d)] for s, d in sorted(broker.booked_action_keys)],
            "retired_claims": {str(s): [float(q), float(r)] for s, (q, r) in broker.retired_claims.items()},
            "factor_action_days": {str(k): str(v) for k, v in broker.factor_action_days.items()},
            "retired_symbols": sorted(broker.retired_symbols),
            "positions": {
                sym: {
                    "quantity": float(p.quantity),
                    "locked_qty": float(p.locked_qty),
                    "avg_cost": float(p.avg_cost),
                    "entry_dt": str(p.entry_dt),
                    "highest_price": float(p.highest_price),
                    "entry_fees": float(p.entry_fees),
                }
                for sym, p in broker.positions.items()
            },
        },
        "execution": {
            "active": sorted(int(j) for j in execution.active),
            "activity": sorted(int(j) for j in execution.activity),
            "mark": {str(j): float(execution.mark[j]) for j in keep_idx if np.isfinite(execution.mark[j])},
            "share_factor": {str(j): float(execution.share_factor[j]) for j in keep_idx},
            "factor_days": {str(j): str(execution.factor_days[j]) for j in keep_idx if execution.factor_days[j]},
            "qty": {str(j): float(execution.qty[j]) for j in execution.active},
            "realized": {str(j): float(execution.realized[j]) for j in execution.activity if execution.realized[j] != 0.0},
            "retry": {
                str(int(j)): [float(o.weight), int(o.expires), str(o.reason)]
                for j, o in execution.retry.items()
            },
            "retried_fills": int(execution.retried_fills),
            "expired": int(execution.expired),
            "current_day": str(execution.current_day),
            "daily_loss_breached": bool(execution.daily_loss_breached),
            "daily_loss_breach_pct": float(execution.daily_loss_breach_pct),
            "day_start_equity": float(execution.day_start_equity),
            "entry_px": {str(j): float(execution.entry_px[j]) for j in execution.active if execution.entry_px[j] > 0.0},
            "highest_px": {str(j): float(execution.highest_px[j]) for j in execution.active if execution.highest_px[j] > 0.0},
            "stop_banned_cycle": {
                str(j): int(execution.stop_banned_cycle[j])
                for j in np.flatnonzero(execution.stop_banned_cycle >= 0).tolist()
            },
            "dd_halted": bool(execution.dd_halted),
        },
        "peak": float(state["peak"]),
        "dd_reduced": bool(state["dd_reduced"]),
        "previous_scale": list(state["previous_scale"]) if state.get("previous_scale") is not None else None,
        "pending": (
            {str(int(j)): [float(w), str(r)] for j, (w, r) in state["pending"].items()}
            if state.get("pending")
            else None
        ),
        "bench_base": float(state["bench_base"]) if state.get("bench_base") is not None else None,
        "rebal_cycle_id": int(state.get("rebal_cycle_id", 0)),
        "last_equity": float(state["last_equity"]),
        "last_panel_idx": int(state["last_panel_idx"]) if state.get("last_panel_idx") is not None else None,
    }


def restore_panel_carry_state(panel, profile, cfg, initial_cash, caps, snap: dict) -> dict:
    """Restore live PanelExecution + loop state from a serialized checkpoint snapshot."""
    execution = PanelExecution(panel, profile, cfg, initial_cash, caps)
    broker = execution.broker
    b_snap = snap["broker"]
    broker.initial_cash = float(b_snap["initial_cash"])
    broker.cash = float(b_snap["cash"])
    broker.total_fees = float(b_snap["total_fees"])
    broker.total_turnover = float(b_snap["total_turnover"])
    broker.total_impact_cost = float(b_snap["total_impact_cost"])
    broker.total_short_borrow_fee = float(b_snap["total_short_borrow_fee"])
    broker._last_unlocked_day = str(b_snap["_last_unlocked_day"])
    broker._account_day = str(b_snap["_account_day"])
    broker.receivables = {str(k): float(v) for k, v in b_snap["receivables"].items()}
    broker.unknown_pay_receivables = float(b_snap["unknown_pay_receivables"])
    broker.booked_action_keys = {(str(s), str(d)) for s, d in b_snap["booked_action_keys"]}
    broker.retired_claims = {str(s): (float(q), float(r)) for s, (q, r) in b_snap["retired_claims"].items()}
    broker.factor_action_days = {str(k): str(v) for k, v in b_snap["factor_action_days"].items()}
    broker.retired_symbols = set(b_snap["retired_symbols"])
    broker.positions = {
        sym: Position(
            symbol=sym,
            quantity=float(pd_d["quantity"]),
            locked_qty=float(pd_d["locked_qty"]),
            avg_cost=float(pd_d["avg_cost"]),
            entry_dt=str(pd_d["entry_dt"]),
            highest_price=float(pd_d["highest_price"]),
            entry_fees=float(pd_d["entry_fees"]),
        )
        for sym, pd_d in b_snap["positions"].items()
    }
    e_snap = snap["execution"]
    execution.active = {int(j) for j in e_snap["active"]}
    execution.activity = {int(j) for j in e_snap["activity"]}
    for k, v in e_snap["mark"].items():
        execution.mark[int(k)] = float(v)
    for k, v in e_snap["share_factor"].items():
        execution.share_factor[int(k)] = float(v)
    for k, v in e_snap["factor_days"].items():
        execution.factor_days[int(k)] = str(v)
    for k, v in e_snap["qty"].items():
        execution.qty[int(k)] = float(v)
    for k, v in e_snap["realized"].items():
        execution.realized[int(k)] = float(v)
    execution.retry = {
        int(k): RetryOrder(float(w), int(exp), str(rsn))
        for k, (w, exp, rsn) in e_snap["retry"].items()
    }
    execution.retried_fills = int(e_snap["retried_fills"])
    execution.expired = int(e_snap["expired"])
    execution.current_day = str(e_snap["current_day"])
    execution.daily_loss_breached = bool(e_snap["daily_loss_breached"])
    execution.daily_loss_breach_pct = float(e_snap["daily_loss_breach_pct"])
    execution.day_start_equity = float(e_snap["day_start_equity"])
    for k, v in e_snap["entry_px"].items():
        execution.entry_px[int(k)] = float(v)
    for k, v in e_snap["highest_px"].items():
        execution.highest_px[int(k)] = float(v)
    for k, v in e_snap["stop_banned_cycle"].items():
        execution.stop_banned_cycle[int(k)] = int(v)
    execution.dd_halted = bool(e_snap["dd_halted"])

    prev_scale_raw = snap.get("previous_scale")
    pending_raw = snap.get("pending")
    return {
        "execution": execution,
        "peak": float(snap["peak"]),
        "dd_reduced": bool(snap["dd_reduced"]),
        "previous_scale": tuple(prev_scale_raw) if prev_scale_raw is not None else None,
        "pending": {int(k): (float(w), str(r)) for k, (w, r) in pending_raw.items()} if pending_raw else None,
        "bench_base": float(snap["bench_base"]) if snap.get("bench_base") is not None else None,
        "rebal_cycle_id": int(snap.get("rebal_cycle_id", 0)),
        "last_equity": float(snap["last_equity"]),
        "last_panel_idx": int(snap["last_panel_idx"]) if snap.get("last_panel_idx") is not None else None,
    }


def run_panel_backtest(panel, spec, *, scores=None, progress_cb=None, trace=None, metrics_only=False, carry_state=None):
    """Run the daily simulation. Returns legacy performance fields and panel extensions."""
    import time as _time
    from .accelerator import record_accel_stage
    from .numba_panel_backtest import can_use_numba_panel, prepare_panel_arrays, run_numba_panel_backtest

    cfg = panel_options(spec)
    error = validate_edition_asset_inputs(panel.symbols, panel.market, cfg.get("edition"))
    if error:
        raise ValueError(error)

    mode = cfg.get("matchMode", "next_open")
    if mode not in ("next_open", "close"):
        raise ValueError("matchMode must be next_open or close")
    profile = get_market_profile(panel.market, {
        FEE_FIELDS[key]: value for key, value in (cfg.get("feeOverrides") or {}).items() if key in FEE_FIELDS
    })
    portfolio_mode = cfg.get("portfolioMode", "long_only")
    if portfolio_mode not in {"long_only", "long_short"}:
        raise ValueError("portfolioMode must be long_only or long_short")
    short = portfolio_mode == "long_short"
    if short and (panel.market != "US" or not profile.allow_short):
        raise ValueError("Long-short portfolio requires a US profile with allowShort enabled")
    initial = float(cfg.get("initialCash", 1_000_000))
    long_gross = float(cfg.get("longGross", 1))
    short_gross = float(cfg.get("shortGross", 1)) if short else 0.0
    risk_cfg = cfg.get("risk") or {}
    raw_drift = cfg.get(
        "driftBandPct",
        cfg.get("rebalanceTolerance", risk_cfg.get("rebalanceTolerance", 0.02)),
    )
    drift = float(raw_drift if raw_drift is not None else 0.02)
    if not np.isfinite(initial) or initial <= 0 or not all(np.isfinite(v) and v >= 0 for v in (drift, long_gross, short_gross)):
        raise ValueError("Invalid capital, gross exposure or drift band")
    adv_v = float(cfg.get("maxAdvParticipation", 0.10) or 0)
    impact_v = float(cfg.get("impactCoeffBps", 0) or 0)
    borrow_v = float(cfg.get("shortBorrowAnnualRate", cfg.get("short_borrow_annual_rate", 0.03)))
    ttl_v = int(cfg.get("retryTtlDays", 3))
    if not all(np.isfinite(v) and v >= 0 for v in (adv_v, impact_v, borrow_v)) or ttl_v < 0:
        raise ValueError("Participation, impact, borrow rate and retry TTL must be finite and nonnegative")
    caps = portfolio_risk_caps(cfg, long_gross + short_gross)
    risk_ctrl = panel_risk_controls(cfg)
    start, end = panel.evaluation_start(cfg.get("startDate")), cfg.get("endDate") or panel.dates[-1]
    indices = [i for i, day in enumerate(panel.dates) if start <= day and (day <= end if len(end) > 10 else day[:10] <= end)]
    if not indices:
        raise ValueError("No trading dates in the backtest interval")
    unavailable = panel.fields.get("execution_unavailable")
    unavailable_summary = {}
    if not metrics_only and unavailable is not None and not bool(cfg.get("allowAdjustedExecution", False)):
        idx_arr = np.asarray(indices, dtype=int)
        members_sub = (
            panel.investable[None, :]
            if panel.membership is None
            else panel.membership[idx_arr] & panel.investable[None, :]
        )
        bad_mask = (unavailable[idx_arr] == 1) & members_sub
        for j in np.flatnonzero(bad_mask.any(axis=0)):
            bad_pos = np.flatnonzero(bad_mask[:, j])
            unavailable_summary[panel.symbols[j]] = {
                "days": int(len(bad_pos)),
                "firstDate": str(panel.dates[indices[int(bad_pos[0])]]),
                "lastDate": str(panel.dates[indices[int(bad_pos[-1])]]),
            }
    schedule = rebalance_indices([panel.dates[i] for i in indices], cfg)
    if scores is None:
        scores, _, _ = score_market_panel(panel, cfg)

    # Fast compiled Numba path (exact <1e-10 NAV & 100% trade/reject parity)
    prep = prepare_panel_arrays(panel) if (carry_state is None and can_use_numba_panel(panel, cfg, trace=trace)) else None
    if prep is not None:
        t_nb = _time.perf_counter()
        nb_out = run_numba_panel_backtest(
            panel,
            cfg,
            profile,
            scores,
            indices,
            schedule,
            caps,
            unavailable_summary,
            metrics_only=metrics_only,
            prep=prep,
        )
        if nb_out is not None:
            record_accel_stage(
                "panel_backtest",
                "cpu_numba",
                (_time.perf_counter() - t_nb) * 1000.0,
                shape=(len(indices), len(panel.symbols)),
                reason="numba_ok_active_set",
            )
            if progress_cb:
                progress_cb(100.0, "组合回测")
            return nb_out

    signal_close = panel.fields.get("signal_close", panel["close"])
    method = cfg.get("allocator", cfg.get("allocationMethod", "equal_weight"))
    vol_goal = cfg.get("targetAnnualVol", 0.10 if method == "vol_target" else None)
    needs_returns = (method not in ("equal_weight", "score_weighted")) or (vol_goal is not None)
    returns = (safe_divide(signal_close, lag(signal_close)) - 1) if needs_returns else None
    lookback = max(2, int(cfg.get("volLookback", 60)))
    bench_index = panel.symbols.index(panel.benchmark) if panel.benchmark in panel.symbols else None
    benchmark_close = signal_close[:, bench_index] if bench_index is not None else np.full(len(panel.dates), np.nan)
    defensive_index = panel.symbols.index(panel.defensive) if panel.defensive in panel.symbols else None
    atr14_raw = _compute_raw_atr14(panel) if risk_ctrl.trailing_atr_mult else None

    if carry_state is not None and carry_state.get("execution") is not None:
        execution = carry_state["execution"]
        execution.update_fold_config(cfg, profile, caps)
        fold_initial = float(carry_state.get("last_equity", initial))
        peak = float(carry_state.get("peak", fold_initial))
        bench_base = carry_state.get("bench_base", None)
        dd_reduced = bool(carry_state.get("dd_reduced", False))
        previous_scale = carry_state.get("previous_scale", None)
        pending = dict(carry_state["pending"]) if carry_state.get("pending") else None
        rebal_cycle_id = int(carry_state.get("rebal_cycle_id", 0))
    elif carry_state is not None and carry_state.get("snapshot") is not None:
        restored = restore_panel_carry_state(panel, profile, cfg, initial, caps, carry_state["snapshot"])
        execution = restored["execution"]
        fold_initial = float(restored["last_equity"])
        peak = float(restored["peak"])
        bench_base = restored["bench_base"]
        dd_reduced = bool(restored["dd_reduced"])
        previous_scale = restored["previous_scale"]
        pending = restored["pending"]
        rebal_cycle_id = int(restored["rebal_cycle_id"])
    else:
        execution = PanelExecution(panel, profile, cfg, initial, caps)
        fold_initial = initial
        peak = initial
        bench_base = None
        dd_reduced, previous_scale = False, None
        pending = None
        rebal_cycle_id = 0

    broker = execution.broker
    tr_start = len(broker.trades)
    rj_start = len(broker.rejects)
    ev_start = len(broker.account_events)
    fee_start = float(broker.total_fees)
    to_start = float(broker.total_turnover)
    imp_start = float(broker.total_impact_cost)
    bor_start = float(broker.total_short_borrow_fee)
    ret_start = int(execution.retried_fills)
    exp_start = int(execution.expired)

    equity_curve, holdings, signals, st_gaps = [], [], [], []
    no_expire = len(panel.dates) + 1_000_000
    for offset, i in enumerate(indices):
        day = panel.dates[i]
        plan = {}
        if offset in schedule:
            rebal_cycle_id += 1
        execution.begin_day(i)
        previous_amount = panel["amount"][i - 1] if i else np.zeros(len(panel.symbols))
        execution.execute(i, "next_open", pending, previous_amount)
        pending = None
        execution.mark = execution.prices_at(i, "close")
        execution.update_highest_prices(i)
        mv_mid = sum(execution.qty[j] * execution.mark[j] for j in execution.active if np.isfinite(execution.mark[j]))
        equity = broker.cash + broker.total_receivables() + mv_mid
        execution._observe_daily_equity(day, equity)
        peak = max(peak, equity)
        if execution.max_drawdown_halt_pct and peak > 0.0 and (peak - equity) / peak >= execution.max_drawdown_halt_pct:
            execution.dd_halted = True

        scale, dd_reduced = compute_regime_exposure_scale(benchmark_close[:i + 1], equity / peak - 1, cfg, dd_reduced)
        dd_scale = float(np.clip(cfg.get("ddReduceFactor", 0.5), 0, 1)) if dd_reduced else 1.0
        defensive_scale = max(0, dd_scale - scale)
        regime = scale, defensive_scale

        if execution.dd_halted:
            for j in list(execution.retry):
                if execution.retry[j].weight != 0.0:
                    del execution.retry[j]
                else:
                    execution.retry[j].expires = no_expire
                    execution.retry[j].reason = REASON_DD_HALT
            if day not in panel.valuation_only_dates:
                for j in sorted(execution.active):
                    if abs(execution.qty[j]) > 1e-12:
                        if mode == "close":
                            execution.retry.pop(j, None)
                            plan[j] = (0.0, REASON_DD_HALT)
                        elif j not in execution.retry:
                            plan[j] = (0.0, REASON_DD_HALT)
                if plan:
                    if mode == "close":
                        execution.execute(i, "close", plan, previous_amount)
                    else:
                        pending = plan
        else:
            risk_exits = (
                execution.evaluate_risk_exits(i, atr14_raw, rebal_cycle_id)
                if day not in panel.valuation_only_dates
                else {}
            )
            for j in risk_exits:
                if j in execution.retry and execution.retry[j].weight != 0.0:
                    del execution.retry[j]
            if day not in panel.valuation_only_dates and (offset in schedule or regime != previous_scale):
                members = panel.members_at(i)
                if panel.market == "CN" and cfg.get("excludeSt", True):
                    status = panel.fields.get("is_st")
                    statuses = status[i] if status is not None else np.full(len(members), np.nan)
                    if not metrics_only:
                        missing = np.flatnonzero(members & np.isfinite(panel["close"][i]) & ~np.isfinite(statuses))
                        if len(missing):
                            st_gaps.append({"date": day, "symbols": [panel.symbols[j] for j in missing]})
                    members = members & (statuses != 1)
                if execution.stop_loss_pct or execution.take_profit_pct or execution.trailing_atr_mult:
                    banned = execution.stop_banned_cycle == rebal_cycle_id
                    if banned.any():
                        members = members & (~banned)
                    for j_r, r_ord in execution.retry.items():
                        if r_ord.reason in RISK_EXIT_REASONS:
                            if members is panel.investable:
                                members = members.copy()
                            members[j_r] = False
                investable_scores = np.where(members, scores[i], np.nan)
                defense = defensive_index if defensive_index is not None and np.isfinite(panel["close"][i, defensive_index]) else None
                ret_slice = returns[max(0, i + 1 - lookback):i + 1] if returns is not None else None
                targets = _target_weights(investable_scores, ret_slice,
                                          execution.qty, execution.sectors, cfg, short, scale, defensive_scale, defense, caps)
                current = execution.values(execution.mark) / equity if equity > 0 else np.zeros_like(targets)
                selected = (abs(targets) > 1e-12) | (abs(execution.qty) > 1e-12)
                delta = abs(targets - current)
                needs = selected & (delta > 1e-12) & ((delta >= drift) | (targets == 0) | (current == 0)
                                                      | (targets * current < 0))
                plan = {j: (float(targets[j]), REASON_REBAL) for j in np.flatnonzero(needs)}
                # Preserve a blocked order's original lifetime when successive signals agree,
                # and never let a rebalance overwrite a pending risk-exit liquidation.
                for j in list(execution.retry):
                    if execution.retry[j].reason in RISK_EXIT_REASONS:
                        plan.pop(j, None)
                        continue
                    if j not in plan or abs(plan[j][0] - execution.retry[j].weight) >= max(drift, 1e-12):
                        del execution.retry[j]
                    else:
                        del plan[j]
                if not metrics_only:
                    signals.append({"date": day, "exposureScale": scale,
                                    "selected": [{"symbol": panel.symbols[j], "weight": float(targets[j])}
                                                 for j in np.flatnonzero(targets)]})
            for j, r_reason in risk_exits.items():
                if j in execution.retry and execution.retry[j].weight == 0.0:
                    execution.retry[j].reason = r_reason
                    plan.pop(j, None)
                else:
                    execution.retry.pop(j, None)
                    plan[j] = (0.0, r_reason)
            if plan:
                if mode == "close":
                    execution.execute(i, "close", plan, previous_amount)
                else:
                    pending = plan

        previous_scale = regime
        equity = execution.close_day(i)
        execution._observe_daily_equity(day, equity)
        peak = max(peak, equity)
        if execution.max_drawdown_halt_pct and peak > 0.0 and (peak - equity) / peak >= execution.max_drawdown_halt_pct:
            execution.dd_halted = True
        if not metrics_only:
            holding = execution.snapshot(day, equity)
            holdings.append(holding)
            gross_exp = holding["grossExposure"]
        else:
            gross_exp = (
                sum(abs(execution.qty[j] * execution.mark[j]) for j in execution.active if np.isfinite(execution.mark[j]))
                / equity
                if equity > 0
                else 0.0
            )
        if trace is not None:
            trace.append(dict(date=day, orders={panel.symbols[j]: value for j,value in plan.items()},
                              positions={s: vars(p).copy() for s, p in broker.positions.items()},
                              cash=broker.cash, receivable=broker.total_receivables(), equity=equity))
        bp = benchmark_close[i]
        if np.isfinite(bp) and bp > 0:
            bench_base = float(bp) if bench_base is None else bench_base
        equity_curve.append({
            "date": day, "equity": float(equity), "nav": float(equity / fold_initial) if fold_initial > 0 else 1.0,
            "benchmarkNav": float(bp) / bench_base if bench_base and np.isfinite(bp) and bp > 0 else None,
            "drawdownPct": float((equity / peak - 1) * 100),
            "positionPct": gross_exp * 100, "cash": float(broker.cash),
        })
        if progress_cb and (offset == 0 or offset % 25 == 0 or offset + 1 == len(indices)):
            progress_cb(100 * (offset + 1) / len(indices), "组合回测")

    if carry_state is not None:
        carry_state.clear()
        carry_state.update({
            "execution": execution,
            "peak": float(peak),
            "dd_reduced": bool(dd_reduced),
            "previous_scale": previous_scale,
            "pending": dict(pending) if pending else None,
            "bench_base": bench_base,
            "rebal_cycle_id": int(rebal_cycle_id),
            "last_equity": float(equity_curve[-1]["equity"]) if equity_curve else float(fold_initial),
            "last_panel_idx": int(indices[-1]),
        })

    from .analytics_pro import compute_pro_metrics

    fold_trades = broker.trades[tr_start:]
    fold_rejects = broker.rejects[rj_start:]
    fold_events = broker.account_events[ev_start:]
    fold_fees = float(broker.total_fees - fee_start)
    fold_turnover = float(broker.total_turnover - to_start)
    fold_impact = float(broker.total_impact_cost - imp_start)
    fold_borrow = float(broker.total_short_borrow_fee - bor_start)
    fold_retried = int(execution.retried_fills - ret_start)
    fold_expired = int(execution.expired - exp_start)

    metrics, monthly = compute_performance_metrics(equity_curve, fold_trades, fold_rejects, fold_initial,
                                                   fold_fees, fold_turnover)
    if metrics_only:
        avg_eq = float(np.mean([r["equity"] for r in equity_curve])) if equity_curve else fold_initial
        ann_to = float(fold_turnover / avg_eq * 252 / max(len(equity_curve) - 1, 1)) if avg_eq > 0 else 0.0
        return {
            "metrics": metrics,
            "trades": [],
            "tradeCount": len(fold_trades),
            "proMetrics": {
                "annualTurnoverRatio": ann_to,
                "totalImpactCost": fold_impact,
                "totalShortBorrowFee": fold_borrow,
                "retriedFillsCount": fold_retried,
                "expiredRetryCount": fold_expired,
            },
            "retriedFillsCount": fold_retried,
            "expiredRetryCount": fold_expired,
        }
    pro = compute_pro_metrics(equity_curve, holdings, total_turnover=fold_turnover,
                              total_impact_cost=fold_impact, total_short_borrow_fee=fold_borrow,
                              retried_fills_count=fold_retried, expired_retry_count=fold_expired)
    out_payload = {"metrics": metrics, "monthlyReturns": monthly, "equityCurve": equity_curve,
            "accountEvents": fold_events, "stCoverageGaps": st_gaps, "valuationOnlyDates": list(panel.valuation_only_dates),
            "trades": [trade.to_dict() for trade in fold_trades], "rejects": [reject.to_dict() for reject in fold_rejects],
            "profile": asdict(profile), "benchmarkSymbol": panel.benchmark, "proMetrics": pro,
            "holdingsHistory": holdings, "attribution": execution.attribution(), "screenerHistory": signals,
            "retriedFillsCount": fold_retried, "expiredRetryCount": fold_expired,
            "executionUnavailable": unavailable_summary}
    if carry_state is not None:
        out_payload["foldStartEquity"] = float(fold_initial)
    return out_payload


def run_panel_backtest_from_spec(data_dir, spec, progress_cb=None):
    panel = load_market_panel(data_dir, spec)
    return run_panel_backtest(panel, spec, progress_cb=progress_cb)


_SORT_KEY_ALIASES = {
    "sharpe": "sharpeRatio",
    "sharperatio": "sharpeRatio",
    "return": "totalReturnPct",
    "totalreturnpct": "totalReturnPct",
    "annualizedreturnpct": "annualizedReturnPct",
    "cagr": "annualizedReturnPct",
    "calmar": "calmarRatio",
    "calmarratio": "calmarRatio",
    "sortino": "sortinoRatio",
    "sortinoratio": "sortinoRatio",
    "maxdrawdownpct": "maxDrawdownPct",
    "drawdown": "maxDrawdownPct",
    "winratepct": "winRatePct",
    "finalequity": "finalEquity",
}

_SCORE_AFFECTING_KEYS = frozenset({
    "factorWeights",
    "winsorMad",
    "standardize",
    "neutralizeIndustry",
    "neutralizeSize",
    "minFactorCoverage",
    "filters",
    "filterRules",
    "numericFilters",
    "excludeSt",
    "minPrice",
    "maxPrice",
    "minAmountWan",
    "minListDays",
})


def run_param_sweep(data_dir, spec, *, panel=None, progress_cb=None, check_cancelled=None):
    """High-speed single-process Numba `prange` parameter grid sweep over a MarketPanel.

    Accepts `spec` containing standard panel_backtest options plus:
      - `paramGrid`: dict[str, list[Any]] (Cartesian product) OR list[dict[str, Any]] (alias `candidates`)
      - `paramConstraints`: optional list of declarative constraints
      - `sortBy`: default `"sharpeRatio"` (aliases: `"sharpe"`, `"totalReturnPct"`, `"calmar"`, `"maxDrawdownPct"`, ...)
      - `topN`: optional int cap on returned rows
      - `maxCombos`: default 500 (hard safety cap 2000)
      - `minTrades`: default 0
      - `maxDrawdownPct`: optional max drawdown filter (%)
    """
    import itertools
    import json as _json
    import time as _time
    from .accelerator import get_accel_config, record_accel_stage, summarize_telemetry, telemetry_session
    from .analytics_pro import _evaluate_param_constraints, _normalize_drawdown_pct_limit
    from .numba_panel_backtest import can_use_numba_panel, prepare_panel_arrays, run_numba_batch_sweep

    t0 = _time.perf_counter()
    cfg = panel_options(spec)
    raw_grid = spec.get("paramGrid") if spec.get("paramGrid") is not None else spec.get("candidates")
    if not raw_grid:
        raise ValueError("paramGrid (or candidates) must be non-empty")

    max_combos = min(2000, max(1, int(spec.get("maxCombos") or 500)))
    axis_keys: list[str] = []
    if isinstance(raw_grid, dict):
        axis_keys = [str(k) for k in raw_grid.keys()]
        if not axis_keys:
            raise ValueError("paramGrid dict must have at least one parameter axis")
        value_lists = [list(raw_grid[k]) if isinstance(raw_grid[k], (list, tuple)) else [raw_grid[k]] for k in axis_keys]
        raw_combos = [dict(zip(axis_keys, vals)) for vals in itertools.product(*value_lists)]
    elif isinstance(raw_grid, list):
        raw_combos = [dict(item) for item in raw_grid if isinstance(item, dict)]
        axis_keys = sorted({str(k) for item in raw_combos for k in item.keys()})
    else:
        raise ValueError("paramGrid must be a dict of parameter lists or a list of candidate dicts")

    constraints = spec.get("paramConstraints") if isinstance(spec.get("paramConstraints"), list) else []
    combos: list[dict[str, Any]] = []
    skipped_constraint = 0
    for c in raw_combos:
        cand = dict(c)
        if "buyTopN" in cand and "holdTopM" not in cand:
            top = int(cand["buyTopN"])
            cand["holdTopM"] = max(top, int(cfg.get("holdTopM", top + 5)))
        if "shortTopN" in cand and "shortHoldTopM" not in cand:
            s_top = int(cand["shortTopN"])
            cand["shortHoldTopM"] = max(s_top, int(cfg.get("shortHoldTopM", s_top + 5)))
        eff_buy = int(cand.get("buyTopN", cfg.get("buyTopN", cfg.get("topK", 15))))
        eff_hold = int(cand.get("holdTopM", cfg.get("holdTopM", max(eff_buy, eff_buy + 5))))
        if eff_buy < 0 or eff_hold < eff_buy:
            skipped_constraint += 1
            continue
        if (cand.get("portfolioMode") or cfg.get("portfolioMode")) == "long_short":
            eff_sb = int(cand.get("shortTopN", cfg.get("shortTopN", eff_buy)))
            eff_sh = int(cand.get("shortHoldTopM", cfg.get("shortHoldTopM", max(eff_sb, eff_hold))))
            if eff_sb < 0 or eff_sh < eff_sb:
                skipped_constraint += 1
                continue
        if not _evaluate_param_constraints(cand, constraints, None):
            skipped_constraint += 1
            continue
        combos.append(cand)
        if len(combos) >= max_combos:
            break

    if not combos:
        raise ValueError("All parameter combinations were excluded by constraints")

    raw_sort = str(spec.get("sortBy") or "sharpeRatio").strip()
    sort_key = _SORT_KEY_ALIASES.get(raw_sort.lower(), raw_sort)
    top_n = int(spec["topN"]) if spec.get("topN") is not None else None
    min_trades = max(0, int(spec.get("minTrades") or 0))
    max_dd_limit = _normalize_drawdown_pct_limit(spec.get("maxDrawdownPct"))

    with telemetry_session() as telem:
        if panel is None:
            from .factor_engine import portfolio_uses_pit

            uses_pit = portfolio_uses_pit(cfg) or any(
                "factorWeights" in c and portfolio_uses_pit({**cfg, **c}) for c in combos
            )
            panel = load_market_panel(data_dir, cfg, include_pit=uses_pit)

        error = validate_edition_asset_inputs(panel.symbols, panel.market, cfg.get("edition"))
        if error:
            raise ValueError(error)
        profile = get_market_profile(panel.market, {
            FEE_FIELDS[key]: value for key, value in (cfg.get("feeOverrides") or {}).items() if key in FEE_FIELDS
        })
        portfolio_mode = cfg.get("portfolioMode", "long_only")
        if portfolio_mode not in {"long_only", "long_short"}:
            raise ValueError("portfolioMode must be long_only or long_short")
        short = portfolio_mode == "long_short"
        if short and (panel.market != "US" or not profile.allow_short):
            raise ValueError("Long-short portfolio requires a US profile with allowShort enabled")

        start, end = panel.evaluation_start(cfg.get("startDate")), cfg.get("endDate") or panel.dates[-1]
        indices = [i for i, day in enumerate(panel.dates) if start <= day and (day <= end if len(end) > 10 else day[:10] <= end)]
        if not indices:
            raise ValueError("No trading dates in the backtest interval")
        eval_dates = [panel.dates[i] for i in indices]

        # Deduplicate score matrices across candidates
        score_sig_to_idx: dict[str, int] = {}
        unique_scores: list[np.ndarray] = []
        combo_score_idx: list[int] = []
        for cand in combos:
            if check_cancelled is not None:
                check_cancelled()
            merged = {**cfg, **cand}
            sc_key_obj = {k: merged.get(k) for k in sorted(_SCORE_AFFECTING_KEYS) if k in merged}
            sig = _json.dumps(sc_key_obj, sort_keys=True, ensure_ascii=False, default=str)
            s_idx = score_sig_to_idx.get(sig)
            if s_idx is None:
                s_idx = len(unique_scores)
                score_sig_to_idx[sig] = s_idx
                sc_mat, _, _ = score_market_panel(panel, merged)
                unique_scores.append(np.ascontiguousarray(sc_mat, dtype=np.float64))
            combo_score_idx.append(s_idx)

        # Check if all combos are eligible for compiled single-process Numba prange sweep
        prep = prepare_panel_arrays(panel)
        all_numba = all(can_use_numba_panel(panel, {**cfg, **cand}, prep=prep) for cand in combos) and all(
            not any(
                k in cand
                for k in (
                    "feeOverrides",
                    "regimeMaWindow",
                    "regimeVolCap",
                    "ddReduceTriggerPct",
                    "maxDailyLossPct",
                    "initialCash",
                    "maxHoldings",
                    "max_holdings",
                    "stopLossPct",
                    "stop_loss_pct",
                    "takeProfitPct",
                    "take_profit_pct",
                    "trailingAtrMult",
                    "trailing_atr_mult",
                    "maxDrawdownHaltPct",
                    "max_drawdown_halt_pct",
                    "risk",
                )
            )
            for cand in combos
        )

        metrics_list: list[dict[str, Any]] = []
        engine_label = "python_panel"
        if all_numba:
            sched_cache: dict[tuple[Any, Any], set[int]] = {}
            tasks = []
            long_gross = float(cfg.get("longGross", 1))
            short_gross = float(cfg.get("shortGross", 1)) if short else 0.0
            for k, cand in enumerate(combos):
                merged = {**cfg, **cand}
                sched_key = (
                    merged.get("rebalanceSchedule", merged.get("rebalanceFrequency", "interval")),
                    int(merged.get("rebalanceDays", 5)),
                )
                sched = sched_cache.get(sched_key)
                if sched is None:
                    sched = rebalance_indices(eval_dates, merged)
                    sched_cache[sched_key] = sched
                risk_c = merged.get("risk") or {}
                raw_d = merged.get("driftBandPct", merged.get("rebalanceTolerance", risk_c.get("rebalanceTolerance", 0.02)))
                top = int(merged.get("buyTopN", merged.get("topK", 15)))
                hold = int(merged.get("holdTopM", max(top, top + 5)))
                bottom = int(merged.get("shortTopN", top))
                hold_short = int(merged.get("shortHoldTopM", max(bottom, hold)))
                tasks.append({
                    "indices": indices,
                    "schedule": sched,
                    "scoreIdx": combo_score_idx[k],
                    "buyTopN": top,
                    "holdTopM": hold,
                    "shortTopN": bottom,
                    "shortHoldTopM": hold_short,
                    "drift": float(raw_d if raw_d is not None else 0.02),
                    "caps": portfolio_risk_caps(merged, long_gross + short_gross),
                    "allocator": merged.get("allocator", merged.get("allocationMethod", "equal_weight")),
                    "scoreWeightFloor": float(merged.get("scoreWeightFloor", 0.05)),
                    "matchMode": merged.get("matchMode", "next_open"),
                })
            t_nb = _time.perf_counter()
            scores_stack = np.stack(unique_scores, axis=0)
            chunk_size = 32
            chunked_res: list[dict[str, Any]] = []
            nb_ok = True
            for c_start in range(0, len(tasks), chunk_size):
                if check_cancelled is not None:
                    check_cancelled()
                sub_tasks = tasks[c_start : c_start + chunk_size]
                sub_res = run_numba_batch_sweep(panel, cfg, profile, scores_stack, sub_tasks, prep=prep)
                if sub_res is None:
                    nb_ok = False
                    break
                chunked_res.extend(sub_res)
                if progress_cb and len(tasks) > chunk_size:
                    done_n = min(len(tasks), c_start + chunk_size)
                    progress_cb(100.0 * done_n / len(tasks), f"参数扫参 ({done_n}/{len(tasks)})")
            if check_cancelled is not None:
                check_cancelled()
            if nb_ok and len(chunked_res) == len(tasks):
                metrics_list = chunked_res
                engine_label = "numba_prange_panel"
                record_accel_stage(
                    "param_sweep",
                    "cpu_numba_prange",
                    (_time.perf_counter() - t_nb) * 1000.0,
                    shape=(len(combos), len(indices), len(panel.symbols)),
                    workers=get_accel_config().resolved_workers(),
                    reason="single_process_numba_prange",
                )

        if not metrics_list:
            for k, cand in enumerate(combos):
                if check_cancelled is not None:
                    check_cancelled()
                merged = {**cfg, **cand}
                out = run_panel_backtest(panel, merged, scores=unique_scores[combo_score_idx[k]], metrics_only=True)
                m = dict(out["metrics"])
                m.setdefault("annualTurnoverRatio", (out.get("proMetrics") or {}).get("annualTurnoverRatio", 0.0))
                metrics_list.append(m)
                if progress_cb and (k == 0 or (k + 1) % 10 == 0 or k + 1 == len(combos)):
                    progress_cb(100.0 * (k + 1) / len(combos), f"参数扫参 ({k + 1}/{len(combos)})")

    rows: list[dict[str, Any]] = []
    filtered_out = 0
    for idx_c, (cand, m) in enumerate(zip(combos, metrics_list)):
        tc = int(m.get("tradeCount") or 0)
        dd_abs = abs(float(m.get("maxDrawdownPct") or 0.0))
        if min_trades > 0 and tc < min_trades:
            filtered_out += 1
            continue
        if max_dd_limit is not None and dd_abs > max_dd_limit:
            filtered_out += 1
            continue
        sharpe_v = float(m.get("sharpeRatio") or 0.0)
        calmar_v = float(m.get("calmarRatio") or 0.0)
        rows.append({
            "comboId": idx_c,
            "params": cand,
            "sharpe": sharpe_v,
            "sharpeRatio": sharpe_v,
            "totalReturnPct": float(m.get("totalReturnPct") or 0.0),
            "annualizedReturnPct": float(m.get("annualizedReturnPct") or 0.0),
            "maxDrawdownPct": dd_abs,
            "calmar": calmar_v,
            "calmarRatio": calmar_v,
            "sortinoRatio": float(m.get("sortinoRatio") or 0.0),
            "winRatePct": float(m.get("winRatePct") or 0.0),
            "tradeCount": tc,
            "annualTurnoverRatio": round(float(m.get("annualTurnoverRatio") or 0.0), 4),
            "finalEquity": float(m.get("finalEquity") or 0.0),
            "metrics": m,
        })

    ascending = sort_key == "maxDrawdownPct"

    def _row_sort_val(r: dict[str, Any]) -> float:
        v = r.get(sort_key, (r.get("metrics") or {}).get(sort_key))
        if v is None or not np.isfinite(float(v)):
            return 1e18 if ascending else -1e18
        return float(v)

    rows.sort(key=_row_sort_val, reverse=not ascending)
    if top_n is not None and top_n > 0:
        rows = rows[:top_n]

    elapsed_ms = round((_time.perf_counter() - t0) * 1000.0, 2)
    best_row = rows[0] if rows else None
    if progress_cb:
        progress_cb(100.0, "参数扫参完成")

    return {
        "ok": True,
        "elapsedMs": elapsed_ms,
        "engine": engine_label,
        "totalCombos": len(raw_combos),
        "completedCombos": len(combos),
        "skippedByConstraint": skipped_constraint,
        "filteredOut": filtered_out,
        "sortBy": sort_key,
        "axisKeys": axis_keys,
        "bestParams": best_row["params"] if best_row else None,
        "bestMetrics": best_row["metrics"] if best_row else None,
        "rows": rows,
        "meta": {
            "universeId": panel.universe_id,
            "market": panel.market,
            "startDate": eval_dates[0],
            "endDate": eval_dates[-1],
            "symbolCount": int(panel.investable.sum()),
            "tradingDays": len(eval_dates),
            "computeTelemetry": summarize_telemetry(telem),
        },
    }
