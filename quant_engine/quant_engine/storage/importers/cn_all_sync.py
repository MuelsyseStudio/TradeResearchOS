"""Resumable multi-threaded full-A survivor-bias-free daily importer (listed + delisted SH/SZ A-shares).

Methodology (aligned with 00_行情温度与仓位公式.md):
- Universe `cn_all`: all Shanghai + Shenzhen ordinary A-shares (matching `^(60|68|00|30)\\d{4}$`)
  resolved from EastMoney `CLIST_A` (includes all 5,224 listed + ~339 delisted stocks with exact
  IPO date `f26` and exchange status code `f292`: 13/6=listed, 7=delisted, 9=pending IPO).
- Filters to stocks active at any point in `[start_date, latest_open]` (listed + delisted stocks
  that have at least one trading bar on/after `start_date`), preserving exact `list_date` and
  `delist_date` for point-in-time survivor-bias-free denominators.
- Fast HTTP keep-alive downloader (16 threads, `trust_env=False`):
  * Raw unadjusted daily OHLCV + amount + turnover from EastMoney `push2his` (`fqt=0`, bit-for-bit
    identical to BaoStock raw closes & amounts; serves both listed and delisted stocks).
  * Multiplicative HFQ factor series reconstructed from Sina `houfuquan.js` (0.999988 daily return
    correlation and 99.89% MA50/MA200 agreement with BaoStock HFQ; stops cleanly at exact delist
    date for delisted stocks), storing sparse corporate-action change points in `adjust_factors`.
  * Reuses any already-cached BaoStock `.json.gz` symbols cleanly without mixing sources within
    the same symbol.
- Also fetches official CSI 1000 current roster (`000852cons.xls`) into `universe_members('cn_zz1000')`.
"""

from __future__ import annotations

import gzip
import json
import os
import re
import sqlite3
import threading
import time
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd
import requests

try:
    import orjson as _orjson  # type: ignore
except Exception:
    _orjson = None

from ...protocol import infer_cn_board_type
from ..calendar import build_default_meta
from ..db_lock import _kernel_lock
from ..duckdb_store import DuckDBStore
from ..raw_staging import PRIORITY as RAW_SOURCE_PRIORITY
from .baostock_sync import _compute_limits, compute_cn_limits_vectorized
from .eastmoney_guard import EastmoneyHttp403Error, EastmoneyCircuitOpenError, guarded_eastmoney_request
from .volume_cache import active_repair, repaired_bars, stale_metadata
from .volume_unit_contract import VOLUME_CONTRACT_VERSION, normalize_volume, resolve_volume_unit_contract, tencent_amount
from .universe_sync import _parse_csi_members, fetch_official_cn_index_roster

CN_ORDINARY_CODE_RE = re.compile(r"^(?:60|68|00|30)\d{4}$")
CSI_ZZ1000_XLS_URL = "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000852cons.xls"
EM_CLIST_URL = "https://82.push2.eastmoney.com/api/qt/clist/get"
EM_KLINE_URL = "https://push2his.eastmoney.com/api/qt/stock/kline/get"
QQ_NEWFQKLINE_URL = "https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get"
QQ_ASTOCK_RANK_URL = "https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList"
SINA_HFQ_URL = "https://finance.sina.com.cn/realstock/company/{sina_code}/houfuquan.js"

HDR_EM = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://quote.eastmoney.com/",
}
HDR_SINA = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
    "Referer": "https://finance.sina.com.cn/",
}

SINA_PAIR_RE = re.compile(r'_(\d{4})_(\d{2})_(\d{2}):"([0-9.]+)"')
_TLS = threading.local()


def _get_session() -> requests.Session:
    sess = getattr(_TLS, "session", None)
    if sess is None:
        sess = requests.Session()
        sess.trust_env = False
        adapter = requests.adapters.HTTPAdapter(pool_connections=32, pool_maxsize=32)
        sess.mount("http://", adapter)
        sess.mount("https://", adapter)
        _TLS.session = sess
    return sess


def baostock_to_canonical(bs_code: str) -> str:
    exchange, number = bs_code.strip().lower().split(".")
    return f"{number}.{exchange.upper()}"


def _format_yyyymmdd(raw: Any) -> str | None:
    s = str(raw or "").strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    if len(s) >= 10 and s[4] == "-" and s[7] == "-":
        return s[:10]
    return None


def symbol_cache_lock(path: Path):
    # Keep a stable lock inode alongside the cache, across atomic replacements and processes.
    lock = path.parent / ".locks" / (path.name + ".lock")
    lock.parent.mkdir(parents=True, exist_ok=True)
    return _kernel_lock(lock, "write", time.monotonic() + 30)


def _fast_json_dumps_bytes(payload: dict[str, Any]) -> bytes:
    if _orjson is not None:
        return _orjson.dumps(payload)
    return json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


def _fast_json_loads(raw: bytes | str) -> Any:
    if _orjson is not None:
        return _orjson.loads(raw)
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8")
    return json.loads(raw)


