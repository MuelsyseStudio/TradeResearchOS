"""Offline universal CSV / Parquet history importer (compatible with TDX / QMT / JoinQuant / Exchange exports)."""

from __future__ import annotations

from pathlib import Path
from typing import Any

import numpy as np
import pandas as pd

from ..calendar import build_default_meta
from ..duckdb_store import DuckDBStore


DEFAULT_COL_ALIASES = {
    "trade_date": ["trade_date", "date", "日期", "时间", "datetime", "timestamp", "bar_time"],
    "open": ["open", "开盘", "开盘价"],
    "high": ["high", "最高", "最高价"],
    "low": ["low", "最低", "最低价"],
    "close": ["close", "收盘", "收盘价"],
    "pre_close": ["pre_close", "preclose", "昨收", "前收盘"],
    "volume": ["volume", "vol", "成交量", "总量"],
    "amount": ["amount", "amt", "成交额", "总额"],
    "turnover_pct": ["turnover_pct", "turnover", "换手率"],
}


def _resolve_col(df: pd.DataFrame, target: str, col_map: dict[str, str] | None) -> str | None:
    if col_map and col_map.get(target) in df.columns:
        return col_map[target]
    lower_cols = {str(c).strip().lower(): c for c in df.columns}
    for alias in DEFAULT_COL_ALIASES.get(target, [target]):
        if alias.lower() in lower_cols:
            return lower_cols[alias.lower()]
    return None


