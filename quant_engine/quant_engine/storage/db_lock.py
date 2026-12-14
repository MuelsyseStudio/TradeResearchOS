"""Process-owned advisory locks keyed by the physical DuckDB path."""
import ctypes
import hashlib
import json
import os
import sys
import threading
import time
from contextlib import ExitStack, contextmanager
from datetime import datetime, timezone
from pathlib import Path


class DuckDBLockTimeoutError(TimeoutError):
    pass


def canonicalize_db_path(db_path):
    path = Path(os.path.abspath(os.path.expanduser(str(db_path))))
    tail = []
    while not path.exists() and path.parent != path:
        tail.append(path.name)
        path = path.parent
    real = os.path.realpath(path)
    if sys.platform == "win32":
        buf = ctypes.create_unicode_buffer(32768)
        size = ctypes.windll.kernel32.GetLongPathNameW(real, buf, len(buf))
        if 0 < size < len(buf):
            real = buf.value
    result = Path(real).joinpath(*reversed(tail)).as_posix().replace('\\', "/")
    return result.lower() if sys.platform == "win32" else result


def _lock_root():
    override = os.getenv("SRW_DB_LOCK_ROOT", "").strip()
    if override:
        return Path(override)
    if sys.platform == "win32":
        return Path(os.getenv("LOCALAPPDATA") or Path.home() / "AppData/Local") / "SRW/locks/duckdb"
    return Path.home() / ".srw/locks/duckdb"


def _pause(deadline, path):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise DuckDBLockTimeoutError(str(path))
    time.sleep(min(.025, remaining))


@contextmanager
def _kernel_lock(path, mode, deadline):
    if sys.platform != "win32":
        import fcntl
        with path.open("a+b") as fh:
            flag = fcntl.LOCK_EX if mode == "write" else fcntl.LOCK_SH
            while True:
                try:
                    fcntl.flock(fh, flag | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    _pause(deadline, path)
            yield
        return

    from ctypes import wintypes as w

    class Overlapped(ctypes.Structure):
        _fields_ = [("internal", ctypes.c_size_t), ("internal_high", ctypes.c_size_t),
                    ("offset", w.DWORD), ("offset_high", w.DWORD), ("event", w.HANDLE)]

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [w.LPCWSTR, w.DWORD, w.DWORD, w.LPVOID, w.DWORD, w.DWORD, w.HANDLE]
    kernel.CreateFileW.restype = w.HANDLE
    kernel.LockFileEx.argtypes = [w.HANDLE, w.DWORD, w.DWORD, w.DWORD, w.DWORD, ctypes.POINTER(Overlapped)]
    kernel.UnlockFileEx.argtypes = [w.HANDLE, w.DWORD, w.DWORD, w.DWORD, ctypes.POINTER(Overlapped)]
    kernel.CloseHandle.argtypes = [w.HANDLE]
    handle = kernel.CreateFileW(str(path), 0xc0000000, 7, None, 4, 0x80, None)
    if handle == w.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    offset = Overlapped()
    try:
        while not kernel.LockFileEx(handle, 3 if mode == "write" else 1, 0, 1, 0, ctypes.byref(offset)):
            err = ctypes.get_last_error()
            if err != 33:  # ERROR_LOCK_VIOLATION
                raise ctypes.WinError(err)
            _pause(deadline, path)
        try:
            yield
        finally:
            kernel.UnlockFileEx(handle, 0, 1, 0, ctypes.byref(offset))
    finally:
        kernel.CloseHandle(handle)


# Nesting is local to a thread. Other threads contend using their own kernel handles.
_held = {}
_mutex = threading.RLock()


@contextmanager
def acquire_db_lock(db_path, mode="read", timeout_sec=None, *, existing_source=None):
    if mode not in {"read", "write"}:
        raise ValueError("mode must be read or write")
    canonical = canonicalize_db_path(db_path)
    # Parquet partitions share their publisher's index lock before the index exists.
    if mode == "read" and not os.path.exists(canonical) and not (existing_source and Path(existing_source).is_file()):
        yield False
        return
    key = (os.getpid(), threading.get_ident(), canonical)
    with _mutex:
        held = _held.get(key)
        if held:
            if held[0] == "read" and mode == "write":
                raise DuckDBLockTimeoutError("Cannot upgrade a nested shared lock")
            held[1] += 1
    if not held:
        root = _lock_root()
        root.mkdir(parents=True, exist_ok=True)
        digest = hashlib.sha256(canonical.encode()).hexdigest()
        duration = float(os.getenv("SRW_DB_LOCK_TIMEOUT_SEC", "30") if timeout_sec is None else timeout_sec)
        # Handoff hints give diagnostic context and never substitute for the child kernel lock.
        targets = os.getenv("SRW_DB_TARGET_PATHS", "")
        requested = os.getenv("SRW_DB_LOCK_MODE", "")
        stack = ExitStack()
        try:
            stack.enter_context(_kernel_lock(root / (digest + ".lock"), mode, time.monotonic() + duration))
            if mode == "write":
                meta = root / (digest + ".meta.json")
                tmp = meta.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
                token = os.getenv("SRW_DB_HANDOFF_TOKEN", "")
                info = dict(pid=os.getpid(), mode=mode, canonicalPath=canonical, handoffToken=token,
                            acquiredAt=datetime.now(timezone.utc).isoformat())
                tmp.write_text(json.dumps(info), encoding="utf8")
                os.replace(tmp, meta)
                stack.callback(meta.unlink, missing_ok=True)
            with _mutex:
                _held[key] = [mode, 1, stack]
        except DuckDBLockTimeoutError as exc:
            stack.close()
            if requested or targets:
                raise DuckDBLockTimeoutError(f"{canonical}: timeout for {requested} handoff ({targets})") from exc
            raise
        except BaseException:
            stack.close()
            raise
    try:
        yield True
    finally:
        with _mutex:
            entry = _held[key]
            entry[1] -= 1
            if not entry[1]:
                _held.pop(key)
                entry[2].close()


@contextmanager
def acquire_db_locks(db_paths, mode="read", timeout_sec=None):
    with ExitStack() as stack:
        acquired = [stack.enter_context(acquire_db_lock(path, mode, timeout_sec))
                    for path in sorted({canonicalize_db_path(p) for p in db_paths})]
        yield all(acquired)
