"""Read dated CN closing observations for the daily review window checker."""

import argparse
from contextlib import contextmanager
from datetime import date, datetime, time, timedelta, timezone
import json
import math
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory


CN = timezone(timedelta(hours=8))
INDICES = {
    "sh000001": "000001.SH", "sz399001": "399001.SZ", "sz399006": "399006.SZ",
    "sh000688": "000688.SH", "sh000300": "000300.SH", "sh000016": "000016.SH",
    "bj899050": "899050.BJ",
}


def number(value):
    return type(value) in (int, float) and math.isfinite(value)


def after_close(stamp, day):
    try:
        moment = datetime.fromisoformat(stamp)
        return moment.tzinfo is not None and moment >= datetime.combine(date.fromisoformat(day), time(15), CN)
    except (TypeError, ValueError):
        return False


def add(rows, day, metric, scope, unit, value, source, stamp):
    if number(value) and (value > 0 or metric == "indexChangePct"):
        rows.append(dict(date=day, metric=metric, scope=scope, unit=unit, value=value,
                         source=source, availableAt=stamp))


def native_quote(summary, code, day, stamp):
    """One exchange-qualified EastMoney quote with an after-close source timestamp."""
    raw = (summary.get("breadth") or {}).get("rawByCode") or {}
    q = raw.get(code[2:]) or {}
    if q.get("f13") != int(code.startswith("sh")) or q.get("f12") != code[2:] or not number(q.get("f124")):
        return {}
    try:
        quoted = datetime.fromtimestamp(q["f124"], CN)
    except (OSError, ValueError, OverflowError):
        return {}
    if quoted.date().isoformat() == day and quoted.time() >= time(15) and quoted <= datetime.fromisoformat(stamp):
        return q
    return {}


def expected_previous(day, sessions, closed=()):
    if day in closed:
        return None
    if sessions is not None:
        previous = sessions.get(day)
        # Disagreement between calendars cannot establish an adjacent session.
        return previous if previous not in closed else None
    # Skip weekends and confirmed closures, but never jump over an unknown weekday.
    current = date.fromisoformat(day)
    if current.weekday() >= 5:
        return None
    previous = current - timedelta(days=1)
    while previous.weekday() >= 5 or previous.isoformat() in closed:
        previous -= timedelta(days=1)
    return previous.isoformat()


