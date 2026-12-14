"""Standalone read-only DuckDB batch forward-return evaluator CLI (Wave 2 F8).

Invoked as:
    python -m quant_engine.forward_returns_cli --data-dir <dir> [--input <json_file>]
"""

from __future__ import annotations

import argparse
import json
import math
import re
import sys
from datetime import date, timedelta
from contextlib import ExitStack
from pathlib import Path
from typing import Any

from .storage.db_lock import acquire_db_lock

import duckdb
import numpy as np
import pandas as pd

from .protocol import normalize_symbol
from .storage.adjust import apply_adjustment
from .storage.duckdb_store import resolve_duckdb_path
from .storage.etf_adjust import affine_coefficients

ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def _pos_num(val: Any) -> bool:
    try:
        num = float(val)
    except (TypeError, ValueError):
        return False
    return math.isfinite(num) and num > 0.0


def _is_bar_suspended(bar: dict[str, Any] | None) -> bool:
    if bar is None:
        return True
    if bool(bar.get("is_suspended")):
        return True
    if not _pos_num(bar.get("close")):
        return True
    if not _pos_num(bar.get("volume")):
        return True
    return False


def _normalize_item_symbol(secid: str, market_hint: str | None = None) -> tuple[str | None, str | None]:
    raw = str(secid or "").strip()
    if not raw:
        return None, None
    hint = str(market_hint).strip().upper() if market_hint else None
    # Handle US secid like 105.NVDA / 106.BRK.B / 107.SPY
    m_us = re.match(r"^(?:105|106|107|100)\.([A-Za-z0-9._-]+)$", raw)
    if m_us:
        return f"{m_us.group(1).upper()}.US", "US"
    try:
        sym, mkt = normalize_symbol(raw, hint)
        return sym, mkt
    except Exception:
        return None, None


def _reanchor_causal_qfq_factors(
    stock_factors: pd.DataFrame | None,
    affine_factors: pd.DataFrame | None,
    end_bound: str,
) -> pd.DataFrame:
    """Re-anchor multiplicative stock factors and ETF affine factors causally at `end_bound`."""
    end_cut = str(end_bound)[:10]
    parts: list[pd.DataFrame] = []
    affine_syms: set[str] = set()

    if affine_factors is not None and not affine_factors.empty:
        aff = affine_factors.copy()
        aff["trade_date"] = aff["trade_date"].astype(str).str.slice(0, 10)
        aff = aff[aff["trade_date"] <= end_cut]
        if not aff.empty:
            rebuilt_aff: list[pd.DataFrame] = []
            for sym, grp in aff.groupby("symbol", sort=False):
                hfq_g = grp[grp["factor_mode"] == "hfq"]
                src_g = hfq_g if not hfq_g.empty else grp
                src_g = src_g.sort_values("trade_date").copy()
                levels = np.array([affine_coefficients(r) for r in src_g.to_dict("records")], dtype=np.float64)
                anchor_a, anchor_b = float(levels[-1, 0]), float(levels[-1, 1])
                if not math.isfinite(anchor_a) or anchor_a <= 0.0 or not math.isfinite(anchor_b):
                    continue
                new_a = levels[:, 0] / anchor_a
                new_b = (levels[:, 1] - anchor_b) / anchor_a
                if np.any(~np.isfinite(new_a)) or np.any(new_a <= 0.0) or np.any(~np.isfinite(new_b)):
                    continue
                src_g["factor_mode"] = "qfq"
                src_g["split_factor_s"] = 1.0 / new_a
                src_g["cash_offset_u"] = -new_b
                rebuilt_aff.append(src_g)
                affine_syms.add(str(sym))
            if rebuilt_aff:
                parts.append(pd.concat(rebuilt_aff, ignore_index=True))

    if stock_factors is not None and not stock_factors.empty:
        mult = stock_factors.copy()
        mult["trade_date"] = mult["trade_date"].astype(str).str.slice(0, 10)
        mult = mult[mult["trade_date"] <= end_cut]
        if affine_syms:
            mult = mult[~mult["symbol"].isin(affine_syms)]
        if not mult.empty:
            rebuilt_mult: list[pd.DataFrame] = []
            for _sym, grp in mult.groupby("symbol", sort=False):
                g = grp.sort_values("trade_date").copy()
                h_vals = pd.to_numeric(g["hfq_factor"], errors="coerce").to_numpy(dtype=np.float64)
                q_vals = pd.to_numeric(g["qfq_factor"], errors="coerce").to_numpy(dtype=np.float64)
                h_ok = np.isfinite(h_vals) & (h_vals > 0.0)
                q_ok = np.isfinite(q_vals) & (q_vals > 0.0)
                h_all_one = bool(h_ok.all() and np.allclose(h_vals, 1.0, rtol=0.0, atol=1e-12))
                q_varies = bool(q_ok.all() and len(q_vals) > 1 and not np.allclose(q_vals, q_vals[0], rtol=1e-12, atol=1e-12))
                if h_ok.any() and not (h_all_one and q_varies):
                    h_anchor = float(h_vals[np.flatnonzero(h_ok)[-1]])
                    g["qfq_factor"] = np.where(h_ok, h_vals / h_anchor, np.nan)
                elif q_ok.any():
                    q_anchor = float(q_vals[np.flatnonzero(q_ok)[-1]])
                    g["qfq_factor"] = np.where(q_ok, q_vals / q_anchor, np.nan)
                if parts:
                    g["factor_mode"] = None
                rebuilt_mult.append(g)
            if rebuilt_mult:
                parts.append(pd.concat(rebuilt_mult, ignore_index=True))

    if not parts:
        return pd.DataFrame()
    if len(parts) == 1:
        return parts[0]
    return pd.concat(parts, ignore_index=True)


