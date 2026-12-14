"""Batch read dated, unadjusted closes that had been recorded by the reconciliation cutoff."""
from datetime import date, datetime, time
from decimal import Decimal, ROUND_HALF_UP
from math import isfinite
import json
from pathlib import Path
import sys

from .storage.adjust import close_price_basis
from .storage.calendar import final_close_minute, market_zone
from .storage.download_coverage import FORMAL_POST_CLOSE_SOURCES, VALID_DAILY_OHLC
from .storage.duckdb_store import DuckDBStore


def read_closes(data_dir, day, cutoff, symbols):
    if not symbols or not (Path(data_dir) / "duckdb" / "market.duckdb").is_file():
        return []
    day = date.fromisoformat(day)
    cutoff = datetime.fromisoformat(cutoff.replace("Z", "+00:00"))
    with DuckDBStore(data_dir, read_only=True) as store:
        if not all(store.has_table(name) for name in ("bars_daily", "sync_log", "trade_calendar")):
            return []
        # The source and date range on the sync receipt must describe the returned daily series.
        # A receipt newer than the cutoff cannot attest what was in the mutable table earlier.
        rows = store.conn.execute(f"""
            SELECT b.symbol, b.market, b.close, b.pre_close, b.source, s.updated_at
            FROM bars_daily b JOIN sync_log s USING (market, symbol, source)
            WHERE b.trade_date=? AND b.symbol IN (SELECT unnest(?::VARCHAR[])) AND s.freq='1d'
              AND b.trade_date BETWEEN try_cast(s.min_date AS DATE) AND try_cast(s.max_date AS DATE)
              AND b.is_suspended IS FALSE AND b.volume>0 AND isfinite(b.volume)
              AND {VALID_DAILY_OHLC}
              AND NOT EXISTS (SELECT 1 FROM trade_calendar c WHERE c.market=b.market
                              AND c.trade_date=b.trade_date AND NOT c.is_open)
        """, [day, symbols]).fetchall()

    prices = []
    for symbol, market, close, pre_close, source, stamp in rows:
        if market not in ("CN", "HK", "US") or source not in FORMAL_POST_CLOSE_SOURCES:
            continue
        if close_price_basis(source, symbol) != "raw":
            continue
        try:
            received = datetime.fromisoformat(str(stamp).replace("Z", "+00:00"))
        except ValueError:
            continue
        hour, minute = divmod(final_close_minute(market, day), 60)
        fixing = datetime.combine(day, time(hour, minute), market_zone(market))
        if received.tzinfo is None or not fixing <= received <= cutoff:
            continue
        price = dict(symbol=symbol, market=market, price=close, date=day.isoformat(),
                     source=source, availableAt=received.isoformat())
        # These two CN importers preserve the vendor's same-day preclose, including
        # its ex-rights reference price. Never substitute a preceding raw bar.
        if (market == "CN" and source in {"baostock", "baostock_raw", "tushare"}
                and pre_close is not None and isfinite(pre_close) and pre_close > 0):
            reference = Decimal(str(pre_close))
            pct = (Decimal(str(close)) / reference - 1) * 100
            price.update(changePct=float(pct.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)),
                         referencePrice=pre_close, changePctBasis="same_day_provider_pre_close")
        prices.append(price)
    return prices


if __name__ == "__main__":
    body = json.load(sys.stdin)
    print(json.dumps(read_closes(sys.argv[1], body["date"], body["cutoff"], body["symbols"]), allow_nan=False))
