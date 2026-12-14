"""Independent Risk Control Layer + Three-Library Integration (Card 174 & Emotion Cycle Cap)."""

from __future__ import annotations

from bisect import bisect_right
from dataclasses import dataclass, field
from typing import Any

from .broker import Broker, OrderIntent, RejectRecord


def sector_label(metadata) -> str:
    for field in ("sector", "industry"):
        value = metadata.get(field)
        if isinstance(value, str) and value.strip().upper() not in ("", "UNKNOWN"):
            return value.strip()
    return "Unknown"


def halted_target(current: float, target: float, tolerance: float) -> float:
    """Allow the reducing leg of a signed target while a daily loss halt is active."""
    if current * target < 0:
        return 0.0
    return current if abs(target) > abs(current) + tolerance else target


def daily_loss_reason(loss: float, limit: float) -> str:
    return f"触发单日最大亏损熔断 ({loss * 100:.1f}% >= {abs(limit) * 100:.1f}%)，当日暂停开新仓"


def industry_cap(config, default=None, *, nested_first=False):
    risk = config.get("risk") or {}
    scopes = (risk, config) if nested_first else (config, risk)
    for scope in scopes:
        for key in ("maxSectorPct", "sectorConcentration", "maxIndustryWeight", "max_industry_weight", "sectorCap", "sector_cap"):
            if scope.get(key) not in (None, ""):
                value = float(scope[key])
                if not 0 <= value < float("inf"):
                    raise ValueError("Industry cap must be finite and nonnegative")
                return value / 100 if 1 < value <= 100 else value
    return default


def portfolio_risk_caps(config: dict[str, Any], default_gross: float) -> tuple[float, float, float]:
    """Read panel gross limits in decimal units, including the legacy risk-field aliases."""
    risk = config.get("risk") or {}
    raw_gross = config.get("maxGrossExposure")
    if raw_gross in (None, ""):
        raw_gross = risk.get("maxTotalExposurePct")
    gross = float(default_gross if raw_gross in (None, "") else raw_gross)
    raw_pos = config.get("maxPositionPct")
    if raw_pos in (None, ""):
        raw_pos = risk.get("maxPositionPct")
    position = float(gross if raw_pos in (None, "") else raw_pos)
    sector = industry_cap(config, gross)
    if not all(0 <= value < float("inf") for value in (gross, position, sector)):
        raise ValueError("Gross, position and sector caps must be finite and nonnegative")
    return gross, position, sector


@dataclass(frozen=True)
class PanelRiskControls:
    """Resolved panel-level risk controls parsed uniformly across Python and Numba paths."""

    max_holdings: int | None = None
    stop_loss_pct: float | None = None
    take_profit_pct: float | None = None
    trailing_atr_mult: float | None = None
    max_drawdown_halt_pct: float | None = None
    max_daily_loss_pct: float | None = None


def _lookup_risk_value(config: dict[str, Any], keys: tuple[str, ...]) -> Any:
    risk = config.get("risk") or {}
    for scope in (config, risk):
        if not isinstance(scope, dict):
            continue
        for key in keys:
            val = scope.get(key)
            if val not in (None, ""):
                return val
    return None


def _optional_positive_float(raw: Any, label: str) -> float | None:
    if raw in (None, "", False):
        return None
    value = float(raw)
    if not (0.0 <= value < float("inf")):
        raise ValueError(f"{label} must be finite and nonnegative")
    return value if value > 0.0 else None


def _optional_positive_int(raw: Any, label: str) -> int | None:
    if raw in (None, "", False):
        return None
    fval = float(raw)
    if not (0.0 <= fval < float("inf")) or int(fval) != fval:
        raise ValueError(f"{label} must be a finite nonnegative integer")
    ival = int(fval)
    return ival if ival > 0 else None


def panel_risk_controls(config: dict[str, Any]) -> PanelRiskControls:
    """Parse all declared panel risk controls from top-level config or nested `risk` block."""
    return PanelRiskControls(
        max_holdings=_optional_positive_int(
            _lookup_risk_value(config, ("maxHoldings", "max_holdings")),
            "maxHoldings",
        ),
        stop_loss_pct=_optional_positive_float(
            _lookup_risk_value(config, ("stopLossPct", "stop_loss_pct")),
            "stopLossPct",
        ),
        take_profit_pct=_optional_positive_float(
            _lookup_risk_value(config, ("takeProfitPct", "take_profit_pct")),
            "takeProfitPct",
        ),
        trailing_atr_mult=_optional_positive_float(
            _lookup_risk_value(config, ("trailingAtrMult", "trailing_atr_mult")),
            "trailingAtrMult",
        ),
        max_drawdown_halt_pct=_optional_positive_float(
            _lookup_risk_value(config, ("maxDrawdownHaltPct", "max_drawdown_halt_pct")),
            "maxDrawdownHaltPct",
        ),
        max_daily_loss_pct=_optional_positive_float(
            _lookup_risk_value(config, ("maxDailyLossPct", "maxDailyLoss", "max_daily_loss_pct")),
            "maxDailyLossPct",
        ),
    )


