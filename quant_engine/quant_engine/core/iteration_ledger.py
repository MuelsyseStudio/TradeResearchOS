"""Immutable transitions for a strategy family's development and final holdout."""
from copy import deepcopy
from datetime import date, datetime, timedelta, timezone
from uuid import uuid4
from hashlib import sha256
import json
import os
from pathlib import Path

import pandas as pd


UNIVERSE_SCOPE_ALIASES = {
    "hs300": ("cn_hs300", "hs300", "csi300"), "zz500": ("cn_zz500", "csi500", "zz500"),
    "zz1000": ("cn_zz1000", "zz1000", "csi1000"),
    "sh": ("cn_sh", "sh", "sh000001"), "cyb": ("cn_cyb", "cyb", "sz399006"), "kc50": ("cn_kc50", "kc50", "sh000688"),
    "sp500": ("us_sp500", "sp500"), "ndx100": ("us_ndx100", "ndx100", "nasdaq100"),
    "dji": ("us_dji", "dji", "djia"), "sox": ("us_sox", "sox"), "iwm": ("us_iwm", "iwm", "rut", "russell2000"),
    "hsi": ("hk_hsi", "hsi"), "hstech": ("hk_hstech", "hstech"), "hscei": ("hk_hscei", "hscei"),
    "duckdb_all": ("duckdb_all", "all"),
}
_CANONICAL_UNIVERSE = {alias: canonical for canonical, group in UNIVERSE_SCOPE_ALIASES.items() for alias in group}


class LedgerError(ValueError):
    def __init__(self, code, message, status=400):
        super().__init__(message)
        self.code = code
        self.status = status


def normalize_family_scope(scope):
    mode = str(scope.get("universeMode") or "").strip().lower()
    universe = str(scope.get("universeId") or "").strip().lower()
    return {"market": str(scope.get("market") or "").strip().upper(),
            "universeId": universe or ("duckdb_all" if mode == "panel_quant" else mode)}


def extract_spec_family_scope(spec):
    mode = str(spec.get("universeMode") or "").strip().lower()
    sources = [spec] if mode == "explicit" else [spec, spec.get("portfolio") or {}, spec.get("screener") or {}]
    named = next((s["universeId"] for s in sources if isinstance(s.get("universeId"), str) and s["universeId"].strip()), "")
    default_mode = "panel_quant" if spec.get("strategyMode") == "quant_multi_factor" else "explicit"
    return normalize_family_scope(dict(market=spec.get("market"), universeMode=mode or default_mode, universeId=named))


def assert_run_matches_family_scope(family, candidate):
    expected = normalize_family_scope(family)
    actual = normalize_family_scope({key: candidate.get(key) for key in ("market", "universeId")})
    expected_id, actual_id = expected["universeId"], actual["universeId"]
    if (not all(actual.values()) or actual["market"] != expected["market"] or
            _CANONICAL_UNIVERSE.get(actual_id, actual_id) != _CANONICAL_UNIVERSE.get(expected_id, expected_id)):
        raise LedgerError("FAMILY_SCOPE_MISMATCH", "回测市场或股票池与策略家族登记范围不一致", 409)
    return actual


NON_NAMED_UNIVERSES = {"", "custom", "explicit", "duckdb_all", "all", "screener"}


def symbol_scope(symbols, mode):
    from ..storage.snapshot_store import digest
    actual = sorted(set(symbols))
    return dict(actualSymbols=actual, actualSymbolsDigest=digest(actual), universeResolutionMode=mode)


def normalize_scope_symbols(symbols, market):
    from ..protocol import normalize_symbol
    if not isinstance(symbols, (list, tuple)):
        raise scope_mismatch("标的必须是列表")
    try:
        pairs = [normalize_symbol(s, market) for s in symbols]
    except ValueError as exc:
        raise scope_mismatch(str(exc)) from exc
    outside = {s for s, m in pairs if m != market}
    if outside:
        raise scope_mismatch("标的市场与家族市场不符", outside)
    return sorted({s for s, _ in pairs})


def scope_mismatch(message, outside=()):
    error = LedgerError("FAMILY_SCOPE_MISMATCH", message, 409)
    error.outOfUniverseSymbols = sorted(outside)
    return error


def iso_date(value):
    try:
        parsed = date.fromisoformat(value)
        if parsed.isoformat() != value:
            raise ValueError
        return value
    except (TypeError, ValueError):
        raise LedgerError("INVALID_DATE_WINDOW", f"无效的日历日期 {value!r}") from None


