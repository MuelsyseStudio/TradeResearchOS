"""Snapshot resolution and resumable daily market downloads."""

from __future__ import annotations

import csv
import io
import json
import re
import struct
from contextlib import nullcontext
from datetime import date, datetime, timedelta

import requests

from ...protocol import validate_edition_asset_inputs
from ..calendar import market_zone
from ..cn_universes import CN_ETFS
from ..download_coverage import expected_bar_days, first_unconfirmed_day, manual_daily_gaps, missing_ranges, valid_daily_days
from .baostock_sync import BaostockSession, CN_INDEX_CODES, sync_baostock_symbol, sync_cn_calendar_baostock
try:
    from .yfinance_sync import sync_yfinance_batch
except ImportError:
    sync_yfinance_batch = None

SP500_CSV = "https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv"
ISHARES_IWM_CSV = "https://www.ishares.com/us/products/239710/ishares-russell-2000-etf/latest-holdings.csv"
CSI_SH_XLS_URL = "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000001cons.xls"
CSI_KC50_XLS_URL = "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000688cons.xls"
CSI_ZZ1000_XLS_URL = "https://oss-ch.csindex.com.cn/static/html/csindex/public/uploads/file/autofile/cons/000852cons.xls"
CNINDEX_CYB_XLS_URL = "https://www.cnindex.com.cn/sample-detail/download?indexcode=399006"
NASDAQ_WEIGHTING_URL = "https://indexes.nasdaqomx.com/Index/WeightingData"
YFIUA_CONSTITUENTS_URL = "https://yfiua.github.io/index-constituents/constituents-{slug}.json"
AASTOCKS_HK_CON_URL = "http://www.aastocks.com/tc/stocks/market/index/hk-index-con.aspx?index={index}"
_HTTP_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
# Bundled symbol/sector snapshot from the dataset above, retrieved 2026-11-28.
SP500_SECTORS = {
    "Industrials": (
        "MMM AOS ALLE AME ADP AXON BE BA BR CHRW CARR CAT CTAS FIX CPRT CSX CMI DE DAL DOV DD ETN EME "
        "EMR EFX EXPD FAST FDX FDXF FERG FTV GE GEV GNRC GD HONA HON HWM HUBB HII IEX ITW IR JBHT J "
        "JCI LHX LDOS LII LMT MAS NDSN NSC NOC ODFL OTIS PCAR PH PAYX PNR PWR RSG ROK ROL RTX SNA LUV "
        "SWK TXT TT TDG UBER UNP UAL UPS URI VLTO VRSK VRT GWW WAB WM XYL"
    ),
    "Health Care": (
        "ABT ABBV A ALGN AMGN BAX BDX TECH BIIB BSX BMY CAH COR CNC CRL CI COO CVS DHR DVA DXCM EW ELV "
        "GEHC GILD HCA HSIC HUM IDXX ILMN INCY PODD ISRG IQV JNJ LH LLY MCK MDT MRK MTD MRNA PFE DGX "
        "REGN RMD RVTY SOLV STE SYK TMO UNH UHS VEEV VRTX VTRS WAT WST ZBH ZTS"
    ),
    "Information Technology": (
        "ACN ADBE AMD AKAM APH ADI AAPL AMAT ANET ADSK AVGO CDNS CDW CIEN CSCO CTSH COHR GLW CRWD DDOG "
        "DELL P FFIV FICO FSLR FLEX FTNT IT GEN GDDY HPE HPQ IBM INTC INTU JBL KEYS KLAC LRCX LITE "
        "MRVL MCHP MU MSFT MPWR MSI NTAP NVDA NXPI OKTA ON ORCL PLTR PANW PTC Q QCOM ROP CRM SNDK STX "
        "NOW SWKS SMCI SNPS TEL TDY TER TXN TRMB TWLO TYL VRSN WDC WDAY ZBRA"
    ),
    "Utilities": (
        "AES LNT AEE AEP AWK ATO CNP CMS ED CEG D DTE DUK EIX ETR EVRG ES EXC FE NEE NI NRG PCG PNW "
        "PPL PEG SRE SO VST WEC XEL"
    ),
    "Financials": (
        "AFL ALL AXP AIG AMP AON APO ACGL ARES AJG AIZ BAC BRK.B BLK BX XYZ BNY BRO COF CBOE SCHW CB "
        "CINF C CFG CME COIN CPAY ERIE EG FDS FIS FITB FISV BEN GPN GL GS HIG HBAN IBKR ICE IVZ JKHY "
        "JPM KEY KKR L MTB MRSH MA MET MCO MS MSCI NDAQ NTRS PYPL PNC PFG PGR PRU RJF RF HOOD SPGI STT "
        "SYF TROW TRV TFC USB V WRB WFC WTW"
    ),
    "Materials": (
        "APD ALB AMCR AVY BALL CF CRH DOW ECL FCX IFF IP LIN LYB MLM MOS NEM NUE PKG PPG SHW SW STLD "
        "VMC"
    ),
    "Consumer Discretionary": (
        "ABNB AMZN APTV AZO BBY BKNG CCL CVNA CMG DRI DECK DPZ DASH DHI EBAY EXPE F GRMN GM GPC HAS "
        "HLT HD LVS LEN LOW LULU MAR MCD MGM NKE NCLH NVR ORLY PHM RL ROST RCL SBUX TPR TSLA TJX TSCO "
        "ULTA WSM WYNN YUM"
    ),
    "Real Estate": (
        "ARE AMT BXP CPT CBRE CSGP CCI DLR EQIX ESS EXR FRT DOC HST INVH IRM KIM MAA PLD PSA O REG "
        "SBAC SPG UDR VTR VICI VMRK WELL WY"
    ),
    "Communication Services": (
        "GOOGL GOOG APP T CHTR CMCSA ECHO FOXA FOX LYV META NFLX NWSA NWS OMC RDDT SKYD TMUS TTWO TKO "
        "VZ DIS"
    ),
    "Consumer Staples": (
        "MO ADM BF.B BG CASY CHD CLX KO CL STZ COST DG DLTR EL GIS HSY HRL KDP KMB KHC KR MKC MDLZ "
        "MNST PEP PM PG SJM SYY TGT TSN VYLR WMT"
    ),
    "Energy": (
        "APA BKR CVX COP DVN FANG EOG EQT EXE XOM HAL KMI MPC OXY OKE PSX SLB TRGP TPL VLO WMB"
    ),
}

