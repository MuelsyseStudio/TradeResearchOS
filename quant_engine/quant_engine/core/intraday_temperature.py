"""Read-only, pre-session inputs for the live A-share breadth and turnover scores."""

from __future__ import annotations

import argparse
from bisect import bisect_left, bisect_right
from datetime import date, datetime, timedelta, timezone
import json
from pathlib import Path
import re

import duckdb
import numpy as np
import pandas as pd

from . import breadth_temperature as breadth

CLOSURES = Path(__file__).resolve().parents[3] / "server" / "cn-session-closures.json"
CN_STOCK = re.compile(r"(?:60\d{4}|68[89]\d{3})\.SH|(?:00\d{4}|30\d{4})\.SZ")
CN_TZ = timezone(timedelta(hours=8))
INDEX_POOLS = ("sh", "hs300", "zz500", "zz1000", "cyb", "kc50")
HISTORICAL_SNAPSHOT_POOLS = frozenset({"hs300", "zz500"})


def _sessions(conn, target):
    """Require evidence for each weekday. Never step over an unknown previous session."""
    begin = target - timedelta(days=385)
    db_days = dict(conn.execute(
        "SELECT trade_date, is_open FROM trade_calendar WHERE market='CN' AND trade_date BETWEEN ? AND ?",
        [begin, target],
    ).fetchall()) if breadth._has_table(conn, "trade_calendar") else {}
    closures = {int(y): set(s.split()) for y, s in json.loads(CLOSURES.read_text("utf-8")).items()}

    def status(day):
        if day.weekday() >= 5:
            return False
        if day.year in closures:
            return day.strftime("%m-%d") not in closures[day.year]
        return db_days.get(day)

    trading = status(target)
    prior = []
    day = target - timedelta(days=1)
    while day >= begin and len(prior) < 200:
        opened = status(day)
        if opened is None:
            break
        if opened:
            prior.append(day.isoformat())
        day -= timedelta(days=1)
    return trading, prior[::-1]


def _stamp_date(value):
    try:
        stamp = datetime.fromisoformat(str(value))
        return stamp.astimezone(CN_TZ).date().isoformat() if stamp.tzinfo else None
    except (TypeError, ValueError):
        return None


def _validate_index_roster(pool_id, raw_members):
    """Return (a_share_members, expected_count) if roster passes integrity gate, else None."""
    clean_raw = {str(s).strip() for s in raw_members if s and str(s).strip().upper() not in breadth.EXCLUDED_INDEX_CODES}
    a_shares = {s for s in clean_raw if CN_STOCK.fullmatch(s)}
    expected = breadth.EXPECTED_COUNTS.get(pool_id, 0)
    if expected > 0:
        if len(clean_raw) != expected or len(a_shares) != expected:
            return None
        return a_shares, expected
    min_roster = breadth.MIN_ROSTER_COUNTS.get(pool_id, 0)
    if not clean_raw or len(clean_raw) < min_roster:
        return None
    if len(a_shares) < min_roster or len(a_shares) < breadth.MIN_COVERAGE_RATIO * len(clean_raw):
        return None
    return a_shares, len(clean_raw)


