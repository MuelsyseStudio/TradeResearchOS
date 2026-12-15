"""Inspect a new or partially installed environment using only the standard library."""
import argparse
import importlib
import importlib.metadata
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sys

from . import __version__
from .protocol import is_cn_commercial_edition


def _write_json_line(payload):
    if hasattr(sys.stdout, "reconfigure"):
        try:
            sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
    text = json.dumps(payload, ensure_ascii=False)
    try:
        print(text)
    except UnicodeEncodeError:
        print(json.dumps(payload, ensure_ascii=True))


def cmd_doctor(args):
    data_dir = Path(args.data_dir).expanduser().resolve()
    data_dir.mkdir(parents=True, exist_ok=True)
    db_path = data_dir / "duckdb" / "market.duckdb"
    required = ["duckdb", "numpy", "pandas", "requests", "beautifulsoup4"]
    if os.environ.get("SRW_RESEARCH_DISTRIBUTION") == "1":
        required.extend(["baostock", "yfinance"])
    elif is_cn_commercial_edition():
        required.append("baostock")
    dependencies = {}
    probe_specs = (
        ("duckdb", "duckdb"),
        ("numpy", "numpy"),
        ("pandas", "pandas"),
        ("requests", "requests"),
        ("beautifulsoup4", "bs4"),
        ("lxml", "lxml"),
        ("baostock", "baostock"),
        ("yfinance", "yfinance"),
        ("pytest", "pytest"),
    )
    for dist_name, module_name in probe_specs:
        try:
            importlib.import_module(module_name)
            try:
                version = importlib.metadata.version(dist_name)
            except importlib.metadata.PackageNotFoundError:
                version = "installed"
            dependencies[dist_name] = {"installed": True, "version": version}
        except Exception:
            dependencies[dist_name] = {"installed": False, "version": None}
    # Optional heavy accelerators: probe via find_spec + metadata to keep `doctor` sub-second
    for name in ("numba", "torch", "cupy"):
        try:
            if importlib.util.find_spec(name) is not None:
                try:
                    version = importlib.metadata.version(name)
                except importlib.metadata.PackageNotFoundError:
                    version = "installed"
                dependencies[name] = {"installed": True, "version": version}
            else:
                dependencies[name] = {"installed": False, "version": None}
        except Exception:
            dependencies[name] = {"installed": False, "version": None}
    missing = [name for name in required if not dependencies[name]["installed"]]
    hardware = None
    try:
        from .core.accelerator import detect_hardware_capabilities
        hardware = detect_hardware_capabilities(fast_only=True)
    except Exception:
        hardware = None
    _write_json_line({
        "ok": not missing, "missing": missing, "engineVersion": __version__, "pythonVersion": sys.version.split()[0],
        "pythonExecutable": sys.executable, "dataDir": str(data_dir), "dbPath": str(db_path), "dbExists": db_path.exists(),
        "diskFreeGb": round(shutil.disk_usage(data_dir).free / 1024**3, 2), "dependencies": dependencies,
        "hardware": hardware,
    })
    return 1 if missing else 0


def main(argv):
    parser = argparse.ArgumentParser(prog="quant_engine doctor")
    parser.add_argument("--data-dir", default=str(Path.cwd() / "quant_data"))
    return cmd_doctor(parser.parse_args(argv))
