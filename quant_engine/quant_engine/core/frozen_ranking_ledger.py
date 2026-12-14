"""Immutable after-close snapshots and separately keyed maturity assessments."""
from contextlib import contextmanager, closing, nullcontext
from datetime import date, datetime, time, timedelta, timezone
import hashlib
import json
import math
from pathlib import Path
import sqlite3

import numpy as np
from ..protocol import infer_cn_board_type
from ..storage.adjust import close_price_basis, is_execution_unavailable_source, stock_hfq_levels
from ..storage.calendar import equity_calendar, final_close_minute, market_zone as _market_zone
from ..storage.download_coverage import FORMAL_POST_CLOSE_SOURCES, VALID_DAILY_OHLC, daily_sources, first_unconfirmed_day
from ..storage.importers.baostock_sync import _compute_limits
from .broker import is_star_equity, market_reject_reason, round_lot_quantity
from .factor_orthogonality import rank_corr
from .market_profiles import get_market_profile

LAYERS = {"live_frozen","rebuilt"}
THREE_CHANNEL_HORIZONS = (1, 3, 5, 10, 20)
THREE_CHANNEL_TIERS = ("core", "independent", "ambush", "watch", "reject")
RESULTING_MIN_SAMPLES_PER_TIER = 20
RESULTING_MIN_TRADE_DAYS = 5
SCHEMA = """
CREATE TABLE IF NOT EXISTS batches(layer TEXT,id TEXT,day TEXT,rule TEXT,universe TEXT,payload TEXT NOT NULL,
 summary_json TEXT,
 PRIMARY KEY(layer,id));
CREATE TABLE IF NOT EXISTS maturity(layer TEXT,id TEXT,day TEXT,rule TEXT,h INTEGER,payload TEXT NOT NULL,
 PRIMARY KEY(layer,id,day,rule,h));
"""


@contextmanager
def _db(root, write=False):
    path = Path(root)/"frozen_ranking_ledger"/"rankings.sqlite"
    if not write and not path.is_file():
        yield None
        return
    if write:
        path.parent.mkdir(parents=True,exist_ok=True)
    with closing(sqlite3.connect(str(path) if write else path.resolve().as_uri()+"?mode=ro",uri=not write)) as db:
        if write:
            db.executescript(SCHEMA)
            cols = {r[1] for r in db.execute("PRAGMA table_info(batches)").fetchall()}
            if "summary_json" not in cols:
                db.execute("ALTER TABLE batches ADD COLUMN summary_json TEXT")
        with db:
            yield db


def _layer(layer):
    if layer not in LAYERS:
        raise ValueError("Invalid sourceLayer")
    return layer


def detect_ledger_anomalies(snapshot, matured=(), *, missing_threshold=.2, decay_batches=3):
    found = []
    members = [m for m in snapshot["members"] if m["isMember"]]
    missing = sum(not m["hasValidPrice"] or bool(m["missingFields"]) for m in members)
    if not members or missing/len(members) > missing_threshold or snapshot["dataCoverageStatus"] != "ready":
        found.append(dict(code="missing_data",missing=missing,total=len(members)))
    unconfirmed = [m["symbol"] for m in members if "unconfirmed_close" in m.get("excludedReasons", ())]
    if unconfirmed:
        found.append(dict(code="unconfirmed_close", symbols=unconfirmed))
    effective = snapshot.get("effectiveDate")
    if effective and effective < snapshot["signalDate"]:
        lag = (date.fromisoformat(snapshot["signalDate"]) - date.fromisoformat(effective)).days
        found.append(dict(code="stale_data", effectiveDate=effective, lagDays=lag))
    scores = [m["compositeScore"] for m in members if m["compositeScore"] is not None]
    if len(scores)>=2 and np.std(scores)<=1e-12:
        found.append(dict(code="constant_output",rankedCount=len(scores)))
    by_horizon = {}
    for r in matured:
        if (r["ruleVersion"],r["sourceLayer"]) == (snapshot["ruleVersion"],snapshot["sourceLayer"]):
            by_horizon.setdefault(r["horizonDays"],[]).append(r)
    for horizon, rows in by_horizon.items():
        recent = sorted(rows,key=lambda r:(r["signalDate"],r["freezeBatchId"]))[-decay_batches:]
        if len(recent) == decay_batches:
            for metric in ("fullPoolRankIc","top30ExcessReturnPct"):
                if all((r["signalCloseBasis"].get(metric) is not None and r["signalCloseBasis"][metric]<0) for r in recent):
                    found.append(dict(code="persistent_decay",metric=metric,horizonDays=horizon,
                                      batches=[r["freezeBatchId"] for r in recent]))
                    break
    return found


def make_snapshot(cfg,signal_date,effective_date,members,status):
    layer = _layer(cfg.get("sourceLayer","live_frozen"))
    rule = str(cfg.get("ruleVersion") or hashlib.sha256(json.dumps({k:v for k,v in cfg.items()
               if k not in {"asOfDate","signalDate","freezeLedger","sourceLayer","freezeBatchId","startDate","endDate","limit"}},
               sort_keys=True).encode()).hexdigest()[:16])
    universe, market = cfg.get("universeId","duckdb_all"),cfg.get("market","CN")
    identity = json.dumps([market,universe,signal_date,rule])
    overrides = cfg.get("catalystOverrides")
    fp_source = {"members": members, "catalystOverrides": overrides} if overrides is not None else members
    fingerprint = hashlib.sha256(json.dumps(fp_source,sort_keys=True,allow_nan=False).encode()).hexdigest()
    snap = dict(freezeBatchId=cfg.get("freezeBatchId") or hashlib.sha256(identity.encode()).hexdigest()[:32],
                sourceLayer=layer,signalDate=signal_date,effectiveDate=effective_date,
                generatedAt=datetime.now(timezone.utc).isoformat(),ruleVersion=rule,universeId=universe,
                market=market,dataFingerprint=fingerprint,dataCoverageStatus=status,members=members,
                totalUniverseCount=sum(m["isMember"] for m in members),validPriceCount=sum(m["isMember"] and
                m["hasValidPrice"] for m in members),eligibleCount=sum(m["isEligible"] for m in members),
                rankedCount=sum(m["fullPoolRank"] is not None for m in members))
    if overrides is not None:
        snap["catalystOverrides"] = overrides
    snap["anomalies"] = detect_ledger_anomalies(snap)
    return snap


def _market_now(market):
    return datetime.now(_market_zone(market))


def market_today(market):
    return _market_now(str(market or "CN").upper()).date().isoformat()


def _verified_calendar_records(data_dir, market, start, end, *, store=None):
    from ..storage.duckdb_store import DuckDBStore
    if data_dir is None:
        return {}
    with (nullcontext(store) if store is not None else DuckDBStore(data_dir, read_only=True)) as db:
        if not db.has_table("trade_calendar"):
            return {}
        columns = {r[1] for r in db.conn.execute("PRAGMA table_info('trade_calendar')").fetchall()}
        # Legacy daily imports also inserted open dates. Only closures are unambiguous.
        verified = "(NOT is_open OR source = 'official')" if "source" in columns else "NOT is_open"
        return dict(db.conn.execute(
            f"SELECT trade_date, is_open FROM trade_calendar WHERE {verified} "
            "AND market = ? AND trade_date BETWEEN ? AND ?", [market, start, end],
        ).fetchall())