# Nasdaq's published company breakdown, 2026-08-17.
# https://www.nasdaq.com/articles/global-indexes/nasdaq-100-index
NDX100 = (
    "AAPL ABNB ADBE ADI ADP ADSK AEP ALAB ALNY AMAT AMD AMGN AMZN APP ARM ASML AVGO AXON BKNG BKR "
    "CCEP CDNS CEG CMCSA COST CPRT CRWD CRWV CSCO CSX CTAS DASH DDOG DXCM EXC FANG FAST FER FTNT "
    "GEHC GILD GOOG GOOGL HON HONA IDXX INTC INTU ISRG KDP KHC KLAC LIN LITE LRCX MAR MCHP MDLZ "
    "MELI META MNST MPWR MRVL MSFT MSTR MU NBIS NFLX NVDA NXPI ODFL ORLY PANW PAYX PCAR PDD PEP "
    "PLTR PYPL QCOM REGN RKLB ROP ROST SBUX SHOP SNDK SNPS SPCX STX TER TMUS TRI TSLA TTWO TXN "
    "VRTX WBD WDAY WDC WMT XEL"
)
NDX_EXTRA_SECTORS = {
    "ALAB": "Information Technology", "ALNY": "Health Care", "ARM": "Information Technology",
    "ASML": "Information Technology", "CCEP": "Consumer Staples", "CRWV": "Information Technology",
    "FER": "Industrials", "MELI": "Consumer Discretionary", "MSTR": "Information Technology",
    "NBIS": "Information Technology", "PDD": "Consumer Discretionary", "RKLB": "Industrials",
    "SHOP": "Information Technology", "SPCX": "Industrials", "TRI": "Industrials",
    "WBD": "Communication Services",
}
US_ETFS = {
    "Broad Equity": "SPY QQQ IWM DIA VTI VOO",
    "Information Technology": "XLK SMH SOXX", "Financials": "XLF", "Energy": "XLE",
    "Health Care": "XLV", "Industrials": "XLI", "Consumer Discretionary": "XLY",
    "Consumer Staples": "XLP", "Utilities": "XLU", "Materials": "XLB", "Real Estate": "XLRE",
    "Communication Services": "XLC", "Gold": "GLD", "Treasuries": "TLT IEF SHY",
    "High Yield Bonds": "HYG", "Thematic Equity": "ARKK",
}
# Bundled verified 2026-12 snapshots for DJIA (30), PHLX Semiconductor SOX (30), and HK flagship indices.
DJI30 = (
    "AAPL AMGN AMZN AXP BA CAT CRM CSCO CVX DIS GOOGL GS HD HON IBM JNJ JPM KO MCD MMM MRK MSFT "
    "NKE NVDA PG SHW TRV UNH V WMT"
)
SOX30 = (
    "ADI ALAB AMAT AMD ARM ASML AVGO COHR CRDO ENTG GFS INTC KLAC LRCX LSCC MCHP MPWR MRVL MTSI "
    "MU NVDA NXPI ON Q QCOM SITM TER TSEM TSM TXN"
)
SOX_EXTRA_SECTORS = {
    "ALAB": "Information Technology", "ARM": "Information Technology", "ASML": "Information Technology",
    "COHR": "Information Technology", "CRDO": "Information Technology", "ENTG": "Information Technology",
    "GFS": "Information Technology", "LSCC": "Information Technology", "MTSI": "Information Technology",
    "Q": "Information Technology", "SITM": "Information Technology", "TSEM": "Information Technology",
    "TSM": "Information Technology",
}
HK_HSI = (
    "00001 00002 00003 00005 00006 00012 00016 00027 00066 00101 00175 00241 00267 00285 00288 "
    "00291 00300 00316 00322 00386 00388 00669 00688 00700 00728 00762 00823 00836 00857 00868 "
    "00883 00939 00941 00960 00968 00981 00992 01024 01038 01044 01088 01093 01099 01109 01113 "
    "01177 01209 01211 01299 01347 01378 01398 01519 01801 01810 01876 01928 01929 01997 02015 "
    "02020 02057 02269 02313 02318 02319 02331 02338 02359 02382 02388 02600 02618 02628 02688 "
    "02899 03690 03692 03750 03968 03988 03993 06160 06181 06618 06690 06862 09618 09633 09888 "
    "09901 09961 09988 09992 09999"
)
HK_HSTECH = (
    "00020 00100 00241 00285 00300 00700 00981 00992 01024 01211 01347 01698 01810 02015 02382 "
    "02513 03690 06618 06690 09618 09626 09660 09863 09866 09868 09888 09903 09961 09988 09999"
)
HK_HSCEI = (
    "00175 00267 00386 00688 00700 00762 00857 00883 00939 00941 00981 00992 01024 01088 01093 "
    "01109 01211 01288 01378 01398 01658 01801 01810 02015 02020 02057 02313 02318 02328 02423 "
    "02628 02899 03328 03690 03692 03968 03988 06160 06618 09618 09633 09660 09868 09888 09926 "
    "09961 09987 09988 09992 09999"
)
UNIVERSE_MARKETS = (
    dict.fromkeys(
        ("cn_hs300", "cn_zz500", "cn_zz1000", "cn_sh", "cn_cyb", "cn_kc50", "cn_tech", "cn_all", "cn_etf"),
        "CN",
    )
    | dict.fromkeys(("us_sp500", "us_ndx100", "us_dji", "us_sox", "us_iwm", "us_etf", "us_core"), "US")
    | dict.fromkeys(("hk_hsi", "hk_hstech", "hk_hscei", "hk_core"), "HK")
)
BENCHMARKS = {"CN": "000300.SH", "US": "SPY.US", "HK": "HSI.HK"}


def _sector_members(sectors, market, suffix=""):
    return {ticker: {"symbol": ticker.replace(".", "-") + suffix if suffix else ticker, "market": market,
                     "name": ticker, "sector": sector, "industry": sector}
            for sector, tickers in sectors.items() for ticker in tickers.split()}