@dataclass
class RiskConfig:
    max_position_pct: float = 0.35          # Single symbol cap (0..1)
    max_total_exposure_pct: float = 0.95    # Portfolio total exposure cap (0..1)
    max_sector_pct: float | None = None     # Single sector concentration cap (0..1)
    max_holdings: int = 10                  # Max concurrent positions
    stop_loss_pct: float | None = None      # e.g. 0.08 -> -8% hard stop
    take_profit_pct: float | None = None    # e.g. 0.25 -> +25% take profit
    trailing_atr_mult: float | None = None  # e.g. 2.0 -> 2N Turtle trailing stop
    max_drawdown_halt_pct: float | None = None  # e.g. 0.20 -> halt new buys if portfolio DD >= 20%
    max_daily_loss_pct: float | None = None     # e.g. 0.05 -> halt new buys for the day if daily loss >= 5%
    rebalance_tolerance: float = 0.0        # e.g. 0.01 -> skip target_percent rebalance if |target - cur| < 1%
    enable_card174_guard: bool = False
    enable_sentiment_cap: bool = False
    regulatory_blacklist: list[dict[str, Any]] = field(default_factory=list)
    sentiment_caps: dict[str, float] = field(default_factory=dict)  # trade_date -> max_exposure (0..1)
    sector_map: dict[str, str] = field(default_factory=dict)        # symbol -> sector/industry label

    max_industry_weight: float | None = None

    def __post_init__(self):
        if self.max_sector_pct is None:
            self.max_sector_pct = industry_cap({"maxIndustryWeight": self.max_industry_weight})


