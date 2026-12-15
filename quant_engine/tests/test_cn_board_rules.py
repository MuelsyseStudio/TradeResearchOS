"""S2-03 Python CN board symbol normalization, price-limit rules, and volume unit alignment."""

from __future__ import annotations

import pytest

from quant_engine.protocol import (
    canonical_to_baostock,
    canonical_to_eastmoney_secid,
    canonical_to_yfinance,
    classify_cn_symbol,
    get_cn_board_price_limit_pct,
    get_cn_price_limit_ratio,
    infer_cn_board_type,
    is_cn_bse_symbol,
    is_cn_chinext_symbol,
    is_cn_star_symbol,
    is_st_stock_name,
    normalize_symbol,
)
from quant_engine.storage.importers.volume_unit_contract import (
    normalize_volume,
    resolve_volume_unit_contract,
)


@pytest.mark.parametrize(
    ("raw", "expected_sym", "expected_secid", "expected_bs", "expected_yf"),
    [
        # BSE 920xxx must NEVER be masked by "9" into .SH
        ("920001", "920001.BJ", "0.920001", "bj.920001", "920001.BJ"),
        ("920118", "920118.BJ", "0.920118", "bj.920118", "920118.BJ"),
        ("0.920001", "920001.BJ", "0.920001", "bj.920001", "920001.BJ"),
        ("bj920001", "920001.BJ", "0.920001", "bj.920001", "920001.BJ"),
        ("bj.920118", "920118.BJ", "0.920118", "bj.920118", "920118.BJ"),
        # Legacy BSE prefixes 43*/83*/87* -> .BJ
        ("430047", "430047.BJ", "0.430047", "bj.430047", "430047.BJ"),
        ("830799", "830799.BJ", "0.830799", "bj.830799", "830799.BJ"),
        ("870204", "870204.BJ", "0.870204", "bj.870204", "870204.BJ"),
        ("0.430047", "430047.BJ", "0.430047", "bj.430047", "430047.BJ"),
        ("0.830799", "830799.BJ", "0.830799", "bj.830799", "830799.BJ"),
        ("0.870204", "870204.BJ", "0.870204", "bj.870204", "870204.BJ"),
        # BSE North-50 index 899050 -> .BJ
        ("899050", "899050.BJ", "0.899050", "bj.899050", "899050.BJ"),
        ("0.899050", "899050.BJ", "0.899050", "bj.899050", "899050.BJ"),
        # Only 900* maps to SH B-share (.SH)
        ("900901", "900901.SH", "1.900901", "sh.900901", "900901.SS"),
        ("1.900901", "900901.SH", "1.900901", "sh.900901", "900901.SS"),
        ("sh900957", "900957.SH", "1.900957", "sh.900957", "900957.SS"),
        # STAR & STAR CDR (688*/689*) -> .SH
        ("688981", "688981.SH", "1.688981", "sh.688981", "688981.SS"),
        ("689009", "689009.SH", "1.689009", "sh.689009", "689009.SS"),
        # ChiNext (300*/301*) & SZ B-share (200*) -> .SZ
        ("300750", "300750.SZ", "0.300750", "sz.300750", "300750.SZ"),
        ("301252", "301252.SZ", "0.301252", "sz.301252", "301252.SZ"),
        ("200002", "200002.SZ", "0.200002", "sz.200002", "200002.SZ"),
        # SH/SZ mainboard
        ("600519", "600519.SH", "1.600519", "sh.600519", "600519.SS"),
        ("000002", "000002.SZ", "0.000002", "sz.000002", "000002.SZ"),
    ],
)
def test_cn_symbol_normalization_and_converters(raw, expected_sym, expected_secid, expected_bs, expected_yf):
    sym, mkt = normalize_symbol(raw)
    assert (sym, mkt) == (expected_sym, "CN")
    assert normalize_symbol(raw, "CN") == (expected_sym, "CN")
    assert canonical_to_eastmoney_secid(raw) == expected_secid
    assert canonical_to_baostock(raw) == expected_bs
    assert canonical_to_yfinance(raw) == expected_yf


@pytest.mark.parametrize(
    ("symbol", "expected_board", "expected_market", "is_20cm", "is_30cm"),
    [
        ("920001", "BSE", "BJ", False, True),
        ("0.920001", "BSE", "BJ", False, True),
        ("bj920118", "BSE", "BJ", False, True),
        ("430047.BJ", "BSE", "BJ", False, True),
        ("830799", "BSE", "BJ", False, True),
        ("870204", "BSE", "BJ", False, True),
        ("900901", "B_SHARE", "SH", False, False),
        ("200002", "B_SHARE", "SZ", False, False),
        ("688981.SH", "STAR", "SH", True, False),
        ("689009", "STAR_CDR", "SH", True, False),
        ("1.689009", "STAR_CDR", "SH", True, False),
        ("300750", "CHINEXT", "SZ", True, False),
        ("0.301252", "CHINEXT", "SZ", True, False),
        ("600519", "MAIN", "SH", False, False),
        ("002415", "SME", "SZ", False, False),
    ],
)
def test_classify_cn_symbol_and_predicates(symbol, expected_board, expected_market, is_20cm, is_30cm):
    info = classify_cn_symbol(symbol)
    assert info["market"] == expected_market
    assert info["board"] == expected_board
    assert info["is_20cm"] is is_20cm
    assert info["is_30cm"] is is_30cm
    assert is_cn_bse_symbol(symbol) is is_30cm
    assert is_cn_star_symbol(symbol) is (expected_board in ("STAR", "STAR_CDR"))
    assert is_cn_chinext_symbol(symbol) is (expected_board == "CHINEXT")
    expected_inferred = "STAR" if expected_board == "STAR_CDR" else ("MAIN" if expected_board in ("SME", "B_SHARE") else expected_board)
    assert infer_cn_board_type(symbol) == expected_inferred