def validate_dev_window(start_date, end_date, holdout_start_date):
    start, end, holdout = map(iso_date, (start_date, end_date, holdout_start_date))
    if start > end:
        raise LedgerError("INVALID_DATE_WINDOW", "开发窗起日超过止日")
    if end >= holdout:
        raise LedgerError("HOLDOUT_WINDOW_OVERLAP", "开发窗止日必须早于留出集起日")
    return {"ok": True, "startDate": start, "endDate": end, "holdoutStartDate": holdout}


def validate_research_family(spec, state_dir, data_dir):
    """Bind research to the registered development window before reading prices or registering results."""
    if spec.get("isFinalHoldoutUnseal") is True:
        raise LedgerError("HOLDOUT_UNSEAL_BACKTEST_ONLY", "仅正式终审回测可使用留出集")
    family_id = spec.get("strategyFamilyId")
    if not family_id:
        return spec
    root = Path(state_dir or os.environ.get("SRW_STATE_DIR") or data_dir)
    workspace = os.environ.get("SRW_FAMILY_WORKSPACE_ROOT") or os.environ.get("SRW_DATA_DIR")
    path = root / "strategy_iteration_ledger.json"
    if workspace:
        key = sha256(os.path.abspath(workspace).encode()).hexdigest()
        scoped = root / "quant_iteration_ledger" / (key + ".json")
        if scoped.exists() or os.environ.get("SRW_FAMILY_WORKSPACE_ROOT"):
            path = scoped
    families = json.loads(path.read_text("utf-8"))["families"] if path.is_file() else []
    family = next((row for row in families if row["strategyFamilyId"] == family_id), None)
    if family is None:
        raise LedgerError("FAMILY_NOT_FOUND", "策略家族不存在", 404)
    if family.get("unsealHistory") is not None or family.get("status") == "unsealed":
        raise LedgerError("HOLDOUT_ALREADY_UNSEALED", "该家族已完成终审", 409)
    if family.get("unsealReservation") is not None or family.get("status") == "unseal_reserved":
        raise LedgerError("HOLDOUT_ALREADY_RESERVED", "该家族已占用终审名额", 409)
    if family.get("status") == "stopped":
        raise LedgerError("ITERATION_STOPPED", "该家族已停止开发", 409)
    scope = extract_spec_family_scope({**spec, "market": spec.get("market") or "CN", "universeMode": "panel_quant",
                                      "universeId": spec.get("universeId") or spec.get("universe")})
    if scope["universeId"] == "all":
        scope["universeId"] = "duckdb_all"
    assert_run_matches_family_scope(family, scope)
    if spec.get("evaluateHoldout") is True:
        raise LedgerError("HOLDOUT_UNSEAL_BACKTEST_ONLY", "因子研究仅可使用家族开发窗")
    holdout = family["holdoutStartDate"]
    end = spec.get("devEndDate") or spec.get("endDate") or spec.get("asOfDate")
    for day in dict.fromkeys([end, *(spec[k] for k in ("endDate", "asOfDate") if spec.get(k))]):
        validate_dev_window(spec.get("startDate"), day, holdout)
    return {**spec, **scope, "holdoutStartDate": holdout}


def strip_holdout_crossing_labels(df_or_dates, holdout_start_date, forward_days, *, date_col="trade_date", calendar_dates=None):
    holdout = iso_date(holdout_start_date)
    if type(forward_days) is not int or forward_days < 1:
        raise LedgerError("INVALID_HORIZON", "forwardDays 必须为正整数")
    is_frame = isinstance(df_or_dates, pd.DataFrame)
    values = list(df_or_dates[date_col] if is_frame else df_or_dates)
    def day(v):
        return iso_date(v if isinstance(v, str) else pd.Timestamp(v).date().isoformat())
    dates = list(map(day, values))
    if calendar_dates is not None:
        calendar = sorted(set(map(day, calendar_dates)))
        targets = dict(zip(calendar, calendar[forward_days:]))
        keep = [d in targets and targets[d] < holdout for d in dates]
    else:
        offset = pd.offsets.BusinessDay(forward_days)
        keep = [d < holdout and (pd.Timestamp(d) + offset).date().isoformat() < holdout for d in dates]
    kept = [v for v, ok in zip(values, keep) if ok]
    return (df_or_dates.loc[keep].copy() if is_frame else kept), {
        "originalCount": len(values), "keptCount": len(kept), "strippedCount": len(values) - len(kept),
        "lastAllowedSignalDate": max(map(day, kept), default=None)}


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def required(payload, fields):
    for key in fields.split():
        if not isinstance(payload.get(key), str) or not payload[key].strip():
            raise LedgerError("INVALID_RECORD", f"缺少 {key}")


