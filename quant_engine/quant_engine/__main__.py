"""Unified CLI entrypoint: python -m quant_engine <doctor|summary|sync|import-csv|backtest>."""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
from contextlib import nullcontext
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .core.strategy_validator import add_arguments as add_validator_arguments

if __name__ == "__main__" and sys.argv[1:2] == ["validate-strategy"]:
    from .core.strategy_validator import main as validate_main
    raise SystemExit(validate_main(sys.argv[2:]))

from .diagnostics import cmd_doctor
# Keep the first diagnostic usable before DuckDB, pandas or their native DLLs exist.
if __name__ == "__main__" and sys.argv[1:2] == ["doctor"]:
    from .diagnostics import main as run_diagnostic
    raise SystemExit(run_diagnostic(sys.argv[2:]))
from .protocol import (
    emit_done,
    emit_error,
    emit_log,
    emit_progress,
    is_crypto_restricted_edition,
    normalize_symbol,
    validate_edition_asset_inputs,
)
from .storage.adjust import apply_adjustment
from .storage.download_coverage import confirm_range, first_unconfirmed_day, manual_daily_gaps, missing_ranges, valid_bar_days
from .storage.duckdb_store import DuckDBStore, PRE_ADJUSTED_CN_SOURCES
from .storage.importers.baostock_sync import CN_INDEX_CODES
from .storage.importers import (
    import_csv_or_parquet,
    sync_baostock_symbol,
    sync_cn_calendar_baostock,
    sync_crypto_symbol,
    sync_custom_rest_symbol,
    sync_eastmoney_symbol,
    sync_tushare_symbol,
    sync_universe,
    sync_yfinance_symbol,
)


def cmd_summary(args: argparse.Namespace) -> int:
    with DuckDBStore(args.data_dir, read_only=True) as store:
        summary = store.get_data_summary()
    fundamentals_summary = {"quarterlySymbolsCount": 0, "annualSymbolsCount": 0, "latestReportDate": None}
    try:
        from .storage.fundamentals_store import FundamentalsStore

        fstore = FundamentalsStore(args.data_dir)
        with fstore.connect(write=False) as fconn:
            if fconn is not None:
                q_row = fconn.execute(
                    "SELECT COUNT(DISTINCT symbol), MAX(report_date) FROM fundamentals_quarterly"
                ).fetchone()
                a_row = fconn.execute("SELECT COUNT(DISTINCT symbol) FROM fundamentals_annual").fetchone()
                fundamentals_summary = {
                    "quarterlySymbolsCount": int(q_row[0] or 0) if q_row else 0,
                    "annualSymbolsCount": int(a_row[0] or 0) if a_row else 0,
                    "latestReportDate": str(q_row[1])[:10] if q_row and q_row[1] is not None else None,
                }
    except Exception:
        pass
    print(json.dumps({"ok": True, **summary, "fundamentalsSummary": fundamentals_summary}, ensure_ascii=False))
    return 0


def cmd_universe_coverage(args: argparse.Namespace) -> int:
    from .storage.universe_coverage import get_universe_coverage
    with DuckDBStore(args.data_dir, read_only=True) as store:
        return _print_json({"ok": True, "pools": get_universe_coverage(store, args.date)})


def cmd_rq_volume_audit(args: argparse.Namespace) -> int:
    from .storage.rq_volume_quality import STOCKS_SHA256, audit_package, research_bars
    if not args.symbol:
        if any(x is not None for x in (args.start, args.end, args.use, args.lookback)):
            raise ValueError("指定日期、用途或回看长度时须同时指定证券")
        summary, _ = audit_package(args.package)
        return _print_json({"ok": True, **summary})
    use = args.use or "liquidity"
    lookback = 65 if args.lookback is None else args.lookback
    frame = research_bars(args.package, args.symbol, use=use, lookback=lookback,
                          start=args.start, end=args.end)
    return _print_json({"ok": True, "sha256": STOCKS_SHA256, "use": use, "lookback": lookback,
                        "bars": json.loads(frame.to_json(orient="records", double_precision=15))})


def _chart_turnover(value: Any) -> float:
    number = float(value or 0)
    return number if math.isfinite(number) else 0.0


def cmd_bars(args: argparse.Namespace) -> int:
    validation_err = validate_edition_asset_inputs([args.symbol], market_hint=args.market)
    if validation_err:
        print(json.dumps({"ok": False, "error": validation_err, "bars": []}, ensure_ascii=False))
        return 1
    sym, mkt = normalize_symbol(args.symbol, args.market)
    if is_crypto_restricted_edition() and mkt == "CRYPTO":
        print(json.dumps({"ok": False, "error": "当前版本不支持该资产类型", "bars": []}, ensure_ascii=False))
        return 1
    freq = args.freq or "1d"
    with DuckDBStore(args.data_dir, read_only=True) as store:
        if freq == "1d":
            df = store.query_daily_bars([sym], start_date=args.start, end_date=args.end)
            raw_chart_sources = ("baostock_raw", "eastmoney_raw", "tencent_mirror_raw", "ricequant_rqalpha_202611_raw")
            if not df.empty and df["source"].isin(raw_chart_sources).any():
                df = apply_adjustment(df, store.query_adjust_factors([sym]), "qfq")
            meta = store.query_security_meta([sym]).get(sym) or {}
            if df.empty:
                bars = []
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
            end_time = args.end
            if end_time and len(end_time) == 10:
                end_time += " 23:59:59.999999"
            df = store.query_minute_bars([sym], freq=freq, start_time=args.start, end_time=end_time)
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
    print(json.dumps({"ok": True, "symbol": sym, "market": mkt, "name": meta.get("name", sym), "freq": freq, "bars": bars}, ensure_ascii=False))
    return 0


