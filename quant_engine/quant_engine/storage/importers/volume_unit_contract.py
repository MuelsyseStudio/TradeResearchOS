"""Provider quantities at ingestion. DuckDB bars_daily.volume is always in shares."""
from dataclasses import asdict, dataclass
from math import isfinite
import re

from ...protocol import infer_cn_board_type, is_cn_bse_symbol, is_cn_star_symbol, normalize_symbol
from .baostock_sync import CN_INDEX_CODES

VOLUME_CONTRACT_VERSION = 1


@dataclass(frozen=True)
class VolumeUnitContract:
    symbol: str
    board: str
    provider: str
    endpoint: str
    freq: str
    raw_unit: str
    target_unit: str
    multiplier: float

    def to_dict(self):
        return {**asdict(self), "rawUnit": self.raw_unit, "targetUnit": self.target_unit}


def resolve_volume_unit_contract(symbol, provider, endpoint, freq="1d", market="CN",
                                 target_unit="share", *, is_index=False, board=None):
    market = market.upper()
    provider = provider.lower()
    if provider not in {"eastmoney", "tencent", "tencent_mirror"} or target_unit not in {"lot", "share"}:
        raise ValueError("Unknown provider or target volume unit")
    code = symbol.strip().upper()
    prefixed = re.fullmatch(r"(SH|SZ|BJ)\.?([0-9]{6})", code)
    if prefixed:
        code = f"{prefixed[2]}.{prefixed[1]}"
    elif re.fullmatch(r"[01]\.[0-9]{6}", code):
        raw_digits = code[2:]
        if code.startswith("1."):
            code = f"{raw_digits}.SH"
        elif is_cn_bse_symbol(raw_digits, market) or raw_digits.startswith("899"):
            code = f"{raw_digits}.BJ"
        else:
            code = f"{raw_digits}.SZ"
    elif market == "CN" and re.fullmatch(r"[0-9]{6}", code):
        code, _ = normalize_symbol(code, "CN")
    index = (is_index or board == "INDEX" or code in CN_INDEX_CODES
             or bool(re.fullmatch(r"000[0-9]{3}\.SH|399[0-9]{3}\.SZ|899[0-9]{3}\.BJ", code)))
    stock = market == "CN" and not index
    lots = stock and (provider == "eastmoney" or not is_cn_star_symbol(code, market))
    multiplier = 100.0 if lots else 1.0
    if target_unit == "lot" and stock:
        multiplier /= 100.0
    board = "INDEX" if index else board or (infer_cn_board_type(code) if stock else market)
    return VolumeUnitContract(symbol, board, provider, endpoint, freq, "lot" if lots else "share",
                              target_unit, multiplier)


def normalize_volume(value, contract=None, **kwargs):
    contract = contract or resolve_volume_unit_contract(**kwargs)
    return float(value) * contract.multiplier


def tencent_amount(row, close, shares):
    try:
        wan = float(row[8])
    except (IndexError, TypeError, ValueError):
        wan = 0.0
    return wan * 10000.0 if isfinite(wan) and wan > 0 else round(close * shares, 2)
