import json
import multiprocessing
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import duckdb
import numpy as np
import pandas as pd
import pytest

from quant_engine.core.engine import run_backtest_from_spec_file
from quant_engine.storage import snapshot_store as cas
from quant_engine.storage.duckdb_store import DuckDBStore

SYMBOL = "600001.SH"
SIMPLE = """def on_bar(ctx, dt):
    if len(ctx.history(ctx.symbols[0], 2)) == 2:
        ctx.order_shares(ctx.symbols[0], 100)
"""


def archive(data, code=SIMPLE, *, runs_dir=None, **overrides):
    market = data / "duckdb" / "market.duckdb"
    if not market.exists():
        with DuckDBStore(data) as store:
            store.conn.execute("""INSERT INTO bars_daily (symbol,market,trade_date,open,high,low,close,volume,amount,source)
                SELECT symbol,'CN','2024-01-01'::DATE+i::INTEGER,10+i,11+i,9+i,10+i,100000,1000000,'fixture'
                FROM unnest(['600001.SH','600002.SH']) sy(symbol),range(12) d(i)""")
            store.upsert_universe_members([{"symbol": SYMBOL, "market": "CN"}], "cn_hs300")
    spec = dict(dataDir=str(data),symbols=[SYMBOL],benchmark="000300.SH",market="CN",startDate="2024-01-01",
                endDate="2024-01-12",code=code,adjust="none",matchMode="close",runId="bt_fixture")
    spec.update(overrides)
    path = data / (spec["runId"] + "_input.json")
    path.write_text(json.dumps(spec),encoding="utf8")
    run = (runs_dir or data / "runs") / spec["runId"]
    assert run_backtest_from_spec_file(str(path),str(run)) == 0
    return run


def trusted_digests(run):
    manifest = cas.read(run / "data_manifest.json")
    return {key: manifest[key] for key in ("specDigest", "strategyDigest", "paramsDigest", "dataDigest")}


@pytest.mark.parametrize("panel,requested,members,outside", [
    (False, [SYMBOL], [], []),
    (False, ["600999.SH"], [SYMBOL], ["600999.SH"]),
    (True, ["600999.SH"], [SYMBOL], ["600999.SH"]),
])
def test_engines_validate_real_family_constituents(tmp_path, panel, requested, members, outside):
    from quant_engine.core.iteration_ledger import LedgerError
    archive(tmp_path)
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("DELETE FROM universe_members")
        if members:
            store.upsert_universe_members([{"symbol": s, "market": "CN"} for s in members], "cn_hs300")
    with pytest.raises(LedgerError) as error:
        archive(tmp_path, runId="rejected", strategyFamilyId="fam", isFinalHoldoutUnseal=True,
                universeMode="panel_quant" if panel else "explicit", universeId="hs300", symbols=requested)
    assert error.value.code == "FAMILY_SCOPE_MISMATCH" and error.value.status == 409
    assert error.value.outOfUniverseSymbols == outside
    assert not (tmp_path / "runs" / "rejected" / "data_manifest.json").exists()


@pytest.mark.parametrize("panel,symbols", [(True, []), (True, ["sh600001"]), (False, ["sh600001"]), (False, [])])
def test_named_scope_archives_real_symbols_and_replays(tmp_path, panel, symbols):
    import hashlib
    archive(tmp_path)
    with DuckDBStore(tmp_path) as store:
        store.upsert_universe_members([{"symbol": "600002.SH", "market": "CN"}], "cn_hs300")
    run = archive(tmp_path, runId="bound", strategyFamilyId="fam", isFinalHoldoutUnseal=True,
                  universeMode="panel_quant" if panel else "explicit", universeId="hs300", symbols=symbols)
    expected = [SYMBOL] if symbols else [SYMBOL, "600002.SH"]
    expected_mode = "subset_override" if symbols else "static_members"
    sha = "sha256:" + hashlib.sha256(json.dumps(expected, separators=(",", ":")).encode()).hexdigest()
    for record in (cas.read(run/"spec.json"), cas.read(run/"data_manifest.json")["scope"], cas.read(run/"result.json")["meta"]):
        assert record["actualSymbols"] == expected and record["actualSymbolsDigest"] == sha
        assert record["universeResolutionMode"] == expected_mode
    (tmp_path/"duckdb").rename(tmp_path/"offline")
    assert cas.replay_original(run)["exactMatch"]


