"""Affine ETF price bases and physical ex-date entitlements."""
from datetime import date, timedelta
from math import isclose, isfinite

import numpy as np
import pandas as pd

from .adjust import raw_price_mask


def affine_coefficients(row):
    s, u = float(row["split_factor_s"]), float(row["cash_offset_u"])
    if not isfinite(s) or s <= 0 or not isfinite(u):
        raise ValueError("Invalid ETF affine coefficients")
    if row["factor_mode"] == "hfq":
        return s, u * s
    if row["factor_mode"] == "qfq":
        return 1 / s, -u
    raise ValueError("Unknown ETF affine factor mode")


def convert_cumulative_su_to_events(rows, *, settlement_offset_days=None):
    """Compare consecutive observed levels. The first observation is an anchor."""
    if settlement_offset_days is not None and settlement_offset_days < 0:
        raise ValueError("Invalid payment offset")
    events = []
    frame = pd.DataFrame(rows)
    if frame.empty:
        return events
    for (symbol, _), group in frame.groupby(["symbol", "factor_mode"]):
        group = group.drop_duplicates(subset=["trade_date","split_factor_s","cash_offset_u"])
        if group.trade_date.duplicated().any():
            raise ValueError(f"Conflicting cumulative factors for {symbol}")
        previous = None
        for row in group.sort_values("trade_date").to_dict("records"):
            a, b = affine_coefficients(row)
            if previous:
                ratio, cash = a / previous[0], (b - previous[1]) / previous[0]
                if not isclose(ratio, 1., abs_tol=1e-12) or abs(cash) > 1e-10:
                    day = str(row["trade_date"])[:10]
                    pay = row.get("pay_date")
                    pay = str(pay)[:10] if pd.notna(pay) and pay else None
                    if pay is None and settlement_offset_days is not None:
                        pay = (date.fromisoformat(day) + timedelta(days=settlement_offset_days)).isoformat()
                    events.append(dict(symbol=symbol, ex_date=day, split_ratio=ratio,
                                       cash_div_per_old_share=cash, pay_date=pay, pay_date_unknown=pay is None))
            previous = a, b
    return deduplicate_corporate_actions(events)


def deduplicate_corporate_actions(events):
    unique = {}
    for event in events:
        key = event["symbol"], event["ex_date"]
        prior = unique.get(key)
        if prior:
            for field in ("split_ratio", "cash_div_per_old_share"):
                if not isclose(prior[field], event[field], rel_tol=1e-8, abs_tol=1e-9):
                    raise ValueError(f"Conflicting corporate action {key} {field}")
            if not prior.get("pay_date") and event.get("pay_date"):
                unique[key] = event
        else:
            unique[key] = event
    return list(unique.values())


def apply_affine_prices(bars, factors, mode, raw_mask=None):
    result = bars.copy()
    if bars.empty or factors is None or factors.empty:
        return result
    if raw_mask is None:
        raw_mask = raw_price_mask(bars)
    raw_arr = np.asarray(raw_mask, dtype=bool)
    if not raw_arr.any():
        return result
    price_fields = [field for field in ("open", "high", "low", "close", "pre_close", "up_limit", "down_limit") if field in bars]
    sym_groups = bars.groupby("symbol", sort=False).indices
    trade_dates_arr = None
    src_arrays = None
    out_arrays = None
    for symbol, group in factors.groupby("symbol"):
        row_idx = sym_groups.get(symbol)
        if row_idx is None or len(row_idx) == 0:
            continue
        valid_rows = row_idx[raw_arr[row_idx]]
        if len(valid_rows) == 0:
            continue
        series = group[group.factor_mode == mode]
        convert = series.empty
        if convert:
            series = group
        series = series.sort_values("trade_date")
        levels = np.array([affine_coefficients(r) for r in series.to_dict("records")])
        if convert:
            anchor_a, anchor_b = levels[-1 if mode == "qfq" else 0].copy()
            levels[:, 0] /= anchor_a
            levels[:, 1] = (levels[:, 1] - anchor_b) / anchor_a
        if trade_dates_arr is None:
            trade_dates_arr = bars["trade_date"].astype(str).str[:10].to_numpy()
            src_arrays = {field: bars[field].to_numpy(dtype=np.float64, na_value=np.nan, copy=False) for field in price_fields}
            out_arrays = {field: bars[field].to_numpy(dtype=np.float64, na_value=np.nan, copy=True) for field in price_fields}
        positions = np.searchsorted(series.trade_date.astype(str).str[:10].to_numpy(),
                                    trade_dates_arr[valid_rows], side="right") - 1
        a, b = levels[positions.clip(0)].T
        valid_pos = positions >= 0
        for field in price_fields:
            out_arrays[field][valid_rows] = np.where(valid_pos, src_arrays[field][valid_rows] * a + b, np.nan)
    if out_arrays is not None:
        for field, arr in out_arrays.items():
            result[field] = arr
    return result
