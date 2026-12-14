"""Read-only research views of the reviewed November 2026 RQAlpha stocks bundle.

The file hashes, not a vendor name or a symbol/date join, define the scope.
Neither an adjusted frame nor another export can enter the public reader.
"""
from __future__ import annotations

from collections import Counter
from contextlib import contextmanager
from datetime import date
import hashlib
from pathlib import Path
import re

import numpy as np
import pandas as pd

STOCKS_SHA256 = "ba0123d647cb12d5ae00c1e719dbd30320f69aad45c2c8f405bc06f8d39168d1"
CALENDAR_SHA256 = "57dd7f539d1cdbefb528978a6c7bd79b118790f933ce63c37b10747b999f9585"
USES = ("price", "positive-volume", "liquidity")
TOLERANCE = 0.005  # half a cent, matching the original incident audit


def _verify(file, expected):
    digest = hashlib.sha256()
    for chunk in iter(lambda: file.read(2**20), b""):
        digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f"未核定的数据版本，拒绝套用量额隔离：{Path(file.name).name}")
    file.seek(0)


@contextmanager
def _open_package(folder):
    path = Path(folder)
    with (path / "trading_dates.npy").open("rb") as f:
        _verify(f, CALENDAR_SHA256)
        calendar = np.load(f, allow_pickle=False)
    with (path / "stocks.h5").open("rb") as f:
        _verify(f, STOCKS_SHA256)
        try:
            import h5py
        except ImportError as exc:
            raise RuntimeError("该离线命令需要已有的 h5py 读取环境") from exc
        with h5py.File(f, "r") as stocks:
            yield calendar, stocks


def _check(rows):
    v, a = rows["volume"], rows["total_turnover"]
    lo, hi = rows["low"], rows["high"]
    checked = (np.isfinite(v) & np.isfinite(a) & np.isfinite(lo) & np.isfinite(hi)
               & (v > 0) & (a > 0) & (lo > 0) & (hi >= lo))
    average = np.divide(a, v, where=checked, out=np.full(len(v), np.nan))
    bad = checked & ((average < lo - TOLERANCE) | (average > hi + TOLERANCE))
    return checked, bad, average


def _positions(calendar, rows):
    days = rows["datetime"] // 1000000
    pos = np.searchsorted(calendar, days)
    if (pos >= len(calendar)).any() or not np.array_equal(calendar[pos], days) or (np.diff(pos) <= 0).any():
        raise ValueError("日线日期重复、乱序或不在随包日历中")
    return pos


def _iso(n):
    value = str(int(n))
    return f"{value[:4]}-{value[4:6]}-{value[6:]}"


def _symbol(code):
    ticker, exchange = code.split(".")
    return ticker + "." + {"XSHG": "SH", "XSHE": "SZ"}[exchange]


def _scan(calendar, stocks):
    counts = Counter()
    exceptions = []
    rows_seen = 0
    for code in stocks:
        rows = stocks[code][:]
        pos = _positions(calendar, rows)
        checked, bad, average = _check(rows)
        rows_seen += len(rows)
        counts.update(calendar[pos[checked]].tolist())
        for i in np.flatnonzero(bad):
            row = rows[i]
            last = pos[i] + 64
            exceptions.append(dict(
                symbol=_symbol(code), trade_date=_iso(calendar[pos[i]]), raw_code=code,
                low=float(row["low"]), high=float(row["high"]), volume=float(row["volume"]),
                amount=float(row["total_turnover"]), implied_price=float(average[i]),
                reason="量额隐含均价越界", price_allowed=1, positive_volume_allowed=1,
                liquidity_allowed=0, lookback65_end=_iso(calendar[last]) if last < len(calendar) else None,
            ))
    exceptions.sort(key=lambda item: (item["trade_date"], item["symbol"]))
    hits = Counter(item["trade_date"] for item in exceptions)
    dates = {_iso(k): count for k, count in counts.items()}
    total = sum(counts.values())
    summary = dict(
        sha256=STOCKS_SHA256, calendar_sha256=CALENDAR_SHA256, rows=rows_seen,
        checked=total, unchecked=rows_seen - total, isolated=len(exceptions),
        symbols=len({item["symbol"] for item in exceptions}), total_symbols=len(stocks),
        days=[dict(trade_date=k, checked=dates[k], isolated=v) for k, v in sorted(hits.items())],
    )
    return summary, exceptions