class _CnAllStagingStore:
    """Single-file SQLite WAL staging cache eliminating 5,563+ per-symbol .json.gz & .lock file churn."""

    def __init__(self, cache_dir: Path) -> None:
        self.path = cache_dir / "cn_all_staging.sqlite"
        self._lock = threading.Lock()
        cache_dir.mkdir(parents=True, exist_ok=True)
        with self._connect() as conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute("PRAGMA synchronous=NORMAL")
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS symbol_payloads (
                    symbol TEXT PRIMARY KEY,
                    start_date TEXT,
                    end_date TEXT,
                    delist_date TEXT,
                    bar_count INTEGER NOT NULL DEFAULT 0,
                    repair_version INTEGER,
                    volume_contract_version TEXT,
                    volume_unit TEXT,
                    payload_zlib BLOB NOT NULL,
                    updated_at TEXT NOT NULL
                )
                """
            )

    def _connect(self) -> sqlite3.Connection:
        return sqlite3.connect(str(self.path), timeout=30.0)

    def load_index(self) -> dict[str, dict[str, Any]]:
        with self._lock, self._connect() as conn:
            rows = conn.execute(
                "SELECT symbol, start_date, end_date, delist_date, bar_count, "
                "repair_version, volume_contract_version, volume_unit FROM symbol_payloads"
            ).fetchall()
        return {
            str(r[0]): {
                "symbol": str(r[0]),
                "start_date": r[1] or "",
                "end_date": r[2] or "",
                "delist_date": r[3],
                "bar_count": int(r[4] or 0),
                "repair_version": r[5],
                "volume_contract_version": r[6],
                "volume_unit": r[7],
            }
            for r in rows
        }

    def put_payload(self, payload: dict[str, Any]) -> None:
        raw = zlib.compress(_fast_json_dumps_bytes(payload), level=3)
        now_iso = datetime.now(timezone.utc).isoformat()
        row = (
            payload["symbol"],
            payload.get("start_date"),
            payload.get("end_date"),
            payload.get("delist_date"),
            len(payload.get("bars") or []),
            payload.get("repair_version"),
            payload.get("volume_contract_version"),
            payload.get("volume_unit"),
            raw,
            now_iso,
        )
        with self._lock, self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO symbol_payloads "
                "(symbol, start_date, end_date, delist_date, bar_count, repair_version, "
                "volume_contract_version, volume_unit, payload_zlib, updated_at) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                row,
            )

    def get_payloads(self, symbols: list[str]) -> dict[str, dict[str, Any]]:
        if not symbols:
            return {}
        out: dict[str, dict[str, Any]] = {}
        with self._lock, self._connect() as conn:
            # Chunk IN-clause under SQLite parameter limit
            for i in range(0, len(symbols), 500):
                chunk = symbols[i : i + 500]
                ph = ",".join("?" for _ in chunk)
                for sym, blob in conn.execute(
                    f"SELECT symbol, payload_zlib FROM symbol_payloads WHERE symbol IN ({ph})",
                    chunk,
                ).fetchall():
                    out[str(sym)] = _fast_json_loads(zlib.decompress(blob))
        return out


def _atomic_write_gz(path: Path, payload: dict[str, Any], *, locked: bool = False) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + f".{os.getpid()}.{threading.get_ident()}.tmp")
    raw = _fast_json_dumps_bytes(payload)
    try:
        with gzip.open(tmp, "wb", compresslevel=4) as fh:
            fh.write(raw)
        if locked:
            os.replace(tmp, path)
        else:
            with symbol_cache_lock(path):
                os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def _fetch_cn_calendar_eastmoney(start_date: str, end_date: str) -> list[str]:
    """Infer CN open dates from CSI 300 daily bars."""
    sess = _get_session()
    beg = start_date[:10].replace("-", "")
    end = end_date[:10].replace("-", "")
    url = (
        f"{EM_KLINE_URL}?secid=1.000300&fields1=f1,f2,f3,f4,f5,f6"
        f"&fields2=f51,f53&klt=101&fqt=0&beg={beg}&end={end}"
    )
    try:
        resp = guarded_eastmoney_request(sess.get, url, timeout=12, headers=HDR_EM)
        resp.raise_for_status()
        klines = (resp.json().get("data") or {}).get("klines") or []
        days = sorted({str(row.split(",")[0])[:10] for row in klines if row})
        if days:
            return days
    except Exception:
        pass
    # Fallback to Tencent newfqkline for sh000300
    qq_url = f"{QQ_NEWFQKLINE_URL}?param=sh000300,day,{start_date[:10]},{end_date[:10]},2000,"
    r2 = sess.get(qq_url, timeout=15, headers={"User-Agent": HDR_EM["User-Agent"]})
    r2.raise_for_status()
    node = (r2.json().get("data") or {}).get("sh000300") or {}
    raw_days = node.get("day") or node.get("qfqday") or []
    days = sorted({str(row[0])[:10] for row in raw_days if isinstance(row, list) and row and start_date[:10] <= str(row[0])[:10] <= end_date[:10]})
    if not days:
        raise RuntimeError(f"Failed to fetch CN trading calendar for {start_date}..{end_date}")
    return days


def _fetch_tencent_all_a_catalog(latest_open: str) -> list[dict[str, Any]]:
    """Fallback catalog from Tencent proxy.finance.qq.com when EastMoney CLIST is unavailable."""
    sess = _get_session()
    seen: dict[str, dict[str, Any]] = {}
    page_size = 200
    for page in range(35):
        url = (
            f"{QQ_ASTOCK_RANK_URL}?_appver=11.17.0&board_code=aStock"
            f"&sort_type=turnover&direct=down&offset={page * page_size}&count={page_size}"
        )
        r = sess.get(url, timeout=12, headers={"User-Agent": HDR_EM["User-Agent"]})
        r.raise_for_status()
        data = r.json().get("data") or {}
        rows = data.get("rank_list") or []
        if not rows:
            break
        for item in rows:
            raw_code = str(item.get("code") or "").strip().lower()
            m = re.match(r"^(sh|sz)(\d{6})$", raw_code)
            if not m:
                continue
            exch = m.group(1).upper()
            code = m.group(2)
            if not CN_ORDINARY_CODE_RE.fullmatch(code):
                continue
            mkt_num = 1 if exch == "SH" else 0
            symbol = f"{code}.{exch}"
            name = str(item.get("name") or symbol).strip() or symbol
            seen[symbol] = {
                "symbol": symbol,
                "code": code,
                "secid": f"{mkt_num}.{code}",
                "sina_code": raw_code,
                "name": name,
                "list_date": "1990-12-19",
                "is_delisted": False,
                "delist_date": None,
            }
        total = int(data.get("total") or 0)
        if (page + 1) * page_size >= total:
            break
    return [seen[k] for k in sorted(seen)]


def _fetch_eastmoney_all_a_catalog(latest_open: str) -> list[dict[str, Any]]:
    """Fetch ALL SH+SZ ordinary A-shares (listed + delisted) from EastMoney CLIST, with Tencent fallback."""
    sess = _get_session()
    seen: dict[str, dict[str, Any]] = {}
    for pn in range(1, 80):
        url = (
            f"{EM_CLIST_URL}?pn={pn}&pz=100&po=1&np=1&fltt=2&invt=2&fid=f12"
            f"&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f13,f14,f2,f26,f148,f292"
        )
        last_exc: Exception | None = None
        payload = None
        for attempt in range(2):
            try:
                r = guarded_eastmoney_request(sess.get, url, timeout=10, headers=HDR_EM)
                r.raise_for_status()
                payload = r.json()
                break
            except (EastmoneyHttp403Error, EastmoneyCircuitOpenError) as exc:
                last_exc = exc
                break
            except Exception as exc:
                last_exc = exc
                time.sleep(0.3 * (attempt + 1))
        if payload is None:
            if pn == 1:
                return _fetch_tencent_all_a_catalog(latest_open)
            raise RuntimeError(f"EastMoney CLIST page {pn} failed: {last_exc}")
        diff = (payload.get("data") or {}).get("diff") or []
        if not diff:
            break
        for item in diff:
            code = str(item.get("f12") or "").strip()
            if not CN_ORDINARY_CODE_RE.fullmatch(code):
                continue
            status_code = item.get("f292")
            if status_code == 9:  # Pending IPO (not yet listed)
                continue
            mkt_num = int(item.get("f13", 1 if code.startswith(("60", "68")) else 0))
            exch = "SH" if mkt_num == 1 else "SZ"
            symbol = f"{code}.{exch}"
            ipo_date = _format_yyyymmdd(item.get("f26"))
            if not ipo_date or ipo_date > latest_open:
                continue
            name = str(item.get("f14") or symbol).strip() or symbol
            is_delisted = status_code == 7
            seen[symbol] = {
                "symbol": symbol,
                "code": code,
                "secid": f"{mkt_num}.{code}",
                "sina_code": f"{exch.lower()}{code}",
                "name": name,
                "list_date": ipo_date,
                "is_delisted": is_delisted,
                "delist_date": None,
            }
    return [seen[k] for k in sorted(seen)]


def _extract_sparse_hfq_factors(
    bar_dates: list[str],
    raw_closes: list[float],
    sina_hfq_map: dict[str, float],
    list_date: str | None,
) -> list[list[str]]:
    """Reconstruct sparse multiplicative HFQ & QFQ adjust_factors from Sina houfuquan.js."""
    first_bar_date = bar_dates[0]
    anchor_date = list_date if (list_date and list_date <= first_bar_date) else first_bar_date

    ratios: list[tuple[str, float]] = []
    for d, c in zip(bar_dates, raw_closes):
        hfq_c = sina_hfq_map.get(d)
        if hfq_c is not None and hfq_c > 0.0 and c > 0.0:
            r = hfq_c / c
            if 0.01 <= r <= 1e6:
                ratios.append((d, r))

    if not ratios:
        # Stock has no corporate-action history in Sina (e.g. recent IPO without dividends) -> factor 1.0
        return [[anchor_date, "1.0", "1.0"]]

    events: list[tuple[str, float]] = [(anchor_date, ratios[0][1])]
    last_r = ratios[0][1]
    for d, r in ratios[1:]:
        # A genuine dividend/split jumps the HFQ ratio by >0.25% (rounding noise is <0.05%)
        if abs(r / last_r - 1.0) > 0.0025:
            events.append((d, r))
            last_r = r

    latest_r = events[-1][1]
    out: list[list[str]] = []
    for d, hfq_val in events:
        qfq_val = hfq_val / latest_r if latest_r > 0 else 1.0
        out.append([d, f"{qfq_val:.8f}", f"{hfq_val:.8f}"])
    return out


def _fetch_one_symbol_em_sina(task: dict[str, Any]) -> dict[str, Any]:
    """Fetch one stock's raw bars from EastMoney and multiplicative HFQ factors from Sina."""
    symbol = task["symbol"]
    secid = task["secid"]
    sina_code = task["sina_code"]
    start_date = task["start_date"]
    end_date = task["end_date"]
    list_date = task["list_date"]
    is_delisted = bool(task["is_delisted"])
    cache_path = Path(task["cache_path"])

    sess = _get_session()
    beg = max(start_date, list_date).replace("-", "")
    end = end_date.replace("-", "")
    em_url = (
        f"{EM_KLINE_URL}?secid={secid}&fields1=f1,f2,f3,f4,f5,f6"
        f"&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f61&klt=101&fqt=0&beg={beg}&end={end}"
    )

    klines: list[str] | None = None
    last_exc: Exception | None = None
    for attempt in range(2):
        try:
            r = guarded_eastmoney_request(sess.get, em_url, timeout=10, headers=HDR_EM)
            r.raise_for_status()
            data = r.json().get("data")
            klines = (data.get("klines") or []) if isinstance(data, dict) else []
            break
        except (EastmoneyHttp403Error, EastmoneyCircuitOpenError) as exc:
            last_exc = exc
            break
        except Exception as exc:
            last_exc = exc
            time.sleep(0.25 * (attempt + 1))
    bar_provider = "eastmoney"
    if klines is None:
        bar_provider = "tencent_mirror"
        contract = resolve_volume_unit_contract(symbol, bar_provider, "newfqkline")
        # Fallback to Tencent newfqkline unadjusted daily bars:
        # Tencent volume is already shares for STAR stocks and indices.
        qq_url = f"{QQ_NEWFQKLINE_URL}?param={sina_code},day,{max(start_date, list_date)[:10]},{end_date[:10]},2000,"
        try:
            r2 = sess.get(qq_url, timeout=12, headers={"User-Agent": HDR_EM["User-Agent"]})
            r2.raise_for_status()
            node = (r2.json().get("data") or {}).get(sina_code) or {}
            qq_rows = node.get("day") or []
            klines = []
            for row in qq_rows:
                if not isinstance(row, list) or len(row) < 6:
                    continue
                d_str = str(row[0])[:10]
                if d_str < max(start_date, list_date)[:10] or d_str > end_date[:10]:
                    continue
                op_s, cl_s, hi_s, lo_s, vol_s = row[1], row[2], row[3], row[4], row[5]
                turn_s = str(row[7]) if len(row) > 7 and row[7] not in (None, "") else "0"
                amount = tencent_amount(row, float(cl_s), normalize_volume(vol_s, contract))
                klines.append(f"{d_str},{op_s},{cl_s},{hi_s},{lo_s},{vol_s},{amount},0,{turn_s}")
        except Exception as exc2:
            if isinstance(last_exc, (EastmoneyHttp403Error, EastmoneyCircuitOpenError)):
                raise last_exc from exc2
            raise RuntimeError(f"EastMoney+Tencent kline failed for {symbol}: {last_exc} / {exc2}") from exc2

    cache_meta = {"source_kind": "tencent_mirror_raw" if bar_provider == "tencent_mirror" else "eastmoney_raw",
                  "bar_provider": bar_provider, "volume_unit": "share",
                  "volume_contract_version": VOLUME_CONTRACT_VERSION, "repair_version": task.get("repair_version", 0)}
    contract = resolve_volume_unit_contract(symbol, bar_provider, "newfqkline" if bar_provider == "tencent_mirror" else "push2his/kline")
    if not klines:
        # Delisted before start_date (or no bars in range)
        payload = {
            "symbol": symbol,
            **cache_meta,
            "start_date": start_date,
            "end_date": end_date,
            "list_date": list_date,
            "delist_date": "1999-01-01" if is_delisted else None,
            "is_delisted": is_delisted,
            "bar_cols": [],
            "bars": [],
            "adj_cols": [],
            "factors": [],
        }
        _atomic_write_gz(cache_path, payload)
        return {"symbol": symbol, "bars": 0, "status": "empty"}

    bar_rows: list[list[str]] = []
    bar_dates: list[str] = []
    raw_closes: list[float] = []
    prev_close_str = ""
    for line in klines:
        parts = line.split(",")
        if len(parts) < 9:
            continue
        # f51=date, f52=open, f53=close, f54=high, f55=low, f56=volume, f57=amount, f58=amp, f61=turn
        d, op, cl, hi, lo, raw_volume, amt, _amp, turn = parts[:9]
        try:
            cl_f = float(cl)
            vol_shares = normalize_volume(raw_volume, contract)
        except ValueError:
            continue
        if cl_f <= 0.0:
            continue
        bar_dates.append(d)
        raw_closes.append(cl_f)
        pre_c = prev_close_str if prev_close_str else op
        bar_rows.append([d, op, hi, lo, cl, pre_c, f"{vol_shares:.0f}", amt, turn, "1", "0"])
        prev_close_str = cl

    if not bar_rows:
        payload = {
            "symbol": symbol,
            **cache_meta,
            "start_date": start_date,
            "end_date": end_date,
            "list_date": list_date,
            "delist_date": "1999-01-01" if is_delisted else None,
            "is_delisted": is_delisted,
            "bar_cols": [],
            "bars": [],
            "adj_cols": [],
            "factors": [],
        }
        _atomic_write_gz(cache_path, payload)
        return {"symbol": symbol, "bars": 0, "status": "empty"}

    # Fetch Sina multiplicative HFQ close series
    sina_hfq_map: dict[str, float] = {}
    sina_latest_date: str | None = None
    sina_url = SINA_HFQ_URL.format(sina_code=sina_code)
    for attempt in range(3):
        try:
            rs = sess.get(sina_url, timeout=12, headers=HDR_SINA)
            if rs.status_code == 200 and rs.text:
                pairs = SINA_PAIR_RE.findall(rs.text)
                if pairs:
                    sina_latest_date = f"{pairs[0][0]}-{pairs[0][1]}-{pairs[0][2]}"
                    for y, mo, dy, val_s in pairs:
                        d_str = f"{y}-{mo}-{dy}"
                        if d_str >= start_date:
                            try:
                                sina_hfq_map[d_str] = float(val_s)
                            except ValueError:
                                pass
                break
            if rs.status_code == 404:
                break
        except Exception:
            if attempt < 2:
                time.sleep(0.4 * (attempt + 1))

    # Determine exact delist_date for delisted stocks (f292 == 7)
    delist_date: str | None = None
    if is_delisted:
        last_bar_d = bar_dates[-1]
        if sina_latest_date and sina_latest_date >= last_bar_d and sina_latest_date < end_date:
            delist_date = sina_latest_date
        else:
            delist_date = last_bar_d

    factors_rows = _extract_sparse_hfq_factors(bar_dates, raw_closes, sina_hfq_map, list_date)
    payload = {
        "symbol": symbol,
        **cache_meta,
        "start_date": max(start_date, list_date),
        "end_date": delist_date or end_date,
        "list_date": list_date,
        "delist_date": delist_date,
        "is_delisted": is_delisted,
        "bar_cols": [
            "date",
            "open",
            "high",
            "low",
            "close",
            "preclose",
            "volume",
            "amount",
            "turn",
            "tradestatus",
            "isST",
        ],
        "bars": bar_rows,
        "adj_cols": ["dividOperateDate", "foreAdjustFactor", "backAdjustFactor"],
        "factors": factors_rows,
    }
    staging = task.get("_staging")
    if staging is not None:
        staging.put_payload(payload)
    else:
        _atomic_write_gz(cache_path, payload)
    return {"symbol": symbol, "bars": len(bar_rows), "factors": len(factors_rows), "status": "ok"}


