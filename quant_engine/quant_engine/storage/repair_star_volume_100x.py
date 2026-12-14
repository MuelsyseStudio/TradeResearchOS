"""Inspect or repair the pinned 2026-12-02 STAR volume incident."""
import argparse
import gzip
import hashlib
import json
import math
import zlib
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

import duckdb

from ..protocol import is_cn_star_symbol
from .db_lock import acquire_db_lock
from .duckdb_store import REPAIR_SCHEMA_SQL
from .importers.cn_all_sync import _atomic_write_gz, symbol_cache_lock
from .importers.volume_cache import (
    REPAIR_KEY, TARGET_TRADE_DATE, active_repair, reconcile_payload_verified_bars, repaired_bars, stale_payload,
)

EXPECTED_MANIFEST_SHA256 = "bd77d6eba4447d041b0e7c4ed42440cd833c073077a6b35cb401346645b6ba61"
TARGET_MARKET = "CN"
TARGET_SOURCE = "eastmoney_raw"


def _manifest(path):
    raw = Path(path).read_bytes()
    if hashlib.sha256(raw).hexdigest() != EXPECTED_MANIFEST_SHA256:
        raise ValueError("Manifest SHA-256 mismatch")
    symbols = raw.decode("utf8").splitlines()
    if len(symbols) != 595 or symbols != sorted(set(symbols)) or not all(is_cn_star_symbol(s) for s in symbols):
        raise ValueError("Invalid manifest symbols or order")
    return symbols


def _evidence(path):
    if path is None:
        return {}
    data = json.loads(Path(path).read_text(encoding="utf8"))
    rows = data if isinstance(data, list) else data["rows"]
    result = {}
    for row in rows:
        key = row["symbol"], row["trade_date"]
        if key in result:
            raise ValueError(f"Duplicate second-queue evidence for {key}")
        result[key] = row
    return result


def _positive(value):
    try:
        return not isinstance(value, bool) and math.isfinite(float(value)) and float(value) > 0
    except (TypeError, ValueError):
        return False


_NEARBY = """
        WITH nearby AS (
            SELECT symbol, trade_date, market, source, close, volume, amount,
                median(volume) OVER neighbors AS median_vol,
                median(amount) OVER neighbors AS median_amt
            FROM bars_daily
            WHERE market='CN' AND (symbol LIKE '688%' OR symbol LIKE '689%')
                AND volume>0 AND amount>0 AND close>0
            WINDOW neighbors AS (PARTITION BY symbol ORDER BY trade_date
                ROWS BETWEEN 10 PRECEDING AND 10 FOLLOWING EXCLUDE CURRENT ROW)
        )
"""


def scan_second_queue(conn, evidence=None, authorize_second_queue=False):
    evidence = evidence or {}
    evidence_keys = [symbol + "/" + day for symbol, day in evidence]
    rows = conn.execute(_NEARBY + """
        SELECT symbol, trade_date, source, close, volume, amount, median_vol, median_amt
        FROM nearby WHERE source IN ('tencent_mirror','tencent_mirror_raw','eastmoney','eastmoney_raw')
            AND amount/(close*volume) BETWEEN 0.85 AND 1.15
            AND ((source <> 'eastmoney_raw' AND (median_vol IS NULL OR median_amt IS NULL))
                 OR (volume >= 40 * median_vol AND amount >= 40 * median_amt)
                 OR symbol || '/' || trade_date::VARCHAR IN (SELECT unnest(?::VARCHAR[])))
        ORDER BY symbol, trade_date
    """, [evidence_keys]).fetchall()
    findings = []
    for symbol, day, source, close, volume, amount, med_vol, med_amt in rows:
        if not is_cn_star_symbol(symbol, TARGET_MARKET):
            continue
        key = symbol, str(day)
        proof = evidence.get(key, {})
        baseline = _positive(med_vol) and _positive(med_amt)
        proof_source = str(proof.get("source") or "").strip().casefold().removesuffix("_raw")
        valid = (proof_source != source.casefold().removesuffix("_raw")
                 and all(_positive(proof.get(k)) for k in ("volume", "amount"))
                 and any(isinstance(proof.get(k), str) and proof[k].strip() for k in ("source", "evidenceRef")))
        finding = dict(symbol=symbol, trade_date=str(day), source=source, volume=volume, amount=amount,
                       medianVolume=med_vol, medianAmount=med_amt, status="pending_verify")
        if baseline and valid and authorize_second_queue:
            target = float(proof["volume"]), float(proof["amount"])
            finding.update(status="verified" if target == (volume, amount) else "authorized",
                           authoritativeVolume=target[0], authoritativeAmount=target[1],
                           evidenceRef=proof.get("evidenceRef") or proof["source"])
        findings.append(finding)
    return findings