def _fetch_nasdaq_index_members(index_id, *, min_count, max_count):
    """Fetch official Nasdaq index constituents (e.g. SOX, NDX) for the most recent weekday."""
    today = date.today()
    headers = {"User-Agent": _HTTP_UA, "X-Requested-With": "XMLHttpRequest", "Referer": f"https://indexes.nasdaqomx.com/Index/Weighting/{index_id}"}
    for trust_env in (True, False):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            for back in range(0, 7):
                day = today - timedelta(days=back)
                if day.weekday() >= 5:
                    continue
                resp = sess.post(
                    NASDAQ_WEIGHTING_URL,
                    data={"id": index_id, "tradeDate": f"{day.isoformat()}T00:00:00.000", "timeOfDay": "SOD"},
                    headers=headers,
                    timeout=12,
                )
                if resp.status_code != 200:
                    continue
                rows = resp.json().get("aaData") or []
                out = {}
                for row in rows:
                    sym = str(row.get("Symbol") or "").strip().upper()
                    if re.fullmatch(r"[A-Z][A-Z0-9.-]{0,6}", sym):
                        out[sym] = {
                            "symbol": sym.replace(".", "-") + ".US",
                            "market": "US",
                            "name": str(row.get("Name") or sym).strip(),
                            "sector": SOX_EXTRA_SECTORS.get(sym) if index_id == "SOX" else NDX_EXTRA_SECTORS.get(sym),
                            "industry": SOX_EXTRA_SECTORS.get(sym) if index_id == "SOX" else NDX_EXTRA_SECTORS.get(sym),
                        }
                if min_count <= len(out) <= max_count:
                    return out
        except Exception:
            continue
        finally:
            sess.close()
    return None


def _fetch_yfiua_members(slug, market, *, min_count, max_count):
    url = YFIUA_CONSTITUENTS_URL.format(slug=slug)
    for trust_env in (True, False):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            resp = sess.get(url, headers={"User-Agent": _HTTP_UA}, timeout=12)
            resp.raise_for_status()
            rows = resp.json()
            if not isinstance(rows, list):
                continue
            out = {}
            for row in rows:
                raw_sym = str((row or {}).get("Symbol") or "").strip().upper()
                name = str((row or {}).get("Name") or raw_sym).strip()
                if market == "HK":
                    base = raw_sym.split(".", 1)[0]
                    if base.isdigit():
                        code = base.zfill(5)
                        out[code] = {"symbol": f"{code}.HK", "market": "HK", "name": name}
                elif re.fullmatch(r"[A-Z][A-Z0-9.-]{0,6}", raw_sym):
                    out[raw_sym] = {"symbol": raw_sym.replace(".", "-") + ".US", "market": "US", "name": name}
            if min_count <= len(out) <= max_count:
                return out
        except Exception:
            continue
        finally:
            sess.close()
    return None


def _fetch_aastocks_hk_members(index_code, *, min_count, max_count):
    url = AASTOCKS_HK_CON_URL.format(index=index_code)
    for trust_env in (True, False):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            resp = sess.get(url, headers={"User-Agent": _HTTP_UA}, timeout=12)
            resp.raise_for_status()
            matches = re.findall(r'quote\.aspx\?symbol=(\d{5})["\'][^>]*>\s*(\d{5}\.HK)\s*<', resp.text)
            out = {}
            for code, lbl in matches:
                if lbl == f"{code}.HK" and code not in out:
                    out[code] = {"symbol": f"{code}.HK", "market": "HK", "name": f"{code}.HK"}
            if min_count <= len(out) <= max_count:
                return out
        except Exception:
            continue
        finally:
            sess.close()
    return None


def _fetch_ishares_iwm_members(*, min_count=1500, max_count=2300):
    """Fetch official iShares Russell 2000 ETF (IWM) equity holdings CSV."""
    last_exc = None
    for trust_env in (True, False):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            resp = sess.get(ISHARES_IWM_CSV, headers={"User-Agent": _HTTP_UA}, timeout=25)
            resp.raise_for_status()
            lines = resp.text.lstrip("\ufeff").splitlines()
            hdr_idx = next((i for i, line in enumerate(lines) if line.startswith("Ticker,")), -1)
            if hdr_idx < 0:
                raise ValueError("iShares IWM CSV missing Ticker header")
            out = {}
            for row in csv.DictReader(io.StringIO("\n".join(lines[hdr_idx:]))):
                if (row.get("Asset Class") or "").strip() != "Equity":
                    continue
                raw_tk = (row.get("Ticker") or "").strip().upper()
                if not re.fullmatch(r"[A-Z]{1,5}(?:[ .-][A-Z])?", raw_tk):
                    continue
                norm_tk = re.sub(r"[ .]", "-", raw_tk)
                sec = (row.get("Sector") or "").strip() or None
                out[norm_tk] = {
                    "symbol": norm_tk + ".US",
                    "market": "US",
                    "name": (row.get("Name") or norm_tk).strip(),
                    "sector": sec,
                    "industry": sec,
                }
            if not (min_count <= len(out) <= max_count):
                raise RuntimeError(f"iShares IWM constituent count out of range ({len(out)})")
            return out
        except Exception as exc:
            last_exc = exc
        finally:
            sess.close()
    assert last_exc is not None
    raise last_exc


