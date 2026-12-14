"""Import daily and intraday OHLCV rows from a user-configured REST gateway."""

from __future__ import annotations

import math
import re
from typing import Any

import pandas as pd
import requests

from .eastmoney_guard import guarded_eastmoney_request

from ..calendar import build_default_meta
from ..duckdb_store import DuckDBStore


MARKET_TIMEZONES = {
    "CN": "Asia/Shanghai", "HK": "Asia/Hong_Kong", "TW": "Asia/Taipei", "JP": "Asia/Tokyo",
    "KR": "Asia/Seoul", "US": "America/New_York", "UK": "Europe/London", "DE": "Europe/Berlin",
    "FR": "Europe/Paris", "CRYPTO": "UTC",
}


def _bar_timestamp(row, market, intraday):
    day = row.get("trade_date") or row.get("date")
    value = day
    if intraday or day is None:
        value = next((row[k] for k in ("bar_time", "datetime", "timestamp", "time", "t")
                      if row.get(k) is not None), day)
    text = str(value).strip()
    if re.fullmatch(r"\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?", text) and day:
        text = f"{day} {text}"
    epoch = re.fullmatch(r"\d{10}|\d{13}", text)
    if epoch:
        stamp = pd.to_datetime(int(text), unit="s" if len(text) == 10 else "ms", utc=True)
    else:
        if intraday and not re.search(r"\d[T ]\d{1,2}:\d{2}", text):
            raise ValueError("自定义分钟行情缺少包含日期和时分的时间戳")
        stamp = pd.Timestamp(text)
    if pd.isna(stamp):
        raise ValueError("自定义行情网关返回无效日期")
    if stamp.tzinfo is not None:
        if intraday:
            zone = MARKET_TIMEZONES.get(market)
            if zone:
                stamp = stamp.tz_convert(zone)
            elif epoch:
                raise ValueError(f"{market} 分钟行情无法从 Unix 时间戳确定交易所时区，请提供带当地 UTC 偏移的 bar_time")
        stamp = stamp.tz_localize(None)
    return stamp


def sync_custom_rest_symbol(
    store: DuckDBStore,
    symbol: str,
    market: str,
    start_date: str,
    end_date: str,
    base_url: str,
    path_template: str = "/api/history?symbol={symbol}&start={start}&end={end}&freq={freq}",
    api_key: str = "",
    auth_header_name: str = "Authorization",
    auth_header_prefix: str = "Bearer ",
    freq: str = "1d",
) -> dict[str, Any]:
    """Fetch standard OHLCV JSON rows from any user-configured REST gateway."""
    if not base_url:
        raise ValueError("自定义历史数据网关 Base URL 未配置")

    path = (
        path_template.replace("{symbol}", symbol)
        .replace("{code}", symbol.split(".")[0])
        .replace("{start}", start_date[:10])
        .replace("{end}", end_date[:10])
        .replace("{freq}", freq)
        .replace("{token}", api_key or "")
    )
    url = path if path.startswith(("http://", "https://")) else f"{base_url.rstrip('/')}/{path.lstrip('/')}"
    headers = {"Accept": "application/json", "User-Agent": "SecondaryResearchWorkbench-Quant/0.1"}
    if auth_header_name and api_key:
        headers[auth_header_name] = f"{auth_header_prefix}{api_key}"

    resp = guarded_eastmoney_request(requests.get, url, headers=headers, timeout=12)
    resp.raise_for_status()
    payload = resp.json()
    rows = payload
    if isinstance(payload, dict):
        if payload.get("error") or payload.get("ok") is False:
            raise ValueError("自定义行情网关返回业务错误")
        rows = next((payload[k] for k in ("bars", "results", "data") if isinstance(payload.get(k), list)), None)
    if not isinstance(rows, list):
        raise ValueError("自定义行情网关缺少可识别的行情数组")
    if not rows:
        return {"symbol": symbol, "rows": 0, "source": "custom_rest", "verifiedEmpty": True}

    intraday = freq != "1d"
    recs = []
    for r in rows:
        stamp = _bar_timestamp(r, market, intraday)
        day = stamp.date().isoformat()
        if day < start_date[:10] or day > end_date[:10]:
            continue
        recs.append(
            {
                "bar_time" if intraday else "trade_date": stamp if intraday else day,
                "open": float(r.get("open", r.get("o"))),
                "high": float(r.get("high", r.get("h"))),
                "low": float(r.get("low", r.get("l"))),
                "close": float(r.get("close", r.get("c"))),
                "pre_close": float(r["pre_close"]) if r.get("pre_close") is not None else None,
                "volume": float(r.get("volume", r.get("v", 0.0))),
                "amount": float(r.get("amount", r.get("amt", 0.0))),
            }
        )
    if not recs:
        raise ValueError("自定义行情网关的非空记录中没有请求区间内的行情")
    frame = pd.DataFrame(recs)
    if intraday:
        for row in recs:
            low, opening, close, high = row["low"], row["open"], row["close"], row["high"]
            if not (0 < low <= opening <= high and low <= close <= high and math.isfinite(high)):
                raise ValueError(f"自定义分钟行情 {row['bar_time']} 的 OHLC 无效")
    with store.transaction():
        if symbol not in store.query_security_meta([symbol]):
            store.upsert_security_meta(build_default_meta(symbol, market))
        if intraday:
            count = store.upsert_minute_bars(frame, symbol, market, freq, "custom_rest")
        else:
            count = store.upsert_daily_bars(frame, symbol, market, "custom_rest")
    return {"symbol": symbol, "rows": count, "source": "custom_rest"}
