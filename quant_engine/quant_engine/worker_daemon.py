"""Unified multi-slot persistent warm compute daemon for quant_engine.

Supports BOTH:
1. Backward-compatible NDJSON stdin/stdout transport (now with concurrent reqId dispatch & cancel).
2. Fast local loopback HTTP/1.1 keep-alive RPC server (`--http`, enabled by default unless
   `--no-http` or `SRW_WORKER_HTTP=0`), printing `httpUrl`, `httpPort`, and per-process
   `authToken` in the initial `ready` frame.

Concurrency lanes:
- Read pool (`read_slots`, default 4): concurrent read-only analytics/backtest/screen/temperature
  sharing the immutable in-RAM `MarketFabric` and thread-safe `PanelLRUCache`.
- Write lane (serialized): ledger writes, cache clears, fabric release.
- GPU lane (serialized): Kronos inference and local semantic embeddings (`embed-texts`).
- Cooperative per-request cancellation via `POST /cancel` or NDJSON `cancel` frame without
  killing the warm daemon or losing JIT/CUDA/MarketFabric state.
"""

from __future__ import annotations

import argparse
import gc
import hmac
import inspect
import json
import math
import os
import secrets
import sys
import threading
import time
import traceback
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, contextmanager
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable

try:
    import orjson as _orjson  # type: ignore
except Exception:
    _orjson = None

from .core.accelerator import (
    detect_hardware_capabilities,
    get_accel_config,
    run_hardware_benchmark,
)
from .storage.duckdb_store import DuckDBStore, resolve_duckdb_path
from .storage.market_fabric import (
    _RWLock,
    get_market_fabric,
    market_fabric_stats,
    release_market_fabric,
)

PROTOCOL_VERSION = 2

_FROZEN_LEDGER_WRITE_OPS = frozenset({"freeze", "backfill", "freeze-three-channel", "backfill-horizons"})


def _is_write_request(op: str, req: dict[str, Any]) -> bool:
    if op in {"clear-cache", "release-fabric"}:
        return True
    if op == "frozen-ledger":
        return str(req.get("operation") or "").strip().lower() in _FROZEN_LEDGER_WRITE_OPS
    return False


def _is_gpu_request(op: str) -> bool:
    return op in {"kronos-status", "kronos-predict", "embed-texts", "benchmark"}


class RequestCancelledError(RuntimeError):
    code = "CANCELLED"


def _json_default(obj: Any) -> Any:
    if hasattr(obj, "item") and callable(obj.item):
        val = obj.item()
        if isinstance(val, float) and not math.isfinite(val):
            return None
        return val
    if hasattr(obj, "tolist") and callable(obj.tolist):
        return obj.tolist()
    if isinstance(obj, (date, datetime)):
        return obj.isoformat()
    if isinstance(obj, Path):
        return str(obj)
    raise TypeError(f"Object of type {type(obj).__name__} is not JSON serializable")


def _json_dumps_bytes(payload: Any) -> bytes:
    if _orjson is not None:
        return _orjson.dumps(
            payload,
            default=_json_default,
            option=_orjson.OPT_SERIALIZE_NUMPY | _orjson.OPT_NON_STR_KEYS,
        )
    return json.dumps(
        payload, ensure_ascii=False, allow_nan=False, separators=(",", ":"), default=_json_default
    ).encode("utf-8")


def _json_loads(raw: bytes | str) -> Any:
    if _orjson is not None:
        return _orjson.loads(raw)
    if isinstance(raw, (bytes, bytearray)):
        raw = raw.decode("utf-8-sig")
    return json.loads(raw)


class PanelLRUCache:
    """Thread-safe in-memory LRU cache of MarketPanel instances with DuckDB mtime/size auto-invalidation."""

    def __init__(self, max_entries: int = 3) -> None:
        self.max_entries = max(1, int(max_entries))
        self._lock = threading.RLock()
        self._store: OrderedDict[str, tuple[Any, Any, float]] = OrderedDict()
        self.hits = 0
        self.misses = 0

    @staticmethod
    def _db_signature(data_dir: str) -> tuple[tuple[int, int] | None, tuple[int, int] | None]:
        market_db = resolve_duckdb_path(data_dir, create_dir=False)
        fund_db = market_db.with_name("fundamentals.duckdb")

        def _sig(p: Path) -> tuple[int, int] | None:
            try:
                st = p.stat()
                return (int(st.st_size), int(st.st_mtime_ns))
            except OSError:
                return None

        return _sig(market_db), _sig(fund_db)

    def make_key(self, data_dir: str, spec: dict[str, Any], *, include_pit: bool, for_screen: bool) -> str:
        from .core.factor_engine import _panel_scope_options, panel_warm_start

        opts = _panel_scope_options(spec)
        resolved_dir = str(Path(data_dir).expanduser().resolve())
        sig = self._db_signature(resolved_dir)
        raw = {
            "dir": resolved_dir,
            "dbSig": sig,
            "market": opts["market"],
            "universe": opts["universe_id"],
            "start": opts["start_date"],
            "warm": panel_warm_start(opts["start_date"], spec),
            "end": opts["end_date"],
            "freq": opts["freq"],
            "adjust": spec.get("adjust", "hfq"),
            "benchmark": opts["benchmark"],
            "defensive": opts["defensive"],
            "symbols": sorted(opts.get("symbols") or []),
            "includePit": bool(include_pit),
            "forScreen": bool(for_screen),
            "taxonomy": spec.get("industryTaxonomy", "sw"),
            "level": int(spec.get("industryLevel", 1)),
            "minListDays": int(spec.get("minListDays") or 0),
        }
        return json.dumps(raw, sort_keys=True, ensure_ascii=False)

    def get_cached(self, data_dir: str, spec: dict[str, Any], *, include_pit: bool = True, for_screen: bool = False):
        if not get_accel_config().worker_cache_enabled:
            return None, None, None
        key = self.make_key(data_dir, spec, include_pit=include_pit, for_screen=for_screen)
        with self._lock:
            entry = self._store.get(key)
            if entry is not None:
                self._store.move_to_end(key)
                self.hits += 1
                return key, entry[0], entry[1]
        return key, None, None

    def put_cached(self, key: str | None, panel: Any, manifest: Any = None) -> None:
        if not key or not get_accel_config().worker_cache_enabled or panel is None:
            return
        with self._lock:
            existing = self._store.get(key)
            if existing is not None and manifest is None:
                manifest = existing[1]
            self._store[key] = (panel, manifest, time.time())
            self._store.move_to_end(key)
            while len(self._store) > self.max_entries:
                self._store.popitem(last=False)

    def get_or_load(self, data_dir: str, spec: dict[str, Any], *, include_pit: bool = True, for_screen: bool = False):
        from .core.factor_engine import _load_market_panel

        if not get_accel_config().worker_cache_enabled:
            return _load_market_panel(data_dir, spec, include_pit=include_pit, for_screen=for_screen), False
        key, cached_panel, _ = self.get_cached(data_dir, spec, include_pit=include_pit, for_screen=for_screen)
        if cached_panel is not None:
            return cached_panel, True
        with self._lock:
            self.misses += 1
        panel = _load_market_panel(data_dir, spec, include_pit=include_pit, for_screen=for_screen)
        self.put_cached(key, panel, None)
        return panel, False

    def clear(self, *, release_gpu: bool = False) -> int:
        with self._lock:
            cnt = len(self._store)
            self._store.clear()
        gc.collect()
        if release_gpu and "torch" in sys.modules:
            try:
                import torch  # type: ignore

                if torch.cuda.is_available():
                    torch.cuda.empty_cache()
            except Exception:
                pass
        return cnt

    def stats(self) -> dict[str, Any]:
        with self._lock:
            return {
                "entries": len(self._store),
                "maxEntries": self.max_entries,
                "hits": self.hits,
                "misses": self.misses,
            }


