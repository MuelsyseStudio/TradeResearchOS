"""Pooled BaoStock importer with raw daily bars and sparse corporate actions."""

from __future__ import annotations

from bisect import bisect_left
import contextlib
import io
import socket
import time
import zlib
from datetime import date, datetime, timedelta
from decimal import ROUND_HALF_UP, Decimal
from typing import Any

import pandas as pd
import numpy as np

from ...protocol import canonical_to_baostock, infer_cn_board_type
from ..calendar import build_default_meta, equity_calendar
from ..duckdb_store import DuckDBStore, PRE_ADJUSTED_CN_SOURCES

CN_INDEX_CODES = {"000001.SH", "000300.SH", "000688.SH", "000905.SH", "000852.SH", "399001.SZ", "399006.SZ", "899050.BJ"}
MINUTE_FREQUENCIES = {"5m": "5", "15m": "15", "30m": "30", "60m": "60"}
_BAOSTOCK_SOCKET_PATCHED = False

# Statutory CN registration-system IPO no-price-limit rules (effective list_date, trading-day count):
# - STAR / STAR_CDR (688*/689*): first 5 trading days since launch (2019-07-22)
# - CHINEXT (300*/301*): first 5 trading days since ChiNext registration reform (2020-08-24)
# - MAIN / SME / ST (60*/00*): first 5 trading days since full registration reform (2023-04-10)
# - BSE (43*/83*/87*/92*): first 1 trading day (NEEQ Select Layer 2020-07-27 / BSE launch 2021-11-15)
# Aligned with security_meta.list_date and daily.sql open-session counting (never calendar-day estimation).
CN_IPO_NO_LIMIT_RULES: dict[str, tuple[str, int]] = {
    "STAR": ("2019-07-22", 5),
    "STAR_CDR": ("2019-07-22", 5),
    "CHINEXT": ("2020-08-24", 5),
    "BSE": ("2020-07-27", 1),
    "MAIN": ("2023-04-10", 5),
    "SME": ("2023-04-10", 5),
    "ST": ("2023-04-10", 5),
}


def patch_baostock_socket(timeout_sec: float = 18.0) -> None:
    """Fix BaoStock's infinite recv() spin on server-side EOF and enforce a socket timeout."""
    global _BAOSTOCK_SOCKET_PATCHED
    socket.setdefaulttimeout(timeout_sec)
    if _BAOSTOCK_SOCKET_PATCHED:
        return
    try:
        import baostock.common.contants as cons
        import baostock.common.context as bs_context
        import baostock.util.socketutil as bs_sock

        def _safe_send_msg(msg: str):
            if not hasattr(bs_context, "default_socket"):
                return None
            default_socket = getattr(bs_context, "default_socket")
            if default_socket is None:
                return None
            default_socket.settimeout(timeout_sec)
            payload = (msg + "\n").encode("utf-8")
            default_socket.sendall(payload)
            receive = bytearray()
            while True:
                recv = default_socket.recv(8192)
                if not recv:
                    raise ConnectionResetError("BaoStock server closed connection (EOF)")
                receive.extend(recv)
                if len(receive) >= 13 and receive[-13:] == b"<![CDATA[]]>\n":
                    break
            raw = bytes(receive)
            head_bytes = raw[0 : cons.MESSAGE_HEADER_LENGTH]
            head_str = head_bytes.decode("utf-8")
            head_arr = head_str.split(cons.MESSAGE_SPLIT)
            if len(head_arr) > 2 and head_arr[1] in cons.COMPRESSED_MESSAGE_TYPE_TUPLE:
                head_inner_length = int(head_arr[2])
                body_str = zlib.decompress(
                    raw[cons.MESSAGE_HEADER_LENGTH : cons.MESSAGE_HEADER_LENGTH + head_inner_length]
                ).decode("utf-8")
                return head_str + body_str
            return raw.decode("utf-8")

        bs_sock.send_msg = _safe_send_msg
        _BAOSTOCK_SOCKET_PATCHED = True
    except Exception:
        pass