def _index_rosters(conn, pool_id, day, relevant_dates):
    """Use dated snapshots for replay. Future undated rosters are never projected backwards."""
    _, _, _, timeline = breadth._resolve_pool_snapshots(conn, pool_id, pool_id, day)
    by_date = dict(timeline)
    candidates = breadth.POOL_UNIVERSE_CANDIDATES.get(pool_id, (pool_id,))
    if breadth._has_table(conn, "universe_members"):
        for uid in candidates:
            rows = conn.execute(
                "SELECT symbol, updated_at FROM universe_members WHERE lower(universe_id) = lower(?)",
                [uid],
            ).fetchall()
            if not rows:
                continue
            dates = {_stamp_date(stamp) for _, stamp in rows}
            raw_syms = {str(s).strip() for s, _ in rows if s}
            if len(dates) == 1 and None not in dates and _validate_index_roster(pool_id, raw_syms) is not None:
                acquired = dates.pop()
                if acquired < day:
                    # Weekday snapshots in this table lack a time of first availability.
                    # A wall-clock acquisition establishes membership from the next day onward.
                    effective = (date.fromisoformat(acquired) + timedelta(days=1)).isoformat()
                    by_date.setdefault(effective, raw_syms)
            break
    if breadth._has_table(conn, "backfill_snapshot_warning_days"):
        placeholders = ",".join("?" for _ in candidates)
        warnings = {str(row[0]) for row in conn.execute(
            f"SELECT trade_date FROM backfill_snapshot_warning_days "
            f"WHERE lower(universe_id) IN ({placeholders}) AND trade_date BETWEEN ? AND ?",
            [*(c.lower() for c in candidates), relevant_dates[0], day],
        ).fetchall()}
    else:
        warnings = set()
    snapshot_dates = sorted(sd for sd in by_date if sd <= day)
    if not snapshot_dates:
        return {}, {}, None
    day_idx = bisect_right(snapshot_dates, day) - 1
    if day_idx < 0 or day in warnings:
        return {}, {}, None
    if _validate_index_roster(pool_id, by_date[snapshot_dates[day_idx]]) is None:
        return {}, {}, None
    rosters, expected_by_date, roster_date = {}, {}, None
    allow_warmup_fallback = pool_id not in HISTORICAL_SNAPSHOT_POOLS
    for date_string in relevant_dates:
        if date_string in warnings:
            continue
        idx = bisect_right(snapshot_dates, date_string) - 1
        if idx < 0:
            if not allow_warmup_fallback:
                continue
            idx = 0
        effective = snapshot_dates[idx]
        validated = _validate_index_roster(pool_id, by_date[effective])
        if validated is None:
            continue
        members, expected_count = validated
        rosters[date_string] = members
        expected_by_date[date_string] = expected_count
        if date_string == day:
            roster_date = effective
    return rosters, expected_by_date, roster_date


def _rosters(conn, day, relevant_dates):
    candidates, _, traceable = breadth._resolve_pool_symbols(conn, "cn_all", "cn_all", as_of_date=day)
    candidates = [s for s in candidates if CN_STOCK.fullmatch(s)]
    lifecycle, pit = breadth._load_cn_all_lifecycle(conn, candidates, as_of_date=day)
    # Historical eligibility comes from listings/delistings, including delisted securities.
    pools = {}
    if traceable and pit and len(candidates) >= breadth.MIN_COVERAGE_RATIO * breadth.EXPECTED_COUNTS["cn_all"]:
        cn = {d: {s for s, (start, end) in lifecycle.items() if start and start <= d and (not end or end >= d)}
              for d in relevant_dates}
        if cn[day]:
            pools["cn_all"] = (cn, {d: len(m) for d, m in cn.items()}, None)
    for pool_id in INDEX_POOLS:
        rosters, expected_by_date, stamp = _index_rosters(conn, pool_id, day, relevant_dates)
        if day in rosters:
            pools[pool_id] = (rosters, expected_by_date, stamp)
    return pools, lifecycle