def _session_is_open(day, closures, records):
    if records.get(day) is False:
        return False
    if day.year in closures:
        return day.weekday() < 5 and day.strftime("%m-%d") not in closures[day.year]
    return records.get(day)


def _session_close(market, day):
    return time(*divmod(final_close_minute(market, day), 60))


def _resolve_maturity_window(market, signal_day, horizon, *, data_dir, today=None, store=None):
    market = market.upper()
    day = date.fromisoformat(signal_day) + timedelta(days=1)
    try:
        closures, _, sessions = equity_calendar(market)
    except (OSError, KeyError, ValueError) as exc:
        raise ValueError("MATURITY_CALENDAR_UNAVAILABLE") from exc
    if today is None:
        local = _market_now(market)
        cutoff = local.date()
        if not sessions or local.time() < _session_close(market, cutoff):
            cutoff -= timedelta(days=1)
    else:
        cutoff = date.fromisoformat(today) if isinstance(today, str) else today
    records = _verified_calendar_records(data_dir, market, day, cutoff, store=store)
    entry = None
    while day <= cutoff:
        opened = _session_is_open(day, closures, records)
        if opened is None and day.weekday() < 5:
            raise ValueError("MATURITY_CALENDAR_UNAVAILABLE")
        if opened:
            entry = entry or day
            horizon -= 1
            if horizon == 0:
                return entry.isoformat(), day.isoformat()
        day += timedelta(days=1)
    raise ValueError("HORIZON_NOT_MATURE")


def _is_closed_session_day(market, day, now=None):
    target = date.fromisoformat(str(day)[:10]) if not isinstance(day, date) else day
    ref_now = now if now is not None else _market_now(market)
    return target < first_unconfirmed_day(market, ref_now)


def confirmed_daily_closes(store, market, day, symbols, *, now=None):
    if not symbols or not store.has_table("bars_daily"):
        return {}
    confirmed = {}
    if _is_closed_session_day(market, day, now):
        formal_rows = store.conn.execute(
            "SELECT b.symbol, b.close, b.source FROM bars_daily b "
            "WHERE b.market=? AND b.trade_date=? AND b.symbol IN (SELECT unnest(?::VARCHAR[])) "
            "AND b.close > 0 AND " + VALID_DAILY_OHLC,
            [market, day, symbols],
        ).fetchall()
        for symbol, close, source in formal_rows:
            if source in FORMAL_POST_CLOSE_SOURCES:
                confirmed[symbol] = close
    if store.has_table("download_ranges"):
        rows = store.conn.execute(
            "SELECT b.symbol, b.close, b.source, r.provider FROM bars_daily b JOIN download_ranges r "
            "ON b.symbol=r.symbol AND r.freq='1d' AND b.trade_date BETWEEN r.first_day AND r.last_day "
            "WHERE b.market=? AND b.trade_date=? AND b.symbol IN (SELECT unnest(?::VARCHAR[])) "
            "AND b.close > 0 AND " + VALID_DAILY_OHLC,
            [market, day, symbols],
        ).fetchall()
        for symbol, close, source, provider in rows:
            if source in daily_sources(provider):
                confirmed[symbol] = close
    return confirmed


def confirmed_suspended_exits(store, market, day, symbols, *, now=None):
    if not symbols or not store.has_table("bars_daily"):
        return set()
    confirmed = set()
    if _is_closed_session_day(market, day, now):
        formal_rows = store.conn.execute(
            "SELECT b.symbol, b.source FROM bars_daily b "
            "WHERE b.market=? AND b.trade_date=? AND b.symbol IN (SELECT unnest(?::VARCHAR[])) "
            "AND coalesce(b.is_suspended, FALSE) AND " + VALID_DAILY_OHLC,
            [market, day, symbols],
        ).fetchall()
        for symbol, source in formal_rows:
            if source in FORMAL_POST_CLOSE_SOURCES:
                confirmed.add(symbol)
    if store.has_table("download_ranges"):
        rows = store.conn.execute(
            "SELECT b.symbol, b.source, r.provider FROM bars_daily b JOIN download_ranges r "
            "ON b.symbol=r.symbol AND r.freq='1d' AND b.trade_date BETWEEN r.first_day AND r.last_day "
            "WHERE b.market=? AND b.trade_date=? AND b.symbol IN (SELECT unnest(?::VARCHAR[])) "
            "AND coalesce(b.is_suspended, FALSE) AND " + VALID_DAILY_OHLC,
            [market, day, symbols],
        ).fetchall()
        for symbol, source, provider in rows:
            if source in daily_sources(provider):
                confirmed.add(symbol)
    return confirmed


def _has_confirmed_exit_receipt(symbol, sell, security, exit_day, confirmed_exits, confirmed_suspended):
    if confirmed_exits is None:
        return True
    if sell is not None and _positive(sell.close):
        return confirmed_exits.get(symbol) == sell.close
    if _missing_exit_reason(sell, security, exit_day) == "delisted":
        return True
    return sell is not None and symbol in confirmed_suspended


def validate_live_frozen_write(snapshot, *, data_dir=None, now=None):
    if _layer(snapshot["sourceLayer"]) != "live_frozen":
        return
    market = str(snapshot.get("market") or "CN").upper()
    local = now.astimezone(_market_zone(market)) if now is not None else _market_now(market)
    day = local.date()
    if snapshot["signalDate"] != day.isoformat():
        raise ValueError("Historical freeze requires rebuilt layer")
    if market not in {"CN", "HK", "US"}:
        raise ValueError("LIVE_FREEZE_UNKNOWN_CALENDAR")
    records = _verified_calendar_records(data_dir, market, day, day)
    if records.get(day) is False:
        raise ValueError("LIVE_FREEZE_REQUIRES_TRADING_DAY")
    try:
        closures, _, _ = equity_calendar(market)
    except (OSError, KeyError, ValueError) as exc:
        raise ValueError("LIVE_FREEZE_UNKNOWN_CALENDAR") from exc
    opened = _session_is_open(day, closures, records)
    if opened is None:
        raise ValueError("LIVE_FREEZE_UNKNOWN_CALENDAR")
    if not opened:
        raise ValueError("LIVE_FREEZE_REQUIRES_TRADING_DAY")
    if local.time() < _session_close(market, day):
        raise ValueError("LIVE_FREEZE_REQUIRES_CLOSED_SESSION")
    claimed = [m for m in snapshot["members"] if m["hasValidPrice"]]
    if claimed:
        from ..storage.duckdb_store import DuckDBStore
        with DuckDBStore(data_dir, read_only=True) as store:
            closes = confirmed_daily_closes(store, market, day, [m["symbol"] for m in claimed], now=local)
        for member in claimed:
            symbol = member["symbol"]
            if (symbol not in closes or closes[symbol] != member.get("close") or
                    member.get("priceDate", snapshot["effectiveDate"]) != snapshot["signalDate"]):
                raise ValueError(f"LIVE_FREEZE_UNCONFIRMED_CLOSE: {symbol}")