def _normalize_iso_date(value: Any) -> str | None:
    """Normalize a date-like value into an ISO YYYY-MM-DD string, or None when empty/invalid."""
    if value is None:
        return None
    if isinstance(value, str):
        s = value.strip()
        if not s:
            return None
        if len(s) == 8 and s.isdigit():
            try:
                return date(int(s[:4]), int(s[4:6]), int(s[6:8])).isoformat()
            except ValueError:
                return None
        if len(s) >= 10 and s[4] == "-" and s[7] == "-":
            head = s[:10]
            try:
                date.fromisoformat(head)
                return head
            except ValueError:
                return None
        try:
            ts = pd.Timestamp(s)
            return None if pd.isna(ts) else ts.date().isoformat()
        except Exception:
            return None
    if isinstance(value, float) and np.isnan(value):
        return None
    if value is pd.NaT or value is pd.NA:
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, np.datetime64):
        if np.isnat(value):
            return None
        return str(value)[:10]
    try:
        if pd.isna(value):
            return None
    except Exception:
        pass
    try:
        ts = pd.Timestamp(value)
        return None if pd.isna(ts) else ts.date().isoformat()
    except Exception:
        return None


def _cn_closures_by_year() -> dict[int, set[str]]:
    try:
        closures, _, _ = equity_calendar("CN")
        return closures
    except Exception:
        return {}


def _generate_cn_open_dates(
    start_str: str,
    *,
    end_str: str | None = None,
    max_count: int | None = None,
    observed: set[str] | None = None,
    extra_closed: set[str] | None = None,
) -> list[str]:
    """Enumerate CN open trading dates from `start_str`, skipping weekends and known holiday closures."""
    start_dt = date.fromisoformat(start_str)
    if end_str is not None:
        end_dt = date.fromisoformat(end_str)
        if end_dt < start_dt:
            return []
    elif max_count is not None:
        end_dt = start_dt + timedelta(days=max_count * 10 + 45)
    else:
        return []

    closures = _cn_closures_by_year()
    out: list[str] = []
    cur = start_dt
    while cur <= end_dt:
        iso = cur.isoformat()
        if not (extra_closed and iso in extra_closed):
            if observed and iso in observed:
                out.append(iso)
            elif cur.weekday() < 5:
                year_closures = closures.get(cur.year)
                if year_closures is None or cur.strftime("%m-%d") not in year_closures:
                    out.append(iso)
            if max_count is not None and len(out) >= max_count:
                break
        cur += timedelta(days=1)
    return out


def cn_ipo_no_limit_trading_days(board_type: str, list_date: Any) -> int:
    """Return statutory IPO no-price-limit trading-day count (5 for registration SH/SZ, 1 for BSE, else 0)."""
    board = str(board_type or "MAIN").strip().upper()
    if board == "INDEX":
        return 0
    list_d_str = _normalize_iso_date(list_date)
    if not list_d_str:
        return 0
    effective_date, days = CN_IPO_NO_LIMIT_RULES.get(board, ("2023-04-10", 5))
    return days if list_d_str >= effective_date else 0


