"""Lightweight SQLite slot-reservation rate limiter & 403 circuit breaker for Eastmoney."""
from contextlib import closing
import json
import os
from pathlib import Path
import random
import sqlite3
import sys
import time
from urllib.parse import urljoin, urlsplit

WINDOW_MS = 60_000
ROLLBACK_HEAL_MS = 300_000
LOCK_ACQUIRE_TIMEOUT_SEC = 10.0
MAX_REDIRECT_HOPS = 2

_CREATE_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS egress_state (
    id INTEGER PRIMARY KEY,
    next_slot_ms INTEGER NOT NULL DEFAULT 0,
    circuit_until_ms INTEGER NOT NULL DEFAULT 0,
    circuit_reason TEXT NOT NULL DEFAULT '',
    window_json TEXT NOT NULL DEFAULT '[]'
)
"""


class EastmoneyCircuitOpenError(RuntimeError):
    no_retry = True

    def __init__(self, until, now, reason):
        self.circuit_open_until_ms = until
        self.remaining_ms = until - now
        self.reason = reason
        super().__init__(f"Eastmoney cooldown ({reason}), {self.remaining_ms} ms remaining")


class EastmoneyHttp403Error(RuntimeError):
    no_retry = True
    status_code = 403

    def __init__(self, url, until):
        self.url = url
        self.circuit_open_until_ms = until
        super().__init__(f"Eastmoney HTTP 403 at {url}, cooldown until {until}")


def is_eastmoney_url(url):
    host = (urlsplit(url).hostname or "").lower()
    return host == "eastmoney.com" or host.endswith(".eastmoney.com")


def _directory():
    override = os.getenv("SRW_EGRESS_LOCK_DIR", "").strip()
    if override:
        return Path(override)
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "SRW/locks"
    return Path.home() / ".srw/locks"


def _db_path():
    directory = _directory()
    directory.mkdir(parents=True, exist_ok=True)
    return directory / "eastmoney-egress.sqlite"


def _setting(name, default):
    return max(0, int(os.getenv("SRW_EASTMONEY_" + name, str(default))))


def _now_ms(clock=None):
    return int(clock()) if clock is not None else time.time_ns() // 1_000_000


def _open_db():
    conn = sqlite3.connect(_db_path(), timeout=LOCK_ACQUIRE_TIMEOUT_SEC, isolation_level=None)
    conn.execute("PRAGMA busy_timeout = " + str(int(LOCK_ACQUIRE_TIMEOUT_SEC * 1000)))
    return conn


def _check_circuit_only(clock=None):
    path = _directory() / "eastmoney-egress.sqlite"
    if not path.is_file():
        return
    now = _now_ms(clock)
    with closing(sqlite3.connect(path, timeout=LOCK_ACQUIRE_TIMEOUT_SEC)) as db:
        row = db.execute(
            "SELECT circuit_until_ms, circuit_reason FROM egress_state WHERE id = 1"
        ).fetchone()
    if row and int(row[0] or 0) > now:
        raise EastmoneyCircuitOpenError(int(row[0]), now, str(row[1] or "http_403"))


def acquire_eastmoney_slot(*, clock=None, sleep=None):
    spacing = _setting("MIN_INTERVAL_MS", 500) + random.randint(0, _setting("JITTER_MS", 250))
    limit = max(1, _setting("MAX_PER_MIN", 120))
    sleep_fn = sleep or time.sleep

    with closing(_open_db()) as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            db.execute(_CREATE_TABLE_SQL)
            db.execute(
                "INSERT OR IGNORE INTO egress_state (id, next_slot_ms, circuit_until_ms, circuit_reason, window_json) "
                "VALUES (1, 0, 0, '', '[]')"
            )
            next_slot_ms, circuit_until_ms, circuit_reason, window_json = db.execute(
                "SELECT next_slot_ms, circuit_until_ms, circuit_reason, window_json FROM egress_state WHERE id = 1"
            ).fetchone()
            now = _now_ms(clock)
            circuit_until_ms = int(circuit_until_ms or 0)
            if circuit_until_ms > now:
                db.execute("COMMIT")
                raise EastmoneyCircuitOpenError(circuit_until_ms, now, str(circuit_reason or "http_403"))

            next_slot_ms = int(next_slot_ms or 0)
            if next_slot_ms > now + ROLLBACK_HEAL_MS:
                next_slot_ms = 0
            try:
                raw_window = json.loads(window_json or "[]")
            except ValueError:
                raw_window = []
            horizon_cap = max(now, next_slot_ms) + WINDOW_MS
            window = sorted(
                int(t) for t in raw_window
                if isinstance(t, (int, float)) and now - WINDOW_MS < int(t) <= horizon_cap
            )

            slot_ms = max(now, next_slot_ms)
            active = [t for t in window if t > slot_ms - WINDOW_MS]
            while len(active) >= limit:
                slot_ms = max(slot_ms, active[-limit] + WINDOW_MS)
                active = [t for t in window if t > slot_ms - WINDOW_MS]

            new_next_slot = slot_ms + spacing
            new_window = [*active, slot_ms]
            db.execute(
                "UPDATE egress_state SET next_slot_ms = ?, window_json = ? WHERE id = 1",
                (new_next_slot, json.dumps(new_window, separators=(",", ":"))),
            )
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise

    wait_ms = slot_ms - now
    if wait_ms > 0:
        sleep_fn(wait_ms / 1000.0)
        _check_circuit_only(clock=clock)


def record_eastmoney_403(url, *, clock=None):
    with closing(_open_db()) as db:
        db.execute("BEGIN IMMEDIATE")
        try:
            db.execute(_CREATE_TABLE_SQL)
            db.execute(
                "INSERT OR IGNORE INTO egress_state (id, next_slot_ms, circuit_until_ms, circuit_reason, window_json) "
                "VALUES (1, 0, 0, '', '[]')"
            )
            row = db.execute("SELECT circuit_until_ms FROM egress_state WHERE id = 1").fetchone()
            existing = int(row[0] or 0) if row else 0
            until = max(existing, _now_ms(clock) + _setting("403_COOLDOWN_MS", 120_000))
            db.execute(
                "UPDATE egress_state SET circuit_until_ms = ?, circuit_reason = 'http_403' WHERE id = 1",
                (until,),
            )
            db.execute("COMMIT")
        except BaseException:
            if db.in_transaction:
                db.execute("ROLLBACK")
            raise
    return EastmoneyHttp403Error(url, until)


def guarded_eastmoney_request(request, url, *, clock=None, sleep=None, **kwargs):
    if not is_eastmoney_url(url):
        return request(url, **kwargs)
    current = url
    for hop in range(MAX_REDIRECT_HOPS + 1):
        acquire_eastmoney_slot(clock=clock, sleep=sleep)
        response = request(current, **{**kwargs, "allow_redirects": False})
        if response.status_code == 403:
            try:
                raise record_eastmoney_403(current, clock=clock)
            finally:
                if hasattr(response, "close"):
                    response.close()
        if response.status_code in {301, 302, 303, 307, 308}:
            location = (getattr(response, "headers", None) or {}).get("Location")
            if not location:
                return response
            if hop >= MAX_REDIRECT_HOPS:
                if hasattr(response, "close"):
                    response.close()
                raise ValueError(f"Eastmoney redirect limit exceeded ({MAX_REDIRECT_HOPS}) for {url}")
            target = urljoin(current, location)
            parsed = urlsplit(target)
            if parsed.scheme != "https" or not is_eastmoney_url(target):
                if hasattr(response, "close"):
                    response.close()
                raise ValueError(f"Disallowed Eastmoney redirect target: {target}")
            if hasattr(response, "close"):
                response.close()
            current = target
            continue
        return response
    raise RuntimeError(f"Unreachable redirect state for {url}")