def freeze_ranking_batch(root, snapshot, *, data_dir=None, now=None):
    validate_live_frozen_write(snapshot, data_dir=data_dir if data_dir is not None else root, now=now)
    layer = snapshot["sourceLayer"]
    with _db(root,True) as db:
        history = [json.loads(r[0]) for r in db.execute("SELECT payload FROM maturity WHERE layer=? AND rule=? "
                   "AND day<?",(layer,snapshot["ruleVersion"],snapshot["signalDate"]))]
        visible = [r for r in history if r["exitDate"] <= snapshot["signalDate"] and r["universeId"] == snapshot["universeId"]]
        snapshot["anomalies"] = detect_ledger_anomalies(snapshot,visible)
        summary_obj = {k:v for k,v in snapshot.items() if k!="members"}
        values = (layer,snapshot["freezeBatchId"],snapshot["signalDate"],snapshot["ruleVersion"],snapshot["universeId"],
                  json.dumps(snapshot,allow_nan=False),json.dumps(summary_obj,allow_nan=False))
        try:
            db.execute("INSERT INTO batches (layer,id,day,rule,universe,payload,summary_json) VALUES (?,?,?,?,?,?,?)",values)
        except sqlite3.IntegrityError as exc:
            raise ValueError("LIVE_FROZEN_IMMUTABLE" if layer=="live_frozen" else "REBUILT_BATCH_EXISTS") from exc
    return summary_obj


def list_frozen_ranking_batches(root,source_layer=None,universe_id=None,rule_version=None):
    if source_layer is not None:
        _layer(source_layer)
    with _db(root) as db:
        if db is None:
            return []
        cols = {r[1] for r in db.execute("PRAGMA table_info(batches)").fetchall()}
        params = (source_layer,source_layer,universe_id,universe_id,rule_version,rule_version)
        if "summary_json" in cols:
            rows = db.execute(
                "SELECT summary_json, CASE WHEN summary_json IS NULL THEN payload ELSE NULL END FROM batches "
                "WHERE (? IS NULL OR layer=?) AND (? IS NULL OR universe=?) "
                "AND (? IS NULL OR rule=?) ORDER BY day DESC,id,layer",
                params,
            )
            out = []
            for summary_raw, payload_raw in rows:
                if summary_raw is not None:
                    out.append(json.loads(summary_raw))
                else:
                    out.append({k:v for k,v in json.loads(payload_raw).items() if k!="members"})
            return out
        rows = db.execute("SELECT payload FROM batches WHERE (? IS NULL OR layer=?) AND (? IS NULL OR universe=?) "
                          "AND (? IS NULL OR rule=?) ORDER BY day DESC,id,layer",
                          params)
        return [{k:v for k,v in json.loads(r[0]).items() if k!="members"} for r in rows]


def get_frozen_ranking_batch(root,batch_id,source_layer="live_frozen"):
    key = _layer(source_layer),batch_id
    with _db(root) as db:
        row = db.execute("SELECT payload FROM batches WHERE layer=? AND id=?",key).fetchone() if db else None
        if not row:
            raise KeyError("Frozen batch unavailable")
        batch = json.loads(row[0])
        batch["maturities"] = [json.loads(r[0]) for r in db.execute(
            "SELECT payload FROM maturity WHERE layer=? AND id=? ORDER BY h",key)]
        matured = [json.loads(r[0]) for r in db.execute("SELECT payload FROM maturity WHERE layer=? AND rule=? "
                   "AND day<=?",(source_layer,batch["ruleVersion"],batch["signalDate"]))]
        batch["maturityAnomalies"] = [a for a in detect_ledger_anomalies(batch,[
            r for r in matured if r["universeId"]==batch["universeId"]]) if a["code"]=="persistent_decay"]
        return batch


def _mean_return(rows, field):
    # Unfilled allocations stay in cash. A basket with a locked holding has no executable exit return.
    values = [r[field] if r.get("filled", True) else 0.0 for r in rows]
    return float(np.mean(values)) if values and None not in values else None


def _scorecard(records, field):
    top = [r for r in records if r["rank"] is not None and r["rank"]<=30]
    ranked = [r for r in records if r["score"] is not None and r.get("filled",True) and r[field] is not None]
    top_ranked = [r for r in ranked if r["rank"] is not None and r["rank"]<=30]
    def ic(rows):
        return rank_corr([r["score"] for r in rows],[r[field] for r in rows])
    a,b = _mean_return(top, field), _mean_return(records, field)
    return dict(fullPoolRankIc=ic(ranked),top30InternalRankIc=ic(top_ranked),top30InternalRankIcNote="仅作辅助，完整截面见全池 Rank IC",
                poolEqualWeightReturnPct=b,top30ExcessReturnPct=a-b if a is not None and b is not None else None,
                **{("top30EqualWeightReturnPct" if field=="closeReturnPct" else "top30TradableNetReturnPct"):a})


def _holding_events(store, symbols, signal_day, exit_day):
    events = store.query_security_actions(symbols, exit_day)
    factors = store.query_adjust_factors(symbols)
    for symbol, levels in stock_hfq_levels(factors[factors.trade_date <= exit_day]):
        previous = 1.0
        actions = events.setdefault(symbol, {})
        for row in levels.itertuples():
            ratio = row.hfq_factor / previous
            previous = row.hfq_factor
            if row.trade_date > signal_day and row.trade_date not in actions and abs(ratio - 1) > 1e-10:
                actions[row.trade_date] = {"split": ratio}
    return {symbol: {day: actions[day] for day in sorted(actions) if day > signal_day}
            for symbol, actions in events.items()}


def _entitlements(events, after, shares):
    cash = 0.0
    for ex_day, action in events.items():
        if ex_day > after:
            cash += shares * (action.get("dividend") or 0.0)
            shares *= action.get("split") or 1.0
    return shares, cash


def _positive(value):
    return value is not None and math.isfinite(value) and value > 0


def _return_pct(value, basis):
    # Fractional shares can introduce a one-ULP difference on an unchanged investment.
    return 0.0 if abs(value - basis) <= math.ulp(basis) else 100 * (value / basis - 1)


def _index_maturity_bars(bars, members, events):
    last_close = {m["symbol"]: m["close"] for m in members if m["hasValidPrice"] and m.get("closePriceBasis") == "raw"}
    adjusted = {m["symbol"]: (m["closePriceBasis"], m["close"]) for m in members
                if m["hasValidPrice"] and _positive(m["close"]) and (m.get("closePriceBasis") or "").startswith("adjusted:")}
    indexed = {}
    for row in bars.itertuples():  # query_daily_bars orders by session
        row_basis = close_price_basis(row.source, row.symbol)
        if row.symbol in adjusted:
            # A provider may rebase its adjusted series between downloads. Each stored
            # prior close must link back to the frozen scale before using the exit.
            basis, prior = adjusted[row.symbol]
            if (basis == row_basis and _positive(row.pre_close)
                    and _positive(row.close) and math.isclose(row.pre_close, prior, rel_tol=1e-9)):
                adjusted[row.symbol] = (basis, row.close)
            else:
                del adjusted[row.symbol]
        action = events.get(row.symbol, {}).get(row.trade_date)
        previous = last_close.get(row.symbol)
        if action and _positive(previous) and row.pre_close == previous:
            # Some raw series carry yesterday's traded close on the ex-date. Translate that
            # reference before inferring a missing limit; an exchange-adjusted reference stays as supplied.
            reference = (previous - (action.get("dividend") or 0.0)) / (action.get("split") or 1.0)
            row = row._replace(pre_close=reference)
        indexed[row.symbol, row.trade_date] = row
        if _positive(row.close) and row_basis == "raw":
            last_close[row.symbol] = row.close
        else:
            last_close.pop(row.symbol, None)
    return indexed, set(adjusted)