def cn_ipo_no_limit_mask(
    trade_dates,
    board_type: str,
    list_date: Any,
    *,
    open_dates=None,
) -> np.ndarray:
    """Return a boolean mask for rows within a CN registration-system IPO's no-price-limit window.

    Trading-day counting (never calendar-day approximation):
    1. When `open_dates` is supplied and overlaps/follows `list_date`, counts open sessions starting
       from the first session >= `list_date` (same basis as `daily.sql`), bridging any pre-calendar gap
       `[list_date, open_dates[0])` or post-calendar tail via `server/cn-session-closures.json`.
    2. When `open_dates` is omitted and `list_date` falls in years covered by `server/cn-session-closures.json`
       (e.g. 2025-2027), uses that official CN holiday schedule so even partial-window syncs across
       National Day / Spring Festival count exact trading days.
    3. For historical years outside the published closure table without `open_dates`, counts directly on
       observed `trade_dates >= list_date` (exact across historical holidays when bars start on `list_date`),
       bridging any leading or >20-day gap so later slices of older registration-era stocks are not masked.
    """
    td_raw = list(trade_dates)
    n = len(td_raw)
    mask = np.zeros(n, dtype=np.bool_)
    if n == 0:
        return mask

    no_limit_days = cn_ipo_no_limit_trading_days(board_type, list_date)
    if no_limit_days <= 0:
        return mask

    list_d_str = _normalize_iso_date(list_date)
    assert list_d_str is not None

    td_strs = [_normalize_iso_date(x) for x in td_raw]
    obs_ge = sorted({d for d in td_strs if d is not None and d >= list_d_str})
    if not obs_ge:
        return mask
    obs_ge_set = set(obs_ge)
    closures = _cn_closures_by_year()

    sessions: list[str] = []
    cal: list[str] = []
    if open_dates is not None:
        cal = sorted({d for x in open_dates if (d := _normalize_iso_date(x)) is not None})

    if cal and cal[-1] >= list_d_str:
        if cal[0] > list_d_str:
            gap_end = (date.fromisoformat(cal[0]) - timedelta(days=1)).isoformat()
            sessions.extend(
                _generate_cn_open_dates(
                    list_d_str,
                    end_str=gap_end,
                    max_count=no_limit_days,
                    observed=obs_ge_set,
                )
            )
        if len(sessions) < no_limit_days:
            pos = bisect_left(cal, list_d_str)
            for d in cal[pos:]:
                if not sessions or d > sessions[-1]:
                    sessions.append(d)
                    if len(sessions) >= no_limit_days:
                        break
        if len(sessions) < no_limit_days and obs_ge[-1] > cal[-1]:
            tail_start_dt = date.fromisoformat(cal[-1]) + timedelta(days=1)
            tail_end_dt = date.fromisoformat(obs_ge[-1])
            tail_obs = [d for d in obs_ge if d > cal[-1]]
            if tail_start_dt.year in closures and tail_end_dt.year in closures:
                sessions.extend(
                    _generate_cn_open_dates(
                        tail_start_dt.isoformat(),
                        end_str=tail_end_dt.isoformat(),
                        max_count=no_limit_days - len(sessions),
                        observed=obs_ge_set,
                    )
                )
            else:
                prev_dt = date.fromisoformat(sessions[-1]) if sessions else date.fromisoformat(cal[-1])
                for d in tail_obs:
                    if len(sessions) >= no_limit_days:
                        break
                    cur_dt = date.fromisoformat(d)
                    if (cur_dt - prev_dt).days > 20:
                        sessions.extend(
                            _generate_cn_open_dates(
                                (prev_dt + timedelta(days=1)).isoformat(),
                                end_str=(cur_dt - timedelta(days=1)).isoformat(),
                                max_count=no_limit_days - len(sessions),
                            )
                        )
                        if len(sessions) >= no_limit_days:
                            break
                    sessions.append(d)
                    prev_dt = cur_dt
    else:
        list_dt = date.fromisoformat(list_d_str)
        end_probe_dt = list_dt + timedelta(days=45)
        if list_dt.year in closures and end_probe_dt.year in closures:
            sessions = _generate_cn_open_dates(
                list_d_str,
                max_count=no_limit_days,
                observed=obs_ge_set,
            )
        else:
            if obs_ge[0] > list_d_str:
                gap_end = (date.fromisoformat(obs_ge[0]) - timedelta(days=1)).isoformat()
                sessions.extend(
                    _generate_cn_open_dates(list_d_str, end_str=gap_end, max_count=no_limit_days)
                )
            prev_dt: date | None = date.fromisoformat(sessions[-1]) if sessions else None
            for d in obs_ge:
                if len(sessions) >= no_limit_days:
                    break
                cur_dt = date.fromisoformat(d)
                if prev_dt is not None and (cur_dt - prev_dt).days > 20:
                    sessions.extend(
                        _generate_cn_open_dates(
                            (prev_dt + timedelta(days=1)).isoformat(),
                            end_str=(cur_dt - timedelta(days=1)).isoformat(),
                            max_count=no_limit_days - len(sessions),
                        )
                    )
                    if len(sessions) >= no_limit_days:
                        break
                sessions.append(d)
                prev_dt = cur_dt

    if not sessions:
        return mask

    cutoff = sessions[no_limit_days - 1] if len(sessions) >= no_limit_days else sessions[-1]
    for i, td in enumerate(td_strs):
        if td is not None and list_d_str <= td <= cutoff:
            mask[i] = True
    return mask