def _market_bars(store, sym, mkt, source, start, end, freq, cfg):
    if source == "tushare":
        if mkt != "CN" or freq != "1d":
            raise ValueError("此 Tushare 接口支持 A 股日线")
        return sync_tushare_symbol(store, sym, start, end, token=cfg.get("tushareToken", ""),
                                   api_base_url=cfg.get("tushareBaseUrl", "https://api.tushare.pro"))
    if source == "custom_rest":
        return sync_custom_rest_symbol(
            store, sym, mkt, start, end, base_url=cfg.get("baseUrl", ""),
            path_template=cfg.get("pathTemplate", "/api/history?symbol={symbol}&start={start}&end={end}&freq={freq}"),
            api_key=cfg.get("apiKey", ""), auth_header_name=cfg.get("authHeaderName", "Authorization"),
            auth_header_prefix=cfg.get("authHeaderPrefix", "Bearer "), freq=freq)
    if source == "crypto":
        if mkt != "CRYPTO":
            raise ValueError("crypto 数据源仅支持 CRYPTO 市场")
        if is_crypto_restricted_edition() or sync_crypto_symbol is None:
            raise ValueError("当前版本不可使用 crypto 数据源")
        return sync_crypto_symbol(store, sym, start, end, freq=freq)
    if mkt == "CRYPTO" and source == "auto" and sync_crypto_symbol and not is_crypto_restricted_edition():
        return sync_crypto_symbol(store, sym, start, end, freq=freq)
    primary = ["baostock", "eastmoney"] if mkt == "CN" else ["yfinance", "eastmoney"]
    errors = []
    verified_empty = None
    for name in (primary if source == "auto" else [source]):
        try:
            if name == "baostock" and mkt == "CN":
                res = sync_baostock_symbol(store, sym, start, end, freq=freq)
            elif name == "yfinance" and sync_yfinance_symbol and mkt != "CN":
                res = sync_yfinance_symbol(store, sym, mkt, start, end, freq=freq)
            elif name == "eastmoney" and sync_eastmoney_symbol and freq == "1d":
                res = sync_eastmoney_symbol(store, sym, mkt, start, end, freq=freq)
            else:
                continue
            if res.get("rows", 0) > 0 or res.get("outsideListing"):
                return res
            if freq == "1d" and (res.get("verifiedEmpty") or name == "baostock"):
                verified_empty = res
                errors.extend(res.get("sourceErrors", []))
            else:
                errors.append(name + "：未获得可核实的区间行情")
        except Exception as exc:
            errors.append(name + "：" + str(exc))
    if verified_empty is not None:
        return {**verified_empty, "sourceErrors": errors}
    if errors:
        raise RuntimeError("；".join(errors))
    raise ValueError("当前版本没有匹配该市场、频率的数据源。可导入已获授权的 CSV/Parquet 或选择自有 REST 数据源。")


def cmd_sync(args: argparse.Namespace) -> int:
    raw_syms = [s.strip() for s in str(args.symbols or "").split(",") if s.strip()]
    if not raw_syms:
        emit_error("请提供至少一个标的代码 (--symbols)")
        return 1
    validation_err = validate_edition_asset_inputs(raw_syms, market_hint=args.market)
    if validation_err:
        emit_error(validation_err)
        return 1
    start = date.fromisoformat(args.start) if args.start else date.today() - timedelta(days=730)
    end = date.fromisoformat(args.end) if args.end else date.today()
    if start > end:
        emit_error("开始日期晚于结束日期")
        return 1
    freq, source = args.freq or "1d", (args.source or "auto").lower()
    repair = getattr(args, "repair", False)
    minute_freq = freq in {"1m", "5m", "15m", "30m", "60m"}
    if repair and freq != "1d" and not minute_freq:
        emit_error(f"定点补数不支持周期 {freq}")
        return 1
    cfg = {}
    if args.config_json and Path(args.config_json).exists():
        cfg = json.loads(Path(args.config_json).read_text(encoding="utf-8"))
    symbols = list(dict.fromkeys(normalize_symbol(s, args.market) for s in raw_syms))
    results = []
    with DuckDBStore(args.data_dir, read_only=False) as store:
        if freq == "1d" and any(mkt == "CN" for _, mkt in symbols):
            count = store.conn.execute(
                "SELECT count(*) FROM trade_calendar WHERE market='CN' AND trade_date BETWEEN ? AND ?",
                [start, end]).fetchone()[0]
            if count != (end - start).days + 1:
                try:
                    sync_cn_calendar_baostock(store, start.isoformat(), end.isoformat())
                except Exception as exc:
                    emit_log("warn", f"交易日历更新失败，缺少凭据的日期保留待核：{exc}")
        for idx, (sym, mkt) in enumerate(symbols):
            pct = 92.0 * idx / len(symbols)
            full_sessions = repair or (minute_freq and mkt in {"CN", "HK", "US"}
                                       and source in {"auto", "baostock", "yfinance"})
            check_bar_dates = full_sessions or freq == "1d" or source == "custom_rest" or (mkt == "CRYPTO" and source == "auto")
            receipt_today = first_unconfirmed_day(mkt, datetime.now(timezone.utc)) if freq == "1d" or mkt == "CRYPTO" else None
            migrate = (mkt == "CN" and freq == "1d" and source in {"auto", "baostock"}
                       and sym not in CN_INDEX_CODES and store.get_symbol_source(sym) in PRE_ADJUSTED_CN_SOURCES)
            if check_bar_dates:
                missing = manual_daily_gaps(store, sym, mkt, source, start, end, freq=freq, force=args.force or migrate,
                                            full_sessions=full_sessions, require_receipt=freq == "1d" or not repair)
            else:
                missing = missing_ranges(store, sym, freq, source, start, end, args.force or migrate)
            result = {"symbol": sym, "market": mkt, "rows": 0, "skipped": not missing}
            try:
                if check_bar_dates and not missing:
                    listing = store.conn.execute(
                        "SELECT list_date, delist_date FROM security_meta WHERE symbol=?", [sym]).fetchone()
                    if listing and ((listing[0] and end < listing[0]) or (listing[1] and start > listing[1])):
                        raise ValueError("所选日期在挂牌区间之外，无可用于回测的行情")
                for first, last in missing:
                    # Keep date windows below free mirror row limits even for long backfills.
                    while first <= last:
                        stop = min(last, first + timedelta(days=499))
                        emit_progress(pct, f"同步 {sym}（{first} 至 {stop}）")
                        with (store.capture_daily_write_dates(sym, mkt) if freq == "1d" else nullcontext()) as refreshed:
                            res = _market_bars(store, sym, mkt, source, first.isoformat(), stop.isoformat(), freq, cfg)
                        if res.get("outsideListing"):
                            result["note"] = "部分请求日期在该证券挂牌区间之外"
                            ipo = date.fromisoformat(res["listDate"]) if res.get("listDate") else first
                            first = max(stop + timedelta(days=1), ipo)
                            if res.get("delistDate") and date.fromisoformat(res["delistDate"]) < first:
                                break
                            continue
                        result["rows"] += res["rows"]
                        result["source"] = res["source"]
                        if res.get("sourceErrors"):
                            result.setdefault("sourceErrors", []).extend(res["sourceErrors"])
                            emit_log("warn", f"{sym} {first} 至 {stop} 部分数据源异常：" + "；".join(res["sourceErrors"]))
                        gaps = (manual_daily_gaps(store, sym, mkt, source, first, stop, freq=freq, require_receipt=False,
                                                  full_sessions=full_sessions, refreshed_days=refreshed)
                                if check_bar_dates else [])
                        confirmed_start = first
                        for gap_start, gap_end in gaps:
                            confirm_range(store, sym, freq, source, confirmed_start, gap_start - timedelta(days=1), today=receipt_today)
                            result.setdefault("unverifiedRanges", []).append([gap_start.isoformat(), gap_end.isoformat()])
                            confirmed_start = gap_end + timedelta(days=1)
                        confirm_range(store, sym, freq, source, confirmed_start, stop, today=receipt_today)
                        first = stop + timedelta(days=1)
                if missing and not result["rows"] and result.get("note"):
                    table, column = ("bars_daily", "trade_date") if freq == "1d" else ("bars_minute", "bar_time")
                    clauses, params = ([], []) if freq == "1d" else (["freq=?"], [freq])
                    clauses.extend(["symbol=?", f"CAST({column} AS DATE) BETWEEN ? AND ?"])
                    if not store.conn.execute(f"SELECT 1 FROM {table} WHERE " + " AND ".join(clauses) + " LIMIT 1",
                                              [*params, sym, start, end]).fetchone():
                        raise ValueError("所选日期在挂牌区间之外，无可用于回测的行情")
                if repair:
                    outstanding = manual_daily_gaps(store, sym, mkt, source, start, end, freq=freq,
                                                      require_receipt=freq == "1d", full_sessions=True)
                    if outstanding:
                        raise ValueError(f"目标区间实库行情仍不完整：{outstanding[0][0]} 至 {outstanding[-1][1]}")
                    if result.get("unverifiedRanges"):
                        raise ValueError(f"下载响应未确认目标区间行情：{result['unverifiedRanges']}")
                if result.get("unverifiedRanges"):
                    if (full_sessions or not result["rows"]) and not valid_bar_days(store, sym, mkt, source, start, end, freq):
                        label = "日线" if freq == "1d" else f"{freq} 行情"
                        raise ValueError("所选区间缺少有效" + label + "：" + str(result["unverifiedRanges"][0])
                                         + ("；" + "；".join(result["sourceErrors"]) if result.get("sourceErrors") else ""))
                    result["coverageStatus"] = "partial"
                    ranges = "、".join(f"{a} 至 {b}" for a, b in result["unverifiedRanges"][:4])
                    emit_log("warn", f"{sym} 已入库 {result['rows']} 条，以下日期缺行情或休市凭据，下次重试：{ranges}")
                else:
                    emit_log("info", f"{sym} 已覆盖所选区间" if not missing else f"{sym} 已入库 {result['rows']} 条")
            except Exception as exc:
                result["error"] = str(exc)
                emit_log("error", f"{sym} 同步失败：{exc}")
            results.append(result)
        if freq != "1d" and any(r["rows"] and r["market"] == "CN" for r in results):
            try:
                sync_cn_calendar_baostock(store, start.isoformat(), end.isoformat())
            except Exception as exc:
                emit_log("warn", f"交易日历更新失败：{exc}")
        summary = store.get_data_summary()
    failed = [r for r in results if "error" in r]
    if len(failed) == len(results):
        emit_error("所选标的均未完成行情下载", "；".join(r["symbol"] + "：" + r["error"] for r in failed[:3]))
        return 1
    partial = sum(r.get("coverageStatus") == "partial" for r in results)
    stage = "部分标的下载失败" if failed else "已保存有效行情，仍有日期待核" if partial else "同步完成"
    emit_progress(100, stage)
    emit_done({"results": results, "summary": summary, "failedCount": len(failed), "partialCount": partial})
    return 0


