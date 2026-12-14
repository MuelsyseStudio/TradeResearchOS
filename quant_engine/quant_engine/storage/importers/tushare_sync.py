"""Reserved paid adapter: Tushare Pro (supports Token + custom API Base URL proxy)."""

from __future__ import annotations

from typing import Any

import pandas as pd
import requests

from ...protocol import infer_cn_board_type
from ..calendar import build_default_meta
from ..duckdb_store import DuckDBStore
from .baostock_sync import (
    CN_INDEX_CODES,
    _normalize_iso_date,
    cn_ipo_no_limit_trading_days,
    compute_cn_limits_vectorized,
    load_cn_open_dates,
    resolve_cn_list_date,
)


def sync_tushare_symbol(
    store: DuckDBStore,
    symbol: str,
    start_date: str,
    end_date: str,
    token: str,
    api_base_url: str = "https://api.tushare.pro",
    *,
    list_date: str | None = None,
    open_dates=None,
) -> dict[str, Any]:
    """Fetch CN daily bars via Tushare Pro HTTP API (supports custom proxy base URL)."""
    if not token or not token.strip():
        raise ValueError("Tushare Pro Token 未配置，请在「数据源管理」填入 Token 后重试")

    url = (api_base_url or "https://api.tushare.pro").strip()
    is_index = symbol in CN_INDEX_CODES
    api_name = "index_daily" if is_index else "daily"
    payload = {
        "api_name": api_name,
        "token": token.strip(),
        "params": {
            "ts_code": symbol,
            "start_date": start_date[:10].replace("-", ""),
            "end_date": end_date[:10].replace("-", ""),
        },
        "fields": "ts_code,trade_date,open,high,low,close,pre_close,vol,amount",
    }
    resp = requests.post(url, json=payload, timeout=12)
    resp.raise_for_status()
    res = resp.json()
    if res.get("code") != 0:
        raise RuntimeError(f"Tushare API error ({res.get('code')}): {res.get('msg')}")

    data = res.get("data") or {}
    fields = data.get("fields") or []
    items = data.get("items")
    if not isinstance(items, list):
        raise ValueError("Tushare 成功响应缺少 items 行情数组")
    if not items:
        return {"symbol": symbol, "rows": 0, "source": "tushare", "verifiedEmpty": True}

    idx = {f: i for i, f in enumerate(fields)}
    recs = []
    for row in items:
        td = str(row[idx["trade_date"]])
        dt_str = f"{td[:4]}-{td[4:6]}-{td[6:8]}"
        # Tushare daily vol is in lots (手), amount is in thousand CNY (千元)
        vol_shares = float(row[idx["vol"]] or 0.0) * (100.0 if not is_index else 1.0)
        amt_cny = float(row[idx["amount"]] or 0.0) * 1000.0
        recs.append(
            {
                "trade_date": dt_str,
                "open": float(row[idx["open"]]),
                "high": float(row[idx["high"]]),
                "low": float(row[idx["low"]]),
                "close": float(row[idx["close"]]),
                "pre_close": float(row[idx["pre_close"]]) if row[idx["pre_close"]] is not None else None,
                "volume": vol_shares,
                "amount": amt_cny,
                "turnover_pct": None,
                "is_suspended": (not is_index) and vol_shares <= 0,
            }
        )
    df = pd.DataFrame(recs).sort_values("trade_date").reset_index(drop=True)
    effective_list_date: str | None = None
    if not is_index:
        board_type = infer_cn_board_type(symbol, False)
        effective_list_date = resolve_cn_list_date(store, symbol, list_date=list_date)
        eff_open_dates = open_dates
        if (
            eff_open_dates is None
            and effective_list_date
            and cn_ipo_no_limit_trading_days(board_type, effective_list_date) > 0
        ):
            eff_open_dates = load_cn_open_dates(
                store,
                list_date=effective_list_date,
                end_date=str(df["trade_date"].max())[:10],
            )
        up_lim, dn_lim = compute_cn_limits_vectorized(
            df["pre_close"],
            board_type,
            False,
            is_index=False,
            trade_dates=df["trade_date"],
            list_date=effective_list_date,
            open_dates=eff_open_dates,
        )
        df["up_limit"] = up_lim
        df["down_limit"] = dn_lim
    else:
        df["up_limit"] = None
        df["down_limit"] = None
    with store.transaction():
        if not store.query_security_meta([symbol]).get(symbol):
            meta = build_default_meta(symbol, "CN")
            if effective_list_date:
                meta["list_date"] = _normalize_iso_date(effective_list_date)
            store.upsert_security_meta(meta)
        count = store.upsert_daily_bars(df, symbol, "CN", "tushare")
    return {"symbol": symbol, "rows": count, "source": "tushare"}