def resolve_cn_list_date(store: DuckDBStore | None, symbol: str, list_date: Any = None) -> str | None:
    """Resolve canonical CN list_date from explicit argument, security_meta, or universe_members."""
    explicit = _normalize_iso_date(list_date)
    if explicit:
        return explicit
    if store is None or getattr(store, "missing", False) or getattr(store, "conn", None) is None:
        return None
    if store.has_table("security_meta"):
        meta = store.query_security_meta([symbol]).get(symbol)
        if meta:
            ld = _normalize_iso_date(meta.get("list_date"))
            if ld:
                return ld
    if store.has_table("universe_members"):
        row = store.conn.execute(
            "SELECT CAST(MIN(list_date) AS VARCHAR) FROM universe_members "
            "WHERE symbol = ? AND market = 'CN' AND list_date IS NOT NULL",
            [symbol],
        ).fetchone()
        if row and row[0]:
            return _normalize_iso_date(row[0])
    return None


def load_cn_open_dates(
    store: DuckDBStore | None,
    *,
    list_date: Any = None,
    end_date: Any = None,
) -> list[str] | None:
    """Load CN open trading dates around an IPO window from DuckDB trade_calendar when available."""
    if store is None or getattr(store, "missing", False) or getattr(store, "conn", None) is None:
        return None
    if not store.has_table("trade_calendar"):
        return None
    start_s = _normalize_iso_date(list_date)
    end_s = _normalize_iso_date(end_date)
    if not start_s:
        return None
    start_dt = date.fromisoformat(start_s)
    window_cap = (start_dt + timedelta(days=60)).isoformat()
    if end_s and end_s >= start_s:
        query_end = min(end_s, window_cap)
    else:
        query_end = window_cap

    rows = store.conn.execute(
        """
        SELECT CAST(trade_date AS VARCHAR), is_open, COALESCE(source, '')
        FROM trade_calendar
        WHERE market = 'CN'
          AND trade_date >= CAST(? AS DATE)
          AND trade_date <= CAST(? AS DATE)
        ORDER BY trade_date ASC
        """,
        [start_s, query_end],
    ).fetchall()
    if not rows:
        return None

    open_rows = [str(d)[:10] for d, is_open, _ in rows if is_open]
    closed_set = {str(d)[:10] for d, is_open, _ in rows if not is_open}
    has_official = any(src == "official" for _, _, src in rows)
    if has_official:
        if open_rows:
            return open_rows
        return _generate_cn_open_dates(start_s, end_str=query_end, extra_closed=closed_set) or None

    if not open_rows:
        return None

    closures = _cn_closures_by_year()
    end_dt = date.fromisoformat(query_end)
    if start_dt.year in closures and end_dt.year in closures:
        return _generate_cn_open_dates(
            start_s,
            end_str=query_end,
            observed=set(open_rows),
            extra_closed=closed_set,
        ) or None

    # For bar-inferred calendars in historical years outside the published closure file,
    # only trust the calendar when it forms a contiguous sequence without multi-week holes.
    prev_dt = start_dt
    for d in open_rows:
        cur_dt = date.fromisoformat(d)
        if (cur_dt - prev_dt).days > 15:
            return None
        prev_dt = cur_dt
    return open_rows


def _cn_limit_ratio(board_type: str, is_st: bool) -> float:
    board = str(board_type or "MAIN").strip().upper()
    if board in ("STAR", "STAR_CDR", "CHINEXT"):
        return 0.20
    if board == "BSE":
        return 0.30
    return 0.05 if is_st or board == "ST" else 0.10


def _compute_limits(pre_close, board_type, is_st, is_index=False) -> tuple[float | None, float | None]:
    if is_index or pre_close is None or not pd.notna(pre_close) or pre_close <= 0:
        return None, None
    price = Decimal(str(pre_close))
    ratio = Decimal(str(_cn_limit_ratio(board_type, is_st)))
    return tuple(float((price * (1 + sign * ratio)).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))
                 for sign in (1, -1))