@pytest.mark.parametrize("patch", [{"params":{"period":999}}, {"code":"def on_bar(ctx,dt): pass"}])
def test_frozen_spec_drift_rejected_before_replay(tmp_path, monkeypatch, patch):
    import subprocess
    import sys
    run = archive(tmp_path, isFinalHoldoutUnseal=True, strategyFamilyId="fam")
    ledger = trusted_digests(run)
    original = cas.read(run/"spec.json")
    (run/"spec.json").write_bytes(cas.encoded(dict(original, **patch)))
    monkeypatch.setattr(cas, "execute", lambda *a, **kw: pytest.fail("executed changed code"))
    with pytest.raises(cas.SpecIntegrityError) as caught:
        cas.replay_original(run, frozen_digests=ledger)
    assert caught.value.code == "SPEC_INTEGRITY_MISMATCH"
    proc = subprocess.run([sys.executable, "-m", "quant_engine", "backtest-compare", "--mode", "replay_original",
                           "--run-dir", str(run)], cwd=Path(__file__).resolve().parents[1], capture_output=True, encoding="utf8")
    error = json.loads(proc.stdout)
    assert proc.returncode and (error["code"], error["statusCode"]) == (caught.value.code, 409)
    assert not (run/"comparisons").exists()


def test_versioned_logical_hash():
    dates = ["2024-01-02T00:00:00+08:00","2024-01-01T00:00:00+08:00"]
    a = pd.DataFrame(dict(bar_time=dates,value=[-0.,1.],nothing=[np.nan,pd.NaT],symbol=["A","A"]))
    b = pd.DataFrame(dict(symbol=["A","A"],nothing=[None,pd.NA],value=[1,0],
                          bar_time=pd.to_datetime(dates,utc=True)[::-1]))
    assert cas.logical_hash(a) == cas.logical_hash(b)
    b.loc[0,"value"] = 2
    assert cas.logical_hash(a) != cas.logical_hash(b)


def test_used_unused_drift_replay_compare_promote(tmp_path,monkeypatch):
    run = archive(tmp_path)
    initial = cas.read(run/"data_manifest.json")
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("UPDATE bars_daily SET close=998 WHERE symbol='600002.SH'")
    drift = cas.check_drift(run,tmp_path)
    assert drift["status"]=="input_consistent" and drift["currentDataDigest"]==initial["dataDigest"]
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("UPDATE bars_daily SET close=16.25 WHERE symbol=? AND trade_date='2024-01-07'",[SYMBOL])
    drift = cas.check_drift(run,tmp_path)
    assert (drift["changedSymbols"], drift["changedTables"],drift["changedSliceCount"]) == ([SYMBOL],["bars_daily"],1)
    with monkeypatch.context() as mock:
        mock.setattr(DuckDBStore,"__init__",lambda *a,**k: pytest.fail("Opened live database"))
        result = cas.replay_original(run,tmp_path)
        assert result["exactMatch"] and result["maxFillPriceDiff"]==result["maxCashDiff"]==result["maxEquityDiff"]==0
    c = cas.compare_current(run,tmp_path)
    assert c["dataDiff"]["fieldChanges"] == [dict(table="bars_daily",symbol=SYMBOL,date="2024-01-07",field="close",
                oldValue=16.,newValue=16.25,deltaPct=1.5625)]
    assert c["firstDivergentDate"]=="2024-01-07" and c["tradeDiff"]["modified"] and any(p["delta"] for p in c["equityDiff"])
    assert cas.gc_snapshot_pool(tmp_path,run.parent)["deletedCount"]==0
    promoted = run.parent/cas.promote_comparison(run,c["comparisonId"],run.parent,tmp_path)["runId"]
    assert cas.read(promoted/"result.json")["meta"]["derivedFromRunId"]==initial["runId"]
    assert cas.replay_original(promoted,tmp_path)["exactMatch"]
    assert {p.name for p in promoted.iterdir()} >= {"spec.json","result.json","equity.csv","trades.csv","data_manifest.json"}