def _resolve_us(universe_id, live_refresh):
    if universe_id == "us_iwm":
        return list(_fetch_ishares_iwm_members().values())
    sp500 = _sector_members(SP500_SECTORS, "US", ".US")
    if live_refresh and universe_id in {"us_sp500", "us_core"}:
        response = requests.get(SP500_CSV, timeout=20)
        response.raise_for_status()
        live = {row["Symbol"]: {
            "symbol": row["Symbol"].replace(".", "-") + ".US", "market": "US", "name": row["Security"],
            "sector": row["GICS Sector"], "industry": row["GICS Sub-Industry"],
        } for row in csv.DictReader(io.StringIO(response.text))}
        if not 490 <= len(live) <= 515:
            raise ValueError("Unexpected constituent count in S&P 500 refresh")
        sp500 = live
    etfs = _sector_members(US_ETFS, "US", ".US")
    ndx = {ticker: sp500.get(ticker) or {
        "symbol": ticker + ".US", "market": "US", "name": ticker,
        "sector": NDX_EXTRA_SECTORS.get(ticker), "industry": NDX_EXTRA_SECTORS.get(ticker),
    } for ticker in NDX100.split()}
    if live_refresh and universe_id in {"us_ndx100", "us_core"}:
        live_ndx = (
            _fetch_nasdaq_index_members("NDX", min_count=95, max_count=108)
            or _fetch_yfiua_members("nasdaq100", "US", min_count=95, max_count=108)
        )
        if live_ndx:
            ndx = {t: sp500.get(t) or rec for t, rec in live_ndx.items()}
    dji = {ticker: sp500.get(ticker) or {
        "symbol": ticker.replace(".", "-") + ".US", "market": "US", "name": ticker,
    } for ticker in DJI30.split()}
    if live_refresh and universe_id in {"us_dji", "us_core"}:
        live_dji = _fetch_yfiua_members("dowjones", "US", min_count=28, max_count=32)
        if live_dji:
            dji = {t: sp500.get(t) or rec for t, rec in live_dji.items()}
    sox = {ticker: sp500.get(ticker) or {
        "symbol": ticker.replace(".", "-") + ".US", "market": "US", "name": ticker,
        "sector": SOX_EXTRA_SECTORS.get(ticker, "Information Technology"),
        "industry": "Semiconductors",
    } for ticker in SOX30.split()}
    if live_refresh and universe_id in {"us_sox", "us_core"}:
        live_sox = _fetch_nasdaq_index_members("SOX", min_count=28, max_count=32)
        if live_sox:
            sox = {t: sp500.get(t) or rec for t, rec in live_sox.items()}
    return list({"us_sp500": sp500, "us_ndx100": ndx, "us_dji": dji, "us_sox": sox, "us_etf": etfs,
                 "us_core": sp500 | ndx | dji | sox | etfs}[universe_id].values())


def _hk_members_from_codes(codes_str):
    return {
        code: {"symbol": f"{code}.HK", "market": "HK", "name": f"{code}.HK"}
        for code in codes_str.split()
    }


def _resolve_hk(universe_id, live_refresh):
    hsi = _hk_members_from_codes(HK_HSI)
    hstech = _hk_members_from_codes(HK_HSTECH)
    hscei = _hk_members_from_codes(HK_HSCEI)
    if live_refresh and universe_id in {"hk_hsi", "hk_core"}:
        live_hsi = (
            _fetch_aastocks_hk_members("HSI", min_count=75, max_count=110)
            or _fetch_yfiua_members("hsi", "HK", min_count=75, max_count=110)
        )
        if live_hsi:
            hsi = live_hsi
    if live_refresh and universe_id in {"hk_hstech", "hk_core"}:
        live_tech = _fetch_aastocks_hk_members("HSTECH", min_count=28, max_count=35)
        if live_tech:
            hstech = live_tech
    if live_refresh and universe_id in {"hk_hscei", "hk_core"}:
        live_hscei = _fetch_aastocks_hk_members("HSCEI", min_count=45, max_count=55)
        if live_hscei:
            hscei = live_hscei
    return list({"hk_hsi": hsi, "hk_hstech": hstech, "hk_hscei": hscei,
                 "hk_core": hsi | hstech | hscei}[universe_id].values())


def _cn_symbol(code):
    exchange, number = code.lower().split(".")
    return f"{number}.{exchange.upper()}"


def _stock_code(code):
    return bool(re.fullmatch(r"(?:sh\.(?:60|68)|sz\.(?:00|30)|bj\.92)\d{4}|bj\.[48]\d{5}", code))


def _workbook_stream(payload):
    """Extract the regular Workbook stream from CSI's legacy XLS container."""
    if payload[:8] != bytes.fromhex("d0cf11e0a1b11ae1"):
        raise ValueError("Expected a CSI legacy XLS workbook")
    sector_size = 1 << struct.unpack_from("<H", payload, 30)[0]
    fat_count, directory = struct.unpack_from("<II", payload, 44)
    if not 1 <= fat_count <= 109 or sector_size not in (512, 4096):
        raise ValueError("Unsupported XLS allocation table")

    def sector(index):
        start = (index + 1) * sector_size
        return payload[start:start + sector_size]

    fat_ids = struct.unpack_from(f"<{fat_count}I", payload, 76)
    packed_fat = b"".join(sector(index) for index in fat_ids)
    fat = struct.unpack(f"<{len(packed_fat) // 4}I", packed_fat)

    def stream(index):
        blocks, visited = [], set()
        while index != 0xFFFFFFFE:
            if index >= len(fat) or index in visited:
                raise ValueError("Invalid XLS sector chain")
            visited.add(index)
            blocks.append(sector(index))
            index = fat[index]
        return b"".join(blocks)

    entries = stream(directory)
    for start in range(0, len(entries), 128):
        entry = entries[start:start + 128]
        name = entry[:64].decode("utf-16le").split(chr(0), 1)[0]
        if name in {"Workbook", "Book"}:
            first, size = struct.unpack_from("<IQ", entry, 116)
            if size < 4096:
                raise ValueError("Unexpected short CSI Workbook stream")
            return stream(first)[:size]
    raise ValueError("CSI Workbook stream is missing")


