"""Multi-market simulated execution broker (T+0/T+1, CN limits, float/lot sizing, fees, slippage)."""

from __future__ import annotations

import math
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from .market_profiles import MarketProfile

if TYPE_CHECKING:
    from .risk import RiskManager


@dataclass
class OrderIntent:
    symbol: str
    kind: str           # 'target_percent' | 'shares'
    value: float
    reason: str = ""
    signal_dt: str = ""


@dataclass
class Position:
    symbol: str
    quantity: float = 0.0
    locked_qty: float = 0.0          # Bought today under T+1 (CN) -> cannot be sold until next trading day
    avg_cost: float = 0.0
    entry_dt: str = ""
    highest_price: float = 0.0       # For ATR / trailing stop tracking

    entry_fees: float = 0.0       # Remaining opening fees allocated to shares still held

    def allocate_fill(self, qty: float, side: str, fee: float, price: float):
        """Allocate both sides' fees, including one fill crossing through zero."""
        is_closing = self.quantity > 0 if side == "SELL" else self.quantity < 0
        closed = min(qty, abs(self.quantity)) if is_closing else 0.0
        if not closed:
            self.entry_fees += fee
            return None, None
        entry_fee = self.entry_fees * closed / abs(self.quantity)
        exit_fee = fee * closed / qty
        self.entry_fees = self.entry_fees - entry_fee + (fee - exit_fee)
        gross = (price - self.avg_cost) * closed * (1 if side == "SELL" else -1)
        net = gross - entry_fee - exit_fee
        basis = self.avg_cost * closed + entry_fee
        return net, net / basis * 100 if basis > 0 else None

    @property
    def sellable_qty(self) -> float:
        if self.quantity <= 0:
            return 0.0
        return max(0.0, self.quantity - self.locked_qty)


@dataclass
class TradeFill:
    symbol: str
    date: str
    side: str           # 'BUY' | 'SELL'
    price: float
    shares: float
    amount: float
    fee: float
    pnl: float | None
    pnlPct: float | None
    reason: str
    execution_cost: float = 0.0

    def to_dict(self) -> dict[str, Any]:
        return {
            "symbol": self.symbol,
            "date": self.date,
            "side": self.side,
            "price": round(self.price, 4),
            "shares": round(self.shares, 6) if self.shares % 1 != 0 else int(round(self.shares)),
            "amount": round(self.amount, 2),
            "fee": round(self.fee, 2),
            "executionCost": round(self.execution_cost, 2),
            "pnl": round(self.pnl, 2) if self.pnl is not None else None,
            "pnlPct": round(self.pnlPct, 2) if self.pnlPct is not None else None,
            "reason": self.reason,
        }


@dataclass
class RejectRecord:
    symbol: str
    date: str
    side: str
    requestedShares: float
    reason: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "symbol": self.symbol,
            "date": self.date,
            "side": self.side,
            "requestedShares": round(self.requestedShares, 6),
            "reason": self.reason,
        }


def _flag_true(value: Any) -> bool:
    if value is None or value is False:
        return False
    if isinstance(value, float):
        return math.isfinite(value) and value != 0.0
    try:
        return bool(value)
    except TypeError:
        return False


def _finite_float(value: Any, default: float) -> float:
    if value is None:
        return default
    try:
        num = float(value)
    except (TypeError, ValueError):
        return default
    return num if math.isfinite(num) else default


def clip_cn_board_price(profile: MarketProfile, bar: dict[str, Any], price: float) -> float:
    """Clamp post-slippage execution price within CN board [down_limit, up_limit] bounds."""
    if profile.price_limit_mode != "cn_board" or not math.isfinite(price):
        return price
    down = _finite_float(bar.get("down_limit"), 0.0)
    up = _finite_float(bar.get("up_limit"), 0.0)
    if down > 0 and up > 0:
        if down <= up:
            return min(up, max(down, price))
        return price
    if up > 0:
        price = min(up, price)
    if down > 0:
        price = max(down, price)
    return price