def test_legacy_and_store_bounds(tmp_path):
    assert cas.check_drift(tmp_path/"absent",tmp_path)["status"]=="legacy_no_manifest"
    assert cas.get_snapshot_pool_stats(tmp_path,tmp_path/"runs")["blobCount"]==0
    assert not list(tmp_path.iterdir())
    run = archive(tmp_path)
    with cas.SnapshotDataStore(tmp_path,run/"data_manifest.json") as store:
        for query in (lambda:store.query_daily_bars(["UNKNOWN"]),lambda:store.query_minute_bars([SYMBOL],"15m"),
                      lambda:store.query_daily_bars([SYMBOL],end_date="2024-02-01"),
                      lambda:store.query_trade_calendar("US","2024-01-01","2024-01-04")):
            with pytest.raises(cas.UncoveredDependencyError):
                query()
    absent = tmp_path/"missing"
    assert cas.check_drift(run,absent)["status"]=="missing_database" and not absent.exists()


def test_bucket_symbol_hash_and_field_diff(tmp_path):
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("""INSERT INTO bars_minute(symbol,market,freq,bar_time,close)
            SELECT (600000+i)::VARCHAR||'.SH','CN','15m','2024-01-01 10:00:00',10 FROM range(250) t(i)""")
        syms = [f"{s}.SH" for s in range(600000,600249)]
        scope = cas.make_scope({"freq":"15m"},syms,"","","2024-01-01","2024-01-01","2024-01-02",{"15m":syms})
        lease = cas.Lease(tmp_path)
        try:
            m = cas.build_manifest(store.conn,{},scope,"panel_quant","b",lease)
            assert len(m["slices"])<=32 and sum(len(r["symbolDigests"]) for r in m["slices"])==249
            store.conn.execute("UPDATE bars_minute SET close=11 WHERE symbol IN ('600001.SH','600249.SH')")
            new = cas.build_manifest(store.conn,{},scope,"panel_quant","b",lease)
            diff = cas.row_changes(tmp_path,m,new)
            assert diff["changedSymbols"]==[SYMBOL] and diff["totalChanges"]==1
        finally:
            lease.close()


def _publish(data,ready,proceed):
    data=Path(data)
    run=data/"runs"/"bt_inflight"
    m=cas.read(data/"runs"/"bt_fixture"/"data_manifest.json")
    lease=cas.Lease(data)
    with DuckDBStore(data,read_only=True) as store:
        m=cas.build_manifest(store.conn,{},m["scope"],m["engineType"],"bt_inflight",lease)
    ready.set()
    assert proceed.wait(45)
    lease.publish(run/"data_manifest.json",m,run.parent)
    lease.close()


@pytest.mark.parametrize("process",[True,False])
def test_gc_serializes_publication(tmp_path, process):
    run=archive(tmp_path)
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("UPDATE bars_daily SET close=close+1 WHERE symbol=?",[SYMBOL])
    ctx=multiprocessing.get_context("spawn")
    ready,proceed=ctx.Event(),ctx.Event()
    with ThreadPoolExecutor(3) as pool:
        if process:
            worker=ctx.Process(target=_publish,args=(tmp_path,ready,proceed))
            worker.start()
        else:
            task=pool.submit(_publish,tmp_path,ready,proceed)
        try:
            assert ready.wait(45)
            assert cas.gc_snapshot_pool(tmp_path,run.parent)["deletedCount"]==0
            futures=[pool.submit(cas.gc_snapshot_pool,tmp_path,run.parent) for _ in range(2)]
            proceed.set()
            assert all(f.result()["deletedCount"]==0 for f in futures)
        finally:
            proceed.set()
            if process:
                worker.join(45)
                assert worker.exitcode==0
            else:
                task.result()
    m=cas.read(run.parent/"bt_inflight"/"data_manifest.json")
    assert all(cas.blob_path(tmp_path/"snapshots",r).is_file() for r in m["slices"])


def test_lease_orphan_preview_and_folded_reference_after_parent_removal(tmp_path):
    run = archive(tmp_path)
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("UPDATE bars_daily SET close=13.5 WHERE symbol=? AND trade_date='2024-01-04'",[SYMBOL])
    c = cas.compare_current(run,tmp_path)
    root = tmp_path/"snapshots"
    orphan = {"sha256":"a"*64,"format":"parquet"}
    target = cas.blob_path(root,orphan)
    cas.atomic(target,b"orphan fixture")
    # Retire only the original official reference. The folded record owns both inputs.
    (run/"data_manifest.json").rename(run/"retired_manifest")
    dry = cas.gc_snapshot_pool(tmp_path,run.parent,dry_run=True)
    assert dry["orphanCount"]==1 and target.is_file()
    with ThreadPoolExecutor(2) as pool:
        gc = pool.submit(cas.gc_snapshot_pool,tmp_path,run.parent)
        promotion = pool.submit(cas.promote_comparison,run,c["comparisonId"],run.parent,tmp_path)
        assert gc.result()["deletedCount"]==1
        promoted = run.parent/promotion.result()["newRunId"]
    for manifest in (c["originalManifest"],c["currentManifest"]):
        assert all(cas.blob_path(root,s).is_file() for s in manifest["slices"])
    (run/"comparisons"/(c["comparisonId"]+".json")).rename(run/"retired_comparison")
    assert cas.gc_snapshot_pool(tmp_path,run.parent)["deletedCount"]==1
    assert cas.replay_original(promoted,tmp_path)["exactMatch"]


