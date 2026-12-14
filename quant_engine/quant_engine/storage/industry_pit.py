"""Exclusive-end historical industry membership intervals."""
from collections import defaultdict

import numpy as np
import pandas as pd

SCHEMA = """
CREATE TABLE IF NOT EXISTS industry_membership_history (
 symbol VARCHAR, taxonomy VARCHAR, level INTEGER, industry_code VARCHAR NOT NULL, industry_name VARCHAR,
 valid_from DATE, valid_to DATE, source VARCHAR, ingest_version VARCHAR, updated_at TIMESTAMP DEFAULT now(),
 PRIMARY KEY(symbol,taxonomy,level,valid_from), CHECK(valid_to IS NULL OR valid_to > valid_from));
"""


def upsert_industry_membership_intervals(store, rows):
    fields = "symbol taxonomy level industry_code industry_name valid_from valid_to source ingest_version".split()
    frame = pd.DataFrame(rows).reindex(columns=fields)
    with store.transaction():
        store.conn.register("incoming_industry", frame)
        try:
            cols = ",".join(fields)
            store.conn.execute(f"INSERT OR REPLACE INTO industry_membership_history ({cols}) SELECT {cols} FROM incoming_industry")
            overlap = store.conn.execute("""
                SELECT symbol FROM (SELECT *, lead(valid_from) OVER
                (PARTITION BY symbol,taxonomy,level ORDER BY valid_from) AS next_start
                FROM industry_membership_history) WHERE next_start IS NOT NULL
                AND (valid_to IS NULL OR valid_to > next_start) LIMIT 1""").fetchall()
            if overlap:
                raise ValueError(f"Overlapping industry membership: {overlap[0][0]}")
        finally:
            store.conn.unregister("incoming_industry")


def query_industry_membership_pit(store, symbols, as_of_date, taxonomy="sw", level=1):
    if not store.has_table("industry_membership_history"):
        return []
    return store.conn.execute("SELECT * REPLACE(NULL::DATE AS valid_to) FROM industry_membership_history WHERE symbol IN (SELECT unnest(?::VARCHAR[])) "
                              "AND taxonomy=? AND level=? AND valid_from<=? AND (valid_to IS NULL OR valid_to>?) "
                              "ORDER BY symbol", [symbols,taxonomy,level,as_of_date,as_of_date]).fetchdf().to_dict("records")


def query_industry_membership_intervals(store, symbols, *, end_date=None, taxonomy="sw", level=1):
    if not symbols or store is None or store.missing or not store.has_table("industry_membership_history"):
        return []
    cutoff = str(end_date)[:10] if end_date else None
    cursor = store.conn.execute("""
        SELECT * REPLACE(valid_from::VARCHAR AS valid_from,
            (CASE WHEN valid_to > ?::DATE THEN NULL ELSE valid_to END)::VARCHAR AS valid_to)
        FROM industry_membership_history WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
            AND taxonomy=? AND level=? AND (?::DATE IS NULL OR valid_from<=?::DATE)
        ORDER BY symbol, valid_from""", [cutoff, list(symbols), taxonomy, level, cutoff, cutoff])
    fields = [desc[0] for desc in cursor.description]
    return [dict(zip(fields, row)) for row in cursor.fetchall()]


def industry_label(row):
    name = (row["industry_name"] or "").strip()
    return name if name and name.upper() != "UNKNOWN" else row["industry_code"]


def resolve_pit_industry_matrix(store, dates, symbols, *, taxonomy="sw", level=1):
    matrix = np.full((len(dates), len(symbols)), None, dtype=object)
    if len(dates) and store is not None:
        days = np.array([str(day)[:10] for day in dates])
        order = np.argsort(days, kind="stable")
        sorted_days = days[order]
        cols = {symbol: j for j, symbol in enumerate(symbols)}
        for row in store.query_industry_membership_history(symbols, end_date=sorted_days[-1].item(),
                                                            taxonomy=taxonomy, level=level):
            start = sorted_days.searchsorted(row["valid_from"])
            stop = sorted_days.searchsorted(row["valid_to"]) if row["valid_to"] else len(days)
            matrix[order[start:stop], cols[row["symbol"]]] = industry_label(row)
    return matrix, pd.notna(matrix)


def industry_intervals_to_timeline(intervals, fallback_timeline=None, fallback_meta=None):
    result = dict(fallback_timeline or {})
    events = defaultdict(dict)
    for row in intervals:
        changes = events[row["symbol"]]
        if row["valid_to"]:
            changes.setdefault(row["valid_to"], None)
        label = industry_label(row)
        changes[row["valid_from"]] = {"sector": label, "industry": label}
    for symbol, changes in events.items():
        fallback = dict(result.get(symbol, ()))
        latest = (fallback_meta or {}).get(symbol, {})
        underlying = {k: v for k, v in latest.items() if k in ("industry", "sector") and isinstance(v, str)}
        effective = []
        pit = None
        for day in sorted(fallback.keys() | changes.keys()):
            underlying = fallback.get(day, underlying)
            pit = changes.get(day, pit)
            labels = pit or underlying
            if not effective or effective[-1][1] != labels:
                effective.append((day, labels))
        result[symbol] = effective
    return result


def industry_coverage(covered, sessions, symbols, pool, start, end, taxonomy, level):
    rows = [i for i, day in enumerate(sessions) if start <= day[:10] <= end]
    cols = [j for j, symbol in enumerate(symbols) if symbol in pool]
    sample = covered[np.ix_(rows or list(range(len(sessions))), cols)]
    missing = [symbols[j] for j, gap in zip(cols, (~sample).any(axis=0)) if gap]
    count = int(sample.sum())
    return dict(taxonomy=taxonomy, level=level, totalCells=sample.size, pitCoveredCells=count,
                fallbackCells=sample.size - count, pitCoverageRatio=round(count / sample.size, 6) if sample.size else 0.0,
                pitCoveredSymbols=int(sample.any(axis=0).sum()), fallbackSymbols=missing,
                fallbackSymbolCount=len(missing), totalPoolSymbols=len(cols), hasFallback=count == 0 or count < sample.size)


def industry_mode(coverage):
    if not coverage["pitCoveredCells"]:
        return "static_fallback"
    return "pit_partial_with_static_fallback" if coverage["hasFallback"] else "pit_full"
