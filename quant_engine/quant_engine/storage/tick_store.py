"""Atomic Parquet partitions and a disposable, transactional DuckDB tick index."""
import hashlib
import json
import os
from datetime import date
from pathlib import Path
import re
from uuid import uuid4

import duckdb
import numpy as np
import pandas as pd

from .db_lock import acquire_db_lock
from .secondary_store import SecondaryStore

KEY = ["symbol", "trade_date", "seq_no", "trade_time"]
FIELDS = [*KEY, "price", "volume", "amount", "side"]
BASE = re.compile(r"([0-9]{6}\.(?:SH|SZ|BJ))_(\d{8})\.parquet")


def _canonical(rows):
    frame = pd.DataFrame(rows, columns=FIELDS).copy()
    if frame[KEY].isna().any().any() or frame.side.isna().any():
        raise ValueError("Missing tick identity or side")
    frame["trade_date"] = pd.to_datetime(frame.trade_date).dt.strftime("%Y-%m-%d")
    sequence = pd.to_numeric(frame.seq_no)
    if not (sequence == sequence.astype("int64")).all():
        raise ValueError("Noninteger tick sequence")
    frame["seq_no"] = sequence.astype("int64")
    for name in ("price", "volume", "amount"):
        frame[name] = pd.to_numeric(frame[name]).astype(float)
        if not np.isfinite(frame[name]).all() or (frame[name] < 0).any():
            raise ValueError(f"Invalid tick {name}")
    if frame.duplicated(KEY).any():
        raise ValueError("Duplicate tick primary key")
    return frame.sort_values(KEY).reset_index(drop=True)


def compute_ticks_digest(rows):
    frame = _canonical(rows)
    digest = hashlib.sha256()
    keys = []
    for row in frame.itertuples(index=False, name=None):
        digest.update(json.dumps(row, ensure_ascii=False, separators=(",",":"), allow_nan=False).encode() + b"\n")
        keys.append(list(row[:4]))
    return dict(rowCount=len(frame), primaryKeys=keys, sha256=digest.hexdigest())


def tick_partitions(data_dir, symbol=None):
    pattern = f"????-??/{symbol or '*'}_????????.parquet"
    for path in (Path(data_dir) / "ticks").glob(pattern):
        match = BASE.fullmatch(path.name)
        if not match or (symbol and match[1] != symbol):
            continue
        stamp = match[2]
        day = f"{stamp[:4]}-{stamp[4:6]}-{stamp[6:]}"
        if path.parent.name != day[:7] or not path.is_file():
            continue
        try:
            date.fromisoformat(day)
        except ValueError:
            continue
        yield match[1], day, path


def partition_sha256(path):
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def publish_ticks_parquet(data_dir, rows):
    frame = _canonical(rows)
    if len(frame[["symbol","trade_date"]].drop_duplicates()) != 1:
        raise ValueError("One symbol and trade date per partition")
    sym, day = frame.iloc[0][["symbol","trade_date"]]
    name = f"{sym}_{day.replace('-', '')}.parquet"
    if not BASE.fullmatch(name):
        raise ValueError("Invalid tick partition")
    path = Path(data_dir) / "ticks" / day[:7] / name
    with acquire_db_lock(Path(data_dir)/"duckdb"/TicksDuckDBStore.filename, "write"):
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_name(f".tmp.{os.getpid()}.{uuid4().hex}.parquet")
        try:
            with duckdb.connect() as db:
                db.register("published_ticks", frame)
                db.table("published_ticks").write_parquet(str(tmp))
            with tmp.open("rb+") as file:
                file.flush()
                os.fsync(file.fileno())
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    return path


class TicksDuckDBStore(SecondaryStore):
    filename = "ticks.duckdb"
    schema = """CREATE TABLE IF NOT EXISTS ticks(symbol VARCHAR,trade_date VARCHAR,seq_no BIGINT,trade_time VARCHAR,
      price DOUBLE,volume DOUBLE,amount DOUBLE,side VARCHAR,PRIMARY KEY(symbol,trade_date,seq_no,trade_time));
      CREATE TABLE IF NOT EXISTS ticks_partition_meta(
          symbol VARCHAR, trade_date VARCHAR, file_size BIGINT, file_mtime_ns BIGINT, file_sha256 VARCHAR,
          PRIMARY KEY(symbol, trade_date))"""

    def digest(self):
        return compute_ticks_digest([] if self.conn is None else self.conn.table("ticks").df())


def rebuild_ticks_duckdb(data_dir):
    with TicksDuckDBStore(data_dir) as store:
        db = store.conn
        db.begin()
        try:
            db.execute("DELETE FROM ticks")
            db.execute("DELETE FROM ticks_partition_meta")
            for symbol, day, path in tick_partitions(data_dir):
                db.execute("INSERT INTO ticks BY NAME SELECT * FROM read_parquet(?)", [str(path)])
                stat = path.stat()
                db.execute("INSERT INTO ticks_partition_meta VALUES (?, ?, ?, ?, ?)",
                           [symbol, day, stat.st_size, stat.st_mtime_ns, partition_sha256(path)])
            result = store.digest()
            db.commit()
            return result
        except BaseException:
            db.rollback()
            raise


def stitch_tencent_tick_pages(pages):
    """Preserve multiplicity. Without exchange sequence use the longest boundary overlap."""
    result = []
    seen = {}
    def identity(row):
        return tuple(row.get(k) for k in ("trade_time","price","volume","amount","side"))
    for page in pages:
        rows = list(page)
        if all(row.get("seq_no") is not None for row in rows):
            for row in rows:
                key = tuple(row.get(k) for k in KEY)
                if key in seen and seen[key] != identity(row):
                    raise ValueError("Conflicting tick sequence")
                if key not in seen:
                    result.append(row)
                    seen[key] = identity(row)
        else:
            overlap = min(len(result), len(rows))
            while overlap and [identity(r) for r in result[-overlap:]] != [identity(r) for r in rows[:overlap]]:
                overlap -= 1
            result.extend(rows[overlap:])
    return [dict(row, seq_no=i if row.get("seq_no") is None else row["seq_no"]) for i,row in enumerate(result)]


def verify_tick_turnover_completeness(ticks_df, daily_bar_amount, tolerance_pct=0.5):
    amount = pd.DataFrame(ticks_df).get("amount", pd.Series(dtype=float))
    total = float(amount.sum())
    valid = len(amount) and np.isfinite(amount).all() and daily_bar_amount and daily_bar_amount > 0
    delta = 100 * abs(total / daily_bar_amount - 1) if valid else None
    return dict(status="insufficient_coverage" if delta is None else
                ("complete" if delta <= tolerance_pct else "mismatch"), tickAmount=total,
                dailyBarAmount=daily_bar_amount, deviationPct=delta)