def packet_observations(path, start, end, sessions, closed=()):
    packet = json.loads(path.read_text(encoding="utf-8-sig"))
    day = path.name[:10]
    scheduled = day in sessions if sessions is not None else date.fromisoformat(day).weekday() < 5
    if day in closed or not scheduled:
        raise ValueError("行情包日期不是可核对的开市日")
    stamp = packet.get("fetchedAt")
    record = packet.get("evidenceRecord") or {}
    if (packet.get("requestedDate") != day or packet.get("actualTradeDate") != day
            or packet.get("dateMismatchWarning") or packet.get("dateMismatch") or not after_close(stamp, day)
            or not after_close(packet.get("startedAt") or stamp, day)
            or record.get("mode", "daily") != "daily" or record.get("review_date", day) != day
            or any(packet.get(flag) for flag in ("isDemoPacket", "mock", "isMock", "demo", "isDemo", "simulated", "isSimulated"))
            or packet.get("mode") in ("demo", "mock", "simulation", "simulated")):
        raise ValueError("包日期、收盘冻结时点或实盘标记不符")
    prior = expected_previous(day, sessions, closed)
    prior_session = prior if packet.get("prevTradeDate") == prior else None
    indices = {}
    rows = []
    summary = packet.get("marketSummary") or {}
    quotes = {code: native_quote(summary, code, day, stamp) for code in INDICES}
    for code, quote in quotes.items():
        add(rows, day, "indexChangePct", INDICES[code], "%", quote.get("f3"),
            f"{path.name}#marketSummary.breadth.rawByCode[{code[2:]}].f3 (收盘报价)", stamp)
    for item in packet.get("indices", []):
        code = item.get("code")
        auth = item.get("dailyAuth") or {}
        if (code not in INDICES or auth.get("date") != day or item.get("dailySource") != "Tencent fqkline/qt"
                or item.get("intradayDate", day) != day):
            continue
        if code in indices:
            raise ValueError(f"指数 {code} 重复")
        indices[code] = auth
        origin = f"{path.name}#indices[{code}].dailyAuth."
        add(rows, day, "indexClose", INDICES[code], "点", auth.get("close"), origin + "close (腾讯)", stamp)
        prev = auth.get("prevDate")
        if not prev or prev != prior_session:
            continue
        close, pre_close = auth.get("close"), auth.get("preClose")
        if number(close) and close > 0 and number(pre_close) and pre_close > 0:
            pct = auth.get("pct")
            computed_pct = round((close / pre_close - 1) * 100, 2)
            add(rows, day, "indexChangePct", INDICES[code], "%", pct, origin + f"pct (腾讯；前日 {prev})", stamp)
            if not number(pct) or pct != computed_pct:
                add(rows, day, "indexChangePct", INDICES[code], "%", computed_pct,
                    origin + f"(close/preClose-1)*100 (前日 {prev})", stamp)
        if start <= prev < day:
            add(rows, prev, "indexClose", INDICES[code], "点", auth.get("preClose"), origin + "preClose (腾讯)", stamp)

    sh, sz = (indices.get(key, {}) for key in ("sh000001", "sz399001"))
    native = [quotes[code].get("f6") for code in ("sh000001", "sz399001")]
    native = [v / 1e8 for v in native] if all(number(v) and v > 0 for v in native) else []
    # The archive includes venue components. Require both, even when the total exists.
    for field, total_field, trade_day in (("amountYi", "twoMarketAmtYi", day),
                                          ("prevAmountYi", "prevTwoMarketAmtYi", prior_session)):
        if (not trade_day or not start <= trade_day <= end
                or (field == "prevAmountYi" and not (sh.get("prevDate") == sz.get("prevDate") == trade_day < day))):
            continue
        a, b, total = sh.get(field), sz.get(field), summary.get(total_field)
        same_day_native = native if field == "amountYi" else []
        full_components = number(a) and a > 0 and number(b) and b > 0
        if not full_components and not same_day_native:
            continue
        native_sum = round(sum(same_day_native), 2) if same_day_native else None
        origin = f"{path.name}#marketSummary.breadth.rawByCode[000001,399001].f6 / 1e8"
        if native_sum is not None:
            add(rows, trade_day, "turnover", "沪深两市", "亿元", native_sum, origin, stamp)
        if number(total) and total > 0 and total != native_sum:
            add(rows, trade_day, "turnover", "沪深两市", "亿元", total,
                f"{path.name}#marketSummary.{total_field}；两市分项 {a}、{b} 亿元", stamp)
        if full_components:
            component_sum = round(a + b, 2)
            matches_native = same_day_native and [round(v, 2) for v in same_day_native] == [a, b]
            if not matches_native and component_sum != total and component_sum != native_sum:
                source = f"{path.name}#indices[sh000001,sz399001].dailyAuth.{field} ({a}+{b}亿元)"
                add(rows, trade_day, "turnover", "沪深两市", "亿元", component_sum, source, stamp)
    return rows


def snapshot_signature(paths):
    signatures = []
    for path in paths:
        try:
            stat = path.stat()
            signatures.append((stat.st_size, stat.st_mtime_ns))
        except FileNotFoundError:
            signatures.append(None)
    return signatures


@contextmanager
def open_read_only(path):
    import duckdb

    if __name__ == "__main__" and not __package__:
        from storage.db_lock import acquire_db_lock
    else:
        from quant_engine.storage.db_lock import acquire_db_lock

    path = Path(path)
    if not path.is_file():
        raise FileNotFoundError(path)
    with acquire_db_lock(path, "read"):
        try:
            conn = duckdb.connect(str(path), read_only=True)
        except duckdb.IOException as exc:
            if not any(marker in str(exc).lower() for marker in ("lock", "another process", "另一个进程")):
                raise
        else:
            try:
                yield conn
            finally:
                conn.close()
            return
        # Windows may hold an exclusive DuckDB lock. Copy a stable DB/WAL pair into
        # a private directory, and only open the copy with read_only=True.
        with TemporaryDirectory(prefix="srw-review-duckdb-") as temp:
            files = [path, path.with_name(path.name + ".wal")]
            before = snapshot_signature(files)
            for member, sig in zip(files, before):
                if sig is not None:
                    shutil.copyfile(member, Path(temp, member.name))
            if before != snapshot_signature(files):
                raise OSError("复制期间行情库或 WAL 发生变化，本次快照不可用")
            snapshot = Path(temp, path.name)
            with acquire_db_lock(snapshot, "read"), duckdb.connect(str(snapshot), read_only=True) as conn:
                yield conn