def _panel(conn, sessions, symbols, lifecycle, *, fabric=None):
    # Raw closes for price-reference reconciliation and adjusted closes for signals have
    # distinct roles. Unknown/pre-adjusted source prices cannot serve as a raw prior close.
    shape = (len(sessions), len(symbols))
    if fabric is not None and sessions and symbols and fabric.covers_range(sessions[0], sessions[-1]):
        sliced = fabric.slice_breadth_panel(symbols, sessions[0], sessions[-1])
        sub_dates = sliced["dates"]
        prices = np.full(shape, np.nan, dtype=np.float64)
        raw_prices = np.full(shape, np.nan, dtype=np.float64)
        amount = np.full(shape, np.nan, dtype=np.float64)
        if sub_dates:
            r_map = pd.Index(sessions).get_indexer(sub_dates)
            valid_r = r_map >= 0
            if np.any(valid_r):
                dst_r = r_map[valid_r]
                src_r = np.flatnonzero(valid_r)
                raw_c = sliced["raw_close"][src_r]
                hfq_c = sliced["hfq_close"][src_r]
                amt_c = sliced["amount"][src_r]
                susp_c = sliced["is_suspended"][src_r]
                raw_src = sliced["is_raw_hfq"][src_r]

                lc_mask = np.ones((len(src_r), len(symbols)), dtype=bool)
                sub_valid_dates = [sub_dates[int(k)] for k in src_r]
                for j, sym in enumerate(symbols):
                    ld, dd = lifecycle.get(sym, (None, None))
                    if ld:
                        lo = bisect_left(sub_valid_dates, ld)
                        if lo > 0:
                            lc_mask[:lo, j] = False
                    if dd:
                        hi = bisect_right(sub_valid_dates, dd)
                        if hi < len(sub_valid_dates):
                            lc_mask[hi:, j] = False

                has_bar = np.isfinite(raw_c) | np.isfinite(amt_c) | susp_c
                active = ~susp_c
                good = lc_mask & active & np.isfinite(raw_c) & (raw_c > 0.0) & raw_src
                raw_prices[dst_r] = np.where(good, raw_c, np.nan)
                calibrated = good & np.isfinite(hfq_c) & (hfq_c > 0.0)
                prices[dst_r] = np.where(calibrated, hfq_c, np.nan)
                traded = lc_mask & has_bar & active & np.isfinite(amt_c) & (amt_c > 0.0)
                stopped = lc_mask & has_bar & susp_c
                amount[dst_r] = np.where(traded, amt_c, np.where(stopped, 0.0, np.nan))
        return prices, raw_prices[-1], amount

    factors = breadth._has_table(conn, "adjust_factors")
    factor_table = ("(SELECT symbol, trade_date, hfq_factor FROM adjust_factors "
                    "WHERE isfinite(hfq_factor) AND hfq_factor>0 AND trade_date<=?)" if factors else
                    "(SELECT null::VARCHAR symbol, null::DATE trade_date, null::DOUBLE hfq_factor WHERE FALSE)")
    params = [symbols, sessions[0], sessions[-1]] + ([sessions[-1]] if factors else [])
    frame = conn.execute(f"""
        WITH stock_bars AS (
            SELECT symbol, trade_date, close, amount, is_suspended, source
            FROM bars_daily WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
            AND trade_date BETWEEN ? AND ? AND market='CN'
        )
        SELECT b.symbol, b.trade_date::VARCHAR AS day, b.close, b.amount, b.is_suspended,
               b.source, f.hfq_factor
        FROM stock_bars b ASOF LEFT JOIN {factor_table} f
        ON b.symbol=f.symbol AND b.trade_date>=f.trade_date
        """, params).fetchdf()
    shape = (len(sessions), len(symbols))
    prices, raw_prices, amount = (np.full(shape, np.nan) for _ in range(3))
    r = pd.Index(sessions).get_indexer(frame.day)
    c = pd.Index(symbols).get_indexer(frame.symbol)
    active = ~frame.is_suspended.fillna(False).to_numpy(dtype=bool)
    valid_date = r >= 0
    # A stock has no market observation outside its listing interval.
    bounds = [lifecycle.get(sym, (None, None)) for sym in symbols]
    if len(frame):
        col_start = np.array([start or "0000-00-00" for start, _ in bounds])
        col_end = np.array([end or "9999-12-31" for _, end in bounds])
        day_array = frame.day.to_numpy(dtype=str)
        valid_date &= (day_array >= col_start[c]) & (day_array <= col_end[c])
    close = frame.close.to_numpy(dtype=float, na_value=np.nan)
    cash = frame.amount.to_numpy(dtype=float, na_value=np.nan)
    hfq = frame.hfq_factor.to_numpy(dtype=float, na_value=np.nan)
    raw = frame.source.isin(breadth.RAW_HFQ_SOURCES).to_numpy()
    good = valid_date & active & np.isfinite(close) & (close > 0) & raw
    raw_prices[r[good], c[good]] = close[good]
    calibrated = good & np.isfinite(hfq) & (hfq > 0)
    prices[r[calibrated], c[calibrated]] = close[calibrated] * hfq[calibrated]
    traded = valid_date & active & np.isfinite(cash) & (cash > 0)
    amount[r[traded], c[traded]] = cash[traded]
    stopped = valid_date & ~active
    amount[r[stopped], c[stopped]] = 0
    return prices, raw_prices[-1], amount


def _finite(value):
    return float(value) if np.isfinite(value) else None


def _sum_window(values, n):
    return values[-n:].sum(axis=0) if len(values) >= n else np.full(values.shape[1], np.nan)


def _daily_flow(current, prior, amounts, members, denominator):
    ready = members & np.isfinite(current) & np.isfinite(prior) & np.isfinite(amounts) & (amounts > 0)
    if denominator <= 0 or ready.sum() < breadth.MIN_COVERAGE_RATIO * denominator:
        return None
    now, before, cash = current[ready], prior[ready], amounts[ready]
    return float(np.sum(cash * ((now > before) + 0.5 * (now == before))) / cash.sum() * 100)