def _bar_limits(profile, row, meta, st_days):
    if profile.price_limit_mode != "cn_board" or row is None:
        return None, None
    up = row.up_limit if _positive(getattr(row, "up_limit", None)) else None
    down = row.down_limit if _positive(getattr(row, "down_limit", None)) else None
    if up is None or down is None:
        board = meta.get("board_type") or infer_cn_board_type(row.symbol, False)
        st = st_days.get((row.symbol, row.trade_date), False)
        if board == "ST":
            board = infer_cn_board_type(row.symbol, False)
        up_fb, down_fb = _compute_limits(row.pre_close, board, st, is_index=board == "INDEX")
        if up is None:
            up = up_fb
        if down is None:
            down = down_fb
    return up, down


def _reject_reason(profile, row, side, meta, st_days):
    opening = side == "BUY"
    price = row.open if opening else row.close
    bar = dict(open=row.open, volume=row.volume, is_suspended=row.is_suspended,
               execution_unavailable=is_execution_unavailable_source(getattr(row, "source", ""), row.symbol))
    if not opening:
        bar["high"] = row.high
        bar["low"] = row.low
    if profile.price_limit_mode == "cn_board":
        up, down = _bar_limits(profile, row, meta, st_days)
        bar["up_limit"] = up
        bar["down_limit"] = down
    return market_reject_reason(profile, bar, side, price, open_only=opening)


def _missing_exit_reason(sell, meta, exit_day):
    if sell is not None and _positive(sell.close):
        return None
    delisted = str(meta.get("delist_date") or "")[:10]
    if delisted and delisted <= exit_day:
        return "delisted"
    if sell is not None and (sell.is_suspended or not _positive(sell.volume)):
        return "suspended"
    return "missing_exit_price"


def _next_open_trade(item, buy, sell, events, entry, profile, meta, st_days, fees, missing_exit):
    entry_open = buy.open if buy and _positive(buy.open) else None
    reason = "missing_next_open" if entry_open is None else _reject_reason(profile, buy, "BUY", meta, st_days)
    capital = fees["orderNotional"]
    trade = dict(**item, filled=False, reason=reason, entryOpen=entry_open, exitClose=None if missing_exit else sell.close,
                 quantity=0.0, leftoverCash=capital, exitExecutable=False, exitBlockedReason=None,
                 valuationBasis="uninvested_cash", markToMarketNetReturnPct=0.0,
                 executableExitReturnPct=None, netReturnPct=0.0)
    if reason:
        return trade

    slip = fees["slippageBps"] / 10000
    cash_friction = slip if profile.market == "CN" else 0.0
    buy_px = entry_open if profile.market == "CN" else entry_open * (1 + slip)
    stamp, commission = fees["buyStampDuty"], fees["commissionRate"]
    # Both the minimum commission and the proportional commission must fit in the allocation.
    affordable = min((capital - fees["minCommission"]) / (1 + stamp + cash_friction),
                     capital / (1 + commission + stamp + cash_friction))
    step = meta.get("lot_size")
    step = float(step) if _positive(step) else profile.step_size
    star = is_star_equity(item["symbol"], profile.market)
    if star:
        step = 1.0
    fractional = bool(meta.get("allow_fractional", profile.allow_fractional))
    qty = round_lot_quantity(max(0., affordable) / buy_px, step, fractional)
    notional = qty * buy_px
    spent = notional * (1 + stamp + cash_friction) + max(fees["minCommission"], notional * commission)
    if spent > capital + 1e-6:  # Lot rounding tolerates numeric noise at an exact step.
        qty = round_lot_quantity(qty - step, step, fractional)
        notional = qty * buy_px
        spent = notional * (1 + stamp + cash_friction) + max(fees["minCommission"], notional * commission)
    if qty <= 1e-12 or (star and qty < 200):
        trade["reason"] = "insufficient_lot_capital"
        return trade
    leftover = max(0., capital - spent)
    trade.update(filled=True, quantity=qty, leftoverCash=leftover)
    blocked = missing_exit or _reject_reason(profile, sell, "SELL", meta, st_days)
    if missing_exit or blocked == "execution_unavailable":
        trade.update(exitBlockedReason=blocked, valuationBasis="exit_price_unavailable",
                     markToMarketNetReturnPct=None, netReturnPct=None)
        return trade

    shares, cash = _entitlements(events, entry, qty)
    cash += leftover
    value = shares * sell.close
    marked = _return_pct(value + cash, capital)
    if profile.settlement_days >= 1 and entry == sell.trade_date:
        blocked = "t_plus_1_locked"
    trade.update(markToMarketNetReturnPct=marked, exitBlockedReason=blocked)
    if blocked:
        trade.update(valuationBasis="mark_to_market", netReturnPct=marked)
    else:
        sell_px = sell.close if profile.market == "CN" else sell.close * (1 - slip)
        sale = shares * sell_px
        fee = max(fees["minCommission"], sale * commission) + sale * (fees["sellStampDuty"] + cash_friction)
        realized = _return_pct(sale - fee + cash, capital)
        trade.update(exitExecutable=True, valuationBasis="executable_exit", executableExitReturnPct=realized,
                     netReturnPct=realized)
    return trade


def backfill_frozen_ranking_maturity(root,batch_id,horizon_days,*,data_dir,source_layer="live_frozen",fee_assumptions=None,
                                     signal_date=None,rule_version=None):
    batch = get_frozen_ranking_batch(root, batch_id, source_layer)
    # Serialize receipt reads and the resulting upsert/delete across processes.
    with _db(root, True) as db:
        db.execute("BEGIN IMMEDIATE")
        return _backfill_locked(db, batch, horizon_days, data_dir, fee_assumptions, signal_date, rule_version)


