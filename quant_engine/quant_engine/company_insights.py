"""Deterministic financial highlights and valuation percentile bands for the company research page.

Each highlight states its formula, period and source fields. Thresholds only mark items worth a manual
review; they do not score a company or replace the methodology cards they link to.
"""

from __future__ import annotations

import math
import re
from datetime import date, timedelta
from statistics import median

BALANCE_SUMMARY_REF = "RPT_DMSK_FN_BALANCE"
CYCLICAL_PREFIXES = {"A03", "C22", "C25", "C26", "C28", "C30", "C31", "C32", "K70"}
CATEGORY_LABELS = {
    "financial": "金融（银行、券商、保险）",
    "cyclical": "周期资源与地产",
    "loss": "最近 12 个月亏损",
    "general": "盈利的一般企业",
}


def _num(row, key):
    value = row.get(key) if row else None
    if value is None or isinstance(value, bool):
        return None
    try:
        value = float(value)
    except (TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def _amount(row, key):
    value = _num(row, key)
    return None if value is None else value * (row.get("unit_scale") or 1)


def _sum(row, keys):
    values = [_amount(row, key) for key in keys]
    present = [value for value in values if value is not None]
    return sum(present) if present else None


def _yi(value, currency):
    return "—" if value is None else f"{value / 1e8:,.2f} 亿 {currency}"


def _pct(value, digits=0):
    return "—" if value is None else f"{value * 100:+.{digits}f}%"


def _growth(current, previous):
    if current is None or previous is None or previous <= 0:
        return None
    return current / previous - 1


def _span(rows):
    years = [row["fiscal_year"] for row in rows]
    return f"FY{years[0]}–FY{years[-1]}" if len(years) > 1 else f"FY{years[0]}" if years else None


def _item(id_, title, status, summary, formula, *, rows=None, series=None, unit=None, cards=(), note=None, table=None):
    return {
        "id": id_, "title": title, "status": status, "summary": summary, "formula": formula,
        "period": _span(rows) if rows else None, "series": series or [], "unit": unit,
        "cards": list(cards), "note": note, "table": table,
    }


def _cash_conversion(rows):
    usable = [row for row in rows if _num(row, "ocf") is not None and _num(row, "net_profit_parent") is not None]
    if len(usable) < 2:
        return _item("cash_conversion", "净利润现金含量", "missing", "可同时核对经营现金流与归母净利的年份不足 2 年。",
                     "累计经营现金流 ÷ 累计归母净利", cards=("M:040",))
    ratios = {}
    for window in (3, 5):
        part = usable[-window:]
        profit = sum(_amount(row, "net_profit_parent") for row in part)
        ratios[window] = (sum(_amount(row, "ocf") for row in part) / profit if profit > 0 else None, part)
    series = [{"year": row["fiscal_year"], "value": round(_num(row, "ocf") / _num(row, "net_profit_parent"), 2)}
              for row in usable[-5:] if _num(row, "net_profit_parent") > 0]
    main, part = ratios[5] if len(usable) >= 5 else ratios[3]
    years = len(part)
    formula = "近 N 年累计经营现金流 ÷ 累计归母净利；低于 0.5 标为需要复核，0.8 及以上标为正常"
    note = "扩张期且资产可信、客户信用好时，负现金流不必一票否决；回款恶化或资产减值风险大时以现金流为准（卡片 040、冲突 32）。"
    if main is None:
        return _item("cash_conversion", "净利润现金含量", "info", f"近 {years} 年累计归母净利不为正，现金含量比值不适用。",
                     formula, rows=part, series=series, unit="x", cards=("M:040", "CF:32"), note=note)
    short = ratios[3][0]
    summary = f"近 {years} 年累计经营现金流 ÷ 累计归母净利 = {main:.2f}"
    if years > 3 and short is not None:
        summary += f"（近 3 年 {short:.2f}）"
    status = "watch" if main < 0.5 else "ok" if main >= 0.8 else "info"
    if status == "watch":
        summary += "，利润回款偏弱，需要复核应收、存货与客户信用。"
    return _item("cash_conversion", "净利润现金含量", status, summary, formula, rows=part, series=series, unit="x",
                 cards=("M:040", "M:041", "CF:32"), note=note)


def _deduct_ratio(rows):
    usable = [row for row in rows if _num(row, "net_profit_deduct") is not None and _num(row, "net_profit_parent") is not None]
    formula = "扣非归母净利 ÷ 归母净利；低于 70% 标为需要复核（非经常性损益占比超过三成）"
    if not usable:
        return _item("deduct_ratio", "扣非占比", "missing", "暂无扣非归母净利数据。", formula, cards=("M:041",))
    latest = usable[-1]
    year, profit, deduct = latest["fiscal_year"], _num(latest, "net_profit_parent"), _num(latest, "net_profit_deduct")
    currency = latest.get("currency") or "CNY"
    series = [{"year": row["fiscal_year"], "value": round(_num(row, "net_profit_deduct") / _num(row, "net_profit_parent") * 100, 1)}
              for row in usable[-5:] if _num(row, "net_profit_parent") > 0]
    if profit <= 0:
        return _item("deduct_ratio", "扣非占比", "info",
                     f"FY{year} 归母净利 {_yi(_amount(latest, 'net_profit_parent'), currency)}，扣非 {_yi(_amount(latest, 'net_profit_deduct'), currency)}；归母为负时比值不适用。",
                     formula, rows=usable[-5:], series=series, unit="%", cards=("M:041",))
    ratio = deduct / profit
    status = "watch" if ratio < 0.7 else "ok" if 0.9 <= ratio <= 1.1 else "info"
    summary = f"FY{year} 扣非 ÷ 归母 = {ratio * 100:.0f}%"
    deviations = [(abs(1 - point["value"] / 100), point) for point in series]
    if deviations:
        _, worst = max(deviations, key=lambda item: item[0])
        if worst["year"] != year:
            summary += f"；近 5 年偏离最大的是 FY{worst['year']}（{worst['value']:.0f}%）"
    if status == "watch":
        summary += "，利润中非经常性损益占比较高，先核对投资收益、补贴与资产处置。"
    return _item("deduct_ratio", "扣非占比", status, summary, formula, rows=usable[-5:], series=series, unit="%",
                 cards=("M:041",))


def _margin_squeeze(rows):
    usable = [row for row in rows if _num(row, "revenue") is not None and _num(row, "gross_margin_pct") is not None]
    formula = "营收高于上年且毛利率低于上年记为一次“降价换量”；截至最新财年连续 2 年及以上标为需要复核"
    if len(usable) < 3:
        return _item("margin_squeeze", "营收增长、毛利率下降", "missing", "营收与毛利率可比年份不足 3 年。", formula,
                     cards=("M:041",))
    hits = []
    for previous, current in zip(usable, usable[1:]):
        hits.append((current["fiscal_year"], _num(current, "revenue") > _num(previous, "revenue")
                     and _num(current, "gross_margin_pct") < _num(previous, "gross_margin_pct")))
    streak = 0
    for _, hit in reversed(hits):
        if not hit:
            break
        streak += 1
    recent = hits[-5:]
    series = [{"year": row["fiscal_year"], "value": round(_num(row, "gross_margin_pct"), 2)} for row in usable[-6:]]
    if streak >= 2:
        first = usable[-1]["fiscal_year"] - streak + 1
        summary = f"FY{first}–FY{usable[-1]['fiscal_year']} 连续 {streak} 年营收增长而毛利率下降，留意降价换量与议价权变化。"
        status = "watch"
    else:
        count = sum(1 for _, hit in recent if hit)
        summary = (f"近 {len(recent)} 个年度中有 {count} 年营收增长而毛利率下降，截至最新财年未连续出现。" if count
                   else f"近 {len(recent)} 个年度未出现营收增长而毛利率下降。")
        status = "info" if count else "ok"
    return _item("margin_squeeze", "营收增长、毛利率下降", status, summary, formula, rows=usable[-6:], series=series,
                 unit="%", cards=("M:041",))


def _turnaround(rows):
    usable = [row for row in rows if _num(row, "net_profit_parent") is not None]
    formula = "上年归母为负、本年转正标为扭亏首年；最新 ROE 高于此前 4 年中位数 2 倍时同样提示"
    if len(usable) < 2:
        return _item("turnaround", "扭亏与 ROE 骤升", "missing", "归母净利可比年份不足 2 年。", formula, cards=("M:045",))
    latest, previous = usable[-1], usable[-2]
    year, roe = latest["fiscal_year"], _num(latest, "roe_pct")
    roe_text = f"，ROE {roe:.1f}%" if roe is not None else ""
    if _num(latest, "net_profit_parent") > 0 > _num(previous, "net_profit_parent"):
        return _item("turnaround", "扭亏与 ROE 骤升", "watch",
                     f"FY{year} 扭亏为盈{roe_text}。前期亏损压低了净资产，ROE 受低基数影响，宜拉长 3–5 年看。",
                     formula, rows=usable[-2:], cards=("M:045", "M:046"))
    if _num(latest, "net_profit_parent") < 0:
        return _item("turnaround", "扭亏与 ROE 骤升", "info", f"FY{year} 归母净利为负，ROE 与 PE 均不适用。",
                     formula, rows=usable[-2:], cards=("M:047", "M:048"))
    prior = [_num(row, "roe_pct") for row in usable[-5:-1] if _num(row, "roe_pct") is not None]
    if roe is not None and len(prior) >= 2 and median(prior) > 0 and roe > 2 * median(prior):
        spike = f"FY{year} ROE {roe:.1f}%，是此前 {len(prior)} 年中位数 {median(prior):.1f}% 的 {roe / median(prior):.1f} 倍"
        deduct = _num(latest, "net_profit_deduct")
        share = deduct / _num(latest, "net_profit_parent") if deduct is not None else None
        if share is not None and share >= 0.9:
            return _item("turnaround", "扭亏与 ROE 骤升", "info",
                         f"{spike}；扣非占比 {share * 100:.0f}%，主要来自主业利润。景气高点的 ROE 难以长期维持，估值时按中周期盈利看（卡片 046）。",
                         formula, rows=usable[-5:], cards=("M:045", "M:046"))
        return _item("turnaround", "扭亏与 ROE 骤升", "watch", f"{spike}，先核对扣非与一次性收益。",
                     formula, rows=usable[-5:], cards=("M:045", "M:046"))
    return _item("turnaround", "扭亏与 ROE 骤升", "ok", f"FY{year} 未见扭亏首年或 ROE 骤升{roe_text}。", formula,
                 rows=usable[-5:], cards=("M:045",))


def _leverage(rows):
    usable = [row for row in rows if _num(row, "debt_ratio_pct") is not None][-5:]
    formula = "近 5 年资产负债率变化；毛利率低于 20%、净利率低于 5% 且负债率上升超过 5 个百分点时标为需要复核"
    if len(usable) < 2:
        return _item("leverage", "杠杆趋势", "missing", "资产负债率可比年份不足 2 年。", formula, cards=("M:040",))
    first, last = usable[0], usable[-1]
    change = _num(last, "debt_ratio_pct") - _num(first, "debt_ratio_pct")
    series = [{"year": row["fiscal_year"], "value": round(_num(row, "debt_ratio_pct"), 2)} for row in usable]
    summary = (f"资产负债率由 FY{first['fiscal_year']} 的 {_num(first, 'debt_ratio_pct'):.1f}% 变为 FY{last['fiscal_year']} 的 "
               f"{_num(last, 'debt_ratio_pct'):.1f}%（{change:+.1f} 个百分点）")
    gross, net = _num(last, "gross_margin_pct"), _num(last, "net_margin_pct")
    if gross is not None and net is not None and gross < 20 and net < 5 and change > 5:
        return _item("leverage", "杠杆趋势", "watch", summary + "；低毛利、低净利的同时仍在加杠杆。", formula, rows=usable,
                     series=series, unit="%", cards=("M:040",))
    return _item("leverage", "杠杆趋势", "info", summary + "。", formula, rows=usable, series=series, unit="%",
                 cards=("M:040",))


def _pairs(rows, keys):
    usable = [row for row in rows if all(_num(row, key) is not None for key in keys)]
    by_year = {row["fiscal_year"]: row for row in usable}
    return [(by_year[row["fiscal_year"] - 1], row) for row in usable if row["fiscal_year"] - 1 in by_year]


def _receivables(rows):
    formula = "应收账款同比与营收同比之差超过 20 个百分点，或周转天数较 3 年前延长三成以上，标为需要复核；周转天数 = 期初期末平均应收 ÷ 营收 × 365"
    pairs = _pairs(rows, ("accounts_receivable", "revenue"))
    if not pairs:
        return _item("receivables", "应收与营收", "missing", "缺少连续两年的应收账款或营收。", formula, cards=("M:041",))
    days = {current["fiscal_year"]: (_amount(previous, "accounts_receivable") + _amount(current, "accounts_receivable")) / 2
            / _amount(current, "revenue") * 365 for previous, current in pairs if _amount(current, "revenue") > 0}
    previous, current = pairs[-1]
    year = current["fiscal_year"]
    ar_growth = _growth(_amount(current, "accounts_receivable"), _amount(previous, "accounts_receivable"))
    revenue_growth = _growth(_amount(current, "revenue"), _amount(previous, "revenue"))
    summary = f"FY{year} 应收 {_pct(ar_growth)}，营收 {_pct(revenue_growth)}"
    now, before = days.get(year), days.get(year - 3)
    if now is not None:
        summary += f"；应收周转 {now:.0f} 天" + (f"（FY{year - 3} {before:.0f} 天）" if before is not None else "")
    gap = ar_growth - revenue_growth if ar_growth is not None and revenue_growth is not None else None
    slower = now is not None and before is not None and before > 0 and now > before * 1.3
    status = "watch" if (gap is not None and gap > 0.2 and ar_growth > 0) or slower else "info"
    if status == "watch":
        summary += "，回款条件可能放宽或下游话语权减弱。"
    series = [{"year": key, "value": round(value, 1)} for key, value in sorted(days.items())[-5:]]
    return _item("receivables", "应收与营收", status, summary, formula, rows=[pair[1] for pair in pairs[-5:]],
                 series=series, unit="天", cards=("M:041", "M:040"))


def _contract(row):
    return _sum(row, ("contract_liab", "advance_receipts"))


def _inventory(rows):
    formula = ("存货同比超过 30% 且快于合同负债（含预收款）、周转天数拉长，或毛利率上升而存货增速超过营收 30 个百分点，"
               "标为需要复核；周转天数 = 期初期末平均存货 ÷ 营业成本 × 365")
    pairs = _pairs(rows, ("inventory", "operating_cost"))
    if not pairs:
        return _item("inventory", "存货与合同负债", "missing", "缺少连续两年的存货或营业成本。", formula, cards=("M:041",))
    days = {current["fiscal_year"]: (_amount(previous, "inventory") + _amount(current, "inventory")) / 2
            / _amount(current, "operating_cost") * 365 for previous, current in pairs if _amount(current, "operating_cost") > 0}
    previous, current = pairs[-1]
    year = current["fiscal_year"]
    inv_growth = _growth(_amount(current, "inventory"), _amount(previous, "inventory"))
    contract_growth = _growth(_contract(current), _contract(previous))
    revenue_growth = _growth(_amount(current, "revenue"), _amount(previous, "revenue"))
    coverage = _contract(current) / _amount(current, "inventory") if _contract(current) is not None and _amount(current, "inventory") > 0 else None
    # A prepayment balance far smaller than inventory cannot show whether the build-up is order-driven.
    informative = coverage is not None and coverage >= 0.2
    summary = f"FY{year} 存货 {_pct(inv_growth)}，合同负债（含预收）{_pct(contract_growth)}"
    if coverage is not None:
        summary += "，合同负债不到存货的 1%" if coverage < 0.01 else f"，合同负债约为存货的 {coverage * 100:.0f}%"
    now, last = days.get(year), days.get(year - 1)
    if now is not None:
        summary += f"；存货周转 {now:.0f} 天" + (f"（上年 {last:.0f} 天）" if last is not None else "")
    slower = now is not None and last is not None and now > last
    stockpile = inv_growth is not None and inv_growth > 0.3 and slower and \
        (not informative or contract_growth is None or contract_growth < inv_growth)
    margin_up = _num(current, "gross_margin_pct") is not None and _num(previous, "gross_margin_pct") is not None and \
        _num(current, "gross_margin_pct") > _num(previous, "gross_margin_pct")
    absorbed = margin_up and inv_growth is not None and revenue_growth is not None and inv_growth - revenue_growth > 0.3
    if stockpile or absorbed:
        reason = "，毛利率上升的同时存货增速明显快于营收，核对产销率与固定成本资本化（卡片 040）。" if absorbed else \
            "，存货增长快且周转放慢，预收不足以说明是订单备货，核对在手订单、滞销与减值。" if not informative else \
            "，备货快于预收订单，核对是否滞销或减值。"
        return _item("inventory", "存货与合同负债", "watch", summary + reason, formula, rows=[pair[1] for pair in pairs[-5:]],
                     series=[{"year": key, "value": round(value, 1)} for key, value in sorted(days.items())[-5:]],
                     unit="天", cards=("M:041", "M:040"))
    if inv_growth is not None and inv_growth > 0.3 and informative and contract_growth is not None and contract_growth >= inv_growth:
        summary += "，预收同步增长，存货上升多半是订单驱动的备货。"
    return _item("inventory", "存货与合同负债", "info", summary, formula, rows=[pair[1] for pair in pairs[-5:]],
                 series=[{"year": key, "value": round(value, 1)} for key, value in sorted(days.items())[-5:]],
                 unit="天", cards=("M:041", "M:040"))


DEBT_KEYS = ("short_loan", "noncurrent_liab_1y", "long_loan", "bonds_payable")


def _general_template(row):
    return not str(row.get("balance_source_ref") or "").startswith(BALANCE_SUMMARY_REF)


def _net_cash(rows):
    formula = ("净现金 = 货币资金 − 有息负债（短期借款 + 一年内到期非流动负债 + 长期借款 + 应付债券）；"
               "现金短债比 = 货币资金 ÷（短期借款 + 一年内到期非流动负债）；净现金为负且现金短债比低于 1 标为需要复核")
    note = "一年内到期非流动负债含租赁负债；本表未扣除受限资金和集团内不可调剂资金，需对照年报附注。"
    usable = [row for row in rows if _num(row, "monetary_funds") is not None and _general_template(row)]
    if not usable:
        return _item("net_cash", "净现金与短债", "missing", "金融企业或未取到一般企业资产负债表，净现金口径不适用。",
                     formula, cards=("M:040", "M:041"), note=note)
    latest = usable[-1]
    currency = latest.get("currency") or "CNY"
    cash = _amount(latest, "monetary_funds")
    debt = _sum(latest, DEBT_KEYS) or 0.0
    short = _sum(latest, ("short_loan", "noncurrent_liab_1y")) or 0.0
    net = cash - debt
    cover = cash / short if short > 0 else None
    summary = (f"FY{latest['fiscal_year']} 货币资金 {_yi(cash, currency)} − 有息负债 {_yi(debt, currency)} = 净现金 "
               f"{_yi(net, currency)}；现金短债比 " + (f"{cover:.2f}" if cover is not None else "无短债"))
    status = "watch" if net < 0 and cover is not None and cover < 1 else "ok" if net > 0 else "info"
    series = [{"year": row["fiscal_year"], "value": round((_amount(row, "monetary_funds") - (_sum(row, DEBT_KEYS) or 0.0)) / 1e8, 2)}
              for row in usable[-5:]]
    return _item("net_cash", "净现金与短债", status, summary + ("，短期偿债依赖续贷或再融资。" if status == "watch" else "。"),
                 formula, rows=usable[-5:], series=series, unit="亿 " + currency, cards=("M:040", "M:041"), note=note)


def _liquidity(rows):
    formula = ("流动比率 = 流动资产 ÷ 流动负债；速动比率扣除存货；修正流动比率 = 流动资产 ÷（流动负债 − 短期借款）；"
               "流动比率低于 1 且速动比率低于 0.7 标为需要复核")
    usable = [row for row in rows if _num(row, "current_assets") is not None and _num(row, "current_liab")]
    if not usable:
        return _item("liquidity", "流动性", "missing", "金融企业或未取到流动资产、流动负债。", formula, cards=("M:040",))
    latest = usable[-1]
    assets, liabilities = _amount(latest, "current_assets"), _amount(latest, "current_liab")
    current = assets / liabilities
    quick = (assets - (_amount(latest, "inventory") or 0.0)) / liabilities
    adjusted_base = liabilities - (_amount(latest, "short_loan") or 0.0)
    adjusted = assets / adjusted_base if adjusted_base > 0 else None
    summary = f"FY{latest['fiscal_year']} 流动比率 {current:.2f}，速动比率 {quick:.2f}"
    if adjusted is not None:
        summary += f"，修正流动比率 {adjusted:.2f}"
    status = "watch" if current < 1 and quick < 0.7 else "info"
    note = "国内企业循环使用短期借款，流动比率常在 1–2 倍；修正口径只对央国企和白名单龙头谨慎适用（卡片 040）。"
    series = [{"year": row["fiscal_year"], "value": round(_amount(row, "current_assets") / _amount(row, "current_liab"), 2)}
              for row in usable[-5:]]
    return _item("liquidity", "流动性", status, summary + "。", formula, rows=usable[-5:], series=series, unit="x",
                 cards=("M:040",), note=note)


def _dupont(rows):
    formula = "ROE ≈ 净利率（归母净利 ÷ 营收）× 总资产周转率（营收 ÷ 平均总资产）× 权益乘数（平均总资产 ÷ 平均归母权益）"
    note = "用期初期末平均值计算，与报告的加权 ROE 口径不同；年内大额融资、少数股东权益较多时差异会放大。银行等高杠杆行业不宜与制造业直接比较。"
    table = []
    for previous, current in _pairs(rows, ("total_assets", "revenue", "net_profit_parent")):
        equity_now = _amount(current, "parent_equity") or _amount(current, "total_equity")
        equity_before = _amount(previous, "parent_equity") or _amount(previous, "total_equity")
        revenue = _amount(current, "revenue")
        if not equity_now or not equity_before or revenue <= 0:
            continue
        assets = (_amount(previous, "total_assets") + _amount(current, "total_assets")) / 2
        equity = (equity_now + equity_before) / 2
        if assets <= 0 or equity <= 0:
            continue
        margin, turnover, multiplier = _amount(current, "net_profit_parent") / revenue, revenue / assets, assets / equity
        table.append({"year": current["fiscal_year"], "netMarginPct": round(margin * 100, 2), "assetTurnover": round(turnover, 3),
                      "equityMultiplier": round(multiplier, 2), "roeCalcPct": round(margin * turnover * multiplier * 100, 2),
                      "roeReportedPct": _num(current, "roe_pct")})
    if not table:
        return _item("dupont", "杜邦三项", "missing", "缺少连续两年的总资产与权益。", formula, cards=("M:040", "M:045"), note=note)
    table = table[-5:]
    last = table[-1]
    reported = f"（报告 ROE {last['roeReportedPct']:.1f}%）" if last["roeReportedPct"] is not None else ""
    summary = (f"FY{last['year']} ROE ≈ 净利率 {last['netMarginPct']:.1f}% × 周转 {last['assetTurnover']:.2f} × "
               f"权益乘数 {last['equityMultiplier']:.2f} = {last['roeCalcPct']:.1f}%{reported}")
    return _item("dupont", "杜邦三项", "info", summary, formula,
                 rows=[row for row in rows if row["fiscal_year"] in {item["year"] for item in table}],
                 cards=("M:040", "M:045"), note=note, table=table)


def _expenses(rows):
    keys = ("sale_expense", "manage_expense", "rd_expense", "finance_expense")
    usable = [row for row in rows if _num(row, "revenue") and any(_num(row, key) is not None for key in keys)][-5:]
    formula = "期间费用率 = （销售 + 管理 + 研发 + 财务费用）÷ 营收；财务费用超过归母净利 30% 标为需要复核"
    if not usable:
        return _item("expenses", "期间费用率", "missing", "暂无费用明细。", formula, cards=("M:040",))
    series = [{"year": row["fiscal_year"], "value": round(_sum(row, keys) / _amount(row, "revenue") * 100, 2)} for row in usable]
    latest = usable[-1]
    summary = f"FY{latest['fiscal_year']} 期间费用率 {series[-1]['value']:.1f}%"
    if len(series) > 1:
        summary += f"（FY{series[0]['year']} {series[0]['value']:.1f}%）"
    finance, profit = _amount(latest, "finance_expense"), _amount(latest, "net_profit_parent")
    if finance is not None and profit is not None and profit > 0 and finance > 0.3 * profit:
        return _item("expenses", "期间费用率", "watch", summary + f"；财务费用约为归母净利的 {finance / profit * 100:.0f}%，利润受利息侵蚀。",
                     formula, rows=usable, series=series, unit="%", cards=("M:040",))
    return _item("expenses", "期间费用率", "info", summary + "。", formula, rows=usable, series=series, unit="%",
                 cards=("M:040",))


def financial_highlights(annual, market="CN"):
    """Return reviewable highlights computed only from the disclosed annual rows."""
    rows = sorted((row for row in annual or [] if row.get("fiscal_year") is not None), key=lambda row: row["fiscal_year"])
    if not rows:
        return []
    currency = rows[-1].get("currency")
    rows = [row for row in rows if row.get("currency") == currency]
    # Financial issuers only appear in the summary balance table; their cash flows mix deposits and loans.
    financial = any(str(row.get("balance_source_ref") or "").startswith(BALANCE_SUMMARY_REF) for row in rows) and \
        not any(_general_template(row) and _num(row, "total_assets") is not None for row in rows)
    if financial:
        items = [
            _item("cash_conversion", "净利润现金含量", "missing",
                  "金融企业的经营现金流包含存贷款与同业往来，现金含量不适用。", "累计经营现金流 ÷ 累计归母净利", cards=("M:049",)),
            _deduct_ratio(rows),
            _item("margin_squeeze", "营收增长、毛利率下降", "missing", "金融企业没有毛利率口径。",
                  "营收与毛利率同比", cards=("M:049",)),
        ]
    else:
        items = [_cash_conversion(rows), _deduct_ratio(rows), _margin_squeeze(rows)]
    items += [_turnaround(rows), _leverage(rows), _expenses(rows)]
    if not any(_num(row, "total_assets") is not None for row in rows):
        reason = ("尚未取到资产负债表科目，点“刷新财务”可补齐。" if market == "CN"
                  else "港股、美股暂未接入资产负债表科目。")
        items.append(_item("balance_sheet", "资产负债表科目", "missing", reason,
                           "应收、存货、合同负债、货币资金、有息负债、流动资产与负债、总资产与权益", cards=("M:040",)))
        return items
    return items + [_receivables(rows), _inventory(rows), _net_cash(rows), _liquidity(rows), _dupont(rows)]


def classify_industry(industry, current_pe):
    match = re.match(r"([A-Z])(\d{2})", industry or "")
    if match and match[1] == "J":
        return "financial"
    if current_pe is None or current_pe <= 0:
        return "loss"
    if match and (match[1] == "B" or match[0] in CYCLICAL_PREFIXES):
        return "cyclical"
    return "general"


METRIC_ROLES = {
    # category: {metric: (role, note, cards)}
    "financial": {
        "pb_mrq": ("primary", "银行、券商、保险以净资产赚钱，默认看 PB 分位（卡片 049）。", ["M:047", "M:049"]),
        "pe_ttm": ("secondary", "银行利润可经拨备跨期调节，PE 仅作参考。", ["M:049"]),
        "ps_ttm": ("not_applicable", "金融企业不用 PS。", ["M:047"]),
    },
    "cyclical": {
        "pb_mrq": ("primary", "周期资源股默认看 PB 分位。", ["M:047"]),
        "pe_ttm": ("secondary", "周期顶部利润最高时 PE 反而最低，低 PE 不等于便宜；应改用中周期正常化盈利（卡片 046）。", ["M:046"]),
        "ps_ttm": ("secondary", "PS 仅作参考。", ["M:047"]),
    },
    "loss": {
        "ps_ttm": ("primary", "最近 12 个月亏损，PE 失效，可看 PS，并核对收入质量（卡片 047、048）。", ["M:047", "M:048"]),
        "pe_ttm": ("not_applicable", "亏损时 PE 为负，分位不适用。", ["M:046"]),
        "pb_mrq": ("secondary", "PB 仅作参考。", ["M:047"]),
    },
    "general": {
        "pe_ttm": ("primary", "终局天花板不变时，利润每增长一年合理 PE 都会下移，历史 PE 分位外推不成立，只作位置参考（卡片 046）。", ["M:046", "M:047"]),
        "pb_mrq": ("secondary", "PB 仅作参考。", ["M:047"]),
        "ps_ttm": ("secondary", "PS 只宜在毛利率与增速相近的同行间比较（卡片 047）。", ["M:047"]),
    },
}
METRIC_LABELS = {"pe_ttm": "PE（TTM）", "pb_mrq": "PB（MRQ）", "ps_ttm": "PS（TTM）"}


def _quantile(values, q):
    ordered = sorted(values)
    position = (len(ordered) - 1) * q
    low, high = math.floor(position), math.ceil(position)
    return ordered[low] + (ordered[high] - ordered[low]) * (position - low)


def _window(points, latest_day, current, years):
    cutoff = latest_day - timedelta(days=round(365.25 * years))
    values = [(day, value) for day, value in points if day >= cutoff]
    if not values:
        return None
    observed = [value for _, value in values]
    first = values[0][0]
    covered = (latest_day - first).days / 365.25
    return {
        "years": years, "start": first.isoformat(), "end": values[-1][0].isoformat(), "count": len(observed),
        "coveredYears": round(covered, 1), "short": covered < years * 0.8,
        "percentile": round(sum(1 for value in observed if value <= current) / len(observed) * 100, 1)
        if current is not None and current > 0 else None,
        "min": round(min(observed), 3), "p20": round(_quantile(observed, 0.2), 3), "median": round(median(observed), 3),
        "p80": round(_quantile(observed, 0.8), 3), "max": round(max(observed), 3),
    }


def valuation_bands(rows):
    """Percentile of the latest PE/PB/PS within 5- and 10-year windows of valid positive observations."""
    by_day = {}
    for row in rows or []:
        try:
            day = date.fromisoformat(str(row.get("trade_date"))[:10])
        except ValueError:
            continue
        if day not in by_day or (row.get("industry") and not by_day[day].get("industry")):
            by_day[day] = row
    if not by_day:
        return None
    days = sorted(by_day)
    latest_day, latest = days[-1], by_day[days[-1]]
    industry = next((by_day[day].get("industry") for day in reversed(days) if by_day[day].get("industry")), None)
    current_pe = _num(latest, "pe_ttm")
    category = classify_industry(industry, current_pe)
    metrics = []
    for key in ("pe_ttm", "pb_mrq", "ps_ttm"):
        role, note, cards = METRIC_ROLES[category][key]
        points = [(day, _num(by_day[day], key)) for day in days if (_num(by_day[day], key) or 0) > 0]
        current = _num(latest, key)
        metrics.append({
            "metric": key, "label": METRIC_LABELS[key], "role": role, "note": note, "cards": cards,
            "current": round(current, 3) if current is not None else None,
            "windows": [] if role == "not_applicable" else
            [window for window in (_window(points, latest_day, current, years) for years in (5, 10)) if window],
        })
    step = max(1, len(days) // 520)
    sampled = days[::step]
    if sampled[-1] != latest_day:
        sampled.append(latest_day)
    series = [{"date": day.isoformat(), **{key: (round(_num(by_day[day], key), 3) if (_num(by_day[day], key) or 0) > 0 else None)
                                           for key in ("pe_ttm", "pb_mrq", "ps_ttm")}} for day in sampled]
    return {
        "category": category, "categoryLabel": CATEGORY_LABELS[category], "industry": industry,
        "classificationSource": "证监会行业分类，BaoStock", "asOf": latest_day.isoformat(),
        "sourceName": latest.get("source_name"), "observations": len(days), "metrics": metrics, "series": series,
    }
