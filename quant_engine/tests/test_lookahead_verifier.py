import json
from perf_benchmark_5k import run_5k_15m_perf_benchmark


def test_5000_stock_intraday_budget(tmp_path):
    report = run_5k_15m_perf_benchmark(tmp_path)
    print("LANE_B_PERF " + json.dumps(report))
    assert report["peakRssMiB"] <= 4096
    for label in ("cold", "warm"):
        assert report[label]["status"] == "clean_sampled"
        assert report[label]["ratio"] <= 2.5


import duckdb
import pytest
from quant_engine.core.lookahead_verifier import verify_lookahead
from quant_engine.storage import snapshot_store as cas
from quant_engine.storage.duckdb_store import DuckDBStore
from quant_engine.storage.fundamentals_store import SCHEMA_SQL
from test_snapshot_store import archive, SIMPLE, SYMBOL, trusted_digests


@pytest.mark.parametrize(("code","expected"),[
    (SIMPLE,"clean_sampled"),
    ("def on_bar(ctx, dt):\n    ctx.order_shares(ctx.symbols[0], int(np.random.randint(1,8))*100)","clean_sampled"),
    ("def init(ctx):\n    ctx.state['rng']=np.random.default_rng(42)\ndef on_bar(ctx, dt):\n    ctx.order_shares(ctx.symbols[0],int(ctx.state['rng'].integers(1,8))*100)","clean_sampled"),
    ("def on_bar(ctx, dt):\n    ctx.order_shares(ctx.symbols[0], np.random.default_rng().random()*10000)","non_deterministic_uncertain"),
    ("def on_bar(ctx, dt):\n    ctx.history('MISSING.US',2)","uncovered_dependency"),
    ("def on_bar(ctx, dt):\n    ctx.order_shares(ctx.symbols[0],100*len(ctx._bars_by_symbol[ctx.symbols[0]]))","lookahead_detected"),
])
def test_strategy_state_recomputation(tmp_path,code,expected):
    run=archive(tmp_path,code)
    result=verify_lookahead(run,tmp_path)
    assert result["status"]==expected,result
    if expected=="lookahead_detected":
        assert len(result["results"])==3 and all(r["maxAbsDiff"]>0 and r["divergentFields"] for r in result["results"])
    if expected=="uncovered_dependency":
        assert result["dependency"]["symbol"]=="MISSING.US"


def test_intraday_closed_higher_frequency(tmp_path):
    with DuckDBStore(tmp_path) as store:
        store.conn.execute("""INSERT INTO bars_daily(symbol,market,trade_date,open,high,low,close,volume,source)
          SELECT '600001.SH','CN',d,price,price,price,price,10000,'fixture'
          FROM (VALUES ('2024-01-01'::DATE,7),('2024-01-02'::DATE,99)) v(d,price)""")
        store.conn.execute("""INSERT INTO bars_minute(symbol,market,freq,bar_time,open,high,low,close,volume,source)
            SELECT '600001.SH','CN',freq,'2024-01-02'::DATE+t::TIME,p,p,p,p,10000,'fixture'
            FROM (VALUES ('15m','10:00',1),('15m','10:15',2),('15m','10:30',3),('15m','10:45',4),
                         ('60m','09:30',8),('60m','10:30',88)) v(freq,t,p)""")
    spec="""def on_bar(ctx,dt):
    s=ctx.symbols[0]
    assert ctx.history(s,1,"1d").close.tolist()==[7]
    hour=ctx.history(s,1,"60m")
    if dt[11:] < "10:30:00":
        assert hour.empty
    else:
        assert hour.close.tolist()==[8]
    ctx.order_shares(s,100)
"""
    run=archive(tmp_path,spec,freq="15m",startDate="2024-01-02",endDate="2024-01-02")
    assert cas.replay_original(run,tmp_path)["exactMatch"]
    assert verify_lookahead(run,tmp_path)["status"]=="clean_sampled"