def _empty_result(
    secid: str,
    as_of_date: str,
    horizons: list[int],
    *,
    symbol: str | None = None,
    market: str | None = None,
    as_of_close: float | None = None,
    actual_trading_days: int = 0,
    data_source: str = "duckdb",
    status: str = "no_data",
    status_reason: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "secid": secid,
        "symbol": symbol,
        "market": market,
        "asOfDate": as_of_date,
        "asOfClose": as_of_close,
        "actualTradingDays": actual_trading_days,
        "dataSource": data_source,
        "status": status,
        "statusReason": status_reason,
    }
    for n in horizons:
        out[f"next{n}ClosePct"] = None
        out[f"next{n}HighPct"] = None
    return out


def compute_forward_returns_batch(
    data_dir: str | Path,
    payload: dict[str, Any],
) -> dict[str, Any]:
    as_of_date = str(payload.get("asOfDate") or "").strip()[:10]
    if not ISO_DATE_RE.match(as_of_date):
        return {"ok": False, "error": "基准日期 asOfDate 格式无效，需为 YYYY-MM-DD", "results": {}}

    raw_horizons = payload.get("horizons")
    if not isinstance(raw_horizons, list) or not raw_horizons:
        horizons = [1, 5]
    else:
        parsed_h = []
        for h in raw_horizons:
            try:
                hi = int(h)
                if 1 <= hi <= 120:
                    parsed_h.append(hi)
            except (TypeError, ValueError):
                continue
        horizons = sorted(set(parsed_h)) or [1, 5]

    raw_items = payload.get("items")
    if not isinstance(raw_items, list) or not raw_items:
        return {"ok": True, "asOfDate": as_of_date, "dbExists": True, "results": {}}

    normalized_items: list[dict[str, Any]] = []
    symbols_needed: set[str] = set()
    markets_needed: set[str] = set()
    results: dict[str, dict[str, Any]] = {}

    for entry in raw_items:
        if not isinstance(entry, dict):
            continue
        secid = str(entry.get("secid") or entry.get("symbol") or "").strip()
        if not secid:
            continue
        market_hint = entry.get("market")
        sym, mkt = _normalize_item_symbol(secid, market_hint)
        if not sym or not mkt:
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                status="no_data",
                status_reason="标的代码格式无效，无法匹配本地行情仓",
            )
            continue
        normalized_items.append({"secid": secid, "symbol": sym, "market": mkt})
        symbols_needed.add(sym)
        markets_needed.add(mkt)

    if not normalized_items:
        return {"ok": True, "asOfDate": as_of_date, "dbExists": True, "results": results}

    db_path = resolve_duckdb_path(str(data_dir), create_dir=False)
    if not db_path.exists():
        for item in normalized_items:
            results[item["secid"]] = _empty_result(
                item["secid"],
                as_of_date,
                horizons,
                symbol=item["symbol"],
                market=item["market"],
                status="no_data",
                status_reason="本地行情仓尚未建立或暂无数据",
            )
        return {"ok": True, "asOfDate": as_of_date, "dbExists": False, "results": results}

    sym_list = sorted(symbols_needed)
    mkt_list = sorted(markets_needed)
    max_horizon = max(horizons)
    # Upper calendar window buffer so queries stay bounded even on large tables
    end_bound_dt = date.fromisoformat(as_of_date) + timedelta(days=max(45, max_horizon * 4 + 30))
    end_bound = end_bound_dt.isoformat()

    resources = ExitStack()
    try:
        resources.enter_context(acquire_db_lock(db_path, "read"))
        conn = resources.enter_context(duckdb.connect(str(db_path), read_only=True))
        existing_tables = {str(r[0]).lower() for r in conn.execute("SHOW TABLES").fetchall()}
        if "bars_daily" not in existing_tables:
            for item in normalized_items:
                results[item["secid"]] = _empty_result(
                    item["secid"],
                    as_of_date,
                    horizons,
                    symbol=item["symbol"],
                    market=item["market"],
                    status="no_data",
                    status_reason="本地行情仓暂无日线行情表",
                )
            return {"ok": True, "asOfDate": as_of_date, "dbExists": True, "results": results}

        bounds_rows = conn.execute(
            """
            SELECT symbol,
                   CAST(MIN(trade_date) AS VARCHAR) AS min_d,
                   CAST(MAX(trade_date) AS VARCHAR) AS max_d
            FROM bars_daily
            WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
            GROUP BY symbol
            """,
            [sym_list],
        ).fetchall()
        symbol_bounds: dict[str, tuple[str, str]] = {
            str(r[0]): (str(r[1])[:10], str(r[2])[:10])
            for r in bounds_rows
            if r and r[0] and r[1] and r[2]
        }

        mkt_rows = conn.execute(
            """
            SELECT upper(market) AS mkt,
                   CAST(MAX(trade_date) AS VARCHAR) AS max_d
            FROM bars_daily
            WHERE upper(market) IN (SELECT unnest(?::VARCHAR[]))
            GROUP BY upper(market)
            """,
            [mkt_list],
        ).fetchall()
        market_max_dates: dict[str, str] = {
            str(r[0]).upper(): str(r[1])[:10]
            for r in mkt_rows
            if r and r[0] and r[1]
        }

        bars_df = conn.execute(
            """
            SELECT symbol,
                   upper(market) AS market,
                   CAST(trade_date AS VARCHAR) AS trade_date,
                   high, close, volume,
                   coalesce(is_suspended, FALSE) AS is_suspended,
                   coalesce(source, '') AS source
            FROM bars_daily
            WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
              AND trade_date >= CAST(? AS DATE)
              AND trade_date <= CAST(? AS DATE)
            """,
            [sym_list, as_of_date, end_bound],
        ).fetchdf()

        factors_df = pd.DataFrame()
        if "adjust_factors" in existing_tables and not bars_df.empty:
            factors_df = conn.execute(
                """
                SELECT symbol,
                       CAST(trade_date AS VARCHAR) AS trade_date,
                       qfq_factor,
                       hfq_factor,
                       source
                FROM adjust_factors
                WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
                  AND trade_date <= CAST(? AS DATE)
                ORDER BY trade_date ASC
                """,
                [sym_list, end_bound],
            ).fetchdf()

        affine_df = pd.DataFrame()
        if "etf_affine_factors" in existing_tables and not bars_df.empty:
            affine_df = conn.execute(
                """
                SELECT symbol,
                       CAST(trade_date AS VARCHAR) AS trade_date,
                       factor_mode,
                       split_factor_s,
                       cash_offset_u,
                       source,
                       CAST(pay_date AS VARCHAR) AS pay_date
                FROM etf_affine_factors
                WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
                  AND trade_date <= CAST(? AS DATE)
                ORDER BY trade_date ASC
                """,
                [sym_list, end_bound],
            ).fetchdf()

        meta_map: dict[str, dict[str, Any]] = {}
        if "security_meta" in existing_tables:
            meta_rows = conn.execute(
                """
                SELECT symbol,
                       CAST(list_date AS VARCHAR) AS list_date,
                       CAST(delist_date AS VARCHAR) AS delist_date
                FROM security_meta
                WHERE symbol IN (SELECT unnest(?::VARCHAR[]))
                """,
                [sym_list],
            ).fetchall()
            for r in meta_rows:
                meta_map[str(r[0])] = {
                    "list_date": str(r[1])[:10] if r[1] else None,
                    "delist_date": str(r[2])[:10] if r[2] else None,
                }

        cal_by_market: dict[str, list[str]] = {m: [] for m in mkt_list}
        if "trade_calendar" in existing_tables:
            cal_rows = conn.execute(
                """
                SELECT upper(market) AS mkt,
                       CAST(trade_date AS VARCHAR) AS td
                FROM trade_calendar
                WHERE upper(market) IN (SELECT unnest(?::VARCHAR[]))
                  AND coalesce(is_open, TRUE) = TRUE
                  AND trade_date >= CAST(? AS DATE)
                  AND trade_date <= CAST(? AS DATE)
                ORDER BY trade_date ASC
                """,
                [mkt_list, as_of_date, end_bound],
            ).fetchall()
            for r in cal_rows:
                if r and r[0] and r[1]:
                    mkt_key = str(r[0]).upper()
                    td = str(r[1])[:10]
                    cal_by_market.setdefault(mkt_key, []).append(td)
    finally:
        resources.close()

    if not bars_df.empty:
        bars_df["trade_date"] = bars_df["trade_date"].astype(str).str.slice(0, 10)
        causal_factors = _reanchor_causal_qfq_factors(factors_df, affine_df, end_bound)
        if not causal_factors.empty:
            bars_df = apply_adjustment(bars_df, causal_factors, "qfq")
            bars_df["trade_date"] = bars_df["trade_date"].astype(str).str.slice(0, 10)

    # Index adjusted bars by symbol -> { trade_date -> bar_dict } without DataFrame.to_dict("records") overhead
    bars_by_sym: dict[str, dict[str, dict[str, Any]]] = {}
    if not bars_df.empty:
        col_syms = bars_df["symbol"].tolist()
        col_dates = bars_df["trade_date"].tolist()
        col_highs = bars_df["high"].tolist()
        col_closes = bars_df["close"].tolist()
        col_vols = bars_df["volume"].tolist()
        col_susps = bars_df["is_suspended"].tolist()
        for sym, td, hi_v, cl_v, vol_v, susp_v in zip(
            col_syms, col_dates, col_highs, col_closes, col_vols, col_susps
        ):
            bars_by_sym.setdefault(str(sym), {})[str(td)[:10]] = {
                "high": hi_v,
                "close": cl_v,
                "volume": vol_v,
                "is_suspended": susp_v,
            }

    # Realized market open dates >= asOfDate (capped at market_max_dates)
    realized_cal_by_mkt: dict[str, list[str]] = {}
    cal_coverage_missing_by_mkt: dict[str, bool] = {}
    for mkt in mkt_list:
        max_mkt_d = market_max_dates.get(mkt)
        cal_list = cal_by_market.get(mkt) or []
        if cal_list:
            filtered = sorted({d for d in cal_list if max_mkt_d is None or d <= max_mkt_d})
            realized_cal_by_mkt[mkt] = filtered
            cal_coverage_missing_by_mkt[mkt] = (
                len(filtered) == 0
                or (max_mkt_d is not None and max_mkt_d > filtered[-1])
            )
        else:
            # Never fall back to surviving stock bars when trade_calendar is empty/out-of-window
            realized_cal_by_mkt[mkt] = []
            cal_coverage_missing_by_mkt[mkt] = True

    for item in normalized_items:
        secid = item["secid"]
        sym = item["symbol"]
        mkt = item["market"]

        bounds = symbol_bounds.get(sym)
        if not bounds:
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                status="no_data",
                status_reason="本地行情仓暂无该标的日线数据",
            )
            continue

        sym_min_d, sym_max_d = bounds
        meta = meta_map.get(sym, {})
        delist_d = meta.get("delist_date")
        list_d = meta.get("list_date")
        if delist_d and delist_d < as_of_date:
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                status="no_data",
                status_reason="该标的在基准日前已退市",
            )
            continue
        if (list_d and as_of_date < list_d) or as_of_date < sym_min_d:
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                status="no_data",
                status_reason="基准日尚无该标的日线记录",
            )
            continue

        sym_bars = bars_by_sym.get(sym, {})
        mkt_cal = realized_cal_by_mkt.get(mkt, [])
        cal_missing = cal_coverage_missing_by_mkt.get(mkt, False)
        base_bar = sym_bars.get(as_of_date)

        if not mkt_cal or (base_bar is not None and as_of_date not in mkt_cal):
            as_of_close_val = (
                round(float(base_bar["close"]), 4)
                if base_bar is not None and not _is_bar_suspended(base_bar)
                else None
            )
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                as_of_close=as_of_close_val,
                actual_trading_days=0,
                status="no_data",
                status_reason="缺少市场交易日历覆盖，无法核验停牌与回验窗口",
            )
            continue

        if base_bar is not None:
            if _is_bar_suspended(base_bar):
                results[secid] = _empty_result(
                    secid,
                    as_of_date,
                    horizons,
                    symbol=sym,
                    market=mkt,
                    as_of_close=None,
                    actual_trading_days=0,
                    status="suspended_base_day",
                    status_reason="基准日停牌，暂无回验收益",
                )
                continue
        else:
            # Missing base_bar: distinguish omitted-date suspension vs lagging coverage
            if as_of_date <= sym_max_d and as_of_date in mkt_cal:
                results[secid] = _empty_result(
                    secid,
                    as_of_date,
                    horizons,
                    symbol=sym,
                    market=mkt,
                    as_of_close=None,
                    actual_trading_days=0,
                    status="suspended_base_day",
                    status_reason="基准日停牌，暂无回验收益",
                )
                continue
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                status="no_data",
                status_reason="本地行情仓该标的日线尚未覆盖至基准日",
            )
            continue

        base_px = float(base_bar["close"])
        as_of_close = round(base_px, 4)

        future_open_dates = [d for d in mkt_cal if d > as_of_date]
        if not future_open_dates:
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                as_of_close=as_of_close,
                actual_trading_days=0,
                status="partial_horizon",
                status_reason=(
                    "缺少市场交易日历覆盖，无法核验停牌与回验窗口"
                    if cal_missing
                    else f"距今仅 0 个交易日，未满 {horizons[0]} 日回验窗口"
                ),
            )
            continue

        d1 = future_open_dates[0]
        bar_d1 = sym_bars.get(d1)
        if bar_d1 is not None:
            if _is_bar_suspended(bar_d1):
                results[secid] = _empty_result(
                    secid,
                    as_of_date,
                    horizons,
                    symbol=sym,
                    market=mkt,
                    as_of_close=as_of_close,
                    actual_trading_days=0,
                    status="suspended_next_day",
                    status_reason="次日停牌，无法成交验证",
                )
                continue
        else:
            if d1 <= sym_max_d:
                results[secid] = _empty_result(
                    secid,
                    as_of_date,
                    horizons,
                    symbol=sym,
                    market=mkt,
                    as_of_close=as_of_close,
                    actual_trading_days=0,
                    status="suspended_next_day",
                    status_reason="次日停牌，无法成交验证",
                )
                continue
            # d1 > sym_max_d while future_open_dates has d1 -> symbol data in warehouse is lagging
            results[secid] = _empty_result(
                secid,
                as_of_date,
                horizons,
                symbol=sym,
                market=mkt,
                as_of_close=as_of_close,
                actual_trading_days=0,
                status="partial_horizon",
                status_reason="本地行情仓仅覆盖至基准日，暂缺后续交易日",
            )
            continue

        # Compute each requested horizon
        actual_days = len(future_open_dates)
        entry_out = _empty_result(
            secid,
            as_of_date,
            horizons,
            symbol=sym,
            market=mkt,
            as_of_close=as_of_close,
            actual_trading_days=min(actual_days, max_horizon),
            status="ok",
            status_reason=None,
        )

        missing_horizon: int | None = None
        suspended_horizon: int | None = None
        suspended_day: int | None = None
        lagging_horizon: int | None = None

        for n in horizons:
            if actual_days < n:
                if missing_horizon is None:
                    missing_horizon = n
                continue
            window = future_open_dates[:n]
            window_blocked = False
            for day_idx, d in enumerate(window, start=1):
                day_bar = sym_bars.get(d)
                if day_bar is None:
                    if d <= sym_max_d:
                        if suspended_horizon is None:
                            suspended_horizon = n
                            suspended_day = day_idx
                    else:
                        if lagging_horizon is None:
                            lagging_horizon = n
                    window_blocked = True
                    break
                if _is_bar_suspended(day_bar):
                    if suspended_horizon is None:
                        suspended_horizon = n
                        suspended_day = day_idx
                    window_blocked = True
                    break
            if window_blocked:
                continue

            target_bar = sym_bars[window[-1]]
            close_px = float(target_bar["close"])
            close_pct = round(((close_px - base_px) / base_px) * 100.0, 2)
            valid_highs = [
                float(sym_bars[d]["high"])
                for d in window
                if _pos_num(sym_bars[d].get("high"))
            ]
            high_pct = round(((max(valid_highs) - base_px) / base_px) * 100.0, 2) if valid_highs else None
            entry_out[f"next{n}ClosePct"] = close_pct
            entry_out[f"next{n}HighPct"] = high_pct

        if suspended_horizon is not None and (missing_horizon is None or suspended_horizon <= missing_horizon):
            entry_out["status"] = "partial_horizon"
            entry_out["statusReason"] = f"第 {suspended_day} 个交易日停牌，次{suspended_horizon}日回验窗口受限"
        elif lagging_horizon is not None and (missing_horizon is None or lagging_horizon <= missing_horizon):
            entry_out["status"] = "partial_horizon"
            entry_out["statusReason"] = f"本地行情仓仅覆盖至部分交易日，未满 {lagging_horizon} 日回验窗口"
        elif missing_horizon is not None:
            entry_out["status"] = "partial_horizon"
            entry_out["statusReason"] = (
                "缺少市场交易日历覆盖，无法核验停牌与回验窗口"
                if cal_missing
                else f"距今仅 {actual_days} 个交易日，未满 {missing_horizon} 日回验窗口"
            )

        results[secid] = entry_out

    return {"ok": True, "asOfDate": as_of_date, "dbExists": True, "results": results}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Batch read-only forward-return calculator")
    parser.add_argument("--data-dir", required=True, help="Path to quant_data directory")
    parser.add_argument("--input", default="", help="Optional path to JSON input payload (defaults to stdin)")
    args = parser.parse_args(argv)

    try:
        raw_text = Path(args.input).read_text(encoding="utf-8") if args.input else sys.stdin.read()
        payload = json.loads(raw_text) if raw_text.strip() else {}
    except Exception as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": f"输入 JSON 解析失败: {exc}"}, ensure_ascii=False) + "\n")
        return 1

    out = compute_forward_returns_batch(args.data_dir, payload)
    sys.stdout.write(json.dumps(out, ensure_ascii=False) + "\n")
    sys.stdout.flush()
    return 0 if out.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
