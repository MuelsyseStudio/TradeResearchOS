"""Versioned logical input slices and atomic references for archived backtests."""
from __future__ import annotations

from collections import defaultdict
from contextlib import ExitStack, closing, contextmanager
from datetime import date, datetime, timezone
import ctypes
from functools import lru_cache
import gzip
import hashlib
import inspect
import json
import os
from pathlib import Path
import platform
import re
import sqlite3
import subprocess
import tempfile
from uuid import uuid4

import duckdb
import numpy as np
import pandas as pd

from .duckdb_store import DuckDBStore, resolve_duckdb_path
from .db_lock import acquire_db_locks

VERSION = "cas_v1"
EXPLORATORY_VERSION = "epoch_v1"
DATES = ("bar_time", "trade_date", "snapshot_date", "valid_from", "notice_date", "filing_date", "report_date", "fiscal_year_end")
KEYS = ("symbol", "market", "freq", "taxonomy", "level", *DATES, "factor_mode", "universe_id", "period_type", "source_name", "report_version", "fiscal_year", "language")
JSON_TABLES = {"security_meta", "security_actions", "trade_calendar", "universe_members"}
PIT_TABLES = ("fdb.daily_valuation", "fdb.fundamentals_quarterly", "fdb.fundamentals_annual", "fdb.annual_report_index")
TABLES = {"bars_daily", "bars_minute", "etf_affine_factors", "adjust_factors", "daily_valuation", "universe_member_intervals",
          "industry_membership_history", "universe_member_snapshots", *JSON_TABLES, *PIT_TABLES}


def stamp():
    return datetime.now(timezone.utc).isoformat()


def scalar(v):
    if pd.isna(v):
        return None
    if isinstance(v, (pd.Timestamp, datetime, date, np.datetime64)):
        t = pd.Timestamp(v)
        if t.tzinfo:
            t = t.tz_convert("UTC").tz_localize(None)
        return t.isoformat()
    if isinstance(v, np.generic):
        v = v.item()
    return 0.0 if isinstance(v, float) and v == 0 else v


def encoded(obj):
    return json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False, default=scalar).encode()


