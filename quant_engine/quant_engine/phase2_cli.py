"""JSON stdin entry points. Storage roots are process arguments and never taken from request JSON."""
import json
import os
import sys

from .core.factor_engine import screen_market_panel
from .storage.adjust import close_price_basis
from .core.factor_orthogonality import run_factor_family, run_mom20_vs_breakout20_pilot
from .core.frozen_ranking_ledger import (
    THREE_CHANNEL_HORIZONS,
    aggregate_veto_audit,
    backfill_frozen_ranking_maturity,
    backfill_three_channel_horizons,
    confirmed_daily_closes,
    freeze_ranking_batch,
    freeze_three_channel_batch,
    get_frozen_ranking_batch,
    list_frozen_ranking_batches,
    make_snapshot,
    market_today,
)


def _hunter_closes(data_dir, members, signal_date, *, live_market=None):
    from .storage.duckdb_store import DuckDBStore
    import math
    with DuckDBStore(data_dir,read_only=True) as store:
        symbols = [m["symbol"] for m in members]
        bars = store.query_daily_bars(symbols,signal_date,signal_date)
        closes = confirmed_daily_closes(store, live_market, signal_date, symbols) if live_market else None
    quotes = {r.symbol:r for r in bars.itertuples()}
    for member in members:
        bar = quotes.get(member["symbol"])
        if bar and math.isfinite(bar.close) and bar.close>0 and (closes is None or closes.get(bar.symbol) == bar.close):
            member.update(close=bar.close,hasValidPrice=True,closePriceBasis=close_price_basis(bar.source, bar.symbol),
                          preClose=bar.pre_close if math.isfinite(bar.pre_close) else None,
                          amount=bar.amount if math.isfinite(bar.amount) else None)
            member["excludedReasons"] = [r for r in member["excludedReasons"] if r!="missing_price"]
            member["missingFields"] = [k for k in member["missingFields"] if k!="close"]
        elif closes is not None:
            provisional = bar is not None or member["hasValidPrice"]
            member.update(close=None, hasValidPrice=False, closePriceBasis=None)
            if "close" not in member["missingFields"]:
                member["missingFields"].append("close")
            if provisional and "unconfirmed_close" not in member["excludedReasons"]:
                member["excludedReasons"].append("unconfirmed_close")
        member["priceDate"] = signal_date if member["hasValidPrice"] else None
        # Discard any provisional rank/score carried by an older hunter caller.
        member.update(isEligible=member["hasValidPrice"] and member["factorScores"]["hunterRank"] is not None,
                      fullPoolRank=None, compositeScore=None)
    eligible = sorted((m for m in members if m["isEligible"]), key=lambda m: m["factorScores"]["hunterRank"])
    for rank, member in enumerate(eligible, 1):
        member.update(fullPoolRank=rank, compositeScore=1/rank)
    return "ready" if members and all(m["hasValidPrice"] for m in members) else "insufficient_bars"


def run(args):
    body = json.load(sys.stdin)
    root = args.state_dir or args.data_dir
    if args.cmd in {"factor-pilot", "factor-orthogonality"}:
        root = args.state_dir or os.environ.get("SRW_STATE_DIR") or args.data_dir
    op = getattr(args,"operation",None)
    layer = body.get("sourceLayer","live_frozen")
    if args.cmd == "factor-pilot":
        result = run_mom20_vs_breakout20_pilot(args.data_dir,body,state_dir=root)
    elif args.cmd == "factor-orthogonality":
        result = run_factor_family(args.data_dir,body,state_dir=root)
    elif op == "freeze":
        signal = body.get("signalDate") or market_today(body.get("market"))
        if "hunterMembers" in body:
            status = _hunter_closes(args.data_dir,body["hunterMembers"],signal,
                                    live_market=body.get("market", "CN") if layer == "live_frozen" else None)
            snapshot = make_snapshot({k:v for k,v in body.items() if k!="hunterMembers"},signal,signal,
                                     body["hunterMembers"],status)
            frozen = freeze_ranking_batch(root, snapshot, data_dir=args.data_dir)
        else:
            config = {**body,"freezeLedger":True,"sourceLayer":layer,"asOfDate":signal}
            frozen = screen_market_panel(args.data_dir,config,ledger_dir=root)["frozenBatch"]
        result = dict(frozenBatch=frozen)
    elif op == "freeze-three-channel":
        frozen = freeze_three_channel_batch(root, body, data_dir=args.data_dir)
        result = dict(frozenBatch=frozen)
    elif op == "veto-audit":
        result = aggregate_veto_audit(
            root,
            source_layer=body.get("sourceLayer", "live_frozen"),
            universe_id=body.get("universeId", "three_channel_CN"),
            limit_batches=body.get("limitBatches", 20),
            horizons=body.get("horizons"),
            rule_version=body.get("ruleVersion"),
        )
    elif op == "backfill-horizons":
        result = backfill_three_channel_horizons(
            root,
            body["freezeBatchId"],
            horizons=body.get("horizons") or THREE_CHANNEL_HORIZONS,
            data_dir=args.data_dir,
            source_layer=layer,
            fee_assumptions=body.get("feeAssumptions"),
            signal_date=body.get("signalDate"),
            rule_version=body.get("ruleVersion"),
        )
    elif op == "list":
        result = dict(batches=list_frozen_ranking_batches(root,body.get("sourceLayer"),body.get("universeId"),
                                                          body.get("ruleVersion")))
    elif op == "backfill":
        result = backfill_frozen_ranking_maturity(root,body["freezeBatchId"],body["horizonDays"],
                 data_dir=args.data_dir,source_layer=layer,fee_assumptions=body.get("feeAssumptions"),
                 signal_date=body.get("signalDate"),rule_version=body.get("ruleVersion"))
    else:
        result = get_frozen_ranking_batch(root,body["freezeBatchId"],layer)
        if op == "anomalies":
            result = dict(anomalies=result["anomalies"],maturityAnomalies=result["maturityAnomalies"])
    print(json.dumps(dict(ok=True,**result),ensure_ascii=False,allow_nan=False))
    return 0
