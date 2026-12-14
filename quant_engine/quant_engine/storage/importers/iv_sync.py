"""Strictly local implied-volatility daily importer for CN / HK / US markets.

Sources (never cross-substituted across markets or silently mixed across formulas):
- US (`us_vix`): Official CBOE daily VIX_History.csv (fallback: Tencent `us.VIX` only if CBOE fails).
- HK (`hk_vhsi`): Tencent daily Hang Seng Volatility Index (`hkVHSI`, multi-year range).
- CN (`cn_300etf_qvix`, `cn_50etf_qvix`, `cn_500etf_qvix`): OptBBS daily China ETF option QVIX (`k.csv`).
"""

from __future__ import annotations

import csv
import io
from datetime import date, datetime, timezone
from typing import Any

import requests

from ..duckdb_store import DuckDBStore

CBOE_VIX_URL = "https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv"
TENCENT_KLINE_URL = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get"
OPTBBS_QVIX_URL = "http://1.optbbs.com/d/csv/d/k.csv"

USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"

# Verified column offsets in OptBBS k.csv (aligned with http://1.optbbs.com/s/js/vix50.js):
# each instrument occupies 4 columns [open, high, low, close].
OPTBBS_SERIES_CLOSE_COLS: dict[str, int] = {
    "cn_50etf_qvix": 4,
    "cn_300etf_qvix": 12,
    "cn_500etf_qvix": 70,
}


def _http_get(url: str, *, timeout: float = 15.0, prefer_direct: bool = True) -> requests.Response:
    """Fetch HTTP endpoint, trying direct (trust_env=False) first to avoid broken local proxies."""
    order = (False, True) if prefer_direct else (True, False)
    last_exc: Exception | None = None
    for trust_env in order:
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            resp = sess.get(url, timeout=timeout, headers={"User-Agent": USER_AGENT})
            resp.raise_for_status()
            return resp
        except Exception as exc:
            last_exc = exc
        finally:
            sess.close()
    assert last_exc is not None
    raise last_exc


def _parse_float_iv(raw: Any) -> float | None:
    if raw is None:
        return None
    s = str(raw).strip()
    if not s or s.startswith("#"):
        return None
    try:
        val = float(s)
    except ValueError:
        return None
    if not (0.5 <= val <= 250.0):
        return None
    return round(val, 6)


def fetch_us_vix_rows(min_date: str = "2015-01-01") -> list[dict[str, Any]]:
    """Fetch official CBOE daily VIX history (fallback to Tencent us.VIX if CBOE fails)."""
    now_iso = datetime.now(timezone.utc).isoformat()
    try:
        resp = _http_get(CBOE_VIX_URL, timeout=18.0, prefer_direct=True)
        rows: list[dict[str, Any]] = []
        reader = csv.DictReader(io.StringIO(resp.text))
        for rec in reader:
            raw_date = (rec.get("DATE") or "").strip()
            if not raw_date:
                continue
            try:
                if "/" in raw_date:
                    dt = datetime.strptime(raw_date, "%m/%d/%Y").date().isoformat()
                else:
                    dt = date.fromisoformat(raw_date[:10]).isoformat()
            except ValueError:
                continue
            if dt < min_date:
                continue
            val = _parse_float_iv(rec.get("CLOSE"))
            if val is None:
                continue
            rows.append(
                {
                    "market": "US",
                    "series_id": "us_vix",
                    "trade_date": dt,
                    "iv_close": val,
                    "source": "cboe_vix",
                    "updated_at": now_iso,
                }
            )
        if len(rows) >= 260:
            return rows
    except Exception:
        pass

    return _fetch_tencent_iv_rows("us.VIX", "US", "us_vix", "tencent_vix", min_date=min_date)