def canonical_json(value, *, float_numbers=False):
    if isinstance(value, dict):
        return {k: canonical_json(v, float_numbers=float_numbers) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [canonical_json(v, float_numbers=float_numbers) for v in value]
    value = scalar(value)
    return float(value) if float_numbers and type(value) in (int, float) else value


def digest(obj):
    return "sha256:" + hashlib.sha256(encoded(canonical_json(obj, float_numbers=True))).hexdigest()


def logical_json_hash(value, kind="metadata"):
    return digest([VERSION, kind, value]).removeprefix("sha256:")


def ordered(frame):
    cols = [c for c in KEYS if c in frame] + sorted(set(frame) - set(KEYS))
    keys = [c for c in KEYS if c in frame]
    view = frame[cols].copy()
    for column in (c for c in DATES if c in view):
        s = view[column]
        if pd.api.types.is_datetime64_any_dtype(s.dtype):
            if getattr(s.dtype, "tz", None) is not None:
                view[column] = s.dt.tz_convert("UTC").dt.tz_localize(None)
        else:
            view[column] = pd.to_datetime(s, utc=True, format="mixed").dt.tz_localize(None)
    return (view.sort_values(keys or cols, kind="stable", na_position="first") if len(view) else view).reset_index(drop=True)


def _prepare_column_encoders(frame):
    """Classify columns once so row bytes can be streamed in bounded RAM chunks with bit-exact SHA-256."""
    encoders = []
    for name in frame:
        series = frame[name]
        missing = series.isna().to_numpy(dtype=np.bool_, copy=False)
        if (
            not isinstance(series.dtype, pd.StringDtype)
            and (
                pd.api.types.is_numeric_dtype(series)
                or pd.api.types.is_bool_dtype(series)
                or (
                    pd.api.types.is_object_dtype(series)
                    and pd.api.types.infer_dtype(series, skipna=True)
                    in ("integer", "floating", "mixed-integer-float", "boolean")
                )
            )
        ):
            encoders.append(("num", series, missing))
        else:
            codes, unique = pd.factorize(series)
            dictionary = [hashlib.sha256(encoded(scalar(x))).digest() for x in unique] + [bytes(32)]
            table = np.frombuffer(b"".join(dictionary), dtype="u1").reshape(-1, 32)
            encoders.append(("str", codes, missing, table))
    return encoders


def _encode_chunk(encoders, start: int, end: int) -> np.ndarray:
    n = end - start
    ncols = len(encoders)
    if ncols == 0 or n == 0:
        return np.empty((n, ncols * 33), dtype="u1")
    out = np.zeros((n, ncols * 33), dtype="u1")
    for ci, enc in enumerate(encoders):
        base = ci * 33
        if enc[0] == "num":
            _, series, missing = enc
            miss = missing[start:end]
            vals = series.iloc[start:end].to_numpy(dtype="<f8", na_value=0, copy=True)
            vals[miss | (vals == 0)] = 0
            out[:, base] = ~miss
            out[:, base + 1:base + 9] = vals.view("u1").reshape(-1, 8)
        else:
            _, codes, missing, table = enc
            miss = missing[start:end]
            out[:, base] = ~miss
            out[:, base + 1:base + 33] = table[codes[start:end]]
    return out


def row_bytes(frame):
    """A null bit and fixed-width value per field. Strings use domain-separated SHA-256."""
    encoders = _prepare_column_encoders(frame)
    return np.ascontiguousarray(_encode_chunk(encoders, 0, len(frame)))


def slice_hashes(part, kind, symbol_counts=()):
    """Hash ordered rows once in bounded RAM chunks. Each contiguous symbol uses the same logical header."""
    header = encoded([VERSION, kind, list(part)])
    n_rows = len(part)
    encoders = _prepare_column_encoders(part)
    chunk_limit = 32768
    h_whole = hashlib.sha256(header)
    symbol_hashes = {}
    sym_list = list(symbol_counts)
    if sym_list:
        pos = 0
        for symbol, count in sym_list:
            h_sym = hashlib.sha256(header)
            end = pos + count
            cur = pos
            while cur < end:
                nxt = min(end, cur + chunk_limit)
                chunk = _encode_chunk(encoders, cur, nxt)
                h_whole.update(chunk)
                h_sym.update(chunk)
                cur = nxt
            symbol_hashes[symbol] = h_sym.hexdigest()
            pos = end
        # Cover any trailing rows if symbol_counts summed to fewer than n_rows (defensive)
        while pos < n_rows:
            nxt = min(n_rows, pos + chunk_limit)
            h_whole.update(_encode_chunk(encoders, pos, nxt))
            pos = nxt
    else:
        pos = 0
        while pos < n_rows:
            nxt = min(n_rows, pos + chunk_limit)
            h_whole.update(_encode_chunk(encoders, pos, nxt))
            pos = nxt
    return h_whole.hexdigest(), symbol_hashes


def logical_hash(frame, kind="table"):
    return slice_hashes(ordered(frame), kind)[0]


def atomic(path, content):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name("." + uuid4().hex + ".tmp")
    try:
        with tmp.open("xb") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def read(path):
    return json.loads(Path(path).read_text(encoding="utf-8-sig"))


@contextmanager
def gate(root):
    root.mkdir(parents=True, exist_ok=True)
    with closing(sqlite3.connect(root / "gc_gate.sqlite", timeout=300)) as db:
        db.execute("BEGIN IMMEDIATE")
        yield db
        db.commit()


def live(pid):
    if os.name == "nt":
        from ctypes import wintypes
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        handle = kernel.OpenProcess(0x100000, False, pid)
        if not handle:
            return ctypes.get_last_error() != 87
        try:
            return kernel.WaitForSingleObject(wintypes.HANDLE(handle), 0) != 0
        finally:
            kernel.CloseHandle(wintypes.HANDLE(handle))
    try:
        os.kill(pid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True


def blob_path(root, item):
    sha, fmt = item["sha256"], item["format"]
    if not re.fullmatch("[a-f0-9]{64}", sha) or fmt not in ("parquet", "json.gz"):
        raise ValueError("Invalid CAS reference")
    return root / "blobs" / sha[:2] / (sha + "." + fmt)


class Lease:
    def __init__(self, data_dir):
        self.root = Path(data_dir) / "snapshots"
        self.token = uuid4().hex
        self.path = self.root / "leases" / (self.token + ".json")
        self.created = stamp()

    def register_locked(self, slices):
        atomic(self.path, encoded(dict(pid=os.getpid(), token=self.token, createdAt=self.created,
                                      blobShas=[s["sha256"] for s in slices])))

    def publish(self, path, value, runs_dir):
        with gate(self.root) as db:
            remember_runs(db, runs_dir)
            atomic(path, encoded(value))

    def close(self):
        if self.path.exists():
            with gate(self.root):
                self.path.unlink(missing_ok=True)


def remember_runs(db, runs_dir):
    db.execute("CREATE TABLE IF NOT EXISTS archives (path TEXT PRIMARY KEY)")
    db.execute("INSERT OR IGNORE INTO archives VALUES (?)", [str(Path(runs_dir).resolve())])


@lru_cache(maxsize=1)
def _cached_runtime_env() -> tuple[tuple[str, str], ...]:
    try:
        git = subprocess.run(["git", "-C", str(Path(__file__).parent), "rev-parse", "HEAD"],
                             stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=5,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        revision = git.stdout.strip() or "unknown"
    except (OSError, subprocess.TimeoutExpired):
        revision = "unknown"
    return (
        ("engineGitCommit", revision),
        ("pythonVersion", platform.python_version()),
        ("pandasVersion", pd.__version__),
        ("numpyVersion", np.__version__),
        ("duckdbVersion", duckdb.__version__),
    )


def runtime_env():
    return dict(_cached_runtime_env())


def should_use_exploratory_snapshot(spec: dict | None) -> bool:
    """Return True only for explicitly exploratory runs; fail closed to formal CAS on seal/holdout/replay."""
    if not isinstance(spec, dict):
        return False
    mode = str(spec.get("snapshotMode") or "").strip().lower()
    if mode == "formal":
        return False
    if (
        spec.get("formalArchive") is True
        or spec.get("requireCasSnapshot") is True
        or spec.get("isFinalHoldoutUnseal") is True
        or spec.get("holdoutBinding") is not None
        or bool(str(spec.get("unsealReservationToken") or "").strip())
        or bool(spec.get("snapshotManifestPath"))
    ):
        return False
    if mode == "exploratory" or spec.get("exploratory") is True:
        return True
    return os.environ.get("SRW_SNAPSHOT_MODE", "").strip().lower() == "exploratory"


def build_exploratory_manifest(conn, spec, scope, engine, run_id, data_dir=None):
    """O(1) <1ms epoch manifest for exploratory runs: zero row_bytes, zero Parquet write, zero gc_gate lock."""
    table_epochs = {}
    if conn is not None:
        try:
            available = {
                ((catalog + ".") if catalog == "fdb" else "") + table
                for catalog, table in conn.execute(
                    "SELECT table_catalog, table_name FROM information_schema.tables"
                ).fetchall()
            }
            for kind in scope.get("usedTables", ()):
                if kind not in TABLES or kind not in available:
                    continue
                schema_rows = conn.execute(f"DESCRIBE {kind}").fetchall()
                col_names = {r[0] for r in schema_rows}
                dt = next((d for d in DATES if d in col_names), None)
                if dt:
                    cnt, max_d = conn.execute(f"SELECT COUNT(*), MAX({dt}) FROM {kind}").fetchone()
                    table_epochs[kind] = {"rowCount": int(cnt or 0), "maxDate": scalar(max_d)}
                else:
                    cnt = conn.execute(f"SELECT COUNT(*) FROM {kind}").fetchone()[0]
                    table_epochs[kind] = {"rowCount": int(cnt or 0), "maxDate": None}
        except Exception:
            pass

    db_files = []
    resolved_dir = data_dir or (spec.get("dataDir") if isinstance(spec, dict) else None)
    if resolved_dir:
        db_dir = Path(resolved_dir).expanduser().resolve() / "duckdb"
        for name in ("market.duckdb", "fundamentals.duckdb"):
            p = db_dir / name
            try:
                st = p.stat()
                db_files.append({"name": name, "bytes": int(st.st_size), "mtimeNs": int(st.st_mtime_ns)})
            except OSError:
                pass

    manifest = dict(
        schemaVersion=1,
        serialization=EXPLORATORY_VERSION,
        snapshotMode="exploratory",
        runId=run_id,
        createdAt=stamp(),
        engineType=engine,
        **fingerprints(spec, engine),
        runtimeEnv=runtime_env(),
        scope=canonical_json(scope),
        schemas={},
        slices=[],
        tableEpochs=table_epochs,
        dbFiles=db_files,
    )
    manifest["dataDigest"] = manifest_digest(manifest)
    if resolved_dir:
        manifest["sourceDataDir"] = str(Path(resolved_dir).expanduser().resolve())
    return manifest


def make_scope(spec, symbols, benchmark, defensive, warm, start, end, freq_symbols, panel=False, include_pit=False):
    from ..core.iteration_ledger import extract_spec_family_scope
    freqs = sorted(freq_symbols)
    freq = spec.get("freq", "1d")
    tables = {"security_meta", "etf_affine_factors", "adjust_factors", "security_actions", "trade_calendar", "universe_members",
              "universe_member_snapshots", "daily_valuation", "industry_membership_history"}
    if "1d" in freqs:
        tables.add("bars_daily")
    if any(f != "1d" for f in freqs):
        tables.add("bars_minute")
    if panel:
        tables.update(("universe_member_intervals", "fdb.daily_valuation"))
    if include_pit:
        tables.update(PIT_TABLES)
    return dict(market=spec.get("market", "CN"), universeMode=spec.get("universeMode", "explicit"),
                universeId=extract_spec_family_scope(spec)["universeId"], symbols=sorted(set(symbols)), benchmark=benchmark,
                defensive=defensive, freq=freq, extraFreqs=[f for f in freqs if f != freq],
                frequencySymbols={f: sorted(set(freq_symbols[f])) for f in freqs}, warmStart=warm, startDate=start,
                endDate=end, adjust=spec.get("adjust", "hfq" if panel else "qfq"), matchMode=spec.get("matchMode", "next_open"),
                usedTables=sorted(tables), includePit=include_pit, **holdout_metadata(spec))


def annual_visible(index_available):
    filed = """(SELECT min(i.filing_date) FROM fdb.annual_report_index i
                WHERE (i.symbol,i.market,i.fiscal_year,i.report_version) =
                      (a.symbol,a.market,a.fiscal_year,a.report_version)
                AND i.filing_date >= a.fiscal_year_end)""" if index_available else "NULL::DATE"
    # A later filing is evidence against applying the missing-filing proxy early.
    return f"coalesce({filed}, CASE WHEN NOT coalesce(a.restated_flag,false) THEN a.fiscal_year_end + 120 END) <= ?"


def table_inputs(conn, scope):
    available = {((catalog + ".") if catalog == "fdb" else "") + table for catalog, table in
                 conn.execute("SELECT table_catalog, table_name FROM information_schema.tables").fetchall()}
    for kind in scope["usedTables"]:
        if kind not in TABLES:
            raise ValueError("Invalid snapshot table")
        if kind not in available:
            continue
        schema = conn.execute(f"DESCRIBE {kind}").fetchall()
        cols = {r[0]: r[1] for r in schema}
        filters, params = [], []
        def where(sql, value):
            filters.append(sql)
            params.append(value)
        if "symbol" in cols:
            if kind in ("universe_members", "universe_member_intervals", "universe_member_snapshots") and "constituentSymbols" in scope:
                filters.append("(symbol IN (SELECT unnest(?::VARCHAR[])) OR "
                               "(universe_id=? AND symbol IN (SELECT unnest(?::VARCHAR[]))))")
                params.extend((scope["symbols"], scope["resolvedUniverseId"], scope["constituentSymbols"]))
            else:
                where("symbol IN (SELECT unnest(?::VARCHAR[]))", scope["symbols"])
        if "market" in cols:
            where("market = ?", scope["market"])
        if kind in ("bars_daily", "bars_minute"):
            date_col = "trade_date" if kind == "bars_daily" else "bar_time"
            where(date_col + " >= ?", scope["warmStart"])
            if kind == "bars_daily":
                where("symbol IN (SELECT unnest(?::VARCHAR[]))", scope["frequencySymbols"]["1d"])
            else:
                pairs = []
                for f, syms in scope["frequencySymbols"].items():
                    if f != "1d":
                        pairs.append("(freq = ? AND symbol IN (SELECT unnest(?::VARCHAR[])))")
                        params.extend((f, syms))
                filters.append("(" + " OR ".join(pairs) + ")")
        dt = next((d for d in DATES if d in cols), None)
        if dt:
            where(f"CAST({dt} AS DATE) <= ?", scope["endDate"][:10])
        if kind == "universe_member_intervals":
            from ..core.factor_engine import _UNIVERSE_ALIASES
            uid = scope["universeId"]
            aliases = next((group for group in _UNIVERSE_ALIASES if uid in group), (uid,))
            where("universe_id IN (SELECT unnest(?::VARCHAR[]))", list(aliases))
        if kind == "trade_calendar":
            where("trade_date >= ?", scope["warmStart"])
        source = kind
        if kind == "fdb.fundamentals_annual":
            source += " AS a"
            where(annual_visible("fdb.annual_report_index" in available), scope["endDate"][:10])
        projection = "*"
        if kind == "industry_membership_history":
            projection += " REPLACE(CASE WHEN valid_to > ?::DATE THEN NULL ELSE valid_to END AS valid_to)"
            params.insert(0, scope["endDate"][:10])
        yield kind, cols, conn.execute(f"SELECT {projection} FROM {source} WHERE " + " AND ".join(filters), params).fetchdf()


def fingerprints(spec, engine):
    from ..core.factor_engine import panel_options
    options = panel_options(spec)
    portable = {k:v for k,v in spec.items() if k not in ("runId", "dataDir", "sourceDataDir", "holdoutBinding", "unsealReservationToken", "snapshotManifestPath")}
    costs = {k:options[k] for k in ("market", "feeOverrides", "maxAdvParticipation", "impactCoeffBps",
                                    "shortBorrowAnnualRate", "short_borrow_annual_rate") if k in options}
    exclude = {"runId", "dataDir", "sourceDataDir", "holdoutBinding", "unsealReservationToken", "snapshotManifestPath", "startDate", "endDate", "asOfDate", "strategyId",
               "strategyName", "strategyMode", "code", "ruleConfig", "cardRefs", "symbols", "benchmark",
               "universeMode", "universeId", "portfolio", "feeOverrides"}
    params = {k:v for k,v in options.items() if k not in exclude}
    strategy = [engine, spec.get("strategyMode"), spec.get("code"), spec.get("ruleConfig")]
    return dict(specDigest=digest(portable), strategyDigest=digest(strategy), paramsDigest=digest(params),
                costDigest=digest(costs))


def build_manifest(conn, spec, scope, engine, run_id, lease=None):
    slices, schemas = [], {}
    staged_blobs: list[tuple[Path, Path, dict]] = []
    with ExitStack() as stack:
        writer = stack.enter_context(closing(duckdb.connect(":memory:"))) if lease else None
        try:
            # Perform all DuckDB table reads, sorting, SHA-256 hashing, and staging temp blob writes
            # OUTSIDE gc_gate.sqlite so concurrent backtests are never serialized on I/O or hashing!
            for kind, schema, frame in table_inputs(conn, scope):
                schemas[kind] = schema
                frame = ordered(frame)
                if frame.empty:
                    continue
                # Hash contiguous symbol runs in bounded chunks, retaining exact per-symbol identity.
                grouped = frame.groupby("symbol", sort=False).indices if "symbol" in frame else {"": np.arange(len(frame))}
                partitions = defaultdict(list)
                for sym, indices in grouped.items():
                    bucket = hashlib.sha256(sym.encode()).digest()[0] % 32 if len(scope["symbols"]) >= 200 else sym
                    partitions[str(bucket)].append((sym, indices))
                for key, groups in sorted(partitions.items()):
                    part = frame.iloc[np.concatenate([idx for _, idx in groups])]
                    sha, symbol_hashes = slice_hashes(part, kind, ((sym, len(idx)) for sym, idx in groups))
                    fmt = "json.gz" if kind in JSON_TABLES else "parquet"
                    dt = next((d for d in DATES if d in part), None)
                    item = dict(kind=kind, key=key, format=fmt, sha256=sha, rowCount=len(part), bytes=0,
                                minDate=scalar(part[dt].min()) if dt else None, maxDate=scalar(part[dt].max()) if dt else None)
                    if "symbol" in part:
                        item.update(symbols=list(symbol_hashes), symbolDigests=symbol_hashes)
                        if len(groups) == 1:
                            item["symbol"] = groups[0][0]
                    if lease:
                        target = blob_path(lease.root, item)
                        if not target.exists():
                            target.parent.mkdir(parents=True, exist_ok=True)
                            tmp = target.with_name("." + uuid4().hex + ".tmp")
                            if fmt == "json.gz":
                                rows = [dict(zip(part.columns, map(scalar, row))) for row in part.itertuples(index=False, name=None)]
                                raw = gzip.compress(encoded(rows), mtime=0)
                                with tmp.open("xb") as f:
                                    f.write(raw)
                                    f.flush()
                                    os.fsync(f.fileno())
                            else:
                                writer.register("slice_rows", part)
                                try:
                                    writer.execute("COPY slice_rows TO ? (FORMAT PARQUET, COMPRESSION ZSTD)", [str(tmp)])
                                finally:
                                    writer.unregister("slice_rows")
                            staged_blobs.append((tmp, target, item, None, fmt))
                        else:
                            staged_blobs.append((None, target, item, part, fmt))
                    slices.append(item)
            if lease:
                # Narrow gc_gate.sqlite exclusive lock strictly to atomic blob promotion + lease registration!
                with gate(lease.root):
                    for tmp, target, item, fallback_part, fmt in staged_blobs:
                        if tmp is not None:
                            if not target.exists():
                                os.replace(tmp, target)
                            else:
                                tmp.unlink(missing_ok=True)
                        elif not target.exists() and fallback_part is not None:
                            # Rare race: concurrent GC evicted an identical blob between stat and gate.
                            target.parent.mkdir(parents=True, exist_ok=True)
                            if fmt == "json.gz":
                                rows = [dict(zip(fallback_part.columns, map(scalar, row))) for row in fallback_part.itertuples(index=False, name=None)]
                                atomic(target, gzip.compress(encoded(rows), mtime=0))
                            else:
                                tmp2 = target.with_name("." + uuid4().hex + ".tmp")
                                writer.register("slice_rows", fallback_part)
                                try:
                                    writer.execute("COPY slice_rows TO ? (FORMAT PARQUET, COMPRESSION ZSTD)", [str(tmp2)])
                                    os.replace(tmp2, target)
                                finally:
                                    writer.unregister("slice_rows")
                                    tmp2.unlink(missing_ok=True)
                        st = target.stat()
                        item["bytes"] = st.st_size
                        item["mtimeNs"] = st.st_mtime_ns
                    lease.register_locked(slices)
        finally:
            for entry in staged_blobs:
                if entry[0] is not None:
                    entry[0].unlink(missing_ok=True)
    manifest = dict(schemaVersion=1, serialization=VERSION, snapshotMode="formal", runId=run_id, createdAt=stamp(),
                    engineType=engine, **fingerprints(spec, engine), runtimeEnv=runtime_env(),
                    scope=canonical_json(scope), schemas=schemas, slices=slices)
    manifest["dataDigest"] = manifest_digest(manifest)
    if lease:
        manifest["sourceDataDir"] = str(lease.root.parent.resolve())
    return manifest


def manifest_digest(manifest):
    if manifest.get("serialization") == EXPLORATORY_VERSION:
        return digest([EXPLORATORY_VERSION, canonical_json(manifest["scope"]),
                       manifest.get("tableEpochs", {}), manifest.get("dbFiles", [])])
    identity = [(r["kind"], r["key"], r["sha256"]) for r in manifest["slices"]]
    return digest([manifest.get("serialization", VERSION), canonical_json(manifest["scope"]),
                   manifest["schemas"], identity])


def summary(m):
    return dict(dataDigest=m["dataDigest"], sliceCount=len(m["slices"]), totalBytes=sum(r["bytes"] for r in m["slices"]),
                capturedAt=m["createdAt"], engineType=m["engineType"], hasManifest=True,
                snapshotMode=m.get("snapshotMode") or ("exploratory" if m.get("serialization") == EXPLORATORY_VERSION else "formal"))


class UncoveredDependencyError(ValueError):
    def __init__(self, table, symbol=None, freq=None, detail="未覆盖该输入"):
        super().__init__(f"{table}: {detail}")
        self.table, self.symbol, self.freq, self.detail = table, symbol, freq, detail

    def as_dict(self):
        return dict(table=self.table, symbol=self.symbol, freq=self.freq, detail=self.detail)


def literal(value):
    return "'" + str(value).replace("'", "''") + "'"


def identifier(name):
    return '"' + name.replace('"', '""') + '"'


class SnapshotIntegrityError(ValueError):
    code = "SNAPSHOT_INTEGRITY_MISMATCH"

    def __init__(self, kind, key, expected, actual, path):
        self.detail = dict(kind=kind, key=key, expectedSha256=expected, actualSha256=actual, path=str(path))
        super().__init__(f"Snapshot integrity mismatch: {kind}/{key} ({path})")

    def as_dict(self):
        return self.detail.copy()


class SpecIntegrityError(SnapshotIntegrityError):
    code = "SPEC_INTEGRITY_MISMATCH"
    status_code = 409


def read_frozen_spec(run_dir):
    path = Path(run_dir) / "spec.json"
    try:
        spec = read(path)
        if not isinstance(spec, dict):
            raise ValueError("expected a JSON object")
        return spec
    except (FileNotFoundError, ValueError) as exc:
        raise SpecIntegrityError("spec", "spec.json", "JSON object", None, path) from exc


def verify_frozen_spec_integrity(manifest, spec, result_meta=None, frozen_digests=None, *,
                                 expected_spec_digest=None, expected_strategy_digest=None,
                                 expected_params_digest=None, expected_data_digest=None):
    meta = result_meta or {}
    scope = manifest["scope"]

    def check(key, expected, actual):
        if expected != actual:
            raise SpecIntegrityError("spec", key, expected, actual, "spec.json")

    trusted = dict(frozen_digests or {})
    for key, value in (("specDigest", expected_spec_digest), ("strategyDigest", expected_strategy_digest),
                       ("paramsDigest", expected_params_digest), ("dataDigest", expected_data_digest)):
        if value is not None:
            if key in trusted:
                check(key, trusted[key], value)
            trusted[key] = value
    if is_final_archive(spec, scope, meta):
        summary_data_digest = (meta.get("dataVersionSummary") or {}).get("dataDigest")
        if summary_data_digest is not None:
            check("dataDigest", manifest.get("dataDigest"), summary_data_digest)
        for key in ("specDigest", "strategyDigest", "paramsDigest", "dataDigest"):
            if key not in trusted or trusted[key] is None:
                trusted[key] = manifest.get(key)
            value = trusted.get(key)
            if not isinstance(value, str) or not value.strip():
                raise SpecIntegrityError("holdoutLedger", key, "trusted ledger digest", None, "ledger")
    for key, expected in trusted.items():
        check(key, expected, manifest.get(key))
    try:
        computed = fingerprints(spec, manifest["engineType"])
    except (TypeError, ValueError, KeyError) as exc:
        raise SpecIntegrityError("spec", "specDigest", manifest.get("specDigest"), None, "spec.json") from exc
    # Older non-final cached panel manifests hashed the request just before adding
    # the three derived scope fields. Bind all three to the manifest and result
    # before accepting that exact legacy fingerprint; never relax holdout verification.
    proof_keys = ("actualSymbols", "actualSymbolsDigest", "universeResolutionMode")
    if (computed["specDigest"] != manifest.get("specDigest") and manifest["engineType"] == "panel_quant"
            and meta.get("calcEngineVersion") == "v2.1-strict-pit" and not is_final_archive(spec, scope, meta)
            and all(k in scope and scope[k] == spec.get(k) == meta.get(k) for k in proof_keys)
            and digest(scope["actualSymbols"]) == scope["actualSymbolsDigest"]):
        legacy = fingerprints({k: v for k, v in spec.items() if k not in proof_keys}, "panel_quant")
        if all(manifest.get(k) == v for k, v in legacy.items()):
            computed = legacy
    for key, actual in computed.items():
        check(key, manifest.get(key), actual)
    from ..core.factor_engine import panel_options
    cfg = panel_options(spec) if manifest["engineType"] == "panel_quant" else spec
    for key in ("startDate", "endDate", "market"):
        value = cfg.get("asOfDate") if key == "endDate" and manifest["engineType"] == "panel_quant" else None
        if value or cfg.get(key):
            raw = str(value or cfg[key])
            check(key, scope.get(key), raw.upper() if key == "market" else raw[:10])
    for key in ("isFinalHoldoutUnseal", "unsealReservationToken", "holdoutBinding", "strategyFamilyId",
                "holdoutStartDate", "actualSymbols", "actualSymbolsDigest", "universeResolutionMode"):
        if any(key in record for record in (spec, scope, meta)):
            check(key, spec.get(key), meta.get(key))
            check(key, spec.get(key), scope.get(key))


def verify_manifest_digest(manifest):
    expected = manifest.get("dataDigest")
    try:
        actual = manifest_digest(manifest)
        ser = manifest.get("serialization", VERSION)
        if (actual == expected and ser in (VERSION, EXPLORATORY_VERSION)
                and all(r["kind"] in manifest["schemas"] for r in manifest["slices"])):
            return
    except (TypeError, KeyError, ValueError):
        actual = None
    raise SnapshotIntegrityError("manifest", manifest.get("runId"), expected, actual, "data_manifest.json")


def resolve_run_data_dir(run_dir, explicit_data_dir=None):
    if explicit_data_dir and str(explicit_data_dir).strip():
        return Path(explicit_data_dir).resolve()
    run = Path(run_dir).resolve()
    for name, key in (("data_manifest.json", "sourceDataDir"), ("spec.json", "dataDir")):
        if (run / name).is_file():
            value = read(run / name).get(key)
            if isinstance(value, str) and value.strip():
                return Path(value).resolve()
    return run.parent.parent


def _read_raw_slice_frame(path, item, schema, *, conn=None):
    if item["format"] == "parquet":
        with ExitStack() as stack:
            reader = conn or stack.enter_context(closing(duckdb.connect(":memory:")))
            frame = reader.execute("SELECT * FROM read_parquet(?)", [str(path)]).fetchdf()
    elif item["format"] == "json.gz":
        with gzip.open(path, "rt", encoding="utf8") as f:
            rows = json.load(f)
        if any(set(row) != schema.keys() for row in rows):
            raise ValueError("Unexpected JSON fields")
        frame = pd.DataFrame(rows)
        if rows == [] and len(schema):
            frame = pd.DataFrame(columns=list(schema))
    else:
        raise ValueError("Invalid format")
    if len(frame) != item["rowCount"] or set(frame) != schema.keys():
        raise ValueError("Invalid slice content, row count or columns")
    return frame


def load_verified_slice(root, item, schema, *, conn=None):
    kind, expected = item["kind"], item["sha256"]
    path = blob_path(root, item)
    actual = None
    try:
        frame = _read_raw_slice_frame(path, item, schema, conn=conn)
        part = ordered(frame)
        counts = part.groupby("symbol", sort=False).size().items() if "symbol" in part else ()
        actual, hashes = slice_hashes(part, kind, counts)
        if actual != expected:
            raise ValueError("Invalid slice content, row count or columns")
        if "symbol" in part and (hashes != item.get("symbolDigests") or list(hashes) != item.get("symbols")):
            raise ValueError("Invalid symbol index")
        return part
    except Exception as exc:
        raise SnapshotIntegrityError(kind, item["key"], expected, actual, path) from exc


def load_fast_slice(root, item, schema, *, conn=None):
    """Fast-path CAS loader: skip full sort and 33-byte cell re-hashing when (size, mtime_ns) is unchanged."""
    path = blob_path(root, item)
    try:
        st = path.stat()
    except OSError as exc:
        raise SnapshotIntegrityError(item["kind"], item["key"], item["sha256"], None, path) from exc
    if item.get("mtimeNs") is not None and st.st_size == item.get("bytes") and st.st_mtime_ns == item.get("mtimeNs"):
        try:
            frame = _read_raw_slice_frame(path, item, schema, conn=conn)
            for column in (c for c in DATES if c in frame):
                s = frame[column]
                if pd.api.types.is_datetime64_any_dtype(s.dtype):
                    if getattr(s.dtype, "tz", None) is not None:
                        frame[column] = s.dt.tz_convert("UTC").dt.tz_localize(None)
                else:
                    frame[column] = pd.to_datetime(s, utc=True, format="mixed").dt.tz_localize(None)
            return frame
        except Exception as exc:
            raise SnapshotIntegrityError(item["kind"], item["key"], item["sha256"], None, path) from exc
    return load_verified_slice(root, item, schema, conn=conn)


class SnapshotDataStore:
    """Query only captured, typed relations in a private in-memory database."""
    missing = False
    has_table = DuckDBStore.has_table
    transaction = DuckDBStore.transaction

    def __init__(self, data_dir, manifest, cutoff=None, *, _verified=None, verify_slices=False):
        self.manifest = manifest if isinstance(manifest, dict) else read(manifest)
        verify_manifest_digest(self.manifest)
        self.scope = self.manifest["scope"]
        self.cutoff = cutoff
        self.verify_slices = verify_slices
        self.end_time = (cutoff if cutoff and len(cutoff) > 10 else (cutoff or self.scope["endDate"])[:10] + " 23:59:59.999999")
        self.conn = duckdb.connect(":memory:")
        try:
            self._mount(Path(data_dir) / "snapshots", _verified)
            self.conn.execute("SET enable_external_access=false")
        except BaseException:
            self.close()
            raise

    def _mount(self, root, cache):
        schemas = self.manifest["schemas"]
        self.attached = any(k.startswith("fdb.") for k in schemas)
        if self.attached:
            self.conn.execute("ATTACH ':memory:' AS fdb")
        loader = load_verified_slice if self.verify_slices else load_fast_slice
        for kind, schema in schemas.items():
            if kind not in TABLES:
                raise ValueError("Invalid snapshot table")
            parts = [r for r in self.manifest["slices"] if r["kind"] == kind]
            cols = []
            for k, t in schema.items():
                if not re.fullmatch(r"[A-Z0-9_ (),]+", t):
                    raise ValueError("Invalid logical type")
                cols.append(f"{identifier(k)} {t}")
            self.conn.execute(f"CREATE TABLE {kind} ({', '.join(cols)})")
            for item in parts:
                key = kind, item["key"], item["sha256"]
                if cache is not None and key in cache:
                    frame = cache[key]
                else:
                    frame = loader(root, item, schema, conn=self.conn)
                    if cache is not None:
                        cache[key] = frame
                self.conn.register("verified_rows", frame)
                try:
                    self.conn.execute(f"INSERT INTO {kind} BY NAME SELECT * FROM verified_rows")
                finally:
                    self.conn.unregister("verified_rows")
        if self.cutoff:
            # Filter the report before hiding future index entries, otherwise a late
            # filing could be mistaken for a missing filing and enter at year-end + 120.
            if "fdb.fundamentals_annual" in schemas:
                visible = annual_visible("fdb.annual_report_index" in schemas)
                self.conn.execute(f"DELETE FROM fdb.fundamentals_annual AS a WHERE NOT coalesce(({visible}), false)",
                                  [self.cutoff[:10]])
            for kind, schema in schemas.items():
                dt = next((d for d in DATES if d in schema), None)
                if dt:
                    limit = self.end_time if dt == "bar_time" else self.cutoff[:10]
                    if kind == "bars_daily" and len(self.cutoff) > 10:
                        close = {"CN":"15:00", "US":"16:00", "HK":"16:00"}.get(self.scope["market"], "24:00")
                        if self.cutoff[11:16] < close:
                            limit = (pd.Timestamp(self.cutoff[:10]) - pd.Timedelta(days=1)).date().isoformat()
                    self.conn.execute(f"DELETE FROM {kind} WHERE {dt} > ?", [limit])
                    if kind == "industry_membership_history":
                        self.conn.execute("UPDATE industry_membership_history SET valid_to=NULL WHERE valid_to>?", [limit])
                    if kind == "bars_minute":
                        # Imported higher-timeframe rows may be labelled at their open.
                        # Remove a partial bar from the backing relation as well as history().
                        self.conn.execute("""
                            DELETE FROM bars_minute WHERE freq <> ?
                                AND coalesce(source,'') NOT IN ('baostock','baostock_raw')
                                AND bar_time + try_cast(regexp_extract(freq,'^[0-9]+') AS INTEGER)
                                    * CASE WHEN ends_with(freq,'h') THEN INTERVAL '1 hour' ELSE INTERVAL '1 minute' END
                                    > CAST(? AS TIMESTAMP)
                        """, [self.scope["freq"], limit])

    def close(self):
        self.conn.close()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.close()

    def check(self, table, symbols=None, freq=None, start=None, end=None):
        permitted = self.scope["frequencySymbols"].get(freq, []) if freq else self.scope["symbols"]
        bad = next((s for s in symbols or [] if s not in permitted), None)
        if table not in self.scope["usedTables"] or bad or (freq and freq not in self.scope["frequencySymbols"]):
            raise UncoveredDependencyError(table, bad or next(iter(symbols or []), None), freq)
        if ((start and str(start)[:10] < self.scope["warmStart"])
                or (end and str(end)[:10] > (self.cutoff or self.scope["endDate"])[:10])
                or (end and table == "bars_minute" and pd.Timestamp(end) > pd.Timestamp(self.end_time))):
            raise UncoveredDependencyError(table, next(iter(symbols or []), None), freq, "日期超出快照范围")

    def query_bars(self, symbols, freq, start, end):
        if freq == "1d":
            return self.query_daily_bars(symbols, start, end)
        return self.query_minute_bars(symbols, freq, start, end)

    def query_trade_calendar(self, market, start, end):
        self.check("trade_calendar", start=start, end=end)
        if market != self.scope["market"]:
            raise UncoveredDependencyError("trade_calendar", detail=market)
        return self.conn.execute("SELECT * FROM trade_calendar WHERE market=? AND trade_date BETWEEN ? AND ? ORDER BY trade_date",
                                 [market, start, end]).fetchdf()

    def __getattr__(self, name):
        tables = dict(query_industry_membership_history="industry_membership_history", query_daily_bars="bars_daily",
                      query_daily_bars_fast="bars_daily", query_minute_bars="bars_minute",
                      query_security_actions="security_actions", query_security_meta="security_meta",
                      query_adjust_factors="adjust_factors", query_adjust_factors_fast="adjust_factors",
                      query_daily_valuation="daily_valuation", query_symbol_sectors="universe_members",
                      query_symbol_sector_timeline="universe_member_snapshots", query_universe_members="universe_members",
                      list_symbols_by_market="bars_daily")
        if name not in tables:
            raise AttributeError(name)
        method = getattr(DuckDBStore, name)
        def query(*args, **kwargs):
            values = inspect.signature(method).bind(self, *args, **kwargs).arguments
            freq = values.get("freq", "1d" if name in ("query_daily_bars", "query_daily_bars_fast") else None)
            table = "bars_minute" if name == "list_symbols_by_market" and freq != "1d" else tables[name]
            if name == "query_industry_membership_history" and table not in self.scope["usedTables"]:
                return []
            self.check(table, values.get("symbols"), freq, values.get("start_date") or values.get("start_time"),
                       values.get("end_date") or values.get("end_time") or values.get("as_of_date"))
            if values.get("market") and values["market"] != self.scope["market"]:
                raise UncoveredDependencyError(table, detail="市场超出快照范围")
            if name == "query_universe_members" and values.get("universe_id") not in (self.scope["universeId"], self.scope.get("resolvedUniverseId")):
                raise UncoveredDependencyError(table, detail="成分池超出快照范围")
            if name == "list_symbols_by_market" and "poolSymbols" in self.scope:
                excluded = set(values.get("exclude_symbols") or [])
                return [s for s in self.scope["poolSymbols"] if s not in excluded]
            return method(self, *args, **kwargs)
        return query


def _references(value):
    if isinstance(value, dict):
        if "slices" in value and isinstance(value["slices"], list):
            yield from (s["sha256"] for s in value["slices"])
        for key in ("originalManifest", "currentManifest", "currentResultSnapshot", "dataManifest"):
            if key in value:
                yield from _references(value[key])


def _pool(data_dir, runs_dir, delete):
    root = Path(data_dir) / "snapshots"
    stats = dict(ok=True, blobCount=0, totalBytes=0, orphanCount=0, orphanBytes=0, deletedCount=0)
    if not root.exists() or (not (root / "gc_gate.sqlite").exists() and not (root / "blobs").exists()):
        return stats
    with gate(root) as db:
        refs = set()
        for path in (root / "leases").glob("*.json"):
            lease = read(path)
            if live(lease["pid"]):
                refs.update(lease["blobShas"])
            elif delete:
                path.unlink()
        bases = {Path(runs_dir)}
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='archives'").fetchone():
            bases.update(Path(r[0]) for r in db.execute("SELECT path FROM archives"))
        for base in bases:
            for pattern in ("*/data_manifest.json", "*/comparisons/*.json"):
                for path in base.glob(pattern):
                    refs.update(_references(read(path)))
        for path in (root / "blobs").glob("*/*"):
            sha = path.name.split(".")[0]
            if not re.fullmatch("[0-9a-f]{64}", sha):
                continue
            size = path.stat().st_size
            stats["blobCount"] += 1
            stats["totalBytes"] += size
            if sha not in refs:
                stats["orphanCount"] += 1
                stats["orphanBytes"] += size
                if delete:
                    path.unlink()
                    stats["deletedCount"] += 1
    return stats


def get_snapshot_pool_stats(data_dir, runs_dir):
    return _pool(data_dir, runs_dir, False)


def gc_snapshot_pool(data_dir, runs_dir, *, dry_run=False):
    return dict(_pool(data_dir, runs_dir, not dry_run), dryRun=dry_run)


def diff_index(old, new):
    def index(manifest):
        return {(s["kind"], s["key"]):s for s in manifest["slices"]}
    a, b = index(old), index(new)
    changes = []
    symbols = set()
    tables = {k for k in old["schemas"].keys() | new["schemas"].keys()
              if old["schemas"].get(k) != new["schemas"].get(k)}
    for key in sorted(a.keys() | b.keys()):
        left, right = a.get(key, {}), b.get(key, {})
        if left.get("sha256") == right.get("sha256"):
            continue
        tables.add(key[0])
        l, r = left.get("symbolDigests", {}), right.get("symbolDigests", {})
        changed = {s for s in l.keys() | r.keys() if l.get(s) != r.get(s)}
        symbols.update(changed)
        changes.append((key[0], left, right, changed))
    def pool(manifest):
        scope = manifest["scope"]
        return set(scope.get("constituentSymbols", scope.get("actualSymbols", scope.get("poolSymbols", scope["symbols"]))))

    added, removed = pool(new) - pool(old), pool(old) - pool(new)
    if (len(old["scope"]["symbols"]) < 200) != (len(new["scope"]["symbols"]) < 200):
        # Crossing the partition threshold moves unchanged symbols between CAS blobs.
        def by_symbol(manifest):
            return {(s["kind"], sym): sha for s in manifest["slices"] for sym, sha in s.get("symbolDigests", {}).items()}
        left, right = by_symbol(old), by_symbol(new)
        changed_keys = {key for key in left.keys() | right.keys() if left.get(key) != right.get(key)}
        symbols = {sym for _, sym in changed_keys}
        tables = {k for k in tables if old["schemas"].get(k) != new["schemas"].get(k)
                  or "symbol" not in new["schemas"].get(k, {})} | {kind for kind, _ in changed_keys}
    return changes, dict(addedSymbols=sorted(added), removedSymbols=sorted(removed),
                         changedSymbols=sorted(symbols | added | removed), changedTables=sorted(tables), changedSliceCount=len(changes),
                         totalSliceCount=len(a.keys() | b.keys()), dataDigest=old["dataDigest"], currentDataDigest=new["dataDigest"])


def current_universe_scope(store, original, spec):
    from ..core.factor_engine import CN_INDEX_CODES, _constituent_roster, market_bar_pool, panel_options, present_market_symbols
    from ..core.iteration_ledger import NON_NAMED_UNIVERSES, normalize_scope_symbols, symbol_scope
    scope = original["scope"]
    uid = scope["universeId"]
    panel = original["engineType"] == "panel_quant"
    options = panel_options(spec) if panel else spec
    requested = options.get("symbols") or []
    if isinstance(requested, str):
        requested = requested.split(",")
    old_pool = set(scope.get("actualSymbols", scope.get("poolSymbols", scope["symbols"])))
    auxiliary = {s for s in (scope.get("benchmark"), scope.get("defensive")) if s}
    mode = scope.get("universeResolutionMode")
    resolved_id = scope.get("resolvedUniverseId")
    updated = dict(scope)
    legacy_all = uid == "cn_all" and mode in {"explicit", "duckdb_all"}
    if uid not in NON_NAMED_UNIVERSES and not legacy_all:
        pool, mode, resolved_id, periods = _constituent_roster(store, uid, scope["market"], scope["startDate"], scope["endDate"])
        if "constituentSnapshotDates" in scope or mode == "historical_snapshots" and mode != scope.get("universeResolutionMode"):
            updated["constituentSnapshotDates"] = sorted({since for _, since, _ in periods}) if mode == "historical_snapshots" else []
        if "constituentSymbols" in scope:
            # A named event/panel run can select a subset. Track changes to the whole
            # index without attributing previously unselected bars to the archive.
            updated["constituentSymbols"] = sorted(pool)
            pool = (pool & old_pool) | (pool - set(scope["constituentSymbols"]))
            if scope.get("universeResolutionMode") == "subset_override":
                mode = "subset_override"
    elif mode == "duckdb_all" or (uid in {"duckdb_all", "cn_all", "all", "screener"} and not requested):
        if requested:
            # Explicit market-wide candidate lists may include a symbol with only metadata.
            pool = present_market_symbols(store, scope["market"], normalize_scope_symbols(requested, scope["market"]))
        else:
            pool = market_bar_pool(store, scope["market"], scope["freq"], scope["warmStart"], scope["endDate"]) - auxiliary
        if panel and scope["market"] == "CN" and not requested:
            pool -= CN_INDEX_CODES
    else:
        return scope
    if panel:
        pool -= auxiliary
    if "resolvedUniverseId" in scope:
        updated["resolvedUniverseId"] = resolved_id
    if mode and "universeResolutionMode" in scope:
        updated["universeResolutionMode"] = mode
    if pool == old_pool:
        return updated
    added, removed = pool - old_pool, old_pool - pool
    # Benchmarks and defensive assets can also be former pool members.
    aux_inputs = auxiliary & set(scope["symbols"])
    updated["symbols"] = sorted((set(scope["symbols"]) - removed) | added | aux_inputs)
    updated["frequencySymbols"] = {
        freq: sorted((set(syms) - removed) | (aux_inputs & set(syms)) | added)
        for freq, syms in scope["frequencySymbols"].items()
    }
    if "poolSymbols" in scope:
        updated["poolSymbols"] = sorted(pool)
    if "actualSymbols" in scope:
        updated.update(symbol_scope(pool, mode or scope.get("universeResolutionMode")))
    return updated


def check_drift(run_dir, data_dir=None):
    path = Path(run_dir) / "data_manifest.json"
    if not path.is_file():
        return dict(ok=True, status="legacy_no_manifest", hasManifest=False, changedSymbols=[], changedTables=[])
    original = read(path)
    verify_manifest_digest(original)
    data_dir = resolve_run_data_dir(run_dir, data_dir)
    market = resolve_duckdb_path(data_dir, create_dir=False)
    if not market.is_file():
        return dict(ok=False, status="missing_database", hasManifest=True, error="行情库缺失")
    fdb = market.with_name("fundamentals.duckdb")
    paths = [market, fdb] if fdb.exists() and original["engineType"] == "panel_quant" else [market]
    with acquire_db_locks(paths), DuckDBStore(data_dir, read_only=True) as store:
        if len(paths) == 2:
            store.conn.execute(f"ATTACH {literal(fdb.as_posix())} AS fdb (READ_ONLY)")
        with store.transaction():
            spec = read_frozen_spec(run_dir) if (Path(run_dir) / "spec.json").is_file() else {}
            scope = current_universe_scope(store, original, spec)
            current = build_manifest(store.conn, {}, scope, original["engineType"], original["runId"])
    _, diff = diff_index(original, current)
    return dict(ok=True, hasManifest=True, status="input_consistent" if original["dataDigest"] == current["dataDigest"] else "input_changed", **diff)


def row_changes(data_dir, original, current):
    changes, out = diff_index(original, current)
    root = Path(data_dir) / "snapshots"
    fields, added, removed = [], [], []
    by_symbol, by_table = defaultdict(int), defaultdict(int)
    with closing(duckdb.connect(":memory:")) as conn:
        def rows(part, changed, schema):
            if not part:
                return {}
            frame = load_verified_slice(root, part, schema, conn=conn)
            if changed:
                frame = frame[frame["symbol"].isin(changed)]
            records = [dict(zip(frame.columns, map(scalar, r))) for r in frame.itertuples(index=False, name=None)]
            return {tuple(r.get(k) for k in KEYS if k in r):r for r in records}

        for table, left, right, changed in changes:
            a, b = rows(left, changed, original["schemas"].get(table)), rows(right, changed, current["schemas"].get(table))
            for key in sorted(a.keys() | b.keys(), key=str):
                before, after = a.get(key), b.get(key)
                row = after or before
                day = next((row.get(d) for d in DATES if row.get(d)), None)
                if day and str(day).endswith("T00:00:00"):
                    day = day[:10]
                info = dict(symbol=row.get("symbol"), date=day, table=table)
                count = 0
                if before is None or after is None:
                    (added if before is None else removed).append(dict(info, row=row, changeType="added" if before is None else "removed"))
                    count = 1
                else:
                    for col in sorted(before.keys() | after.keys()):
                        x, y = before.get(col), after.get(col)
                        if x != y:
                            pct = (y-x)/abs(x)*100 if isinstance(x,(int,float)) and isinstance(y,(int,float)) and x else None
                            fields.append(dict(info, field=col, oldValue=x, newValue=y, deltaPct=pct))
                            count += 1
                if count:
                    by_table[table] += count
                    if info["symbol"]:
                        by_symbol[info["symbol"]] += count
    return dict(out, addedDates=added, removedDates=removed, fieldChanges=fields, preview=(fields[:200] + added[:200] + removed[:200])[:200],
                bySymbol=dict(by_symbol), byTable=dict(by_table), totalChanges=sum(by_table.values()))


def result_diff(a, b):
    def trade_index(rows):
        indexed, counts = {}, defaultdict(int)
        for r in rows:
            key = r["date"], r["symbol"], r["side"]
            indexed[(*key, counts[key])] = r
            counts[key] += 1
        return indexed

    old, new = trade_index(a["trades"]), trade_index(b["trades"])
    changed_dates = set()
    trades = dict(onlyInOriginal=[], onlyInCurrent=[], modified=[])
    price_diff = 0.
    for key in sorted(old.keys() | new.keys()):
        x, y = old.get(key), new.get(key)
        if x and y:
            delta = abs(x["price"] - y["price"])
            price_diff = max(price_diff, delta)
            if x["shares"] == y["shares"] and delta <= 1e-6 and all(
                    abs((x.get(k) or 0)-(y.get(k) or 0)) <= 1e-6 for k in ("fee","amount","pnl")):
                continue
            trades["modified"].append(dict(original=x, current=y))
        elif x:
            trades["onlyInOriginal"].append(x)
        else:
            trades["onlyInCurrent"].append(y)
        changed_dates.add(key[0])
    for left_trade, right_trade in zip(a["trades"], b["trades"]):
        if any(left_trade[key] != right_trade[key] for key in ("date", "symbol", "side", "shares")):
            changed_dates.update((left_trade["date"], right_trade["date"]))
    equity, max_eq, max_cash = [], 0., 0.
    left, right = ({r["date"]:r for r in result["equityCurve"]} for result in (a,b))
    for day in sorted(left.keys() | right.keys()):
        x, y = left.get(day, {}), right.get(day, {})
        v, w = x.get("equity"), y.get("equity")
        delta = w-v if v is not None and w is not None else None
        if delta is None:
            changed_dates.add(day)
        else:
            cash = abs(x["cash"]-y["cash"])
            max_eq, max_cash = max(max_eq, abs(delta)), max(max_cash, cash)
            if max(abs(delta), cash) > 1e-6:
                changed_dates.add(day)
        equity.append(dict(date=day, original=v, current=w, delta=delta))
    def metrics(result):
        m = result["metrics"]
        return {**{k:m.get(k, m.get("sharpeRatio" if k == "sharpe" else k+"Pct")) for k in ("totalReturn","annualizedReturn","maxDrawdown","sharpe","winRate")},
                "equityPoints":len(result["equityCurve"]), "tradeCount":len(result["trades"]),
                "firstTradeDate":result["trades"][0]["date"] if result["trades"] else None}
    m1, m2 = metrics(a), metrics(b)
    return dict(tradeDiff=trades, equityDiff=equity, metricsDiff={k:dict(original=x,current=m2[k],
                delta=m2[k]-x if isinstance(x,(int,float)) and isinstance(m2[k],(int,float)) else None) for k,x in m1.items()},
                firstDivergentDate=min(changed_dates, default=None), exactMatch=not changed_dates, maxEquityDiff=max_eq,
                maxCashDiff=max_cash, maxFillPriceDiff=price_diff)


def execute(spec, *, store=None, lease=None, trace=None, panel=None):
    from ..core.engine import _run_backtest_spec
    from contextlib import redirect_stdout
    from io import StringIO
    sink = {}
    with ExitStack() as stack, redirect_stdout(StringIO()) as logs:
        code = _run_backtest_spec(spec, None, stack, snapshot_store=store, lease=lease, sink=sink, trace=trace, panel=panel)
        if code:
            raise ValueError(logs.getvalue().splitlines()[-1])
    return sink


def comparison_summary(record):
    # The complete evidence is held by the folded record. Report lists and the
    # subprocess pipe need only the preview, aligned trades and equity overlays.
    result = {k:v for k,v in record.items() if k not in (
        "originalManifest", "currentManifest", "currentResultSnapshot", "currentSpec", "dataDiff")}
    result["dataDiff"] = {k:v for k,v in record["dataDiff"].items() if k not in ("fieldChanges","addedDates","removedDates")}
    return result


def holdout_metadata(spec):
    keys = ("isFinalHoldoutUnseal", "unsealReservationToken", "holdoutStartDate", "strategyFamilyId", "holdoutBinding")
    return {key: spec[key] for key in keys if key in spec}


class HoldoutCompareForbiddenError(ValueError):
    code = "HOLDOUT_COMPARE_CURRENT_FORBIDDEN"
    status_code = 409

    def __init__(self):
        super().__init__("终审留出集归档已冻结，禁止当前库对照或升格")


def is_final_archive(*records):
    ends = [str(r["endDate"])[:10] for r in records if r.get("endDate")]
    return any(r.get("isFinalHoldoutUnseal") is True or r.get("holdoutBinding") is not None
               or str(r.get("unsealReservationToken") or "").strip()
               or (r.get("holdoutStartDate") and any(day >= r["holdoutStartDate"] for day in ends))
               for r in records)


def assert_archive_not_final(*records):
    if is_final_archive(*records):
        raise HoldoutCompareForbiddenError()


def guard_archived_holdout(run_dir):
    records = []
    for name, key in (("spec.json", None), ("result.json", "meta"), ("data_manifest.json", "scope")):
        path = Path(run_dir) / name
        if path.is_file():
            record = read(path)
            records.append(record.get(key, {}) if key else record)
    assert_archive_not_final(*records)


def _compare(run_dir, data_dir, replay, frozen_digests=None, **expected_digests):
    run_dir = Path(run_dir)
    spec = read_frozen_spec(run_dir)
    original = read(run_dir / "result.json")
    old = read(run_dir / "data_manifest.json")
    is_final = is_final_archive(spec, original["meta"], old["scope"])
    verify_frozen_spec_integrity(old, spec, original.get("meta"), frozen_digests, **expected_digests)
    verify_manifest_digest(old)
    data_dir = resolve_run_data_dir(run_dir, data_dir)
    exec_spec = dict(spec, dataDir=str(data_dir), runId=old["runId"])
    exec_spec.pop("snapshotManifestPath", None)
    post_unseal_diag = bool(not replay and is_final)
    if post_unseal_diag:
        exec_spec["isFinalHoldoutUnseal"] = True
        exec_spec.pop("holdoutBinding", None)
    with ExitStack() as stack:
        lease = Lease(data_dir)
        stack.callback(lease.close)
        store = stack.enter_context(SnapshotDataStore(data_dir, old, verify_slices=True)) if replay else None
        if not replay:
            with closing(duckdb.connect(":memory:")) as reader:
                for item in old["slices"]:
                    load_verified_slice(lease.root, item, old["schemas"][item["kind"]], conn=reader)
        result = execute(exec_spec, store=store, lease=lease)
        if post_unseal_diag:
            result["result"]["meta"]["postUnsealDiagnostic"] = True
        current = result["manifest"]
        cmp_id = "cmp_" + datetime.now(timezone.utc).strftime("%Y%m%d_%H%M%S") + "_" + uuid4().hex[:12]
        env = runtime_env()
        diag_meta = (
            {
                "postUnsealDiagnostic": True,
                "diagnosticWarning": "非首次独立样本外：该留出集归档此前已揭盲，当前库对照仅供盘后诊断参考。",
            }
            if post_unseal_diag
            else {}
        )
        record = dict(ok=True, comparisonId=cmp_id, createdAt=stamp(), mode="replay_original" if replay else "compare_current",
                      **diag_meta,
                      originalManifest=old, currentManifest=current, currentResultSnapshot=result["result"], currentSpec=result["spec"],
                      runtimeEnvDiff={k:dict(original=v,current=env[k]) for k,v in old["runtimeEnv"].items() if env[k]!=v},
                      dataDiff=row_changes(data_dir,old,current), **result_diff(original,result["result"]))
        lease.publish(run_dir / "comparisons" / (cmp_id + ".json"), record, run_dir.parent)
    return record


def replay_original(run_dir, data_dir=None, *, frozen_digests=None, **expected_digests):
    return _compare(run_dir, data_dir, True, frozen_digests, **expected_digests)


def compare_current(run_dir, data_dir=None, *, frozen_digests=None, **expected_digests):
    return _compare(run_dir, data_dir, False, frozen_digests, **expected_digests)


def promote_comparison(run_dir, cmp_id, runs_dir, data_dir=None):
    from ..core.engine import _archive_backtest
    guard_archived_holdout(run_dir)
    if not re.fullmatch(r"cmp_[a-zA-Z0-9_]+", cmp_id):
        raise ValueError("Invalid comparison ID")
    data_dir = resolve_run_data_dir(run_dir, data_dir)
    lease = Lease(data_dir)
    with gate(lease.root) as db:
        record = read(Path(run_dir) / "comparisons" / (cmp_id + ".json"))
        m = record["currentManifest"]
        assert_archive_not_final(record["currentSpec"], record["currentResultSnapshot"]["meta"],
                                 m["scope"], record["originalManifest"]["scope"])
        lease.register_locked(m["slices"])
        try:
            verify_manifest_digest(m)
            with closing(duckdb.connect(":memory:")) as reader:
                for item in m["slices"]:
                    load_verified_slice(lease.root, item, m["schemas"][item["kind"]], conn=reader)
            run_id = "bt_" + datetime.now().strftime("%Y%m%d_%H%M%S") + "_" + uuid4().hex[:10]
            spec, result = record["currentSpec"], record["currentResultSnapshot"]
            spec.update(dataDir=str(data_dir), sourceDataDir=str(data_dir))
            result["meta"]["dataDir"] = m["sourceDataDir"] = str(data_dir)
            parent = record["originalManifest"]["runId"]
            spec["runId"] = result["runId"] = m["runId"] = run_id
            result.update(createdAt=stamp())
            result["meta"].update(derivedFromRunId=parent, promotedFromComparisonId=cmp_id)
            runs_dir = Path(runs_dir)
            runs_dir.mkdir(parents=True, exist_ok=True)
            remember_runs(db, runs_dir)
            with tempfile.TemporaryDirectory(dir=runs_dir) as tmp:
                staging = Path(tmp) / "run"
                staging.mkdir()
                _archive_backtest(staging, spec, result)
                atomic(staging / "data_manifest.json", encoded(m))
                os.replace(staging, runs_dir / run_id)
        finally:
            lease.path.unlink(missing_ok=True)
    return dict(ok=True, runId=run_id, newRunId=run_id)