class RiskManager:
    """Evaluates pre-trade limits and intra-bar stop-loss / take-profit exits."""

    def __init__(self, cfg: RiskConfig, symbol_meta=None, sector_timeline=None) -> None:
        self.cfg = cfg
        self.symbol_meta = symbol_meta or {}
        self.sector_timeline = sector_timeline or {}
        self.peak_equity: float = 0.0
        self._current_day: str = ""
        self._day_start_equity: float = 0.0
        self._daily_loss_breached = False
        self._daily_loss_breach_pct = 0.0
        self._daily_loss_breach_dt = ""

    def sector_for(self, symbol: str, dt: str) -> str:
        if symbol in self.cfg.sector_map:
            return sector_label({"sector": self.cfg.sector_map[symbol]})
        history = self.sector_timeline.get(symbol, ())
        i = bisect_right(history, dt[:10], key=lambda item: item[0])
        return sector_label(history[i - 1][1] if i else self.symbol_meta.get(symbol, {}))

    def industry_exposure_snapshot(self, broker: Broker, dt: str, prices: dict[str, float]) -> dict[str, float]:
        equity = broker.total_equity(prices)
        result = {}
        for symbol, position in broker.positions.items():
            if abs(position.quantity) > 1e-9:
                label = self.sector_for(symbol, dt)
                weight = position.quantity * prices.get(symbol, position.avg_cost) / equity if equity > 0 else 0.0
                result[label] = result.get(label, 0.0) + weight
        return result

    def on_new_day(self, dt: str, equity: float) -> None:
        """Record the first equity baseline of each trading day for daily-loss circuit breaker."""
        day = str(dt or "")[:10]
        if day and day != self._current_day:
            self._current_day = day
            self._daily_loss_breached = False
            self._daily_loss_breach_pct = 0.0
            self._daily_loss_breach_dt = ""
            self._day_start_equity = float(equity) if equity > 0 else 0.0

    def current_daily_loss(self, dt: str, equity: float) -> float:
        day = str(dt or "")[:10]
        if day != self._current_day or self._day_start_equity <= 0:
            self.on_new_day(dt, equity)
            return 0.0
        return max(0.0, (self._day_start_equity - float(equity)) / self._day_start_equity)

    def observe_equity(self, dt: str, equity: float) -> float:
        loss = self.current_daily_loss(dt, equity)
        if self.cfg.max_daily_loss_pct and loss >= abs(self.cfg.max_daily_loss_pct):
            self._daily_loss_breached = True
            self._daily_loss_breach_pct = max(self._daily_loss_breach_pct, loss)
            self._daily_loss_breach_dt = self._daily_loss_breach_dt or str(dt)
        return loss

    def is_daily_loss_halted(self, dt: str, equity: float) -> tuple[bool, float]:
        loss = self.observe_equity(dt, equity)
        return self._daily_loss_breached, max(loss, self._daily_loss_breach_pct)

    def is_within_rebalance_tolerance(
        self,
        broker: Broker,
        intent: OrderIntent,
        prices: dict[str, float],
        exec_price: float,
    ) -> bool:
        """Skip tiny target_percent drift orders on existing positions to reduce turnover churn."""
        tol = float(self.cfg.rebalance_tolerance or 0.0)
        if tol <= 0 or intent.kind != "target_percent" or intent.value <= 0:
            return False
        pos = broker.positions.get(intent.symbol)
        if pos is None or pos.quantity <= 1e-9:
            return False
        eq = broker.total_equity({**prices, intent.symbol: exec_price})
        if eq <= 0:
            return False
        cur_pct = max(0.0, pos.quantity * exec_price) / eq
        if self._daily_loss_breached and intent.value > cur_pct:
            return False
        return abs(float(intent.value) - cur_pct) < tol

    def update_peak(self, equity: float) -> float:
        if equity > self.peak_equity:
            self.peak_equity = equity
        if self.peak_equity <= 0:
            return 0.0
        return max(0.0, (self.peak_equity - equity) / self.peak_equity)

    def _is_card174_blocked(self, symbol: str, dt: str) -> str | None:
        if not self.cfg.enable_card174_guard or not self.cfg.regulatory_blacklist:
            return None
        day = dt[:10]
        sym_code = symbol.split(".")[0]
        for item in self.cfg.regulatory_blacklist:
            code = str(item.get("code") or item.get("secid") or "").split(".")[-1]
            if not code or code != sym_code:
                continue
            start_d = str(item.get("startDate") or "")[:10]
            end_d = str(item.get("endDate") or "")[:10]
            if start_d and day < start_d:
                continue
            if end_d and day > end_d:
                continue
            return str(item.get("reason") or "卡片174交易所重点监控/严重异动红线")
        return None

    def effective_total_exposure_cap(self, dt: str) -> float:
        cap = float(self.cfg.max_total_exposure_pct)
        if self.cfg.enable_sentiment_cap and self.cfg.sentiment_caps:
            day_cap = self.cfg.sentiment_caps.get(dt[:10])
            if day_cap is not None:
                cap = min(cap, float(day_cap))
        return max(0.0, min(1.0, cap))

    def check_position_exits(
        self,
        broker: Broker,
        dt: str,
        bars_today: dict[str, dict[str, Any]],
        atr_by_symbol: dict[str, float | None],
    ) -> list[OrderIntent]:
        """Generate automatic risk exit orders (fixed stop, take profit, 2N ATR trailing stop)."""
        exits: list[OrderIntent] = []
        for sym, pos in list(broker.positions.items()):
            if pos.quantity <= 1e-9 or sym not in bars_today:
                continue
            px = float(bars_today[sym]["close"])
            if pos.avg_cost <= 0 or px <= 0:
                continue
            ret = (px - pos.avg_cost) / pos.avg_cost
            if self.cfg.stop_loss_pct and ret <= -abs(self.cfg.stop_loss_pct):
                exits.append(
                    OrderIntent(sym, "target_percent", 0.0, f"触发固定止损 ({ret * 100:.1f}%)", dt)
                )
                continue
            if self.cfg.take_profit_pct and ret >= abs(self.cfg.take_profit_pct):
                exits.append(
                    OrderIntent(sym, "target_percent", 0.0, f"触发止盈离场 (+{ret * 100:.1f}%)", dt)
                )
                continue
            if self.cfg.trailing_atr_mult and atr_by_symbol.get(sym):
                atr_val = float(atr_by_symbol[sym] or 0.0)
                stop_px = pos.highest_price - abs(self.cfg.trailing_atr_mult) * atr_val
                if atr_val > 0 and px <= stop_px:
                    exits.append(
                        OrderIntent(
                            sym,
                            "target_percent",
                            0.0,
                            f"触发 {self.cfg.trailing_atr_mult}N 海龟移动止损 (止损位 {stop_px:.2f})",
                            dt,
                        )
                    )
        return exits

    def enforce_daily_loss_order(self, broker: Broker, intent: OrderIntent, dt: str,
                                 prices: dict[str, float], exec_price: float) -> tuple[OrderIntent | None, str | None]:
        sym = intent.symbol
        equity = broker.total_equity({**prices, sym: exec_price})
        halted, loss = self.is_daily_loss_halted(dt, equity)
        if not halted or exec_price <= 0:
            return intent, None

        pos = broker.positions.get(sym)
        current = pos.quantity if pos else 0.0
        target = (current + intent.value if intent.kind == "shares" else equity * intent.value / exec_price)
        allowed = halted_target(current, target, tolerance=1e-9)
        if allowed == target:
            return intent, None
        reason = daily_loss_reason(loss, self.cfg.max_daily_loss_pct)
        side = "BUY" if target > current else "SELL"
        broker.rejects.append(RejectRecord(sym, dt, side, abs(target - allowed), reason))
        if allowed == current:
            return None, reason
        return OrderIntent(sym, "shares", -current, intent.reason, intent.signal_dt), reason

    def compute_max_buy_notional(
        self,
        broker: Broker,
        intent: OrderIntent,
        dt: str,
        prices: dict[str, float],
        exec_price: float,
    ) -> tuple[float | None, str | None]:
        """Return a buy cap at the quoted price for callers that size orders separately."""
        pos = broker.positions.get(intent.symbol)
        current = pos.quantity if pos else 0.0
        equity = broker.total_equity({**prices, intent.symbol: exec_price})
        qty = intent.value if intent.kind == "shares" else equity * intent.value / exec_price - current
        if qty <= 1e-9:
            return None, None
        allowed, reason = self.check_order(broker, intent.symbol, dt, prices, "BUY", qty, exec_price)
        return (allowed * exec_price, reason) if allowed < qty else (None, None)

    def check_order(self, broker: Broker, sym: str, dt: str, prices: dict[str, float], side: str,
                    qty: float, mark: float, fill_price: float | None = None) -> tuple[float, str | None]:
        """Apply opening limits to either side after reserving shares that reduce exposure."""
        pos = broker.positions.get(sym)
        current = pos.quantity if pos else 0.0
        direction = 1 if side == "BUY" else -1
        closing = min(qty, max(0.0, -direction * current))
        opening = qty - closing
        if opening <= 1e-9:
            return qty, None

        equity = broker.total_equity({**prices, sym: mark})
        halted, daily_loss = self.is_daily_loss_halted(dt, equity)
        dd = self.update_peak(equity)
        c174 = self._is_card174_blocked(sym, dt)
        active = {s: abs(p.quantity) * (mark if s == sym else prices.get(s, p.avg_cost))
                  for s, p in broker.positions.items() if abs(p.quantity) > 1e-9}
        reason = None
        if halted:
            reason = daily_loss_reason(daily_loss, self.cfg.max_daily_loss_pct)
        elif c174:
            reason = f"风控拦截：{c174}"
        elif self.cfg.max_drawdown_halt_pct and dd >= abs(self.cfg.max_drawdown_halt_pct):
            reason = f"触发组合回撤熔断 ({dd * 100:.1f}% >= {self.cfg.max_drawdown_halt_pct * 100:.1f}%)，暂停开新仓"
        elif sym not in active and len(active) >= self.cfg.max_holdings:
            reason = f"超过最大同时持股数上限 ({self.cfg.max_holdings})"
        if reason:
            broker.rejects.append(RejectRecord(sym, dt, side, opening, reason))
            return closing, reason

        # After a reversal, only the remaining opening-side position consumes capacity.
        active[sym] = max(0.0, direction * current) * mark
        position_cap, total_cap = self.cfg.max_position_pct, self.effective_total_exposure_cap(dt)
        minimum_fee = proportional_fee = per_share_cost = rounding_margin = 0.0
        if fill_price is not None:
            profile = broker.profile
            stamp = profile.buy_stamp_duty if side == "BUY" else profile.sell_stamp_duty
            minimum_fee = profile.min_commission
            proportional_fee = fill_price * profile.commission_rate
            per_share_cost = abs(mark - fill_price) + fill_price * stamp
            rounding_margin = .00005 if minimum_fee or proportional_fee or stamp else 0.0

        def room(cap, exposure):
            # Post-fill equity pays for both legs. Commission is the larger of the
            # minimum fee and the proportional fee, so both bounds have to hold.
            return max(0.0, min(
                (cap * (equity - rounding_margin - fixed - closing * cost) - exposure) / (mark + cap * cost)
                for fixed, cost in ((minimum_fee, per_share_cost), (0.0, per_share_cost + proportional_fee))
            ))

        allowed = min(room(position_cap, active[sym]), room(total_cap, sum(active.values())))
        sector_cap = self.cfg.max_sector_pct
        if sector_cap is not None:
            sector = self.sector_for(sym, dt)
            gross = sum(value for symbol, value in active.items() if self.sector_for(symbol, dt) == sector)
            sector_room = room(sector_cap, gross)
            if sector_room < opening - 1e-9 and sector_room <= allowed:
                reason = f"已达行业集中度上限 ({sector} {sector_cap * 100:.0f}%)"
            allowed = min(allowed, sector_room)

        if allowed >= opening - 1e-9:
            return qty, None
        limited = broker._round_qty(allowed, sym) if fill_price is not None else allowed
        if limited <= 1e-9 and reason is None:
            reason = f"已达仓位风控上限 (单票 {position_cap * 100:.0f}% / 总仓 {total_cap * 100:.0f}%)"
        if reason:
            broker.rejects.append(RejectRecord(sym, dt, side, opening - limited, reason))
        return closing + limited, reason