def _backfill_locked(db, batch, horizon_days, data_dir, fee_assumptions, signal_date, rule_version):
    from ..storage.duckdb_store import DuckDBStore
    batch_id, source_layer = batch["freezeBatchId"], batch["sourceLayer"]
    day = batch["signalDate"]
    if (signal_date is not None and signal_date!=day) or (rule_version is not None and rule_version!=batch["ruleVersion"]):
        raise ValueError("Frozen maturity key does not match batch date and rule")
    h = int(horizon_days)
    if h != horizon_days:
        raise ValueError("Holding days must be an integer")
    if h<1:
        raise ValueError("Invalid horizon")
    members = [m for m in batch["members"] if m["isMember"]]
    profile = get_market_profile(batch["market"])
    fees = dict(commissionRate=profile.commission_rate, minCommission=profile.min_commission,
                buyStampDuty=profile.buy_stamp_duty, sellStampDuty=profile.sell_stamp_duty,
                slippageBps=profile.slippage_bps, orderNotional=100000.0)
    fees.update(fee_assumptions or {})
    if not all(math.isfinite(v) and v>=0 for v in fees.values()) or fees["orderNotional"]<=0:
        raise ValueError("Invalid fee assumptions")
    with DuckDBStore(data_dir,read_only=True) as store:
        entry, exit_day = _resolve_maturity_window(batch["market"], day, h, data_dir=data_dir, store=store)
        symbols = [m["symbol"] for m in members]
        meta = store.query_security_meta(symbols)
        bars = store.query_daily_bars(symbols,entry,exit_day)
        confirmed_exits = (
            confirmed_daily_closes(store, batch["market"], exit_day, symbols)
            if source_layer == "live_frozen"
            else None
        )
        confirmed_suspended = (
            confirmed_suspended_exits(store, batch["market"], exit_day, symbols)
            if source_layer == "live_frozen"
            else set()
        )
        events = _holding_events(store, symbols, day, exit_day)
        st_days = {}
        if profile.price_limit_mode == "cn_board":
            valuations = store.query_daily_valuation(symbols, entry, exit_day)
            if "is_st" in valuations:
                st_days = {(r.symbol, str(r.trade_date)[:10]): bool(r.is_st)
                           for r in valuations.dropna(subset=["is_st"]).itertuples()}
    indexed, linked_adjusted = _index_maturity_bars(bars, members, events)
    is_three_channel = _is_three_channel_batch(batch, members)
    close_rows, fills, missing, unconfirmed_exits = [], [], [], []
    member_audit_rows = []
    for m in members:
        symbol = m["symbol"]
        price_day = m.get("priceDate") or batch.get("effectiveDate")
        initial = m["close"] if m["hasValidPrice"] and price_day == day else None
        buy,sell = indexed.get((symbol,entry)),indexed.get((symbol,exit_day))
        security = meta.get(symbol, {})
        missing_exit = _missing_exit_reason(sell, security, exit_day)
        if not _has_confirmed_exit_receipt(symbol, sell, security, exit_day, confirmed_exits, confirmed_suspended):
            missing_exit = "unconfirmed_close"
            unconfirmed_exits.append(symbol)
        item = dict(symbol=symbol, rank=m["fullPoolRank"], score=m["compositeScore"])
        actions = events.get(symbol, {})
        basis = m.get("closePriceBasis")
        comparable = basis is not None and sell is not None and basis == close_price_basis(sell.source, symbol)
        comparable = comparable and (basis == "raw" or symbol in linked_adjusted)
        member_close_ret = None
        if _positive(initial) and not missing_exit and comparable:
            shares, cash = _entitlements(actions, day, 1.0) if basis == "raw" else (1.0, 0.0)
            member_close_ret = _return_pct(shares * sell.close + cash, initial)
            close_rows.append(dict(**item, closeReturnPct=member_close_ret))
        else:
            reason = "stale_signal_close" if price_day and price_day != day else missing_exit or "missing_signal_close"
            if _positive(initial) and not missing_exit:
                reason = "incomparable_price_basis"
            if _positive(initial):
                close_rows.append(dict(**item, closeReturnPct=None))
            missing.append(dict(symbol=symbol, reason=reason))
        if is_three_channel:
            member_audit_rows.append(dict(
                symbol=symbol,
                name=m.get("name") or symbol,
                channel=m.get("channel"),
                tier=_canonical_member_tier(m),
                vetoReasons=_member_veto_reasons(m),
                catalystStatus=m.get("catalystStatus"),
                score=m.get("compositeScore"),
                closeReturnPct=round(float(member_close_ret), 4) if member_close_ret is not None else None,
            ))
        fills.append(_next_open_trade(item, buy, sell, actions, entry, profile, security, st_days, fees, missing_exit))
    expected, actual = len(members), len(members) - len(missing)
    executable = _scorecard(fills, "executableExitReturnPct")
    top = [r for r in fills if r["rank"] is not None and r["rank"] <= 30]
    blocked = [r for r in fills if r["exitBlockedReason"]]
    filled_count = sum(r["filled"] for r in fills)
    pending = bool(unconfirmed_exits)
    result = dict(freezeBatchId=batch_id,sourceLayer=source_layer,signalDate=day,ruleVersion=batch["ruleVersion"],
                  universeId=batch["universeId"],horizonDays=h,entryDate=entry,exitDate=exit_day,
                  status="pending" if pending else "completed",unconfirmedExitSymbols=unconfirmed_exits,
                  expectedMatchCount=expected,
                  actualMatchCount=actual,matchCoverageRatio=actual/expected if expected else None,unmatchedSymbols=missing,
                  signalCloseBasis=dict(entryPriceBasis="signal_date_close",exitPriceBasis="t_plus_h_close",holdingTradingDays=h,
                                        **_scorecard(close_rows,"closeReturnPct")),
                  nextOpenTradableBasis=dict(entryPriceBasis="next_trading_day_open",exitPriceBasis="t_plus_h_close",
                         holdingTradingDays=h,feeAssumptions=fees,unfillableCount=len(fills) - filled_count,
                         exitExecutable=filled_count > 0 and not blocked and not pending,
                         exitBlockedCount=len(blocked), tPlus1LockedCount=sum(r["exitBlockedReason"] == "t_plus_1_locked" for r in blocked),
                         valuationMode="pending_confirmation" if pending else ("mark_to_market" if blocked else ("executable_exit" if filled_count else "uninvested_cash")),
                         markToMarketTop30ReturnPct=_mean_return(top, "markToMarketNetReturnPct"),
                         executableExitTop30ReturnPct=executable["top30TradableNetReturnPct"],
                         trades=fills, **executable))
    if is_three_channel:
        tier_breakdown, veto_rule_audit, resulting_guard = _compute_three_channel_audit(
            member_audit_rows, trade_days=1 if actual > 0 else 0
        )
        result["tierBreakdown"] = tier_breakdown
        result["vetoRuleAudit"] = veto_rule_audit
        result["resultingGuard"] = resulting_guard
        result["memberAuditRows"] = member_audit_rows
    if pending:
        db.execute("DELETE FROM maturity WHERE layer=? AND id=? AND day=? AND rule=? AND h=?",
                   (source_layer,batch_id,day,batch["ruleVersion"],h))
    else:
        db.execute("INSERT OR REPLACE INTO maturity VALUES (?,?,?,?,?,?)",
                   (source_layer,batch_id,day,batch["ruleVersion"],h,json.dumps(result,allow_nan=False)))
    return result


def _member_veto_reasons(member):
    raw = member.get("vetoReasons")
    if not raw:
        return []
    out = []
    for item in raw:
        if isinstance(item, str) and item.strip():
            code = item.strip()
            if code not in out:
                out.append(code)
        elif isinstance(item, dict):
            code = str(item.get("code") or item.get("reason") or item.get("rule") or "").strip()
            if code and code not in out:
                out.append(code)
    return out


def _canonical_member_tier(member):
    raw = str(member.get("tier") or "").strip().lower()
    vetos = _member_veto_reasons(member)
    if raw in ("reject", "rejected", "eliminated", "veto", "vetoed", "avoid"):
        return "reject"
    if raw in ("core", "launch", "mainline"):
        return "core"
    if raw in ("independent", "indep"):
        return "independent"
    if raw in ("ambush", "coil", "latent"):
        return "ambush"
    if raw in ("watch", "independent_watch", "observe"):
        return "watch"
    if vetos:
        return "reject"
    return "watch"


def _is_three_channel_batch(batch, members):
    if str(batch.get("universeId") or "").startswith("three_channel"):
        return True
    return any(
        m.get("tier") is not None
        or m.get("channel") is not None
        or bool(m.get("vetoReasons"))
        for m in members
    )