def test_json_normalization_and_missing_pit_coverage(tmp_path):
    from quant_engine.core.factor_engine import load_market_panel
    assert cas.logical_json_hash({"a":[pd.NaT,-0.0],"b":np.nan}) == cas.logical_json_hash({"b":pd.NA,"a":[None,0.0]})
    assert cas.logical_json_hash({"v":1}) == cas.logical_json_hash({"v":1.0})
    run=archive(tmp_path,universeMode="panel_quant")
    with cas.SnapshotDataStore(tmp_path,run/"data_manifest.json") as store:
        with pytest.raises(cas.UncoveredDependencyError,match="PIT"):
            load_market_panel(tmp_path,cas.read(run/"spec.json"),snapshot_store=store,include_pit=True)

def tampered_archive(data, target):
    import gzip
    run = archive(data)
    with DuckDBStore(data) as store:
        store.upsert_calendar("CN", [f"2024-01-{i:02d}" for i in range(1, 13)])
    archive(data)
    manifest = cas.read(run / "data_manifest.json")
    if target == "manifest":
        manifest["dataDigest"] = "sha256:" + "0"*64
        (run / "data_manifest.json").write_text(json.dumps(manifest), encoding="utf8")
    else:
        item = next(r for r in manifest["slices"] if r["kind"] == target)
        blob = cas.blob_path(data / "snapshots", item)
        if target == "bars_daily":
            with duckdb.connect(":memory:") as conn:
                conn.execute("CREATE TABLE changed AS SELECT * FROM read_parquet(?)", [str(blob)])
                conn.execute("UPDATE changed SET close=close+1 WHERE trade_date='2024-01-07'")
                conn.execute("COPY changed TO ? (FORMAT PARQUET, COMPRESSION ZSTD)", [str(blob)])
        else:
            rows = json.loads(gzip.decompress(blob.read_bytes()))
            rows[0]["market"] = "US"
            blob.write_bytes(gzip.compress(cas.encoded(rows), mtime=0))
    return run


@pytest.mark.parametrize("target", ["bars_daily", "trade_calendar", "manifest"])
def test_replay_and_compare_reject_readable_replacements(tmp_path, target):
    run = tampered_archive(tmp_path, target)
    for operation in (cas.replay_original, cas.compare_current):
        with pytest.raises(cas.SnapshotIntegrityError) as caught:
            operation(run)
        detail = caught.value.as_dict()
        assert detail["kind"] == target and detail["actualSha256"] != detail["expectedSha256"]
    assert not (run / "comparisons").exists()


def test_archive_and_cas_roots_are_independent(tmp_path):
    from quant_engine.core.lookahead_verifier import verify_lookahead
    source, other = tmp_path / "A", tmp_path / "B"
    run = archive(source, runs_dir=other / "runs")
    assert cas.read(run / "data_manifest.json")["sourceDataDir"] == str(source.resolve())
    assert cas.read(run / "spec.json")["dataDir"] == cas.read(run / "result.json")["meta"]["dataDir"] == str(source.resolve())
    with DuckDBStore(other) as store:
        store.conn.execute("INSERT INTO bars_daily(symbol,market,trade_date,close) VALUES (?, 'CN','2024-01-07',999)", [SYMBOL])
    assert cas.check_drift(run)["status"] == "input_consistent"
    assert cas.check_drift(run, other)["status"] == "input_changed"
    with DuckDBStore(source) as store:
        store.conn.execute("UPDATE bars_daily SET close=16.25 WHERE symbol=? AND trade_date='2024-01-07'", [SYMBOL])
    assert cas.check_drift(run)["status"] == "input_changed"
    assert cas.replay_original(run)["exactMatch"]
    assert verify_lookahead(run)["status"] == "clean_sampled"
    comp = cas.compare_current(run)
    assert comp["dataDiff"]["fieldChanges"][0]["newValue"] == 16.25
    promoted = run.parent / cas.promote_comparison(run, comp["comparisonId"], run.parent)["newRunId"]
    assert cas.read(promoted / "data_manifest.json")["sourceDataDir"] == str(source.resolve())
    assert cas.replay_original(promoted)["exactMatch"]
    assert cas.gc_snapshot_pool(source, source / "runs")["deletedCount"] == 0
    assert not (other / "snapshots").exists()


