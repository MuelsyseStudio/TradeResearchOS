"""Immutable source observations and reviewed promotion into bars_daily."""
from contextlib import suppress
from math import isfinite
from numbers import Real
import pandas as pd

PRIORITY = {"official_exchange": 100, "baostock_raw": 95, "tushare_raw": 95,
            "ricequant_raw": 80, "ricequant_rqalpha_202611_raw": 80, "eastmoney_raw": 60,
            "tencent_mirror_raw": 60, "tencent_raw": 60, "tdx_daily_package": 20}
KEY = "symbol market trade_date source ingest_version".split()
FIELDS = "open high low close pre_close volume amount turnover_pct is_suspended".split()
SCHEMA = """
CREATE TABLE IF NOT EXISTS bars_daily_raw_staging (
 symbol VARCHAR, market VARCHAR, trade_date DATE, source VARCHAR, ingest_version VARCHAR,
 effective_at TIMESTAMPTZ NOT NULL, first_seen_at TIMESTAMPTZ DEFAULT now(),
 open DOUBLE, high DOUBLE, low DOUBLE, close DOUBLE, pre_close DOUBLE, volume DOUBLE, amount DOUBLE,
 turnover_pct DOUBLE, is_suspended BOOLEAN, quality_priority INTEGER, review_status VARCHAR,
 promoted_at TIMESTAMPTZ, PRIMARY KEY(symbol,market,trade_date,source,ingest_version));
"""


def stage_raw_daily_bars(store, rows):
    frame = pd.DataFrame(rows).copy()
    if frame.empty:
        return 0
    for name, default in dict(is_suspended=False, pre_close=None, turnover_pct=None).items():
        if name not in frame:
            frame[name] = default
    for name in ("volume", "amount"):
        if not frame[name].map(lambda x: isinstance(x, Real) and not isinstance(x, bool) and isfinite(x) and x >= 0).all():
            raise ValueError(f"Invalid raw {name}")
    if not frame.source.isin(PRIORITY).all() or frame[KEY].isna().any().any():
        raise ValueError("Missing staging key or unregistered source")
    frame["quality_priority"] = frame.source.map(PRIORITY)
    if "effective_at" not in frame:
        frame["effective_at"] = pd.Timestamp.now(tz="UTC")
    cols = ",".join(KEY + FIELDS + ["quality_priority", "effective_at"])
    store.conn.register("incoming_raw", frame)
    try:
        return len(store.conn.execute(f"INSERT INTO bars_daily_raw_staging ({cols}, review_status) "
                                      f"SELECT {cols}, 'staged' FROM incoming_raw ON CONFLICT DO NOTHING "
                                      "RETURNING symbol").fetchall())
    finally:
        store.conn.unregister("incoming_raw")


def revalidate_tdx_pre_close(store, symbol_markets):
    """Clear stale TDX-derived pre_close whenever the preceding formal bar's valid close disagrees."""
    pairs = sorted({(str(symbol), str(market)) for symbol, market in symbol_markets if symbol and market})
    if not pairs or not store.has_table("bars_daily"):
        return 0
    db = store.conn
    # Fast path for single-series writes (e.g., DuckDBStore.upsert_daily_bars) with no TDX rows.
    if len(pairs) == 1:
        symbol, market = pairs[0]
        has_tdx = db.execute(
            "SELECT 1 FROM bars_daily WHERE symbol=? AND market=? "
            "AND source='tdx_daily_package' AND pre_close IS NOT NULL LIMIT 1",
            [symbol, market],
        ).fetchone()
        if not has_tdx:
            return 0
    touched = pd.DataFrame(pairs, columns=["symbol", "market"])
    has_staging = store.has_table("bars_daily_raw_staging")
    staging_union = (
        " UNION SELECT symbol,market,trade_date FROM bars_daily_raw_staging "
        "WHERE source='tdx_daily_package' AND (symbol,market) IN (SELECT symbol,market FROM affected)"
        if has_staging
        else ""
    )
    db.register("_tdx_touched_series", touched)
    try:
        updated = db.execute(
            f"""WITH affected AS (
                    SELECT DISTINCT b.symbol,b.market FROM bars_daily b
                    JOIN _tdx_touched_series t USING(symbol,market)
                    WHERE b.source='tdx_daily_package' AND b.pre_close IS NOT NULL),
                dates AS (
                    SELECT symbol,market,trade_date FROM bars_daily
                    WHERE (symbol,market) IN (SELECT symbol,market FROM affected){staging_union}),
                previous AS (SELECT *,lag(trade_date) OVER (
                    PARTITION BY symbol,market ORDER BY trade_date) AS prior_day FROM dates)
                UPDATE bars_daily b SET pre_close=NULL FROM previous p
                LEFT JOIN bars_daily prior ON (prior.symbol,prior.market,prior.trade_date)=(p.symbol,p.market,p.prior_day)
                    AND isfinite(prior.open) AND isfinite(prior.high) AND isfinite(prior.low) AND isfinite(prior.close)
                    AND prior.low > 0 AND prior.low <= prior.high
                    AND prior.low <= least(prior.open,prior.close)
                    AND prior.high >= greatest(prior.open,prior.close)
                WHERE (b.symbol,b.market,b.trade_date)=(p.symbol,p.market,p.trade_date)
                    AND b.source='tdx_daily_package'
                    AND b.pre_close IS NOT NULL AND b.pre_close IS DISTINCT FROM prior.close
                RETURNING b.symbol"""
        ).fetchall()
        return len(updated)
    finally:
        with suppress(Exception):
            db.unregister("_tdx_touched_series")