def market_reject_reason(profile, bar, side, exec_price, *, open_only=False):
    if _flag_true(bar.get("execution_unavailable")):
        return "execution_unavailable"
    if _flag_true(bar.get("is_suspended")) or not _finite_float(bar.get("volume"), 0.0) > 0:
        return "suspended"
    if profile.price_limit_mode != "cn_board":
        return None
    # A traded reference outside the published band invalidates that band
    # (e.g. the first delisting-session open). No later intraday prices are needed.
    down = _finite_float(bar.get("down_limit"), 0.0)
    up = _finite_float(bar.get("up_limit"), 0.0)
    if (down > 0 and exec_price < down - 1e-4) or (up > 0 and exec_price > up + 1e-4):
        return None

    if side == "BUY":
        limit = _finite_float(bar.get("up_limit"), 0.0)
        low = exec_price if open_only else _finite_float(bar.get("low"), exec_price)
        if limit > 0:
            ceiling = limit - 1e-4
            if exec_price >= ceiling or (not open_only and low >= ceiling):
                return "limit_up"
    elif side == "SELL":
        limit = _finite_float(bar.get("down_limit"), 0.0)
        high = exec_price if open_only else _finite_float(bar.get("high"), exec_price)
        if limit > 0:
            floor = limit + 1e-4
            if exec_price <= floor or (not open_only and high <= floor):
                return "limit_down"
    return None


def is_star_equity(symbol, market):
    return market == "CN" and symbol.endswith(".SH") and symbol.startswith(("688", "689"))


def round_lot_quantity(qty, step, allow_fractional):
    if step <= 0:
        return max(0.0, qty)
    if allow_fractional:
        steps = math.floor((qty + 1e-12) / step)
        return round(max(0.0, steps * step), 8)
    steps = math.floor((qty + 1e-9) / step)
    return float(max(0, steps) * step)


