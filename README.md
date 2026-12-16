# TradeResearchOS

English | [简体中文](./README.zh-CN.md)

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-%3E%3D3.10%20(Optional)-3776AB.svg)](./quant_engine/README.md)
[![Version](https://img.shields.io/badge/Version-v2.1.0-indigo.svg)](#)

**A local-first research workbench for discretionary and quantitative investors (research-only edition, Apache-2.0).**

TradeResearchOS keeps your research notes, trade journal, watchlists and backtests on your own computer. It combines a Markdown knowledge base (methodology cards, industry notes and a research log, searchable with SQLite FTS5), cross-market quotes and a market temperature model, an interactive charting terminal, an optional Python + DuckDB backtesting lab, and a research assistant that can watch price signals and RSS news for you.

> **Disclaimer:** TradeResearchOS is a tool for organising your own research, public data and strategy experiments. It does **not** give investment advice, stock picks or price targets, and it does not place trades. You make your own decisions and carry your own risk.

---

## What's in v2.1.0

1. **12 research modules:** research overview, market temperature, ETF flows, global markets and futures watchlists, technical levels and alerts, trade journal and attribution, backtesting lab, intel sources, methodology cards, industry knowledge base, research and review log, and a quality, notifications and backup centre.
2. **Assistant alerts on two tracks:**
   - **Signal alerts:** single or AND/OR conditions on price, change, volume ratio and moving averages, with trading-hours gating, quiet hours and routing to Feishu, Bark or any webhook.
   - **News feed alerts:** polls the RSS feeds you enable (16 presets for macro, central banks, energy, semiconductors and shipping), with keyword filters, automatic watchlist matching and de-duplication.
3. **Knowledge base in plain Markdown:** works with Obsidian and Git, and upgrades losslessly to KB v2 (one card per file plus `node:sqlite` FTS5 search, conflict matrix, freshness checks, diff review and snapshot rollback).
4. **Optional Python + DuckDB backtesting lab:** an original event-driven and cross-sectional engine (`quant_engine/`, Apache-2.0/MIT/BSD dependencies). Everything else works without Python installed.
5. **Local-first, no paywall, no telemetry:** data lives in `./data/` next to the app. The server listens on `127.0.0.1` only.
6. **CLI and MCP:** a zero-dependency CLI (`npm run srw -- --help`) and a stdio MCP server (`node server/index.cjs --mcp`) with scoped local tokens, ready to plug into Claude, Cursor, Codex or Antigravity.

The interface follows your browser language on first run (English or Simplified Chinese) and can be switched at any time.

---

## Quick start

### Option A: Windows portable build

Download `TradeResearchOS-v2.1.0-win-x64-portable.zip` from [GitHub Releases](https://github.com/MuelsyseStudio/TradeResearchOS/releases), unzip it and run the workbench executable. No Node.js install is needed. (In v2.1.0 the executable still has its Chinese name, `二级投研工作台.exe`.)

### Option B: run from source (Windows, macOS, Linux)

Requirements: **Node.js >= 22.13.0** (22 LTS or 24 LTS, for the built-in `node:sqlite`) and, only for the backtesting lab, **Python >= 3.10**.

> **Do not open `index.html` directly from the folder (`file://`).** The app needs its local backend server running behind it.

**One-click launcher (easiest after downloading or cloning):**
- **Windows:** double-click `start.bat`
- **macOS:** double-click `start.command`
- **Linux:** run `./start.sh`

On first run the launcher checks your Node.js version, installs dependencies, builds the frontend, starts the server and opens `http://127.0.0.1:3721` in your browser.

Or run the commands yourself in a terminal:

```bash
git clone https://github.com/MuelsyseStudio/TradeResearchOS.git
cd TradeResearchOS
npm ci
npm run build
npm start   # http://127.0.0.1:3721, reads .env from this folder if present
```

On first start with an empty `./data/` folder, the app creates a small starter knowledge base (ignored by Git).

### First-run setup

- **AI engine** (the "AI" button, top right): English users start on the **Anthropic Claude API**, with OpenAI and Google Gemini next to it. DeepSeek, Qwen, Kimi, Zhipu, any OpenAI-compatible endpoint and local CLIs are under Advanced. Keys are stored encrypted on your computer.
- **Market data** (the data sources button): the free sources that work with no key are unofficial public web endpoints, mostly hosted in mainland China. They are fine for trying the app. For regular use, add your own key from a provider you have an account with (Finnhub, Polygon.io or Alpha Vantage on the Global Markets tab).
- **US fundamentals:** SEC EDGAR asks every automated client to identify itself. Enter your own name and email under Backtesting Lab → Local Market Store → SEC EDGAR contact (or set `SRW_SEC_USER_AGENT`) before downloading US filings.

See the [user guide](./docs/USER_GUIDE.md) for a tour of every module.

### Tests

```bash
npm run typecheck
npm run test:all                      # all server test suites
cd quant_engine && pytest -v          # optional; needs quant_engine[dev]
```

---

## Default data sources

To work out of the box, the app ships with some free public endpoints. Know which ones are official before you rely on them:

| Host / provider | Used for | Kind | Notes |
| :--- | :--- | :--- | :--- |
| Public RSS / Atom (Federal Reserve, Techmeme and 14 more presets) | Intel centre, news alerts | Official, standard protocol | Default news channel |
| SEC EDGAR | US fundamentals | Official | Needs your own contact (see above) |
| BaoStock / Tushare / your REST API / CSV | Backtesting history | Official or your own | Recommended for the backtesting lab |
| Finnhub / Polygon.io / Alpha Vantage | Global quotes | Official, your own key | Recommended for regular use outside China |
| `push2.eastmoney.com`, `datacenter-web.eastmoney.com` | China, HK and ETF quotes | Unofficial public web endpoint | Demo only; can change or stop working |
| `qt.gtimg.cn`, `web.ifzq.gtimg.cn` (Tencent) | Quotes and K-lines | Unofficial public web endpoint | Demo only; no service agreement |
| `hq.sinajs.cn` (Sina) | Futures and overseas snapshots | Unofficial public web endpoint | Demo only; no service agreement |
| `api.nasdaq.com` | US symbol lookup | Public web API | Demo only; regional limits apply |

Prices in Chinese yuan and Japanese yen are shown as `CN¥` and `JP¥` in the English interface so they can't be confused.

---

## Open-source scope

- The open-source build is locked to `open_source` / `oss_research_lite` by `release-config.json` and safe defaults: no crypto extension, no short-term trading module and no unauthorised community scrapers, even if `release-config.json` is missing.
- The repository is exported from a larger codebase, so some licensing and edition-switch scaffolding remains in the server. In this build it is off or replaced by harmless stubs: no paywall and no telemetry.
- Third-party licences are listed in [THIRD-PARTY-NOTICES.txt](./THIRD-PARTY-NOTICES.txt). See [CONTRIBUTING.md](./CONTRIBUTING.md) to contribute and [SECURITY.md](./SECURITY.md) to report a vulnerability.
