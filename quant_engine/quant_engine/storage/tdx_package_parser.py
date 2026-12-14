"""Read fixed 32-byte little-endian equity .day records. Volume is absolute shares."""
import io
import re
import struct
import zipfile
from datetime import datetime
from pathlib import PurePosixPath

from .raw_staging import stage_raw_daily_bars, promote_raw_daily_bars

RECORD = struct.Struct("<5If2I")


def parse_tdx_daily_package(package, ingest_version):
    with zipfile.ZipFile(io.BytesIO(package) if isinstance(package, bytes) else package) as archive:
        for file in archive.infolist():
            match = re.fullmatch(r"(sh|sz|bj)([0-9]{6})\.day", PurePosixPath(file.filename).name.lower())
            if not match:
                continue
            exchange, code = match.groups()
            # The full ZIP includes funds, indices and bonds with other price units.
            stock_code = {"sh":r"(?:60[0-9]{4}|68[89][0-9]{3})","sz":r"(?:00|30)[0-9]{4}",
                          "bj":r"(?:[48][0-9]{5}|92[0-9]{4})"}
            if not re.fullmatch(stock_code[exchange], code):
                continue
            if file.file_size % RECORD.size:
                raise ValueError(f"Incomplete TDX record in {file.filename}")
            previous = None
            for day, op, high, low, close, amount, volume, _ in RECORD.iter_unpack(archive.read(file)):
                yield dict(symbol=f"{code}.{exchange.upper()}", market="CN", source="tdx_daily_package",
                           trade_date=datetime.strptime(str(day), "%Y%m%d").date().isoformat(),
                           open=op/100, high=high/100, low=low/100, close=close/100, pre_close=previous,
                           volume=volume, amount=amount, is_suspended=volume == 0, ingest_version=ingest_version)
                # A missing or quarantined close breaks the chain, including on zero-volume days.
                previous = close / 100 if 0 < low <= min(op, close) and high >= max(op, close) else None


def ingest_tdx_daily_package(store, package, ingest_version):
    from itertools import islice
    records = parse_tdx_daily_package(package, ingest_version)
    with store.transaction():
        while batch := list(islice(records, 10000)):
            stage_raw_daily_bars(store, batch)
    return promote_raw_daily_bars(store)