def test_st_name_word_boundary_detection():
    for st_name in ("ST康美", "*ST华微", "SST秋林", "S*ST前锋", "*ST 某某"):
        assert is_st_stock_name(st_name) is True
    for clean_name in ("贵州茅台", "FAST科技", "NIST安全", "STARLINK通信", "TEST股票", ""):
        assert is_st_stock_name(clean_name) is False


@pytest.mark.parametrize(
    ("symbol", "name", "is_st", "expected_pct"),
    [
        # BSE (43/83/87/92): ALWAYS 30% including ST/*ST
        ("920001.BJ", "北交样本", False, 30.0),
        ("920001", "*ST北交", True, 30.0),
        ("0.920118", "ST北交", False, 30.0),
        ("430047.BJ", "*ST贝特", True, 30.0),
        ("830799", "艾融软件", False, 30.0),
        ("870204", "ST某某", True, 30.0),
        # STAR (688*, 689* CDR) & ChiNext (300*, 301*): ALWAYS 20% including ST/*ST
        ("688981.SH", "中芯国际", False, 20.0),
        ("688981.SH", "*ST科创", True, 20.0),
        ("689009.SH", "九号公司", False, 20.0),
        ("689009", "*ST九号", True, 20.0),
        ("1.689009", "ST九号", False, 20.0),
        ("300750.SZ", "宁德时代", False, 20.0),
        ("300750", "*ST创业", True, 20.0),
        ("301252.SZ", "同星科技", False, 20.0),
        ("0.301252", "ST同星", False, 20.0),
        # Mainboard ST/*ST: 5%
        ("600519.SH", "*ST样本", False, 5.0),
        ("600519.SH", "普通名称", True, 5.0),
        ("000002.SZ", "ST万科", False, 5.0),
        ("002415.SZ", "*ST海康", True, 5.0),
        ("900901.SH", "ST仪电B", False, 5.0),
        ("200002.SZ", "*ST深B", True, 5.0),
        # Mainboard normal: 10%
        ("600519.SH", "贵州茅台", False, 10.0),
        ("000002.SZ", "万科A", False, 10.0),
        ("900901", "仪电B股", False, 10.0),
        ("200002", "万科B", False, 10.0),
        ("600519.SH", "FAST科技", False, 10.0),
    ],
)
def test_statutory_cn_price_limit_rules(symbol, name, is_st, expected_pct):
    assert get_cn_board_price_limit_pct(symbol, name=name, is_st=is_st) == expected_pct
    assert get_cn_price_limit_ratio(symbol, name=name, is_st=is_st) == pytest.approx(expected_pct / 100.0)


def test_volume_unit_contract_aligns_bse_920_b_share_900_and_bse_index():
    # BSE 920xxx / 43*/83*/87* across Eastmoney secid & bare 6-digit resolve to BSE board, 100x lot->share
    for sym in ("920001", "920001.BJ", "0.920001", "bj920001", "0.430047", "0.830799", "0.870204"):
        for provider in ("eastmoney", "tencent", "tencent_mirror"):
            c = resolve_volume_unit_contract(sym, provider, "kline")
            assert c.board == "BSE", f"{sym} via {provider} expected board=BSE, got {c.board}"
            assert c.raw_unit == "lot"
            assert c.multiplier == 100.0
            assert normalize_volume(12, c) == 1200.0

    # BSE North-50 index 0.899050 / 899050 must be recognized as INDEX (multiplier=1.0), NOT SZ stock!
    for idx_sym in ("899050", "899050.BJ", "0.899050", "bj899050"):
        for provider in ("eastmoney", "tencent"):
            c = resolve_volume_unit_contract(idx_sym, provider, "kline")
            assert c.board == "INDEX"
            assert c.raw_unit == "share"
            assert c.multiplier == 1.0

    # SH B-share 900901 -> MAIN (NOT BSE), 100x
    for b_sym in ("900901", "900901.SH", "1.900901"):
        c = resolve_volume_unit_contract(b_sym, "eastmoney", "kline")
        assert c.board == "MAIN"
        assert c.multiplier == 100.0

    # STAR & STAR CDR 688*/689* -> STAR, Tencent=share(1x), Eastmoney=lot(100x)
    for star_sym in ("688981", "689009", "1.689009", "sh689009"):
        c_tx = resolve_volume_unit_contract(star_sym, "tencent", "kline")
        c_em = resolve_volume_unit_contract(star_sym, "eastmoney", "kline")
        assert c_tx.board == "STAR" and c_tx.multiplier == 1.0 and c_tx.raw_unit == "share"
        assert c_em.board == "STAR" and c_em.multiplier == 100.0 and c_em.raw_unit == "lot"

    # ChiNext 300*/301* -> CHINEXT, 100x
    for cyb_sym in ("300750", "0.300750", "301252", "sz301252"):
        c = resolve_volume_unit_contract(cyb_sym, "tencent", "kline")
        assert c.board == "CHINEXT"
        assert c.multiplier == 100.0