def _fetch_tencent_iv_rows(
    qq_symbol: str,
    market: str,
    series_id: str,
    source: str,
    *,
    min_date: str = "2020-01-01",
) -> list[dict[str, Any]]:
    """Fetch multi-year daily volatility index series from Tencent fqkline API."""
    now_iso = datetime.now(timezone.utc).isoformat()
    end_year = date.today().year
    start_year = max(2015, int(min_date[:4]))
    by_date: dict[str, dict[str, Any]] = {}
    # Query in 4-year chunks (Tencent returns up to ~1000 bars per call)
    yr = start_year
    while yr <= end_year:
        chunk_end = min(end_year, yr + 3)
        param = f"{qq_symbol},day,{yr}-01-01,{chunk_end}-12-31,1000,qfq"
        resp = _http_get(f"{TENCENT_KLINE_URL}?param={param}", timeout=15.0, prefer_direct=True)
        payload = resp.json()
        node = (payload.get("data") or {}).get(qq_symbol) or {}
        bars = node.get("day") or node.get("qfqday") or []
        for item in bars:
            if not isinstance(item, list) or len(item) < 3:
                continue
            dt = str(item[0]).strip()[:10]
            if len(dt) != 10 or dt < min_date:
                continue
            val = _parse_float_iv(item[2])  # [date, open, close, high, low, vol]
            if val is None:
                continue
            by_date[dt] = {
                "market": market,
                "series_id": series_id,
                "trade_date": dt,
                "iv_close": val,
                "source": source,
                "updated_at": now_iso,
            }
        yr = chunk_end + 1
    return [by_date[k] for k in sorted(by_date)]


def fetch_hk_vhsi_rows(min_date: str = "2020-01-01") -> list[dict[str, Any]]:
    """Fetch Hang Seng Volatility Index (VHSI) daily history."""
    return _fetch_tencent_iv_rows("hkVHSI", "HK", "hk_vhsi", "tencent_vhsi", min_date=min_date)


def fetch_cn_qvix_rows(min_date: str = "2015-01-01") -> list[dict[str, Any]]:
    """Fetch China ETF option daily QVIX (300ETF / 50ETF / 500ETF) from OptBBS k.csv."""
    now_iso = datetime.now(timezone.utc).isoformat()
    resp = _http_get(OPTBBS_QVIX_URL, timeout=18.0, prefer_direct=True)
    rows: list[dict[str, Any]] = []
    lines = resp.text.splitlines()
    for line in lines[1:]:
        if not line.strip():
            continue
        parts = line.split(",")
        raw_date = parts[0].strip()
        if not raw_date:
            continue
        dt_str: str | None = None
        for fmt in ("%Y/%m/%d", "%Y-%m-%d"):
            try:
                dt_str = datetime.strptime(raw_date, fmt).date().isoformat()
                break
            except ValueError:
                continue
        if not dt_str or dt_str < min_date:
            continue
        for series_id, col_idx in OPTBBS_SERIES_CLOSE_COLS.items():
            if col_idx >= len(parts):
                continue
            val = _parse_float_iv(parts[col_idx])
            if val is None:
                continue
            rows.append(
                {
                    "market": "CN",
                    "series_id": series_id,
                    "trade_date": dt_str,
                    "iv_close": val,
                    "source": "optbbs_qvix",
                    "updated_at": now_iso,
                }
            )
    return rows


def sync_market_iv(
    store: DuckDBStore,
    markets: list[str] | None = None,
    *,
    min_date: str = "2015-01-01",
) -> dict[str, Any]:
    """Sync strictly local daily implied volatility series into DuckDB `market_iv_daily`."""
    target_markets = [m.upper() for m in (markets or ["CN", "HK", "US"])]
    summary: dict[str, Any] = {}
    errors: dict[str, str] = {}
    total_written = 0

    fetchers = {
        "CN": lambda: fetch_cn_qvix_rows(min_date=min_date),
        "HK": lambda: fetch_hk_vhsi_rows(min_date=max(min_date, "2020-01-01")),
        "US": lambda: fetch_us_vix_rows(min_date=min_date),
    }

    for mkt in target_markets:
        fn = fetchers.get(mkt)
        if fn is None:
            continue
        try:
            rows = fn()
            if rows:
                with store.transaction():
                    written = store.upsert_market_iv(rows)
                total_written += written
                by_series: dict[str, list[dict[str, Any]]] = {}
                for r in rows:
                    by_series.setdefault(r["series_id"], []).append(r)
                summary[mkt] = {
                    sid: {
                        "rows": len(items),
                        "minDate": min(x["trade_date"] for x in items),
                        "maxDate": max(x["trade_date"] for x in items),
                        "latestClose": items[-1]["iv_close"],
                        "source": items[-1]["source"],
                    }
                    for sid, items in sorted(by_series.items())
                }
            else:
                summary[mkt] = {}
                errors[mkt] = "No valid IV rows returned"
        except Exception as exc:
            errors[mkt] = f"{type(exc).__name__}: {exc}"

    return {
        "ok": len(errors) < len(target_markets),
        "totalWritten": total_written,
        "series": summary,
        "errors": errors,
    }
