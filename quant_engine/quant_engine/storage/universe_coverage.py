"""Daily bar coverage by roster, evaluated at a concrete trading date."""
from datetime import date


def get_universe_coverage(store, requested_day: date | None = None):
    if not store.has_table("bars_daily") or not store.has_table("universe_members"):
        return []
    conn = store.conn
    pools = conn.execute("""SELECT DISTINCT universe_id, market FROM universe_members
                          WHERE market IS NOT NULL ORDER BY market, universe_id""").fetchall()
    has_intervals = store.has_table("universe_member_intervals")
    has_snapshots = store.has_table("universe_member_snapshots")
    has_calendar = store.has_table("trade_calendar")
    latest_days = dict(conn.execute("SELECT market,max(trade_date) FROM bars_daily GROUP BY market").fetchall())
    market_days = {}
    result = []
    for universe, market in pools:
        day = requested_day or latest_days.get(market)
        if not day:
            continue
        key = market, day
        if key not in market_days:
            bars = conn.execute("""SELECT symbol,is_suspended,close,volume,amount FROM bars_daily
                                    WHERE market=? AND trade_date=?""", [market,day]).fetchall()
            halted = {symbol for symbol, stopped, _, volume, amount in bars
                      if stopped and volume == 0 and amount == 0}
            observed = {symbol for symbol, stopped, close, volume, _ in bars
                        if not stopped and close is not None and close > 0 and volume is not None and volume > 0}
            cal = conn.execute("SELECT is_open FROM trade_calendar WHERE market=? AND trade_date=?",
                               [market,day]).fetchone() if has_calendar else None
            session = "open" if (cal and cal[0]) or (not cal and bars) else "closed" if cal else "unknown"
            market_days[key] = observed | halted, halted, session
        observed, halted, session = market_days[key]

        members = []
        basis, snapshot_day = "current", None
        if has_intervals:
            members = conn.execute("""SELECT DISTINCT symbol FROM universe_member_intervals
                WHERE universe_id=? AND market=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?)""",
                                   [universe,market,day,day]).fetchall()
            if members:
                basis = "interval"
        if not members and has_snapshots and universe != "cn_all":
            snapshot_day = conn.execute("""SELECT max(snapshot_date) FROM universe_member_snapshots
                WHERE universe_id=? AND market=? AND snapshot_date<=?""", [universe,market,day]).fetchone()[0]
            if snapshot_day:
                members = conn.execute("""SELECT symbol FROM universe_member_snapshots
                    WHERE universe_id=? AND market=? AND snapshot_date=?
                    AND (list_date IS NULL OR list_date<=?) AND (delist_date IS NULL OR delist_date>=?)""",
                                       [universe,market,snapshot_day,day,day]).fetchall()
                basis = "snapshot"
        if not members and not snapshot_day:
            members_with_dates = conn.execute("""SELECT symbol, list_date FROM universe_members
                WHERE universe_id=? AND market=? AND (list_date IS NULL OR list_date<=?)
                AND (delist_date IS NULL OR delist_date>=?)""", [universe,market,day,day]).fetchall()
            members = [(row[0],) for row in members_with_dates]
            if universe == "cn_all" and members_with_dates and all(row[1] is not None for row in members_with_dates):
                basis = "lifecycle"
        symbols = {row[0] for row in members}
        result.append({"universeId": universe, "market": market, "date": day.isoformat(),
                       "expected": len(symbols), "present": len(symbols & observed),
                       "suspended": len(symbols & halted), "session": session, "basis": basis,
                       "snapshotDate": snapshot_day.isoformat() if snapshot_day else None})
    return result