_FIRST_QUEUE = """market=? AND source=? AND trade_date=? AND symbol IN (SELECT unnest(?::VARCHAR[]))
    AND close>0 AND amount>0 AND volume>0"""


def _run(conn, symbols, evidence, authorize, apply):
    args = [TARGET_MARKET, TARGET_SOURCE, TARGET_TRADE_DATE, symbols]
    where = _FIRST_QUEUE + " AND amount/(volume*close) BETWEEN 0.008 AND 0.012"
    count = conn.execute("SELECT count(*) FROM bars_daily WHERE " + where, args).fetchone()[0]
    version, _ = active_repair(conn)
    second = scan_second_queue(conn, evidence, authorize)
    repaired = second_count = 0
    if apply:
        conn.execute(REPAIR_SCHEMA_SQL)
        trace = conn.execute("""SELECT detail_json FROM meta_repair_versions
                                WHERE repair_key=? AND version>=1 AND manifest_sha256=? AND trade_date=?""",
                             [REPAIR_KEY, EXPECTED_MANIFEST_SHA256, TARGET_TRADE_DATE]).fetchone()
        detail = json.loads(trace[0]) if trace and trace[0] else {}
        traced = detail.get("symbols", []) if int(detail.get("repairedRows") or 0) > 0 else []
        if "firstQueueRepairedSymbols" in detail:
            traced = sorted(set(traced).intersection(detail["firstQueueRepairedSymbols"]))
        flagged = [r["symbol"] for r in second if r["trade_date"] == TARGET_TRADE_DATE]
        missing_first_rows = conn.execute(_NEARBY +
            "SELECT b.symbol, b.volume, b.amount FROM nearby b WHERE " + _FIRST_QUEUE + """
             AND b.amount/(b.volume*b.close) BETWEEN .8 AND 1.2
             AND b.symbol NOT IN (SELECT unnest(?::VARCHAR[]))
             AND NOT coalesce(median_vol>0 AND median_amt>0 AND volume>=40*median_vol AND amount>=40*median_amt, false)
             AND (b.symbol IN (SELECT unnest(?::VARCHAR[]))
                  OR (median_vol>0 AND median_amt>0 AND volume<40*median_vol AND amount<40*median_amt))
             AND NOT EXISTS (SELECT 1 FROM meta_repaired_bars r
                             WHERE r.symbol=b.symbol AND r.trade_date=b.trade_date AND r.market=b.market)""",
            [*args, flagged, traced]).fetchall()
        updated_first_rows = []
        if count:
            updated = conn.execute("UPDATE bars_daily SET volume=volume/100 WHERE " + where
                                   + " RETURNING symbol, volume, amount, amount/(volume*close)", args).fetchall()
            repaired = len(updated)
            if repaired != count or any(not .8 <= ratio <= 1.2 for _, _, _, ratio in updated):
                raise ValueError("Post-repair count or turnover ratio mismatch")
            updated_first_rows = [(symbol, volume, amount) for symbol, volume, amount, _ in updated]
        authorized = [row for row in second if row["status"] == "authorized"]
        for row in authorized:
            conn.execute("""UPDATE bars_daily SET volume=?, amount=? WHERE symbol=? AND trade_date=?
                            AND market=? AND source=?""",
                         [row["authoritativeVolume"], row["authoritativeAmount"], row["symbol"], row["trade_date"],
                          TARGET_MARKET, row["source"]])
            second_count += 1
            row["status"] = "repaired"
        now_iso = datetime.now(timezone.utc).isoformat()
        if repaired or second_count or (not version and missing_first_rows):
            version += 1
            detail = dict(repairedRows=repaired, secondQueueRepairedRows=second_count, symbols=symbols,
                          firstQueueRepairedSymbols=[row[0] for row in updated_first_rows])
            conn.execute("INSERT OR REPLACE INTO meta_repair_versions VALUES (?,?,?,?,?,?)",
                         [REPAIR_KEY, version, EXPECTED_MANIFEST_SHA256, TARGET_TRADE_DATE, now_iso, json.dumps(detail)])
        for rows, action in ((updated_first_rows, "REPLACE"), (missing_first_rows, "IGNORE")):
            if rows:
                first_symbols, volumes, amounts = zip(*rows)
                conn.execute(f"""INSERT OR {action} INTO meta_repaired_bars
                                SELECT unnest(?::VARCHAR[]), ?, ?, 'first_queue', ?,
                                       unnest(?::DOUBLE[]), unnest(?::DOUBLE[]), ?, ?""",
                             [first_symbols, TARGET_TRADE_DATE, TARGET_MARKET, max(version, 1), volumes, amounts,
                              f"manifest:{EXPECTED_MANIFEST_SHA256}", now_iso])
        for row in authorized:
            conn.execute("""INSERT OR REPLACE INTO meta_repaired_bars
                            VALUES (?, ?, ?, 'second_queue', ?, ?, ?, ?, ?)""",
                         [row["symbol"], row["trade_date"], TARGET_MARKET, version, row["authoritativeVolume"],
                          row["authoritativeAmount"], row["evidenceRef"], now_iso])
    return dict(ok=True, dryRun=not apply, plannedRows=count, repairedRows=repaired, repairVersion=version,
                manifestSha256=EXPECTED_MANIFEST_SHA256, secondQueue=second, secondQueueRepairedRows=second_count,
                staleCachesCleaned=0, cachesReconciled=0)


