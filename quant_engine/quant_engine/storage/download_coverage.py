"""Date intervals confirmed by successful provider requests, independent of job checkpoints."""

from datetime import date, datetime, timedelta, timezone

from .calendar import equity_calendar, final_close_minute, market_zone, session_windows


def missing_ranges(store, symbol, freq, provider, start, end, force=False):
    if force:
        return [(start, end)]
    rows = store.conn.execute(
        "SELECT first_day,last_day FROM download_ranges WHERE symbol=? AND freq=? AND provider=? "
        "AND first_day<=? AND last_day>=? ORDER BY first_day", [symbol, freq, provider, end, start]
    ).fetchall()
    cursor, missing = start, []
    for first, last in rows:
        if first > cursor:
            missing.append((cursor, first - timedelta(days=1)))
        cursor = max(cursor, last + timedelta(days=1))
    if cursor <= end:
        missing.append((cursor, end))
    return missing


def confirm_range(store, symbol, freq, provider, first, last, *, today=None):
    # Exclude the first unconfirmed market date and all later dates.
    last = min(last, (today or date.today()) - timedelta(days=1))
    if first <= last:
        store.conn.execute(
            "INSERT INTO download_ranges VALUES (?,?,?,?,?) ON CONFLICT "
            "(symbol,freq,provider,first_day) DO UPDATE SET last_day=greatest(download_ranges.last_day,excluded.last_day)",
            [symbol, freq, provider, first, last])


def first_unconfirmed_day(market, now=None):
    zone = market_zone(market)
    now = now.astimezone(zone) if now is not None else datetime.now(zone)
    day = now.date()
    if market in {"CN", "HK", "US"} and now.hour*60 + now.minute >= final_close_minute(market, day):
        return day + timedelta(days=1)
    return day


VALID_DAILY_OHLC = (
    "isfinite(open) AND isfinite(high) AND isfinite(low) AND isfinite(close) "
    "AND (source NOT IN ('baostock', 'baostock_raw') OR (volume IS NOT NULL AND isfinite(volume) AND volume >= 0)) "
    "AND ((coalesce(is_suspended, FALSE) AND open = 0 AND high = 0 AND low = 0 AND close = 0 "
    "AND volume IS NOT NULL AND isfinite(volume) AND volume = 0) "
    "OR (low > 0 AND low <= high AND low <= least(open, close) AND high >= greatest(open, close)))"
)


FORMAL_POST_CLOSE_SOURCES = frozenset({
    "sync_cn_all",
    "baostock",
    "baostock_raw",
    "tushare",
    "tushare_raw",
    "official_exchange",
    "eastmoney_raw",
    "tencent_mirror_raw",
    "tencent_raw",
    "ricequant_raw",
    "ricequant_rqalpha_202611_raw",
})


def daily_sources(provider):
    return {
        "baostock": {"baostock", "baostock_raw"},
        "eastmoney": {"eastmoney", "eastmoney_raw", "tencent_mirror", "tencent_mirror_raw", "tencent_raw"},
        "tushare": {"tushare", "tushare_raw"},
        "sync_cn_all": {"sync_cn_all", "eastmoney_raw", "tencent_mirror_raw", "baostock_raw"},
        "official_exchange": {"official_exchange"},
        "auto": {*FORMAL_POST_CLOSE_SOURCES, "eastmoney", "tencent_mirror", "yfinance", "gateio"},
        "crypto": {"gateio"},
    }.get(provider, {provider})


def valid_daily_days(store, symbol, market, provider, start, end):
    sources = daily_sources(provider)
    rows = store.conn.execute(
        "SELECT trade_date, source FROM bars_daily WHERE symbol=? AND market=? AND trade_date BETWEEN ? AND ? "
        "AND " + VALID_DAILY_OHLC,
        [symbol, market, start, end]).fetchall()
    return {day for day, source in rows if source in sources}


def minute_session_complete(minutes, periods, step, cutoff=1440):
    slots = [(start, min(start + step, close)) for opening, close in periods
             for start in range(opening, close, step) if min(start + step, close) <= cutoff]
    # Providers label candles consistently at either the start or end of an interval.
    have = set(minutes)
    return bool(slots) and (all(s in have for s, _ in slots) or all(e in have for _, e in slots))