def _summarize_return_distribution(values, *, total_members=0):
    clean = [float(v) for v in values if v is not None and math.isfinite(float(v))]
    n = len(clean)
    if n == 0:
        return dict(
            n=0,
            totalMembers=int(total_members),
            winCount=0,
            winRatePct=None,
            meanReturnPct=None,
            medianReturnPct=None,
            p20Pct=None,
            p80Pct=None,
        )
    arr = np.asarray(clean, dtype=float)
    wins = int(np.sum(arr > 0))
    return dict(
        n=n,
        totalMembers=int(total_members),
        winCount=wins,
        winRatePct=round(100.0 * wins / n, 2),
        meanReturnPct=round(float(np.mean(arr)), 4),
        medianReturnPct=round(float(np.median(arr)), 4),
        p20Pct=round(float(np.percentile(arr, 20)), 4),
        p80Pct=round(float(np.percentile(arr, 80)), 4),
    )


def _build_resulting_guard(
    tier_breakdown,
    trade_days,
    *,
    min_samples_per_tier=RESULTING_MIN_SAMPLES_PER_TIER,
    min_trade_days=RESULTING_MIN_TRADE_DAYS,
):
    core_n = int(tier_breakdown.get("core", {}).get("n", 0))
    reject_n = int(tier_breakdown.get("reject", {}).get("n", 0))
    insufficient_tiers = []
    for required in ("core", "reject"):
        if int(tier_breakdown.get(required, {}).get("n", 0)) < min_samples_per_tier:
            insufficient_tiers.append(required)
    for tier, stats in tier_breakdown.items():
        n_val = int(stats.get("n", 0))
        if 0 < n_val < min_samples_per_tier and tier not in insufficient_tiers:
            insufficient_tiers.append(tier)
    small_sample = (trade_days < min_trade_days) or bool(insufficient_tiers)
    core_vs_reject_sufficient = (
        trade_days >= min_trade_days
        and core_n >= min_samples_per_tier
        and reject_n >= min_samples_per_tier
    )
    if small_sample:
        warning = (
            f"样本不足（有效交易日 {trade_days}/{min_trade_days} 天，"
            f"Core={core_n}/{min_samples_per_tier}，REJECT={reject_n}/{min_samples_per_tier}），"
            "受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则。"
        )
    else:
        warning = ""
    return dict(
        minSamplesPerTier=min_samples_per_tier,
        minTradeDays=min_trade_days,
        observedTradeDays=int(trade_days),
        coreSamples=core_n,
        rejectSamples=reject_n,
        insufficientTiers=insufficient_tiers,
        coreVsRejectSufficient=core_vs_reject_sufficient,
        smallSample=small_sample,
        warning=warning,
    )


def _compute_three_channel_audit(
    audit_rows,
    *,
    trade_days,
    min_samples_per_tier=RESULTING_MIN_SAMPLES_PER_TIER,
    min_trade_days=RESULTING_MIN_TRADE_DAYS,
    return_basis="signal_close_to_exit_close",
):
    tier_values = {t: [] for t in THREE_CHANNEL_TIERS}
    tier_totals = {t: 0 for t in THREE_CHANNEL_TIERS}
    rule_values = {}
    rule_totals = {}

    for row in audit_rows:
        tier = row.get("tier") if row.get("tier") in tier_values else _canonical_member_tier(row)
        ret = row.get("closeReturnPct")
        tier_totals[tier] += 1
        if ret is not None and math.isfinite(float(ret)):
            tier_values[tier].append(float(ret))
        if tier == "reject":
            for rule in _member_veto_reasons(row):
                rule_totals[rule] = rule_totals.get(rule, 0) + 1
                bucket = rule_values.setdefault(rule, [])
                if ret is not None and math.isfinite(float(ret)):
                    bucket.append(float(ret))

    tier_breakdown = {
        tier: _summarize_return_distribution(tier_values[tier], total_members=tier_totals[tier])
        for tier in THREE_CHANNEL_TIERS
    }
    core_median = tier_breakdown["core"]["medianReturnPct"]
    reject_median = tier_breakdown["reject"]["medianReturnPct"]
    overall_spread = (
        round(float(reject_median - core_median), 4)
        if reject_median is not None and core_median is not None
        else None
    )

    by_rule = {}
    for rule in sorted(rule_totals.keys()):
        stats = _summarize_return_distribution(rule_values.get(rule, []), total_members=rule_totals[rule])
        rule_spread = (
            round(float(stats["medianReturnPct"] - core_median), 4)
            if stats["medianReturnPct"] is not None and core_median is not None
            else None
        )
        by_rule[rule] = dict(
            rule=rule,
            **stats,
            rejectMinusCoreMedianPct=rule_spread,
        )

    veto_rule_audit = dict(
        returnBasis=return_basis,
        coreSampleCount=tier_breakdown["core"]["n"],
        coreMedianReturnPct=core_median,
        rejectSampleCount=tier_breakdown["reject"]["n"],
        rejectMedianReturnPct=reject_median,
        rejectMinusCoreMedianPct=overall_spread,
        rejectOutperformsCore=bool(overall_spread is not None and overall_spread > 0),
        byRule=by_rule,
        rules=list(by_rule.values()),
    )
    resulting_guard = _build_resulting_guard(
        tier_breakdown,
        trade_days,
        min_samples_per_tier=min_samples_per_tier,
        min_trade_days=min_trade_days,
    )
    return tier_breakdown, veto_rule_audit, resulting_guard


def backfill_three_channel_horizons(
    root,
    batch_id,
    horizons=THREE_CHANNEL_HORIZONS,
    *,
    data_dir,
    source_layer="live_frozen",
    fee_assumptions=None,
    signal_date=None,
    rule_version=None,
):
    """Evaluate all mature horizons in `horizons` without truncating or forward-filling immature ones."""
    matured = {}
    not_mature = {}
    for raw_h in horizons:
        h = int(raw_h)
        try:
            res = backfill_frozen_ranking_maturity(
                root,
                batch_id,
                h,
                data_dir=data_dir,
                source_layer=source_layer,
                fee_assumptions=fee_assumptions,
                signal_date=signal_date,
                rule_version=rule_version,
            )
            matured[str(h)] = res
        except ValueError as exc:
            msg = str(exc)
            if msg in ("HORIZON_NOT_MATURE", "MATURITY_CALENDAR_UNAVAILABLE"):
                not_mature[str(h)] = msg
            else:
                raise
    return dict(
        freezeBatchId=batch_id,
        sourceLayer=source_layer,
        requestedHorizons=[int(h) for h in horizons],
        maturedHorizons=sorted(int(k) for k in matured.keys()),
        notMatureHorizons=not_mature,
        maturities=matured,
    )


