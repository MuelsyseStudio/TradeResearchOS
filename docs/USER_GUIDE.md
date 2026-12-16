# TradeResearchOS user guide (open-source research edition v2.1.0)

[中文版](../使用说明.md)

> **What it is:** a local-first workbench for systematic investment research, chart review and backtesting (Apache-2.0).
> **Out of the box:** no sign-in, no paywall, the 12 research modules, and an assistant that alerts you on price signals and on RSS news. Your notes, trade journal and settings stay in the `data/` folder next to the app and are never uploaded.

---

## 1. Getting started

1. **Start the app**
   - **Portable build:** unzip and run the workbench executable (in v2.1.0 it is named `二级投研工作台.exe`). It opens its own window and stays in the system tray. If Windows SmartScreen warns you, choose "More info → Run anyway", or run `一键启动(备用).bat` to open it in your browser.
   - **From source:** double-click `start.bat` (Windows) or `start.command` (macOS), or run `./start.sh` (Linux) — on first run it installs dependencies, builds the app and opens `http://127.0.0.1:3721`. Or run `npm ci && npm run build && npm start` in a terminal. Do not open `index.html` directly from the folder (`file://`).
2. **Language:** the interface follows your browser language on first run. Switch between English and Chinese at any time from the top bar.
3. **Optional first steps**
   - **AI engine** (the "AI" button, top right): English users start on the Anthropic Claude API, with OpenAI and Google Gemini as the other quick picks. DeepSeek, Qwen, Kimi, Zhipu, any OpenAI-compatible endpoint and local CLIs are under Advanced.
   - **Market data:** the free no-key sources are unofficial public web endpoints, mostly hosted in mainland China, and are meant for trying the app. For regular use, open the data sources window and add your own key for Finnhub, Polygon.io or Alpha Vantage on the Global Markets tab.
   - **RSS feeds** (Intel Sources): 16 presets for global macro, central banks, energy, semiconductors and shipping. Semiconductor Engineering, Techmeme and the Federal Reserve press releases are on by default. You can add any RSS or Atom URL.
   - **Local market store** (only for market temperature and backtests): open the Backtesting Lab, set up the quant environment, then import history from BaoStock, Tushare or CSV files.
   - **SEC EDGAR contact** (only for US fundamentals): in Backtesting Lab → Local Market Store, enter your own name and email. SEC asks every automated client for a real contact. It stays on your computer and is only sent to sec.gov.

---

## 2. The 12 research modules

Press `Alt + M` to add, remove and reorder modules. There are 4 themes and 4 layouts (classic sidebar, TradingView-style terminal, wide top bar and focus mode).

| Module | What it's for | Highlights |
| :--- | :--- | :--- |
| **1. Research overview** | Pre-market checks and post-market review | Stop-loss and thesis checks, knowledge cards due for review, market score trend and the most-used methodology cards. |
| **2. Market temperature** | How strong each market is, and position limits | China broad indices plus HK and US indices, the temperature score `T = 0.45P + 0.35B + 0.20F`, volatility-targeted position guide and PDF export. |
| **3. ETF flows** | Telling intraday volume from creations and redemptions | Turnover pace, IOPV premium/discount and official unit changes for core ETFs. |
| **4. Global markets and futures** | Cross-market watchlists and a full-screen chart terminal | Card, list and split views; double-click for full-screen charts, drawing tools, line-cross alerts and AI chart reading. |
| **5. Technical levels and alerts** | Linking chart levels to your trading rules | Support and resistance from 6 schools, trendline deviation, turtle ATR `2N` stops and an R-multiple position sizer. |
| **6. Trade journal and attribution** | Reviewing trades and win rates | Real and `sim` accounts, CSV statement import, FIFO positions, buy/sell marks on charts, early-exit audits and a rejected-ideas list. |
| **7. Backtesting lab** | Local Python + DuckDB backtests | Event-driven backtests, multi-factor screens, cost and limit-move checks against look-ahead bias, and walk-forward tests. |
| **8. Intel sources** | Turning RSS and local reports into notes | RSS presets and custom feeds, local report folders, an inbox for candidates and diff review before anything is saved. |
| **9. Methodology cards** | Your research rules, kept honest | Each card's claim, reasoning, where it stops working, confidence over time and a conflict matrix (`CF:NN`). |
| **10. Industry knowledge base** | Structured industry research | Keeps facts, sources, A/B/C evidence grades, implications, mapped tickers and invalidation conditions apart, with freshness checks. |
| **11. Research and review log** | What you knew at the time, and daily reviews | Track a thesis at T+N, generate daily reviews and export a one-page HTML report. |
| **12. Quality, notifications and backup** | Checks, KB v2 upgrade, backup and alerts | Integrity checks, lossless KB v2 + SQLite FTS5 upgrade, full or split ZIP backups with rollback, and webhook settings. |

---

## 3. The assistant: signal alerts and news alerts

Open the assistant from the bubble in the bottom-right corner (or the bottom dock).

1. **Signal alerts** (Alert settings → Signal alerts): single conditions or **AND / OR** combinations on price, change, volume ratio and moving averages, with trading-hours or all-day modes, daily limits, expiry, quiet hours and routing to the alert stream, Feishu, Bark or a webhook.
2. **News alerts** (Alert settings → News feed):
   - Polls the RSS feeds you enabled, removes duplicates and pushes new items into the alert stream, up to a limit per round.
   - Filter by your own keywords, or match your watchlist names and tickers automatically. Route to Feishu, Bark or a webhook, with quiet hours at night.
   - In the alert stream, filter by All, Signals, News or Scheduled, and click **Analyze** on any item for an analysis against your notes.
3. **Turning documents into notes:** quick extraction from PDF, Word, TXT, Markdown or pasted text, or an offline analysis pack that needs no API calls. Every change to your knowledge base goes through diff review first.

---

## 4. Keyboard shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Ctrl + K` or `/` | Command palette (search cards, logs and tickers) |
| `Ctrl + Shift + N` | Quick note |
| `Alt + 1` to `Alt + 6` | Jump to the first 6 modules |
| `Alt + 7 / 8 / 9` | Methodology cards / industry knowledge base / research log |
| `Alt + M` / `Alt + T` / `Alt + L` | Customise modules / switch theme / switch layout |
| `Alt + Z` / `Alt + B` | Focus mode / collapse sidebar |
| `1 / 2 / 3 / 4 / 5` | With the pointer over a chart: weekly / daily / 60-min / 15-min / 1-min |

---

## 5. Your data and upgrades

- Everything (knowledge base, trade journal, settings and local market store) is in the `data/` folder.
- To upgrade the portable build, copy your old `data/` folder into the new version's folder.
- TradeResearchOS is a framework for your own research and review. **It is not investment advice.**