def valid_bar_days(store, symbol, market, provider, start, end, freq, *, full_sessions=False):
    if freq == "1d":
        return valid_daily_days(store, symbol, market, provider, start, end)
    sources = {"baostock": ["baostock", "baostock_raw"], "auto": ["yfinance", "baostock", "baostock_raw", "gateio"],
               "crypto": ["gateio"]}.get(provider, [provider])
    conditions = ("FROM bars_minute WHERE symbol=? AND market=? AND freq=? AND source IN (SELECT unnest(?::VARCHAR[])) "
                  "AND CAST(bar_time AS DATE) BETWEEN ? AND ? "
                  "AND isfinite(open) AND isfinite(high) AND isfinite(low) AND isfinite(close) "
                  "AND low > 0 AND low <= least(open, close) AND high >= greatest(open, close)")
    if market == "CRYPTO" and provider in {"auto", "crypto"}:
        # The spot exchange trades continuously. An isolated candle cannot prove a full UTC day.
        try:
            from .importers.crypto_sync import CANDLE_INTERVALS
        except ImportError:
            CANDLE_INTERVALS = {
                "1m": ("1m", 60),
                "5m": ("5m", 300),
                "15m": ("15m", 900),
                "30m": ("30m", 1800),
                "60m": ("1h", 3600),
                "4h": ("4h", 14400),
                "1d": ("1d", 86400),
            }
        if freq not in CANDLE_INTERVALS:
            raise ValueError(f"现货 K 线不支持周期 {freq}")
        step = CANDLE_INTERVALS[freq][1]
        now = datetime.now(timezone.utc)
        last_closed = int(now.timestamp()) // step * step - step
        rows = store.conn.execute(
            "SELECT CAST(bar_time AS DATE), COUNT(*) " + conditions +
            " AND epoch(bar_time) % ? = 0 AND epoch(bar_time) <= ? GROUP BY 1",
            [symbol, market, freq, ["gateio"], start, end, step, last_closed]).fetchall()
        elapsed = int(now.timestamp()) % 86400 // step
        return {day for day, count in rows if count == (elapsed if day == now.date() else 86400 // step)}
    params = [symbol, market, freq, sources, start, end]
    if full_sessions and market in {"CN", "HK", "US", "CRYPTO"}:
        step = int(freq.removesuffix("m"))
        now = datetime.now(market_zone(market))
        rows = store.conn.execute(
            "SELECT CAST(bar_time AS DATE), list(hour(bar_time)*60 + minute(bar_time)) " + conditions +
            " AND second(bar_time)=0 GROUP BY 1", params).fetchall()
        complete = set()
        for day, minutes in rows:
            periods = [(0, 1440)] if market == "CRYPTO" else session_windows(market, day)
            cutoff = now.hour*60 + now.minute if day == now.date() else 1440 if day < now.date() else 0
            if minute_session_complete(minutes, periods, step, cutoff):
                complete.add(day)
        return complete
    rows = store.conn.execute("SELECT DISTINCT CAST(bar_time AS DATE) " + conditions, params).fetchall()
    return {row[0] for row in rows}


def expected_bar_days(store, symbol, market, start, end, present, *, full_sessions,
                      calendar_cache=None, listing_cache=None):
    if calendar_cache is not None:
        calendar = calendar_cache
    else:
        calendar = dict(store.conn.execute(
            "SELECT trade_date, is_open FROM trade_calendar WHERE market=? AND trade_date BETWEEN ? AND ?",
            [market, start, end]).fetchall())
    if listing_cache is not None and symbol in listing_cache:
        listing = listing_cache[symbol]
    else:
        listing_rows = store.conn.execute("SELECT list_date, delist_date FROM security_meta WHERE symbol=?", [symbol]).fetchall()
        listing = listing_rows[0] if listing_rows else None
        if listing_cache is not None:
            listing_cache[symbol] = listing
    ipo, delisted = listing or (None, None)
    closures = equity_calendar(market)[0] if full_sessions and market in {"CN", "HK", "US"} else {}
    # A weekday without a local exchange calendar remains unverified; holidays with evidence are skipped.
    day = start
    while day <= end:
        in_listing = (not ipo or ipo <= day) and (not delisted or day <= delisted)
        normally_open = market == "CRYPTO" or day.weekday() < 5 or day in present
        if day.year in closures and (day.weekday() >= 5 or day.strftime("%m-%d") in closures[day.year]):
            day += timedelta(days=1)
            continue
        if in_listing and calendar.get(day, normally_open):
            yield day
        day += timedelta(days=1)


def manual_daily_gaps(store, symbol, market, provider, start, end, *, freq="1d", require_receipt=True, force=False,
                      full_sessions=False, refreshed_days=None, calendar_cache=None, listing_cache=None):
    """Check days with actual bars at the requested frequency, including with old download receipts."""
    if force:
        return [(start, end)]
    missing_receipts = missing_ranges(store, symbol, freq, provider, start, end) if require_receipt else []
    present = valid_bar_days(store, symbol, market, provider, start, end, freq, full_sessions=full_sessions)
    if refreshed_days is not None:
        present &= refreshed_days
    gaps = []
    first_gap = last_gap = None
    receipt_index = 0
    volatile_day = first_unconfirmed_day(market) if freq == "1d" or market == "CRYPTO" else None
    for day in expected_bar_days(store, symbol, market, start, end, present, full_sessions=full_sessions,
                                 calendar_cache=calendar_cache, listing_cache=listing_cache):
        while receipt_index < len(missing_receipts) and missing_receipts[receipt_index][1] < day:
            receipt_index += 1
        needs_receipt = receipt_index < len(missing_receipts) and missing_receipts[receipt_index][0] <= day
        if require_receipt and volatile_day and day >= volatile_day:
            needs_receipt = True
        if day not in present or needs_receipt:
            first_gap = first_gap or day
            last_gap = day
        elif first_gap:
            gaps.append((first_gap, last_gap))
            first_gap = None
    if first_gap:
        gaps.append((first_gap, last_gap))
    return gaps