def _fetch_csi_zz1000_roster() -> list[dict[str, Any]]:
    """Download official CSI 1000 constituent XLS (trying direct connection first)."""
    last_exc: Exception | None = None
    for trust_env in (False, True):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            resp = sess.get(CSI_ZZ1000_XLS_URL, timeout=20)
            resp.raise_for_status()
            members = _parse_csi_members(resp.content)
            if len(members) != 1000:
                raise RuntimeError(f"Unexpected CSI 1000 member count: {len(members)}")
            return [
                {
                    "universe_id": "cn_zz1000",
                    "symbol": baostock_to_canonical(bs_code),
                    "market": "CN",
                    "name": name,
                }
                for bs_code, name in sorted(members.items())
            ]
        except Exception as exc:
            last_exc = exc
        finally:
            sess.close()
    assert last_exc is not None
    raise last_exc


def _parse_cached_payload(
    payload: dict[str, Any],
    *,
    list_date: str | None = None,
    open_dates: list[str] | tuple[str, ...] | None = None,
) -> tuple[pd.DataFrame, pd.DataFrame, str]:
    """Convert one cached symbol JSON payload into ready-to-insert bars & adjust_factors frames."""
    symbol = payload["symbol"]
    kind = payload.get("source_kind")
    if payload.get("bar_provider") == "tencent_mirror" and kind in (None, "", "eastmoney_raw", "tencent_mirror_raw"):
        bar_source = "tencent_mirror_raw"
    else:
        bar_source = str(kind or "baostock_raw")
    factor_source = "sina_hfq" if bar_source in ("eastmoney_raw", "tencent_mirror_raw") else "baostock_raw"
    bar_rows = payload.get("bars") or []
    bar_cols = payload.get("bar_cols") or []
    if not bar_rows or not bar_cols:
        return pd.DataFrame(), pd.DataFrame(), bar_source

    bars = pd.DataFrame(bar_rows, columns=bar_cols).rename(
        columns={"date": "trade_date", "preclose": "pre_close", "turn": "turnover_pct"}
    )
    for col in ("open", "high", "low", "close", "pre_close", "volume", "amount", "turnover_pct"):
        if col in bars.columns:
            bars[col] = pd.to_numeric(bars[col], errors="coerce")
        else:
            bars[col] = None
    bars = bars.dropna(subset=["open", "high", "low", "close"])
    if bars.empty:
        return pd.DataFrame(), pd.DataFrame(), bar_source

    bars["amount"] = bars["amount"].fillna(0.0)
    is_st_col = bars["isST"].eq("1") if "isST" in bars.columns else pd.Series(False, index=bars.index)
    tradestatus = bars.get("tradestatus", pd.Series("", index=bars.index))
    bars["is_suspended"] = tradestatus.eq("0") | (~tradestatus.isin(["0", "1"]) & bars["volume"].eq(0))
    board = infer_cn_board_type(symbol, False)
    effective_list_date = list_date or payload.get("list_date")
    up_lim, dn_lim = compute_cn_limits_vectorized(
        bars["pre_close"],
        board,
        is_st_col,
        trade_dates=bars["trade_date"],
        list_date=effective_list_date,
        open_dates=open_dates,
    )
    bars["up_limit"] = up_lim
    bars["down_limit"] = dn_lim
    bars["symbol"] = symbol
    bars["market"] = "CN"
    bars["source"] = bar_source
    bars["trade_date"] = pd.to_datetime(bars["trade_date"]).dt.date
    bars = bars.drop_duplicates(subset=["symbol", "trade_date"], keep="last")
    bars = bars[
        [
            "symbol",
            "market",
            "trade_date",
            "open",
            "high",
            "low",
            "close",
            "pre_close",
            "volume",
            "amount",
            "turnover_pct",
            "is_suspended",
            "up_limit",
            "down_limit",
            "source",
        ]
    ]

    first_bar_date = str(bars["trade_date"].min())
    anchor_date = payload.get("list_date") or first_bar_date
    if anchor_date > first_bar_date:
        anchor_date = first_bar_date

    adj_rows = payload.get("factors") or []
    adj_cols = payload.get("adj_cols") or []
    factors = pd.DataFrame()
    if adj_rows and adj_cols:
        factors = pd.DataFrame(adj_rows, columns=adj_cols).rename(
            columns={
                "dividOperateDate": "trade_date",
                "foreAdjustFactor": "qfq_factor",
                "backAdjustFactor": "hfq_factor",
            }
        )
        for col in ("qfq_factor", "hfq_factor"):
            factors[col] = pd.to_numeric(factors[col], errors="coerce")
        factors = factors.dropna(subset=["trade_date", "hfq_factor"])
        factors = factors[factors["hfq_factor"] > 0.0]

    if factors.empty:
        factors = pd.DataFrame(
            [
                {
                    "symbol": symbol,
                    "trade_date": date.fromisoformat(anchor_date[:10]),
                    "qfq_factor": 1.0,
                    "hfq_factor": 1.0,
                    "source": factor_source,
                }
            ]
        )
    else:
        factors = factors.copy()
        factors["symbol"] = symbol
        factors["source"] = factor_source
        factors["trade_date"] = pd.to_datetime(factors["trade_date"]).dt.date
        factors["qfq_factor"] = factors["qfq_factor"].fillna(1.0)
        factors = factors.sort_values("trade_date", kind="stable").drop_duplicates(
            subset=["symbol", "trade_date"], keep="last"
        )
        min_f_date = factors["trade_date"].min()
        anchor_d = date.fromisoformat(anchor_date[:10])
        if min_f_date > anchor_d:
            first_row = factors.iloc[0]
            qfq_anchor = float(first_row["qfq_factor"]) / float(first_row["hfq_factor"])
            anchor_frame = pd.DataFrame(
                [
                    {
                        "symbol": symbol,
                        "trade_date": anchor_d,
                        "qfq_factor": qfq_anchor if qfq_anchor > 0 else 1.0,
                        "hfq_factor": 1.0,
                        "source": factor_source,
                    }
                ]
            )
            factors = pd.concat([anchor_frame, factors], ignore_index=True)
        factors = factors[["symbol", "trade_date", "qfq_factor", "hfq_factor", "source"]]

    for frame in (bars, factors):
        frame.attrs.update({k: payload.get(k) for k in ("repair_version", "volume_contract_version", "volume_unit")})
    return bars, factors, bar_source