def test_legacy_root_resolution_precedence(tmp_path):
    run = tmp_path / "legacy" / "runs" / "bt"
    run.mkdir(parents=True)
    assert cas.resolve_run_data_dir(run) == run.parent.parent
    spec_root, manifest_root = tmp_path / "spec", tmp_path / "manifest"
    (run / "spec.json").write_bytes(cas.encoded({"dataDir": str(spec_root)}))
    assert cas.resolve_run_data_dir(run) == spec_root
    (run / "data_manifest.json").write_bytes(cas.encoded({"sourceDataDir": str(manifest_root)}))
    assert cas.resolve_run_data_dir(run, "") == manifest_root
    assert cas.resolve_run_data_dir(run, tmp_path) == tmp_path


def test_slice_metadata_and_schema_are_verified(tmp_path):
    run = archive(tmp_path)
    m = cas.read(run / "data_manifest.json")
    item = next(r for r in m["slices"] if r["kind"] == "bars_daily")
    item["rowCount"] += 1
    with pytest.raises(cas.SnapshotIntegrityError):
        cas.SnapshotDataStore(tmp_path, m)
    item["rowCount"] -= 1
    path = cas.blob_path(tmp_path / "snapshots", item)
    with duckdb.connect(":memory:") as conn:
        conn.execute("CREATE TABLE changed AS SELECT *, close AS extra FROM read_parquet(?)", [str(path)])
        conn.execute("COPY changed TO ? (FORMAT PARQUET)", [str(path)])
    with pytest.raises(cas.SnapshotIntegrityError):
        cas.load_verified_slice(tmp_path / "snapshots", item, m["schemas"]["bars_daily"])


def test_final_archive_allows_post_unseal_diagnostic_compare_and_blocks_promotion(tmp_path):
    import subprocess
    import sys
    from quant_engine.core.lookahead_verifier import verify_lookahead
    markers = dict(isFinalHoldoutUnseal=True, strategyFamilyId="fam_frozen", holdoutStartDate="2024-01-01")
    run = archive(tmp_path, **markers)
    for payload in (cas.read(run/"spec.json"), cas.read(run/"result.json")["meta"], cas.read(run/"data_manifest.json")["scope"]):
        assert markers.items() <= payload.items()
    diag = cas.compare_current(run)
    assert diag["postUnsealDiagnostic"] is True and "非首次独立样本外" in diag["diagnosticWarning"]
    proc = subprocess.run([sys.executable,"-m","quant_engine","backtest-compare","--mode","compare_current",
                           "--summary", "--run-dir",str(run)],cwd=Path(__file__).resolve().parents[1],capture_output=True,encoding="utf8")
    response = json.loads(proc.stdout.splitlines()[-1])
    assert proc.returncode == 0 and response["postUnsealDiagnostic"] is True
    (tmp_path / "duckdb").rename(tmp_path / "offline")
    frozen = cas.replay_original(run)
    assert frozen["exactMatch"] and verify_lookahead(run)["status"] == "clean_sampled"
    with pytest.raises(cas.HoldoutCompareForbiddenError):
        cas.promote_comparison(run, frozen["comparisonId"], run.parent)
    assert list(run.parent.iterdir()) == [run]


@pytest.mark.parametrize("markers", [
    ({"isFinalHoldoutUnseal": True},), ({"unsealReservationToken":"unseal_old"},),
    ({"endDate":"2024-01-08"},{"holdoutStartDate":"2024-01-08"}),
])
def test_legacy_final_archive_markers(markers):
    with pytest.raises(cas.HoldoutCompareForbiddenError):
        cas.assert_archive_not_final(*markers)
    cas.assert_archive_not_final({"isFinalHoldoutUnseal":False,"endDate":"2024-01-07","holdoutStartDate":"2024-01-08"})


