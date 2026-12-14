"""Read complete index constituent interval files and dated local rosters."""
from __future__ import annotations

import csv
from datetime import date
from pathlib import Path

from ...protocol import normalize_symbol
from .universe_sync import UNIVERSE_MARKETS

INDEX_UNIVERSES = {
    "cn_hs300", "cn_zz500", "cn_zz1000", "cn_sh", "cn_cyb", "cn_kc50",
    "us_sp500", "us_ndx100", "us_dji", "us_sox", "us_iwm",
    "hk_hsi", "hk_hstech", "hk_hscei",
}


def import_constituent_history(store, universe, file_path, source):
    if universe not in INDEX_UNIVERSES or not source.strip():
        raise ValueError("请指定支持的指数池和来源")
    market = UNIVERSE_MARKETS[universe]
    rows = []
    with Path(file_path).open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not {"symbol", "valid_from", "valid_to"}.issubset(reader.fieldnames or ()):
            raise ValueError("CSV 需要 symbol,valid_from,valid_to 三列")
        for row in reader:
            symbol, actual_market = normalize_symbol(row["symbol"], market)
            start = date.fromisoformat(row["valid_from"].strip())
            stop = date.fromisoformat(row["valid_to"].strip()) if row["valid_to"].strip() else None
            if actual_market != market or (stop and stop <= start):
                raise ValueError(f"第 {reader.line_num} 行市场或生效区间无效")
            rows.append((symbol, start, stop))
    if not rows:
        raise ValueError("成分区间文件为空")
    rows.sort(key=lambda r: (r[0], r[1]))
    for (prior, _, prior_end), (symbol, start, _) in zip(rows, rows[1:]):
        if prior == symbol and (prior_end is None or prior_end > start):
            raise ValueError(f"{symbol} 有重叠的成分区间")
    store.replace_constituent_intervals(universe, market, rows, source.strip())
    return {"universeId": universe, "market": market, "intervalCount": len(rows), "source": source.strip()}


def constituent_periods(store, universe, market, start, end):
    """Use explicit membership first; extend each complete observed roster until the next snapshot."""
    if universe not in INDEX_UNIVERSES:
        return [], None
    if store.has_table("universe_member_intervals"):
        rows = store.conn.execute("""
            SELECT symbol, valid_from::VARCHAR, valid_to::VARCHAR FROM universe_member_intervals
            WHERE universe_id=? AND market=? ORDER BY valid_from, symbol
        """, [universe, market]).fetchall()
        if rows:
            return rows, "historical_intervals"
    if not store.has_table("universe_member_snapshots"):
        return [], None
    rows = store.conn.execute("""
        WITH dates AS (
            SELECT DISTINCT snapshot_date FROM universe_member_snapshots
            WHERE universe_id=? AND market=? AND snapshot_date<=?
        ), periods AS (
            SELECT snapshot_date, lead(snapshot_date) OVER (ORDER BY snapshot_date) AS next_date FROM dates
        )
        SELECT s.symbol, p.snapshot_date::VARCHAR, p.next_date::VARCHAR
        FROM periods p JOIN universe_member_snapshots s ON s.snapshot_date=p.snapshot_date
        WHERE s.universe_id=? AND s.market=? AND (p.next_date IS NULL OR p.next_date>?)
        ORDER BY p.snapshot_date, s.symbol
    """, [universe, market, end, universe, market, start]).fetchall()
    return rows, "dated_snapshots" if rows else None
