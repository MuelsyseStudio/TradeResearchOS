# Contributing

English | [中文](#贡献指南)

Thanks for your interest in **TradeResearchOS** (open-source research edition, Apache-2.0). Issues and pull requests that improve the knowledge base, charting or the open-source backtesting framework are welcome.

## Before you open a pull request

1. **No unauthorised scrapers or trading bots.** We don't accept scripts that get around anti-scraping on financial communities, paid groups or social accounts, or that click through a broker's trading client to place orders. New data sources should use the standard adapter contract in `server/data-source-router.cjs`.
2. **Licences.** New npm or Python dependencies must use a permissive licence such as **MIT, BSD, Apache-2.0 or ISC**. Don't copy in CC BY-NC, GPL or AGPL code.
3. **No private data.** Never commit `*.local.json`, real API keys, your own positions or statements, private keys, or absolute paths that contain your user name.
4. **Checks.** These must pass:
   - `npm run typecheck` (no TypeScript errors)
   - `npm run build` (the open-source research build)
   - `npm run test:all` (all server regression and security tests)
   - `cd quant_engine && pytest -v` (when you change the quant engine)
5. **Both languages.** User-facing text goes through `t('中文', 'English')` in `src/i18n`, so both the Chinese and English interfaces stay complete. Chinese text written straight into a component (or sent to the cockpit by the server files listed in `scripts/i18n-en-dictionary.cjs`) needs an entry in `src/i18n/en-ui-dictionary.json`; run `npm run i18n:check` to list any that are missing. The test suite fails while any are missing.

---

## 贡献指南

感谢关注 **TradeResearchOS（开源投研精简版 · Apache-2.0）**！欢迎通过 Issue 与 Pull Request 共同完善本地投研三库知识工程、图表看盘与开源量化回测框架。

### 提交 PR 前的红线要求

1. **严禁引入未授权爬虫或外挂**：不接受针对财经社区/付费星球/公众号的反爬破解脚本，也不接受模拟点击第三方交易客户端的下订单外挂。数据源扩展请统一遵循 `server/data-source-router.cjs` 标准适配器协议。
2. **依赖协议审查**：新增的 npm / Python 依赖仅限 **MIT / BSD / Apache-2.0 / ISC** 等商业友好开源协议，严禁搬运 CC BY-NC 或 GPL/AGPL 强传染源码。
3. **隐私零提交**：绝不提交 `*.local.json`、真实 API Key、个人持仓交割单、私钥文件或包含本机用户名的绝对路径。
4. **验证门禁**：提交前请确保以下检查全部通过：
   - `npm run typecheck`（零 TypeScript 错误）
   - `npm run build`（开源投研精简版构建通过）
   - `npm run test:all`（全部服务端回归与安全测试通过）
   - `cd quant_engine && pytest -v`（改动量化引擎时运行）
5. **双语界面**：面向用户的文字请通过 `src/i18n` 的 `t('中文', 'English')` 提供中英文两版。直接写在组件里的中文（以及 `scripts/i18n-en-dictionary.cjs` 列出的、会显示在驾驶舱的服务端文字）需要在 `src/i18n/en-ui-dictionary.json` 中补英文；运行 `npm run i18n:check` 可列出缺少的条目，测试会在有缺失时失败。