@pytest.mark.parametrize("source", ["intervals", "snapshots"])
@pytest.mark.parametrize("direction", [1, -1])
def test_event_membership_blocks_only_opening_leg(tmp_path, source, direction):
    from quant_engine.core.lookahead_verifier import verify_lookahead
    archive(tmp_path)
    other = "600002.SH"
    with DuckDBStore(tmp_path) as db:
        if source == "intervals":
            db.replace_constituent_intervals("hs300", "CN", [
                (SYMBOL, "2024-01-01", None), (other, "2024-01-04", "2024-01-06")], "fixture")
        else:
            for day, members in [("01", [SYMBOL]), ("04", [SYMBOL, other]), ("06", [SYMBOL])]:
                db.conn.executemany("INSERT INTO universe_member_snapshots(universe_id,market,snapshot_date,symbol) "
                                   "VALUES ('hs300','CN',?,?)", [("2024-01-"+day, sym) for sym in members])
    code = f"""def on_bar(ctx,dt):
    sym = '{other}'
    assert (sym in ctx.symbols) == ('2024-01-04' <= dt < '2024-01-06')
    if sym not in ctx.symbols and ctx.position(sym) is None:
        assert ctx.history(sym, 1).empty and ctx.current_price(sym) is None
    if ctx.position(sym) is not None:
        assert not ctx.history(sym, 1).empty
    if dt[-2:] in ('03', '04', '06'):
        ctx.order_shares(sym, {100*direction})
    if dt[-2:] in ('07', '08'):
        ctx.order_shares(sym, {-200*direction})
"""
    run = archive(tmp_path, code, universeId="hs300", symbols=[], feeOverrides={"allowShort": True})
    result = cas.read(run / "result.json")
    assert [(t["date"], t["side"], t["shares"]) for t in result["trades"]] == [
        ("2024-01-04", "BUY" if direction == 1 else "SELL", 100),
        ("2024-01-07", "SELL" if direction == 1 else "BUY", 100)]
    assert [(r["date"], r["requestedShares"]) for r in result["rejects"] if "股票池成分" in r["reason"]] == [
        ("2024-01-03", 100), ("2024-01-06", 100), ("2024-01-07", 100), ("2024-01-08", 200)]
    (tmp_path / "duckdb").rename(tmp_path / "offline")
    assert cas.replay_original(run)["exactMatch"]
    assert verify_lookahead(run, cutoffs=["2024-01-03", "2024-01-05", "2024-01-08"])["status"] == "clean_sampled"


def test_next_open_membership_checks_signal_and_execution_dates(tmp_path):
    archive(tmp_path)
    with DuckDBStore(tmp_path) as db:
        db.replace_constituent_intervals("hs300", "CN", [
            (SYMBOL, "2024-01-01", None), ("600002.SH", "2024-01-04", "2024-01-06")], "fixture")
    run = archive(tmp_path, "def on_bar(ctx,dt):\n    ctx.order_shares('600002.SH', 100)",
                  universeId="hs300", symbols=[], matchMode="next_open")
    result = cas.read(run / "result.json")
    assert [(t["date"], t["shares"]) for t in result["trades"]] == [("2024-01-05", 100)]
    assert {"2024-01-04", "2024-01-06"} <= {r["date"] for r in result["rejects"] if "股票池成分" in r["reason"]}


@pytest.mark.parametrize("panel", [False, True])
def test_drift_resolves_current_named_pool(tmp_path, panel):
    archive(tmp_path)
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("DELETE FROM bars_daily WHERE symbol='600002.SH'")
    run = archive(tmp_path, universeId="hs300", symbols=[], universeMode="panel_quant" if panel else "explicit")
    assert cas.check_drift(run)["status"] == "input_consistent"
    def add_bars(db, symbol):
        db.conn.execute("INSERT INTO bars_daily SELECT * REPLACE (? AS symbol) FROM bars_daily WHERE symbol=?", [symbol, SYMBOL])
    with DuckDBStore(tmp_path) as db:
        add_bars(db, "600999.SH")
    assert cas.check_drift(run)["status"] == "input_consistent"
    with DuckDBStore(tmp_path) as db:
        add_bars(db, "600002.SH")
        db.upsert_universe_members([{"symbol": "600002.SH", "market": "CN"}], "cn_hs300")
    diff = cas.check_drift(run)
    assert diff["status"] == "input_changed"
    assert diff["changedSymbols"] == diff["addedSymbols"] == ["600002.SH"] and diff["removedSymbols"] == []
    assert {"bars_daily", "universe_members"} <= set(diff["changedTables"])
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("DELETE FROM universe_members")
    diff = cas.check_drift(run)
    assert diff["status"] == "input_changed"
    assert diff["changedSymbols"] == diff["removedSymbols"] == [SYMBOL] and diff["addedSymbols"] == []