def _cache_repair(raw, symbol, active, verified_bars):
    try:
        payload = json.loads(gzip.decompress(raw))
        if (isinstance(payload, dict) and payload.get("symbol") == symbol
                and not stale_payload(payload, active, verified_bars)):
            reconciled, changed = reconcile_payload_verified_bars(payload, verified_bars)
            return False, reconciled if changed else None
    except (TypeError, ValueError, OSError, EOFError, zlib.error):
        pass
    return True, None


def apply_repair(db_path, manifest_path, *, cache_dir=None, dry_run=False, second_queue_evidence=None,
                 authorize_second_queue=False, after_db_commit_hook: Callable[[], None] | None = None):
    symbols = _manifest(manifest_path)
    evidence = _evidence(second_queue_evidence)
    db_path = Path(db_path)
    if not db_path.is_file():
        raise FileNotFoundError(db_path)
    with acquire_db_lock(db_path, "read" if dry_run else "write"):
        with duckdb.connect(str(db_path), read_only=dry_run) as conn:
            conn.begin()
            try:
                report = _run(conn, symbols, evidence, authorize_second_queue, not dry_run)
                if not dry_run:
                    verified_bars = repaired_bars(conn)
                conn.commit()
            except BaseException:
                conn.rollback()
                raise
        if dry_run:
            return report
        if after_db_commit_hook:
            after_db_commit_hook()
        cache = Path(cache_dir) if cache_dir else db_path.parent.parent / "cn_all_cache"
        active = report["repairVersion"], set(symbols)
        for symbol in set(symbols).union(sym for sym, _ in verified_bars):
            path = cache / f"{symbol}.json.gz"
            if not path.is_file():
                continue
            try:
                with symbol_cache_lock(path):
                    original = path.read_bytes()
            except FileNotFoundError:
                continue
            stale, reconciled = _cache_repair(original, symbol, active, verified_bars)
            with symbol_cache_lock(path):
                try:
                    current = path.read_bytes()
                except FileNotFoundError:
                    continue
                if current != original:
                    stale, reconciled = _cache_repair(current, symbol, active, verified_bars)
                    if stale:
                        # Leave a concurrent publication for the sync freshness check or a later repair.
                        continue
                if stale:
                    path.unlink()
                    report["staleCachesCleaned"] += 1
                elif reconciled is not None:
                    _atomic_write_gz(path, reconciled, locked=True)
                    report["cachesReconciled"] += 1
    return report


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    db = parser.add_mutually_exclusive_group(required=True)
    db.add_argument("--db", type=Path)
    db.add_argument("--data-dir", type=Path)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--cache-dir")
    parser.add_argument("--second-queue-evidence")
    parser.add_argument("--authorize-second-queue", action="store_true")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--apply", action="store_true")
    mode.add_argument("--dry-run", action="store_true")
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args(argv)
    try:
        report = apply_repair(args.db or args.data_dir / "duckdb/market.duckdb", args.manifest,
                              cache_dir=args.cache_dir, dry_run=not args.apply,
                              second_queue_evidence=args.second_queue_evidence,
                              authorize_second_queue=args.authorize_second_queue)
    except (ValueError, KeyError, OSError, duckdb.Error) as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 1
    print(json.dumps(report, indent=None if args.json else 2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
