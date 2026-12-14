"""Locally registered Chinese equity and core ETF universes."""

import re

CN_ORDINARY_EQUITY_PATTERN = r"(6[08][0-9]{4}[.]SH|[03]0[0-9]{4}[.]SZ)"
_CN_ORDINARY_EQUITY = re.compile(CN_ORDINARY_EQUITY_PATTERN)
_NON_EQUITY_BOARDS = ("ETF", "INDEX", "FUND", "BOND", "REIT", "B_SHARE")


def is_cn_ordinary_equity(symbol, board_type=None):
    """Accept Shanghai and Shenzhen ordinary shares, including legacy rows without board metadata."""
    return bool(_CN_ORDINARY_EQUITY.fullmatch(str(symbol or "").strip().upper())) and (
        str(board_type or "").strip().upper() not in _NON_EQUITY_BOARDS
    )


def cn_ordinary_equity_sql(symbol, board_type=None):
    """Build the matching SQL predicate for an internal symbol and optional board-type column."""
    predicate = f"regexp_full_match(upper({symbol}), '{CN_ORDINARY_EQUITY_PATTERN}')"
    if board_type:
        excluded = ", ".join(f"'{value}'" for value in _NON_EQUITY_BOARDS)
        predicate += f" AND upper(trim(coalesce({board_type}, ''))) NOT IN ({excluded})"
    return predicate


CN_ETFS = {
    "宽基": "510300.SH 510500.SH 510050.SH 512100.SH 159915.SZ 588000.SH",
    "黄金": "518880.SH", "国债": "511010.SH 511260.SH",
    "科技": "512480.SH 515000.SH", "医药": "512010.SH", "消费": "159928.SZ",
    "金融": "512800.SH 512880.SH", "能源": "159930.SZ",
}
CORE_ETF_SYMBOLS = [symbol for group in CN_ETFS.values() for symbol in group.split()]
_SECTORS = [sector for sector, group in CN_ETFS.items() for _ in group.split()]


def core_etf_catalog():
    """Expose the configured basket on read-only databases created before it was registered."""
    sql = """SELECT 'cn_etf' AS universe_id, e.symbol, 'CN' AS market,
                    coalesce(m.name, u.name, e.symbol) AS name, coalesce(u.industry, e.sector) AS industry,
                    coalesce(u.sector, e.sector) AS sector, coalesce(u.list_date, m.list_date) AS list_date,
                    coalesce(u.delist_date, m.delist_date) AS delist_date, u.weight, u.updated_at
             FROM (SELECT unnest(?::VARCHAR[]) AS symbol, unnest(?::VARCHAR[]) AS sector) e
             LEFT JOIN universe_members u ON u.universe_id='cn_etf' AND u.market='CN' AND u.symbol=e.symbol
             LEFT JOIN security_meta m ON m.market='CN' AND m.symbol=e.symbol"""
    return sql, [CORE_ETF_SYMBOLS, _SECTORS]


def universe_catalog(store, universe_id=None, market=None):
    if (not getattr(store, "scope", None) and universe_id in (None, "cn_etf")
            and market in (None, "CN") and store.has_table("security_meta")):
        etfs, params = core_etf_catalog()
        return "(SELECT * FROM universe_members WHERE universe_id <> 'cn_etf' UNION ALL BY NAME " + etfs + ")", params
    return "universe_members", []


def listed_periods(conn, universe, frozen_symbols=None):
    """Half-open listing intervals. The published delisting date is inclusive."""
    if universe == "cn_all":
        candidates = f"""SELECT symbol, list_date, delist_date FROM universe_members
            WHERE universe_id='cn_all' AND market='CN'
            AND {cn_ordinary_equity_sql("symbol")}"""
        params = []
    elif frozen_symbols is not None:
        candidates = """SELECT e.symbol, u.list_date, u.delist_date FROM unnest(?::VARCHAR[]) e(symbol)
                        LEFT JOIN universe_members u ON u.universe_id='cn_etf' AND u.symbol=e.symbol"""
        params = [list(frozen_symbols)]
    else:
        candidates, params = core_etf_catalog()
    return conn.execute(f"""
        WITH registered AS ({candidates})
        SELECT r.symbol, coalesce(r.list_date, m.list_date, DATE '0001-01-01')::VARCHAR,
               (coalesce(r.delist_date, m.delist_date) + 1)::VARCHAR
        FROM registered r LEFT JOIN security_meta m ON m.symbol=r.symbol AND m.market='CN'
        ORDER BY r.symbol""", params).fetchall()


def seed_core_etf_members(conn):
    """Repair old databases from the configured ETF basket without a network download."""
    catalog, params = core_etf_catalog()
    conn.execute(f"""
        INSERT INTO universe_members BY NAME
        SELECT e.* REPLACE (current_timestamp::VARCHAR AS updated_at) FROM ({catalog}) e
        WHERE NOT EXISTS (SELECT 1 FROM universe_members u
                          WHERE u.universe_id='cn_etf' AND u.symbol=e.symbol)
        ON CONFLICT DO NOTHING""", params)