def cmd_import_csv(args: argparse.Namespace) -> int:
    validation_err = validate_edition_asset_inputs([args.symbol], market_hint=args.market)
    if validation_err:
        emit_error(validation_err)
        return 1
    sym, mkt = normalize_symbol(args.symbol, args.market)
    if is_crypto_restricted_edition() and mkt == "CRYPTO":
        emit_error("当前版本不支持该资产类型的导入")
        return 1
    col_map = json.loads(args.col_map) if args.col_map else None
    with DuckDBStore(args.data_dir, read_only=False) as store:
        res = import_csv_or_parquet(
            store,
            args.file,
            sym,
            mkt,
            freq=args.freq or "1d",
            col_map=col_map,
            volume_multiplier=float(args.volume_multiplier or 1.0),
            name=args.name,
        )
        summary = store.get_data_summary()
    emit_done({"result": res, "summary": summary})
    return 0


def cmd_backtest(args: argparse.Namespace) -> int:
    from .core.engine import run_backtest_from_spec_file

    return run_backtest_from_spec_file(args.spec, args.out)


def _read_spec(path):
    if str(path).strip() == "-":
        raw = sys.stdin.read().lstrip("\ufeff")
    else:
        raw = Path(path).read_text(encoding="utf-8-sig")
    spec = json.loads(raw)
    if not isinstance(spec, dict):
        raise ValueError("Spec must be a JSON object")
    return spec


def _print_json(result):
    print(json.dumps(result, ensure_ascii=False, allow_nan=False))
    return 0


def cmd_import_constituents(args):
    from .storage.importers.constituent_history import import_constituent_history

    with DuckDBStore(args.data_dir) as store:
        summary = import_constituent_history(store, args.universe, args.file, args.source)
    return _print_json({"ok": True, **summary})


def cmd_sync_universe(args):
    from .storage.importers.universe_sync import UNIVERSE_MARKETS

    if args.universe not in UNIVERSE_MARKETS:
        raise ValueError(f"Unknown universe: {args.universe}")
    error = validate_edition_asset_inputs([], UNIVERSE_MARKETS[args.universe])
    if error:
        raise ValueError(error)
    emit_progress(0, "解析股票池", {"universeId": args.universe})
    with DuckDBStore(args.data_dir) as store:
        summary = sync_universe(
            store, args.universe, args.start, args.end, batch_size=args.batch_size,
            resume=args.resume, max_symbols=args.max_symbols, force=args.force, live_refresh=args.live_refresh,
            snapshot_date=args.snapshot_date,
            progress_cb=emit_progress, log_cb=emit_log,
        )
    if summary["failedCount"] and not (summary["syncedCount"] or summary["skippedCount"]):
        emit_error("该股票池全部标的均未完成下载", "；".join(f"{r['symbol']}：{r['error']}" for r in summary["failedSamples"][:3]))
        return 1
    emit_progress(100, "股票池部分完成" if summary["failedCount"] else "股票池同步完成")
    emit_done({"summary": summary})
    return 0