def audit_package(folder):
    """Return counts and raw evidence. Do not feed evidence columns into liquidity factors."""
    with _open_package(folder) as (calendar, stocks):
        return _scan(calendar, stocks)


def _window_count(mask, positions, sessions, lookback):
    # Missing sessions must not silently turn N sessions into N observations.
    sums = np.zeros(sessions + 1, dtype=np.int64)
    sums[positions + 1] = mask
    np.cumsum(sums, out=sums)
    return sums[positions + 1] - sums[np.maximum(0, positions + 1 - lookback)]


def _view(calendar, rows, symbol, use, lookback):
    if use not in USES or type(lookback) is not int or not 1 <= lookback <= len(calendar):
        raise ValueError("用途或回看交易日数无效")
    positions = _positions(calendar, rows)
    checked, bad, _ = _check(rows)
    clean = checked & ~bad
    prices = np.column_stack([rows[c] for c in ("open", "high", "low", "close")])
    price_ok = (np.isfinite(prices).all(axis=1) & (prices > 0).all(axis=1)
                & (rows["low"] == prices.min(axis=1)) & (rows["high"] == prices.max(axis=1)))
    positive = np.isfinite(rows["volume"]) & (rows["volume"] > 0)
    valid = price_ok.copy()
    if use == "positive-volume":
        valid &= positive
    if use == "liquidity":
        valid &= clean
    result = pd.DataFrame({
        "symbol": symbol, "trade_date": [_iso(x) for x in calendar[positions]],
        "open": rows["open"], "high": rows["high"], "low": rows["low"], "close": rows["close"],
        "pre_close": rows["prev_close"], "up_limit": rows["limit_up"], "down_limit": rows["limit_down"],
        "positive_volume": positive, "liquidity_checked": checked, "isolated": bad,
        "liquidity_allowed": clean,
        "volume": np.where(clean, rows["volume"], np.nan),
        "amount": np.where(clean, rows["total_turnover"], np.nan),
        "usable_today": valid,
        "isolated_in_window": _window_count(bad, positions, len(calendar), lookback),
        "usable_window": _window_count(valid, positions, len(calendar), lookback) == lookback,
    })
    # No new turnover percentage is inferred from the raw package.
    return result


def research_bars(folder, symbol, *, use="liquidity", lookback=65, start=None, end=None):
    """Read one symbol, retaining the full history for warm-up before slicing.

    volume and amount exclude bad and unchecked rows regardless of use. Consume
    positive_volume for presence checks and usable_window for the selected use.
    Prices are not corrected. This does not certify tradability or suspensions.
    """
    if not re.fullmatch(r"[0-9]{6}[.](SH|SZ)", symbol):
        raise ValueError("使用六位证券代码和 .SH 或 .SZ")
    lo = date.fromisoformat(start).isoformat() if start else "0001-01-01"
    hi = date.fromisoformat(end).isoformat() if end else "9999-12-31"
    if lo > hi:
        raise ValueError("起始日不得晚于终止日")
    key = symbol[:6] + (".XSHG" if symbol.endswith(".SH") else ".XSHE")
    with _open_package(folder) as (calendar, stocks):
        if key not in stocks:
            raise ValueError(f"股票包不含 {symbol}")
        frame = _view(calendar, stocks[key][:], symbol, use, lookback)
    return frame.loc[frame.trade_date.between(lo, hi)].reset_index(drop=True)