def prepare_three_channel_members(data_dir, members, signal_date, *, live_market=None):
    """Enrich three-channel members with DuckDB signal-day closes while preserving all extra metadata."""
    from ..storage.duckdb_store import DuckDBStore

    normalized = [dict(m) for m in (members or [])]
    quotes = {}
    closes = None
    if normalized and data_dir is not None:
        symbols = [m["symbol"] for m in normalized if m.get("symbol")]
        if symbols:
            try:
                with DuckDBStore(data_dir, read_only=True) as store:
                    if store.has_table("bars_daily"):
                        bars = store.query_daily_bars(symbols, signal_date, signal_date)
                        quotes = {r.symbol: r for r in bars.itertuples()}
                        if live_market:
                            closes = confirmed_daily_closes(store, live_market, signal_date, symbols)
                    elif live_market:
                        closes = {}
            except Exception:
                if live_market:
                    closes = {}

    for m in normalized:
        m["isMember"] = True
        m["vetoReasons"] = _member_veto_reasons(m)
        m["tier"] = _canonical_member_tier(m)
        m.setdefault("channel", "launch")
        m.setdefault("catalystStatus", None)
        m.setdefault("factorScores", {})
        m["excludedReasons"] = list(m.get("excludedReasons") or m["vetoReasons"])
        m["missingFields"] = list(m.get("missingFields") or [])

        bar = quotes.get(m.get("symbol"))
        if bar is not None and _positive(bar.close) and (closes is None or closes.get(bar.symbol) == bar.close):
            m.update(
                close=float(bar.close),
                hasValidPrice=True,
                closePriceBasis=close_price_basis(bar.source, bar.symbol),
                preClose=float(bar.pre_close) if _positive(getattr(bar, "pre_close", None)) else None,
                amount=float(bar.amount) if getattr(bar, "amount", None) is not None and math.isfinite(float(bar.amount)) else None,
                priceDate=signal_date,
            )
            m["excludedReasons"] = [r for r in m["excludedReasons"] if r not in ("missing_price", "unconfirmed_close")]
            m["missingFields"] = [f for f in m["missingFields"] if f != "close"]
        elif closes is not None:
            provisional = bar is not None or bool(m.get("hasValidPrice")) or _positive(m.get("close"))
            m.update(close=None, hasValidPrice=False, closePriceBasis=None, priceDate=None)
            if "close" not in m["missingFields"]:
                m["missingFields"].append("close")
            if provisional and "unconfirmed_close" not in m["excludedReasons"]:
                m["excludedReasons"].append("unconfirmed_close")
        else:
            # Rebuilt layer fallback: allow caller-supplied positive close when DuckDB bar isn't present yet.
            if _positive(m.get("close")):
                m.update(
                    close=float(m["close"]),
                    hasValidPrice=True,
                    closePriceBasis=m.get("closePriceBasis") or "raw",
                    priceDate=m.get("priceDate") or signal_date,
                )
                m["excludedReasons"] = [r for r in m["excludedReasons"] if r != "missing_price"]
                m["missingFields"] = [f for f in m["missingFields"] if f != "close"]
            else:
                m.update(close=None, hasValidPrice=False, closePriceBasis=None, priceDate=None)
                if "close" not in m["missingFields"]:
                    m["missingFields"].append("close")
                if "missing_price" not in m["excludedReasons"]:
                    m["excludedReasons"].append("missing_price")

        actionable = m["tier"] in ("core", "independent") and not m["vetoReasons"]
        m["isEligible"] = bool(m["hasValidPrice"] and actionable)
        m["fullPoolRank"] = None
        if m.get("compositeScore") is not None:
            try:
                sc = float(m["compositeScore"])
                m["compositeScore"] = sc if math.isfinite(sc) else None
            except (TypeError, ValueError):
                m["compositeScore"] = None

    eligible = sorted(
        (m for m in normalized if m["isEligible"]),
        key=lambda x: (-(x["compositeScore"] if x["compositeScore"] is not None else -1e9), x.get("symbol", "")),
    )
    for rank, member in enumerate(eligible, 1):
        member["fullPoolRank"] = rank

    status = "ready" if normalized and all(m["hasValidPrice"] for m in normalized) else "insufficient_bars"
    return normalized, status


def freeze_three_channel_batch(root, body, *, data_dir=None, now=None):
    """Freeze a full three-channel snapshot (including core/independent/ambush/watch/reject) immutably."""
    layer = _layer(body.get("sourceLayer", "live_frozen"))
    market = str(body.get("market") or "CN").upper()
    signal_date = body.get("signalDate") or market_today(market)
    universe_id = body.get("universeId") or f"three_channel_{market}"
    raw_members = body.get("members") or []
    effective_data_dir = data_dir if data_dir is not None else root
    prepared, status = prepare_three_channel_members(
        effective_data_dir,
        raw_members,
        signal_date,
        live_market=market if layer == "live_frozen" else None,
    )
    cfg = {
        k: v
        for k, v in body.items()
        if k not in ("members", "scanResult")
    }
    cfg["sourceLayer"] = layer
    cfg["market"] = market
    cfg["universeId"] = universe_id
    if not cfg.get("ruleVersion"):
        cfg["ruleVersion"] = "three_channel_v3"
    snapshot = make_snapshot(cfg, signal_date, signal_date, prepared, status)
    return freeze_ranking_batch(root, snapshot, data_dir=effective_data_dir, now=now)