def promote_raw_daily_bars(store, *, tolerance=1e-6, policy="only_fill_missing_or_reviewed"):
    if policy not in ("only_fill_missing_or_reviewed", "priority_idempotent") or tolerance < 0:
        raise ValueError("Invalid promotion policy")
    from .download_coverage import VALID_DAILY_OHLC
    counts = dict(promoted=0, pending_review=0, protected=0, skipped=0, ohlc_invalid=0)
    # Direct PRIORITY-based idempotent promotion without manual conflict quarantine.
    db = store.conn
    fields = "open high low close volume amount".split()
    diff = " OR ".join(f"(b.{f} IS NULL OR abs(b.{f}-s.{f}) > greatest(?,?*abs(b.{f})))" for f in fields)
    source_levels = pd.DataFrame(PRIORITY.items(), columns=["source", "priority"])
    with store.transaction():
        db.register("source_levels", source_levels)
        try:
            db.execute(f"""CREATE TEMP TABLE promotion_queue AS SELECT *,
                coalesce({VALID_DAILY_OHLC}, false) AS valid_ohlc,
                row_number() OVER (
                PARTITION BY symbol,trade_date ORDER BY quality_priority DESC,effective_at DESC,source,ingest_version DESC
                ) AS pass FROM bars_daily_raw_staging WHERE promoted_at IS NULL
                AND review_status IN ('staged','pending_review')""")
            passes = db.execute("SELECT max(pass) FROM promotion_queue").fetchall()[0][0] or 0
            for number in range(1, passes + 1):
                db.execute(f"""CREATE OR REPLACE TEMP TABLE promotion_round AS SELECT s.*,
                    b.source AS existing_source, CASE WHEN r.symbol IS NOT NULL THEN 'protected'
                    WHEN NOT s.valid_ohlc THEN 'ohlc_invalid'
                    WHEN b.symbol IS NULL OR s.quality_priority > coalesce(levels.priority, 100) THEN 'promoted'
                    WHEN s.quality_priority = coalesce(levels.priority, 100) AND ({diff}) THEN 'promoted'
                    ELSE 'skipped' END AS decision FROM promotion_queue s
                    LEFT JOIN bars_daily b ON (s.symbol,s.trade_date)=(b.symbol,b.trade_date)
                    LEFT JOIN meta_repaired_bars r ON (s.symbol,s.market,s.trade_date)=(r.symbol,r.market,r.trade_date)
                    LEFT JOIN source_levels levels ON b.source=levels.source
                    WHERE s.pass=?""",
                    [tolerance, tolerance] * len(fields) + [number])
                cols = ",".join(["symbol", "market", "trade_date", *FIELDS, "source"])
                db.execute(f"""INSERT INTO bars_daily ({cols}) SELECT {cols} FROM promotion_round WHERE decision='promoted'
                    ON CONFLICT(symbol,trade_date) DO UPDATE SET """ +
                           ",".join(f"{f}=excluded.{f}" for f in [*FIELDS, "source"]))
                db.execute("""INSERT INTO trade_calendar (market, trade_date, is_open, source)
                           SELECT DISTINCT market,trade_date,true,'bar_inferred' FROM promotion_round
                           WHERE decision='promoted' ON CONFLICT DO NOTHING""")
                join = " AND ".join(f"s.{k}=p.{k}" for k in KEY)
                db.execute(f"""UPDATE bars_daily_raw_staging s SET
                           review_status=CASE WHEN p.valid_ohlc THEN p.decision ELSE 'ohlc_invalid' END,
                           promoted_at=CASE WHEN p.decision='promoted' THEN now() END
                           FROM promotion_round p WHERE {join}""")
                for status, count in db.execute("SELECT decision,count(*) FROM promotion_round GROUP BY decision").fetchall():
                    counts[status] += count
            # TDX derives pre_close from the preceding record. Validate against the final winner
            # after all promotion passes, including existing TDX successors whose predecessor changed,
            # while retaining quarantined dates in the sequence.
            touched_pairs = db.execute(
                """SELECT DISTINCT q.symbol,q.market FROM promotion_queue q
                   JOIN bars_daily_raw_staging s USING(symbol,market,trade_date,source,ingest_version)
                   WHERE s.review_status='promoted'
                      OR (q.source='tdx_daily_package' AND s.review_status='ohlc_invalid')"""
            ).fetchall()
            revalidate_tdx_pre_close(store, touched_pairs)
            db.execute("""INSERT OR REPLACE INTO sync_log(symbol, freq, market, min_date, max_date, row_count, source, updated_at)
                       SELECT b.symbol,'1d',b.market,min(b.trade_date)::VARCHAR,max(b.trade_date)::VARCHAR,
                       count(*),arg_max(b.source,b.trade_date),now()::VARCHAR FROM bars_daily b
                       WHERE (b.symbol,b.market) IN (SELECT s.symbol,s.market FROM bars_daily_raw_staging s
                       JOIN promotion_queue q USING(symbol,market,trade_date,source,ingest_version)
                       WHERE s.review_status='promoted') GROUP BY b.symbol,b.market""")
            db.execute("DROP TABLE promotion_queue")
            db.execute("DROP TABLE IF EXISTS promotion_round")
        finally:
            db.unregister("source_levels")
    return counts