@pytest.mark.parametrize("command", [["backtest-compare", "--mode", "replay_original"], ["verify-lookahead"]])
def test_direct_cli_auto_reads_archived_digests_and_verifies_explicit_overrides(tmp_path, command):
    import subprocess
    import sys
    run = archive(tmp_path, isFinalHoldoutUnseal=True, holdoutBinding={"holdoutStartDate": "2024-01-01"})
    ledger = trusted_digests(run)
    def invoke(flags):
        proc = subprocess.run([sys.executable, "-m", "quant_engine", *command, "--run-dir", str(run), *flags],
                              cwd=Path(__file__).resolve().parents[1], capture_output=True, encoding="utf8")
        return proc.returncode, json.loads(proc.stdout.splitlines()[-1])
    # Without explicit --frozen-*-digest flags, CLI automatically reads digests from run_dir
    rc, auto_result = invoke([])
    assert rc == 0 and (auto_result.get("exactMatch") or auto_result.get("status") == "clean_sampled")
    flags = [v for k, digest in ledger.items() for v in ("--frozen-" + k[:-6].lower() + "-digest", digest)]
    rc, result = invoke(flags)
    assert rc == 0 and (result.get("exactMatch") or result.get("status") == "clean_sampled")
    spec = dict(cas.read(run / "spec.json"), params={"period": 99}, endDate="2024-01-11")
    manifest = cas.read(run / "data_manifest.json")
    manifest["scope"]["endDate"] = spec["endDate"]
    manifest.update(cas.fingerprints(spec, manifest["engineType"]))
    manifest["dataDigest"] = cas.manifest_digest(manifest)
    result_meta = cas.read(run / "result.json")
    result_meta["meta"].update(endDate=spec["endDate"], dataVersionSummary=cas.summary(manifest))
    for name, record in [("spec.json", spec), ("data_manifest.json", manifest), ("result.json", result_meta)]:
        (run / name).write_bytes(cas.encoded(record))
    rc, result = invoke(flags)
    assert rc and (result["code"], result["statusCode"]) == ("SPEC_INTEGRITY_MISMATCH", 409)

@pytest.mark.parametrize("panel", [False, True])
def test_market_wide_drift_uses_archived_bar_window(tmp_path, panel):
    archive(tmp_path)
    mode = "panel_quant" if panel else "duckdb_all"
    run = archive(tmp_path, symbols=[], universeMode=mode, universeId="duckdb_all")
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("INSERT INTO bars_daily(symbol,market,trade_date,close) VALUES ('600003.SH','CN','2025-01-01',10)")
    assert cas.check_drift(run)["status"] == "input_consistent"
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("UPDATE bars_daily SET trade_date='2024-01-05' WHERE symbol='600003.SH'")
        db.conn.execute("DELETE FROM bars_daily WHERE symbol='600002.SH'")
    result = cas.check_drift(run)
    assert result["status"] == "input_changed"
    assert result["addedSymbols"] == ["600003.SH"] and result["removedSymbols"] == ["600002.SH"]
    assert result["changedSymbols"] == ["600002.SH", "600003.SH"]