# Thread-local protocol emission interceptor so concurrent backtests never clobber each other.
_EMIT_LOCAL = threading.local()
_EMIT_INSTALLED = False
_EMIT_INSTALL_LOCK = threading.Lock()
_ENV_MUTATION_LOCK = threading.Lock()
_DYNAMIC_REQUEST_ENV_KEYS = frozenset({
    "SRW_FAMILY_WORKSPACE_ROOT",
    "SRW_DB_HANDOFF_TOKEN",
    "SRW_DB_LOCK_MODE",
    "SRW_DB_TARGET_PATHS",
})


def _resolve_request_env_patch(req: dict[str, Any]) -> dict[str, Any]:
    """Build per-request env overrides, dynamically resolving SRW_FAMILY_WORKSPACE_ROOT on every request."""
    raw_env = req.get("env")
    merged: dict[str, Any] = dict(raw_env) if isinstance(raw_env, dict) else {}
    if "SRW_FAMILY_WORKSPACE_ROOT" in merged:
        val = merged["SRW_FAMILY_WORKSPACE_ROOT"]
        merged["SRW_FAMILY_WORKSPACE_ROOT"] = (
            str(val).strip() if val is not None and str(val).strip() else None
        )
    else:
        ws_root = req.get("workspaceRoot")
        if isinstance(ws_root, str) and ws_root.strip():
            merged["SRW_FAMILY_WORKSPACE_ROOT"] = ws_root.strip()
        else:
            merged["SRW_FAMILY_WORKSPACE_ROOT"] = None
    return merged


def _install_thread_local_emitter() -> None:
    global _EMIT_INSTALLED
    if _EMIT_INSTALLED:
        return
    with _EMIT_INSTALL_LOCK:
        if _EMIT_INSTALLED:
            return
        from . import protocol as proto_mod

        orig_emit = proto_mod.emit_event

        def _dispatch_emit(payload: dict[str, Any]) -> None:
            cb = getattr(_EMIT_LOCAL, "callback", None)
            if cb is not None:
                cb(payload)
            else:
                orig_emit(payload)

        proto_mod.emit_event = _dispatch_emit
        _EMIT_INSTALLED = True


@contextmanager
def _scoped_emit_callback(cb: Callable[[dict[str, Any]], None]):
    _install_thread_local_emitter()
    prev = getattr(_EMIT_LOCAL, "callback", None)
    _EMIT_LOCAL.callback = cb
    try:
        yield
    finally:
        _EMIT_LOCAL.callback = prev


def _extract_env_diffs(
    env_patch: dict[str, Any] | None,
    base_env: dict[str, str] | None = None,
) -> dict[str, str | None]:
    """Return allowed SRW_*/PYTHONUTF8 env overrides that differ from base_env or current os.environ."""
    if not isinstance(env_patch, dict) or not env_patch:
        return {}
    diffs: dict[str, str | None] = {}
    for key, val in env_patch.items():
        if not isinstance(key, str):
            continue
        if not (key.startswith("SRW_") or key == "PYTHONUTF8"):
            continue
        desired = None if val is None else str(val)
        cur_val = os.environ.get(key)
        base_val = base_env.get(key) if base_env is not None else cur_val
        if desired != cur_val or desired != base_val:
            diffs[key] = desired
    return diffs


@contextmanager
def _scoped_env_overrides(
    env_patch: dict[str, Any] | None,
    base_env: dict[str, str] | None = None,
):
    """Apply SRW_* env overrides without touching os.environ when values match base & current env."""
    diffs = _extract_env_diffs(env_patch, base_env)
    if not diffs:
        yield
        return
    with _ENV_MUTATION_LOCK:
        saved: dict[str, str | None] = {}
        for key, desired in diffs.items():
            saved[key] = base_env.get(key) if base_env is not None else os.environ.get(key)
            if desired is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = desired
        try:
            yield
        finally:
            for key, old in saved.items():
                if old is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = old


def _release_gpu_resources() -> dict[str, Any]:
    """Release loaded GPU models (local embeddings, Kronos) and empty CUDA cache without eager torch import."""
    info: dict[str, Any] = {"embedderReleased": False, "kronosCleared": False, "cudaEmptied": False}
    if "quant_engine.extensions.local_embeddings" in sys.modules:
        try:
            mod = sys.modules["quant_engine.extensions.local_embeddings"]
            if hasattr(mod, "release"):
                mod.release()
                info["embedderReleased"] = True
        except Exception:
            pass
    if "quant_engine.extensions.kronos_signal" in sys.modules:
        try:
            kmod = sys.modules["quant_engine.extensions.kronos_signal"]
            mcache = getattr(kmod, "_MODEL_CACHE", None)
            if isinstance(mcache, dict) and mcache:
                mcache.clear()
                info["kronosCleared"] = True
        except Exception:
            pass
    gc.collect()
    if "torch" in sys.modules:
        try:
            import torch  # type: ignore

            if torch.cuda.is_available():
                torch.cuda.empty_cache()
                info["cudaEmptied"] = True
        except Exception:
            pass
    return info