def create_family(payload):
    required(payload, "name hypothesis universeId market")
    stamp = now()
    scope = normalize_family_scope(payload)
    if scope["universeId"] in {"explicit", "custom"}:
        if "symbols" in payload:
            symbols = normalize_scope_symbols(payload["symbols"], scope["market"])
            if not symbols:
                raise scope_mismatch("登记标的列表不能为空")
            scope.update(symbols=symbols, symbolsDigest=symbol_scope(symbols, "explicit")["actualSymbolsDigest"])
        if "symbolsDigest" in payload:
            import re
            digest = payload["symbolsDigest"]
            if not isinstance(digest, str) or not re.fullmatch(r"sha256:[0-9a-f]{64}", digest) or scope.get("symbolsDigest", digest) != digest:
                raise scope_mismatch("登记标的列表与指纹不符")
            scope["symbolsDigest"] = digest
    return {**{k: payload[k] for k in ("name", "hypothesis")}, **scope,
            "holdoutStartDate": iso_date(payload.get("holdoutStartDate")),
            "strategyFamilyId": "fam_" + uuid4().hex, "createdAt": stamp, "updatedAt": stamp,
            "status": "active", "rounds": [], "unsealHistory": None, "negativeKnowledge": [],
            "stopRecommended": False, "stopReasons": [], "consecutiveNonImprovingRounds": 0, "totalRounds": 0}


def check_open(family):
    if family["unsealHistory"] is not None:
        raise LedgerError("HOLDOUT_ALREADY_UNSEALED", "该策略家族已终审解封", 409)


def append_round(family, payload):
    check_open(family)
    if family["status"] != "active":
        raise LedgerError("ITERATION_STOPPED", "该家族已停止开发", 409)
    if "market" in payload or "universeId" in payload:
        assert_run_matches_family_scope(family, payload)
    validate_dev_window(payload.get("devStartDate"), payload.get("devEndDate"), family["holdoutStartDate"])
    required(payload, "runId hypothesis variableChanged strategyDigest paramsDigest dataDigest")
    if payload.get("verdict") not in ("improved", "flat", "regressed", "rejected_invalid") or not isinstance(payload.get("metrics"), dict):
        raise LedgerError("INVALID_RECORD", "缺少有效的判定或验证指标")
    record = deepcopy(family)
    stamp = now()
    rounds = record["rounds"]
    row = {k: deepcopy(payload[k]) for k in ("runId", "hypothesis", "variableChanged", "devStartDate", "devEndDate",
           "strategyDigest", "paramsDigest", "dataDigest", "metrics", "verdict", "failureCategory",
           "excludedParamRange", "falsifiedHypothesis", "notes") if k in payload}
    row.update(roundNo=len(rounds)+1, roundId="rnd_" + uuid4().hex, parentRoundId=rounds[-1]["roundId"] if rounds else None, createdAt=stamp)
    rounds.append(row)
    streak = 0
    for r in reversed(rounds):
        if r["verdict"] == "improved":
            break
        streak += 1
    reasons = (["consecutive_non_improving_2"] if streak >= 2 else []) + (["max_rounds_8"] if len(rounds) >= 8 else [])
    if streak:
        record["negativeKnowledge"].append(deepcopy(row))
    record.update(updatedAt=stamp, totalRounds=len(rounds), consecutiveNonImprovingRounds=streak,
                  stopRecommended=bool(reasons), stopReasons=reasons, status=record.get("status", "active"))
    return record


def stop_family(family, notes=""):
    check_open(family)
    stamp = now()
    record = deepcopy(family)
    reasons = list(record.get("stopReasons") or [])
    if "manual_stop" not in reasons:
        reasons.append("manual_stop")
    record.update(status="stopped", stopRecommended=True, stopReasons=reasons, updatedAt=stamp)
    if notes:
        record["stopNotes"] = notes
    return record


def unseal_holdout(family, payload):
    check_open(family)
    required(payload, "runId codeDigest paramsDigest dataDigest")
    end = iso_date(payload.get("holdoutEndDate"))
    if end < family["holdoutStartDate"] or payload.get("holdoutStartDate", family["holdoutStartDate"]) != family["holdoutStartDate"]:
        raise LedgerError("INVALID_DATE_WINDOW", "终审区间与锁定的留出集不符")
    if not isinstance(payload.get("metrics"), dict) or type(payload.get("passed")) is not bool:
        raise LedgerError("INVALID_RECORD", "终审需要指标与通过判定")
    stamp = now()
    history = {k: deepcopy(payload[k]) for k in ("runId", "codeDigest", "paramsDigest", "dataDigest", "metrics", "passed")}
    history.update(unsealedAt=stamp, holdoutStartDate=family["holdoutStartDate"], holdoutEndDate=end, notes=payload.get("notes", ""))
    return {**deepcopy(family), "unsealHistory": history, "status": "unsealed", "updatedAt": stamp}