def test_panel_pit_disclosures_membership_and_proxies(tmp_path):
    archive(tmp_path)
    with duckdb.connect(str(tmp_path/"duckdb"/"fundamentals.duckdb")) as db:
        db.execute(SCHEMA_SQL)
        db.execute("""INSERT INTO fundamentals_annual(symbol,market,fiscal_year,fiscal_year_end,currency,
                 unit_scale,roe_pct,report_version,source_name,source_ref,updated_at)
                 VALUES ('600001.SH','CN',2022,'2022-12-31','CNY',1,9,'base','local','fixture',current_timestamp)""")
    opts=dict(universeMode="panel_quant",market="CN",universeId="cn_hs300",factorWeights={"roe_pit":1},minListDays=1)
    run=archive(tmp_path,runId="static",**opts)
    result=verify_lookahead(run,tmp_path)
    assert result["status"]=="clean_sampled",result
    assert {r["code"] for r in result["dataQualityFlags"]}=={
        "static_constituent_snapshot","annual_report_120d_proxy","static_industry_fallback","first_bar_list_date_proxy"}
    with DuckDBStore(tmp_path) as store:
        store.replace_constituent_intervals("cn_hs300","CN",[(SYMBOL,"2024-01-01",None)],"fixture")
    run=archive(tmp_path,runId="dynamic",symbols=[],**opts)
    tables={s["kind"] for s in cas.read(run/"data_manifest.json")["slices"]}
    assert {"fdb.fundamentals_annual","universe_member_intervals"} <= tables
    (tmp_path/"duckdb").rename(tmp_path/"offline")
    assert cas.replay_original(run,tmp_path)["exactMatch"]
    assert verify_lookahead(run,tmp_path)["status"]=="clean_sampled"


@pytest.mark.parametrize("target", ["bars_daily", "trade_calendar", "manifest"])
def test_verifier_and_cli_reject_tampered_snapshot(tmp_path, target):
    import subprocess
    import sys
    from pathlib import Path
    from test_snapshot_store import tampered_archive
    run = tampered_archive(tmp_path, target)
    with pytest.raises(cas.SnapshotIntegrityError) as caught:
        verify_lookahead(run)
    proc = subprocess.run([sys.executable, "-m", "quant_engine", "verify-lookahead", "--run-dir", str(run)],
                          cwd=Path(__file__).resolve().parents[1], capture_output=True, encoding="utf8")
    result = json.loads(proc.stdout)
    assert proc.returncode and result["status"] == "integrity_failed"
    assert result["code"] == "SNAPSHOT_INTEGRITY_MISMATCH" and result["detail"] == caught.value.as_dict()


def test_verifier_rejects_changed_holdout_params_before_loading_slices(tmp_path, monkeypatch):
    run = archive(tmp_path, isFinalHoldoutUnseal=True, strategyFamilyId="fam_scope")
    ledger = trusted_digests(run)
    assert verify_lookahead(run, frozen_digests=ledger)["status"] == "clean_sampled"
    (run/"spec.json").write_bytes(cas.encoded(dict(cas.read(run/"spec.json"), buyTopN=77)))
    monkeypatch.setattr(cas.SnapshotDataStore, "_mount", lambda *a: pytest.fail("mounted data before checking spec"))
    with pytest.raises(cas.SpecIntegrityError) as caught:
        verify_lookahead(run, frozen_digests=ledger)
    assert caught.value.code == "SPEC_INTEGRITY_MISMATCH" and not (run/"comparisons").exists()


def test_cutoffs_share_only_the_current_invocations_verified_rows(tmp_path, monkeypatch):
    run = archive(tmp_path)
    reads = []
    load = cas.load_verified_slice
    def count(root, item, schema, **kwargs):
        reads.append(item["sha256"])
        return load(root, item, schema, **kwargs)
    monkeypatch.setattr(cas, "load_verified_slice", count)
    hashes = [r["sha256"] for r in cas.read(run / "data_manifest.json")["slices"]]
    for _ in range(2):
        assert verify_lookahead(run)["status"] == "clean_sampled"
        assert sorted(reads) == sorted(hashes)
        reads.clear()