def _pool_summary(dates, prices, amount, symbols, members, expected_by_date, stamp, target):
    col = {s: i for i, s in enumerate(symbols)}
    flows = []
    member_mask = np.zeros(len(symbols), dtype=bool)
    last_denom = 0
    for idx in range(-5, 0):
        day_key = dates[idx]
        eligible = members.get(day_key, set())
        denom = expected_by_date.get(day_key, len(eligible))
        member_mask.fill(False)
        if eligible:
            member_mask[[col[s] for s in eligible]] = True
        flows.append(_daily_flow(prices[idx], prices[idx - 1], amount[idx], member_mask, denom))
        last_denom = denom
    # The last mask belongs to t-1. Both MA shares require the same continuous history.
    ma50, ma200 = _sum_window(prices, 50) / 50, _sum_window(prices, 200) / 200
    ready = member_mask & np.isfinite(ma50) & np.isfinite(ma200)
    n = ready.sum()
    b = f = None
    if n and last_denom > 0 and n >= breadth.MIN_COVERAGE_RATIO * last_denom:
        above50 = np.count_nonzero(prices[-1, ready] > ma50[ready])
        above200 = np.count_nonzero(prices[-1, ready] > ma200[ready])
        b = round(float((0.6 * above50 + 0.4 * above200) * 100 / n), 2)
    if all(v is not None for v in flows):
        f = round(sum(flows) / 5, 2)
    target_members = sorted(members[target])
    target_expected = expected_by_date.get(target, len(target_members))
    summary = {
        "members": target_members,
        "historyFlow": flows[-4:],
        "rosterDate": stamp,
        "previous": {"date": dates[-1], "b": b, "f": f},
    }
    if target_expected != len(target_members):
        summary["expectedCount"] = int(target_expected)
    return summary


def build_baseline(data_dir, day):
    day = date.fromisoformat(day).isoformat()
    out = {"ok": False, "day": day, "previousDate": None, "isTradingDay": None, "pools": {}, "stocks": {}}
    path = breadth._resolve_existing_db_file(data_dir)
    if path is None:
        return {**out, "reason": "missing_database"}
    # Acquire immutable MarketFabric snapshot BEFORE entering DB read lock (zero lock nesting!)
    fabric = breadth._get_optional_fabric(path, "CN")
    from ..storage.db_lock import acquire_db_lock
    with acquire_db_lock(path, "read"), duckdb.connect(str(path), read_only=True) as conn:
        trading, sessions = _sessions(conn, date.fromisoformat(day))
        out.update(isTradingDay=trading, previousDate=sessions[-1] if sessions else None)
        if trading is not True:
            return {**out, "reason": "closed_session" if trading is False else "unknown_session"}
        if len(sessions) < 6:
            return {**out, "reason": "unknown_previous_sessions"}
        pools, lifecycle = _rosters(conn, day, [*sessions[-5:], day])
        if not pools:
            return {**out, "reason": "missing_rosters"}
        symbols = sorted(set().union(*(s for members, _, _ in pools.values() for s in members.values())))
        prices, raw_last, amount = _panel(conn, sessions, symbols, lifecycle, fabric=fabric)
    if not np.isfinite(prices[-1]).any():
        return {**out, "reason": "missing_previous_bars"}
    sums49, sums199, amount20 = _sum_window(prices, 49), _sum_window(prices, 199), _sum_window(amount, 20) / 20
    today_members = set().union(*(members[day] for members, _, _ in pools.values()))
    out["stocks"] = {
        sym: {"prevAdjusted": _finite(prices[-1, i]), "prevRaw": _finite(raw_last[i]),
              "sum49": _finite(sums49[i]), "sum199": _finite(sums199[i]), "amount20": _finite(amount20[i])}
        for i, sym in enumerate(symbols) if sym in today_members
    }
    out["pools"] = {pool: _pool_summary(sessions, prices, amount, symbols, members, expected_by_date, stamp, day)
                    for pool, (members, expected_by_date, stamp) in pools.items()}
    out["ok"] = True
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data-dir", required=True)
    parser.add_argument("--day", required=True)
    args = parser.parse_args()
    try:
        data = build_baseline(args.data_dir, args.day)
    except (ValueError, OverflowError, duckdb.Error, OSError) as exc:
        data = {"ok": False, "day": args.day, "previousDate": None, "isTradingDay": None,
                "pools": {}, "stocks": {}, "reason": type(exc).__name__}
    print(json.dumps(data, ensure_ascii=False, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