def compute_cn_limits_vectorized(
    pre_close,
    board_type: str,
    is_st,
    *,
    is_index: bool = False,
    trade_dates=None,
    list_date: Any = None,
    open_dates=None,
) -> tuple[np.ndarray, np.ndarray]:
    """Vectorized bit-exact CN daily price limits matching Decimal ROUND_HALF_UP to 0.01 RMB.

    When both `trade_dates` and `list_date` are provided, dates inside the statutory registration-system
    IPO no-price-limit window (first 5 trading days for STAR/ChiNext/Mainboard, first 1 trading day for
    BSE; respecting 2019-07-22 / 2020-08-24 / 2023-04-10 / 2020-07-27 historical boundaries) are set to
    `np.nan` for both `up_limit` and `down_limit`.
    """
    pc = np.asarray(pd.to_numeric(pre_close, errors="coerce"), dtype=np.float64)
    n = len(pc)
    up = np.full(n, np.nan, dtype=np.float64)
    dn = np.full(n, np.nan, dtype=np.float64)
    board_norm = str(board_type or "MAIN").strip().upper()
    if is_index or board_norm == "INDEX" or n == 0:
        return up, dn

    no_limit_mask = None
    if trade_dates is not None and list_date is not None:
        no_limit_mask = cn_ipo_no_limit_mask(
            trade_dates,
            board_norm,
            list_date,
            open_dates=open_dates,
        )
        if len(no_limit_mask) != n:
            raise ValueError(
                f"trade_dates length ({len(no_limit_mask)}) does not match pre_close length ({n})"
            )

    if np.isscalar(is_st):
        st_mask = np.full(n, bool(is_st), dtype=np.bool_)
    else:
        st_mask = np.asarray(pd.Series(is_st).eq(True).to_numpy(dtype=np.bool_, copy=False), dtype=np.bool_)

    valid = np.isfinite(pc) & (pc > 0.0)
    if no_limit_mask is not None:
        valid = valid & ~no_limit_mask
    if not np.any(valid):
        return up, dn

    if board_norm in ("STAR", "STAR_CDR", "CHINEXT"):
        ratio_pct = np.full(n, 20, dtype=np.int64)
    elif board_norm == "BSE":
        ratio_pct = np.full(n, 30, dtype=np.int64)
    elif board_norm == "ST":
        ratio_pct = np.full(n, 5, dtype=np.int64)
    else:
        ratio_pct = np.where(st_mask, 5, 10).astype(np.int64)

    in_range = valid & (pc < 1e9)
    scaled = np.where(in_range, pc * 10000.0, 0.0)
    p_int = np.rint(scaled).astype(np.int64)
    # Fast exact integer ROUND_HALF_UP path for all prices with <= 4 decimal places (< 1e9)
    exact_mask = in_range & (np.abs(scaled - p_int) < 1e-7)
    if np.any(exact_mask):
        pi = p_int[exact_mask]
        rp = ratio_pct[exact_mask]
        up[exact_mask] = ((pi * (100 + rp) + 5000) // 10000) / 100.0
        dn[exact_mask] = ((pi * (100 - rp) + 5000) // 10000) / 100.0

    # Rare >4-decimal fallback to exact scalar Decimal
    fallback_idx = np.flatnonzero(valid & ~exact_mask)
    for idx in fallback_idx:
        u_v, d_v = _compute_limits(float(pc[idx]), board_norm, bool(st_mask[idx]), is_index=False)
        if u_v is not None:
            up[idx] = u_v
        if d_v is not None:
            dn[idx] = d_v
    return up, dn


class BaostockSession:
    """Consume the result under stdout redirection, reconnecting once on transport errors."""

    def __init__(self, client=None):
        if client is None:
            import baostock as client
        self.client = client
        self.connected = False

    def __enter__(self):
        if not self.connected:
            patch_baostock_socket()
            for attempt in range(2):
                try:
                    with contextlib.redirect_stdout(io.StringIO()):
                        reply = self.client.login()
                    if reply.error_code != "0":
                        raise RuntimeError(f"BaoStock login failed: {reply.error_msg}")
                    break
                except (OSError, RuntimeError):
                    if attempt:
                        raise
                    time.sleep(1)
            self.connected = True
        return self

    def __exit__(self, *exc):
        if self.connected:
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    self.client.logout()
            except (OSError, RuntimeError):
                # A disconnected session cannot acknowledge logout during reconnect.
                pass
            finally:
                self.connected = False

    def reconnect(self):
        self.__exit__()
        self.__enter__()

    def query(self, method, *args, **kwargs) -> pd.DataFrame:
        for attempt in range(2):
            try:
                with contextlib.redirect_stdout(io.StringIO()):
                    result = getattr(self.client, method)(*args, **kwargs)
                    rows = []
                    while result.error_code == "0" and result.next():
                        rows.append(result.get_row_data())
                if result.error_code != "0":
                    raise RuntimeError(f"BaoStock {method}: {result.error_code} {result.error_msg}")
                return pd.DataFrame(rows, columns=result.fields)
            except (OSError, RuntimeError):
                if attempt:
                    raise
                self.reconnect()
        raise AssertionError("BaoStock query retry exhausted")


def sync_cn_calendar_baostock(store: DuckDBStore, start_date: str, end_date: str, session=None) -> int:
    if session is None:
        with BaostockSession() as active:
            return sync_cn_calendar_baostock(store, start_date, end_date, active)
    rows = session.query("query_trade_dates", start_date=start_date[:10], end_date=end_date[:10])
    if rows.empty:
        return 0
    with store.transaction():
        store.upsert_calendar("CN", rows.loc[rows["is_trading_day"].eq("0"), "calendar_date"].tolist(), is_open=False)
        return store.upsert_calendar("CN", rows.loc[rows["is_trading_day"].eq("1"), "calendar_date"].tolist())


def _sync_daily(store, session, symbol, bs_code, start_date, end_date, meta, is_index, include_valuation, include_adjust_factors):
    migrate = not is_index and store.get_symbol_source(symbol) in PRE_ADJUSTED_CN_SOURCES
    legacy_days = set()
    if migrate:
        legacy_days = {row[0] for row in store.conn.execute(
            "SELECT trade_date::VARCHAR FROM bars_daily WHERE symbol = ?", [symbol],
        ).fetchall()}
        start_date, end_date = min(start_date, min(legacy_days)), max(end_date, max(legacy_days))

    fields = "date,open,high,low,close,preclose,volume,amount"
    if not is_index:
        fields += ",turn,tradestatus,isST"
        if include_valuation:
            fields += ",peTTM,pbMRQ,psTTM,pcfNcfTTM"
    source = "baostock" if is_index else "baostock_raw"
    rows = session.query("query_history_k_data_plus", bs_code, fields, start_date=start_date, end_date=end_date,
                         frequency="d", adjustflag="3")
    if rows.empty:
        return {"symbol": symbol, "rows": 0, "source": source}
    rows = rows.rename(columns={"date": "trade_date", "preclose": "pre_close", "turn": "turnover_pct",
                                "peTTM": "pe_ttm", "pbMRQ": "pb_mrq", "psTTM": "ps_ttm", "pcfNcfTTM": "pcf_ttm"})
    numeric = rows.columns.difference(["trade_date", "tradestatus", "isST"])
    rows[numeric] = rows[numeric].apply(pd.to_numeric, errors="coerce")
    rows = rows.dropna(subset=["open", "high", "low", "close"])
    if rows.empty or not legacy_days.issubset(rows.trade_date):
        raise RuntimeError(f"BaoStock raw history could not replace the full stored range for {symbol}")
    rows["amount"] = rows["amount"].fillna(0)
    factors = pd.DataFrame()
    if not is_index:
        rows["is_st"] = rows["isST"].eq("1").where(rows["isST"].isin(["0", "1"]))
        rows["is_suspended"] = rows["tradestatus"].eq("0") | (~rows["tradestatus"].isin(["0", "1"]) & rows["volume"].eq(0))
        board = infer_cn_board_type(symbol, False)
        effective_list_date = resolve_cn_list_date(store, symbol, list_date=meta.get("list_date"))
        open_dates = None
        if effective_list_date and cn_ipo_no_limit_trading_days(board, effective_list_date) > 0:
            open_dates = load_cn_open_dates(
                store,
                list_date=effective_list_date,
                end_date=str(rows["trade_date"].max())[:10],
            )
        up_lim, dn_lim = compute_cn_limits_vectorized(
            rows["pre_close"],
            board,
            rows["is_st"],
            trade_dates=rows["trade_date"],
            list_date=effective_list_date,
            open_dates=open_dates,
        )
        rows["up_limit"] = up_lim
        rows["down_limit"] = dn_lim
        if include_adjust_factors or migrate:
            factors = session.query("query_adjust_factor", code=bs_code, start_date="1990-01-01",
                                    end_date=max(end_date, date.today().isoformat()))
            if not factors.empty:
                factors = factors.rename(columns={"dividOperateDate": "trade_date", "foreAdjustFactor": "qfq_factor",
                                                  "backAdjustFactor": "hfq_factor"})
                for column in ("qfq_factor", "hfq_factor"):
                    factors[column] = pd.to_numeric(factors[column], errors="coerce")
    with store.transaction():
        store.upsert_security_meta(meta)
        if migrate:
            # Keep the legacy history intact unless the complete raw replacement commits.
            store.conn.execute("DELETE FROM bars_daily WHERE symbol = ?", [symbol])
        count = store.upsert_daily_bars(rows, symbol, "CN", source)
        if not is_index:
            if include_valuation:
                store.upsert_daily_valuation(rows, symbol, "CN", source)
            else:
                store.upsert_daily_valuation(rows[["trade_date", "is_st"]], symbol, "CN", source)
            store.upsert_adjust_factors(factors, symbol, source)
    return {"symbol": symbol, "rows": count, "source": source}


def sync_baostock_symbol(
    store: DuckDBStore, symbol: str, start_date: str, end_date: str, freq: str = "1d",
    session=None, include_valuation: bool = True, include_adjust_factors: bool = True, catalog=None,
) -> dict[str, Any]:
    """Fetch daily raw or legacy minute bars while amortizing the login across a universe."""
    if freq != "1d" and freq not in MINUTE_FREQUENCIES:
        raise ValueError(f"Unsupported BaoStock frequency: {freq}")
    if session is None:
        with BaostockSession() as active:
            return sync_baostock_symbol(store, symbol, start_date, end_date, freq, active,
                                        include_valuation, include_adjust_factors, catalog)
    bs_code = canonical_to_baostock(symbol)
    is_index = symbol in CN_INDEX_CODES
    meta = build_default_meta(symbol, "CN")
    row = (catalog or {}).get(bs_code)
    if row is None:
        basic = session.query("query_stock_basic", code=bs_code)
        row = basic.iloc[0] if not basic.empty else None
    if row is not None:
        name = row["code_name"] or symbol
        meta.update(name=name, list_date=row["ipoDate"] or None, delist_date=row["outDate"] or None,
                    is_st="ST" in name.upper(), board_type="INDEX" if is_index else infer_cn_board_type(symbol, False))
        if (meta["list_date"] and meta["list_date"] > end_date) or (meta["delist_date"] and meta["delist_date"] < start_date):
            return {"symbol": symbol, "rows": 0, "source": "baostock", "outsideListing": True,
                    "listDate": meta["list_date"], "delistDate": meta["delist_date"]}

    if freq == "1d":
        return _sync_daily(store, session, symbol, bs_code, start_date[:10], end_date[:10], meta, is_index,
                           include_valuation, include_adjust_factors)

    rows = session.query("query_history_k_data_plus", bs_code, "date,time,open,high,low,close,volume,amount",
                         start_date=start_date[:10], end_date=end_date[:10],
                         frequency=MINUTE_FREQUENCIES[freq],
                         adjustflag="3")
    if rows.empty:
        return {"symbol": symbol, "rows": 0, "source": "baostock"}
    rows["bar_time"] = pd.to_datetime(rows["time"].str[:12], format="%Y%m%d%H%M", errors="coerce")
    numeric = ["open", "high", "low", "close", "volume", "amount"]
    rows[numeric] = rows[numeric].apply(pd.to_numeric, errors="coerce")
    rows = rows.dropna(subset=["bar_time", "open", "high", "low", "close"])
    with store.transaction():
        store.upsert_security_meta(meta)
        count = store.upsert_minute_bars(rows, symbol, "CN", freq, "baostock_raw")
    return {"symbol": symbol, "rows": count, "source": "baostock_raw"}