def _bulk_commit_chunk(
    store: DuckDBStore,
    bar_frames: list[pd.DataFrame],
    factor_frames: list[pd.DataFrame],
) -> tuple[int, int]:
    now_iso = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
    source_levels = pd.DataFrame(RAW_SOURCE_PRIORITY.items(), columns=["source", "priority"])
    written_bars = 0
    with store.transaction():
        version, _ = active_repair(store.conn)
        verified = repaired_bars(store.conn)
        verified_symbols = {symbol for symbol, _ in verified}
        allowed = []
        blocked = set()
        for frame in bar_frames:
            for symbol, group in frame.groupby("symbol", sort=False):
                if stale_metadata(frame.attrs, version):
                    blocked.add(symbol)
                    continue
                if symbol in verified_symbols:
                    group = group.reset_index(drop=True).astype({"volume": float, "amount": float})
                    for index, day in group["trade_date"].items():
                        verified_pair = verified.get((symbol, str(day)[:10]))
                        if verified_pair is not None:
                            group.loc[index, ["volume", "amount"]] = verified_pair
                allowed.append(group)
        bars_df = pd.concat(allowed, ignore_index=True) if allowed else pd.DataFrame()
        valid_factors = [frame for frame in factor_frames if not stale_metadata(frame.attrs, version)]
        factors_df = pd.concat(valid_factors, ignore_index=True) if valid_factors else pd.DataFrame()
        if blocked:
            if not bars_df.empty:
                bars_df = bars_df[~bars_df.symbol.isin(blocked)]
            if not factors_df.empty:
                factors_df = factors_df[~factors_df.symbol.isin(blocked)]
        if not bars_df.empty:
            store.conn.register("_tmp_cn_bars", bars_df)
            store.conn.register("_cn_source_levels", source_levels)
            try:
                # Preserve existing higher-priority source rows and repaired rows while replacing same/lower priority
                store.conn.execute(
                    """CREATE OR REPLACE TEMP TABLE _tmp_cn_bars_promoted AS
                       SELECT t.* FROM _tmp_cn_bars t
                       LEFT JOIN bars_daily b ON b.symbol = t.symbol AND b.trade_date = t.trade_date
                       LEFT JOIN _cn_source_levels bl ON b.source = bl.source
                       LEFT JOIN _cn_source_levels tl ON t.source = tl.source
                       WHERE b.symbol IS NULL OR coalesce(tl.priority, 60) >= coalesce(bl.priority, 0)"""
                )
                store.conn.execute(
                    """DELETE FROM bars_daily b WHERE symbol IN (SELECT DISTINCT symbol FROM _tmp_cn_bars)
                       AND (EXISTS (SELECT 1 FROM _tmp_cn_bars_promoted t
                                    WHERE t.symbol=b.symbol AND t.trade_date=b.trade_date)
                            OR (NOT EXISTS (SELECT 1 FROM meta_repaired_bars r
                                            WHERE r.symbol=b.symbol AND r.trade_date=b.trade_date
                                              AND r.market=b.market)
                                AND coalesce((SELECT priority FROM _cn_source_levels WHERE source=b.source), 0)
                                    <= (SELECT max(coalesce(tl.priority, 60)) FROM _tmp_cn_bars t
                                        LEFT JOIN _cn_source_levels tl ON t.source=tl.source
                                        WHERE t.symbol=b.symbol)))"""
                )
                store.conn.execute("INSERT INTO bars_daily SELECT * FROM _tmp_cn_bars_promoted")
                written_bars = store.conn.execute("SELECT COUNT(*) FROM _tmp_cn_bars_promoted").fetchone()[0]
                store.conn.execute("DROP TABLE IF EXISTS _tmp_cn_bars_promoted")
                store.conn.execute(
                    """
                    INSERT OR REPLACE INTO sync_log
                        (symbol, freq, market, min_date, max_date, row_count, source, updated_at)
                    SELECT symbol, '1d', 'CN',
                           CAST(MIN(trade_date) AS VARCHAR),
                           CAST(MAX(trade_date) AS VARCHAR),
                           COUNT(*),
                           ANY_VALUE(source),
                           ?
                    FROM bars_daily WHERE symbol IN (SELECT DISTINCT symbol FROM _tmp_cn_bars)
                    GROUP BY symbol
                    """,
                    [now_iso],
                )
            finally:
                store.conn.unregister("_cn_source_levels")
                store.conn.unregister("_tmp_cn_bars")
        if not factors_df.empty:
            store.conn.register("_tmp_cn_factors", factors_df)
            try:
                store.conn.execute(
                    "DELETE FROM adjust_factors WHERE symbol IN (SELECT DISTINCT symbol FROM _tmp_cn_factors)"
                )
                store.conn.execute("INSERT INTO adjust_factors SELECT * FROM _tmp_cn_factors")
            finally:
                store.conn.unregister("_tmp_cn_factors")

    return int(written_bars), len(factors_df)


