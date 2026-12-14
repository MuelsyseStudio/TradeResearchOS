"""Multi-market trading calendar utilities and metadata defaults."""

from __future__ import annotations

from datetime import date, timedelta
from functools import lru_cache
import json
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pandas as pd

from ..extensions import load_market_extension
from ..protocol import MARKET_DEFAULTS, infer_cn_board_type
from .duckdb_store import DuckDBStore


def market_zone(market):
    return ZoneInfo({"US": "America/New_York", "HK": "Asia/Hong_Kong", "CRYPTO": "UTC"}.get(market, "Asia/Shanghai"))


@lru_cache(maxsize=3)
def equity_calendar(market):
    directory = Path(__file__).resolve().parents[3] / "server"
    published = json.loads((directory / "equity-session-dates.json").read_text("utf-8"))
    if market == "CN":
        closures = json.loads((directory / "cn-session-closures.json").read_text("utf-8"))
    else:
        closures = published["closures"].get(market, {})
    return ({int(y): set(days.split()) for y, days in closures.items()},
            published["halfDays"].get(market, {}), published["sessions"].get(market, {}))


def _session_spec(market, day):
    _, half_days, sessions = equity_calendar(market)
    half = day.strftime("%m-%d") in half_days.get(str(day.year), "").split()
    return sessions, half


def session_windows(market, day):
    """Continuous trading intervals used for intraday candle coverage."""
    sessions, half = _session_spec(market, day)
    return sessions["half" if half else "full"]


def final_close_minute(market, day):
    """Latest possible fixing, including the closing auction."""
    sessions, half = _session_spec(market, day)
    return sessions["halfFinalCloseMin" if half else "finalCloseMin"]


def generate_calendar_dates(
    store: DuckDBStore,
    market: str,
    start_date: str,
    end_date: str,
    fallback_bars_dates: list[str] | None = None,
) -> list[str]:
    """Return sorted trading dates in [start_date, end_date] for the given market."""
    mkt = market.upper()
    ext = load_market_extension("crypto")
    if ext is not None and mkt == ext.MARKET_CODE:
        return ext.generate_24x7_calendar(start_date, end_date)

    rows = store.conn.execute(
        """
        SELECT CAST(trade_date AS VARCHAR), is_open
        FROM trade_calendar
        WHERE market = ?
          AND trade_date >= CAST(? AS DATE)
          AND trade_date <= CAST(? AS DATE)
        ORDER BY trade_date ASC
        """,
        [mkt, start_date[:10], end_date[:10]],
    ).fetchall()
    cal = [day for day, is_open in rows if is_open]
    if cal:
        return cal

    # A closed-only window has no open rows, but its observed closures still override fallbacks.
    closed = {day for day, is_open in rows if not is_open}
    if fallback_bars_dates:
        observed = {d[:10] for d in fallback_bars_dates if start_date[:10] <= d[:10] <= end_date[:10]}
        return sorted(observed - closed)

    # Last-resort weekday schedule if calendar table is empty
    d0 = date.fromisoformat(start_date[:10])
    d1 = date.fromisoformat(end_date[:10])
    out = []
    cur = d0
    while cur <= d1:
        if cur.weekday() < 5 and cur.isoformat() not in closed:
            out.append(cur.isoformat())
        cur += timedelta(days=1)
    return out


def accounting_tail_dates(observed_dates, metadata, actions, start, end):
    """After the last observed session, value only dated cash or delisting events."""
    observed = [str(value)[:10] for value in observed_dates]
    if not observed:
        return []
    last = max(observed)
    candidates = set()
    for meta in metadata.values():
        delisted = meta.get("delist_date")
        if delisted and not pd.isna(delisted):
            candidates.add((date.fromisoformat(str(delisted)[:10]) + timedelta(days=1)).isoformat())
    for events in actions.values():
        for effective, action in events.items():
            candidates.add(effective)
            if action.get("pay"):
                candidates.add(action["pay"])
    return sorted(d for d in candidates if last < d <= end and d >= start)


def build_default_meta(symbol: str, market: str, name: str | None = None) -> dict[str, Any]:
    mkt = market.upper()
    defaults = MARKET_DEFAULTS.get(mkt, MARKET_DEFAULTS["CN"])
    exchange = symbol.rsplit(".", 1)[-1] if "." in symbol else mkt
    board_type = infer_cn_board_type(symbol, is_st="ST" in (name or "").upper()) if mkt == "CN" else mkt
    return {
        "symbol": symbol,
        "market": mkt,
        "currency": defaults["currency"],
        "name": name or symbol,
        "exchange": exchange,
        "board_type": board_type,
        "lot_size": defaults["lot_size"],
        "allow_fractional": defaults["allow_fractional"],
        "list_date": None,
        "delist_date": None,
        "is_st": "ST" in (name or "").upper(),
    }


def is_symbol_tradable_on(meta: dict[str, Any] | None, trade_date: str) -> bool:
    """Survivorship bias guard: check list_date <= trade_date <= delist_date if present."""
    if not meta:
        return True
    d = trade_date[:10]
    list_date = meta.get("list_date")
    delist_date = meta.get("delist_date")
    if list_date and not pd.isna(list_date):
        if d < str(list_date)[:10]:
            return False
    if delist_date and not pd.isna(delist_date):
        if d > str(delist_date)[:10]:
            return False
    return True