def _resolve_breadth_db_path(data_dir: str | None) -> Path:
    if data_dir:
        base = Path(data_dir).expanduser().resolve()
        return base if base.suffix.lower() == ".duckdb" else base / "duckdb" / "market.duckdb"
    candidates = [
        Path(os.getcwd()) / "quant_data" / "duckdb" / "market.duckdb",
        Path(__file__).resolve().parents[1] / "quant_data" / "duckdb" / "market.duckdb",
        Path(os.getcwd()).parent / "quant_data" / "duckdb" / "market.duckdb",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[0]


def _query_sync_log(data_dir: str, symbols: list[str] | None = None, freq: str = "") -> dict[str, Any]:
    """Fast in-process equivalent of watchlist-coverage-service PY_QUERY_SYNC_LOG using unnest()."""
    from .storage.calendar import session_windows
    from .storage.download_coverage import VALID_DAILY_OHLC, minute_session_complete

    sym_list = [str(s) for s in (symbols or []) if s]
    freq_s = str(freq or "").strip()
    with DuckDBStore(data_dir, read_only=True) as store:
        if store.missing or store.conn is None:
            return {"ok": True, "exists": False, "rows": []}
        clauses: list[str] = []
        params: list[Any] = []
        if sym_list:
            clauses.append("symbol IN (SELECT unnest(?::VARCHAR[]))")
            params.append(sym_list)
        if freq_s:
            clauses.append("freq = ?")
            params.append(freq_s)
        where_sql = (" WHERE " + " AND ".join(clauses)) if clauses else ""
        sql = f"SELECT symbol, freq, market, min_date, max_date, row_count, source, updated_at FROM sync_log{where_sql}"
        cur = store.conn.execute(sql, params)
        rows = [
            {
                "symbol": r[0],
                "freq": r[1],
                "market": r[2],
                "minDate": str(r[3])[:10] if r[3] is not None else None,
                "maxDate": str(r[4])[:10] if r[4] is not None else None,
                "rowCount": int(r[5] or 0),
                "source": r[6],
                "updatedAt": str(r[7]) if r[7] is not None else None,
            }
            for r in cur.fetchall()
        ]
        matched_syms = sorted({r["symbol"] for r in rows if r.get("symbol")})
        if matched_syms:
            dates_by_sym: dict[str, list[str]] = {}
            final_minutes: dict[str, list[int]] = {}
            incomplete_days: dict[str, list[str]] = {}
            if not freq_s or freq_s == "1d":
                bcur = store.conn.execute(
                    f"SELECT symbol, CAST(trade_date AS VARCHAR) AS d FROM bars_daily "
                    f"WHERE symbol IN (SELECT unnest(?::VARCHAR[])) AND {VALID_DAILY_OHLC} "
                    f"ORDER BY symbol, trade_date",
                    [matched_syms],
                )
                for sym_b, dt_b in bcur.fetchall():
                    dates_by_sym.setdefault(sym_b, []).append(str(dt_b)[:10])
            else:
                bcur = store.conn.execute(
                    """SELECT b.symbol, b.market, CAST(b.bar_time AS DATE) AS d, CAST(s.max_date AS DATE),
                              list(hour(b.bar_time)*60 + minute(b.bar_time))
                              FILTER (WHERE second(b.bar_time)=0)
                       FROM bars_minute b JOIN sync_log s USING(symbol, market, freq)
                       WHERE b.symbol IN (SELECT unnest(?::VARCHAR[])) AND b.freq=? AND isfinite(b.open) AND isfinite(b.close)
                         AND CAST(b.bar_time AS DATE) BETWEEN CAST(s.max_date AS DATE)-400 AND CAST(s.max_date AS DATE)
                         AND isfinite(b.low) AND isfinite(b.high) AND b.low > 0
                         AND b.low <= least(b.open,b.close) AND b.high >= greatest(b.open,b.close)
                       GROUP BY ALL ORDER BY b.symbol, d""",
                    [matched_syms, freq_s],
                )
                step = int(freq_s.removesuffix("m"))
                while batch := bcur.fetchmany(256):
                    for sym_b, market, day, last_day, minutes in batch:
                        d_str = day.isoformat()
                        dates_by_sym.setdefault(sym_b, []).append(d_str)
                        if day == last_day:
                            final_minutes[sym_b] = minutes or []
                        elif market in {"CN", "HK", "US", "CRYPTO"}:
                            periods = [(0, 1440)] if market == "CRYPTO" else session_windows(market, day)
                            if not minute_session_complete(minutes or [], periods, step):
                                incomplete_days.setdefault(sym_b, []).append(d_str)
            for row in rows:
                sym_r = row["symbol"]
                dlist = dates_by_sym.get(sym_r)
                row["barDates"] = (dlist or [])[-420:]
                if freq_s and freq_s != "1d" and row.get("maxDate"):
                    row["incompleteMinuteDates"] = incomplete_days.get(sym_r, [])
                    row["maxDateBarMinutes"] = final_minutes.get(sym_r, [])
                    row["maxDateBarCount"] = len(row["maxDateBarMinutes"])
    return {"ok": True, "exists": True, "rows": rows}


def _query_us_bars(
    data_dir: str,
    cutoff: str,
    *,
    lookback_days: int | None = None,
    symbols: list[str] | None = None,
) -> dict[str, list[dict[str, Any]]]:
    """Fast US bars query for market-hunter-engine, bounding lookback window when provided."""
    cutoff_s = str(cutoff or date.today().isoformat())[:10]
    start_s: str | None = None
    if lookback_days is not None and int(lookback_days) > 0:
        cal_days = max(30, int(int(lookback_days) * 1.65) + 20)
        start_s = (date.fromisoformat(cutoff_s) - timedelta(days=cal_days)).isoformat()

    # Fast path via resident MarketFabric if already loaded (or cheap to read)
    fabric = get_market_fabric(data_dir, "US", auto_load=False)
    if fabric is not None and fabric.covers_range(start_s, cutoff_s):
        req_syms = [
            (s if s.endswith(".US") else f"{s.upper()}.US")
            for s in (symbols or fabric.symbols)
        ]
        sliced = fabric.slice_arrays(
            req_syms,
            start_date=start_s,
            end_date=cutoff_s,
            adjust="none",
            fields=("open", "high", "low", "close", "pre_close", "volume", "amount", "turnover_pct"),
        )
        dates_l = sliced["dates"]
        f = sliced["fields"]
        if dates_l and "close" in f:
            closes = f["close"]
            opens = f["open"]
            highs = f["high"]
            lows = f["low"]
            pre_closes = f["pre_close"]
            vols = f["volume"]
            amts = f["amount"]
            turns = f["turnover_pct"]
            out: dict[str, list[dict[str, Any]]] = {}
            import numpy as np

            for j, sym in enumerate(sliced["symbols"]):
                col_c = closes[:, j]
                valid_t = np.flatnonzero(np.isfinite(col_c))
                if len(valid_t) == 0:
                    continue
                tk = sym[:-3] if sym.endswith(".US") else sym
                bars_list = []
                for t in valid_t:
                    o_v, h_v, l_v, c_v = opens[t, j], highs[t, j], lows[t, j], col_c[t]
                    pc_v, vol_v, amt_v, tr_v = pre_closes[t, j], vols[t, j], amts[t, j], turns[t, j]
                    bars_list.append({
                        "date": dates_l[t],
                        "open": float(o_v) if np.isfinite(o_v) else None,
                        "high": float(h_v) if np.isfinite(h_v) else None,
                        "low": float(l_v) if np.isfinite(l_v) else None,
                        "close": float(c_v),
                        "preClose": float(pc_v) if np.isfinite(pc_v) else None,
                        "vol": float(vol_v) if np.isfinite(vol_v) else None,
                        "amt": float(amt_v) if np.isfinite(amt_v) else None,
                        "turnoverPct": float(tr_v) if np.isfinite(tr_v) else None,
                    })
                out[tk] = bars_list
            return out

    with DuckDBStore(data_dir, read_only=True) as store:
        if store.missing or store.conn is None:
            return {}
        where = ["market = 'US'", "trade_date <= CAST(? AS DATE)"]
        params: list[Any] = [cutoff_s]
        if start_s:
            where.append("trade_date >= CAST(? AS DATE)")
            params.append(start_s)
        if symbols:
            norm = [(s if s.endswith(".US") else f"{s.upper()}.US") for s in symbols]
            where.append("symbol IN (SELECT unnest(?::VARCHAR[]))")
            params.append(norm)
        rows = store.conn.execute(
            f"SELECT symbol, CAST(trade_date AS VARCHAR) AS td, open, high, low, close, "
            f"pre_close, volume, amount, turnover_pct "
            f"FROM bars_daily WHERE {' AND '.join(where)} ORDER BY symbol, trade_date ASC",
            params,
        ).fetchall()
    out_db: dict[str, list[dict[str, Any]]] = {}
    for sym, td, o, h, l, c, pc, v, amt, tr in rows:
        tk = sym[:-3] if sym.endswith(".US") else sym
        out_db.setdefault(tk, []).append({
            "date": str(td)[:10],
            "open": o,
            "high": h,
            "low": l,
            "close": c,
            "preClose": pc,
            "vol": v,
            "amt": amt,
            "turnoverPct": tr,
        })
    return out_db


def _run_phase2_op(cmd: str, data_dir: str, state_dir: str | None, operation: str | None, body: dict[str, Any]) -> dict[str, Any]:
    from .core.factor_engine import screen_market_panel
    from .core.factor_orthogonality import run_factor_family, run_mom20_vs_breakout20_pilot
    from .core.frozen_ranking_ledger import (
        THREE_CHANNEL_HORIZONS,
        aggregate_veto_audit,
        backfill_frozen_ranking_maturity,
        backfill_three_channel_horizons,
        freeze_ranking_batch,
        freeze_three_channel_batch,
        get_frozen_ranking_batch,
        list_frozen_ranking_batches,
        make_snapshot,
        market_today,
    )
    from .phase2_cli import _hunter_closes

    root = state_dir or data_dir
    if cmd in {"factor-pilot", "factor-orthogonality"}:
        root = state_dir or os.environ.get("SRW_STATE_DIR") or data_dir
    op_norm = str(operation or "").strip().lower() if operation is not None else None
    layer = body.get("sourceLayer", "live_frozen")
    if cmd == "factor-pilot":
        result = run_mom20_vs_breakout20_pilot(data_dir, body, state_dir=root)
    elif cmd == "factor-orthogonality":
        result = run_factor_family(data_dir, body, state_dir=root)
    elif op_norm == "freeze":
        signal = body.get("signalDate") or market_today(body.get("market"))
        if "hunterMembers" in body:
            status = _hunter_closes(
                data_dir,
                body["hunterMembers"],
                signal,
                live_market=body.get("market", "CN") if layer == "live_frozen" else None,
            )
            snapshot = make_snapshot(
                {k: v for k, v in body.items() if k != "hunterMembers"},
                signal,
                signal,
                body["hunterMembers"],
                status,
            )
            frozen = freeze_ranking_batch(root, snapshot, data_dir=data_dir)
        else:
            config = {**body, "freezeLedger": True, "sourceLayer": layer, "asOfDate": signal}
            frozen = screen_market_panel(data_dir, config, ledger_dir=root)["frozenBatch"]
        result = {"frozenBatch": frozen}
    elif op_norm == "freeze-three-channel":
        frozen = freeze_three_channel_batch(root, body, data_dir=data_dir)
        result = {"frozenBatch": frozen}
    elif op_norm == "veto-audit":
        result = aggregate_veto_audit(
            root,
            source_layer=body.get("sourceLayer", "live_frozen"),
            universe_id=body.get("universeId", "three_channel_CN"),
            limit_batches=body.get("limitBatches", 20),
            horizons=body.get("horizons"),
            rule_version=body.get("ruleVersion"),
        )
    elif op_norm == "backfill-horizons":
        result = backfill_three_channel_horizons(
            root,
            body["freezeBatchId"],
            horizons=body.get("horizons") or THREE_CHANNEL_HORIZONS,
            data_dir=data_dir,
            source_layer=layer,
            fee_assumptions=body.get("feeAssumptions"),
            signal_date=body.get("signalDate"),
            rule_version=body.get("ruleVersion"),
        )
    elif op_norm == "list":
        result = {
            "batches": list_frozen_ranking_batches(
                root, body.get("sourceLayer"), body.get("universeId"), body.get("ruleVersion")
            )
        }
    elif op_norm == "backfill":
        result = backfill_frozen_ranking_maturity(
            root,
            body["freezeBatchId"],
            body["horizonDays"],
            data_dir=data_dir,
            source_layer=layer,
            fee_assumptions=body.get("feeAssumptions"),
            signal_date=body.get("signalDate"),
            rule_version=body.get("ruleVersion"),
        )
    else:
        result = get_frozen_ranking_batch(root, body["freezeBatchId"], layer)
        if op_norm == "anomalies":
            result = {"anomalies": result["anomalies"], "maturityAnomalies": result["maturityAnomalies"]}
    return {"ok": True, **result}


def _call_with_optional_panel(fn: Callable[..., Any], *args: Any, panel: Any = None, **kwargs: Any) -> Any:
    if panel is not None:
        try:
            if "panel" in inspect.signature(fn).parameters:
                kwargs["panel"] = panel
        except Exception:
            pass
    return fn(*args, **kwargs)


class QuantDaemonEngine:
    """Multi-slot concurrent executor backing both HTTP/1.1 keep-alive and NDJSON transports."""

    def __init__(self, *, read_slots: int = 4, max_panel_entries: int = 3) -> None:
        self.read_slots = max(1, int(read_slots))
        self.cache = PanelLRUCache(max_entries=max_panel_entries)
        self.read_pool = ThreadPoolExecutor(max_workers=self.read_slots, thread_name_prefix="srw-read")
        self.write_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="srw-write")
        self.gpu_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix="srw-gpu")
        self._read_sem = threading.BoundedSemaphore(self.read_slots)
        self.rw_lock = _RWLock()
        self._base_env: dict[str, str] = {
            k: v for k, v in os.environ.items() if k not in _DYNAMIC_REQUEST_ENV_KEYS
        }
        self.write_lock = threading.Lock()
        self.gpu_lock = threading.Lock()
        self._cancel_lock = threading.Lock()
        self._active_cancels: dict[str, threading.Event] = {}
        self._pre_cancelled: dict[str, float] = {}
        self._shutdown_event = threading.Event()
        self.http_server: ThreadingHTTPServer | None = None
        self.http_port: int | None = None
        self.auth_token: str = secrets.token_hex(24)

    def active_count(self) -> int:
        with self._cancel_lock:
            return len(self._active_cancels)

    def _prune_pre_cancelled_locked(self, now: float) -> None:
        if not self._pre_cancelled:
            return
        expired = [k for k, exp in self._pre_cancelled.items() if exp <= now]
        for k in expired:
            self._pre_cancelled.pop(k, None)

    def register_cancel(self, req_id: str) -> threading.Event:
        ev = threading.Event()
        now = time.monotonic()
        with self._cancel_lock:
            self._prune_pre_cancelled_locked(now)
            exp = self._pre_cancelled.pop(req_id, None)
            if exp is not None and exp > now:
                ev.set()
            self._active_cancels[req_id] = ev
        return ev

    def unregister_cancel(self, req_id: str, ev: threading.Event | None = None) -> None:
        with self._cancel_lock:
            if ev is None or self._active_cancels.get(req_id) is ev:
                self._active_cancels.pop(req_id, None)

    def cancel_request(self, target_req_id: str) -> bool:
        if not target_req_id:
            return False
        now = time.monotonic()
        with self._cancel_lock:
            self._prune_pre_cancelled_locked(now)
            ev = self._active_cancels.get(target_req_id)
            if ev is not None:
                ev.set()
                return True
            self._pre_cancelled[target_req_id] = now + 30.0
        return False

    def health_snapshot(self) -> dict[str, Any]:
        return {
            "ok": True,
            "pid": os.getpid(),
            "protocolVersion": PROTOCOL_VERSION,
            "activeRequests": self.active_count(),
            "readSlots": self.read_slots,
            "cache": self.cache.stats(),
            "fabric": market_fabric_stats(),
            "hardware": detect_hardware_capabilities(fast_only=True),
        }

    def shutdown(self) -> None:
        self._shutdown_event.set()
        self.cache.clear(release_gpu=True)
        release_market_fabric(None)
        _release_gpu_resources()
        try:
            from .core.parallel_pool import shutdown_persistent_pool

            shutdown_persistent_pool()
        except Exception:
            pass
        self.read_pool.shutdown(wait=False, cancel_futures=True)
        self.write_pool.shutdown(wait=False, cancel_futures=True)
        self.gpu_pool.shutdown(wait=False, cancel_futures=True)
        if self.http_server is not None:
            srv = self.http_server
            threading.Thread(target=srv.shutdown, daemon=True).start()

    def execute_request(
        self,
        req: dict[str, Any],
        emit_frame: Callable[[dict[str, Any]], None],
    ) -> dict[str, Any]:
        req_id = str(req.get("reqId") or f"r_{secrets.token_hex(6)}")
        op = str(req.get("op") or "").strip().lower()

        if op == "cancel":
            target = str(req.get("targetReqId") or req.get("cancelReqId") or "")
            cancelled = self.cancel_request(target) if target else False
            return {"reqId": req_id, "type": "done", "ok": True, "targetReqId": target, "cancelled": cancelled}

        if op == "ping":
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "pid": os.getpid(),
                "protocolVersion": PROTOCOL_VERSION,
                "activeRequests": self.active_count(),
                "cache": self.cache.stats(),
                "fabric": market_fabric_stats(),
                "hardware": detect_hardware_capabilities(fast_only=True),
            }

        if op == "hardware":
            refresh = bool(req.get("refresh"))
            fast_only = bool(req.get("fastOnly", not refresh))
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "hardware": detect_hardware_capabilities(force_refresh=refresh, fast_only=fast_only),
                "cache": self.cache.stats(),
                "fabric": market_fabric_stats(),
            }

        cancel_ev = self.register_cancel(req_id)

        def check_cancelled() -> None:
            if cancel_ev.is_set():
                raise RequestCancelledError("任务已取消")

        def send_stream(frame: dict[str, Any]) -> None:
            check_cancelled()
            emit_frame({"reqId": req_id, **frame})

        try:
            check_cancelled()
            env_patch = _resolve_request_env_patch(req)
            has_env_diff = bool(_extract_env_diffs(env_patch, self._base_env))
            # Dispatch to appropriate lane (strict lock hierarchy: lane gate -> rw_lock -> _ENV_MUTATION_LOCK)
            if _is_write_request(op, req):
                with self.write_lock:
                    check_cancelled()
                    with self.rw_lock.write_lock(), _scoped_env_overrides(env_patch, self._base_env):
                        check_cancelled()
                        if op in {"clear-cache", "release-fabric"}:
                            return self._handle_write_op(req_id, op, req)
                        data = _run_phase2_op(
                            "frozen-ledger",
                            req["dataDir"],
                            req.get("stateDir"),
                            str(req.get("operation") or "").strip().lower(),
                            req.get("body") or {},
                        )
                        return {"reqId": req_id, "type": "done", "ok": True, "data": data}
            if _is_gpu_request(op):
                with self.gpu_lock:
                    check_cancelled()
                    need_excl = op == "benchmark" or has_env_diff
                    rw_ctx = self.rw_lock.write_lock() if need_excl else self.rw_lock.read_lock()
                    with rw_ctx, _scoped_env_overrides(env_patch, self._base_env):
                        check_cancelled()
                        return self._handle_gpu_op(req_id, op, req)
            with self._read_sem:
                check_cancelled()
                rw_ctx = self.rw_lock.write_lock() if has_env_diff else self.rw_lock.read_lock()
                with rw_ctx, _scoped_env_overrides(env_patch, self._base_env):
                    check_cancelled()
                    return self._handle_read_op(req_id, op, req, send_stream, check_cancelled)
        except RequestCancelledError:
            return {
                "reqId": req_id,
                "type": "error",
                "code": "CANCELLED",
                "cancelled": True,
                "error": "任务已取消",
            }
        except Exception as exc:
            err_frame: dict[str, Any] = {
                "reqId": req_id,
                "type": "error",
                "error": str(exc),
                "detail": traceback.format_exc()[-1200:],
            }
            code = getattr(exc, "code", None)
            if code:
                err_frame["code"] = code
            status_code = getattr(exc, "status_code", None) or getattr(exc, "status", None)
            if status_code:
                err_frame["statusCode"] = status_code
            return err_frame
        finally:
            self.unregister_cancel(req_id, cancel_ev)

    def _handle_write_op(self, req_id: str, op: str, req: dict[str, Any]) -> dict[str, Any]:
        if op == "clear-cache":
            release_gpu = bool(req.get("releaseGpu", False))
            cleared = self.cache.clear(release_gpu=release_gpu)
            fab_rel = release_market_fabric(req.get("dataDir")) if req.get("releaseFabric") else None
            gpu_info = _release_gpu_resources() if release_gpu else None
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "cleared": cleared,
                "fabricReleased": fab_rel,
                "gpuReleased": gpu_info,
                "cache": self.cache.stats(),
                "fabric": market_fabric_stats(),
            }
        if op == "release-fabric":
            release_gpu = bool(req.get("releaseGpu", True))
            cleared = self.cache.clear(release_gpu=release_gpu) if req.get("clearPanelCache", True) else 0
            fab_rel = release_market_fabric(req.get("dataDir"))
            gpu_info = _release_gpu_resources() if release_gpu else None
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "released": fab_rel,
                "panelCacheCleared": cleared,
                "gpuReleased": gpu_info,
                "cache": self.cache.stats(),
                "fabric": market_fabric_stats(),
            }
        raise ValueError(f"Unknown write op: {op}")

    def _handle_gpu_op(self, req_id: str, op: str, req: dict[str, Any]) -> dict[str, Any]:
        if op == "kronos-status":
            from .extensions.kronos_signal import get_kronos_status

            out = get_kronos_status(req["dataDir"])
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}
        if op == "kronos-predict":
            from .extensions.kronos_signal import predict_symbols_from_duckdb

            raw_syms = req.get("symbols") or []
            if isinstance(raw_syms, str):
                syms = [s.strip() for s in raw_syms.split(",") if s.strip()]
            else:
                syms = [str(s).strip() for s in raw_syms if str(s).strip()]
            out = predict_symbols_from_duckdb(
                data_dir=req["dataDir"],
                symbols=syms,
                market=str(req.get("market") or "CN"),
                model_name=str(req.get("model") or req.get("modelName") or "kronos-mini"),
                lookback=int(req.get("lookback") or 90),
                pred_len=int(req.get("predLen") or req.get("pred_len") or 5),
                as_of_date=req.get("asOfDate") or req.get("as_of_date"),
                auto_download=bool(req.get("download", req.get("autoDownload", False))),
                deterministic=not bool(req.get("stochastic", False)),
            )
            return {"reqId": req_id, "type": "done", "ok": bool(out.get("ok", True)), "data": out}
        if op == "embed-texts":
            from .extensions import local_embeddings as emb_mod

            if req.get("release"):
                res = emb_mod.release() if hasattr(emb_mod, "release") else {"ok": True}
                return {"reqId": req_id, "type": "done", "ok": True, "data": res}
            if req.get("statusOnly"):
                res = emb_mod.get_embedder_status() if hasattr(emb_mod, "get_embedder_status") else {"ok": True}
                return {"reqId": req_id, "type": "done", "ok": True, "data": res}
            texts = req.get("texts") or []
            kwargs: dict[str, Any] = {}
            sig = inspect.signature(emb_mod.embed_texts).parameters
            model_name = req.get("modelName") or req.get("model")
            if "model_name" in sig and model_name is not None:
                kwargs["model_name"] = model_name
            elif "model" in sig and model_name is not None:
                kwargs["model"] = model_name
            if "batch_size" in sig and req.get("batchSize") is not None:
                kwargs["batch_size"] = int(req["batchSize"])
            if "max_vram_gb" in sig and req.get("maxVramGb") is not None:
                kwargs["max_vram_gb"] = float(req["maxVramGb"])
            if "encoding" in sig and req.get("encoding") is not None:
                kwargs["encoding"] = str(req["encoding"])
            if "normalize" in sig and req.get("normalize") is not None:
                kwargs["normalize"] = bool(req["normalize"])
            out = emb_mod.embed_texts(texts, **kwargs)
            return {"reqId": req_id, "type": "done", "ok": bool(out.get("ok", True)), "data": out}
        if op == "benchmark":
            t_days = int(req.get("days") or 1000)
            n_stocks = int(req.get("stocks") or 1000)
            had_mode = "SRW_ACCEL_MODE" in os.environ
            saved_mode = os.environ.get("SRW_ACCEL_MODE")
            try:
                out = run_hardware_benchmark(
                    t_days=max(100, min(t_days, 2500)),
                    n_stocks=max(100, min(n_stocks, 5000)),
                )
            finally:
                if had_mode and saved_mode is not None:
                    os.environ["SRW_ACCEL_MODE"] = saved_mode
                else:
                    os.environ.pop("SRW_ACCEL_MODE", None)
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}
        raise ValueError(f"Unknown GPU op: {op}")

    def _handle_read_op(
        self,
        req_id: str,
        op: str,
        req: dict[str, Any],
        send_stream: Callable[[dict[str, Any]], None],
        check_cancelled: Callable[[], None],
    ) -> dict[str, Any]:
        if op == "warmup-fabric":
            t0 = time.perf_counter()
            data_dir = req["dataDir"]
            mkt = str(req.get("market") or "CN").upper()
            fab = get_market_fabric(data_dir, market=mkt, auto_load=True)
            elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
            return {
                "reqId": req_id,
                "type": "done",
                "ok": fab is not None,
                "data": {
                    "ok": fab is not None,
                    "market": mkt,
                    "elapsedMs": elapsed_ms,
                    "shape": list(fab.shape) if fab is not None else [0, 0],
                    "epoch": fab.epoch if fab is not None else 0,
                    "mmapBacked": bool(fab.mmap_backed) if fab is not None else False,
                    "fabric": market_fabric_stats(),
                },
            }

        if op == "benchmark":
            t_days = int(req.get("days") or 1000)
            n_stocks = int(req.get("stocks") or 1000)
            out = run_hardware_benchmark(
                t_days=max(100, min(t_days, 2500)),
                n_stocks=max(100, min(n_stocks, 5000)),
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "factor-ic":
            from .core.accelerator import summarize_telemetry, telemetry_session
            from .core.analytics_pro import factor_analytics
            from .core.factor_engine import portfolio_uses_pit

            data_dir = req["dataDir"]
            spec = req["spec"]
            with telemetry_session() as telem:
                panel, hit = self.cache.get_or_load(
                    data_dir, spec, include_pit=portfolio_uses_pit(spec), for_screen=False
                )
                check_cancelled()
                out = {
                    "ok": True,
                    "universeId": panel.universe_id,
                    "market": panel.market,
                    **factor_analytics(panel, spec),
                    "computeTelemetry": {**summarize_telemetry(telem), "panelCacheHit": hit},
                }
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "screen":
            from .core.factor_engine import portfolio_uses_pit, screen_market_panel

            data_dir = req["dataDir"]
            spec = req["spec"]
            use_cache = not bool(spec.get("freezeLedger"))
            panel = None
            hit = False
            if use_cache:
                try:
                    panel, hit = self.cache.get_or_load(
                        data_dir, spec, include_pit=portfolio_uses_pit(spec), for_screen=True
                    )
                except Exception:
                    panel = None
            check_cancelled()
            out = _call_with_optional_panel(screen_market_panel, data_dir, spec, panel=panel)
            if isinstance(out, dict):
                out.setdefault("panelCacheHit", hit)
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "param-sweep":
            from .core.factor_engine import panel_backtest_options, portfolio_uses_pit
            from .core.panel_backtest import run_param_sweep

            spec = req["spec"]
            data_dir = req.get("dataDir") or spec.get("dataDir")
            cfg = panel_backtest_options(spec)
            send_stream({"type": "progress", "pct": 2, "stage": "加载参数扫参数据（热内核）"})
            panel, hit = self.cache.get_or_load(
                data_dir, cfg, include_pit=portfolio_uses_pit(cfg), for_screen=False
            )
            check_cancelled()
            out = run_param_sweep(
                data_dir,
                spec,
                panel=panel,
                progress_cb=lambda pct, stage, detail=None: send_stream(
                    {"type": "progress", "pct": round(float(pct), 2), "stage": stage, "detail": detail}
                ),
                check_cancelled=check_cancelled,
            )
            if isinstance(out, dict) and isinstance(out.get("meta"), dict):
                telem = out["meta"].get("computeTelemetry")
                if isinstance(telem, dict):
                    telem["panelCacheHit"] = hit
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "walk-forward":
            from .core.analytics_pro import run_walk_forward_validation
            from .core.factor_engine import portfolio_uses_pit

            if req.get("spec") is not None:
                spec = dict(req["spec"])
            else:
                spec_path = Path(req["specPath"]).expanduser().resolve()
                spec = _json_loads(spec_path.read_bytes())
            out_dir_raw = req.get("outDir")
            out_dir = Path(out_dir_raw).expanduser().resolve() if out_dir_raw else None
            send_stream({"type": "progress", "pct": 2, "stage": "加载滚动验证数据（热内核）"})
            panel, hit = self.cache.get_or_load(
                spec["dataDir"], spec, include_pit=portfolio_uses_pit(spec), for_screen=False
            )
            if hit:
                send_stream({"type": "log", "level": "info", "msg": "命中常驻内存行情面板缓存，跳过 DuckDB 重复加载"})
            check_cancelled()
            payload = run_walk_forward_validation(
                spec["dataDir"],
                spec,
                panel=panel,
                progress_cb=lambda pct, stage, detail: send_stream(
                    {"type": "progress", "pct": round(pct * 0.98, 2), "stage": stage, "detail": detail}
                ),
            )
            if isinstance(payload.get("meta"), dict) and isinstance(payload["meta"].get("computeTelemetry"), dict):
                payload["meta"]["computeTelemetry"]["panelCacheHit"] = hit
            out_path_str = None
            if out_dir is not None:
                out_dir.mkdir(parents=True, exist_ok=True)
                out_path = out_dir / "walk_forward.json"
                out_path.write_bytes(_json_dumps_bytes(payload))
                out_path_str = str(out_path)
            send_stream({"type": "progress", "pct": 100, "stage": "滚动验证完成"})
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "data": {
                    "type": "done",
                    "path": out_path_str,
                    "summary": payload["oosMetrics"],
                    "foldCount": len(payload["folds"]),
                    "ok": payload["ok"],
                    "status": payload["status"],
                    "oosCoverage": payload["oosCoverage"],
                },
            }

        if op == "backtest":
            from .core import engine as engine_mod
            from .core.factor_engine import is_panel_spec, panel_backtest_options, portfolio_uses_pit

            if req.get("spec") is not None:
                spec = dict(req["spec"])
            else:
                spec_path = Path(req["specPath"]).expanduser().resolve()
                spec = _json_loads(spec_path.read_bytes())
            out_dir = Path(req["outDir"]).expanduser().resolve()
            out_dir.mkdir(parents=True, exist_ok=True)

            cached_panel = None
            cached_manifest = None
            cache_key = None
            hit = False
            # Allow panel RAM cache even for strategyFamilyId / holdoutStartDate dev-window runs;
            # keep strict fresh snapshot when unsealing final holdout or replaying a frozen manifest!
            has_family_or_holdout = bool(spec.get("strategyFamilyId") or spec.get("holdoutStartDate"))
            can_cache_panel = (
                is_panel_spec(spec)
                and not spec.get("snapshotManifestPath")
                and not spec.get("unsealReservationToken")
                and not spec.get("isFinalHoldoutUnseal")
            )
            if can_cache_panel:
                cfg = panel_backtest_options(spec)
                cache_key, cached_panel, cached_manifest = self.cache.get_cached(
                    cfg["dataDir"], cfg, include_pit=portfolio_uses_pit(cfg), for_screen=False
                )
                if cached_panel is not None:
                    hit = True
                    # For family/holdout dev-window runs, reuse the hot panel (0ms load) but let
                    # engine capture fresh scope/holdout metadata cleanly.
                    if has_family_or_holdout:
                        cached_manifest = None
                else:
                    cached_panel = None
                    cached_manifest = None
                    with self.cache._lock:
                        self.cache.misses += 1

            done_holder: dict[str, Any] = {}
            sink_box: dict[str, Any] = {}

            def _intercept(payload: dict[str, Any]) -> None:
                if payload.get("type") == "done":
                    done_holder["done"] = payload
                    if hit and isinstance(payload.get("meta"), dict):
                        telem = payload["meta"].get("computeTelemetry")
                        if isinstance(telem, dict):
                            telem["panelCacheHit"] = True
                else:
                    send_stream(payload)

            with _scoped_emit_callback(_intercept), ExitStack() as resources:
                code = engine_mod._run_backtest_spec(
                    spec,
                    out_dir,
                    resources,
                    sink=sink_box,
                    panel=cached_panel,
                    cached_manifest=cached_manifest,
                )

            if code == 0 and can_cache_panel and not hit and sink_box.get("panel") is not None:
                manifest_to_cache = None if has_family_or_holdout else sink_box.get("manifest")
                self.cache.put_cached(cache_key, sink_box["panel"], manifest_to_cache)

            if code == 0 and "done" in done_holder:
                return {"reqId": req_id, "type": "done", "ok": True, "data": done_holder["done"]}
            return {"reqId": req_id, "type": "error", "error": f"回测执行未正常结束 (code={code})"}

        if op == "breadth-temperature":
            from .core.breadth_temperature import compute_pool_breadth_temperature

            db_path = _resolve_breadth_db_path(req.get("dataDir"))
            out = compute_pool_breadth_temperature(
                db_path,
                str(req["pool"]),
                days=int(req.get("days") or 250),
                as_of_date=req.get("asOfDate") or req.get("asOf"),
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "breadth-temperature-batch":
            from .core.breadth_temperature import compute_market_breadth_batch

            db_path = _resolve_breadth_db_path(req.get("dataDir"))
            raw_pools = req.get("pools")
            if isinstance(raw_pools, str):
                pools_list = [p.strip() for p in raw_pools.split(",") if p.strip()]
            elif isinstance(raw_pools, list):
                pools_list = [str(p).strip() for p in raw_pools if str(p).strip()]
            else:
                pools_list = None
            out = compute_market_breadth_batch(
                db_path,
                pools=pools_list,
                market=req.get("market"),
                days=int(req.get("days") or 250),
                as_of_date=req.get("asOfDate") or req.get("asOf"),
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "market-stress":
            from .core.market_stress import compute_market_stress_series

            db_path = _resolve_breadth_db_path(req.get("dataDir"))
            out = compute_market_stress_series(
                db_path,
                market=str(req.get("market") or "CN"),
                days=int(req.get("days") or 400),
                as_of_date=req.get("asOfDate") or req.get("asOf"),
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "intraday-temperature":
            from .core.intraday_temperature import build_baseline

            out = build_baseline(req["dataDir"], str(req["day"]))
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "forward-returns":
            from .forward_returns_cli import compute_forward_returns_batch

            payload = req.get("payload") if isinstance(req.get("payload"), dict) else {
                "asOfDate": req.get("asOfDate"),
                "horizons": req.get("horizons"),
                "items": req.get("items"),
            }
            out = compute_forward_returns_batch(req["dataDir"], payload)
            return {"reqId": req_id, "type": "done", "ok": bool(out.get("ok", True)), "data": out}

        if op == "phase3-intel":
            from .phase3_cli import _native_lock_error, _query
            from .storage.db_lock import DuckDBLockTimeoutError
            import duckdb

            operation = str(req["operation"])
            ns = argparse.Namespace(data_dir=req["dataDir"], operation=operation)
            body = req.get("body") if isinstance(req.get("body"), dict) else {}
            try:
                out = _query(ns, body)
            except (DuckDBLockTimeoutError, duckdb.IOException) as exc:
                if not isinstance(exc, DuckDBLockTimeoutError) and not _native_lock_error(exc):
                    raise
                out = {
                    "ok": False,
                    "busy": True,
                    "code": "DB_BUSY",
                    "statusCode": 503,
                    "reason": "db_busy",
                    "error": str(exc),
                }
                if operation in ("resolve-symbol", "search-symbols"):
                    out["found"] = False
                else:
                    out["available"] = False
                    if operation == "resolve-universe":
                        out["count"] = None
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "sync-log":
            out = _query_sync_log(req["dataDir"], symbols=req.get("symbols"), freq=str(req.get("freq") or ""))
            return {"reqId": req_id, "type": "done", "ok": bool(out.get("ok", True)), "data": out}

        if op == "closing-prices":
            from .session_closing_prices import read_closes

            out = read_closes(req["dataDir"], str(req["date"]), str(req["cutoff"]), list(req.get("symbols") or []))
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "us-bars":
            out = _query_us_bars(
                req["dataDir"],
                str(req.get("cutoff") or date.today().isoformat()),
                lookback_days=req.get("lookbackDays"),
                symbols=req.get("symbols"),
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op in {"factor-orthogonality", "factor-pilot", "frozen-ledger"}:
            out = _run_phase2_op(
                op,
                req["dataDir"],
                req.get("stateDir"),
                req.get("operation"),
                req.get("body") if isinstance(req.get("body"), dict) else {},
            )
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "daily-review-evidence":
            from .daily_review_evidence import collect

            db_p = Path(req["db"]).expanduser().resolve() if req.get("db") else None
            pk_p = Path(req["packets"]).expanduser().resolve() if req.get("packets") else None
            sessions_raw = req.get("sessions")
            prev_sessions = None
            if isinstance(sessions_raw, list):
                days = [date.fromisoformat(str(v)[:10]).isoformat() for v in sessions_raw if v]
                prev_sessions = dict(zip(days, [None, *days]))
            elif isinstance(sessions_raw, str) and sessions_raw.strip():
                days = [date.fromisoformat(v).isoformat() for v in sessions_raw.split(",") if v]
                prev_sessions = dict(zip(days, [None, *days]))
            out = collect(db_p, pk_p, str(req["start"])[:10], str(req["end"])[:10], prev_sessions)
            return {"reqId": req_id, "type": "done", "ok": True, "data": out}

        if op == "summary":
            with DuckDBStore(req["dataDir"], read_only=True) as store:
                out = store.get_data_summary()
            fundamentals_summary: dict[str, Any] = {
                "quarterlySymbolsCount": 0,
                "annualSymbolsCount": 0,
                "latestReportDate": None,
            }
            try:
                from .storage.fundamentals_store import FundamentalsStore

                fstore = FundamentalsStore(req["dataDir"])
                with fstore.connect(write=False) as fconn:
                    if fconn is not None:
                        q_row = fconn.execute(
                            "SELECT COUNT(DISTINCT symbol), MAX(report_date) FROM fundamentals_quarterly"
                        ).fetchone()
                        a_row = fconn.execute(
                            "SELECT COUNT(DISTINCT symbol) FROM fundamentals_annual"
                        ).fetchone()
                        fundamentals_summary = {
                            "quarterlySymbolsCount": int(q_row[0] or 0) if q_row else 0,
                            "annualSymbolsCount": int(a_row[0] or 0) if a_row else 0,
                            "latestReportDate": str(q_row[1])[:10] if q_row and q_row[1] is not None else None,
                        }
            except Exception:
                pass
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "data": {"ok": True, **out, "fundamentalsSummary": fundamentals_summary},
            }

        if op == "bars":
            from .protocol import (
                is_crypto_restricted_edition,
                normalize_symbol,
                validate_edition_asset_inputs,
            )
            from .storage.adjust import apply_adjustment

            raw_symbol = str(req.get("symbol") or "").strip()
            raw_market = str(req.get("market") or "").strip() or None
            validation_err = validate_edition_asset_inputs([raw_symbol], market_hint=raw_market)
            if validation_err:
                return {
                    "reqId": req_id,
                    "type": "done",
                    "ok": False,
                    "data": {"ok": False, "error": validation_err, "bars": []},
                }
            sym, mkt = normalize_symbol(raw_symbol, raw_market)
            if is_crypto_restricted_edition() and mkt == "CRYPTO":
                return {
                    "reqId": req_id,
                    "type": "done",
                    "ok": False,
                    "data": {"ok": False, "error": "当前版本不支持该资产类型", "bars": []},
                }
            freq = str(req.get("freq") or "1d").strip() or "1d"
            start_arg = str(req.get("start") or "").strip() or None
            end_arg = str(req.get("end") or "").strip() or None
            with DuckDBStore(req["dataDir"], read_only=True) as store:
                if freq == "1d":
                    df = store.query_daily_bars([sym], start_date=start_arg, end_date=end_arg)
                    raw_chart_sources = (
                        "baostock_raw",
                        "eastmoney_raw",
                        "tencent_mirror_raw",
                        "ricequant_rqalpha_202611_raw",
                    )
                    if not df.empty and df["source"].isin(raw_chart_sources).any():
                        df = apply_adjustment(df, store.query_adjust_factors([sym]), "qfq")
                    meta = store.query_security_meta([sym]).get(sym) or {}
                    if df.empty:
                        bars: list[dict[str, Any]] = []
                    else:
                        times = df["trade_date"].astype(str).str.slice(0, 10).tolist()
                        opens = df["open"].to_numpy(dtype=float, copy=False).tolist()
                        highs = df["high"].to_numpy(dtype=float, copy=False).tolist()
                        lows = df["low"].to_numpy(dtype=float, copy=False).tolist()
                        closes = df["close"].to_numpy(dtype=float, copy=False).tolist()
                        vols = df["volume"].to_numpy(dtype=float, copy=False).tolist()
                        amts = df["amount"].to_numpy(dtype=float, copy=False).tolist()
                        bars = [
                            {
                                "time": t,
                                "open": round(o, 4),
                                "high": round(h, 4),
                                "low": round(l, 4),
                                "close": round(c, 4),
                                "volume": v if math.isfinite(v) else 0.0,
                                "amount": a if math.isfinite(a) else 0.0,
                            }
                            for t, o, h, l, c, v, a in zip(times, opens, highs, lows, closes, vols, amts)
                        ]
                else:
                    end_time = end_arg
                    if end_time and len(end_time) == 10:
                        end_time += " 23:59:59.999999"
                    df = store.query_minute_bars([sym], freq=freq, start_time=start_arg, end_time=end_time)
                    meta = store.query_security_meta([sym]).get(sym) or {}
                    if df.empty:
                        bars = []
                    else:
                        times = df["bar_time"].astype(str).str.slice(0, 19).tolist()
                        opens = df["open"].to_numpy(dtype=float, copy=False).tolist()
                        highs = df["high"].to_numpy(dtype=float, copy=False).tolist()
                        lows = df["low"].to_numpy(dtype=float, copy=False).tolist()
                        closes = df["close"].to_numpy(dtype=float, copy=False).tolist()
                        vols = df["volume"].to_numpy(dtype=float, copy=False).tolist()
                        amts = df["amount"].to_numpy(dtype=float, copy=False).tolist()
                        bars = [
                            {
                                "time": t,
                                "open": round(o, 4),
                                "high": round(h, 4),
                                "low": round(l, 4),
                                "close": round(c, 4),
                                "volume": v if math.isfinite(v) else 0.0,
                                "amount": a if math.isfinite(a) else 0.0,
                            }
                            for t, o, h, l, c, v, a in zip(times, opens, highs, lows, closes, vols, amts)
                        ]
            return {
                "reqId": req_id,
                "type": "done",
                "ok": True,
                "data": {
                    "ok": True,
                    "symbol": sym,
                    "market": mkt,
                    "name": meta.get("name", sym),
                    "freq": freq,
                    "bars": bars,
                },
            }

        raise ValueError(f"Unknown worker op: {op}")


def _make_http_handler(engine: QuantDaemonEngine):
    class DaemonHTTPHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            # Silence per-request stderr spam
            return

        def _check_auth(self) -> bool:
            auth = self.headers.get("Authorization") or ""
            tok = self.headers.get("X-SRW-Token") or ""
            if auth.startswith("Bearer "):
                tok = auth[7:].strip()
            return bool(tok) and hmac.compare_digest(tok, engine.auth_token)

        def _send_json(self, status: int, payload: Any) -> None:
            body = _json_dumps_bytes(payload)
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Connection", "keep-alive")
            self.end_headers()
            self.wfile.write(body)
            self.wfile.flush()

        def _read_body_json(self) -> dict[str, Any]:
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            raw = self.rfile.read(length)
            parsed = _json_loads(raw)
            if not isinstance(parsed, dict):
                raise ValueError("JSON body must be an object")
            return parsed

        def do_GET(self) -> None:
            if not self._check_auth():
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return
            if self.path.split("?", 1)[0] == "/health":
                self._send_json(200, engine.health_snapshot())
                return
            self._send_json(404, {"ok": False, "error": f"Not found: {self.path}"})

        def do_POST(self) -> None:
            if not self._check_auth():
                self._send_json(401, {"ok": False, "error": "Unauthorized"})
                return
            route = self.path.split("?", 1)[0]
            try:
                body = self._read_body_json()
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": f"Invalid JSON body: {exc}"})
                return

            if route == "/cancel":
                target = str(body.get("reqId") or body.get("targetReqId") or "")
                cancelled = engine.cancel_request(target) if target else False
                self._send_json(200, {"ok": True, "reqId": target, "cancelled": cancelled})
                return

            if route == "/shutdown":
                self._send_json(200, {"ok": True, "shuttingDown": True})
                engine.shutdown()
                return

            if route == "/rpc":
                wants_stream = bool(body.get("stream")) or (
                    "application/x-ndjson" in (self.headers.get("Accept") or "")
                )
                if wants_stream:
                    self.send_response(200)
                    self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                    self.send_header("Transfer-Encoding", "chunked")
                    self.send_header("Cache-Control", "no-cache")
                    self.send_header("Connection", "keep-alive")
                    self.end_headers()
                    write_lock = threading.Lock()

                    def _send_chunk(frame: dict[str, Any]) -> None:
                        line = _json_dumps_bytes(frame) + b"\n"
                        chunk = f"{len(line):x}\r\n".encode("ascii") + line + b"\r\n"
                        with write_lock:
                            self.wfile.write(chunk)
                            self.wfile.flush()

                    result = engine.execute_request(body, _send_chunk)
                    _send_chunk(result)
                    with write_lock:
                        self.wfile.write(b"0\r\n\r\n")
                        self.wfile.flush()
                    return

                result = engine.execute_request(body, lambda _f: None)
                self._send_json(200, result)
                return

            self._send_json(404, {"ok": False, "error": f"Not found: {self.path}"})

    return DaemonHTTPHandler


def _start_http_server(engine: QuantDaemonEngine, host: str = "127.0.0.1", port: int = 0) -> tuple[str, int]:
    class _DaemonThreadingHTTPServer(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True

    handler_cls = _make_http_handler(engine)
    server = _DaemonThreadingHTTPServer((host, int(port)), handler_cls)
    actual_port = int(server.server_address[1])
    engine.http_server = server
    engine.http_port = actual_port
    t = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.25}, name="srw-http-daemon", daemon=True)
    t.start()
    return f"http://{host}:{actual_port}", actual_port


_STDOUT_LOCK = threading.Lock()


def _write_frame(req_id: str | None, payload: dict[str, Any]) -> None:
    if req_id is not None and "reqId" not in payload:
        payload = {"reqId": req_id, **payload}
    raw = _json_dumps_bytes(payload).decode("utf-8") + "\n"
    with _STDOUT_LOCK:
        sys.stdout.write(raw)
        sys.stdout.flush()


def run_worker_daemon(
    *,
    enable_http: bool | None = None,
    host: str = "127.0.0.1",
    port: int = 0,
    read_slots: int | None = None,
) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
            sys.stdin.reconfigure(encoding="utf-8")
        except Exception:
            pass

    os.environ["SRW_PERSISTENT_MP_POOL"] = "1"
    for _volatile_key in _DYNAMIC_REQUEST_ENV_KEYS:
        os.environ.pop(_volatile_key, None)
    if enable_http is None:
        enable_http = os.environ.get("SRW_WORKER_HTTP", "1").strip().lower() not in {"0", "false", "no", "off"}
    slots = read_slots if read_slots is not None else int(os.environ.get("SRW_DAEMON_READ_SLOTS") or 4)
    max_entries = int(os.environ.get("SRW_WORKER_PANEL_CACHE_MAX") or 3)

    engine = QuantDaemonEngine(read_slots=slots, max_panel_entries=max_entries)
    http_url: str | None = None
    http_port: int | None = None
    if enable_http:
        try:
            http_url, http_port = _start_http_server(engine, host=host, port=port)
        except Exception:
            http_url = None
            http_port = None

    ready_payload: dict[str, Any] = {
        "type": "ready",
        "pid": os.getpid(),
        "protocolVersion": PROTOCOL_VERSION,
        "readSlots": engine.read_slots,
        "hardware": detect_hardware_capabilities(fast_only=True),
        "cache": engine.cache.stats(),
        "fabric": market_fabric_stats(),
    }
    if http_url is not None and http_port is not None:
        ready_payload["httpUrl"] = http_url
        ready_payload["httpPort"] = http_port
        ready_payload["authToken"] = engine.auth_token
    _write_frame(None, ready_payload)

    def _run_ndjson_req(req_obj: dict[str, Any]) -> None:
        rid = req_obj.get("reqId")
        res = engine.execute_request(req_obj, lambda f: _write_frame(rid, f))
        _write_frame(rid, res)

    try:
        for raw_line in sys.stdin:
            if engine._shutdown_event.is_set():
                break
            line = raw_line.strip()
            if not line:
                continue
            try:
                req = _json_loads(line)
                if not isinstance(req, dict):
                    raise ValueError("Request must be a JSON object")
                req_id = req.get("reqId")
                op = str(req.get("op") or "").strip().lower()
            except Exception as exc:
                _write_frame(None, {"type": "error", "error": f"Invalid worker request JSON: {exc}"})
                continue

            if op == "shutdown":
                engine.shutdown()
                _write_frame(req_id, {"type": "done", "ok": True})
                return 0

            if op in {"ping", "cancel", "hardware"}:
                _run_ndjson_req(req)
                continue

            if _is_write_request(op, req):
                engine.write_pool.submit(_run_ndjson_req, req)
            elif _is_gpu_request(op):
                engine.gpu_pool.submit(_run_ndjson_req, req)
            else:
                # Submit to concurrent read_pool so stdin stays responsive to cancel & multiplexed requests!
                engine.read_pool.submit(_run_ndjson_req, req)
    finally:
        if not engine._shutdown_event.is_set():
            engine.shutdown()
    return 0