def import_csv_or_parquet(
    store: DuckDBStore,
    file_path: str | Path,
    symbol: str,
    market: str,
    freq: str = "1d",
    col_map: dict[str, str] | None = None,
    volume_multiplier: float = 1.0,
    name: str | None = None,
) -> dict[str, Any]:
    """Import local CSV or Parquet history bars directly into DuckDB."""
    p = Path(file_path).expanduser().resolve()
    if not p.exists():
        raise FileNotFoundError(f"历史数据文件不存在: {p}")

    if p.suffix.lower() in (".parquet", ".pq"):
        raw = pd.read_parquet(p)
    else:
        try:
            raw = pd.read_csv(p, encoding="utf-8-sig")
        except UnicodeDecodeError:
            raw = pd.read_csv(p, encoding="gbk")

    if raw.empty:
        return {"symbol": symbol, "rows": 0, "source": "csv_import"}

    c_date = _resolve_col(raw, "trade_date", col_map)
    c_open = _resolve_col(raw, "open", col_map)
    c_high = _resolve_col(raw, "high", col_map)
    c_low = _resolve_col(raw, "low", col_map)
    c_close = _resolve_col(raw, "close", col_map)
    c_vol = _resolve_col(raw, "volume", col_map)
    c_amt = _resolve_col(raw, "amount", col_map)
    c_pre = _resolve_col(raw, "pre_close", col_map)
    c_turn = _resolve_col(raw, "turnover_pct", col_map)

    action_fields = ("split_ratio", "cash_per_share", "pay_date", "recovery_per_share")
    action_columns = {field: _resolve_col(raw, field, col_map) for field in action_fields}
    has_actions = freq == "1d" and any(action_columns[k] for k in ("split_ratio", "cash_per_share", "recovery_per_share"))
    st_column = _resolve_col(raw, "is_st", col_map) if freq == "1d" and market == "CN" else None
    delist_column = _resolve_col(raw, "last_trade_date", col_map) if freq == "1d" else None
    has_bars = all([c_open, c_high, c_low, c_close])
    if not c_date or not (has_bars or has_actions or st_column or delist_column):
        raise ValueError(f"无法自动识别必需列 (date/open/high/low/close)，现有列: {list(raw.columns)}")

    day_bars = freq == "1d"
    key = "trade_date" if day_bars else "bar_time"
    out = pd.DataFrame()
    dates = pd.to_datetime(raw[c_date].astype(str), errors="coerce", format="mixed")
    out[key] = dates.dt.strftime("%Y-%m-%d" if day_bars else "%Y-%m-%d %H:%M:%S")
    for target, column in [("open", c_open), ("high", c_high), ("low", c_low), ("close", c_close)]:
        out[target] = pd.to_numeric(raw[column], errors="coerce") if has_bars else None
    out["volume"] = pd.to_numeric(raw[c_vol], errors="coerce").fillna(0) * float(volume_multiplier) if c_vol else 0.0
    out["amount"] = pd.to_numeric(raw[c_amt], errors="coerce") if c_amt else None
    if day_bars:
        out["pre_close"] = pd.to_numeric(raw[c_pre], errors="coerce") if c_pre else float("nan")
        out["turnover_pct"] = pd.to_numeric(raw[c_turn], errors="coerce") if c_turn else None
    out = out.dropna(subset=[key, "open", "high", "low", "close"]).drop_duplicates(key, keep="last").sort_values(key)
    actions = []
    if has_actions:
        for idx, row in raw.iterrows():
            values = {k: row[v] for k, v in action_columns.items() if v and pd.notna(row[v])}
            if not values:
                continue
            day = dates.loc[idx]
            if pd.isna(day):
                raise ValueError("公司行动需要有效生效日期")
            for field in ("split_ratio", "cash_per_share", "recovery_per_share"):
                if field in values:
                    value = float(values[field])
                    if not np.isfinite(value) or value < 0 or (field == "split_ratio" and value == 0):
                        raise ValueError(f"无效公司行动 {field}: {value}")
                    values[field] = value
            pay = pd.Timestamp(str(values["pay_date"])).date() if "pay_date" in values else None
            if values.get("cash_per_share") and (not pay or pay < day.date()):
                raise ValueError("现金分红需提供不早于除息日的 pay_date 到账日")
            actions.append([symbol, day.date(), values.get("split_ratio"), values.get("cash_per_share"),
                            pay, values.get("recovery_per_share"), "csv_import"])
    statuses = []
    if st_column:
        flags = {"true": True, "1": True, "1.0": True, "st": True, "是": True,
                 "false": False, "0": False, "0.0": False, "正常": False, "否": False}
        for idx, flag in raw[st_column].dropna().items():
            key = str(flag).strip().lower()
            if key not in flags or pd.isna(dates.loc[idx]):
                raise ValueError("历史 is_st 需填写有效交易日与 1/0")
            statuses.append({"trade_date": dates.loc[idx].date(), "is_st": flags[key]})
    delist_days = set()
    if delist_column:
        delist_days = {pd.Timestamp(str(value)).date() for value in raw[delist_column].dropna()}
        if len(delist_days) > 1:
            raise ValueError("同一标的不能有多个最后交易日")
    if out.empty and not (actions or statuses or delist_days):
        return {"symbol": symbol, "rows": 0, "source": "csv_import"}

    with store.transaction():
        if symbol not in store.query_security_meta([symbol]):
            store.upsert_security_meta(build_default_meta(symbol, market, name=name or symbol))
        if delist_days:
            last_trade = next(iter(delist_days))
            previous = store.query_security_meta([symbol])[symbol].get("delist_date")
            if pd.notna(previous) and str(previous)[:10] != last_trade.isoformat():
                raise ValueError("导入最后交易日与证券主档冲突，请核对资料")
            store.conn.execute("UPDATE security_meta SET delist_date=? WHERE symbol=?", [last_trade, symbol])
        if statuses:
            store.upsert_daily_valuation(statuses, symbol, market, "csv_import")
        if actions:
            store.conn.executemany(
                "INSERT INTO security_actions VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (symbol, trade_date) "
                "DO UPDATE SET split_ratio=coalesce(excluded.split_ratio,security_actions.split_ratio), "
                "cash_per_share=coalesce(excluded.cash_per_share,security_actions.cash_per_share), "
                "pay_date=coalesce(excluded.pay_date,security_actions.pay_date), "
                "recovery_per_share=coalesce(excluded.recovery_per_share,security_actions.recovery_per_share), source=excluded.source", actions)
        if out.empty:
            count = 0
        elif day_bars:
            # Existing observations between non-contiguous import dates are also valid prior closes.
            history = store.query_daily_bars([symbol], end_date=out["trade_date"].iloc[-1])
            prior = out.set_index("trade_date")["close"]
            if not history.empty:
                known = history.set_index(history.trade_date.astype(str).str[:10])["close"]
                prior = prior.combine_first(known)
            prior = prior.sort_index().shift(1)
            out["pre_close"] = out["pre_close"].fillna(out["trade_date"].map(prior))
            count = store.upsert_daily_bars(out, symbol, market, "csv_import")
        else:
            count = store.upsert_minute_bars(out, symbol, market, freq, "csv_import")
    return {"symbol": symbol, "rows": count, "actionRows": len(actions), "statusRows": len(statuses), "source": "csv_import"}