def _xls_sst(chunks):
    """Read BIFF8 shared strings, including strings continued across records."""
    count = struct.unpack_from("<I", chunks[0], 4)[0]
    parts = iter(chunks)
    current = next(parts)[8:]

    def read(size):
        nonlocal current
        result = bytearray()
        while size:
            if not current:
                current = next(parts)
            take = min(size, len(current))
            result.extend(current[:take])
            current = current[take:]
            size -= take
        return bytes(result)

    strings = []
    for _ in range(count):
        chars, flags = struct.unpack("<HB", read(3))
        rich = struct.unpack("<H", read(2))[0] if flags & 8 else 0
        extension = struct.unpack("<I", read(4))[0] if flags & 4 else 0
        wide = flags & 1
        segments = []
        while chars:
            if not current:
                current = next(parts)
                wide = read(1)[0] & 1
            width = 1 + wide
            take = min(chars, len(current) // width)
            if take == 0:
                raise ValueError("Invalid CSI shared string boundary")
            raw = read(take * width)
            segments.append(raw.decode("utf-16le" if wide else "latin1"))
            chars -= take
        strings.append("".join(segments))
        read(rich * 4 + extension)
    return strings


def _parse_csi_members(payload):
    workbook = _workbook_stream(payload)
    records = []
    index = 0
    while index + 4 <= len(workbook):
        record, size = struct.unpack_from("<HH", workbook, index)
        index += 4
        records.append((record, workbook[index:index + size]))
        index += size
    sst = next(i for i, (kind, _) in enumerate(records) if kind == 0xFC)
    end = sst + 1
    while end < len(records) and records[end][0] == 0x3C:
        end += 1
    strings = _xls_sst([value for _, value in records[sst:end]])
    rows = {}
    for kind, value in records[end:]:
        if kind == 0xFD:
            row, column, _, shared = struct.unpack_from("<HHHI", value)
            rows.setdefault(row, {})[column] = strings[shared].strip()
    if 0 not in rows:
        raise ValueError("CSI workbook has no headers")
    headers = rows.pop(0)
    code = next((column for column, value in headers.items() if
                 "Constituent Code" in value or "成分券代码" in value or "成份券代码" in value or "样本代码" in value), None)
    name = next((column for column, value in headers.items() if
                 "成分券名称" in value or "成份券名称" in value or "样本简称" in value), None)
    if code is None:
        raise ValueError("CSI workbook lacks a constituent code column")
    members = {}
    for row in rows.values():
        ticker = row.get(code, "")
        if re.fullmatch(r"\d{6}", ticker):
            exchange = "sh" if ticker.startswith(("6", "900")) else "bj" if ticker.startswith(("4", "8", "92")) else "sz"
            members[f"{exchange}.{ticker}"] = row.get(name) or ticker
    return members


def _fetch_official_cn_xls_members(url, label, *, min_count, max_count):
    """Download an official CSI or CNIndex legacy BIFF8 XLS constituent sheet (direct first, then proxy)."""
    last_exc = None
    for trust_env in (False, True):
        sess = requests.Session()
        sess.trust_env = trust_env
        try:
            response = sess.get(url, headers={"User-Agent": _HTTP_UA}, timeout=30)
            response.raise_for_status()
            try:
                members = _parse_csi_members(response.content)
            except (StopIteration, struct.error, IndexError) as exc:
                raise ValueError(f"Could not read the {label} member worksheet") from exc
            if not (min_count <= len(members) <= max_count):
                raise RuntimeError(f"{label} constituent snapshot count out of range ({len(members)})")
            return members
        except Exception as exc:
            last_exc = exc
        finally:
            sess.close()
    assert last_exc is not None
    raise last_exc


def _zz1000():
    return _fetch_official_cn_xls_members(CSI_ZZ1000_XLS_URL, "CSI 1000", min_count=1000, max_count=1000)


def fetch_official_cn_index_roster(universe_id):
    """Fetch official current constituent list for cn_zz1000 / cn_sh / cn_cyb / cn_kc50 without BaoStock."""
    specs = {
        "cn_zz1000": (CSI_ZZ1000_XLS_URL, "CSI 1000", 1000, 1000),
        "cn_sh": (CSI_SH_XLS_URL, "SSE Composite", 1500, 3500),
        "cn_cyb": (CNINDEX_CYB_XLS_URL, "ChiNext Index", 95, 105),
        "cn_kc50": (CSI_KC50_XLS_URL, "STAR 50", 45, 55),
    }
    if universe_id not in specs:
        raise ValueError(f"Unsupported official CN roster universe: {universe_id}")
    url, label, lo, hi = specs[universe_id]
    raw_members = _fetch_official_cn_xls_members(url, label, min_count=lo, max_count=hi)
    return [
        {
            "universe_id": universe_id,
            "symbol": _cn_symbol(bs_code),
            "market": "CN",
            "name": name,
        }
        for bs_code, name in sorted(raw_members.items())
        if _cn_symbol(bs_code) not in CN_INDEX_CODES
    ]


OFFICIAL_CN_XLS_UNIVERSES = frozenset({"cn_zz1000", "cn_sh", "cn_cyb", "cn_kc50"})


def resolve_universe_members(universe_id, end_date, session=None, *, live_refresh=False, start_date=None, basic=None, log_cb=None):
    market = UNIVERSE_MARKETS.get(universe_id)
    if market is None:
        raise ValueError(f"Unknown universe: {universe_id}")
    if market == "US":
        return _resolve_us(universe_id, live_refresh)
    if market == "HK":
        return _resolve_hk(universe_id, live_refresh)
    if universe_id == "cn_etf":
        return list(_sector_members(CN_ETFS, "CN").values())
    if universe_id in OFFICIAL_CN_XLS_UNIVERSES and session is None:
        return fetch_official_cn_index_roster(universe_id)
    if session is None:
        with BaostockSession() as active:
            return resolve_universe_members(universe_id, end_date, active, live_refresh=live_refresh, start_date=start_date, log_cb=log_cb)

    dates = {}
    if universe_id in {"cn_all", "cn_tech"}:
        # A download includes stocks active anywhere in the requested range, including delistings.
        # A point-in-time caller with only an end date gets the roster active on that date.
        catalog = basic if basic is not None else session.query("query_stock_basic")
        names = {}
        for row in catalog.to_dict("records"):
            code, ipo, out = row["code"], row["ipoDate"], row["outDate"]
            if row["type"] != "1" or not code.startswith(("sh.", "sz.")) or not _stock_code(code) or not ipo or ipo > end_date or (out and out < (start_date or end_date)):
                continue
            if universe_id == "cn_tech" and not code.startswith(("sh.688", "sh.689", "sz.30")):
                continue
            names[code] = row["code_name"]
            dates[code] = {"list_date": ipo, "delist_date": out or None}
    elif universe_id in OFFICIAL_CN_XLS_UNIVERSES:
        rows = fetch_official_cn_index_roster(universe_id)
        names = {}
        for r in rows:
            num, suf = r["symbol"].rsplit(".", 1)
            names[f"{suf.lower()}.{num}"] = r["name"]
    else:
        queries = {"cn_hs300": ["query_hs300_stocks"], "cn_zz500": ["query_zz500_stocks"]}
        names = {}
        for method in queries[universe_id]:
            stocks = session.query(method, date=end_date)
            names.update(zip(stocks["code"], stocks["code_name"]))

    try:
        industries = session.query("query_stock_industry", date=end_date)
        by_code = dict(zip(industries["code"], industries["industry"]))
    except (OSError, RuntimeError, KeyError) as exc:
        by_code = {}
        if log_cb:
            log_cb("warning", f"行业分类暂不可用，继续同步行情：{exc}")
    return [{"symbol": _cn_symbol(code), "market": market, "name": name,
             "sector": by_code.get(code), "industry": by_code.get(code), **dates.get(code, {})}
            for code, name in names.items() if _cn_symbol(code) not in CN_INDEX_CODES]


def sync_index_rosters(store, universes=None, *, live_refresh=True, snapshot_date=None):
    """Fast roster-only sync for official CN/US/HK index universes without re-downloading bars."""
    targets = list(universes or ("cn_sh", "cn_cyb", "cn_kc50", "cn_zz1000"))
    snap_date = (
        date.fromisoformat(str(snapshot_date).strip()[:10]).isoformat()
        if snapshot_date and str(snapshot_date).strip()
        else datetime.now().strftime("%Y-%m-%d")
    )
    results = {}
    errors = {}
    for uid in targets:
        market = UNIVERSE_MARKETS.get(uid)
        if not market:
            errors[uid] = f"Unknown universe: {uid}"
            continue
        err = validate_edition_asset_inputs([], market)
        if err:
            errors[uid] = err
            continue
        try:
            if uid in OFFICIAL_CN_XLS_UNIVERSES:
                members = fetch_official_cn_index_roster(uid)
            elif market == "US":
                members = _resolve_us(uid, live_refresh)
            elif market == "HK":
                members = _resolve_hk(uid, live_refresh)
            else:
                members = resolve_universe_members(uid, snap_date, live_refresh=live_refresh)
            if not members:
                raise RuntimeError(f"Empty constituent roster for {uid}")
            existing = store.conn.execute(
                "SELECT COUNT(*) FROM universe_member_snapshots WHERE universe_id = ? AND snapshot_date = CAST(? AS DATE)",
                [uid, snap_date],
            ).fetchall()
            with store.transaction():
                store.conn.execute("DELETE FROM universe_members WHERE universe_id = ?", [uid])
                store.upsert_universe_members(members, uid)
                if not (existing and existing[0][0] > 0):
                    store.upsert_universe_member_snapshots(members, uid, snap_date)
                store.conn.execute(
                    """UPDATE universe_members u SET list_date = coalesce(u.list_date, m.list_date),
                       delist_date = coalesce(m.delist_date, u.delist_date)
                       FROM security_meta m WHERE u.universe_id = ? AND u.symbol = m.symbol""",
                    [uid],
                )
            results[uid] = len(members)
        except Exception as exc:
            errors[uid] = str(exc)
    return {"ok": len(results) > 0 and not errors, "snapshotDate": snap_date, "synced": results, "errors": errors}


HISTORICAL_ROSTER_UNIVERSES = frozenset({"cn_hs300", "cn_zz500", "cn_tech", "cn_all"})


def _replace_daily_receipts(store, symbol, market, provider, lo, hi, cutoff, written):
    """Replace only the fetched window, including any overly broad legacy receipts."""
    refreshed = valid_daily_days(store, symbol, market, provider, lo, hi) & written
    step = timedelta(days=1)
    ranges = []
    for day in expected_bar_days(store, symbol, market, lo, hi, refreshed, full_sessions=True):
        if day >= cutoff or day not in refreshed:
            continue
        if ranges and ranges[-1][1] + step == day:
            ranges[-1] = (ranges[-1][0], day)
        else:
            ranges.append((day, day))
    with store.transaction():
        old = store.conn.execute(
            "DELETE FROM download_ranges WHERE symbol=? AND freq='1d' AND provider=? "
            "AND first_day<=? AND last_day>=? RETURNING first_day,last_day", [symbol, provider, hi, lo]).fetchall()
        for first, last in old:
            if first < lo:
                ranges.append((first, lo-step))
            if hi < last:
                ranges.append((hi+step, last))
        if ranges:
            starts, ends = zip(*ranges)
            store.conn.execute(
                "INSERT INTO download_ranges SELECT ?, '1d', ?, start_day, max(end_day) "
                "FROM (SELECT unnest(?::DATE[]) AS start_day, unnest(?::DATE[]) AS end_day) GROUP BY start_day ON CONFLICT "
                "(symbol,freq,provider,first_day) DO UPDATE SET last_day=greatest(download_ranges.last_day,excluded.last_day)",
                [symbol, provider, list(starts), list(ends)])


def sync_universe(store, universe_id, start_date, end_date, *, batch_size=50, resume=True,
                  max_symbols=None, force=False, progress_cb=None, log_cb=None, live_refresh=False,
                  snapshot_date=None):
    """Save the exact processed symbols; retries revisit failures, including holes before last_symbol."""
    market = UNIVERSE_MARKETS.get(universe_id)
    if not market:
        raise ValueError(f"Unknown universe: {universe_id}")
    error = validate_edition_asset_inputs([], market)
    if error:
        raise ValueError(error)
    start_date, end_date = date.fromisoformat(start_date).isoformat(), date.fromisoformat(end_date).isoformat()
    if start_date > end_date or batch_size < 1 or (max_symbols is not None and max_symbols < 1):
        raise ValueError("Invalid universe sync date range or batch size")
    if snapshot_date is not None and str(snapshot_date).strip():
        effective_snapshot_date = date.fromisoformat(str(snapshot_date).strip()[:10]).isoformat()
    elif universe_id in HISTORICAL_ROSTER_UNIVERSES:
        effective_snapshot_date = end_date
    else:
        effective_snapshot_date = datetime.now().strftime("%Y-%m-%d")
    job_key = f"{universe_id}:{start_date}:{end_date}:{max_symbols or 'all'}"
    # Prior checkpoints only covered survivors (and the old technology pool comprised two indices).
    if universe_id in {"cn_all", "cn_tech"}:
        job_key += ":listing-interval"
    checkpoint = store.get_sync_checkpoint(job_key) if resume and not force and not live_refresh else None
    state = json.loads(checkpoint["detail_json"]) if checkpoint else {}
    if checkpoint and checkpoint["status"] == "done" and (
        end_date > (state.get("verifiedThrough") or end_date)
        or end_date >= (state.get("checkedOn") or str(checkpoint.get("updated_at", ""))[:10])
    ):
        # A previous run ended while the last session could still change. Keep verified historical ranges.
        checkpoint, state = None, {}
    first, last_day = date.fromisoformat(start_date), date.fromisoformat(end_date)
    initial_cutoff = first_unconfirmed_day(market)
    verify_last_day = (
        min(last_day, initial_cutoff - timedelta(days=1))
        if last_day >= initial_cutoff and first < initial_cutoff
        else last_day
    )
    if verify_last_day < last_day and log_cb:
        log_cb("info", f"当日 ({initial_cutoff}) 交易尚未收盘结算，本次同步自动按已收盘截止日 {verify_last_day} 校验确认")
    benchmark = BENCHMARKS[market]
    provider = "baostock" if market == "CN" else "yfinance"
    calendar_cache: dict[date, bool] = {}
    listing_cache: dict[str, tuple[Any, Any] | None] = {}

    def _reload_coverage_caches() -> None:
        calendar_cache.clear()
        calendar_cache.update(
            store.conn.execute(
                "SELECT trade_date, is_open FROM trade_calendar WHERE market=? AND trade_date BETWEEN ? AND ?",
                [market, first, last_day],
            ).fetchall()
        )
        listing_cache.clear()
        for sym, ipo, delisted in store.conn.execute(
            "SELECT symbol, list_date, delist_date FROM security_meta WHERE market=?", [market]
        ).fetchall():
            listing_cache[str(sym)] = (ipo, delisted)

    _reload_coverage_caches()

    def outstanding(symbol):
        return manual_daily_gaps(
            store, symbol, market, provider, first, verify_last_day, full_sessions=True,
            calendar_cache=calendar_cache, listing_cache=listing_cache,
        )

    def request_window(symbol):
        if force or not resume:
            return first, verify_last_day
        gaps = outstanding(symbol)
        if not gaps:
            return None
        if missing_ranges(store, symbol, "1d", provider, first, verify_last_day) == [(first, verify_last_day)]:
            return first, verify_last_day
        return gaps[0][0], gaps[-1][1]

    if checkpoint:
        state["completed"] = [s for s in state["completed"] if not outstanding(s)]
        state["benchmarkReady"] = state["benchmarkReady"] and not outstanding(benchmark)
        if state["benchmarkReady"] and not state["failed"] and set(state["completed"]) == set(state["symbols"]):
            return {"universeId": universe_id, "market": market, "totalSymbols": len(state["symbols"]), "status":"done",
                    "syncedCount": 0, "skippedCount": len(state["symbols"]), "failedCount": 0, "failedSamples": []}
    use_bao = market == "CN"
    if not use_bao and sync_yfinance_batch is None:
        raise ValueError("此发行版未内置美股批量行情源。可在行情数据管理中导入已获授权的 CSV/Parquet 进行回测。")
    with (BaostockSession() if use_bao else nullcontext()) as session:
        basic = session.query("query_stock_basic") if universe_id in {"cn_all", "cn_tech"} else None
        catalog = basic.set_index("code").to_dict("index") if basic is not None else {}
        if "symbols" not in state:
            prior = store.query_universe_members(universe_id)
            if not prior.empty and market in ("US", "HK") and not force and not live_refresh:
                members = prior.to_dict("records")
            else:
                opts = {"start_date": start_date, "basic": basic} if basic is not None else {}
                members = resolve_universe_members(universe_id, end_date, session, live_refresh=live_refresh, log_cb=log_cb, **opts)
                if not members:
                    raise RuntimeError(f"No members resolved for {universe_id}")
                existing_rows = store.conn.execute(
                    "SELECT COUNT(*) FROM universe_member_snapshots WHERE universe_id = ? AND snapshot_date = CAST(? AS DATE)",
                    [universe_id, effective_snapshot_date],
                ).fetchall()
                has_existing_snap = bool(existing_rows and existing_rows[0][0] > 0)
                with store.transaction():
                    store.conn.execute("DELETE FROM universe_members WHERE universe_id = ?", [universe_id])
                    store.upsert_universe_members(members, universe_id)
                    if not has_existing_snap:
                        snapshot = [m for m in members if (not m.get("delist_date") or m["delist_date"] >= effective_snapshot_date)
                                    and (not m.get("list_date") or m["list_date"] <= effective_snapshot_date)]
                        store.upsert_universe_member_snapshots(snapshot, universe_id, effective_snapshot_date)
                    # When syncing composite core pools, also materialize each constituent index roster
                    # so breadth-temperature can immediately evaluate every index without duplicate downloads.
                    sub_rosters = (
                        ("us_sp500", "us_ndx100", "us_dji", "us_sox") if universe_id == "us_core"
                        else ("hk_hsi", "hk_hstech", "hk_hscei") if universe_id == "hk_core"
                        else ()
                    )
                    for sub_uid in sub_rosters:
                        sub_members = _resolve_us(sub_uid, live_refresh) if market == "US" else _resolve_hk(sub_uid, live_refresh)
                        if not sub_members:
                            continue
                        sub_snap = store.conn.execute(
                            "SELECT COUNT(*) FROM universe_member_snapshots WHERE universe_id = ? AND snapshot_date = CAST(? AS DATE)",
                            [sub_uid, effective_snapshot_date],
                        ).fetchall()
                        store.conn.execute("DELETE FROM universe_members WHERE universe_id = ?", [sub_uid])
                        store.upsert_universe_members(sub_members, sub_uid)
                        if not (sub_snap and sub_snap[0][0] > 0):
                            store.upsert_universe_member_snapshots(sub_members, sub_uid, effective_snapshot_date)
            state = {"symbols": sorted(row["symbol"] for row in members)[:max_symbols],
                     "completed": [], "failed": {}, "benchmarkReady": False}
        symbols = state["symbols"]
        completed = set(state["completed"])
        failed = state["failed"]
        skipped = len(completed)
        last = checkpoint["last_symbol"] if checkpoint else None

        import time as _time
        pending_ckpt_updates = 0
        last_ckpt_flush = _time.monotonic()

        def save(status):
            nonlocal pending_ckpt_updates, last_ckpt_flush
            state["checkedOn"] = date.today().isoformat()
            state["verifiedThrough"] = verify_last_day.isoformat()
            store.save_sync_checkpoint({
                "job_key": job_key, "universe_id": universe_id, "market": market, "total_symbols": len(symbols),
                "completed_symbols": len(completed), "failed_symbols": len(failed), "last_symbol": last,
                "status": status, "detail_json": state,
            })
            pending_ckpt_updates = 0
            last_ckpt_flush = _time.monotonic()

        def record(result):
            nonlocal last, skipped, pending_ckpt_updates
            last = result["symbol"]
            if result.get("rows", 0) or result.get("cached"):
                if result.get("cached"):
                    skipped += 1
                completed.add(last)
                state["completed"].append(last)
                failed.pop(last, None)
            else:
                failed[last] = result.get("error") or "No in-range bars returned"
                if log_cb:
                    log_cb("warning", f"{last}: {failed[last]}")
            pending_ckpt_updates += 1
            if pending_ckpt_updates >= 50 or (_time.monotonic() - last_ckpt_flush) >= 3.0:
                save("running")
            if progress_cb:
                progress_cb(100 * (len(completed) + len(failed)) / len(symbols), "同步股票池", {
                    "universeId": universe_id, "symbol": last, "totalSymbols": len(symbols),
                    "completedSymbols": len(completed), "failedSymbols": len(failed),
                })

        def verify_result(result, lo, hi, cutoff, dates_for):
            symbol = result["symbol"]
            if result.get("error"):
                return result
            _replace_daily_receipts(store, symbol, market, provider, lo, hi, cutoff, dates_for(symbol, market))
            # Invalidate this symbol's listing cache entry in case sync updated security_meta
            listing_cache.pop(symbol, None)
            gaps = outstanding(symbol)
            if gaps:
                return {"symbol": symbol, "error": "Unconfirmed daily bars: " +
                        ", ".join(f"{a} to {b}" for a, b in gaps)}
            return {**result, "cached": not result.get("rows")}

        if not state["benchmarkReady"]:
            if use_bao:
                sync_cn_calendar_baostock(store, start_date, end_date, session=session)
                _reload_coverage_caches()
            window = request_window(benchmark)
            bench = {"symbol": benchmark, "cached": True}
            raw_bench = bench
            if window:
                lo, hi = window
                cutoff = min(first_unconfirmed_day(market), verify_last_day + timedelta(days=1))
                with store.track_daily_writes() as dates_for:
                    if use_bao:
                        raw_bench = sync_baostock_symbol(store, benchmark, lo.isoformat(), hi.isoformat(), session=session)
                    else:
                        raw_bench = sync_yfinance_batch(store, [benchmark], market, lo.isoformat(), hi.isoformat())[0]
                    bench = verify_result(raw_bench, lo, hi, cutoff, dates_for)
            market_today = datetime.now(market_zone(market)).date()
            if (
                use_bao
                and bench.get("error")
                and verify_last_day >= market_today
                and first < market_today
                and market_today not in valid_daily_days(store, benchmark, market, provider, market_today, market_today)
            ):
                prev_settled = market_today - timedelta(days=1)
                prior_gaps = manual_daily_gaps(
                    store, benchmark, market, provider, first, prev_settled, full_sessions=True,
                    calendar_cache=calendar_cache, listing_cache=listing_cache,
                )
                if not prior_gaps:
                    verify_last_day = prev_settled
                    bench = {**raw_bench, "cached": not raw_bench.get("rows")}
                    if log_cb:
                        log_cb("info", f"BaoStock 当日 ({market_today}) 盘后日线尚未入库（通常 17:30-18:00 发布），本次自动按最近结算日 {verify_last_day} 校验确认")
            state["benchmarkReady"] = not bench.get("error")
            state["benchmarkError"] = bench.get("error")
            if benchmark in symbols and benchmark not in completed:
                record(bench)
        save("running")
        pending = [symbol for symbol in symbols if symbol not in completed and symbol != benchmark]
        windows = {}
        for symbol in pending:
            window = request_window(symbol)
            if window is None:
                record({"symbol":symbol, "cached":True})
                continue
            windows.setdefault(window, []).append(symbol)
        try:
            for (lo, hi), group in windows.items():
                receipt_today = min(first_unconfirmed_day(market), verify_last_day + timedelta(days=1))
                def on_result(_pct, _stage, result):
                    record(verify_result(result, lo, hi, receipt_today, dates_for))

                with store.track_daily_writes() as dates_for:
                    if use_bao:
                        for symbol in group:
                            try:
                                result = sync_baostock_symbol(store, symbol, lo.isoformat(), hi.isoformat(), session=session, catalog=catalog)
                            except Exception as exc:
                                result = {"symbol": symbol, "error": str(exc)}
                            on_result(None, None, result)
                    else:
                        sync_yfinance_batch(store, group, market, lo.isoformat(), hi.isoformat(), batch_size, on_result)
        except BaseException:
            if pending_ckpt_updates > 0:
                save("running")
            raise

        if completed:
            store.conn.execute(
                """UPDATE universe_members u SET list_date = coalesce(u.list_date, m.list_date),
                   delist_date = coalesce(m.delist_date, u.delist_date)
                   FROM security_meta m WHERE u.universe_id = ? AND u.symbol = m.symbol""", [universe_id],
            )
        status = "done" if state["benchmarkReady"] and not failed and len(completed) == len(symbols) else "partial"
        save(status)
    return {"universeId": universe_id, "market": market, "totalSymbols": len(symbols), "status": status,
            "syncedCount": len(completed) - skipped, "skippedCount": skipped, "failedCount": len(failed),
            "benchmarkError": state.get("benchmarkError"),
            "failedSamples": [{"symbol": symbol, "error": error} for symbol, error in list(failed.items())[:20]]}