def test_cn_universes_filter_instruments_keep_delisting_day_and_restore_core_etfs(tmp_path):
    from types import SimpleNamespace
    from quant_engine.core.factor_engine import _constituent_roster
    from quant_engine.storage.cn_universes import CORE_ETF_SYMBOLS
    with DuckDBStore(tmp_path) as store:
        stock, fund = "600001.SH", CORE_ETF_SYMBOLS[0]
        store.upsert_universe_members([
            {"symbol": s, "market": "CN", "list_date": "2024-01-02", "delist_date": "2024-01-05"}
            for s in (stock, fund, "900901.SH", "430017.BJ")], "cn_all")
        store.upsert_security_meta({"market": "CN", "symbol": fund, "list_date": "2024-01-03"})
        def pool(uid, day):
            return _constituent_roster(store, uid, "CN", day, day)[0]
        assert pool("cn_all", "2024-01-01") == set()
        assert pool("cn_all", "2024-01-05") == {stock}
        assert pool("cn_all", "2024-01-08") == set()
        assert fund not in pool("cn_etf", "2024-01-02")
        assert pool("cn_etf", "2024-01-04") == set(CORE_ETF_SYMBOLS)
        frozen = SimpleNamespace(conn=store.conn, scope={"universeResolutionMode": "historical_intervals",
                                                         "actualSymbols": [fund]})
        assert _constituent_roster(frozen, "cn_etf", "CN", "2024-01-04", "2024-01-04")[0] == {fund}
        store.conn.execute("DELETE FROM universe_members WHERE universe_id='cn_etf'")
    with DuckDBStore(tmp_path, read_only=True) as old_store:
        assert set(old_store.query_universe_members("cn_etf", "CN").symbol) == set(CORE_ETF_SYMBOLS)
        etf = next(r for r in old_store.get_universe_summary() if r["universeId"] == "cn_etf")
        assert etf["memberCount"] == 16 and etf["syncedCount"] == 0
        assert old_store.conn.execute("SELECT count(*) FROM universe_members WHERE universe_id='cn_etf'").fetchone()[0] == 0
    with DuckDBStore(tmp_path) as reopened:
        assert reopened.conn.execute("SELECT count(*) FROM universe_members WHERE universe_id='cn_etf' AND symbol=?", [fund]).fetchone()[0] == 1


def test_legacy_panel_scope_fingerprint_requires_exact_proof(tmp_path):
    run = archive(tmp_path, universeMode="panel_quant", universeId="duckdb_all")
    spec = cas.read(run / "spec.json")
    manifest = cas.read(run / "data_manifest.json")
    meta = cas.read(run / "result.json")["meta"]
    proof = ("actualSymbols", "actualSymbolsDigest", "universeResolutionMode")
    manifest.update(cas.fingerprints({k:v for k,v in spec.items() if k not in proof}, "panel_quant"))
    meta["calcEngineVersion"] = "v2.1-strict-pit"
    cas.verify_frozen_spec_integrity(manifest, spec, meta)
    for changed in (dict(spec, initialCash=1234), dict(spec, actualSymbols=[])):
        with pytest.raises(cas.SpecIntegrityError):
            cas.verify_frozen_spec_integrity(manifest, changed, meta)


def test_snapshot_excluding_entire_requested_subset_survives_replay(tmp_path):
    from quant_engine.core.lookahead_verifier import verify_lookahead
    archive(tmp_path)
    with DuckDBStore(tmp_path) as db:
        db.conn.execute("""INSERT INTO universe_member_snapshots(universe_id, market, snapshot_date, symbol) VALUES
                      ('hs300','CN','2024-01-01','600001.SH'), ('hs300','CN','2024-01-05','600002.SH')""")
    run = archive(tmp_path, "def on_bar(ctx, dt):\n    assert bool(ctx.symbols) == (dt < '2024-01-05')",
                  universeId="hs300", symbols=[SYMBOL])
    assert cas.check_drift(run)["status"] == "input_consistent"
    (tmp_path / "duckdb").rename(tmp_path / "offline")
    assert cas.replay_original(run)["exactMatch"]
    assert verify_lookahead(run)["status"] == "clean_sampled"


def test_each_final_ledger_fingerprint_auto_fills_when_omitted_and_rejects_bad_explicit_values(tmp_path):
    run = archive(tmp_path, isFinalHoldoutUnseal=True)
    manifest, spec, meta = cas.read(run / "data_manifest.json"), cas.read(run / "spec.json"), cas.read(run / "result.json")["meta"]
    ledger = trusted_digests(run)
    cas.verify_frozen_spec_integrity(manifest, spec, meta, None)
    for key in ledger:
        cas.verify_frozen_spec_integrity(manifest, spec, meta, {k: v for k, v in ledger.items() if k != key})
        for value in ("", "  ", "sha256:wrong"):
            candidate = dict(ledger, **{key: value})
            with pytest.raises(cas.SpecIntegrityError) as error:
                cas.verify_frozen_spec_integrity(manifest, spec, meta, candidate)
            assert error.value.detail["key"] == key