def cmd_screen(args):
    from .core.factor_engine import screen_market_panel

    return _print_json(screen_market_panel(args.data_dir, _read_spec(args.spec)))


def cmd_factor_ic(args):
    from .core.accelerator import summarize_telemetry, telemetry_session
    from .core.analytics_pro import factor_analytics
    from .core.factor_engine import load_market_panel, portfolio_uses_pit

    spec = _read_spec(args.spec)
    with telemetry_session() as telem:
        panel = load_market_panel(args.data_dir, spec, include_pit=portfolio_uses_pit(spec))
        analytics = factor_analytics(panel, spec)
    return _print_json({"ok": True, "universeId": panel.universe_id, "market": panel.market,
                        **analytics, "computeTelemetry": summarize_telemetry(telem)})


def cmd_benchmark_accel(args):
    from .core.accelerator import run_hardware_benchmark

    return _print_json(run_hardware_benchmark(t_days=int(args.days), n_stocks=int(args.stocks)))


def cmd_kronos_status(args):
    from .extensions.kronos_signal import get_kronos_status

    return _print_json(get_kronos_status(args.data_dir))


def cmd_kronos_predict(args):
    from .extensions.kronos_signal import predict_symbols_from_duckdb

    syms = [s.strip() for s in str(args.symbols or "").split(",") if s.strip()]
    try:
        res = predict_symbols_from_duckdb(
            data_dir=args.data_dir,
            symbols=syms,
            market=args.market,
            model_name=args.model,
            lookback=args.lookback,
            pred_len=args.pred_len,
            as_of_date=args.as_of_date,
            auto_download=bool(args.download),
            deterministic=not bool(args.stochastic),
        )
        return _print_json(res)
    except Exception as exc:
        _print_json({"ok": False, "error": str(exc), "code": "KRONOS_PREDICT_FAILED"})
        return 1


def cmd_worker_daemon(args):
    from .worker_daemon import run_worker_daemon

    enable_http = None
    if getattr(args, "no_http", False):
        enable_http = False
    elif getattr(args, "http", False):
        enable_http = True
    return run_worker_daemon(
        enable_http=enable_http,
        host=getattr(args, "host", "127.0.0.1"),
        port=int(getattr(args, "port", 0) or 0),
        read_slots=getattr(args, "read_slots", None),
    )


def cmd_walk_forward(args):
    from .core.analytics_pro import run_walk_forward_validation

    spec = _read_spec(args.spec)
    out_dir = Path(args.out).expanduser().resolve()
    emit_progress(0, "加载滚动验证数据")
    payload = run_walk_forward_validation(
        spec["dataDir"], spec, progress_cb=lambda pct, stage, detail: emit_progress(pct * 0.98, stage, detail),
    )
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = out_dir / "walk_forward.json"
    out_path.write_text(json.dumps(payload, ensure_ascii=False, allow_nan=False, indent=2), encoding="utf-8")
    emit_progress(100, "滚动验证完成")
    emit_done({"path": str(out_path), "summary": payload["oosMetrics"], "foldCount": len(payload["folds"]),
               "ok": payload["ok"], "status": payload["status"], "oosCoverage": payload["oosCoverage"]})
    return 0


def cmd_templates(_args):
    from .templates.private_fund_presets import get_template_catalog

    return _print_json(get_template_catalog())