def sync_cn_all(
    data_dir: str | Path,
    *,
    start_date: str = "2023-01-01",
    end_date: str | None = None,
    workers: int = 16,
    commit_chunk: int = 350,
    sync_zz1000_roster: bool = True,
    force_download: bool = False,
    use_single_file_staging: bool = True,
) -> dict[str, Any]:
    """Download all SH+SZ ordinary A-shares (listed + delisted) and bulk-commit into DuckDB.

    Network downloads, decompression, and DataFrame parsing run completely OUTSIDE the DuckDB
    write lock so concurrent readers are never blocked during sync.
    """
    t0 = time.time()
    data_path = Path(data_dir).expanduser().resolve()
    cache_dir = data_path / "cn_all_cache"
    cache_dir.mkdir(parents=True, exist_ok=True)
    staging = _CnAllStagingStore(cache_dir) if use_single_file_staging else None

    target_end = (end_date or date.today().isoformat())[:10]
    open_days = _fetch_cn_calendar_eastmoney(start_date[:10], target_end)
    latest_open = open_days[-1]

    catalog = _fetch_eastmoney_all_a_catalog(latest_open)
    print(
        f"[cn_all] catalog fetched from EastMoney: {len(catalog)} SH+SZ ordinary A-shares "
        f"(listed={sum(not r['is_delisted'] for r in catalog)}, delisted_all={sum(r['is_delisted'] for r in catalog)}) "
        f"for {start_date}..{latest_open}",
        flush=True,
    )

    with DuckDBStore(data_path, read_only=True) as reader:
        active = active_repair(reader.conn)

    staging_index = staging.load_index() if staging is not None else {}

    def _peek_cache_status(rec: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        if force_download:
            return rec, True
        sym = rec["symbol"]
        # 1) O(1) index check in single-file staging store (no gzip open!)
        meta_row = staging_index.get(sym)
        if meta_row is not None:
            need = meta_row.get("symbol") != sym or stale_metadata(meta_row, active[0])
            if not need:
                is_empty_old_delist = rec["is_delisted"] and meta_row.get("bar_count", 0) == 0
                if not is_empty_old_delist:
                    eff_end = meta_row.get("delist_date") or latest_open
                    if meta_row.get("end_date", "") < eff_end or meta_row.get("start_date", "9999") > max(
                        start_date[:10], rec["list_date"]
                    ):
                        need = True
            return rec, need
        # 2) Fallback to legacy per-symbol .json.gz cache if present
        cpath = cache_dir / f"{sym}.json.gz"
        if not cpath.exists():
            return rec, True
        try:
            with gzip.open(cpath, "rb") as fh:
                peek = _fast_json_loads(fh.read())
            need = peek.get("symbol") != sym or stale_metadata(peek, active[0])
            is_empty_old_delist = rec["is_delisted"] and len(peek.get("bars") or []) == 0
            if not is_empty_old_delist:
                eff_end = peek.get("delist_date") or latest_open
                if peek.get("end_date", "") < eff_end or peek.get("start_date", "9999") > max(
                    start_date[:10], rec["list_date"]
                ):
                    need = True
            return rec, need
        except Exception:
            return rec, True

    tasks: list[dict[str, Any]] = []
    cached_ok = 0
    # Parallel cache inspection when falling back to legacy .json.gz files
    if not staging_index and not force_download and len(catalog) > 64:
        with ThreadPoolExecutor(max_workers=min(8, max(2, workers))) as pool:
            checked = list(pool.map(_peek_cache_status, catalog))
    else:
        checked = [_peek_cache_status(rec) for rec in catalog]

    for rec, need in checked:
        cpath = cache_dir / f"{rec['symbol']}.json.gz"
        if need:
            tasks.append(
                {
                    "symbol": rec["symbol"],
                    "secid": rec["secid"],
                    "sina_code": rec["sina_code"],
                    "start_date": start_date[:10],
                    "end_date": latest_open,
                    "list_date": rec["list_date"],
                    "is_delisted": rec["is_delisted"],
                    "cache_path": str(cpath),
                    "repair_version": active[0],
                    "_staging": staging,
                }
            )
        else:
            cached_ok += 1

    print(
        f"[cn_all] download queue: {len(tasks)} pending, {cached_ok} cached (threads={workers})",
        flush=True,
    )

    failed: dict[str, str] = {}
    if tasks:
        no_retry = set()
        td = time.time()
        with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
            futures = {pool.submit(_fetch_one_symbol_em_sina, t): t["symbol"] for t in tasks}
            done_cnt = 0
            for fut in as_completed(futures):
                sym = futures[fut]
                done_cnt += 1
                try:
                    fut.result()
                except Exception as exc:
                    failed[sym] = str(exc)
                    if getattr(exc, "no_retry", False):
                        no_retry.add(sym)
                if done_cnt % 400 == 0 or done_cnt == len(tasks):
                    el = max(time.time() - td, 0.1)
                    rate = done_cnt / el
                    eta = (len(tasks) - done_cnt) / max(rate, 0.01)
                    sample_err = f" sample={next(iter(failed.values()))[:80]}" if failed else ""
                    print(
                        f"[cn_all] downloaded {done_cnt}/{len(tasks)} "
                        f"({rate:.1f} sym/s, ETA {eta/60:.1f}m, failed={len(failed)}{sample_err})",
                        flush=True,
                    )

        retry_tasks = [t for t in tasks if t["symbol"] in failed and t["symbol"] not in no_retry]
        if retry_tasks:
            print(f"[cn_all] retrying {len(retry_tasks)} failed symbols...", flush=True)
            still_failed = {sym: failed[sym] for sym in no_retry}
            with ThreadPoolExecutor(max_workers=min(4, max(1, workers))) as pool:
                futures = {pool.submit(_fetch_one_symbol_em_sina, t): t["symbol"] for t in retry_tasks}
                for fut in as_completed(futures):
                    sym = futures[fut]
                    try:
                        fut.result()
                    except Exception as exc:
                        still_failed[sym] = str(exc)
            failed = still_failed
            print(f"[cn_all] retry finished; remaining failed={len(failed)}", flush=True)

    # Fetch official CN index rosters (CSI 1000 / SSE Composite / ChiNext / STAR 50) before DuckDB write lock
    zz1000_members: list[dict[str, Any]] = []
    zz1000_error: str | None = None
    extra_cn_rosters: dict[str, list[dict[str, Any]]] = {}
    if sync_zz1000_roster:
        try:
            zz1000_members = _fetch_csi_zz1000_roster()
            print(f"[cn_all] fetched official CSI 1000 roster: {len(zz1000_members)} members", flush=True)
        except Exception as exc:
            zz1000_error = str(exc)
            print(f"[cn_all] warning: CSI 1000 roster fetch failed: {exc}", flush=True)
        for uid in ("cn_sh", "cn_cyb", "cn_kc50"):
            try:
                rows = fetch_official_cn_index_roster(uid)
                if rows:
                    extra_cn_rosters[uid] = rows
                    print(f"[cn_all] fetched official {uid} roster: {len(rows)} members", flush=True)
            except Exception as exc:
                print(f"[cn_all] warning: {uid} roster fetch failed: {exc}", flush=True)

    # Parse staged/cached payloads in parallel chunks OUTSIDE the DuckDB write lock;
    # acquire the DuckDB write lock ONLY for the brief pure-SQL bulk commit per chunk!
    print("[cn_all] bulk-committing metadata, universes, bars, and adjust_factors to DuckDB...", flush=True)
    tc = time.time()
    active_meta_rows: list[dict[str, Any]] = []
    active_cn_all_rows: list[dict[str, Any]] = []
    active_delisted_count = 0
    active_listed_count = 0
    bars_written = 0
    factors_written = 0
    symbols_committed = 0
    now_iso = datetime.now(timezone.utc).isoformat()
    repair_ver = active[0]

    def _parse_one_record(
        rec: dict[str, Any], staged_payload: dict[str, Any] | None
    ) -> tuple[str, pd.DataFrame | None, pd.DataFrame | None, dict[str, Any] | None, dict[str, Any] | None, bool, str | None]:
        sym = rec["symbol"]
        payload = staged_payload
        if payload is None:
            cpath = cache_dir / f"{sym}.json.gz"
            if not cpath.exists():
                return sym, None, None, None, None, False, None
            try:
                with gzip.open(cpath, "rb") as fh:
                    payload = _fast_json_loads(fh.read())
            except Exception as exc:
                return sym, None, None, None, None, False, f"commit parse error: {exc}"
        try:
            if payload.get("symbol") != sym or stale_metadata(payload, repair_ver):
                return sym, None, None, None, None, False, "stale cache"
            list_d = payload.get("list_date") or rec["list_date"]
            bdf, fdf, _src = _parse_cached_payload(payload, list_date=list_d, open_dates=open_days)
            if bdf.empty:
                return sym, None, None, None, None, False, None
            delist_d = payload.get("delist_date") or None
            if rec["is_delisted"] and not delist_d:
                delist_d = str(bdf["trade_date"].max())
            meta = build_default_meta(sym, "CN")
            meta.update(
                name=rec["name"],
                board_type=infer_cn_board_type(sym, False),
                list_date=list_d,
                delist_date=delist_d,
                is_st=("ST" in rec["name"].upper()),
            )
            cn_row = {
                "universe_id": "cn_all",
                "symbol": sym,
                "market": "CN",
                "name": rec["name"],
                "list_date": list_d,
                "delist_date": delist_d,
                "updated_at": now_iso,
            }
            return sym, bdf, fdf, meta, cn_row, bool(delist_d), None
        except Exception as exc:
            return sym, None, None, None, None, False, f"commit parse error: {exc}"

    step = max(50, int(commit_chunk))
    parse_workers = min(8, max(2, workers))
    with ThreadPoolExecutor(max_workers=parse_workers) as parse_pool:
        for chunk_start in range(0, len(catalog), step):
            chunk_recs = catalog[chunk_start : chunk_start + step]
            chunk_syms = [r["symbol"] for r in chunk_recs]
            staged_map = staging.get_payloads(chunk_syms) if staging is not None else {}

            # Parallel decompression + vectorized parsing completely OUTSIDE DuckDB write lock
            parsed_items = list(
                parse_pool.map(lambda r: _parse_one_record(r, staged_map.get(r["symbol"])), chunk_recs)
            )
            bar_batch: list[pd.DataFrame] = []
            factor_batch: list[pd.DataFrame] = []
            for sym, bdf, fdf, meta, cn_row, is_delist, err in parsed_items:
                if err is not None:
                    failed[sym] = err
                    continue
                if bdf is None or meta is None or cn_row is None:
                    continue
                if is_delist:
                    active_delisted_count += 1
                else:
                    active_listed_count += 1
                active_meta_rows.append(meta)
                active_cn_all_rows.append(cn_row)
                bar_batch.append(bdf)
                if fdf is not None and not fdf.empty:
                    factor_batch.append(fdf)
                symbols_committed += 1

            # Brief DuckDB write lock strictly for pure SQL bulk commit of ready DataFrames
            if bar_batch or factor_batch:
                with DuckDBStore(data_path, read_only=False) as store:
                    bw, fw = _bulk_commit_chunk(store, bar_batch, factor_batch)
                bars_written += bw
                factors_written += fw
                if symbols_committed % (step * 3) == 0 or chunk_start + step >= len(catalog):
                    print(
                        f"[cn_all] committed {symbols_committed} active symbols "
                        f"(bars={bars_written:,}, factors={factors_written:,})",
                        flush=True,
                    )

    # Final brief metadata & roster commit
    with DuckDBStore(data_path, read_only=False) as store:
        with store.transaction():
            store.upsert_calendar("CN", open_days, source="bar_inferred")
            store._upsert_frame(
                "security_meta",
                active_meta_rows,
                "symbol, market, currency, name, exchange, board_type, lot_size, allow_fractional, list_date, delist_date, is_st",
                ["symbol"],
            )
            store.conn.execute("DELETE FROM universe_members WHERE universe_id='cn_all' "
                               "AND symbol NOT IN (SELECT unnest(?::VARCHAR[]))", [list(failed)])
            store.upsert_universe_members(active_cn_all_rows, "cn_all")
            if zz1000_members:
                store.conn.execute("DELETE FROM universe_members WHERE universe_id = 'cn_zz1000'")
                store.upsert_universe_members(zz1000_members, "cn_zz1000")
            for uid, roster_rows in extra_cn_rosters.items():
                store.conn.execute("DELETE FROM universe_members WHERE universe_id = ?", [uid])
                store.upsert_universe_members(roster_rows, uid)
            store.conn.execute(
                """
                UPDATE universe_members u
                SET list_date = coalesce(m.list_date, u.list_date),
                    delist_date = coalesce(m.delist_date, u.delist_date)
                FROM security_meta m
                WHERE u.market = 'CN' AND u.symbol = m.symbol
                """
            )

        uni_summary = store.get_universe_summary()

    elapsed = round(time.time() - t0, 1)
    print(f"[cn_all] DONE in {elapsed}s (commit took {time.time()-tc:.1f}s)", flush=True)
    return {
        "ok": len(failed) < max(50, int(len(catalog) * 0.02)),
        "startDate": start_date[:10],
        "endDate": latest_open,
        "totalCatalog": len(catalog),
        "totalUniverse": len(active_cn_all_rows),
        "listedCount": active_listed_count,
        "delistedCount": active_delisted_count,
        "symbolsCommitted": symbols_committed,
        "barsWritten": bars_written,
        "factorsWritten": factors_written,
        "failedCount": len(failed),
        "failedSamples": [{"symbol": k, "error": v} for k, v in list(failed.items())[:20]],
        "zz1000Count": len(zz1000_members),
        "zz1000Error": zz1000_error,
        "elapsedSec": elapsed,
        "universes": uni_summary,
    }
