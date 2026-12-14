"""Cache freshness used at download, commit and post-repair cleanup."""
import json
from math import isclose

from ...protocol import is_cn_star_symbol
from .volume_unit_contract import VOLUME_CONTRACT_VERSION

REPAIR_KEY = "star_volume_100x_20261202"
TARGET_TRADE_DATE = "2026-12-02"


def active_repair(conn):
    if conn is None or not conn.execute(
        "SELECT count(*) FROM information_schema.tables WHERE table_name='meta_repair_versions'"
    ).fetchall()[0][0]:
        return 0, set()
    rows = conn.execute("SELECT version, detail_json FROM meta_repair_versions WHERE repair_key=?", [REPAIR_KEY]).fetchall()
    if not rows:
        return 0, set()
    version, detail = rows[0]
    return int(version), set(json.loads(detail)["symbols"])


def bad_ratio(close, volume, amount):
    try:
        return .008 <= float(amount) / (float(volume) * float(close)) <= .012
    except (TypeError, ValueError, ZeroDivisionError):
        return False


def repaired_bars(conn) -> dict[tuple[str, str], tuple[float, float]]:
    if conn is None or not conn.execute(
        "SELECT 1 FROM information_schema.tables WHERE table_name='meta_repaired_bars'"
    ).fetchone():
        return {}
    rows = conn.execute("""SELECT symbol, CAST(trade_date AS VARCHAR), repaired_volume, repaired_amount
                           FROM meta_repaired_bars WHERE market='CN'""").fetchall()
    return {(symbol, day): (volume, amount) for symbol, day, volume, amount in rows}


def stale_metadata(meta, version):
    return (meta.get("volume_contract_version") != VOLUME_CONTRACT_VERSION or meta.get("volume_unit") != "share"
            or int(meta.get("repair_version") or 0) < version)


def _dated_rows(payload):
    columns = payload.get("bar_cols", [])
    for values in payload.get("bars", []):
        row = values if isinstance(values, dict) else dict(zip(columns, values))
        yield str(row.get("date", row.get("trade_date")))[:10], row


def stale_payload(payload, active, verified_bars=None):
    version, _ = active
    if stale_metadata(payload, version):
        return True
    symbol = payload["symbol"]
    if not is_cn_star_symbol(symbol):
        return False
    verified = verified_bars.get((symbol, TARGET_TRADE_DATE)) if verified_bars else None
    for day, row in _dated_rows(payload):
        if day == TARGET_TRADE_DATE:
            volume, amount = verified if verified is not None else (row.get("volume"), row.get("amount"))
            if bad_ratio(row.get("close"), volume, amount):
                return True
    return False


def _verified_mismatches(payload, verified_bars):
    for index, (day, row) in enumerate(_dated_rows(payload)):
        verified = verified_bars.get((payload["symbol"], day))
        if verified is not None:
            try:
                if all(isclose(float(row[field]), expected, rel_tol=0, abs_tol=1e-6)
                           for field, expected in zip(("volume", "amount"), verified)):
                    continue
            except (TypeError, ValueError, KeyError):
                pass
            yield index, verified


def has_verified_bar_mismatch(payload, verified_bars):
    return bool(verified_bars) and next(_verified_mismatches(payload, verified_bars), None) is not None


def reconcile_payload_verified_bars(payload, verified_bars):
    result = payload.copy()
    changed = False
    for index, verified in _verified_mismatches(payload, verified_bars):
        if not changed:
            result["bars"] = payload["bars"].copy()
            changed = True
        row = payload["bars"][index].copy()
        if isinstance(row, list):
            columns = list(result.get("bar_cols", []))
            for field in ("volume", "amount"):
                if field not in columns:
                    columns.append(field)
            result["bar_cols"] = columns
            row.extend([None] * (len(columns) - len(row)))
        for field, value in zip(("volume", "amount"), verified):
            key = columns.index(field) if isinstance(row, list) else field
            number = int(value) if float(value).is_integer() else value
            original = row.get(field) if isinstance(row, dict) else row[key]
            row[key] = str(number) if isinstance(original, str) else number
        result["bars"][index] = row
    return result, changed
