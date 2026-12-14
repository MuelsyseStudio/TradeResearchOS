"""Lane 3B catalog and executable default specs for private-fund strategies."""

from __future__ import annotations

from copy import deepcopy

from ..core.factor_engine import FACTOR_CATALOG

_COMMON = {
    "strategyMode": "quant_multi_factor", "universeMode": "panel_quant", "freq": "1d",
    "matchMode": "next_open", "portfolioMode": "long_only", "initialCash": 1_000_000,
    "maxAdvParticipation": 0.10, "impactCoeffBps": 12, "driftBandPct": 0.02,
    "maxGrossExposure": 0.95, "maxPositionPct": 0.15, "excludeSt": True,
    "minListDays": 60, "minFactorCoverage": 0.5,
}

_TEMPLATES = (
    {
        "id": "pf_multifactor_index_enh",
        "name": "多因子指数增强轮动",
        "description": "动量、估值、已披露质量和低波动综合排序，行业与规模中性化，15/25 名排位缓冲。",
        "settings": {
            "factorWeights": {"mom_60d": 0.25, "mom_20d": 0.15, "ep_ttm": 0.15, "bp_mrq": 0.10,
                              "roe_pit": 0.15, "gross_margin_pit": 0.10, "vol_20d": 0.10},
            "neutralizeIndustry": True, "neutralizeSize": True, "rebalanceDays": 10,
            "buyTopN": 15, "holdTopM": 25, "maxSectorPct": 0.25, "allocator": "equal_weight",
        },
    },
    {
        "id": "pf_momentum_regime",
        "name": "趋势动量 + 大盘择时轮动",
        "description": "60/20日动量与突破，基准趋势或波动恶化时降仓，采用反波动率加权。",
        "settings": {
            "factorWeights": {"mom_60d": 0.45, "mom_20d": 0.30, "breakout_20d": 0.25},
            "allocator": "inverse_volatility", "volLookback": 20, "regimeMaWindow": 120,
            "regimeVolCap": 0.35, "defensiveExposure": 0.30, "ddReduceTriggerPct": 0.15,
            "ddReduceFactor": 0.5, "ddRecoverPct": 0.08, "rebalanceSchedule": "weekly",
            "buyTopN": 12, "holdTopM": 20,
        },
        "marketSettings": {"US": {"defensiveSymbol": "SHY.US"}},
    },
    {
        "id": "pf_garp_quality",
        "name": "GARP 基本面质量成长轮动",
        "description": "按披露时点纳入 ROE、增速、研发强度与盈利收益率，月度按分数调仓。",
        "settings": {
            "factorWeights": {"roe_pit": 0.25, "rev_yoy_pit": 0.20, "profit_yoy_pit": 0.20,
                              "ep_ttm": 0.25, "rd_intensity_pit": 0.10},
            "filters": [{"field": "roe_pit", "op": ">=", "value": 8}],
            "allocator": "score_weighted", "rebalanceSchedule": "monthly",
            "buyTopN": 15, "holdTopM": 25, "maxSectorPct": 0.30,
        },
    },
    {
        "id": "pf_short_reversal",
        "name": "短期反转 / 统计套利",
        "description": "5日反转与低 RSI，每 3 个交易日调仓，美股支持等量多空。",
        "settings": {
            "factorWeights": {"rev_5d": 0.65, "rsi_14": 0.35}, "allocator": "equal_weight",
            "rebalanceDays": 3, "buyTopN": 12, "holdTopM": 18, "minPrice": 3,
        },
        "marketSettings": {
            "CN": {"filters": [{"field": "turnover_20d", "op": ">=", "value": 0.5}], "minAmountWan": 3000},
            "US": {"minAmountWan": 500},
        },
        "variants": {"usLongShort": {"market": "US", "portfolioMode": "long_short",
                                     "longGross": 1, "shortGross": 1, "maxGrossExposure": 2,
                                     "shortTopN": 12, "shortHoldTopM": 18}},
    },
    {
        "id": "pf_etf_risk_parity",
        "name": "行业 / 大类 ETF 风险平价轮动",
        "description": "筛选趋势向上的行业或大类 ETF，以 ERC 配置并设 10% 年化波动率目标。",
        "settings": {
            "factorWeights": {"mom_60d": 0.7, "mom_20d": 0.3},
            "filters": [{"field": "mom_60d", "op": ">", "value": 0}],
            "allocator": "risk_parity", "targetAnnualVol": 0.10, "volLookback": 60,
            "rebalanceSchedule": "monthly", "buyTopN": 8, "holdTopM": 12,
            "maxPositionPct": 0.30, "maxSectorPct": 0.45, "minAmountWan": 100,
        },
        "marketSettings": {"CN": {"universeId": "cn_etf"}, "US": {"universeId": "us_etf"}},
    },
    {
        "id": "main_wave_trailing_hold",
        "name": "主升顺趋势移动止盈",
        "description": "趋势启动确认后顺势持股，不因 RSI 或短期超买提前止盈；仅在跌破短期均线或触发 2N ATR 追踪止损等客观转弱信号时离场。",
        "settings": {
            "factorWeights": {
                "ma_bull_score": 0.30,
                "mom_20d": 0.30,
                "mom_60d": 0.20,
                "breakout_20d": 0.20,
            },
            "filters": [
                {"field": "bias_5d", "op": ">=", "value": 0},
                {"field": "bias_20d", "op": ">=", "value": 0},
            ],
            "allocator": "score_weighted",
            "rebalanceSchedule": "interval",
            "rebalanceDays": 3,
            "buyTopN": 10,
            "holdTopM": 25,
            "driftBandPct": 0.05,
            "maxPositionPct": 0.20,
            "maxSectorPct": 0.35,
            "volLookback": 20,
            "regimeMaWindow": 20,
            "regimeVolCap": 0.40,
            "defensiveExposure": 0.35,
            "ddReduceTriggerPct": 0.15,
            "ddReduceFactor": 0.5,
            "ddRecoverPct": 0.07,
            "risk": {
                "maxPositionPct": 0.20,
                "maxTotalExposurePct": 0.95,
                "maxSectorPct": 0.35,
                "maxHoldings": 10,
                "stopLossPct": 0.08,
                "takeProfitPct": None,
                "trailingAtrMult": 2.0,
                "maxDrawdownHaltPct": 0.20,
            },
        },
        "marketSettings": {"US": {"defensiveSymbol": "SHY.US"}},
    },
)


def get_private_fund_templates():
    items = []
    for template in _TEMPLATES:
        defaults = {}
        for market, pool in (("CN", "cn_hs300"), ("US", "us_sp500")):
            defaults[market] = {
                **_COMMON, "market": market, "universeId": pool, "strategyId": template["id"],
                "strategyName": template["name"], "minAmountWan": 1000 if market == "CN" else 250,
                **template["settings"], **template.get("marketSettings", {}).get(market, {}),
            }
        items.append({"id": template["id"], "name": template["name"], "description": template["description"],
                      "defaults": defaults, "variants": template.get("variants", {})})
    return deepcopy(items)


def get_template_catalog():
    return {"ok": True, "templates": get_private_fund_templates(),
            "factors": deepcopy(FACTOR_CATALOG), "factorCount": len(FACTOR_CATALOG)}
