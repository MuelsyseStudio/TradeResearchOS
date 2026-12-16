# TradeResearchOS（开源投研精简版 · 本地优先三库投研系统）

[English](./README.md) | 简体中文

[![License](https://img.shields.io/badge/License-Apache--2.0-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.13-339933.svg)](https://nodejs.org/)
[![Python](https://img.shields.io/badge/Python-%3E%3D3.10%20(Optional)-3776AB.svg)](./quant_engine/README.md)
[![Version](https://img.shields.io/badge/Version-v2.1.0-indigo.svg)](#)

**Local-First Discretionary & Quantitative Research OS for Global Markets (Research-Only Edition)**  
**面向全球市场的本地优先（Local-First）体系化投研工作台：聚焦纯文本 Markdown 主观认知三库（KB v2 + SQLite FTS5）、跨市场行情与温度模型、交互式 K 线终端、Python + DuckDB 量化回测，以及具备「信号预警 + 合规 RSS 新闻信息流推送」的智能投研 Agent（Apache-2.0 开源）。**

> **免责声明 / Disclaimer**：本项目仅作为个人投研笔记管理、公开数据整理、交互式图表分析与策略研究框架开源，**不提供证券投资咨询、荐股、目标价预测或自动交易下单服务**。一切数据接入与投资决策均由使用者独立完成并自负盈亏。

---

## v2.1.0 核心更新：聚焦投研精简 + 智能 Agent 双轨预警

1. **纯投研精简架构（12 大核心投研模块）**
   - 物理移除短线打板作战 6 大前端页面并在服务端门控关闭全部 `/api/short-term/*` 短线专属接口（个股全屏档案独立通过 `/api/stock/dossier` 提供），聚焦中长线体系化研究与纪律复盘；
   - 保留完整 12 大投研模块：**研究总览驾驶舱、市场温度与大盘、ETF 资金与申赎中心、全球市场与期货盯盘、技术流派与预警点位、实盘交易账本与归因、策略回测实验室、情报信源与定时进化、方法论卡片库、行业前沿认知库、研判与复盘台账、质检·推送·备份中心**。
2. **智能 Agent 双轨信息预警（信号预警 + 新闻信息流推送）**
   - **信号预警**：支持单条件与 AND/OR 复合盯盘（价格/涨跌幅/量比/MA 均线）、交易时段/全天候门控、静默时段与飞书/Bark/Webhook 渠道路由；
   - **新闻信息流推送（新增）**：支持后台 7×24 轮询你在情报中心启用的合规 RSS 订阅（默认预置 Semiconductor Engineering、Techmeme、美联储官方新闻稿，并内置 16 个全球宏观/能源/半导体/航运官方及主流 RSS 预设），支持**关键词过滤、自动匹配自选股、去重防刷屏、单轮上限控制**，推入 Agent 预警流并支持一键「让助手解读」及联动飞书/Bark/Webhook。
3. **三库双模知识工程（v1 单文件 ↔ KB v2 单卡引擎）**
   - 原生纯文本 Markdown 兼容 Obsidian / Git，支持一键无损升级 KB v2 单卡目录 + `node:sqlite` FTS5 混合检索、冲突矩阵（`CF:NN`）挂载、认知卡保鲜期巡检、Diff 确认门与原子快照回滚。
4. **合规 Python + DuckDB 量化回测实验室（可选模块，零强依赖）**
   - 100% 原创事件驱动回测与横截面选股内核（`quant_engine/`），全部采用 Apache-2.0 / MIT / BSD 依赖；支持 BaoStock、Tushare、CSV/Parquet 与自定义 REST 数据源接入；未安装 Python 时其余 11 大模块照常零报错运行。
5. **本地优先、无付费墙、无遥测**
   - 所有三库笔记、交易记录、自选与 API Key 默认存于本机 `data/` 目录（源码启动通过 `node --env-file-if-exists=.env` 自动读取 `.env`，未配置时也默认隔离在 `./data/`，不会自动挂载上级目录）；开源版免登录、无商业分级拦截、无外部遥测上报，完整功能说明见 [使用说明.md](./使用说明.md)。
6. **内置统一 CLI（`srw`）与协议洁净 Stdio MCP 接入**
   - 内置零依赖命令行 `bin/srw.cjs`（`npm run srw -- --help`）及 Stdio MCP 服务端（`node server/index.cjs --mcp` / `srw mcp`），暴露 11+1 个分级 Scope 工具；在「系统维护 → Open API / MCP 与 CLI 一键接入中心」可一键签发/撤销本机令牌，并复制 Antigravity / Claude / Cursor / Codex 即用配置。

---

## 3 分钟快速启动

### 方式 A：Windows 免安装便携版（推荐）
直接前往 [GitHub Releases](https://github.com/MuelsyseStudio/TradeResearchOS/releases) 下载对应版本的 `TradeResearchOS-v2.1.0-win-x64-portable.zip`，解压后双击 `二级投研工作台.exe` 即可免登录开箱使用（无需本机预装 Node.js）。

### 方式 B：从源码运行（Windows / macOS / Linux）

- **环境要求**：**Node.js `>= 22.13.0`**（22 LTS / 24 LTS，内置 `node:sqlite` 用于 KB v2 FTS5 索引、跨进程限流与记忆检索；若环境缺少 `node:sqlite`，服务可降级启动不崩溃）；**Python `>= 3.10`**（仅使用量化回测实验室时需要）。
- **一键启动（下载源码 ZIP 后推荐）**：请勿直接双击 `index.html`（浏览器会拦截 `file://` 模块脚本）。直接双击根目录的 **`start.bat`**（Windows）或 **`start.command`**（macOS），或在 Linux 终端运行 `./start.sh`；首次运行会自动检查 Node.js 版本、安装依赖、构建前端并在就绪后打开 `http://127.0.0.1:3721`。

也可以手动在终端运行：

```bash
# 1. 克隆仓库
git clone https://github.com/MuelsyseStudio/TradeResearchOS.git
cd TradeResearchOS

# 2. 安装依赖
npm ci

# 3. 构建开源投研精简版前端
npm run build

# 4. 启动本地工作台（默认 http://127.0.0.1:3721，自动读取同目录 .env）
npm start
```

首次在空 `./data/` 目录启动时，系统会自动初始化一套干净的示范起步三库（已加入 `.gitignore`）。

### 运行完整测试

```bash
# 运行全部服务端测试（烟测、CORS/CSRF 门禁、KB v2、记忆引擎、审计、备份、单位契约）
npm run test:all

# 运行量化回测引擎核心黄金测试（可选，需先安装 quant_engine[dev]）
cd quant_engine && pytest -v
```

---

## 默认行情与资讯数据源说明

为做到开箱即用的个人体验演示，工作台内置了若干公开免费行情端点；请明确区分**官方/标准协议源**与**免费非官方网页端点**，高频或生产研究建议在「数据源配置」中切换为你自己的合规 API 或本地 CSV/DuckDB 数据：

| 主机 / 提供方 | 默认用途 | 接口性质 | 说明与风险提示 |
| :--- | :--- | :--- | :--- |
| 公开 RSS / Atom（美联储、Techmeme 等 16 个预设） | 情报中心、新闻信息流推送 | 官方/标准公开协议 | 开源版默认资讯采集通道 |
| BaoStock / Tushare / 用户自定义 REST / CSV | `quant_engine` 历史日线与回测 | 官方/合规公开数据接口 | 量化回测实验室推荐主数据源 |
| `push2.eastmoney.com` / `datacenter-web.eastmoney.com` | A 股/港股/ETF 实时行情与基础数据 | 免费非官方公开网页端点 | 仅供演示体验，接口格式与限流可能随时变动 |
| `qt.gtimg.cn` / `web.ifzq.gtimg.cn`（腾讯） | A/港/美行情与 K 线补充 | 免费非官方公开网页端点 | 仅供演示体验，无 SLA 保证 |
| `hq.sinajs.cn`（新浪） | 期货/外盘快照补充 | 免费非官方公开网页端点 | 仅供演示体验，无 SLA 保证 |
| `api.nasdaq.com` | 美股标的补充查询 | 公开网页接口 | 仅供演示体验，受地区网络与限流影响 |
| 华尔街见闻公开快讯端点 | 市场快讯展示（非社区爬虫） | 公开网页接口 | 开源版默认关闭需要登录态的社区抓取 |

---

## 开源合规与代码边界说明

- 本开源仓库遵循 Apache-2.0 许可，默认通过 `release-config.json` 与安全回退默认值锁定为 `open_source` / `oss_research_lite`：关闭虚拟货币扩展（`crypto: false`）、关闭短线作战模块（`shortTermMode: false`）、关闭未授权社区爬虫（`allowCommunityScrapers: false`），即使删除或损坏 `release-config.json` 仍默认保持开源受限模式；
- 本仓库导出自上游单代码库，服务端中仍保留部分与授权/版本切换相关的兼容骨架代码（已在开源版中默认关闭或替换为无害 stub，无付费墙拦截，无外部遥测上报）；
- 资讯采集与智能体新闻信息流推送在开源版下默认仅接入公开标准 RSS/Atom 订阅、本地研报目录及用户自配的合规数据源/Webhook；
- 第三方开源组件许可清单见 [THIRD-PARTY-NOTICES.txt](./THIRD-PARTY-NOTICES.txt)，安全漏洞披露见 [SECURITY.md](./SECURITY.md)。