class Broker:
    """MarketProfile-driven execution engine with float quantity support."""

    def __init__(
        self,
        profile: MarketProfile,
        initial_cash: float,
        symbol_lot_sizes: dict[str, float] | None = None,
    ) -> None:
        self.profile = profile
        self.initial_cash = float(initial_cash)
        self.cash = float(initial_cash)
        self.symbol_lot_sizes = dict(symbol_lot_sizes or {})
        self.positions: dict[str, Position] = {}
        self.trades: list[TradeFill] = []
        self.rejects: list[RejectRecord] = []
        self.total_fees: float = 0.0
        self.total_turnover: float = 0.0
        self.total_impact_cost: float = 0.0
        self.total_short_borrow_fee: float = 0.0
        self._last_unlocked_day: str = ""
        self._account_day = ""
        self.receivables = {}
        self.unknown_pay_receivables = 0.0
        self.booked_action_keys = set()
        self.retired_claims = {}
        self.account_events = []
        self.factor_action_days = {}
        self.retired_symbols = set()

    def step_size_for(self, symbol: str) -> float:
        if symbol in self.symbol_lot_sizes and self.symbol_lot_sizes[symbol] > 0:
            return float(self.symbol_lot_sizes[symbol])
        return float(self.profile.step_size)

    def on_new_day(self, dt: str) -> None:
        """Unlock T+1 shares when the trading date advances."""
        day_str = dt[:10]
        if day_str != self._last_unlocked_day:
            self._last_unlocked_day = day_str
            for pos in self.positions.values():
                pos.locked_qty = 0.0

    def update_trailing_highs(self, bars_today: dict[str, dict[str, Any]]) -> None:
        for sym, pos in self.positions.items():
            if pos.quantity > 1e-9 and sym in bars_today:
                hi = float(bars_today[sym].get("high") or bars_today[sym].get("close") or 0.0)
                if hi > pos.highest_price:
                    pos.highest_price = hi

    def total_receivables(self) -> float:
        return sum(self.receivables.values()) + self.unknown_pay_receivables

    def total_equity(self, prices: dict[str, float]) -> float:
        mv = 0.0
        for sym, pos in self.positions.items():
            if abs(pos.quantity) <= 1e-12:
                continue
            px = prices.get(sym, pos.avg_cost)
            mv += pos.quantity * px
        return self.cash + self.total_receivables() + mv

    def position_value(self, symbol: str, price: float) -> float:
        pos = self.positions.get(symbol)
        if not pos or abs(pos.quantity) <= 1e-12:
            return 0.0
        return pos.quantity * price

    def accrue_short_borrow(self, prices: dict[str, float], annual_rate: float, annual_days: int = 252) -> dict[str, float]:
        costs = {symbol: abs(pos.quantity) * prices.get(symbol, pos.avg_cost) * annual_rate / annual_days
                 for symbol, pos in self.positions.items() if pos.quantity < -1e-12}
        cost = sum(costs.values())
        self.cash -= cost
        self.total_short_borrow_fee += cost
        return costs

    def account_session(self, day, metadata, marks):
        """Book confirmed share/cash events once. Isolate delisted claims until an actual settlement arrives."""
        day = day[:10]
        if day == self._account_day:
            return {}
        previous_day = self._account_day
        self._account_day = day
        realized = {}
        for sym in list(dict.fromkeys([*self.positions, *self.retired_claims])):
            meta = metadata.get(sym, {})
            events = meta.get("actions", {})
            pos = self.positions.get(sym)
            for ex_day, action in sorted(events.items()):
                key = sym, ex_day
                due = previous_day < ex_day <= day if previous_day else ex_day == day
                if not due or key in self.booked_action_keys or not pos or not pos.quantity:
                    continue
                qty = pos.quantity
                dividend, ratio = action.get("dividend") or 0, action.get("split") or 1
                if dividend or ratio != 1:
                    self.booked_action_keys.add(key)
                    self.factor_action_days[sym] = ex_day
                    credit = qty * dividend
                    pay = action.get("pay") or None
                    if credit:
                        if pay is None:
                            self.unknown_pay_receivables += credit
                        else:
                            self.receivables[pay] = self.receivables.get(pay, 0) + credit
                        realized[sym] = realized.get(sym, 0) + credit
                    ex_mark = max(0.0, (marks.get(sym, pos.avg_cost) - dividend) / ratio)
                    fraction_cash = self.apply_share_factor(sym, ratio, ex_mark)
                    if sym in marks:
                        marks[sym] = max(0, (marks[sym] - dividend) / ratio)
                    self.account_events.append({"date": ex_day, "symbol": sym, "kind": "公司行动",
                                                "sharesBefore": qty, "sharesAfter": pos.quantity, "shareRatio": ratio,
                                                "cashInLieu": fraction_cash, "cash": credit,
                                                "paymentDate": pay, "payDateUnknown": bool(credit and pay is None)})
            delisted = str(meta.get("delist_date") or "")[:10]
            recoveries = [(d, a["recovery"]) for d, a in events.items()
                          if d <= day and a.get("recovery") is not None]
            if pos and pos.quantity and ((delisted and day > delisted) or recoveries):
                last = marks.get(sym, pos.avg_cost)
                qty = pos.quantity
                # Zero recovery for longs. Keep a last-price cash reserve for unresolved short liabilities.
                reserve = min(0.0, qty * last)
                self.cash += reserve
                self.retired_claims[sym] = (qty, reserve)
                self.retired_symbols.add(sym)
                realized[sym] = realized.get(sym, 0) + reserve - qty * pos.avg_cost - pos.entry_fees
                self.account_events.append({"date": day, "symbol": sym, "kind": "退市敞口隔离", "shares": qty,
                                            "lastPrice": last, "lastValue": qty * last, "carriedValue": reserve,
                                            "navImpactPct": 100 * (reserve - qty * last) / self.initial_cash,
                                            "halfRecoveryValue": qty * last * .5})
                del self.positions[sym]
            if recoveries and sym in self.retired_claims:
                effective, price = max(recoveries)
                qty, reserve = self.retired_claims.pop(sym)
                settlement = qty * price
                self.cash += settlement - reserve
                realized[sym] = realized.get(sym, 0) + settlement - reserve
                self.account_events.append({"date": day, "symbol": sym, "kind": "退市实际结算",
                                            "effectiveDate": effective, "price": price, "cash": settlement})
        for pay in [d for d in self.receivables if d <= day]:
            self.cash += self.receivables.pop(pay)
        return realized

    def apply_return_factor(self, symbol, ratio, day, previous_mark=None):
        pos = self.positions[symbol]
        before = pos.quantity
        mark = _finite_float(previous_mark, pos.avg_cost)
        cash = self.apply_share_factor(symbol, ratio, (mark if mark > 0 else pos.avg_cost) / ratio)
        self.account_events.append({"date": day, "symbol": symbol, "kind": "总回报因子再投资估算",
                                    "shareRatio": ratio, "sharesBefore": before, "sharesAfter": pos.quantity,
                                    "cashInLieu": cash})

    def apply_share_factor(self, symbol: str, ratio: float, ex_mark=None) -> float:
        """Keep CN entitlements in whole shares and book the fraction's estimated cash value."""
        pos = self.positions[symbol]
        pos.quantity *= ratio
        pos.locked_qty *= ratio
        pos.avg_cost /= ratio
        pos.highest_price /= ratio
        cash = 0.0
        if self.profile.market == "CN":
            whole = math.trunc(round(pos.quantity, 9))
            cash = (pos.quantity - whole) * (ex_mark if ex_mark is not None else pos.avg_cost)
            self.cash += cash
            pos.quantity = whole
            pos.locked_qty = min(max(0, whole), math.ceil(round(pos.locked_qty, 9)))
        return cash

    def _round_qty(self, qty: float, symbol: str) -> float:
        if is_star_equity(symbol, self.profile.market):
            return math.floor(qty + 1e-9) if qty >= 200 - 1e-9 else 0.0
        return round_lot_quantity(qty, self.step_size_for(symbol), self.profile.allow_fractional)

    def _calc_fee(self, notional: float, side: str) -> float:
        comm = max(self.profile.min_commission, notional * self.profile.commission_rate) if notional > 0 else 0.0
        stamp = notional * (self.profile.buy_stamp_duty if side == "BUY" else self.profile.sell_stamp_duty)
        return round(comm + stamp, 4)

    def _check_market_reject(self, bar: dict[str, Any], side: str, exec_price: float, open_only: bool = False) -> str | None:
        reason = market_reject_reason(self.profile, bar, side, exec_price, open_only=open_only)
        if reason == "execution_unavailable":
            return "缺少可核实的未复权成交价，请补录未复权行情"
        if reason == "suspended":
            return "标的停牌或无成交量，订单被拒"
        if reason == "limit_up":
            return f"A股涨停板封死 ({float(bar['up_limit']):.2f})，买单无法成交"
        if reason == "limit_down":
            return f"A股跌停板封死 ({float(bar['down_limit']):.2f})，卖单无法成交"
        return None

    def execute_order(
        self,
        intent: OrderIntent,
        dt: str,
        bar: dict[str, Any],
        prices: dict[str, float],
        match_mode: str = "next_open",
        max_buy_notional: float | None = None,
        *,
        risk_manager: RiskManager | None = None,
        max_trade_notional: float | None = None,
        impact_coeff_bps: float = 0.0,
        participation_amount: float = 0.0,
        strict_open: bool = False,
        allow_open: bool = True,
    ) -> TradeFill | None:
        sym = intent.symbol
        raw_px = float(bar["open"] if match_mode == "next_open" else bar["close"])
        if not math.isfinite(raw_px) or raw_px <= 0:
            return None

        pos = self.positions.get(sym)
        cur_qty = pos.quantity if pos else 0.0
        if intent.kind == "target_percent":
            requested_weight = float(intent.value) if self.profile.allow_short else max(0.0, float(intent.value))
            order_notional = abs(self.total_equity(prices) * requested_weight - cur_qty * raw_px)
        else:
            order_notional = abs(intent.value) * raw_px
        if max_trade_notional is not None:
            order_notional = min(order_notional, max_trade_notional)
        impact_bps = 0.0
        if impact_coeff_bps and participation_amount > 0:
            impact_bps = min(max(0.0, 200.0 - self.profile.slippage_bps),
                             impact_coeff_bps * math.sqrt(order_notional / max(1.0, participation_amount)))
        slippage = (self.profile.slippage_bps + impact_bps) / 10000.0
        # Next-open execution must not consult the rest of today's range.
        # For CN, book the recorded auction price and charge the modelled friction in cash.
        cash_friction = slippage if self.profile.market == "CN" else 0.0

        # Resolve delta shares
        if intent.kind == "target_percent":
            target_pct = float(intent.value)
            if target_pct < 0 and not self.profile.allow_short:
                target_pct = 0.0
            eq = self.total_equity(prices) + cur_qty * (raw_px - prices.get(sym, pos.avg_cost if pos else raw_px))
            target_val = eq * target_pct
            cur_val = cur_qty * raw_px
            delta_val = target_val - cur_val
            if abs(delta_val) < 1e-6:
                return None
            side = "BUY" if delta_val > 0 else "SELL"
            slip_px = raw_px if self.profile.market == "CN" else raw_px * (1 + slippage if side == "BUY" else 1 - slippage)
            if side == "BUY":
                if target_pct == 0.0 and cur_qty < 0:
                    qty = -cur_qty  # Exact cover; cash and liquidity limits still apply below.
                else:
                    eff_rate = 1.0 + self.profile.commission_rate + self.profile.buy_stamp_duty + cash_friction
                    affordable_cash = max(0.0, (self.cash - self.profile.min_commission) / eff_rate)
                    requested = min(delta_val, affordable_cash) / slip_px
                    if cur_qty < 0 < target_pct and requested >= -cur_qty:
                        qty = -cur_qty + self._round_qty(requested + cur_qty, sym)
                    else:
                        qty = self._round_qty(requested, sym)
            else:
                if target_pct == 0.0 and cur_qty > 0:
                    qty = cur_qty  # Full close (also respects odd-lot remainder on CN!)
                else:
                    requested = abs(delta_val) / slip_px
                    if cur_qty > 0 > target_pct:
                        qty = cur_qty + self._round_qty(requested - cur_qty, sym)
                    else:
                        qty = self._round_qty(requested, sym)
                    if cur_qty > 0 and target_pct > 0:
                        qty = min(qty, cur_qty)
        else:
            side = "BUY" if intent.value > 0 else "SELL"
            slip_px = raw_px if self.profile.market == "CN" else raw_px * (1 + slippage if side == "BUY" else 1 - slippage)
            closing = max(0.0, -cur_qty if side == "BUY" else cur_qty)
            requested = abs(intent.value)
            if closing and requested >= closing - 1e-9:
                qty = closing
                if side == "BUY" or self.profile.allow_short:
                    qty += self._round_qty(requested - closing, sym)
            else:
                qty = self._round_qty(requested, sym)

        if not allow_open:
            closing = max(0.0, -cur_qty if side == "BUY" else cur_qty)
            if qty > closing:
                self.rejects.append(RejectRecord(sym, dt, side, qty - closing,
                    "信号日或成交日不在股票池成分内，仅允许平仓"))
                qty = closing
                if not qty:
                    return None

        if side == "BUY" and max_buy_notional is not None and qty * slip_px > max_buy_notional:
            qty = min(qty, self._round_qty(max(0.0, max_buy_notional) / slip_px, sym))
        if max_trade_notional is not None and qty * slip_px > max_trade_notional:
            qty = min(qty, self._round_qty(max_trade_notional / slip_px, sym))
        if qty <= 1e-12:
            if intent.kind == "shares" and abs(intent.value) > 0:
                min_qty = 200 if is_star_equity(sym, self.profile.market) else self.step_size_for(sym)
                self.rejects.append(RejectRecord(sym, dt, side, abs(intent.value), f"委托数量不足最小交易步长 ({float(min_qty)})"))
            return None

        # Market rules check (suspension / zero vol / CN limit-up & limit-down)
        rej = self._check_market_reject(bar, side, raw_px, open_only=strict_open or match_mode == "next_open")
        if rej:
            self.rejects.append(RejectRecord(sym, dt, side, qty, rej))
            return None

        # T+1 settlement & shorting guard on SELL
        if side == "SELL":
            if cur_qty > 0:
                sellable = pos.sellable_qty if pos else 0.0
                if self.profile.settlement_days >= 1 and sellable <= 1e-9:
                    self.rejects.append(RejectRecord(sym, dt, "SELL", qty, "A股 T+1 制度限制：当日买入持仓不可当日卖出"))
                    return None
                if self.profile.settlement_days >= 1 and sellable < cur_qty - 1e-9:
                    qty = min(qty, sellable)
                elif not self.profile.allow_short:
                    qty = min(qty, cur_qty)
            elif not self.profile.allow_short:
                self.rejects.append(RejectRecord(sym, dt, "SELL", qty, "当前市场模式不允许做空"))
                return None

        if risk_manager is not None:
            budget_px = slip_px + (raw_px * cash_friction if side == "BUY" else -raw_px * cash_friction)
            qty, _ = risk_manager.check_order(self, sym, dt, prices, side, qty, raw_px, budget_px)
            if qty <= 1e-12:
                return None

        star = is_star_equity(sym, self.profile.market)
        if star and qty < 200 and not (side == "SELL" and qty == cur_qty):
            self.rejects.append(RejectRecord(sym, dt, side, qty, "科创板单笔申报至少200股，仅允许一次卖出不足200股的余额"))
            return None
        notional = qty * slip_px
        fee = self._calc_fee(notional, side) + notional * cash_friction

        if side == "BUY":
            if notional + fee > self.cash + 1e-6:
                eff_rate = 1.0 + self.profile.commission_rate + self.profile.buy_stamp_duty + cash_friction
                avail = max(0.0, (self.cash - self.profile.min_commission) / eff_rate)
                qty = min(qty, self._round_qty(avail / slip_px, sym))
                if qty <= 1e-12:
                    self.rejects.append(RejectRecord(sym, dt, "BUY", 0.0, "可用资金不足最小成交单位"))
                    return None
                notional = qty * slip_px
                fee = self._calc_fee(notional, "BUY") + notional * cash_friction

            self.cash -= notional + fee
            self.total_fees += fee
            self.total_turnover += notional
            self.total_impact_cost += qty * raw_px * impact_bps / 10000.0

            if pos is None:
                pos = Position(symbol=sym)
                self.positions[sym] = pos

            pnl, pnl_pct = pos.allocate_fill(qty, side, fee, slip_px)
            if pos.quantity < 0:
                # Covering a short position
                new_qty = pos.quantity + qty
                if abs(new_qty) <= 1e-9:
                    pos.quantity = 0.0
                    pos.avg_cost = 0.0
                elif new_qty > 0:
                    pos.quantity = new_qty
                    pos.avg_cost = slip_px
                    pos.entry_dt = dt
                    pos.highest_price = slip_px
                    if self.profile.settlement_days >= 1:
                        pos.locked_qty += new_qty
                else:
                    pos.quantity = new_qty
            else:
                new_qty = pos.quantity + qty
                pos.avg_cost = ((pos.quantity * pos.avg_cost) + notional) / new_qty if new_qty > 0 else slip_px
                if pos.quantity <= 1e-9:
                    pos.entry_dt = dt
                    pos.highest_price = slip_px
                else:
                    pos.highest_price = max(pos.highest_price, slip_px)
                pos.quantity = new_qty
                if self.profile.settlement_days >= 1:
                    pos.locked_qty += qty

            fill = TradeFill(sym, dt, "BUY", slip_px, qty, notional, fee, pnl, pnl_pct, intent.reason, notional * cash_friction)
            self.trades.append(fill)
            return fill

        # SELL execution
        self.cash += notional - fee
        self.total_fees += fee
        self.total_turnover += notional
        self.total_impact_cost += qty * raw_px * impact_bps / 10000.0

        if pos is None:
            pos = Position(symbol=sym)
            self.positions[sym] = pos

        pnl, pnl_pct = pos.allocate_fill(qty, side, fee, slip_px)
        if pos.quantity > 0:
            new_qty = pos.quantity - qty
            if abs(new_qty) <= 1e-9:
                pos.quantity = 0.0
                pos.locked_qty = 0.0
                pos.avg_cost = 0.0
                pos.highest_price = 0.0
            elif new_qty > 0:
                pos.quantity = new_qty
            else:
                # Reversed into short
                pos.quantity = new_qty
                pos.locked_qty = 0.0
                pos.avg_cost = slip_px
                pos.entry_dt = dt
        else:
            # Opening or adding short
            new_abs = abs(pos.quantity) + qty
            pos.avg_cost = ((abs(pos.quantity) * pos.avg_cost) + notional) / new_abs if new_abs > 0 else slip_px
            pos.quantity = -new_abs
            if not pos.entry_dt:
                pos.entry_dt = dt

        fill = TradeFill(sym, dt, "SELL", slip_px, qty, notional, fee, pnl, pnl_pct, intent.reason, notional * cash_friction)
        self.trades.append(fill)
        return fill