def _resolve_default_breadth_db_path(data_dir: str | None) -> Path:
    if data_dir:
        base = Path(data_dir).expanduser().resolve()
        return base if base.suffix.lower() == ".duckdb" else base / "duckdb" / "market.duckdb"
    candidates = [
        Path(os.getcwd()) / "quant_data" / "duckdb" / "market.duckdb",
        Path(__file__).resolve().parents[2] / "quant_data" / "duckdb" / "market.duckdb",
        Path(os.getcwd()).parent / "quant_data" / "duckdb" / "market.duckdb",
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[1]


def cmd_breadth_temperature(args: argparse.Namespace) -> int:
    from .core.breadth_temperature import compute_market_breadth_batch, compute_pool_breadth_temperature

    db_path = _resolve_default_breadth_db_path(args.data_dir)
    if getattr(args, "pools", None) or getattr(args, "market", None):
        pools = [p.strip() for p in str(args.pools or "").split(",") if p.strip()] or None
        result = compute_market_breadth_batch(
            db_path,
            pools=pools,
            market=getattr(args, "market", None),
            days=args.days,
            as_of_date=args.as_of,
        )
        return _print_json(result)
    if not getattr(args, "pool", None):
        raise SystemExit("breadth-temperature requires --pool, --pools, or --market")
    result = compute_pool_breadth_temperature(db_path, args.pool, days=args.days, as_of_date=args.as_of)
    return _print_json(result)


def cmd_sync_market_iv(args: argparse.Namespace) -> int:
    from .storage.importers.iv_sync import sync_market_iv

    markets = [m.strip().upper() for m in str(args.markets or "CN,HK,US").split(",") if m.strip()]
    with DuckDBStore(args.data_dir, read_only=False) as store:
        result = sync_market_iv(store, markets=markets, min_date=args.min_date)
    return _print_json(result)


def cmd_sync_index_rosters(args: argparse.Namespace) -> int:
    from .storage.importers.universe_sync import sync_index_rosters

    universes = [u.strip().lower() for u in str(args.universes or "").split(",") if u.strip()]
    with DuckDBStore(args.data_dir, read_only=False) as store:
        result = sync_index_rosters(
            store,
            universes or None,
            live_refresh=bool(args.live_refresh),
            snapshot_date=args.snapshot_date,
        )
    return _print_json(result)


def cmd_sync_cn_all(args: argparse.Namespace) -> int:
    from .storage.importers.cn_all_sync import sync_cn_all

    result = sync_cn_all(
        args.data_dir,
        start_date=args.start,
        end_date=args.end,
        workers=args.workers,
        commit_chunk=args.commit_chunk,
        sync_zz1000_roster=not bool(args.skip_zz1000),
        force_download=bool(args.force),
    )
    return _print_json(result)


def cmd_market_stress(args: argparse.Namespace) -> int:
    from .core.market_stress import compute_market_stress_series

    db_path = _resolve_default_breadth_db_path(args.data_dir)
    result = compute_market_stress_series(db_path, market=args.market, days=args.days, as_of_date=args.as_of)
    return _print_json(result)


def cmd_sync_fundamentals(args: argparse.Namespace) -> int:
    from .storage.fundamentals_store import FundamentalsStore, SourceClient, TABLES
    from .storage.importers.cn_fundamentals import MAIN, cn_periods, eastmoney_rows

    universe = str(args.universe or "stored_cn").strip().lower()
    resume = bool(args.resume) and not bool(args.force)
    max_symbols = args.max_symbols if args.max_symbols and args.max_symbols > 0 else None
    today = datetime.now(timezone(timedelta(hours=8))).date()
    # Consider new reports as soon as their quarter has ended. A period that
    # has ended may still be awaiting publication.
    first_this_quarter = date(today.year, (today.month - 1) // 3 * 3 + 1, 1)
    report_period = (first_this_quarter - timedelta(days=1)).isoformat()

    with DuckDBStore(args.data_dir, read_only=True) as store:
        if universe == "stored_cn":
            target_symbols = store.list_symbols_by_market("CN", freq="1d", exclude_symbols=list(CN_INDEX_CODES))
        elif store.has_table("universe_members"):
            target_symbols = [row[0] for row in store.conn.execute(
                """SELECT DISTINCT symbol FROM universe_members
                   WHERE lower(universe_id)=? AND market='CN' AND (list_date IS NULL OR list_date<=?)
                   AND (delist_date IS NULL OR delist_date>=?) ORDER BY symbol""",
                [universe, today, today],
            ).fetchall()]
        else:
            target_symbols = []
        inactive = set()
        if store.has_table("security_meta"):
            inactive = {row[0] for row in store.conn.execute(
                """SELECT symbol FROM security_meta WHERE market='CN'
                   AND (delist_date<? OR list_date>?)""", [today,today]
            ).fetchall()}

    target_symbols = [s for s in target_symbols
                      if s and s not in inactive and s not in CN_INDEX_CODES and s.endswith((".SH", ".SZ", ".BJ"))]
    if max_symbols:
        target_symbols = target_symbols[:max_symbols]
    if not target_symbols:
        emit_error(f"股票池 {universe} 暂无可用在市成分，请先同步该池名册与行情。")
        return 1

    fstore = FundamentalsStore(args.data_dir)
    annual_keys = TABLES["fundamentals_annual"][1]
    quarter_keys = TABLES["fundamentals_quarterly"][1]
    existing_annual = set()
    existing_quarters = set()
    current_symbols = set()
    if resume:
        with fstore.connect(write=False) as fconn:
            if fconn is not None:
                tables = {row[0] for row in fconn.execute("SHOW TABLES").fetchall()}
                if "fundamentals_annual" in tables:
                    existing_annual = {tuple(map(str, row)) for row in fconn.execute(
                        f"SELECT {','.join(annual_keys)} FROM fundamentals_annual WHERE market='CN'"
                    ).fetchall()}
                    if report_period.endswith("-12-31"):
                        current_symbols.update(row[0] for row in fconn.execute(
                            "SELECT DISTINCT symbol FROM fundamentals_annual WHERE market='CN' AND fiscal_year_end=?",
                            [report_period]
                        ).fetchall())
                if "fundamentals_quarterly" in tables:
                    existing_quarters = {tuple(map(str, row)) for row in fconn.execute(
                        f"SELECT {','.join(quarter_keys)} FROM fundamentals_quarterly WHERE market='CN'"
                    ).fetchall()}
                    current_symbols.update(row[0] for row in fconn.execute(
                        """SELECT DISTINCT symbol FROM fundamentals_quarterly WHERE market='CN'
                           AND report_date=? AND notice_date<=?
                           AND period_type IN ('Q1','H1','9M','Q2','Q3','Q4')""", [report_period,today]
                    ).fetchall())

    def new_disclosures(rows, fields, seen):
        result = []
        for row in rows:
            key = tuple(str(row[name]) for name in fields)
            if key not in seen:
                result.append(row)
                seen.add(key)
        return result

    client = SourceClient()
    synced = 0
    skipped = 0
    unchanged = 0
    pending_period = 0
    failed = 0
    q_written = 0
    a_written = 0
    pending_annual: list[dict[str, Any]] = []
    pending_quarterly: list[dict[str, Any]] = []
    total = len(target_symbols)

    def flush_batch() -> None:
        nonlocal q_written, a_written
        if not pending_annual and not pending_quarterly:
            return
        fstore.write({"fundamentals_annual": pending_annual, "fundamentals_quarterly": pending_quarterly})
        a_written += len(pending_annual)
        q_written += len(pending_quarterly)
        pending_annual.clear()
        pending_quarterly.clear()

    for idx, sym in enumerate(target_symbols):
        pct = round((idx / max(1, total)) * 96.0, 1)
        if resume and sym in current_symbols:
            skipped += 1
            if idx % 20 == 0:
                emit_progress(pct, f"断点跳过已有季报 ({idx + 1}/{total})：已同步 {synced} / 跳过 {skipped}")
            continue

        emit_progress(pct, f"同步财报季报 {sym} ({idx + 1}/{total})...")
        try:
            indicators = eastmoney_rows(client, sym, MAIN, limit=24)
            annual_rows, quarterly_rows = cn_periods(sym, indicators, [], [], [])
            if annual_rows or quarterly_rows:
                if not any(str(row["report_date"]) == report_period and str(row["notice_date"]) <= today.isoformat()
                           for row in quarterly_rows) and not any(str(row["fiscal_year_end"]) == report_period for row in annual_rows):
                    pending_period += 1
                annual_rows = new_disclosures(annual_rows, annual_keys, existing_annual)
                quarterly_rows = new_disclosures(quarterly_rows, quarter_keys, existing_quarters)
                pending_annual.extend(annual_rows)
                pending_quarterly.extend(quarterly_rows)
                if annual_rows or quarterly_rows:
                    synced += 1
                else:
                    unchanged += 1
            else:
                failed += 1
        except Exception as exc:
            failed += 1
            emit_log("warn", f"财报同步失败 {sym}: {exc}")

        if len(pending_quarterly) >= 120 or len(pending_annual) >= 60:
            flush_batch()

    flush_batch()
    if failed and not (synced or unchanged):
        emit_error(f"本轮财报下载全部失败（失败 {failed} 只，已有最新报告 {skipped} 只，写入 0 条）。")
        return 1
    emit_progress(100, f"财报同步结束，入库 {q_written + a_written} 条，失败 {failed} 只")
    emit_done(
        {
            "summary": {
                "universe": universe,
                "totalTarget": total,
                "synced": synced,
                "skipped": skipped,
                "unchanged": unchanged,
                "pendingPeriod": pending_period,
                "reportPeriod": report_period,
                "failed": failed,
                "quarterlyRowsWritten": q_written,
                "annualRowsWritten": a_written,
            }
        }
    )
    return 0


def cmd_snapshot(args):
    from .storage import snapshot_store as cas
    from .core import iteration_ledger as ledger
    from .core.lookahead_verifier import verify_lookahead, run_5k_15m_perf_benchmark
    from .core.cost_sensitivity import run_cost_sensitivity
    try:
        if args.cmd == "validate-family-scope":
            from .core.factor_engine import resolve_and_validate_universe_scope
            request = json.load(sys.stdin) if args.spec == "-" else json.loads(Path(args.spec).read_text(encoding="utf-8-sig"))
            if args.normalize_only:
                symbols = ledger.normalize_scope_symbols(request["symbols"], request["market"])
                if not symbols:
                    raise ledger.scope_mismatch("登记标的列表不能为空")
                value = dict(ok=True, **ledger.symbol_scope(symbols, "explicit"))
            else:
                value = dict(ok=True, **resolve_and_validate_universe_scope(args.data_dir, **request))
        elif args.cmd == "iteration-ledger":
            if args.operation == "validate-window":
                value = ledger.validate_dev_window(args.start_date, args.end_date, args.holdout_start_date)
            else:
                filtered, metadata = ledger.strip_holdout_crossing_labels(args.dates.split(","), args.holdout_start_date,
                    args.forward_days, calendar_dates=args.calendar_dates.split(",") if args.calendar_dates else None)
                value = dict(ok=True, filtered=filtered, metadata=metadata)
        else:
            run = Path(args.run_dir) if getattr(args, "run_dir", None) else None
            data = getattr(args, "data_dir", None)
            data = cas.resolve_run_data_dir(run, data) if run else Path(data or "quant_data")
            runs = Path(getattr(args, "runs_dir", None) or (run.parent if run else data / "runs"))
            frozen = {key: value for key, value in (("specDigest", getattr(args, "frozen_spec_digest", None)),
                      ("strategyDigest", getattr(args, "frozen_strategy_digest", None)),
                      ("paramsDigest", getattr(args, "frozen_params_digest", None)),
                      ("dataDigest", getattr(args, "frozen_data_digest", None))) if value is not None}
            if args.cmd == "backtest-check-drift":
                value = cas.check_drift(run,data)
            elif args.cmd == "backtest-compare":
                value = (cas.replay_original(run, data, frozen_digests=frozen) if args.mode == "replay_original"
                         else cas.compare_current(run, data, frozen_digests=frozen))
                if args.summary:
                    value = cas.comparison_summary(value)
            elif args.cmd == "backtest-promote":
                value = cas.promote_comparison(run,args.cmp_id,runs,data)
            elif args.cmd == "snapshot-stats":
                value = cas.get_snapshot_pool_stats(data,runs)
            elif args.cmd == "snapshot-gc":
                value = cas.gc_snapshot_pool(data,runs,dry_run=args.dry_run)
            elif args.cmd == "verify-lookahead":
                value = verify_lookahead(run,data,args.seed,args.cutoffs.split(",") if args.cutoffs else None, frozen_digests=frozen)
            elif args.cmd == "backtest-cost-sensitivity":
                value = run_cost_sensitivity(
                    run,
                    data,
                    fee_multipliers=args.fee_multipliers,
                    slippage_bps_list=args.slippage_bps,
                    frozen_digests=frozen,
                )
            else:
                value = run_5k_15m_perf_benchmark(data)
        return _print_json(value)
    except cas.HoldoutCompareForbiddenError as exc:
        _print_json(dict(ok=False, error=str(exc), code=exc.code, statusCode=exc.status_code))
        return 1
    except cas.SnapshotIntegrityError:
        raise
    except ledger.LedgerError as exc:
        _print_json(dict(ok=False, error=str(exc), code=exc.code, statusCode=exc.status,
                         outOfUniverseSymbols=getattr(exc, "outOfUniverseSymbols", [])))
        return 1
    except (FileNotFoundError, ValueError) as exc:
        _print_json(dict(ok=False, error=str(exc), code=getattr(exc, "code",
                    "ARCHIVE_NOT_FOUND" if isinstance(exc, FileNotFoundError) else "INVALID_REQUEST"),
                    statusCode=getattr(exc, "status", 404 if isinstance(exc, FileNotFoundError) else 400)))
        return 1


def main(argv: list[str] | None = None) -> int:
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8")
        except Exception:
            pass

    parser = argparse.ArgumentParser(prog="quant_engine", description="Multi-Market DuckDB & Backtest CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    for name in ("backtest-check-drift","backtest-compare","backtest-promote","backtest-cost-sensitivity","snapshot-stats",
                 "snapshot-gc","verify-lookahead","benchmark-5k-15m","iteration-ledger","validate-family-scope"):
        p = sub.add_parser(name)
        p.set_defaults(func=cmd_snapshot)
        if name == "iteration-ledger":
            operations = p.add_subparsers(dest="operation", required=True)
            validate = operations.add_parser("validate-window")
            for arg in ("start-date","end-date","holdout-start-date"):
                validate.add_argument("--" + arg, required=True)
            strip = operations.add_parser("strip-horizon")
            strip.add_argument("--dates", required=True)
            strip.add_argument("--holdout-start-date", required=True)
            strip.add_argument("--forward-days", type=int, required=True)
            strip.add_argument("--calendar-dates")
            continue
        p.add_argument("--data-dir", required=name in ("benchmark-5k-15m", "validate-family-scope"))
        if name == "validate-family-scope":
            p.add_argument("--spec", default="-")
            p.add_argument("--normalize-only", action="store_true")
        if name.startswith("backtest-") or name == "verify-lookahead":
            p.add_argument("--run-dir", required=True)
        if name in ("backtest-promote","snapshot-stats","snapshot-gc","backtest-compare"):
            p.add_argument("--runs-dir", required=name == "backtest-promote")
        if name == "backtest-promote":
            p.add_argument("--cmp-id", required=True)
        if name == "backtest-compare":
            p.add_argument("--summary", action="store_true")
            p.add_argument("--mode", choices=("replay_original","compare_current"), required=True)
        if name == "snapshot-gc":
            p.add_argument("--dry-run", action="store_true")
        if name in ("verify-lookahead", "backtest-compare", "backtest-cost-sensitivity"):
            p.add_argument("--frozen-spec-digest")
            p.add_argument("--frozen-strategy-digest")
            p.add_argument("--frozen-params-digest")
            p.add_argument("--frozen-data-digest")
        if name == "backtest-cost-sensitivity":
            p.add_argument("--fee-multipliers")
            p.add_argument("--slippage-bps")
        if name == "verify-lookahead":
            p.add_argument("--seed", type=int, default=42)
            p.add_argument("--cutoffs")

    def run_phase3(args):
        from .phase3_cli import run
        return run(args)

    intel = sub.add_parser("phase3-intel")
    intel.add_argument("operation", choices=("qa", "ticks", "company-intel", "resolve-symbol", "search-symbols", "resolve-universe"))
    intel.add_argument("--data-dir", required=True)
    intel.set_defaults(func=run_phase3)

    def run_phase2(args):
        from .phase2_cli import run
        return run(args)

    for command in ("factor-orthogonality","factor-pilot","frozen-ledger"):
        parser2 = sub.add_parser(command)
        if command == "frozen-ledger":
            parser2.add_argument(
                "operation",
                choices=(
                    "freeze",
                    "list",
                    "get",
                    "backfill",
                    "anomalies",
                    "freeze-three-channel",
                    "veto-audit",
                    "backfill-horizons",
                ),
            )
        parser2.add_argument("--data-dir", required=True)
        parser2.add_argument("--state-dir")
        parser2.set_defaults(func=run_phase2)

    add_validator_arguments(sub.add_parser("validate-strategy"))

    p_doc = sub.add_parser("doctor")
    p_doc.add_argument("--data-dir", default=os.path.join(os.getcwd(), "quant_data"))
    p_doc.set_defaults(func=cmd_doctor)

    p_sum = sub.add_parser("summary")
    p_sum.add_argument("--data-dir", required=True)
    p_sum.set_defaults(func=cmd_summary)

    p_coverage = sub.add_parser("universe-coverage")
    p_coverage.add_argument("--data-dir", required=True)
    p_coverage.add_argument("--date", type=date.fromisoformat)
    p_coverage.set_defaults(func=cmd_universe_coverage)

    audit = sub.add_parser("rq-volume-audit", help="只读检查已核定的 RQ 202611 股票包")
    audit.add_argument("--package", required=True, help="含 stocks.h5 与 trading_dates.npy 的目录")
    audit.add_argument("--symbol", help="证券代码，例如 300114.SZ；省略则只输出全包统计")
    audit.add_argument("--start")
    audit.add_argument("--end")
    audit.add_argument("--use", choices=["price", "positive-volume", "liquidity"])
    audit.add_argument("--lookback", type=int, help="含当日的回看交易日数，默认 65")
    audit.set_defaults(func=cmd_rq_volume_audit)

    p_bars = sub.add_parser("bars")
    p_bars.add_argument("--data-dir", required=True)
    p_bars.add_argument("--symbol", required=True)
    p_bars.add_argument("--market", default=None)
    p_bars.add_argument("--start", default=None)
    p_bars.add_argument("--end", default=None)
    p_bars.add_argument("--freq", default="1d")
    p_bars.set_defaults(func=cmd_bars)

    p_sync = sub.add_parser("sync")
    p_sync.add_argument("--data-dir", required=True)
    p_sync.add_argument("--symbols", required=True)
    p_sync.add_argument("--market", default=None)
    p_sync.add_argument("--start", default=None)
    p_sync.add_argument("--end", default=None)
    p_sync.add_argument("--freq", default="1d")
    p_sync.add_argument("--source", default="auto")
    p_sync.add_argument("--force", action="store_true")
    p_sync.add_argument("--repair", action="store_true", help="Verify target sessions against stored bars before completing")
    p_sync.add_argument("--config-json", default=None)
    p_sync.set_defaults(func=cmd_sync)

    p_csv = sub.add_parser("import-csv")
    p_csv.add_argument("--data-dir", required=True)
    p_csv.add_argument("--file", required=True)
    p_csv.add_argument("--symbol", required=True)
    p_csv.add_argument("--market", default=None)
    p_csv.add_argument("--freq", default="1d")
    p_csv.add_argument("--col-map", default=None)
    p_csv.add_argument("--volume-multiplier", default="1.0")
    p_csv.add_argument("--name", default=None)
    p_csv.set_defaults(func=cmd_import_csv)

    p_bt = sub.add_parser("backtest")
    p_bt.add_argument("--spec", required=True)
    p_bt.add_argument("--out", required=True)
    p_bt.set_defaults(func=cmd_backtest)

    p_members = sub.add_parser("import-constituents", help="按完整 CSV 原子替换一个指数的历史成分区间")
    p_members.add_argument("--data-dir", required=True)
    p_members.add_argument("--universe", required=True)
    p_members.add_argument("--file", required=True, help="UTF-8 CSV: symbol,valid_from,valid_to (退出日不含)")
    p_members.add_argument("--source", required=True, help="原始资料名称、版本或链接")
    p_members.set_defaults(func=cmd_import_constituents)

    p_universe = sub.add_parser("sync-universe")
    p_universe.add_argument("--data-dir", required=True)
    p_universe.add_argument("--universe", required=True)
    p_universe.add_argument("--start", required=True)
    p_universe.add_argument("--end", required=True)
    p_universe.add_argument("--batch-size", type=int, default=50)
    p_universe.add_argument("--max-symbols", type=int)
    p_universe.add_argument("--resume", action=argparse.BooleanOptionalAction, default=True)
    p_universe.add_argument("--force", action="store_true")
    p_universe.add_argument("--live-refresh", action="store_true")
    p_universe.add_argument("--snapshot-date", dest="snapshot_date", default=None)
    p_universe.set_defaults(func=cmd_sync_universe)

    for command, handler in (("screen", cmd_screen), ("factor-ic", cmd_factor_ic)):
        p_analysis = sub.add_parser(command)
        p_analysis.add_argument("--data-dir", required=True)
        p_analysis.add_argument("--spec", required=True)
        p_analysis.set_defaults(func=handler)

    p_walk = sub.add_parser("walk-forward")
    p_walk.add_argument("--spec", required=True)
    p_walk.add_argument("--out", required=True)
    p_walk.set_defaults(func=cmd_walk_forward)

    p_bench = sub.add_parser("benchmark-accel")
    p_bench.add_argument("--days", type=int, default=1000)
    p_bench.add_argument("--stocks", type=int, default=1000)
    p_bench.set_defaults(func=cmd_benchmark_accel)

    p_ks = sub.add_parser("kronos-status")
    p_ks.add_argument("--data-dir", required=True)
    p_ks.set_defaults(func=cmd_kronos_status)

    p_kp = sub.add_parser("kronos-predict")
    p_kp.add_argument("--data-dir", required=True)
    p_kp.add_argument("--symbols", required=True)
    p_kp.add_argument("--market", default="CN")
    p_kp.add_argument("--model", default="kronos-mini")
    p_kp.add_argument("--lookback", type=int, default=90)
    p_kp.add_argument("--pred-len", type=int, default=5)
    p_kp.add_argument("--as-of-date")
    p_kp.add_argument("--download", action="store_true")
    p_kp.add_argument("--stochastic", action="store_true")
    p_kp.set_defaults(func=cmd_kronos_predict)

    p_wd = sub.add_parser("worker-daemon")
    p_wd.add_argument("--http", action="store_true", help="Enable local loopback HTTP/1.1 keep-alive RPC server")
    p_wd.add_argument("--no-http", action="store_true", help="Disable HTTP server (NDJSON stdin/stdout only)")
    p_wd.add_argument("--host", default="127.0.0.1")
    p_wd.add_argument("--port", type=int, default=0)
    p_wd.add_argument("--read-slots", type=int, default=None)
    p_wd.set_defaults(func=cmd_worker_daemon)

    sub.add_parser("templates").set_defaults(func=cmd_templates)

    p_bt_temp = sub.add_parser("breadth-temperature")
    p_bt_temp.add_argument("--pool", default=None)
    p_bt_temp.add_argument("--pools", default=None, help="Comma-separated pool IDs for single-pass batch mode")
    p_bt_temp.add_argument("--market", default=None, help="Market code (CN/HK/US) for single-pass batch mode")
    p_bt_temp.add_argument("--days", type=int, default=250)
    p_bt_temp.add_argument("--data-dir", default=None)
    p_bt_temp.add_argument("--as-of", dest="as_of", default=None)
    p_bt_temp.set_defaults(func=cmd_breadth_temperature)

    p_sync_iv = sub.add_parser("sync-market-iv")
    p_sync_iv.add_argument("--data-dir", default=os.path.join(os.getcwd(), "quant_data"))
    p_sync_iv.add_argument("--markets", default="CN,HK,US")
    p_sync_iv.add_argument("--min-date", default="2015-01-01")
    p_sync_iv.set_defaults(func=cmd_sync_market_iv)

    p_sync_rosters = sub.add_parser("sync-index-rosters")
    p_sync_rosters.add_argument("--data-dir", default=os.path.join(os.getcwd(), "quant_data"))
    p_sync_rosters.add_argument("--universes", default="cn_sh,cn_cyb,cn_kc50,cn_zz1000")
    p_sync_rosters.add_argument("--live-refresh", action=argparse.BooleanOptionalAction, default=True)
    p_sync_rosters.add_argument("--snapshot-date", dest="snapshot_date", default=None)
    p_sync_rosters.set_defaults(func=cmd_sync_index_rosters)

    p_sync_all = sub.add_parser("sync-cn-all")
    p_sync_all.add_argument("--data-dir", default=os.path.join(os.getcwd(), "quant_data"))
    p_sync_all.add_argument("--start", default="2023-01-01")
    p_sync_all.add_argument("--end", default=None)
    p_sync_all.add_argument("--workers", type=int, default=6)
    p_sync_all.add_argument("--commit-chunk", type=int, default=300)
    p_sync_all.add_argument("--skip-zz1000", action="store_true")
    p_sync_all.add_argument("--force", action="store_true")
    p_sync_all.set_defaults(func=cmd_sync_cn_all)

    p_stress = sub.add_parser("market-stress")
    p_stress.add_argument("--market", default="CN")
    p_stress.add_argument("--days", type=int, default=400)
    p_stress.add_argument("--data-dir", default=None)
    p_stress.add_argument("--as-of", dest="as_of", default=None)
    p_stress.set_defaults(func=cmd_market_stress)

    p_f_sync = sub.add_parser("sync-fundamentals")
    p_f_sync.add_argument("--data-dir", required=True)
    p_f_sync.add_argument("--universe", default="stored_cn")
    p_f_sync.add_argument("--max-symbols", type=int, default=None)
    p_f_sync.add_argument("--resume", action=argparse.BooleanOptionalAction, default=True)
    p_f_sync.add_argument("--force", action="store_true")
    p_f_sync.set_defaults(func=cmd_sync_fundamentals)

    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except Exception as exc:
        if getattr(exc, "code", None) in ("SNAPSHOT_INTEGRITY_MISMATCH", "SPEC_INTEGRITY_MISMATCH"):
            _print_json(dict(ok=False, status="integrity_failed", statusCode=409, code=exc.code,
                             error=str(exc), detail=exc.as_dict()))
        elif getattr(exc, "code", None) == "QUOTA_SYMBOLS_EXCEEDED":
            _print_json(dict(ok=False, code=exc.code, statusCode=exc.status, actualCount=exc.actualCount,
                             maxSymbolsQuota=exc.maxSymbolsQuota, error=str(exc)))
        elif getattr(exc, "code", None) == "FAMILY_SCOPE_MISMATCH":
            _print_json(dict(ok=False, error=str(exc), code=exc.code, statusCode=409,
                             outOfUniverseSymbols=getattr(exc, "outOfUniverseSymbols", [])))
        elif getattr(exc, "code", None) in ("HOLDOUT_WINDOW_OVERLAP", "INVALID_DATE_WINDOW", "FAMILY_NOT_FOUND",
                                            "HOLDOUT_UNSEAL_BACKTEST_ONLY", "HOLDOUT_ALREADY_UNSEALED",
                                            "HOLDOUT_ALREADY_RESERVED", "ITERATION_STOPPED"):
            _print_json(dict(ok=False, error=str(exc), code=exc.code, statusCode=getattr(exc, "status", 400)))
        else:
            emit_error(str(exc))
        return 1


if __name__ == "__main__":
    sys.exit(main())