def aggregate_veto_audit(
    root,
    source_layer="live_frozen",
    universe_id="three_channel_CN",
    limit_batches=20,
    horizons=None,
    rule_version=None,
):
    """Aggregate multi-day rolling REJECT vs Core maturity performance with strict Resulting protection."""
    layer = _layer(source_layer) if source_layer is not None else None
    rule_filter = str(rule_version).strip() if rule_version else None
    limit_n = max(1, int(limit_batches or 20))
    target_horizons = tuple(int(h) for h in (horizons or THREE_CHANNEL_HORIZONS))

    batches = []
    maturity_rows = []
    with _db(root) as db:
        if db is not None:
            batch_rows = db.execute(
                "SELECT layer, id, day, rule, universe, payload, rowid FROM batches "
                "WHERE (? IS NULL OR layer=?) AND (? IS NULL OR universe=?) "
                "AND (? IS NULL OR rule=?) "
                "ORDER BY day DESC, rowid DESC, id DESC",
                (layer, layer, universe_id, universe_id, rule_filter, rule_filter),
            ).fetchall()
            # Deduplicate multiple snapshots for the same (layer, universe, day) by latest batch
            best_by_day_key: dict[tuple[str, str, str], tuple[tuple[str, int, str], dict]] = {}
            for r_layer, r_id, r_day, _r_rule, r_uni, r_payload, r_rowid in batch_rows:
                b_obj = json.loads(r_payload)
                d_key = (str(r_layer), str(r_uni), str(r_day))
                r_key = (str(b_obj.get("generatedAt") or ""), int(r_rowid or 0), str(r_id))
                prev = best_by_day_key.get(d_key)
                if prev is None or r_key > prev[0]:
                    best_by_day_key[d_key] = (r_key, b_obj)
            deduped = [pair[1] for pair in best_by_day_key.values()]
            deduped.sort(
                key=lambda b: (str(b.get("signalDate") or ""), str(b.get("generatedAt") or ""), str(b.get("freezeBatchId") or "")),
                reverse=True,
            )
            batches = deduped[:limit_n]
            if batches:
                batch_keys = {(b["sourceLayer"], b["freezeBatchId"], b["signalDate"], b["ruleVersion"]) for b in batches}
                placeholders = ",".join("?" for _ in batches)
                ids = [b["freezeBatchId"] for b in batches]
                raw_mat = db.execute(
                    f"SELECT layer, id, day, rule, h, payload FROM maturity WHERE id IN ({placeholders}) "
                    "AND (? IS NULL OR layer=?) ORDER BY day DESC, h ASC",
                    (*ids, layer, layer),
                ).fetchall()
                for r_layer, r_id, r_day, r_rule, r_h, r_payload in raw_mat:
                    if (r_layer, r_id, r_day, r_rule) in batch_keys:
                        mat = json.loads(r_payload)
                        if mat.get("status", "completed") == "completed":
                            maturity_rows.append(mat)

    batch_by_key = {(b["sourceLayer"], b["freezeBatchId"], b["signalDate"], b["ruleVersion"]): b for b in batches}
    matured_horizons_by_batch = {}
    by_h_records = {}

    for mat in maturity_rows:
        h = int(mat["horizonDays"])
        bkey = (mat["sourceLayer"], mat["freezeBatchId"], mat["signalDate"], mat["ruleVersion"])
        matured_horizons_by_batch.setdefault(bkey, set()).add(h)
        by_h_records.setdefault(h, []).append(mat)

    all_horizons = sorted(set(target_horizons) | set(by_h_records.keys()))
    by_horizon = {}
    for h in all_horizons:
        mats = by_h_records.get(h, [])
        pooled_rows = []
        distinct_days = set()
        used_modern = False
        used_legacy = False
        for mat in mats:
            rows = mat.get("memberAuditRows")
            if rows is not None:
                used_modern = True
            else:
                # Backwards-compatible fallback if an older record omitted memberAuditRows
                used_legacy = True
                batch = batch_by_key.get(
                    (mat["sourceLayer"], mat["freezeBatchId"], mat["signalDate"], mat["ruleVersion"])
                )
                rows = []
                if batch:
                    trade_by_sym = {
                        t["symbol"]: t for t in mat.get("nextOpenTradableBasis", {}).get("trades", [])
                    }
                    for m in batch.get("members", []):
                        if not m.get("isMember"):
                            continue
                        t = trade_by_sym.get(m["symbol"]) or {}
                        rows.append(dict(
                            symbol=m["symbol"],
                            name=m.get("name") or m["symbol"],
                            channel=m.get("channel"),
                            tier=_canonical_member_tier(m),
                            vetoReasons=_member_veto_reasons(m),
                            catalystStatus=m.get("catalystStatus"),
                            score=m.get("compositeScore"),
                            closeReturnPct=t.get("markToMarketNetReturnPct"),
                        ))
            has_valid = any(
                r.get("closeReturnPct") is not None and math.isfinite(float(r["closeReturnPct"]))
                for r in rows
            )
            if has_valid:
                distinct_days.add(mat["signalDate"])
            pooled_rows.extend(rows)

        if used_legacy and not used_modern:
            h_return_basis = "legacy_next_open_mark_to_market"
        elif used_legacy and used_modern:
            h_return_basis = "mixed_signal_close_and_legacy_next_open_mark_to_market"
        else:
            h_return_basis = "signal_close_to_exit_close"

        tier_breakdown, veto_rule_audit, resulting_guard = _compute_three_channel_audit(
            pooled_rows,
            trade_days=len(distinct_days),
            return_basis=h_return_basis,
        )
        by_horizon[str(h)] = dict(
            horizonDays=h,
            maturedBatchCount=len(mats),
            observedTradeDays=len(distinct_days),
            tierBreakdown=tier_breakdown,
            vetoRuleAudit=veto_rule_audit,
            resultingGuard=resulting_guard,
        )

    # Pick headline horizon: prefer 5 -> 1 -> first horizon with matured batches -> 5
    primary_h = None
    for candidate_h in (5, 1, 3, 10, 20):
        entry = by_horizon.get(str(candidate_h))
        if entry and entry["maturedBatchCount"] > 0:
            primary_h = candidate_h
            break
    if primary_h is None:
        primary_h = 5 if "5" in by_horizon else (all_horizons[0] if all_horizons else 5)
    primary = by_horizon[str(primary_h)]

    batch_summaries = []
    for b in batches:
        bkey = (b["sourceLayer"], b["freezeBatchId"], b["signalDate"], b["ruleVersion"])
        mh = sorted(matured_horizons_by_batch.get(bkey, set()))
        batch_summaries.append(dict(
            freezeBatchId=b["freezeBatchId"],
            sourceLayer=b["sourceLayer"],
            signalDate=b["signalDate"],
            ruleVersion=b["ruleVersion"],
            universeId=b["universeId"],
            totalUniverseCount=b.get("totalUniverseCount", 0),
            validPriceCount=b.get("validPriceCount", 0),
            eligibleCount=b.get("eligibleCount", 0),
            dataCoverageStatus=b.get("dataCoverageStatus"),
            maturedHorizons=mh,
        ))

    return dict(
        sourceLayer=layer or "all",
        universeId=universe_id,
        ruleVersion=rule_filter,
        limitBatches=limit_n,
        supportedHorizons=list(THREE_CHANNEL_HORIZONS),
        batchCount=len(batches),
        maturedBatchCount=len(matured_horizons_by_batch),
        distinctSignalDays=len({b["signalDate"] for b in batches}),
        primaryHorizon=primary_h,
        tierBreakdown=primary["tierBreakdown"],
        vetoRuleAudit=primary["vetoRuleAudit"],
        resultingGuard=primary["resultingGuard"],
        byHorizon=by_horizon,
        horizons=[by_horizon[str(h)] for h in all_horizons],
        batches=batch_summaries,
    )


def _cli_main(argv=None):
    import argparse
    import sys

    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass

    parser = argparse.ArgumentParser(prog="frozen_ranking_ledger")
    parser.add_argument("operation", choices=("freeze-three-channel", "veto-audit", "backfill-horizons"))
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--state-dir")
    args = parser.parse_args(argv)

    body = json.load(sys.stdin)
    root = args.state_dir or args.data_dir
    try:
        if args.operation == "freeze-three-channel":
            frozen = freeze_three_channel_batch(root, body, data_dir=args.data_dir)
            payload = dict(ok=True, frozenBatch=frozen)
        elif args.operation == "veto-audit":
            summary = aggregate_veto_audit(
                root,
                source_layer=body.get("sourceLayer", "live_frozen"),
                universe_id=body.get("universeId", "three_channel_CN"),
                limit_batches=body.get("limitBatches", 20),
                horizons=body.get("horizons"),
                rule_version=body.get("ruleVersion"),
            )
            payload = dict(ok=True, **summary)
        else:
            res = backfill_three_channel_horizons(
                root,
                body["freezeBatchId"],
                horizons=body.get("horizons") or THREE_CHANNEL_HORIZONS,
                data_dir=args.data_dir,
                source_layer=body.get("sourceLayer", "live_frozen"),
                fee_assumptions=body.get("feeAssumptions"),
                signal_date=body.get("signalDate"),
                rule_version=body.get("ruleVersion"),
            )
            payload = dict(ok=True, **res)
        print(json.dumps(payload, ensure_ascii=False, allow_nan=False))
        return 0
    except Exception as exc:
        msg = str(exc)
        status_code = 409 if "IMMUTABLE" in msg or "EXISTS" in msg else 400
        print(json.dumps(dict(ok=False, error=msg, statusCode=status_code), ensure_ascii=False, allow_nan=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(_cli_main())