def database_observations(path, start, end, sessions, closed=None):
    rows = []
    issues = []
    if closed is None:
        closed = set()
    with open_read_only(path) as conn:
        first = expected_previous(start, sessions)
        # Include a pre-window bar even when start is a non-session.
        query_start = min(first or start, (date.fromisoformat(start) - timedelta(days=20)).isoformat())
        dates = conn.execute("""
            SELECT trade_date::VARCHAR, is_open FROM trade_calendar
            WHERE market='CN' AND trade_date BETWEEN ? AND ? ORDER BY trade_date
        """, [query_start, end]).fetchall()
        closed.update(day for day, is_open in dates if not is_open)
        calendar = [day for day, is_open in dates if is_open and day >= start
                    and (sessions is None or day in sessions)]
        # Index symbol, index metadata, trusted price provider and daily sync record must all agree.
        # The CN stock universe is not proof of complete Shanghai + Shenzhen turnover.
        bars = conn.execute("""
            SELECT b.trade_date::VARCHAR, b.symbol, b.close, b.pre_close, b.source, s.updated_at
            FROM bars_daily b
            JOIN security_meta m ON m.market=b.market AND m.symbol=b.symbol AND upper(m.board_type)='INDEX'
            JOIN sync_log s ON s.market=b.market AND s.symbol=b.symbol AND s.freq='1d' AND s.source=b.source
            WHERE b.market='CN' AND b.symbol IN (SELECT unnest(?))
              AND b.source IN ('baostock','eastmoney','tencent_mirror','tushare')
              AND b.trade_date BETWEEN ? AND ? AND NOT b.is_suspended
              AND b.trade_date BETWEEN try_cast(s.min_date AS DATE) AND try_cast(s.max_date AS DATE)
            ORDER BY b.trade_date,b.symbol
        """, [list(INDICES.values()), query_start, end]).fetchall()
    closes = {(day, symbol, provider): close for day, symbol, close, _, provider, stamp in bars
              if day not in closed and number(close) and close > 0 and after_close(stamp, day)}
    closed_quotes = {}
    for day, symbol, close, _, provider, _ in bars:
        if day in closed or (sessions is not None and day not in sessions):
            closed_quotes.setdefault((symbol, provider, close), []).append(day)
    for day, symbol, close, prev, provider, stamp in bars:
        if day < start:
            continue
        if day not in calendar or not after_close(stamp, day):
            issues.append(f"{symbol} {day} 缺交易日或收盘后同步时点")
            continue
        origin = f"{path.name}#bars_daily[{symbol},{day}] {provider} "
        add(rows, day, "indexClose", symbol, "点", close, origin + "close", stamp)
        previous = expected_previous(day, sessions, closed)
        base = closes.get((previous, symbol, provider))
        if number(close) and close > 0 and base is not None:
            add(rows, day, "indexChangePct", symbol, "%", (close / base - 1) * 100,
                origin + f"(close/{previous}.close-1)*100", stamp)
            if number(prev) and prev > 0 and prev != base:
                if any(previous < d < day for d in closed_quotes.get((symbol, provider, prev), ())):
                    issues.append(f"{symbol} {day} pre_close 与中间休市报价相同，已排除该无日期基期")
                else:
                    add(rows, day, "indexChangePct", symbol, "%", (close / prev - 1) * 100,
                        origin + f"pre_close 与 {previous} 点位冲突", stamp)
    return rows, calendar, issues


def collect(db, packets, start, end, sessions=None):
    result = dict(observations=[], calendarDates=[], issues=[])
    closed = set()
    if db:
        try:
            rows, days, issues = database_observations(db, start, end, sessions, closed)
            result["observations"].extend(rows)
            result["calendarDates"] = days
            result["issues"].extend(issues)
        except Exception as exc:
            result["issues"].append(f"{db.name} 只读行情不可用：{exc}")
    if packets:
        if not packets.is_dir():
            result["issues"].append(f"行情包目录不可用：{packets}")
        for path in sorted(packets.glob("*_intraday_packet.json")):
            if start <= path.name[:10] <= end:
                try:
                    result["observations"].extend(packet_observations(path, start, end, sessions, closed))
                except (OSError, ValueError, TypeError, AttributeError) as exc:
                    result["issues"].append(f"{path.name} 不可用：{exc}")
    return result


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--db", type=Path, help="只读 market.duckdb；可用时点取该指数日线的最后同步时间")
    parser.add_argument("--packets", type=Path, help="已归档 market_packets 目录；可用时点取 fetchedAt")
    parser.add_argument("--start", required=True, type=date.fromisoformat)
    parser.add_argument("--end", required=True, type=date.fromisoformat)
    parser.add_argument("--sessions", help="交易所开放日，用逗号分隔，须含查询区间之前的一个交易日")
    args = parser.parse_args()
    if args.start > args.end or not (args.db or args.packets):
        parser.error("需要有序的日期区间和至少一个行情来源")
    previous_sessions = None
    if args.sessions is not None:
        try:
            days = [date.fromisoformat(value).isoformat() for value in args.sessions.split(",") if value]
        except ValueError:
            parser.error("--sessions 需为 ISO 日期")
        if days != sorted(set(days)):
            parser.error("--sessions 需有序且不重复")
        previous_sessions = dict(zip(days, [None, *days]))
    print(json.dumps(collect(args.db, args.packets, args.start.isoformat(), args.end.isoformat(), previous_sessions),
                     allow_nan=False))
