'use strict';

/**
 * 情报信源与定时进化中心（Intel Hub Engine）
 *
 * 面向“个人深度集成 + 发给朋友也能自主选源对接”双场景设计：
 * - 四大可插拔信源通道：
 *   1) 知识星球（动态调用本机 zsxq-cli，自动探测当前账号所有已开通 Skill 权限的星球，按星球配置路由轨道）
 *   2) 微信公众号订阅中心（双向桥接「微信文章清洗工具」，读 subscriptions.json & 公众号清洗归档/index.json，支持工作台内安全增量同步 + 一键打开 4546 扫码搜号界面）
 *   3) 本地研报/日报目录监听（支持监听 信息搜集/reports、Obsidian 剪藏、研报 PDF/DOCX/MD/HTML 目录）
 *   4) 免费公开实时电报 & 自定义 RSS/Atom（华尔街见闻全球/A股、东方财富要闻/公告、Semiconductor Engineering / Techmeme 等，免配置开箱即用）
 * - 三轨严格分流：
 *   - cognition   -> 行业前沿认知库（A/B/C 证据分级 + 事实/分析/映射分离 + 既有卡跨源互证增订）
 *   - methodology -> 方法论卡片库（宁缺毋滥，只提炼新规则、新边界增量与冲突矩阵）
 *   - sentiment   -> 日度情绪与主线风向摘要（供每日复盘参考，绝不污染方法论库）
 * - 治理铁律：所有 AI 产出先进入「候选收件箱（Intel Inbox）」，推送飞书/企微/钉钉/Bark 提醒，由用户在工作台勾选后走 Diff 确认门 + 原子快照备份写入现行三库。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, spawn } = require('node:child_process');
const { PATHS, IS_PORTABLE_MODE, stateFile, workspaceStateFileReadOnly, getActiveProjectRootReadOnly, encodePortableWorkspacePath } = require('./app-paths.cjs');
const { getEditionInfo, isResearchInstaller } = require('./edition.cjs');
const { readPublicArticle, readPublicWebContent, isLoopbackHost, MAX_PUBLIC_WEB_BYTES } = require('./public-web.cjs');
const { loadWorkspace } = require('./knowledge-store.cjs');
const { runAiIngestion } = require('./ai-ingestor.cjs');
const { extractDocumentText } = require('./doc-extractor.cjs');
const { fetchXueqiuIntelItems } = require('./xueqiu-service.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { fetchEastmoneyJson } = require('./eastmoney-rate-limiter.cjs');
const { embedTextsLocal, decodeEmbedResult } = require('./kb/kb-retriever.cjs');

const ROUTE_OPTIONS = ['cognition', 'methodology', 'both', 'sentiment'];

const PUBLIC_FEED_CATALOG = [
  {
    id: 'wscn_global',
    name: '华尔街见闻 · 全球宏观与科技 7×24',
    kind: 'wscn',
    channel: 'global-channel',
    route: 'cognition',
    minScore: 2,
    desc: '海外宏观利率、美股科技巨头、AI 算力与大宗商品重磅快讯（仅抓取重要标红条目）',
  },
  {
    id: 'wscn_astock',
    name: '华尔街见闻 · A 股核心快讯',
    kind: 'wscn',
    channel: 'a-stock-channel',
    route: 'sentiment',
    minScore: 2,
    desc: 'A 股盘面异动、政策表态、重磅行业催化与盘后要闻',
  },
  {
    id: 'em_important',
    name: '东方财富 · 产业与宏观要闻',
    kind: 'eastmoney',
    fastColumn: '102',
    route: 'cognition',
    desc: '国内宏观政策、产业部委动态与产业链供需快讯',
  },
  {
    id: 'em_company',
    name: '东方财富 · 上市公司重磅公告',
    kind: 'eastmoney',
    fastColumn: '103',
    route: 'cognition',
    desc: 'A 级一手信源：回购、业绩预告、大额订单、产能扩建与并购重组快讯',
  },
  {
    id: 'polymarket_macro',
    name: 'Polymarket · 全球宏观/科技/政策预测市场赔率',
    kind: 'polymarket',
    route: 'cognition',
    desc: '免 Key 追踪 Polymarket 活跃预测市场的隐含概率、24h 成交量与到期日（宏观利率、AI 科技、政策与大类资产）',
  },
  {
    id: 'stocktwits_sentiment',
    name: 'StockTwits · 美股/科技核心标的散户情绪',
    kind: 'stocktwits',
    route: 'sentiment',
    defaultSymbols: ['NVDA', 'AAPL', 'MSFT', 'TSLA', 'META', 'QQQ', 'SPY'],
    desc: '免 Key 拉取 StockTwits 热门美股讨论流的 Bullish/Bearish 看多看空比与热度摘要（散户情绪口径，注意喊单噪声）',
  },
];

const RSS_PRESET_CATALOG = [
  {
    id: 'rss_semieng',
    name: 'Semiconductor Engineering（半导体工程深度）',
    url: 'https://semiengineering.com/feed/',
    route: 'cognition',
    category: '硬科技/半导体',
    desc: '全球顶级半导体先进制程、CoWoS 封装、HBM 与芯片架构深度技术报道',
  },
  {
    id: 'rss_techmeme',
    name: 'Techmeme（全球科技与 AI 头条聚合）',
    url: 'https://www.techmeme.com/feed.xml',
    route: 'cognition',
    category: '海外AI/科技',
    desc: '硅谷一线 AI 大模型、云厂商 CapEx 与科技巨头要闻实时聚合',
  },
  {
    id: 'rss_arxiv_ai',
    name: 'arXiv cs.AI（前沿人工智能论文日更）',
    url: 'https://rss.arxiv.org/rss/cs.AI',
    route: 'cognition',
    category: 'AI前沿技术',
    desc: '前沿架构创新、推理加速与 Agent 研究一手论文摘要',
  },
  // --- 以下 13 个精选源筛选自 World Monitor (shared/news-catalog.json)，按四类去重且实测可用 ---
  {
    id: 'wm_fed_press',
    name: '美联储官方新闻稿（Federal Reserve）',
    url: 'https://www.federalreserve.gov/feeds/press_all.xml',
    route: 'cognition',
    category: '海外宏观',
    desc: 'A级官方一手源：FOMC 利率决议声明、经济预测点阵图与银行监管资本政策',
  },
  {
    id: 'wm_ecb_press',
    name: '欧洲央行官方新闻稿（ECB）',
    url: 'https://www.ecb.europa.eu/rss/press.html',
    route: 'cognition',
    category: '海外宏观',
    desc: 'A级官方一手源：欧元区货币政策决议、管委访谈与金融稳定评估',
  },
  {
    id: 'wm_boj_whatsnew',
    name: '日本央行官方动态（BoJ）',
    url: 'https://www.boj.or.jp/en/rss/whatsnew.xml',
    route: 'cognition',
    category: '海外宏观',
    desc: 'A级官方一手源：日元利率政策、企业商品价格指数（CGPI）与套息交易拐点信号',
  },
  {
    id: 'wm_trade_tariffs',
    name: '全球关税与贸易制裁（WM 专题）',
    url: 'https://news.google.com/rss/search?q=(tariff+OR+%22trade+war%22+OR+%22trade+deficit%22+OR+sanctions)+when:2d&hl=en-US&gl=US&ceid=US:en',
    route: 'cognition',
    category: '海外宏观',
    desc: '追踪全球关税变动、双边贸易协定与出口制裁的主流英文财经报道',
  },
  {
    id: 'wm_eia_today',
    name: 'EIA 今日能源分析（美国能源信息署）',
    url: 'https://www.eia.gov/rss/todayinenergy.xml',
    route: 'cognition',
    category: '海外能源',
    desc: 'A级官方一手源：美国炼厂、原油、天然气、发电结构与新能源供需图解分析',
  },
  {
    id: 'wm_oilprice',
    name: 'OilPrice（全球原油与能源产业）',
    url: 'https://oilprice.com/rss/main',
    route: 'cognition',
    category: '海外能源',
    desc: '全球原油、OPEC+、LNG、电网电气化与数据中心能耗等能源垂直深度报道',
  },
  {
    id: 'wm_rigzone',
    name: 'Rigzone（上游油气与 LNG 工程）',
    url: 'https://www.rigzone.com/news/rss/rigzone_latest.aspx',
    route: 'cognition',
    category: '海外能源',
    desc: '上游油气资本开支、LNG 长约签单、炼化开工与能源基础设施项目动态',
  },
  {
    id: 'wm_mining_com',
    name: 'Mining.com（全球矿产与能源金属）',
    url: 'https://www.mining.com/feed/',
    route: 'cognition',
    category: '能源矿产',
    desc: '全球铜、金、锂、钨、稀土与镍等上游矿产扩产、并购及供给扰动深度全文源',
  },
  {
    id: 'wm_semianalysis',
    name: 'SemiAnalysis（先进制程与算力基建 · WM）',
    url: 'https://news.google.com/rss/search?q=site:semianalysis.com+when:7d&hl=en-US&gl=US&ceid=US:en',
    route: 'cognition',
    category: '半导体/算力',
    desc: '追踪 SemiAnalysis 先进制程（TSMC/Intel/三星）、数据中心基建瓶颈与推理算力评测',
  },
  {
    id: 'wm_semi_tsmc_asml',
    name: '全球晶圆与芯片设备专题（TSMC/ASML · WM）',
    url: 'https://news.google.com/rss/search?q=(semiconductor+OR+chip+OR+%22AI+chip%22+OR+TSMC+OR+ASML)+when:1d&hl=en-US&gl=US&ceid=US:en',
    route: 'cognition',
    category: '半导体/算力',
    desc: '聚焦晶圆代工、光刻设备、AI 芯片与出口管制动向，与 Semiconductor Engineering 互补',
  },
  {
    id: 'wm_gcaptain',
    name: 'gCaptain（全球航运与海事一线）',
    url: 'https://gcaptain.com/feed/',
    route: 'cognition',
    category: '航运/供应链',
    desc: '全球海事航运一手直连源：油轮动态、重要港口装卸、海峡通航与船东运力变化',
  },
  {
    id: 'wm_tanker_shipping',
    name: '油运与 LNG 船专题（VLCC/影子船队 · WM）',
    url: 'https://news.google.com/rss/search?q=(tanker+OR+VLCC+OR+Suezmax+OR+Aframax+OR+%22oil+shipping%22+OR+%22LNG+carrier%22+OR+%22shadow+fleet%22)+when:2d&hl=en-US&gl=US&ceid=US:en',
    route: 'cognition',
    category: '航运/供应链',
    desc: '追踪 VLCC/Suezmax 油轮运价、LNG 船运输与影子船队供给扰动',
  },
  {
    id: 'wm_chokepoints',
    name: '全球战略咽喉航道（霍尔木兹/红海/巴拿马 · WM）',
    url: 'https://news.google.com/rss/search?q=(%22Strait+of+Hormuz%22+OR+%22Strait+of+Malacca%22+OR+%22Bab+el-Mandeb%22+OR+%22Suez+Canal%22+OR+%22Panama+Canal%22+OR+%22Turkish+Straits%22+OR+%22Danish+Straits%22)+when:2d&hl=en-US&gl=US&ceid=US:en',
    route: 'cognition',
    category: '航运/供应链',
    desc: '监控霍尔木兹、曼德海峡、苏伊士、马六甲与巴拿马运河等战略咽喉通航风险',
  },
];

function configPath() {
  return stateFile('intel-hub-config.local.json');
}

function inboxPath() {
  return stateFile('intel-hub-inbox.local.json');
}

function intelWorkspaceKey(projectRoot) {
  const encoded = encodePortableWorkspacePath(projectRoot);
  return process.platform === 'win32' ? encoded.toLowerCase() : encoded;
}

function watermarksPath() {
  return stateFile('intel-hub-watermarks.local.json');
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function formatBjtDate(ms = Date.now()) {
  const ts = Number.isFinite(ms) ? ms : Date.now();
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function formatBjtIso(ms = Date.now()) {
  const ts = Number.isFinite(ms) ? ms : Date.now();
  return new Date(ts + 8 * 3600 * 1000).toISOString().replace('Z', '+08:00').replace(/\.\d{3}/, '');
}

function todayISO(offsetDays = 0) {
  return formatBjtDate(Date.now() + offsetDays * 86400000);
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 14);
}

function articlePublishedTime(html) {
  const head = String(html || '').split(/<\/head\s*>/i, 1)[0];
  function validStamp(raw) {
    if (typeof raw !== 'string') return '';
    const value = raw.trim();
    if (!/^\d{4}-\d{2}-\d{2}(?:[T ].+)?$/.test(value) || !Number.isFinite(Date.parse(value))) return '';
    const day = value.slice(0, 10);
    const midnight = Date.parse(day + 'T00:00:00Z');
    return Number.isFinite(midnight) && new Date(midnight).toISOString().slice(0, 10) === day ? value : '';
  }
  for (const tag of head.match(/<meta\b[^>]*>/gi) || []) {
    const attrs = Object.fromEntries(Array.from(tag.matchAll(/([\w:-]+)\s*=\s*(["'])(.*?)\2/gs),
      m => [m[1].toLowerCase(), m[3].trim()]));
    if (!['article:published_time', 'datepublished'].includes(String(attrs.property || attrs.name || attrs.itemprop).toLowerCase())) continue;
    const value = validStamp(attrs.content);
    if (value) return value;
  }
  // Ignore modification dates and linked/recommended articles with conflicting dates.
  const dates = new Set();
  for (const match of head.matchAll(/<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script\s*>/gi)) {
    let graph;
    try { graph = JSON.parse(match[1]); } catch { continue; }
    for (const entity of [graph].flat().flatMap(item => item?.['@graph'] || [item])) {
      if (![entity?.['@type']].flat().some(type => /^(?:Article|NewsArticle|BlogPosting)$/i.test(type))) continue;
      const value = validStamp(entity.datePublished);
      if (value) dates.add(value);
    }
  }
  return dates.size === 1 ? [...dates][0] : '';
}

function earliestCollection(inbox, workspaceKey = null) {
  // The legacy per-item and top-level first dates were recorded across the entire machine.
  const saved = workspaceKey ? inbox.firstCollectedByWorkspace?.[workspaceKey] : inbox.firstCollected;
  const dates = new Map(Object.entries(saved || {}));
  for (const batch of inbox.batches || []) {
    for (const item of batch.rawItems || []) {
      if (!item.itemKey) continue;
      const stamp = (!workspaceKey && item.firstCollectedAt) || item.collectedAt || item.createdAt || batch.createdAt;
      if (stamp && (!dates.has(item.itemKey) || Date.parse(stamp) < Date.parse(dates.get(item.itemKey)))) {
        dates.set(item.itemKey, stamp);
      }
    }
  }
  return dates;
}

function decodeSafeCodePoint(codePoint, fallback) {
  return Number.isInteger(codePoint) && codePoint > 0 && codePoint <= 0x10ffff
    ? String.fromCodePoint(codePoint)
    : fallback;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#x([0-9a-f]+);/gi, (m, hex) => decodeSafeCodePoint(parseInt(hex, 16), m))
    .replace(/&#(\d+);/g, (m, dec) => decodeSafeCodePoint(parseInt(dec, 10), m))
    .replace(/\r/g, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      {
        encoding: 'utf8',
        maxBuffer: 25 * 1024 * 1024,
        windowsHide: true,
        timeout: opts.timeout || 60000,
        cwd: opts.cwd,
        env: opts.env || process.env,
      },
      (err, stdout, stderr) => {
        resolve({
          ok: !err,
          code: err ? err.code || 1 : 0,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
          error: err ? err.message : '',
        });
      }
    );
  });
}

// ============================================================================
// 默认配置构建（便携版与投研分发版零私人数据；开发者本机自动发现相邻工具目录）
// ============================================================================

function isResearchInstallerMode(override) {
  if (typeof override === 'boolean') return override;
  if (typeof globalThis.__SRW_BAKED_RESEARCH_EDITION__ === 'boolean' && globalThis.__SRW_BAKED_RESEARCH_EDITION__) {
    return true;
  }
  if (String(process.env.SRW_RESEARCH_DISTRIBUTION || '').trim() === '1') {
    return true;
  }
  if (typeof isResearchInstaller === 'function') {
    return Boolean(isResearchInstaller());
  }
  return Boolean(isResearchInstaller);
}

function isPrivateZsxqFolderEntry(folder) {
  if (!folder || typeof folder !== 'object') return false;
  const id = String(folder.id || '').toLowerCase();
  const dir = String(folder.dirPath || '');
  const name = String(folder.name || '');
  const kind = String(folder.kind || '').toLowerCase();
  return (
    kind === 'zsxq_archive' ||
    id === 'local_zsxq_archive' ||
    id === 'local_zsxq_reports' ||
    /知识星球投研归档|信息搜集[\\/]+reports/i.test(dir) ||
    /知识星球投研归档|知识星球每日投研总结报告/i.test(name)
  );
}

function detectLocalZsxqArchiveDir(options = {}) {
  if (isResearchInstallerMode(options.isResearchInstaller)) return '';
  const ed = getEditionInfo();
  if (!ed.isPersonal && !options.allowNonPersonal) return '';

  const root = options.projectRoot ? path.resolve(String(options.projectRoot)) : PATHS.projectRoot;
  const candidates = [];
  if (process.env.SRW_ZSXQ_ARCHIVE_DIR) {
    candidates.push(path.resolve(String(process.env.SRW_ZSXQ_ARCHIVE_DIR)));
  }
  candidates.push(
    path.join(root, '知识星球投研归档'),
    path.resolve(root, '..', '知识星球投研归档'),
    path.resolve(PATHS.appRoot, '..', '知识星球投研归档'),
    path.resolve(PATHS.appRoot, '..', '..', '知识星球投研归档')
  );
  if (options.allowDesktopFallback) {
    const userProfile = process.env.USERPROFILE || '';
    if (userProfile) {
      candidates.push(path.join(userProfile, 'Desktop', '二级投研', '知识星球投研归档'));
    }
  }

  const seen = new Set();
  for (const dir of candidates) {
    if (!dir) continue;
    const key = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // ignore unreadable path
    }
  }
  return '';
}

function detectLocalWechatToolDir(options = {}) {
  if (IS_PORTABLE_MODE || isResearchInstallerMode(options.isResearchInstaller)) return '';
  const candidates = [
    path.resolve(PATHS.projectRoot, '微信文章清洗工具'),
    path.resolve(PATHS.appRoot, '..', '微信文章清洗工具'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'cli.mjs')) && fs.existsSync(path.join(dir, 'package.json'))) {
      return dir;
    }
  }
  return '';
}

function detectLocalReportFolders(options = {}) {
  if (IS_PORTABLE_MODE || isResearchInstallerMode(options.isResearchInstaller)) return [];
  const folders = [];
  const zsxqArchiveDir = detectLocalZsxqArchiveDir({
    isResearchInstaller: options.isResearchInstaller,
    projectRoot: options.projectRoot,
    allowDesktopFallback: false,
  });
  if (zsxqArchiveDir) {
    folders.push({
      id: 'local_zsxq_archive',
      kind: 'zsxq_archive',
      name: '知识星球投研归档（按日自动归档目录）',
      dirPath: zsxqArchiveDir,
      route: 'both',
      extensions: ['.md', '.txt'],
      nameIncludes: '每日投研总结报告',
      supportsDateSubdirs: true,
      maxAgeDays: 3,
      enabled: true,
    });
  }
  const desktopParent = path.resolve(PATHS.projectRoot, '..');
  const zsxqReports = path.join(desktopParent, '信息搜集', 'reports');
  if (fs.existsSync(zsxqReports)) {
    folders.push({
      id: 'local_zsxq_reports',
      name: '知识星球每日投研总结报告（信息搜集/reports）',
      dirPath: zsxqReports,
      route: 'both',
      extensions: ['.md', '.txt'],
      nameIncludes: '每日投研总结报告',
      maxAgeDays: 2,
      enabled: true,
    });
  }
  return folders;
}

function buildDefaultConfig(options = {}) {
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const detectedWechatDir = detectLocalWechatToolDir({ isResearchInstaller: researchMode });
  const detectedFolders = detectLocalReportFolders({ isResearchInstaller: researchMode });

  return {
    version: '1.0',
    schedule: {
      enabled: false,
      dailyHour: 20,
      dailyMinute: 30,
      autoAiDistill: true,
      autoWechatSync: false, // 默认谨慎：避免无意识触碰微信读书频控，用户可在 UI 一键开启
      pushWebhookSummary: true,
      lookbackDays: 1,
      lastRunDate: null,
      lastRunAt: null,
    },
    zsxq: {
      enabled: !IS_PORTABLE_MODE && !researchMode,
      groups: [], // 由「探测我的星球」自动填充或用户勾选；便携版与投研分发版默认为空，绝不硬编码他人星球 ID
      maxTopicsPerGroup: 60,
      minChars: 45,
    },
    wechat: {
      enabled: Boolean(detectedWechatDir),
      toolDir: detectedWechatDir,
      webPort: researchMode ? 4547 : 4546,
      minChars: 180,
      accountRoutes: {}, // { [bookIdOrName]: { enabled: true, route: 'cognition' | 'methodology' | 'both' | 'sentiment' } }
    },
    localLoopback: {
      rsshubPort: null,
      allowedPorts: [],
    },
    localFolders: detectedFolders,
    publicFeeds: PUBLIC_FEED_CATALOG.map((f) => ({
      id: f.id,
      name: f.name,
      route: f.route,
      enabled:
        getEditionInfo().features.allowCommunityScrapers &&
        (f.id === 'wscn_global' || f.id === 'wscn_astock' || f.id === 'em_important' || f.id === 'em_company'),
      ...(Array.isArray(f.defaultSymbols) ? { symbols: [...f.defaultSymbols] } : {}),
    })),
    rssFeeds: [
      {
        id: 'rss_semieng',
        name: 'Semiconductor Engineering（半导体工程深度）',
        url: 'https://semiengineering.com/feed/',
        route: 'cognition',
        enabled: true,
      },
      {
        id: 'rss_techmeme',
        name: 'Techmeme（全球科技与 AI 头条聚合）',
        url: 'https://www.techmeme.com/feed.xml',
        route: 'cognition',
        enabled: getEditionInfo().isOpenSource,
      },
      ...(getEditionInfo().isOpenSource
        ? [
            {
              id: 'wm_fed_press',
              name: '美联储官方新闻稿（Federal Reserve）',
              url: 'https://www.federalreserve.gov/feeds/press_all.xml',
              route: 'cognition',
              enabled: true,
            },
          ]
        : []),
    ],
    updatedAt: null,
  };
}

function loadIntelConfig(options = {}) {
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const def = buildDefaultConfig({ isResearchInstaller: researchMode });
  const p = configPath();
  try {
    if (fs.existsSync(p)) {
      const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
      const mergedPublic = PUBLIC_FEED_CATALOG.map((cat) => {
        const existing = (raw.publicFeeds || []).find((x) => x.id === cat.id);
        const symbols = Array.isArray(existing?.symbols)
          ? existing.symbols.map((s) => String(s || '').trim().toUpperCase()).filter(Boolean).slice(0, 20)
          : Array.isArray(cat.defaultSymbols)
          ? [...cat.defaultSymbols]
          : undefined;
        return existing
          ? {
              id: cat.id,
              name: cat.name,
              route: ROUTE_OPTIONS.includes(existing.route) ? existing.route : cat.route,
              enabled: Boolean(existing.enabled),
              ...(symbols ? { symbols } : {}),
            }
          : def.publicFeeds.find((x) => x.id === cat.id);
      });
      const rawFolders = Array.isArray(raw.localFolders) ? raw.localFolders : def.localFolders;
      const safeFolders = researchMode ? rawFolders.filter((f) => !isPrivateZsxqFolderEntry(f)) : rawFolders;
      return {
        ...def,
        ...raw,
        schedule: { ...def.schedule, ...(raw.schedule || {}) },
        zsxq: researchMode
          ? { ...def.zsxq, enabled: false, groups: [] }
          : { ...def.zsxq, ...(raw.zsxq || {}), groups: Array.isArray(raw.zsxq?.groups) ? raw.zsxq.groups : def.zsxq.groups },
        wechat: {
          ...def.wechat,
          ...(raw.wechat || {}),
          accountRoutes: { ...(raw.wechat?.accountRoutes || {}) },
        },
        localLoopback: {
          rsshubPort: normalizePortNumber(raw.localLoopback?.rsshubPort ?? raw.rsshubPort ?? raw.rssHubPort ?? def.localLoopback?.rsshubPort),
          allowedPorts: normalizePortList(raw.localLoopback?.allowedPorts ?? raw.allowedLocalPorts ?? raw.localAllowedPorts ?? def.localLoopback?.allowedPorts),
        },
        localFolders: safeFolders,
        publicFeeds: mergedPublic,
        rssFeeds: Array.isArray(raw.rssFeeds) ? raw.rssFeeds : def.rssFeeds,
      };
    }
  } catch {
    // fallback
  }
  return def;
}

function saveIntelConfig(patch) {
  const cur = loadIntelConfig();
  const next = {
    ...cur,
    ...(patch || {}),
    schedule: { ...cur.schedule, ...(patch?.schedule || {}) },
    zsxq: {
      ...cur.zsxq,
      ...(patch?.zsxq || {}),
      groups: Array.isArray(patch?.zsxq?.groups) ? patch.zsxq.groups : cur.zsxq.groups,
    },
    wechat: {
      ...cur.wechat,
      ...(patch?.wechat || {}),
      accountRoutes: patch?.wechat?.accountRoutes
        ? { ...cur.wechat.accountRoutes, ...patch.wechat.accountRoutes }
        : cur.wechat.accountRoutes,
    },
    localLoopback: {
      rsshubPort: normalizePortNumber(
        patch?.localLoopback?.rsshubPort !== undefined
          ? patch.localLoopback.rsshubPort
          : patch?.rsshubPort !== undefined
          ? patch.rsshubPort
          : patch?.rssHubPort !== undefined
          ? patch.rssHubPort
          : cur.localLoopback?.rsshubPort
      ),
      allowedPorts: normalizePortList(
        patch?.localLoopback?.allowedPorts !== undefined
          ? patch.localLoopback.allowedPorts
          : patch?.allowedLocalPorts !== undefined
          ? patch.allowedLocalPorts
          : patch?.localAllowedPorts !== undefined
          ? patch.localAllowedPorts
          : cur.localLoopback?.allowedPorts
      ),
    },
    localFolders: Array.isArray(patch?.localFolders) ? patch.localFolders : cur.localFolders,
    publicFeeds: Array.isArray(patch?.publicFeeds) ? patch.publicFeeds : cur.publicFeeds,
    rssFeeds: Array.isArray(patch?.rssFeeds) ? patch.rssFeeds : cur.rssFeeds,
    updatedAt: nowOffsetISO(),
  };
  next.schedule.dailyHour = Math.max(0, Math.min(23, Number(next.schedule.dailyHour ?? 20)));
  next.schedule.dailyMinute = Math.max(0, Math.min(59, Number(next.schedule.dailyMinute ?? 30)));
  next.schedule.lookbackDays = Math.max(1, Math.min(14, Number(next.schedule.lookbackDays ?? 1)));
  fs.writeFileSync(configPath(), JSON.stringify(next, null, 2) + '\n', 'utf8');
  Object.assign(next.schedule, scheduledRunMetadata(loadInbox()));
  return next;
}

function loadWatermarks(inbox) {
  if (Object.hasOwn(inbox, 'watermarks')) {
    if (!inbox.watermarks || typeof inbox.watermarks !== 'object' || Array.isArray(inbox.watermarks)) throw new Error('情报去重记录格式异常');
    return { seen: inbox.watermarks };
  }
  if (fs.existsSync(watermarksPath())) {
    const raw = JSON.parse(fs.readFileSync(watermarksPath(), 'utf8'));
    if (!raw?.seen || typeof raw.seen !== 'object' || Array.isArray(raw.seen)) throw new Error('情报去重记录格式异常');
    return raw;
  }
  return { seen: {} };
}

function compactWatermarks(seen) {
  const entries = Object.entries(seen);
  if (entries.length > 5000) {
    entries.sort((a, b) => String(b[1]).localeCompare(String(a[1])));
    return Object.fromEntries(entries.slice(0, 4000));
  }
  return seen;
}

function normalizePortNumber(val) {
  if (val === null || val === undefined || val === '') return null;
  const n = Number(val);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
}

function normalizePortList(raw) {
  const list = Array.isArray(raw) ? raw : raw != null ? [raw] : [];
  const set = new Set();
  for (const item of list) {
    const p = normalizePortNumber(item);
    if (p !== null) set.add(p);
  }
  return [...set];
}

function extractLoopbackUrlPort(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  try {
    const u = new URL(rawUrl.trim());
    if (!['http:', 'https:'].includes(u.protocol) || !isLoopbackHost(u.hostname)) return null;
    const p = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);
    return normalizePortNumber(p);
  } catch {
    return null;
  }
}

function resolveLocalWebFetchPolicy(cfgInput = null) {
  const ed = getEditionInfo();
  const allowLocalLoopback = Boolean(ed.isPersonal && !isResearchInstallerMode());
  if (!allowLocalLoopback) {
    return { allowLocalLoopback: false, allowTunFakeIp: false, allowedLocalPorts: [] };
  }
  const savedCfg = loadIntelConfig();
  const cfg = cfgInput && typeof cfgInput === 'object' ? cfgInput : savedCfg;
  const ports = new Set();

  const addPort = (v) => {
    const p = normalizePortNumber(v);
    if (p !== null) ports.add(p);
  };

  // 默认包含微信清洗桥接端口
  addPort(cfg?.wechat?.webPort ?? savedCfg?.wechat?.webPort ?? 4546);
  // 显式登记的本地 RSSHub 端口与本地白名单端口
  for (const src of [savedCfg, cfg]) {
    if (!src || typeof src !== 'object') continue;
    addPort(src.localLoopback?.rsshubPort);
    addPort(src.rsshubPort);
    addPort(src.rssHubPort);
    addPort(src.localRssHubPort);
    for (const p of normalizePortList(src.localLoopback?.allowedPorts)) addPort(p);
    for (const p of normalizePortList(src.allowedLocalPorts)) addPort(p);
    for (const p of normalizePortList(src.localAllowedPorts)) addPort(p);
    addPort(extractLoopbackUrlPort(src.rsshubUrl));
    addPort(extractLoopbackUrlPort(src.rssHubUrl));
    addPort(extractLoopbackUrlPort(src.localLoopback?.rsshubUrl));
  }

  return {
    allowLocalLoopback: true,
    allowTunFakeIp: true,
    allowedLocalPorts: [...ports],
  };
}

function readInboxFile() {
  const file = inboxPath();
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { batches: [], updatedAt: null };
}

function loadInbox() {
  const raw = readInboxFile();
  if (Array.isArray(raw?.batches)) return raw;
  throw new Error('情报收件箱格式异常，已保留原文件');
}

function saveInbox(inbox) {
  const trimmed = {
    watermarks: compactWatermarks(loadWatermarks(inbox).seen),
    lastScheduled: inbox.lastScheduled || null,
    firstCollected: inbox.firstCollected || {},
    firstCollectedByWorkspace: inbox.firstCollectedByWorkspace || {},
    batches: (inbox.batches || []).filter((batch, index) =>
      index < 20 || batch.candidates?.some((candidate) => candidate.status === 'pending')),
    updatedAt: nowOffsetISO(),
  };
  atomicWriteFileSync(inboxPath(), JSON.stringify(trimmed, null, 2) + '\n', 'utf8');
  return trimmed;
}

// ============================================================================
// 通道 1：知识星球 zsxq-cli 探测与增量抓取
// ============================================================================

function resolveZsxqRunner() {
  const appdata = process.env.APPDATA || '';
  if (appdata) {
    const jsEntry = path.join(appdata, 'npm', 'node_modules', 'zsxq-cli', 'npm', 'scripts', 'zsxq-cli.js');
    if (fs.existsSync(jsEntry)) {
      return { bin: process.execPath, prefixArgs: [jsEntry], mode: 'node_js' };
    }
    const cmdPath = path.join(appdata, 'npm', 'zsxq-cli.cmd');
    if (fs.existsSync(cmdPath)) {
      return { bin: 'cmd.exe', prefixArgs: ['/c', cmdPath], mode: 'cmd' };
    }
  }
  return null;
}

async function runZsxqJson(args, timeout = 30000) {
  const runner = resolveZsxqRunner();
  if (!runner) {
    return { ok: false, notInstalled: true, error: '本机未检测到 zsxq-cli（请先 npm i -g zsxq-cli 并扫码登录）' };
  }
  const res = await execFileAsync(runner.bin, [...runner.prefixArgs, ...args], { timeout });
  if (!res.ok || !res.stdout.trim()) {
    return { ok: false, error: (res.stderr || res.stdout || res.error || 'zsxq-cli 执行失败').trim().slice(0, 240) };
  }
  try {
    return { ok: true, data: JSON.parse(res.stdout) };
  } catch (err) {
    return { ok: false, error: `zsxq-cli 输出解析失败: ${err.message}` };
  }
}

function cleanZsxqText(raw) {
  if (!raw) return { text: '', hashtags: [] };
  const hashtags = [];
  let s = String(raw).replace(/<e[^>]*type="([^"]*)"[^>]*title="([^"]*)"[^>]*\/?>/g, (_m, etype, title) => {
    let decoded = title || '';
    try { decoded = decodeURIComponent(decoded); } catch {}
    if (etype === 'hashtag') {
      const clean = decoded.replace(/^#+|#+$/g, '').trim();
      if (clean && !hashtags.includes(clean)) hashtags.push(clean);
      return `#${clean}# `;
    }
    return decoded;
  });
  s = s.replace(/<e[^>]*title="([^"]*)"[^>]*\/?>/g, (_m, title) => {
    try { return decodeURIComponent(title || ''); } catch { return title || ''; }
  });
  s = s.replace(/<[^>]+>/g, '');
  try { s = decodeURIComponent(s); } catch {}
  s = s.replace(/\u00a0/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { text: s, hashtags };
}

function guessDefaultZsxqRoute(name) {
  const s = String(name || '');
  if (/Mark|策略|方法|宏观|体系/i.test(s)) return 'both';
  if (/情绪|打板|短线|复盘/i.test(s)) return 'sentiment';
  return 'cognition';
}

async function probeZsxqGroups({ testAccess = true } = {}) {
  const runner = resolveZsxqRunner();
  if (!runner) {
    return {
      ok: true,
      installed: false,
      authenticated: false,
      groups: [],
      message: '未检测到本机 zsxq-cli。如需接入知识星球，请运行 npm i -g zsxq-cli 并执行 zsxq-cli auth login 后重新探测。',
    };
  }
  const listRes = await runZsxqJson(['group', '+list', '--limit', '50', '--json'], 25000);
  if (!listRes.ok) {
    return {
      ok: true,
      installed: true,
      authenticated: false,
      groups: [],
      message: `zsxq-cli 已安装，但拉取星球列表失败（可能未登录或凭证过期）：${listRes.error}`,
    };
  }

  const rawGroups = listRes.data?.groups || [];
  const cfg = loadIntelConfig();
  const existingMap = new Map((cfg.zsxq.groups || []).map((g) => [String(g.groupId), g]));
  const results = [];

  for (const g of rawGroups) {
    const groupId = String(g.group_id || '');
    const name = String(g.name || groupId);
    const memberCount = Number(g.statistics?.members?.count || 0);
    const type = String(g.type || 'pay');
    const prev = existingMap.get(groupId);
    let readable = prev?.readable ?? null;
    let latestDate = prev?.latestDate || '';
    let accessError = '';

    if (testAccess && groupId) {
      const probe = await runZsxqJson(['group', '+topics', '--group-id', groupId, '--limit', '2', '--json'], 15000);
      if (probe.ok) {
        const items = probe.data?.topics_brief || probe.data?.topics || [];
        readable = true;
        latestDate = items[0]?.create_time ? String(items[0].create_time).slice(0, 10) : '';
      } else {
        readable = false;
        accessError = probe.error || '未开通 Skill 权限';
      }
    }

    const activeAndUseful = readable && (Boolean(latestDate) || memberCount > 2);
    results.push({
      groupId,
      name,
      type,
      memberCount,
      readable: Boolean(readable),
      latestDate,
      accessError,
      enabled: prev ? Boolean(prev.enabled) : Boolean(activeAndUseful),
      route: prev?.route || guessDefaultZsxqRoute(name),
    });
  }

  // 自动把探测到的可读星球合并进本地配置（若用户尚未配置过任何星球）
  if (cfg.zsxq.groups.length === 0 && results.some((r) => r.readable)) {
    saveIntelConfig({
      zsxq: {
        ...cfg.zsxq,
        enabled: true,
        groups: results.filter((r) => r.readable && (r.latestDate || r.memberCount > 1)),
      },
    });
  }

  return {
    ok: true,
    installed: true,
    authenticated: true,
    totalCount: results.length,
    readableCount: results.filter((r) => r.readable).length,
    groups: results,
  };
}

async function fetchZsxqItems(cfg, sinceDate) {
  const items = [];
  const errors = [];
  if (!cfg.zsxq?.enabled) return { items, errors };
  const groups = (cfg.zsxq.groups || []).filter((g) => g.enabled && g.groupId);
  if (groups.length === 0) return { items, errors };

  const runner = resolveZsxqRunner();
  if (!runner) {
    errors.push('知识星球通道已启用，但本机未检测到 zsxq-cli');
    return { items, errors };
  }

  const maxPerGroup = Math.max(10, Math.min(120, Number(cfg.zsxq.maxTopicsPerGroup || 60)));
  const minChars = Math.max(20, Number(cfg.zsxq.minChars || 45));

  for (const g of groups) {
    let endTime = '';
    const collected = [];
    let failed = false;

    for (let page = 0; page < 4; page++) {
      const args = ['group', '+topics', '--group-id', String(g.groupId), '--limit', '30', '--json'];
      if (endTime) args.push('--end-time', endTime);
      const res = await runZsxqJson(args, 20000);
      if (!res.ok) {
        errors.push(`星球「${g.name}」拉取失败: ${res.error}`);
        failed = true;
        break;
      }
      const list = res.data?.topics_brief || res.data?.topics || [];
      if (list.length === 0) break;

      let reachedOlder = false;
      for (const t of list) {
        const ct = String(t.create_time || '');
        const d = ct.slice(0, 10);
        if (d && d < sinceDate) {
          reachedOlder = true;
          continue;
        }
        collected.push(t);
      }

      if (reachedOlder || collected.length >= maxPerGroup || !res.data?.has_more) break;
      const nxt = res.data?.next_end_time || list[list.length - 1]?.create_time || '';
      if (!nxt || nxt === endTime) break;
      endTime = nxt;
    }

    if (failed && collected.length === 0) continue;

    for (const t of collected.slice(0, maxPerGroup)) {
      const tid = String(t.topic_id || '');
      const ct = String(t.create_time || '');
      const rawText = t.content || t.title || '';
      const { text, hashtags } = cleanZsxqText(rawText);
      const plainNoTags = text.replace(/#[^#\s]+#/g, '').trim();
      if (plainNoTags.length < minChars) continue;

      const author = t.owner?.name || g.name;
      items.push({
        itemKey: `zsxq:${g.groupId}:${tid || sha1Short(text)}`,
        channel: 'zsxq',
        sourceName: `星球 · ${g.name}`,
        sourceId: String(g.groupId),
        route: g.route || 'cognition',
        title: plainNoTags.split(/\r?\n/)[0].slice(0, 72),
        author,
        publishedAt: ct,
        date: ct.slice(0, 10) || todayISO(),
        url: tid ? `https://wx.zsxq.com/group/${g.groupId}/topic/${tid}` : '',
        tags: hashtags,
        wordCount: plainNoTags.length,
        content: text.slice(0, 5000),
      });
    }
  }

  return { items, errors };
}

// ============================================================================
// 通道 2：微信公众号订阅中心（双向桥接「微信文章清洗工具」）
// ============================================================================

function guessDefaultWechatRoute(accountName, category = '') {
  const s = `${accountName} ${category}`;
  if (/复盘|短线|打板|情绪|盘面/.test(s)) return 'sentiment';
  if (/方法|策略|宏观|买方|框架|价值/.test(s)) return 'methodology';
  return 'cognition';
}

async function isPortAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch {
    return false;
  }
}

async function getWechatBridgeStatus(cfgInput) {
  const cfg = cfgInput || loadIntelConfig();
  const toolDir = String(cfg.wechat?.toolDir || '').trim();
  const webPort = Number(cfg.wechat?.webPort || 4546);
  const webUiUrl = `http://127.0.0.1:${webPort}`;

  if (!toolDir || !fs.existsSync(toolDir)) {
    return {
      ok: true,
      connected: false,
      toolDir,
      webUiUrl,
      webUiRunning: !isResearchInstallerMode() && await isPortAlive(webPort),
      accounts: [],
      totalArchived: 0,
      message: toolDir
        ? `指定目录不存在：${toolDir}`
        : '尚未配置「微信文章清洗工具」目录。如已下载该工具，请在下方填入文件夹路径即可双向桥接订阅与归档。',
    };
  }

  const cliPath = path.join(toolDir, 'cli.mjs');
  const subFile = path.join(toolDir, 'data', 'subscriptions.json');
  const archiveDir = path.join(toolDir, '公众号清洗归档');
  const indexFile = path.join(archiveDir, 'index.json');

  let subs = { accounts: [], scheduler: {}, recentRuns: [] };
  if (fs.existsSync(subFile)) {
    try {
      subs = JSON.parse(fs.readFileSync(subFile, 'utf8'));
    } catch {}
  }

  let totalArchived = 0;
  let latestArchivedDate = '';
  const accountRecentCounts = new Map();
  if (fs.existsSync(indexFile)) {
    try {
      const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
      const arts = Array.isArray(idx.articles) ? idx.articles : [];
      totalArchived = arts.length;
      const cutoff7 = todayISO(-7);
      for (const a of arts) {
        if (a.date && a.date > latestArchivedDate) latestArchivedDate = a.date;
        if (a.date && a.date >= cutoff7) {
          const k = a.weread_book_id || a.account || '';
          accountRecentCounts.set(k, (accountRecentCounts.get(k) || 0) + 1);
        }
      }
    } catch {}
  }

  const routeMap = cfg.wechat?.accountRoutes || {};
  const accounts = (subs.accounts || []).map((a) => {
    const key = a.bookId || a.id || a.name;
    const savedRoute = routeMap[key] || routeMap[a.name];
    return {
      id: key,
      bookId: a.bookId || a.id || '',
      name: a.name || key,
      category: a.category || '默认订阅',
      sourceEnabled: Boolean(a.enabled),
      enabled: savedRoute ? Boolean(savedRoute.enabled) : Boolean(a.enabled),
      route: savedRoute?.route || guessDefaultWechatRoute(a.name, a.category),
      lastArticleDate: a.lastArticleDate || '',
      lastArticleTitle: a.lastArticleTitle || '',
      totalSynced: Number(a.totalSynced || 0),
      recent7dCount: accountRecentCounts.get(key) || accountRecentCounts.get(a.name) || 0,
      lastStatus: a.lastStatus || 'idle',
      lastError: a.lastError || '',
    };
  });

  return {
    ok: true,
    connected: fs.existsSync(cliPath),
    toolDir,
    archiveDir,
    webUiUrl,
    webUiRunning: await isPortAlive(webPort),
    totalArchived,
    latestArchivedDate,
    accounts,
    lastGlobalCheckAt: subs.scheduler?.lastGlobalCheckAt || '',
  };
}

async function launchWechatWebUi(cfgInput) {
  const cfg = cfgInput || loadIntelConfig();
  const toolDir = String(cfg.wechat?.toolDir || '').trim();
  const webPort = Number(cfg.wechat?.webPort || 4546);
  const webUiUrl = `http://127.0.0.1:${webPort}`;
  if (isResearchInstallerMode() && !toolDir) throw new Error('请先选择自己的微信文章清洗工具目录');

  if (await isPortAlive(webPort)) {
    return { ok: true, alreadyRunning: true, webUiUrl };
  }
  const serverScript = path.join(toolDir, 'web-server.mjs');
  if (!toolDir || !fs.existsSync(serverScript)) {
    throw new Error('未找到微信文章清洗工具的 web-server.mjs，请先在信源配置中填写正确路径');
  }

  const child = spawn(process.execPath, [serverScript, '--port', String(webPort)], {
    cwd: toolDir,
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();

  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 250));
    if (await isPortAlive(webPort)) {
      return { ok: true, started: true, webUiUrl };
    }
  }
  return { ok: true, started: true, webUiUrl, note: '服务正在启动中，请稍等 1-2 秒刷新' };
}

async function triggerWechatIncrementalSync(cfgInput, bookId = '') {
  const cfg = cfgInput || loadIntelConfig();
  const toolDir = String(cfg.wechat?.toolDir || '').trim();
  const cliPath = path.join(toolDir, 'cli.mjs');
  if (!toolDir || !fs.existsSync(cliPath)) {
    throw new Error('未配置有效的「微信文章清洗工具」目录，无法执行公众号增量同步');
  }

  const args = [cliPath, 'sub-sync', '--json'];
  if (bookId) args.push('--book-id', String(bookId));
  const res = await execFileAsync(process.execPath, args, { cwd: toolDir, timeout: 180000 });
  let parsed = null;
  try {
    const jsonStart = res.stdout.indexOf('{');
    if (jsonStart >= 0) parsed = JSON.parse(res.stdout.slice(jsonStart));
  } catch {}

  if (!res.ok && !parsed) {
    throw new Error(`公众号增量同步失败：${(res.stderr || res.stdout || res.error).slice(0, 260)}`);
  }
  return {
    ok: true,
    summary: parsed || { rawOutput: res.stdout.slice(0, 600) },
    bridgeStatus: await getWechatBridgeStatus(cfg),
  };
}

function stripYamlFrontmatter(md) {
  const s = String(md || '');
  if (s.startsWith('---')) {
    const end = s.indexOf('\n---', 3);
    if (end > 0) return s.slice(end + 4).trim();
  }
  return s.trim();
}

function fetchWechatArchivedItems(cfg, sinceDate) {
  const items = [];
  const errors = [];
  if (!cfg.wechat?.enabled || !cfg.wechat?.toolDir) return { items, errors };

  const archiveDir = path.join(cfg.wechat.toolDir, '公众号清洗归档');
  const indexFile = path.join(archiveDir, 'index.json');
  if (!fs.existsSync(indexFile)) {
    errors.push(`未找到公众号归档索引：${indexFile}`);
    return { items, errors };
  }

  let articles = [];
  try {
    const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    articles = Array.isArray(idx.articles) ? idx.articles : [];
  } catch (err) {
    errors.push(`读取公众号索引失败：${err.message}`);
    return { items, errors };
  }

  const routeMap = cfg.wechat.accountRoutes || {};
  const minChars = Math.max(80, Number(cfg.wechat.minChars || 180));

  const recent = articles
    .filter((a) => a.date && a.date >= sinceDate)
    .sort((a, b) => String(b.published_at || b.date).localeCompare(String(a.published_at || a.date)))
    .slice(0, 60);

  for (const a of recent) {
    const key = a.weread_book_id || a.account || '';
    const rCfg = routeMap[key] || routeMap[a.account];
    if (rCfg && rCfg.enabled === false) continue;

    const fullPath = a.relative_path ? path.join(archiveDir, a.relative_path) : '';
    if (!fullPath || !fs.existsSync(fullPath)) continue;

    let body = '';
    try {
      body = stripYamlFrontmatter(fs.readFileSync(fullPath, 'utf8'));
    } catch {
      continue;
    }
    if (body.length < minChars) continue;

    const route = rCfg?.route || guessDefaultWechatRoute(a.account || '', '');
    items.push({
      itemKey: `wx:${a.content_sha256 || a.article_key || sha1Short(a.title + a.date)}`,
      channel: 'wechat',
      sourceName: `公众号 · ${a.account || '未知号'}`,
      sourceId: key,
      route,
      title: a.title || path.basename(fullPath, '.md'),
      author: a.author || a.account || '',
      publishedAt: a.published_at || '',
      date: a.date,
      url: a.source_url || '',
      tags: [a.account || '公众号'].filter(Boolean),
      wordCount: body.length,
      readNum: a.read_num || null,
      likeNum: a.like_num || null,
      content: body.slice(0, 7000),
    });
  }

  return { items, errors };
}

// ============================================================================
// 通道 3：本地研报 / 日报文件夹监听 + 知识星球投研归档双文件解析
// ============================================================================

function parseZsxqArchivePostsMarkdown(rawText, dateStr) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim()) ? String(dateStr).trim() : todayISO();
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  const reports = [];
  const posts = [];

  let currentSection = 'header';
  let currentGroup = '';
  let currentPost = null;

  const flushPost = () => {
    if (!currentPost) return;
    const body = currentPost.bodyLines.join('\n').trim();
    if (body.length > 0) {
      const firstLine = body.split('\n').map((l) => l.trim()).find((l) => l.length >= 4) || currentPost.refId;
      const cleanTitle = firstLine.replace(/^[📑📌📝📈📊💰🏆💡🤔⚠️🔥⚡️📰🔹🧩🔧🤝💼🔮🔋📜🧮🏭⚔️🧱\s#*-]+/, '').trim().slice(0, 96);
      posts.push({
        refId: currentPost.refId,
        group: currentPost.group,
        seq: currentPost.seq,
        time: currentPost.time,
        publishedAt: `${date}T${currentPost.time}+08:00`,
        availableAt: `${date}T${currentPost.time}+08:00`,
        date,
        author: currentPost.author,
        url: currentPost.url,
        title: cleanTitle || currentPost.refId,
        content: body,
        wordCount: body.length,
        kind: 'zsxq_post',
      });
    }
    currentPost = null;
  };

  for (const line of lines) {
    if (/^##\s+一、/.test(line)) {
      flushPost();
      currentSection = 'reports';
      continue;
    }
    if (/^##\s+二、/.test(line)) {
      flushPost();
      currentSection = 'posts';
      continue;
    }

    if (currentSection === 'reports') {
      const rm = line.match(/^\d+\.\s+`\[([^\]]+)\]`\s+\*\*(.+?)\*\*（[^）]*上传时间\s*`(\d{2}:\d{2}:\d{2})`[^）]*）(?:\s*→\s*`([^`]+)`)?/);
      if (rm) {
        const [, group, title, uploadTime, relPath] = rm;
        reports.push({
          refId: `report:${group}:${reports.length + 1}`,
          group: group.trim(),
          title: title.trim(),
          time: uploadTime,
          publishedAt: `${date}T${uploadTime}+08:00`,
          availableAt: `${date}T${uploadTime}+08:00`,
          date,
          relativePath: relPath ? relPath.trim() : '',
          kind: 'zsxq_report',
        });
      }
      continue;
    }

    if (currentSection === 'posts' || line.startsWith('#### ')) {
      const gm = line.match(/^###\s+【([^】]+)】/);
      if (gm) {
        flushPost();
        currentGroup = gm[1].trim();
        currentSection = 'posts';
        continue;
      }
      const pm = line.match(
        /^####\s+\[([^\]-]+)-(\d+)\]\s+(\d{2}:\d{2}:\d{2})\s*\|\s*作者：([^|\n]+?)(?:\s*\|\s*\[[^\]]*\]\(([^)]+)\))?\s*$/
      );
      if (pm) {
        flushPost();
        const [, group, seqStr, timeStr, author, url] = pm;
        const cleanGroup = group.trim() || currentGroup || '知识星球';
        currentPost = {
          refId: `${cleanGroup}-${seqStr}`,
          group: cleanGroup,
          seq: Number(seqStr),
          time: timeStr,
          author: author.trim(),
          url: (url || '').trim(),
          bodyLines: [],
        };
        currentSection = 'posts';
        continue;
      }
      if (currentPost) {
        currentPost.bodyLines.push(line);
      }
    }
  }
  flushPost();

  return { date, reports, posts };
}

function parseZsxqDailySummaryMarkdown(rawText, dateStr) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim()) ? String(dateStr).trim() : todayISO();
  const text = String(rawText || '').replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  const noteLines = [];
  const coreHighlights = [];
  const sectorSections = [];
  let inNote = false;
  let currentH2 = '';
  let currentH3 = null;

  const extractRefs = (str) => {
    const refs = [];
    for (const m of String(str || '').matchAll(/\[([^\]\s-]+-\d+)\]\((https?:\/\/[^)]+)\)/g)) {
      refs.push({ refId: m[1], url: m[2] });
    }
    return refs;
  };

  for (const line of lines) {
    if (/^>\s*\[!NOTE\]/i.test(line)) {
      inNote = true;
      continue;
    }
    if (inNote) {
      if (line.startsWith('>')) {
        noteLines.push(line.replace(/^>\s?/, '').trim());
        continue;
      }
      inNote = false;
    }

    const h2 = line.match(/^##\s+(.+)$/);
    if (h2) {
      currentH2 = h2[1].trim();
      currentH3 = null;
      continue;
    }
    const h3 = line.match(/^###\s+(.+)$/);
    if (h3) {
      currentH3 = { heading: h3[1].trim(), section: currentH2, bullets: [], refs: [] };
      sectorSections.push(currentH3);
      continue;
    }

    if (/核心脉络速览/.test(currentH2)) {
      const bm = line.match(/^\d+\.\s+(.+)$/);
      if (bm) {
        const body = bm[1].trim();
        const titleM = body.match(/^\*\*(.+?)\*\*[：:]?\s*(.*)$/);
        coreHighlights.push({
          title: titleM ? titleM[1].trim() : body.slice(0, 60),
          body,
          refs: extractRefs(body),
        });
      }
    } else if (currentH3) {
      const trimmed = line.trim();
      if (/^[-*]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
        const itemText = trimmed.replace(/^(?:[-*]|\d+\.)\s+/, '').trim();
        if (itemText.length >= 12) {
          const refs = extractRefs(itemText);
          currentH3.bullets.push({ text: itemText, refs });
          currentH3.refs.push(...refs);
        }
      } else if (trimmed.startsWith('|') && !trimmed.startsWith('| :---') && !trimmed.startsWith('|---') && !/^\|(?:\s*(?:维度|细分方向|细分环节|市场\/资产))/.test(trimmed)) {
        const cols = trimmed.split('|').map((c) => c.trim()).filter(Boolean);
        if (cols.length >= 2) {
          const rowText = cols.join(' | ');
          const refs = extractRefs(rowText);
          currentH3.bullets.push({ text: rowText, refs });
          currentH3.refs.push(...refs);
        }
      }
    }
  }

  return {
    date,
    noteSummary: noteLines.join(' ').trim(),
    coreHighlights,
    sectorSections,
    rawLength: text.length,
  };
}

function parseZsxqArchiveDirectory(dayDir, dateStr) {
  const resolved = path.resolve(String(dayDir || ''));
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || '').trim())
    ? String(dateStr).trim()
    : (path.basename(resolved).match(/\d{4}-\d{2}-\d{2}/) || [])[0] || todayISO();

  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return {
      exists: false,
      date,
      dayDir: resolved,
      summaryFile: null,
      postsFile: null,
      summary: null,
      posts: [],
      reports: [],
    };
  }

  const entries = fs.readdirSync(resolved, { withFileTypes: true }).filter((e) => e.isFile());
  const summaryEntry =
    entries.find((e) => e.name === `${date}_每日投研总结报告.md`) ||
    entries.find((e) => /每日投研总结报告\.md$/i.test(e.name));
  const postsEntry =
    entries.find((e) => e.name === `${date}_知识星球帖子全文归档.md`) ||
    entries.find((e) => /知识星球帖子全文归档\.md$/i.test(e.name));

  const summaryFile = summaryEntry ? path.join(resolved, summaryEntry.name) : null;
  const postsFile = postsEntry ? path.join(resolved, postsEntry.name) : null;

  let parsedPosts = { date, reports: [], posts: [] };
  if (postsFile && fs.existsSync(postsFile)) {
    parsedPosts = parseZsxqArchivePostsMarkdown(fs.readFileSync(postsFile, 'utf8'), date);
  }
  let parsedSummary = null;
  if (summaryFile && fs.existsSync(summaryFile)) {
    parsedSummary = parseZsxqDailySummaryMarkdown(fs.readFileSync(summaryFile, 'utf8'), date);
  }

  return {
    exists: Boolean(summaryFile || postsFile),
    date,
    dayDir: resolved,
    summaryFile,
    postsFile,
    summary: parsedSummary,
    posts: parsedPosts.posts,
    reports: parsedPosts.reports,
  };
}

async function fetchLocalFolderItems(cfg, sinceDate) {
  const items = [];
  const errors = [];
  const researchMode = isResearchInstallerMode();
  const folders = (cfg.localFolders || []).filter(
    (f) => f.enabled && f.dirPath && (!researchMode || !isPrivateZsxqFolderEntry(f))
  );

  for (const folder of folders) {
    const dir = path.resolve(String(folder.dirPath));
    if (!fs.existsSync(dir)) {
      errors.push(`本地监听目录不存在：${dir}`);
      continue;
    }
    const exts = new Set(
      (Array.isArray(folder.extensions) && folder.extensions.length > 0 ? folder.extensions : ['.md', '.txt', '.html', '.pdf', '.docx']).map((e) =>
        String(e).toLowerCase().startsWith('.') ? String(e).toLowerCase() : `.${String(e).toLowerCase()}`
      )
    );
    const maxAgeDays = Math.max(1, Number(folder.maxAgeDays || 3));
    const cutoffMs = Date.now() - maxAgeDays * 86400000;
    const nameFilter = String(folder.nameIncludes || '').trim();

    let dirEntries = [];
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      errors.push(`扫描目录失败 ${dir}: ${err.message}`);
      continue;
    }

    const candidateFiles = [];
    for (const entry of dirEntries) {
      if (entry.isFile()) {
        candidateFiles.push({ fullPath: path.join(dir, entry.name), name: entry.name, subdirDate: '' });
      } else if (entry.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(entry.name)) {
        if (entry.name < sinceDate) continue;
        try {
          const subEntries = fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true }).filter((e) => e.isFile());
          for (const sub of subEntries) {
            candidateFiles.push({
              fullPath: path.join(dir, entry.name, sub.name),
              name: sub.name,
              subdirDate: entry.name,
            });
          }
        } catch {
          // ignore unreadable date subdir
        }
      }
    }

    for (const entry of candidateFiles) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!exts.has(ext)) continue;
      if (nameFilter && !entry.name.includes(nameFilter)) continue;

      const fullPath = entry.fullPath;
      let stat;
      try {
        stat = fs.statSync(fullPath);
      } catch {
        continue;
      }

      // 优先以目录名/文件名中的 YYYY-MM-DD 或北京时间修改时间过滤
      const dm = entry.name.match(/(\d{4}-\d{2}-\d{2})/);
      const mtimeDateBjt = formatBjtDate(stat.mtimeMs);
      const fileDate = entry.subdirDate || (dm ? dm[1] : mtimeDateBjt);
      if (fileDate < sinceDate && stat.mtimeMs < cutoffMs) continue;

      let text = '';
      let publishedAt = '';
      try {
        if (ext === '.pdf' || ext === '.docx') {
          const buf = fs.readFileSync(fullPath);
          const extracted = await extractDocumentText({ fileName: entry.name, base64: buf.toString('base64') });
          text = extracted.text || '';
        } else {
          const raw = fs.readFileSync(fullPath, 'utf8');
          if (ext === '.html' || ext === '.htm') publishedAt = articlePublishedTime(raw);
          text = ext === '.html' || ext === '.htm' ? stripHtml(raw) : stripYamlFrontmatter(raw);
        }
      } catch (err) {
        errors.push(`解析本地文件失败 ${entry.name}: ${err.message}`);
        continue;
      }

      if (text.trim().length < 120) continue;

      items.push({
        itemKey: `local:${sha1Short(fullPath)}:${Math.floor(stat.mtimeMs / 1000)}`,
        channel: 'local_folder',
        sourceName: `本地目录 · ${folder.name || path.basename(dir)}`,
        sourceId: folder.id || dir,
        route: folder.route || 'cognition',
        title: entry.name.replace(/\.[^.]+$/, ''),
        author: folder.name || '本地文档',
        publishedAt:
          publishedAt ||
          (Number.isFinite(stat.mtimeMs)
            ? (!entry.subdirDate && !dm) || mtimeDateBjt <= fileDate
              ? formatBjtIso(stat.mtimeMs)
              : `${fileDate}T${formatBjtIso(stat.mtimeMs).slice(11)}`
            : fileDate
            ? `${fileDate}T19:30:00+08:00`
            : ''),
        date: fileDate,
        url: '',
        tags: entry.subdirDate ? ['本地报告', '知识星球归档'] : ['本地报告'],
        wordCount: text.length,
        content: text.slice(0, 14000),
      });
    }
  }

  return { items, errors };
}

// ============================================================================
// 通道 4：免费公开实时电报 & 零依赖 XML RSS/Atom 解析器 & 单篇链接快采
// ============================================================================

function parsePolymarketMarkets(rawMarkets, opts = {}) {
  const list = Array.isArray(rawMarkets) ? rawMarkets : [];
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const minDaysToEnd = Number.isFinite(opts.minDaysToEnd) ? opts.minDaysToEnd : 2;
  const maxItems = Math.max(1, Math.min(30, Number(opts.maxItems || 12)));
  const sourceName = opts.sourceName || 'Polymarket · 全球宏观/科技/政策预测市场赔率';
  const sourceId = opts.sourceId || 'polymarket_macro';
  const route = opts.route || 'cognition';
  const dateStr = opts.dateStr || todayISO();
  const collectedIso = new Date(nowMs).toISOString();

  const parsed = [];
  for (const m of list) {
    if (!m || m.closed === true || m.active === false) continue;
    const question = String(m.question || m.title || '').trim();
    if (question.length < 8) continue;

    // Parse outcome names and probabilities (gamma-api returns JSON strings or arrays)
    let outcomes = m.outcomes;
    let prices = m.outcomePrices;
    try {
      if (typeof outcomes === 'string') outcomes = JSON.parse(outcomes);
      if (typeof prices === 'string') prices = JSON.parse(prices);
    } catch {
      continue;
    }
    if (!Array.isArray(outcomes) || !Array.isArray(prices) || outcomes.length !== prices.length || !outcomes.length) {
      continue;
    }
    const pairs = outcomes
      .map((label, idx) => ({ label: String(label || '').trim(), prob: Number(prices[idx]) }))
      .filter((p) => p.label && Number.isFinite(p.prob) && p.prob >= 0 && p.prob <= 1);
    if (!pairs.length) continue;

    // Filter out already-decided markets where no outcome sits in contested [0.03, 0.97]
    const contested = pairs.some((p) => p.prob >= 0.03 && p.prob <= 0.97);
    if (!contested) continue;

    const endRaw = String(m.endDate || m.end_date_iso || '').trim();
    if (endRaw) {
      const endMs = Date.parse(endRaw);
      if (Number.isFinite(endMs) && (endMs - nowMs) / 86400000 < minDaysToEnd) continue;
    }

    const vol24h = Number(m.volume24hr ?? m.volume24h ?? 0) || 0;
    const volTotal = Number(m.volumeNum ?? m.volume ?? 0) || 0;
    const liquidity = Number(m.liquidityNum ?? m.liquidity ?? 0) || 0;
    const slug = String(m.events?.[0]?.slug || m.slug || '').trim();
    const url = slug ? `https://polymarket.com/event/${slug}` : 'https://polymarket.com/';
    const topPairs = [...pairs].sort((a, b) => b.prob - a.prob).slice(0, 4);
    const probSummary = topPairs.map((p) => `${p.label}: ${(p.prob * 100).toFixed(1)}%`).join(' | ');
    const lead = topPairs[0];
    const bodyLines = [
      `预测市场问题：${question}`,
      `当前隐含赔率：${probSummary}`,
      `24h 成交量：$${Math.round(vol24h).toLocaleString()} | 累计成交：$${Math.round(volTotal).toLocaleString()} | 流动性：$${Math.round(liquidity).toLocaleString()}`,
      ...(endRaw ? [`结算/到期日：${endRaw.slice(0, 10)}`] : []),
      `口径说明：实时真金白银预测市场快照（采集时点 ${collectedIso.slice(0, 16)}Z），仅代表当前点时赔率，不含历史回补序列。`,
    ];
    parsed.push({
      sortScore: vol24h > 0 ? vol24h : volTotal * 0.05,
      item: {
        itemKey: `polymarket:${m.id || m.conditionId || sha1Short(question)}:${dateStr}`,
        channel: 'public_feed',
        sourceName,
        sourceId,
        route,
        title: `[Polymarket ${(lead.prob * 100).toFixed(0)}%] ${question.slice(0, 68)}`,
        author: 'Polymarket Gamma',
        publishedAt: collectedIso,
        date: dateStr,
        url,
        tags: ['Polymarket', '预测市场赔率', '海外另类数据'],
        wordCount: bodyLines.join('\n').length,
        content: bodyLines.join('\n'),
        altMetrics: {
          leadOutcome: lead.label,
          leadProbPct: Number((lead.prob * 100).toFixed(2)),
          volume24hr: Math.round(vol24h),
          liquidity: Math.round(liquidity),
          endDate: endRaw ? endRaw.slice(0, 10) : '',
        },
      },
    });
  }

  return parsed
    .sort((a, b) => b.sortScore - a.sortScore)
    .slice(0, maxItems)
    .map((x) => x.item);
}

function parseStockTwitsStream(symbol, payload, opts = {}) {
  const sym = String(symbol || payload?.symbol?.symbol || '').trim().toUpperCase();
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  if (!sym || !messages.length) return null;

  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const dateStr = opts.dateStr || todayISO();
  const sourceName = opts.sourceName || 'StockTwits · 美股/科技核心标的散户情绪';
  const sourceId = opts.sourceId || 'stocktwits_sentiment';
  const route = opts.route || 'sentiment';

  let bullish = 0;
  let bearish = 0;
  const snippets = [];
  for (const msg of messages) {
    const sent = String(msg?.entities?.sentiment?.basic || '').trim();
    if (sent === 'Bullish') bullish += 1;
    else if (sent === 'Bearish') bearish += 1;
    const text = stripHtml(msg?.body || '').replace(/\s+/g, ' ').trim();
    if (text.length >= 20 && snippets.length < 4) {
      const likes = Number(msg?.likes?.total || 0);
      snippets.push(`- [${sent || 'Neutral'}${likes > 0 ? ` · ${likes}赞` : ''}] ${text.slice(0, 140)}`);
    }
  }
  const labeled = bullish + bearish;
  const bullishPct = labeled > 0 ? Number(((bullish / labeled) * 100).toFixed(1)) : null;
  const netScore = labeled > 0 ? Number((((bullish - bearish) / labeled) * 100).toFixed(1)) : null;
  const sentimentTag =
    bullishPct === null ? '中性/无标签' : bullishPct >= 65 ? '偏多拥挤' : bullishPct <= 35 ? '偏空悲观' : '多空均衡';
  const latestCreated = String(messages[0]?.created_at || new Date(nowMs).toISOString());

  const lines = [
    `标的：$${sym}（${payload?.symbol?.title || sym}）`,
    `情绪统计（近 ${messages.length} 条流消息）：看多 ${bullish} 条 / 看空 ${bearish} 条 / 已标注 ${labeled} 条` +
      (bullishPct !== null ? ` | 看多占比 ${bullishPct}% | 净情绪 ${netScore >= 0 ? '+' : ''}${netScore}（${sentimentTag}）` : ' | 暂无足够多空标注'),
    ...(snippets.length ? ['代表性讨论摘录：', ...snippets] : []),
    `口径说明：StockTwits 散户自标注情绪流存在喊单与机器人噪声，宜作拥挤度/逆向情绪参考，不可单凭情绪下单。`,
  ];
  const body = lines.join('\n');

  return {
    itemKey: `stocktwits:${sym}:${dateStr}`,
    channel: 'public_feed',
    sourceName,
    sourceId,
    route,
    title: `[StockTwits $${sym}] ${bullishPct !== null ? `看多 ${bullishPct}% (${bullish}/${bearish})` : `活跃讨论 ${messages.length} 条`} · ${sentimentTag}`,
    author: 'StockTwits Stream',
    publishedAt: latestCreated,
    date: dateStr,
    url: `https://stocktwits.com/symbol/${encodeURIComponent(sym)}`,
    tags: ['StockTwits', '美股情绪', sym, sentimentTag],
    wordCount: body.length,
    content: body,
    altMetrics: {
      symbol: sym,
      messageCount: messages.length,
      bullish,
      bearish,
      bullishPct,
      netSentimentScore: netScore,
    },
  };
}

async function fetchPublicFeeds(cfg, sinceDate, deps = {}) {
  const fetchImpl = typeof deps.fetchImpl === 'function' ? deps.fetchImpl : fetch;
  const items = [];
  const errors = [];
  if (!getEditionInfo().features.allowCommunityScrapers) {
    return {
      items,
      errors: [],
      notice: '当前商业版已按合规边界关闭第三方资讯站公开抓取，请改用合法授权 RSS / 本地研报目录 / 合规 Webhook 推送。',
    };
  }
  const enabledList = (cfg.publicFeeds || []).filter((f) => f.enabled);

  for (const fCfg of enabledList) {
    const meta = PUBLIC_FEED_CATALOG.find((c) => c.id === fCfg.id);
    if (!meta) continue;

    try {
      if (meta.kind === 'wscn') {
        const url = `https://api-one-wscn.awtmt.com/apiv1/content/lives?channel=${encodeURIComponent(meta.channel)}&limit=30`;
        const r = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(10000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const j = await r.json();
        const rawItems = j?.data?.items || [];
        for (const it of rawItems) {
          const score = Number(it.score || 1);
          if (meta.minScore && score < meta.minScore && rawItems.length > 8) continue;
          const dt = it.display_time ? new Date(it.display_time * 1000) : new Date();
          const pad = (n) => String(n).padStart(2, '0');
          const dStr = `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
          if (dStr < sinceDate) continue;
          const body = stripHtml(it.content_text || it.content || '');
          if (body.length < 30) continue;
          const title = String(it.title || body.slice(0, 65)).trim();
          items.push({
            itemKey: `wscn:${meta.channel}:${it.id || sha1Short(body)}`,
            channel: 'public_feed',
            sourceName: meta.name,
            sourceId: meta.id,
            route: fCfg.route || meta.route,
            title,
            author: '华尔街见闻',
            publishedAt: it.display_time && Number.isFinite(dt.getTime()) ? dt.toISOString() : '',
            date: dStr,
            url: it.uri || '',
            tags: score >= 2 ? ['重要标红', '7x24电报'] : ['7x24电报'],
            wordCount: body.length,
            content: body.slice(0, 2000),
          });
        }
      } else if (meta.kind === 'eastmoney') {
        const url = `https://np-listapi.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=${meta.fastColumn}&sortEnd=&pageSize=25&req_trace=${Date.now()}`;
        const j = await fetchEastmoneyJson(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeoutMs: 10000 });
        const list = j?.data?.fastNewsList || [];
        for (const it of list) {
          const showTime = String(it.showTime || '');
          const dStr = showTime.slice(0, 10) || todayISO();
          if (dStr < sinceDate) continue;
          const title = stripHtml(it.title || '');
          const summary = stripHtml(it.summary || '');
          const body = summary && summary !== title ? `${title}\n${summary}` : title;
          if (body.length < 25) continue;
          items.push({
            itemKey: `em:${meta.fastColumn}:${it.code || sha1Short(body)}`,
            channel: 'public_feed',
            sourceName: meta.name,
            sourceId: meta.id,
            route: fCfg.route || meta.route,
            title: title.slice(0, 75),
            author: '东方财富快讯',
            publishedAt: showTime.slice(0, 16),
            date: dStr,
            url: it.code ? `https://finance.eastmoney.com/a/${it.code}.html` : '',
            tags: meta.fastColumn === '103' ? ['公司公告'] : ['产业要闻'],
            wordCount: body.length,
            content: body.slice(0, 2000),
          });
        }
      } else if (meta.kind === 'polymarket') {
        const url = 'https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=40&order=volume24hr&ascending=false';
        const r = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(12000) });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const rawMarkets = await r.json();
        const pmItems = parsePolymarketMarkets(rawMarkets, {
          sourceName: meta.name,
          sourceId: meta.id,
          route: fCfg.route || meta.route,
          dateStr: todayISO(),
          maxItems: 12,
        });
        items.push(...pmItems);
      } else if (meta.kind === 'stocktwits') {
        const symbols = (Array.isArray(fCfg.symbols) && fCfg.symbols.length ? fCfg.symbols : meta.defaultSymbols || ['NVDA', 'AAPL', 'SPY'])
          .map((s) => String(s || '').trim().toUpperCase().replace(/[^A-Z0-9.-]/g, ''))
          .filter(Boolean)
          .slice(0, 12);
        for (const sym of symbols) {
          try {
            const url = `https://api.stocktwits.com/api/2/streams/symbol/${encodeURIComponent(sym)}.json`;
            const r = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
            if (!r.ok) {
              errors.push(`StockTwits $${sym} 返回 HTTP ${r.status}`);
              continue;
            }
            const payload = await r.json();
            const parsedItem = parseStockTwitsStream(sym, payload, {
              sourceName: meta.name,
              sourceId: meta.id,
              route: fCfg.route || meta.route,
              dateStr: todayISO(),
            });
            if (parsedItem) items.push(parsedItem);
          } catch (symErr) {
            errors.push(`StockTwits $${sym} 抓取失败: ${symErr.message}`);
          }
        }
      }
    } catch (err) {
      errors.push(`公开源「${meta.name}」抓取失败: ${err.message}`);
    }
  }

  return { items, errors };
}

function extractXmlTag(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tagName}>`, 'i');
  const m = block.match(re);
  if (!m) return '';
  let v = m[1].trim();
  const cdata = v.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
  if (cdata) v = cdata[1];
  return v.trim();
}

function sanitizeHttpUrl(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString();
    }
  } catch {
    // invalid or non-absolute URL
  }
  return '';
}

function parseRssOrAtomXml(xmlText) {
  const entries = [];
  const itemMatches = xmlText.match(/<item\b[\s\S]*?<\/item>/gi) || [];
  for (const block of itemMatches.slice(0, 25)) {
    const title = stripHtml(extractXmlTag(block, 'title'));
    const link = sanitizeHttpUrl(stripHtml(extractXmlTag(block, 'link') || extractXmlTag(block, 'guid')));
    const pubDate = stripHtml(extractXmlTag(block, 'pubDate') || extractXmlTag(block, 'dc:date'));
    const desc = stripHtml(extractXmlTag(block, 'content:encoded') || extractXmlTag(block, 'description'));
    if (title || desc) entries.push({ title, link, pubDate, content: desc });
  }
  if (entries.length > 0) return entries;

  const atomMatches = xmlText.match(/<entry\b[\s\S]*?<\/entry>/gi) || [];
  for (const block of atomMatches.slice(0, 25)) {
    const title = stripHtml(extractXmlTag(block, 'title'));
    const rawHref = (block.match(/<link\b[^>]*\bhref=(?:"([^"]+)"|'([^']+)')/i) || []);
    const linkHref = sanitizeHttpUrl(stripHtml(rawHref[1] || rawHref[2] || ''));
    const pubDate = stripHtml(extractXmlTag(block, 'published'));
    const desc = stripHtml(extractXmlTag(block, 'content') || extractXmlTag(block, 'summary'));
    if (title || desc) entries.push({ title, link: linkHref, pubDate, content: desc });
  }
  return entries;
}

async function fetchRssFeeds(cfg, sinceDate, options = {}) {
  const feeds = (cfg.rssFeeds || []).filter((r) => r.enabled && r.url);
  if (feeds.length === 0) return { items: [], errors: [] };
  const policy = resolveLocalWebFetchPolicy(cfg);
  const safeTransportOpts = options && typeof options === 'object' ? options : {};
  const fetchOpts = {
    timeoutMs: safeTransportOpts.timeoutMs || 12000,
    maxBytes: safeTransportOpts.maxBytes || MAX_PUBLIC_WEB_BYTES,
    allowLocalLoopback: policy.allowLocalLoopback,
    allowTunFakeIp: policy.allowTunFakeIp,
    allowedLocalPorts: policy.allowedLocalPorts,
    ...(typeof safeTransportOpts.lookupFn === 'function' ? { lookupFn: safeTransportOpts.lookupFn } : {}),
    ...(typeof safeTransportOpts.mockFetch === 'function' ? { mockFetch: safeTransportOpts.mockFetch } : {}),
    ...(safeTransportOpts.signal ? { signal: safeTransportOpts.signal } : {}),
    ...(safeTransportOpts.forceSocket === true ? { forceSocket: true } : {}),
  };
  const reqHeaders = {
    'User-Agent': 'Mozilla/5.0 SecondaryResearchWorkbench/1.0',
    Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*',
  };

  const perFeedResults = new Array(feeds.length);
  const concurrency = Math.max(1, Math.min(4, Number(safeTransportOpts.concurrency) || 4, feeds.length));
  let cursor = 0;

  async function worker() {
    while (cursor < feeds.length) {
      const idx = cursor++;
      const feed = feeds[idx];
      const feedItems = [];
      const feedErrors = [];
      try {
        const xml = await readPublicWebContent(feed.url, reqHeaders, fetchOpts);
        const parsed = parseRssOrAtomXml(xml);
        if (parsed.length === 0) {
          feedErrors.push(`RSS「${feed.name}」未解析到条目（可能非标准 XML/Atom 格式）`);
        } else {
          // RSS 科技周更源放宽到 7 天，避免国外深度源在 1 天窗口为空
          const rssCutoff = sinceDate < todayISO(-7) ? sinceDate : todayISO(-7);
          for (const e of parsed.slice(0, 15)) {
            let dStr = formatBjtDate();
            let pStr = '';
            if (e.pubDate) {
              const dt = new Date(e.pubDate);
              if (!Number.isNaN(dt.getTime())) {
                dStr = formatBjtDate(dt.getTime());
                pStr = formatBjtIso(dt.getTime());
              }
            }
            if (dStr < rssCutoff) continue;

            const body = e.content && e.content.length > 30 ? `${e.title}\n${e.content}` : e.title;
            feedItems.push({
              itemKey: `rss:${feed.id || sha1Short(feed.url)}:${sha1Short(e.link || e.title)}`,
              channel: 'rss',
              sourceName: `RSS · ${feed.name}`,
              sourceId: feed.id || feed.url,
              route: feed.route || 'cognition',
              title: e.title.slice(0, 100),
              author: feed.name,
              publishedAt: pStr,
              date: dStr,
              url: sanitizeHttpUrl(e.link) || sanitizeHttpUrl(feed.url),
              tags: ['RSS订阅'],
              wordCount: body.length,
              content: body.slice(0, 4000),
            });
          }
        }
      } catch (err) {
        feedErrors.push(`RSS「${feed.name}」抓取失败: ${err.message}`);
      }
      perFeedResults[idx] = { items: feedItems, errors: feedErrors };
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  const items = [];
  const errors = [];
  for (const r of perFeedResults) {
    if (!r) continue;
    items.push(...r.items);
    errors.push(...r.errors);
  }
  return { items, errors };
}

async function fetchSinglePublicUrl(rawUrl, route = 'cognition', options = {}) {
  const url = String(rawUrl || '').trim();
  if (!/^https?:\/\//i.test(url)) throw new Error('请输入有效的 http:// 或 https:// 文章链接');

  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
  };
  const policy = resolveLocalWebFetchPolicy(options?.config || null);
  const safeTransportOpts = options && typeof options === 'object' ? options : {};
  const html = await readPublicArticle(url, headers, {
    timeoutMs: safeTransportOpts.timeoutMs || 15000,
    maxBytes: safeTransportOpts.maxBytes || MAX_PUBLIC_WEB_BYTES,
    allowLocalLoopback: policy.allowLocalLoopback,
    allowTunFakeIp: policy.allowTunFakeIp,
    allowedLocalPorts: policy.allowedLocalPorts,
    ...(typeof safeTransportOpts.lookupFn === 'function' ? { lookupFn: safeTransportOpts.lookupFn } : {}),
    ...(typeof safeTransportOpts.mockFetch === 'function' ? { mockFetch: safeTransportOpts.mockFetch } : {}),
    ...(safeTransportOpts.signal ? { signal: safeTransportOpts.signal } : {}),
    ...(safeTransportOpts.forceSocket === true ? { forceSocket: true } : {}),
  });

  const titleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i) || html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = stripHtml(titleMatch ? titleMatch[1] : url).slice(0, 100);

  // 针对微信公众号公开页优先提取 js_content
  let bodyHtml = html;
  const wxBody = html.match(/<div[^>]+id="js_content"[^>]*>([\s\S]*?)<\/div>\s*(?:<script|<div[^>]+id="js_tags")/i);
  if (wxBody) bodyHtml = wxBody[1];
  const text = stripHtml(bodyHtml);
  if (text.length < 80) {
    throw new Error('页面正文过短或需要登录/人机校验，建议通过「微信文章清洗工具」或手动粘贴文本处理');
  }

  return {
    itemKey: `url:${sha1Short(url)}`,
    channel: 'manual_url',
    sourceName: '单篇快采链接',
    sourceId: url,
    route: ROUTE_OPTIONS.includes(route) ? route : 'cognition',
    title: title || '外部网页文章',
    author: new URL(url).hostname,
    publishedAt: articlePublishedTime(html),
    collectedAt: nowOffsetISO(),
    date: todayISO(),
    url,
    tags: ['单篇快采'],
    wordCount: text.length,
    content: text.slice(0, 12000),
  };
}

// ============================================================================
// 三轨聚合打包 + AI 提纯 + 候选收件箱（Intel Inbox）
// ============================================================================

function dotProductNormalized(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  const len = a.length;
  for (let i = 0; i < len; i++) dot += a[i] * b[i];
  return dot;
}

/**
 * Stage-1 本地语义去重与新颖度初筛漏斗（RTX 5090 D CUDA / 离线 JS 零成本毫秒层）
 * - 批内近重复归并（cosine >= intraDedupThreshold，默认 0.90），避免同源快讯反复消耗云端 Token；
 * - 对照既有三库卡片计算 maxKbSimilarity 与 noveltyScore = 1 - maxKbSimilarity；
 * - 为高相似但有增量的条目自动标注 mostSimilarCardId（提示云端优先走 amendments 增订），将近 verbatim 重复项标注为 near_duplicate_kb。
 */
async function scoreAndDedupeIntelItems(items, workspace = null, options = {}) {
  const t0 = Date.now();
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) {
    return {
      kept: [],
      deduped: [],
      stats: { inputCount: 0, keptCount: 0, intraDedupedCount: 0, kbNearDuplicateCount: 0, elapsedMs: 0, backend: 'empty' },
    };
  }

  const targetLibrary = options.targetLibrary || 'cognition';
  const intraDedupThreshold = Number.isFinite(Number(options.intraDedupThreshold)) ? Number(options.intraDedupThreshold) : 0.90;
  const kbNearDupThreshold = Number.isFinite(Number(options.kbNearDupThreshold)) ? Number(options.kbNearDupThreshold) : 0.86;
  const kbHardDropThreshold = Number.isFinite(Number(options.kbHardDropThreshold)) ? Number(options.kbHardDropThreshold) : 0.94;
  const dropKbNearDuplicates = options.dropKbNearDuplicates !== false;
  const dedupeManualItems = options.dedupeManualItems === true;
  const embedFn = typeof options.embedFn === 'function'
    ? options.embedFn
    : (texts) => embedTextsLocal(texts, { preferDaemon: options.preferDaemon ?? 'if_running' });

  // 按渠道密度与字数优先排序，确保批内去重保留最高信息密度代表
  const channelWeight = { local_folder: 5, manual_url: 5, zsxq: 4, wechat: 3, rss: 2, public_feed: 1 };
  const ordered = [...list].sort(
    (a, b) => (channelWeight[b.channel] || 0) - (channelWeight[a.channel] || 0) || (b.wordCount || 0) - (a.wordCount || 0)
  );

  // 收集对照三库卡片文本
  const kbCards = [];
  if (workspace) {
    if (targetLibrary === 'methodology') {
      for (const c of workspace.methodology?.cards || []) {
        if (c && !c.isRevoked) {
          kbCards.push({
            id: `M:${c.id}`,
            rawId: c.id,
            title: c.title || '',
            text: `${c.title || ''}\n${String(c.coreThesis || '').slice(0, 320)}\n${String(c.invalidationSignals || '').slice(0, 160)}`,
          });
        }
      }
    } else {
      for (const c of workspace.cognition?.cards || []) {
        if (c) {
          kbCards.push({
            id: `C:${c.id}`,
            rawId: c.id,
            title: c.title || '',
            text: `${c.title || ''}\n${String(c.facts || '').slice(0, 320)}\n${String(c.industryImplications || '').slice(0, 160)}`,
          });
        }
      }
    }
  }

  const itemTexts = ordered.map((it) => `${it.title || ''}\n${String(it.content || '').slice(0, 900)}`);
  const kbTexts = kbCards.map((c) => c.text);

  let itemVecs = [];
  let kbVecs = [];
  let backend = 'none';
  let modelId = '';
  try {
    const combinedTexts = [...itemTexts, ...kbTexts];
    const rawRes = await embedFn(combinedTexts);
    const decoded = decodeEmbedResult(rawRes, combinedTexts.length);
    if (decoded.vectors.length === combinedTexts.length && decoded.dims > 0) {
      itemVecs = decoded.vectors.slice(0, itemTexts.length);
      kbVecs = decoded.vectors.slice(itemTexts.length);
      backend = decoded.backend || 'local';
      modelId = decoded.modelId || '';
    }
  } catch {
    // Embedder failure must never block intel distillation
    return {
      kept: ordered,
      deduped: [],
      stats: { inputCount: ordered.length, keptCount: ordered.length, intraDedupedCount: 0, kbNearDuplicateCount: 0, elapsedMs: Date.now() - t0, backend: 'fallback_bypass' },
    };
  }

  if (itemVecs.length !== ordered.length) {
    return {
      kept: ordered,
      deduped: [],
      stats: { inputCount: ordered.length, keptCount: ordered.length, intraDedupedCount: 0, kbNearDuplicateCount: 0, elapsedMs: Date.now() - t0, backend: 'fallback_bypass' },
    };
  }

  const kept = [];
  const keptVecs = [];
  const deduped = [];
  let intraDedupedCount = 0;
  let kbNearDuplicateCount = 0;

  for (let i = 0; i < ordered.length; i++) {
    const item = ordered[i];
    const vec = itemVecs[i];

    // 1) 批内语义去重（对自动采集信源归并高度重复快讯；显式手动提交 manual_url 默认仅标注不静默丢弃）
    let maxIntraSim = 0;
    let duplicateOfItemKey = null;
    for (let k = 0; k < keptVecs.length; k++) {
      const sim = dotProductNormalized(vec, keptVecs[k]);
      if (sim > maxIntraSim) {
        maxIntraSim = sim;
        duplicateOfItemKey = kept[k].itemKey || kept[k].title || null;
      }
    }
    const isProtectedManual = !dedupeManualItems && item.channel === 'manual_url';
    if (!isProtectedManual && maxIntraSim >= intraDedupThreshold && duplicateOfItemKey) {
      intraDedupedCount += 1;
      deduped.push({
        item,
        reason: 'intra_batch_duplicate',
        similarity: Number(maxIntraSim.toFixed(4)),
        duplicateOfItemKey,
        summary: `批内高度重复（语义相似度 ${(maxIntraSim * 100).toFixed(1)}%，归并至 ${duplicateOfItemKey}）`,
      });
      continue;
    }

    // 2) 对照既有 KB 卡片计算新颖度得分
    let maxKbSim = 0;
    let bestCard = null;
    for (let c = 0; c < kbVecs.length; c++) {
      const sim = dotProductNormalized(vec, kbVecs[c]);
      if (sim > maxKbSim) {
        maxKbSim = sim;
        bestCard = kbCards[c];
      }
    }

    const noveltyScore = Number(Math.max(0, Math.min(1, 1 - maxKbSim)).toFixed(4));
    const redundancyFlag =
      maxKbSim >= kbNearDupThreshold
        ? 'near_duplicate_kb'
        : maxKbSim >= 0.65
          ? 'incremental_update'
          : 'novel';

    if (redundancyFlag === 'near_duplicate_kb') kbNearDuplicateCount += 1;

    const semanticFunnel = {
      noveltyScore,
      maxKbSimilarity: Number(maxKbSim.toFixed(4)),
      mostSimilarCardId: bestCard ? bestCard.id : null,
      mostSimilarCardTitle: bestCard ? bestCard.title : null,
      redundancyFlag,
      ...(maxIntraSim >= intraDedupThreshold && duplicateOfItemKey
        ? { nearDuplicateInBatch: duplicateOfItemKey, intraSimilarity: Number(maxIntraSim.toFixed(4)) }
        : {}),
    };

    if (!isProtectedManual && dropKbNearDuplicates && maxKbSim >= kbHardDropThreshold && bestCard && ordered.length > 1) {
      deduped.push({
        item: { ...item, semanticFunnel },
        reason: 'kb_near_duplicate',
        similarity: Number(maxKbSim.toFixed(4)),
        mostSimilarCardId: bestCard.id,
        duplicateOfItemKey: null,
        summary: `与库内既有卡 ${bestCard.id}「${bestCard.title}」高度重复（语义相似度 ${(maxKbSim * 100).toFixed(1)}%）`,
      });
      continue;
    }

    kept.push({ ...item, semanticFunnel });
    keptVecs.push(vec);
  }

  // 按“显式高优先级渠道 + 新颖度等级 + 新颖度分 + 渠道密度”重排，既防止低权快讯挤占手动材料，又让高新颖度条目优先进入云端 LLM
  kept.sort((a, b) => {
    const aManual = a.channel === 'manual_url' ? 1 : 0;
    const bManual = b.channel === 'manual_url' ? 1 : 0;
    if (bManual !== aManual) return bManual - aManual;
    const flagScore = (f) => (f === 'novel' ? 2 : f === 'incremental_update' ? 1 : 0);
    const fa = flagScore(a.semanticFunnel?.redundancyFlag);
    const fb = flagScore(b.semanticFunnel?.redundancyFlag);
    if (fb !== fa) return fb - fa;
    const na = a.semanticFunnel?.noveltyScore ?? 1;
    const nb = b.semanticFunnel?.noveltyScore ?? 1;
    if (Math.abs(nb - na) > 0.05) return nb - na;
    return (channelWeight[b.channel] || 0) - (channelWeight[a.channel] || 0) || (b.wordCount || 0) - (a.wordCount || 0);
  });

  return {
    kept,
    deduped,
    stats: {
      inputCount: ordered.length,
      keptCount: kept.length,
      intraDedupedCount,
      kbNearDuplicateCount,
      droppedCount: deduped.length,
      elapsedMs: Date.now() - t0,
      backend,
      modelId,
    },
  };
}

function buildTrackDigestText(items, maxChars = 26000) {
  // 若已过 Stage-1 语义新颖度重排则保持其新颖度顺序，否则按高密度渠道排序
  const hasFunnelOrder = items.some((it) => it && it.semanticFunnel);
  const weight = { local_folder: 5, manual_url: 5, zsxq: 4, wechat: 3, rss: 2, public_feed: 1 };
  const sorted = hasFunnelOrder
    ? [...items]
    : [...items].sort((a, b) => (weight[b.channel] || 0) - (weight[a.channel] || 0) || (b.wordCount || 0) - (a.wordCount || 0));

  const chunks = [];
  const includedItemKeys = [];
  let used = 0;
  let includedCount = 0;
  for (const it of sorted) {
    const sf = it.semanticFunnel;
    const funnelLine = sf
      ? `【本地语义初筛】新颖度=${sf.noveltyScore} (${sf.redundancyFlag})${sf.mostSimilarCardId ? ` | 最相近既有卡=${sf.mostSimilarCardId}(${sf.mostSimilarCardTitle || ''}, sim=${sf.maxKbSimilarity})` : ''}`
      : null;
    const block = [
      `---`,
      `【来源】${it.sourceName} | 【原文发表】${it.publishedAt || '未知'} | 【首次采集】${it.firstCollectedAt || it.collectedAt || '未知'} | 【标题】${it.title}`,
      funnelLine,
      it.url ? `【链接】${it.url}` : null,
      it.content,
    ]
      .filter(Boolean)
      .join('\n');
    const slice = block.slice(0, Math.min(block.length, 6500));
    if (used + slice.length > maxChars && includedCount > 0) break;
    chunks.push(slice);
    if (it.itemKey) includedItemKeys.push(it.itemKey);
    used += slice.length;
    includedCount += 1;
  }
  return { text: chunks.join('\n\n'), includedCount, totalChars: used, includedItemKeys };
}

function cleanExcerpt(text, maxLen = 180) {
  return String(text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/[*_`>~|]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function buildSentimentDigest(sentimentItems) {
  if (!sentimentItems || sentimentItems.length === 0) return null;
  const bySource = new Map();
  for (const it of sentimentItems) {
    const arr = bySource.get(it.sourceName) || [];
    arr.push(it);
    bySource.set(it.sourceName, arr);
  }
  const sourceHighlights = [];
  for (const [src, arr] of bySource.entries()) {
    sourceHighlights.push({
      sourceName: src,
      count: arr.length,
      latestTitle: arr[0]?.title || '',
      latestDate: arr[0]?.publishedAt || '',
      excerpt: cleanExcerpt(arr[0]?.content || '', 160),
      url: arr[0]?.url || '',
    });
  }
  // 简单高频赛道词频统计（辅助每日复盘观察共识主线）
  const kwList = ['算力', '光模块', '半导体', '存储', '机器人', '人形', '储能', '电网', '医药', 'CXO', '商业航天', '固态电池', '红利', '银行', '黄金', '有色', 'AI应用', '液冷', 'PCB', '国产替代'];
  const fullText = sentimentItems.map((x) => `${x.title} ${x.content}`).join('\n');
  const hotThemes = kwList
    .map((kw) => ({ kw, hits: (fullText.match(new RegExp(kw, 'gi')) || []).length }))
    .filter((x) => x.hits > 0)
    .sort((a, b) => b.hits - a.hits)
    .slice(0, 10);

  return {
    itemCount: sentimentItems.length,
    sourceHighlights,
    hotThemes,
  };
}

const { candidateScore } = require('./kb/kb-candidate.cjs');
const { candidateRelations } = require('./kb/kb-relations.cjs');

function pickHlgExtraPayload(rawObj) {
  const extra = {};
  if (rawObj.hlgRationale) extra.hlgRationale = rawObj.hlgRationale;
  if (rawObj.hlgStagingId) extra.hlgStagingId = rawObj.hlgStagingId;
  if (rawObj.hlgSourceId) extra.hlgSourceId = rawObj.hlgSourceId;
  if (rawObj.subsystem) extra.subsystem = rawObj.subsystem;
  if (rawObj.marketRegime) extra.marketRegime = rawObj.marketRegime;
  if (rawObj.timeframe) extra.timeframe = rawObj.timeframe;
  return { ...extra, ...require('./kb/kb-candidate.cjs').normalizeCandidateFields(rawObj), ...candidateRelations(rawObj) };
}

function pickHlgCandidateMeta(rawObj) {
  const meta = {};
  if (rawObj.hlgRationale) meta.hlgRationale = rawObj.hlgRationale;
  if (rawObj.hlgStagingId) meta.hlgStagingId = rawObj.hlgStagingId;
  if (rawObj.hlgSourceId) meta.hlgSourceId = rawObj.hlgSourceId;
  if (Array.isArray(rawObj.hlgConcernTags) && rawObj.hlgConcernTags.length) meta.hlgConcernTags = rawObj.hlgConcernTags;
  if (Array.isArray(rawObj.hlgAuditWarnings) && rawObj.hlgAuditWarnings.length) meta.hlgAuditWarnings = rawObj.hlgAuditWarnings;
  return meta;
}

function normalizeCandidateItem(kind, targetLibrary, rawObj, sourceTag) {
  const cid = `cand-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const hlgExtra = pickHlgExtraPayload(rawObj || {});
  const hlgMeta = pickHlgCandidateMeta(rawObj || {});
  if (targetLibrary === 'cognition' && kind === 'new_card') {
    return {
      cid,
      targetLibrary: 'cognition',
      kind: 'new_card',
      action: 'cognition.createCard',
      title: rawObj.title || '未命名认知候选卡',
      subtitle: `${rawObj.evidenceLevel || '未定级'} · ${rawObj.categoryTag || '情报自动提纯'}`,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        title: rawObj.title || '',
        categoryTag: rawObj.categoryTag || '日常情报增补',
        batchName: rawObj.batchName || sourceTag,
        facts: rawObj.facts || '',
        source: rawObj.source || sourceTag,
        evidenceLevel: rawObj.evidenceLevel || '',
        industryImplications: rawObj.industryImplications || '',
        aShareMapping: rawObj.aShareMapping || '',
        confidence: rawObj.confidence || '',
        invalidationConditions: rawObj.invalidationConditions || '',
        relatedMethodIds: '',
        relatedCognitionIds: '',
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'cognition' && kind === 'amendment') {
    return {
      cid,
      targetLibrary: 'cognition',
      kind: 'amendment',
      action: 'cognition.appendAmendment',
      title: `增订认知卡 ${rawObj.cardId} · ${rawObj.cardTitle || ''}`,
      subtitle: rawObj.batchNote || sourceTag,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        cardId: rawObj.cardId,
        batchNote: rawObj.batchNote || sourceTag,
        content: rawObj.content || '',
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'methodology' && kind === 'new_card') {
    return {
      cid,
      targetLibrary: 'methodology',
      kind: 'new_card',
      action: 'methodology.createCard',
      title: `${rawObj.system || '综合'}（${rawObj.topic || '未命名方法论'}）`,
      subtitle: `初始可信度 ${candidateScore(rawObj.credibility) ?? '未评级'}`,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        system: rawObj.system || '投研框架',
        topic: rawObj.topic || '',
        batchNote: rawObj.batchNote || sourceTag,
        coreThesis: rawObj.coreThesis || '',
        logicChain: rawObj.logicChain || '',
        applicableConditions: rawObj.applicableConditions || '',
        invalidationSignals: rawObj.invalidationSignals || '',
        historicalCases: rawObj.historicalCases || '待实盘验证补充',
        credibility: candidateScore(rawObj.credibility),
        source: rawObj.source || sourceTag,
        ...hlgExtra,
      },
    };
  }
  if (targetLibrary === 'methodology' && kind === 'amendment') {
    return {
      cid,
      targetLibrary: 'methodology',
      kind: 'amendment',
      action: 'methodology.appendAmendment',
      title: `增订方法论卡片 ${rawObj.cardId} · ${rawObj.cardTitle || ''}`,
      subtitle: rawObj.batchNote || sourceTag,
      status: 'pending',
      sourceTag,
      ...hlgMeta,
      payload: {
        cardId: rawObj.cardId,
        batchNote: rawObj.batchNote || sourceTag,
        content: rawObj.content || '',
        ...hlgExtra,
      },
    };
  }
  return {
    cid,
    targetLibrary: 'methodology',
    kind: 'conflict',
    action: 'methodology.createConflict',
    title: `冲突候选：${rawObj.title || '新冲突'}`,
    subtitle: rawObj.sides || '',
    status: 'pending',
    sourceTag,
    ...hlgMeta,
    payload: {
      title: rawObj.title || '',
      sides: rawObj.sides || '',
      conflictPoint: rawObj.conflictPoint || '',
      resolution: rawObj.resolution || '',
      ...hlgExtra,
    },
  };
}

const VALID_EXTRACT_MODES = new Set(['fast_ai', 'hlg_deep', 'hlg_handoff']);

const inboxWriteQueues = new Map();

function resolveInboxQueueKey(workspaceKeyOrRoot = null) {
  if (typeof workspaceKeyOrRoot === 'string' && workspaceKeyOrRoot.trim()) {
    const trimmed = workspaceKeyOrRoot.trim();
    if (path.isAbsolute(trimmed)) {
      return intelWorkspaceKey(trimmed);
    }
    return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
  }
  return intelWorkspaceKey(getActiveProjectRootReadOnly());
}

/**
 * 按 workspaceKey 隔离的进程内异步互斥写队列，消除 intel-hub-inbox.local.json 跨 await 整文件覆写丢条目。
 */
function withInboxWriteQueue(workspaceKeyOrRoot, taskFn) {
  const fn = typeof workspaceKeyOrRoot === 'function' ? workspaceKeyOrRoot : taskFn;
  const key =
    typeof workspaceKeyOrRoot === 'function'
      ? resolveInboxQueueKey(null)
      : resolveInboxQueueKey(workspaceKeyOrRoot);
  const prev = inboxWriteQueues.get(key) || Promise.resolve();
  const run = prev.then(() => fn());
  const tail = run.catch(() => {});
  inboxWriteQueues.set(key, tail);
  tail.finally(() => {
    if (inboxWriteQueues.get(key) === tail) {
      inboxWriteQueues.delete(key);
    }
  });
  return run;
}

function runIntelPipeline(options = {}) {
  const projectRoot = getActiveProjectRootReadOnly();
  if (options.skipPersist) return collectIntelBatch(options, projectRoot);
  const workspaceKey = intelWorkspaceKey(projectRoot);
  return withInboxWriteQueue(workspaceKey, () => collectIntelBatch(options, projectRoot));
}

function scheduledRunMetadata(inbox) {
  const last = inbox.lastScheduled || inbox.batches.find((batch) => batch.trigger === 'scheduler');
  return { lastRunDate: last?.date || null, lastRunAt: last?.at || last?.createdAt || null };
}

function hasScheduledIntelRun(day) {
  return scheduledRunMetadata(loadInbox()).lastRunDate === day;
}

async function collectIntelBatch(options, projectRoot) {
  if (options.trigger === 'scheduler' && !options.skipPersist && hasScheduledIntelRun(todayISO())) {
    return { ok: true, skipped: 'already_scheduled', batch: null, watermarkedItemKeys: [] };
  }
  const cfg = loadIntelConfig();
  const lookbackDays = Math.max(1, Math.min(14, Number(options.lookbackDays ?? cfg.schedule.lookbackDays ?? 1)));
  const sinceDate = options.sinceDate || todayISO(-(lookbackDays - 1));
  const runAi = options.runAi !== false;
  const extractMode = VALID_EXTRACT_MODES.has(options.extractMode) ? options.extractMode : 'fast_ai';
  const ignoreWatermarks = Boolean(options.ignoreWatermarks);
  const triggerWechatSync = Boolean(options.syncWechatFirst);
  const selectedChannels = Array.isArray(options.channels)
    ? new Set(options.channels)
    : new Set(options.extraItems?.length ? [] : ['zsxq', 'wechat', 'local_folder', 'public_feed', 'rss', 'xueqiu']);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const isCancelled = typeof options.isCancelled === 'function' ? options.isCancelled : () => false;
  const signal = options.signal || null;

  const checkCancel = () => {
    if (path.relative(projectRoot, getActiveProjectRootReadOnly()) !== '') {
      throw new Error('情报采集期间工作空间已切换，请在原工作空间重试');
    }
    if (signal?.aborted || isCancelled()) {
      const err = new Error('情报采集与提纯任务已被用户取消');
      err.code = 'CANCELLED';
      err.name = 'AbortError';
      throw err;
    }
  };

  checkCancel();
  const errors = [];
  let wechatSyncSummary = null;

  // 可选：先触发微信公众号安全增量同步
  if (triggerWechatSync && selectedChannels.has('wechat') && cfg.wechat?.enabled && cfg.wechat?.toolDir) {
    onProgress({ stage: '正在执行微信公众号安全增量追更...' });
    try {
      const sRes = await triggerWechatIncrementalSync(cfg);
      wechatSyncSummary = sRes.summary;
    } catch (err) {
      errors.push(`微信增量同步提示: ${err.message}`);
    }
  }

  checkCancel();
  onProgress({ stage: `正在并发采集各信源（自 ${sinceDate} 起）...` });

  const [zsxqRes, wxRes, localRes, pubRes, rssRes, xueqiuRes] = await Promise.all([
    selectedChannels.has('zsxq') ? fetchZsxqItems(cfg, sinceDate) : Promise.resolve({ items: [], errors: [] }),
    selectedChannels.has('wechat') ? Promise.resolve(fetchWechatArchivedItems(cfg, sinceDate)) : Promise.resolve({ items: [], errors: [] }),
    selectedChannels.has('local_folder') ? fetchLocalFolderItems(cfg, sinceDate) : Promise.resolve({ items: [], errors: [] }),
    selectedChannels.has('public_feed') ? fetchPublicFeeds(cfg, sinceDate) : Promise.resolve({ items: [], errors: [] }),
    selectedChannels.has('rss')
      ? fetchRssFeeds(cfg, sinceDate, typeof options._mockFetch === 'function' ? { mockFetch: options._mockFetch } : {})
      : Promise.resolve({ items: [], errors: [] }),
    selectedChannels.has('xueqiu') ? fetchXueqiuIntelItems(sinceDate).catch((err) => ({ items: [], errors: [`雪球信源异常: ${err.message}`] })) : Promise.resolve({ items: [], errors: [] }),
  ]);

  checkCancel();
  errors.push(...zsxqRes.errors, ...wxRes.errors, ...localRes.errors, ...pubRes.errors, ...rssRes.errors, ...xueqiuRes.errors);

  const extraItems = Array.isArray(options.extraItems) ? options.extraItems : [];
  const initialInbox = loadInbox();
  const firstCollected = earliestCollection(initialInbox);
  const stamp = nowOffsetISO();
  const allFetched = [...extraItems, ...xueqiuRes.items, ...localRes.items, ...zsxqRes.items, ...wxRes.items, ...rssRes.items, ...pubRes.items].map(item => {
    const collectedAt = item.collectedAt || stamp;
    return { ...item, collectedAt, firstCollectedAt: firstCollected.get(item.itemKey) || collectedAt };
  });

  // 水印去重
  const wm = loadWatermarks(initialInbox);
  const freshItems = [];
  const seenInBatch = new Set();
  for (const it of allFetched) {
    if (seenInBatch.has(it.itemKey)) continue;
    seenInBatch.add(it.itemKey);
    if (!ignoreWatermarks && wm.seen[it.itemKey]) continue;
    freshItems.push(it);
  }

  // 若全部已被水印消费，且是手动执行且未强制忽略，保留最新 25 条原始列表供展示但标注 newCount=0
  const effectiveItems = freshItems.length > 0 ? freshItems : ignoreWatermarks ? allFetched : [];

  const cogItems = effectiveItems.filter((i) => i.route === 'cognition' || i.route === 'both');
  const methodItems = effectiveItems.filter((i) => i.route === 'methodology' || i.route === 'both');
  const sentimentItems = effectiveItems.filter((i) => i.route === 'sentiment' || i.route === 'both');

  const sentimentDigest = buildSentimentDigest(sentimentItems);
  const candidates = [];
  const discarded = [];
  const succeededTrackKeys = new Set();
  const cogSucceededKeys = new Set();
  const methodSucceededKeys = new Set();
  const failedTrackKeys = new Set();
  let aiSummaries = { cognition: '', methodology: '' };
  let aiMeta = {
    provider: options.provider || '',
    extractMode,
    cognitionLatencyMs: 0,
    methodologyLatencyMs: 0,
    hlgSources: [],
    handoffTasks: [],
  };

  if (runAi && effectiveItems.length > 0) {
    const ws = loadWorkspace();
    const batchTag = `${todayISO()} 情报定时提纯`;
    const useHlg = extractMode === 'hlg_deep' || extractMode === 'hlg_handoff';
    const hlgBridge = useHlg ? require('./hlg-bridge.cjs') : null;
    const runFastAi = typeof options._runAiIngestionOverride === 'function' ? options._runAiIngestionOverride : runAiIngestion;
    const runHlgJob = typeof options._runHlgJobOverride === 'function' ? options._runHlgJobOverride : hlgBridge?.runHlgIngestionJob;
    const enableSemanticFunnel = options.enableSemanticFunnel !== false;
    const funnelOptsBase = {
      embedFn: options.embedFn,
      preferDaemon: options.preferDaemon ?? 'if_running',
      intraDedupThreshold: options.intraDedupThreshold,
      kbNearDupThreshold: options.kbNearDupThreshold,
      kbHardDropThreshold: options.kbHardDropThreshold,
      dropKbNearDuplicates: options.dropKbNearDuplicates,
    };

    const deepMethodItems = methodItems.filter((x) => (x.wordCount || 0) >= 350);

    // Stage 1: 本地语义去重与新颖度初筛（认知轨 & 方法论轨并行，毫秒级完成）
    const [cogFunnel, methodFunnel] = await Promise.all([
      enableSemanticFunnel && cogItems.length > 0
        ? scoreAndDedupeIntelItems(cogItems, ws, { ...funnelOptsBase, targetLibrary: 'cognition' })
        : Promise.resolve({ kept: cogItems, deduped: [], stats: null }),
      enableSemanticFunnel && deepMethodItems.length > 0
        ? scoreAndDedupeIntelItems(deepMethodItems, ws, { ...funnelOptsBase, targetLibrary: 'methodology' })
        : Promise.resolve({ kept: deepMethodItems, deduped: [], stats: null }),
    ]);

    aiMeta.semanticFunnel = {
      cognition: cogFunnel.stats,
      methodology: methodFunnel.stats,
    };

    const runCognitionTrack = async () => {
      const trackOut = {
        candidates: [],
        discarded: [],
        succeededKeys: [],
        failedKeys: [],
        summary: '',
        provider: '',
        latencyMs: 0,
        hlgSources: [],
        handoffTasks: [],
        error: null,
      };
      if (cogFunnel.kept.length === 0) return trackOut;
      checkCancel();
      for (const dd of cogFunnel.deduped) {
        trackOut.discarded.push({
          targetLibrary: 'cognition',
          item: dd.item?.title || dd.item?.itemKey || '重复情报',
          reason: dd.summary,
          stage: 'local_semantic_funnel',
          similarity: dd.similarity,
        });
      }
      const digest = buildTrackDigestText(cogFunnel.kept, useHlg ? 60000 : 28000);
      try {
        if (useHlg) {
          const hlgMode = extractMode === 'hlg_handoff' ? 'handoff' : 'api';
          onProgress({
            stage: `深度解析 (${extractMode === 'hlg_handoff' ? '离线分析包' : '深度流水线'}) 正在处理 ${cogFunnel.kept.length} 条行业认知情报...`,
          });
          const res = await runHlgJob({
            targetLibrary: 'cognition',
            fileName: `intel_cognition_${todayISO()}.md`,
            sourceText: digest.text,
            meta: {
              sourceName: `${batchTag}（共 ${digest.includedCount} 条精选情报）`,
              batchNote: batchTag,
            },
            mode: hlgMode,
            providerOverride: options.provider,
            onProgress: (p) => onProgress({ stage: `[深度解析·认知] ${p.detail || p.stage}`, pct: p.pct }),
            isCancelled,
            signal,
          });
          if (hlgMode === 'handoff') {
            trackOut.summary = `已导出深度解析离线任务包（sourceId=${res.sourceId}，阶段=${res.stage === 'extract_hlg' ? '深度机理抽取' : res.stage}，文件=${path.basename(res.taskFile || '') || '-'}）`;
            trackOut.handoffTasks.push({
              targetLibrary: 'cognition',
              sourceId: res.sourceId,
              stage: res.stage,
              taskFile: res.taskFile,
              taskFiles: res.taskFiles,
              batches: res.batches || [],
              batchId: res.batchId || '',
              graphHash: res.graphHash || '',
              subBatchCount: res.subBatchCount,
              taskPreview: res.taskPreview || null,
              preAuditWarnings: res.preAuditWarnings || [],
              hlgStats: res.hlgStats || {},
            });
          } else {
            trackOut.summary = res.result.summary || '';
            trackOut.provider = res.auditTrail?.provider || '';
            trackOut.latencyMs = res.auditTrail?.latencyMs || 0;
            if (res.result.hlgMeta) {
              trackOut.hlgSources.push({ targetLibrary: 'cognition', ...res.result.hlgMeta });
            }
            for (const c of res.result.newCards || []) {
              trackOut.candidates.push(normalizeCandidateItem('new_card', 'cognition', c, batchTag));
            }
            for (const a of res.result.amendments || []) {
              if (a.valid !== false) trackOut.candidates.push(normalizeCandidateItem('amendment', 'cognition', a, batchTag));
            }
            for (const d of res.result.discarded || []) {
              trackOut.discarded.push({ targetLibrary: 'cognition', ...d });
            }
            trackOut.succeededKeys.push(...digest.includedItemKeys);
            const includedSet = new Set(digest.includedItemKeys);
            for (const dd of cogFunnel.deduped) {
              if (dd.item?.itemKey && (!dd.duplicateOfItemKey || includedSet.has(dd.duplicateOfItemKey))) {
                trackOut.succeededKeys.push(dd.item.itemKey);
              }
            }
          }
        } else {
          onProgress({ stage: `AI 正在并行将 ${cogFunnel.kept.length} 条精选产业情报提纯为《行业前沿认知库》候选...`, pct: 45 });
          const res = await runFastAi({
            targetLibrary: 'cognition',
            workspace: ws,
            sourceText: digest.text,
            meta: {
              sourceName: `${batchTag}（共 ${digest.includedCount} 条精选情报）`,
              batchNote: batchTag,
              hint: '这是今日多渠道（知识星球/公众号/研报/电报/RSS）聚合情报，已经过本地语义新颖度初筛排序。请严格遵守 A/B/C 证据定级与事实/映射分离铁律，优先识别可与库内既有认知卡跨源互证的增订，宁缺毋滥，果断丢弃重复快讯与情绪口水。',
            },
            providerOverride: options.provider,
          });
          trackOut.summary = res.result.summary || '';
          trackOut.provider = res.auditTrail?.provider || '';
          trackOut.latencyMs = res.auditTrail?.latencyMs || 0;
          for (const c of res.result.newCards || []) {
            trackOut.candidates.push(normalizeCandidateItem('new_card', 'cognition', c, batchTag));
          }
          for (const a of res.result.amendments || []) {
            if (a.valid !== false) trackOut.candidates.push(normalizeCandidateItem('amendment', 'cognition', a, batchTag));
          }
          for (const d of res.result.discarded || []) {
            trackOut.discarded.push({ targetLibrary: 'cognition', ...d });
          }
          trackOut.succeededKeys.push(...digest.includedItemKeys);
          const includedSet = new Set(digest.includedItemKeys);
          for (const dd of cogFunnel.deduped) {
            if (dd.item?.itemKey && (!dd.duplicateOfItemKey || includedSet.has(dd.duplicateOfItemKey))) {
              trackOut.succeededKeys.push(dd.item.itemKey);
            }
          }
        }
      } catch (err) {
        if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
        trackOut.failedKeys.push(...digest.includedItemKeys);
        trackOut.error = `认知库 ${useHlg ? '深度解析' : 'AI'} 提纯失败: ${err.message}`;
      }
      return trackOut;
    };

    const runMethodologyTrack = async () => {
      const trackOut = {
        candidates: [],
        discarded: [],
        succeededKeys: [],
        failedKeys: [],
        summary: '',
        provider: '',
        latencyMs: 0,
        hlgSources: [],
        handoffTasks: [],
        error: null,
      };
      if (methodFunnel.kept.length === 0) return trackOut;
      checkCancel();
      for (const dd of methodFunnel.deduped) {
        trackOut.discarded.push({
          targetLibrary: 'methodology',
          item: dd.item?.title || dd.item?.itemKey || '重复材料',
          reason: dd.summary,
          stage: 'local_semantic_funnel',
          similarity: dd.similarity,
        });
      }
      const digest = buildTrackDigestText(methodFunnel.kept, useHlg ? 50000 : 22000);
      try {
        if (useHlg) {
          const hlgMode = extractMode === 'hlg_handoff' ? 'handoff' : 'api';
          onProgress({
            stage: `深度解析 (${extractMode === 'hlg_handoff' ? '离线分析包' : '深度流水线'}) 正在处理 ${methodFunnel.kept.length} 篇深度方法论材料...`,
          });
          const res = await runHlgJob({
            targetLibrary: 'methodology',
            fileName: `intel_methodology_${todayISO()}.md`,
            sourceText: digest.text,
            meta: {
              sourceName: `${batchTag}（深度框架材料 ${digest.includedCount} 篇）`,
              batchNote: batchTag,
            },
            mode: hlgMode,
            providerOverride: options.provider,
            onProgress: (p) => onProgress({ stage: `[深度解析·方法论] ${p.detail || p.stage}` }),
            isCancelled,
            signal,
          });
          if (hlgMode === 'handoff') {
            trackOut.summary = `已导出深度解析离线任务包（sourceId=${res.sourceId}，阶段=${res.stage === 'extract_hlg' ? '深度机理抽取' : res.stage}，文件=${path.basename(res.taskFile || '') || '-'}）`;
            trackOut.handoffTasks.push({
              targetLibrary: 'methodology',
              sourceId: res.sourceId,
              stage: res.stage,
              taskFile: res.taskFile,
              taskFiles: res.taskFiles,
              batches: res.batches || [],
              batchId: res.batchId || '',
              graphHash: res.graphHash || '',
              subBatchCount: res.subBatchCount,
              taskPreview: res.taskPreview || null,
              preAuditWarnings: res.preAuditWarnings || [],
              hlgStats: res.hlgStats || {},
            });
          } else {
            trackOut.summary = res.result.summary || '';
            trackOut.provider = res.auditTrail?.provider || '';
            trackOut.latencyMs = res.auditTrail?.latencyMs || 0;
            if (res.result.hlgMeta) {
              trackOut.hlgSources.push({ targetLibrary: 'methodology', ...res.result.hlgMeta });
            }
            for (const c of res.result.newCards || []) {
              trackOut.candidates.push(normalizeCandidateItem('new_card', 'methodology', c, batchTag));
            }
            for (const a of res.result.amendments || []) {
              if (a.valid !== false) trackOut.candidates.push(normalizeCandidateItem('amendment', 'methodology', a, batchTag));
            }
            for (const cf of res.result.conflicts || []) {
              trackOut.candidates.push(normalizeCandidateItem('conflict', 'methodology', cf, batchTag));
            }
            for (const d of res.result.discarded || []) {
              trackOut.discarded.push({ targetLibrary: 'methodology', ...d });
            }
            trackOut.succeededKeys.push(...digest.includedItemKeys);
            const includedSet = new Set(digest.includedItemKeys);
            for (const dd of methodFunnel.deduped) {
              if (dd.item?.itemKey && (!dd.duplicateOfItemKey || includedSet.has(dd.duplicateOfItemKey))) {
                trackOut.succeededKeys.push(dd.item.itemKey);
              }
            }
          }
        } else {
          onProgress({ stage: `AI 正在并行从 ${methodFunnel.kept.length} 篇深度材料提炼《方法论卡片库》候选...`, pct: 75 });
          const res = await runFastAi({
            targetLibrary: 'methodology',
            workspace: ws,
            sourceText: digest.text,
            meta: {
              sourceName: `${batchTag}（深度框架材料 ${digest.includedCount} 篇）`,
              batchNote: batchTag,
              hint: '严控方法论库纯度：日常行情评论一律丢弃，仅当材料中出现可跨周期复用的新交易/研究规则、对既有卡片的新适用边界或明确反例/冲突时，才产出新卡或增订候选。',
            },
            providerOverride: options.provider,
          });
          trackOut.summary = res.result.summary || '';
          trackOut.provider = res.auditTrail?.provider || '';
          trackOut.latencyMs = res.auditTrail?.latencyMs || 0;
          for (const c of res.result.newCards || []) {
            trackOut.candidates.push(normalizeCandidateItem('new_card', 'methodology', c, batchTag));
          }
          for (const a of res.result.amendments || []) {
            if (a.valid !== false) trackOut.candidates.push(normalizeCandidateItem('amendment', 'methodology', a, batchTag));
          }
          for (const cf of res.result.conflicts || []) {
            trackOut.candidates.push(normalizeCandidateItem('conflict', 'methodology', cf, batchTag));
          }
          for (const d of res.result.discarded || []) {
            trackOut.discarded.push({ targetLibrary: 'methodology', ...d });
          }
          trackOut.succeededKeys.push(...digest.includedItemKeys);
          const includedSet = new Set(digest.includedItemKeys);
          for (const dd of methodFunnel.deduped) {
            if (dd.item?.itemKey && (!dd.duplicateOfItemKey || includedSet.has(dd.duplicateOfItemKey))) {
              trackOut.succeededKeys.push(dd.item.itemKey);
            }
          }
        }
      } catch (err) {
        if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
        trackOut.failedKeys.push(...digest.includedItemKeys);
        trackOut.error = `方法论库 ${useHlg ? '深度解析' : 'AI'} 提纯失败: ${err.message}`;
      }
      return trackOut;
    };

    // Stage 2: 认知轨与方法论轨并发执行（Promise.allSettled），保持确定性合并顺序
    const [cogSettled, methodSettled] = await Promise.allSettled([runCognitionTrack(), runMethodologyTrack()]);

    if (cogSettled.status === 'rejected') {
      const err = cogSettled.reason;
      if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
      errors.push(`认知库提纯异常: ${err?.message || String(err)}`);
    } else if (cogSettled.value) {
      const r = cogSettled.value;
      aiSummaries.cognition = r.summary;
      if (r.provider) aiMeta.provider = r.provider;
      aiMeta.cognitionLatencyMs = r.latencyMs;
      aiMeta.hlgSources.push(...r.hlgSources);
      aiMeta.handoffTasks.push(...r.handoffTasks);
      candidates.push(...r.candidates);
      discarded.push(...r.discarded);
      for (const k of r.succeededKeys) {
        succeededTrackKeys.add(k);
        cogSucceededKeys.add(k);
      }
      for (const k of r.failedKeys) failedTrackKeys.add(k);
      if (r.error) errors.push(r.error);
    }

    if (methodSettled.status === 'rejected') {
      const err = methodSettled.reason;
      if (err && (err.code === 'CANCELLED' || err.name === 'AbortError')) throw err;
      errors.push(`方法论库提纯异常: ${err?.message || String(err)}`);
    } else if (methodSettled.value) {
      const r = methodSettled.value;
      aiSummaries.methodology = r.summary;
      if (r.provider && !aiMeta.provider) aiMeta.provider = r.provider;
      aiMeta.methodologyLatencyMs = r.latencyMs;
      aiMeta.hlgSources.push(...r.hlgSources);
      aiMeta.handoffTasks.push(...r.handoffTasks);
      candidates.push(...r.candidates);
      discarded.push(...r.discarded);
      for (const k of r.succeededKeys) {
        succeededTrackKeys.add(k);
        methodSucceededKeys.add(k);
      }
      for (const k of r.failedKeys) failedTrackKeys.add(k);
      if (r.error) errors.push(r.error);
    }
  }

  checkCancel();

  // P1-9: 仅对实际进入摘要且对应全部目标轨道提纯成功的 itemKey 写水印（双轨条目若任一轨道未覆盖或失败，不写全局水印）
  const cogEligibleKeys = new Set(cogItems.map((x) => x.itemKey));
  const methodEligibleKeys = new Set(methodItems.filter((x) => (x.wordCount || 0) >= 350).map((x) => x.itemKey));
  const watermarkKeysToWrite = [...succeededTrackKeys].filter((k) => {
    if (failedTrackKeys.has(k)) return false;
    // 若同时属于认知轨与深度方法论轨，则必须确认未被任一轨跳过/截断
    if (cogEligibleKeys.has(k) && methodEligibleKeys.has(k)) {
      return cogSucceededKeys.has(k) && methodSucceededKeys.has(k);
    }
    return true;
  });

  const byChannel = {
    zsxq: zsxqRes.items.length,
    wechat: wxRes.items.length,
    xueqiu: xueqiuRes.items.length,
    local_folder: localRes.items.length,
    public_feed: pubRes.items.length,
    rss: rssRes.items.length,
    manual_url: extraItems.length,
  };

  const batch = {
    id: `intel-${crypto.randomUUID()}`,
    projectRoot,
    workspaceKey: intelWorkspaceKey(projectRoot),
    createdAt: nowOffsetISO(),
    date: todayISO(),
    sinceDate,
    trigger: options.trigger || 'manual',
    runAi,
    stats: {
      totalFetched: allFetched.length,
      freshCount: effectiveItems.length,
      byChannel,
      candidateCount: candidates.length,
      cognitionCandidateCount: candidates.filter((c) => c.targetLibrary === 'cognition').length,
      methodologyCandidateCount: candidates.filter((c) => c.targetLibrary === 'methodology').length,
      discardedCount: discarded.length,
    },
    aiSummaries,
    aiMeta,
    sentimentDigest,
    candidates,
    discarded: discarded.slice(0, 40),
    rawItems: allFetched.slice(0, 80).map((x) => ({
      ...x,
      excerpt: cleanExcerpt(x.content, 200),
      content: x.content.slice(0, 4500),
    })),
    errors,
    wechatSyncSummary,
  };

  if (!options.skipPersist) {
    const inbox = loadInbox();
    const dates = earliestCollection(inbox);
    for (const item of allFetched) {
      const prev = dates.get(item.itemKey);
      if (!prev || Date.parse(item.firstCollectedAt) < Date.parse(prev)) dates.set(item.itemKey, item.firstCollectedAt);
    }
    for (const item of batch.rawItems) item.firstCollectedAt = dates.get(item.itemKey);
    inbox.firstCollected = Object.fromEntries(dates);
    const seen = loadWatermarks(inbox).seen;
    if (runAi && extractMode !== 'hlg_handoff') {
      for (const key of watermarkKeysToWrite) seen[key] = batch.createdAt;
    }
    inbox.watermarks = seen;
    if (batch.trigger === 'scheduler') inbox.lastScheduled = { date: batch.date, at: batch.createdAt };
    inbox.batches.unshift(batch);
    const here = visibleIntelBatches(inbox, projectRoot, batch.workspaceKey);
    const localDates = earliestCollection({ ...inbox, batches: here }, batch.workspaceKey);
    inbox.firstCollectedByWorkspace = { ...inbox.firstCollectedByWorkspace, [batch.workspaceKey]: Object.fromEntries(localDates) };
    saveInbox(inbox);
  }

  return { ok: true, batch, watermarkedItemKeys: watermarkKeysToWrite };
}

function updateCandidateStatus(batchId, cid, status) {
  const inbox = loadInbox();
  let updated = null;
  for (const b of inbox.batches) {
    if (batchId && b.id !== batchId) continue;
    const target = (b.candidates || []).find((c) => c.cid === cid);
    if (target) {
      target.status = status;
      target.updatedAt = nowOffsetISO();
      updated = target;
      break;
    }
  }
  if (!updated) throw new Error('未找到对应的候选条目');
  saveInbox(inbox);
  return { ok: true, candidate: updated };
}

/**
 * 1-RTT 原子批量更新候选条目状态（替代前端 N 次串行 HTTP 请求，仅读盘 1 次、原子写盘 1 次）
 * 支持三种输入形态：
 *   1) Array<{ batchId?, cid, status }>
 *   2) { updates: Array<{ batchId?, cid, status }> }
 *   3) { batchId?, cids: string[], status }
 */
function batchUpdateCandidateStatuses(input) {
  let rows = [];
  if (Array.isArray(input)) {
    rows = input;
  } else if (input && typeof input === 'object') {
    if (Array.isArray(input.updates)) {
      rows = input.updates;
    } else if (Array.isArray(input.cids)) {
      rows = input.cids.map((cid) => ({
        batchId: input.batchId || '',
        cid,
        status: input.status,
      }));
    }
  }

  if (rows.length === 0) {
    return { ok: true, updatedCount: 0, failedCount: 0, candidates: [], errors: [] };
  }

  const inbox = loadInbox();
  const batches = Array.isArray(inbox.batches) ? inbox.batches : [];
  const batchById = new Map(batches.map((b) => [b.id, b]));
  const globalByCid = new Map();
  for (const b of batches) {
    for (const c of b.candidates || []) {
      if (c && c.cid && !globalByCid.has(c.cid)) globalByCid.set(c.cid, c);
    }
  }

  const stamp = nowOffsetISO();
  const candidates = [];
  const errors = [];

  for (const row of rows) {
    const cid = String(row?.cid || '').trim();
    const status = String(row?.status || '').trim();
    const batchId = String(row?.batchId || '').trim();
    if (!cid || !status) {
      errors.push({ batchId: batchId || null, cid: cid || null, error: '缺少 cid 或 status' });
      continue;
    }
    let target = null;
    if (batchId) {
      const b = batchById.get(batchId);
      target = b ? (b.candidates || []).find((c) => c.cid === cid) || null : null;
    } else {
      target = globalByCid.get(cid) || null;
    }
    if (!target) {
      errors.push({ batchId: batchId || null, cid, error: '未找到对应的候选条目' });
      continue;
    }
    target.status = status;
    target.updatedAt = stamp;
    candidates.push(target);
  }

  if (candidates.length > 0) {
    saveInbox(inbox);
  }

  return {
    ok: true,
    updatedCount: candidates.length,
    failedCount: errors.length,
    candidates,
    errors,
  };
}

function resetWatermarks() {
  const inbox = loadInbox();
  inbox.watermarks = {};
  saveInbox(inbox);
  return { ok: true };
}

function normalizeInboxDates(inbox, firstCollected = earliestCollection(inbox)) {
  for (const batch of inbox.batches) {
    for (const item of batch.rawItems || []) {
      if (!item.collectedAt) {
        // Older collectors sometimes substituted a file or capture date.
        if (item.channel !== 'zsxq' && !String(item.itemKey).startsWith('em:')) {
          item.legacyDate = item.publishedAt;
          item.publishedAt = '';
        }
        item.collectedAt = batch.createdAt;
      }
      item.firstCollectedAt = firstCollected.get(item.itemKey) || item.collectedAt;
    }
  }
}

function visibleIntelBatches(inbox, projectRoot, workspaceKey) {
  const isDefault = workspaceStateFileReadOnly('intel-hub-inbox.local.json') === inboxPath();
  function belongsHere(record, inherited) {
    if (record?.workspaceKey != null) {
      const key = record.workspaceKey;
      if (typeof key !== 'string') return false;
      return (process.platform === 'win32' ? key.toLowerCase() : key) === workspaceKey;
    }
    const owner = record?.projectRoot ?? record?.workspaceRoot ?? record?.workspaceId ?? record?.workspace;
    if (owner == null) return inherited;
    const dir = typeof owner === 'object' ? owner.projectRoot ?? owner.path : owner;
    return typeof dir === 'string' && path.isAbsolute(dir) && path.relative(projectRoot, dir) === '';
  }
  const archiveScope = belongsHere(inbox, null);
  if (archiveScope === false) return [];
  return inbox.batches.flatMap(batch => {
    const batchScope = belongsHere(batch, archiveScope);
    if (batchScope === false) return [];
    const rawItems = (batch.rawItems || []).filter(item => item && belongsHere(item, batchScope ?? isDefault));
    return [{ ...batch, rawItems }];
  });
}

function readIntelNewsItems() {
  const raw = readInboxFile();
  const isBatchArchive = Array.isArray(raw?.batches);
  const flatItems = Array.isArray(raw) ? raw : raw?.items;
  if (!isBatchArchive && !Array.isArray(flatItems)) throw new Error('情报收件箱格式异常，已保留原文件');
  const inbox = isBatchArchive ? raw : { ...(Array.isArray(raw) ? {} : raw), batches: [{ rawItems: flatItems }] };
  const projectRoot = getActiveProjectRootReadOnly();
  const workspaceKey = intelWorkspaceKey(projectRoot);
  const visible = { ...inbox, batches: visibleIntelBatches(inbox, projectRoot, workspaceKey) };
  const dates = earliestCollection(visible, workspaceKey);
  if (isBatchArchive) {
    normalizeInboxDates(visible, dates);
    return visible.batches.flatMap(batch => batch.rawItems);
  }
  return visible.batches.flatMap(batch => batch.rawItems.map(item => ({
    ...item,
    firstCollectedAt: dates.get(item.itemKey) || item.collectedAt || item.createdAt || batch.createdAt || null,
  })));
}

function normalizeStagingTitleKey(rawTitle) {
  return String(rawTitle || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 64);
}

function isPrivateZsxqInboxItem(entry) {
  if (!entry || typeof entry !== 'object') return false;
  const ch = String(entry.channel || '').toLowerCase();
  if (ch === 'zsxq' || ch === 'zsxq_archive') return true;
  const probe = [
    entry.sourceName,
    entry.source,
    entry.batchName,
    entry.author,
    entry.url,
    entry.itemKey,
    ...(Array.isArray(entry.tags) ? entry.tags : []),
  ]
    .filter(Boolean)
    .join(' ');
  return /知识星球|zsxq/i.test(probe);
}

/**
 * 将 B 类当日实证催化卡一键推送到 Intel Inbox 候选收件箱（Staging）
 * 严格遵循治理铁律：只落盘为 status='pending' 候选卡，绝不绕过人工 Diff 确认门直接写入现行三库。
 */
function stageCatalystToIntelInbox(cardInput = {}, options = {}) {
  const title = String(cardInput.title || cardInput.theme || '').trim();
  if (!title) {
    throw new Error('缺少催化卡标题（title 或 theme），无法推送至认知库候选收件箱');
  }

  const evidenceTier = String(cardInput.evidenceTier || 'B').trim().toUpperCase();
  if (evidenceTier === 'C' && options.allowTierC !== true && cardInput.allowTierC !== true) {
    const err = new Error('C类纯筹码博弈题材缺乏实证催化依据，禁止推送至认知库候选收件箱（evidenceTier=C）');
    err.code = 'TIER_C_STAGING_REJECTED';
    throw err;
  }

  const tradeDate = String(cardInput.tradeDate || cardInput.date || todayISO()).slice(0, 10);
  const eventId = String(cardInput.eventId || cardInput.id || cardInput.clusterId || '').trim();
  const clusterKey = String(cardInput.clusterKey || cardInput.clusterId || '').trim();
  const normTitleKey = normalizeStagingTitleKey(title);
  const stagingKey = `evening_catalyst:${tradeDate}:${eventId || clusterKey || sha1Short(normTitleKey || title)}`;
  const sourceIds = Array.isArray(cardInput.sourceIds)
    ? cardInput.sourceIds.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const tickers = Array.isArray(cardInput.tickers)
    ? cardInput.tickers.map((t) => String(t || '').trim()).filter(Boolean)
    : Array.isArray(cardInput.relatedStocks)
    ? cardInput.relatedStocks
        .map((s) => (typeof s === 'string' ? s : [s?.code, s?.name].filter(Boolean).join(' ')))
        .filter(Boolean)
    : [];

  const sourceTag = `${tradeDate} 晚间定价看板 B类实证催化`;
  const inbox = loadInbox();

  // 幂等检查：相同 stagingKey、稳定 clusterKey 或同日归一化标题若已有待审/已入库记录，不重复刷屏
  for (const batch of inbox.batches || []) {
    const existing = (batch.candidates || []).find((c) => {
      if (!c || c.status === 'dismissed') return false;
      if (c.stagingKey === stagingKey) return true;
      const sameDate = (c.tradeDate || batch.date) === tradeDate;
      if (sameDate && clusterKey && (c.clusterKey === clusterKey || c.clusterId === clusterKey || c.eventId === clusterKey)) {
        return true;
      }
      if (sameDate && normTitleKey && (c.normTitleKey === normTitleKey || normalizeStagingTitleKey(c.title) === normTitleKey)) {
        return true;
      }
      return false;
    });
    if (existing) {
      return {
        ok: true,
        alreadyStaged: true,
        batchId: batch.id,
        cid: existing.cid,
        stagingKey: existing.stagingKey || stagingKey,
        candidate: existing,
      };
    }
  }

  const factsText = String(
    cardInput.facts ||
      cardInput.materialSummary ||
      cardInput.summary ||
      ''
  ).trim();
  const commentary = cardInput.smartCommentary && typeof cardInput.smartCommentary === 'object'
    ? cardInput.smartCommentary
    : null;
  const implicationsText = String(
    cardInput.industryImplications ||
      [commentary?.marginalDelta, commentary?.industryTransmission].filter(Boolean).join('；') ||
      ''
  ).trim();
  const invalidationText = String(
    cardInput.invalidationConditions ||
      commentary?.expectationGapAndRisk ||
      '关注后续订单落地、公告验证与板块扩散持续性；若核心催化证伪或减持/澄清落地则失效。'
  ).trim();
  const aShareMappingText = String(
    cardInput.aShareMapping ||
      (tickers.length ? `关联标的：${tickers.join('、')}` : '')
  ).trim();
  const sourceLabel = String(
    cardInput.source ||
      [
        sourceTag,
        sourceIds.length ? `证据编号 ${sourceIds.join('/')}` : '',
        cardInput.availableAt ? `可见时点 ${cardInput.availableAt}` : '',
      ]
        .filter(Boolean)
        .join(' · ')
  ).trim();

  const rawObj = {
    title,
    categoryTag: String(cardInput.categoryTag || cardInput.theme || 'B类实证催化').trim(),
    batchName: sourceTag,
    facts: factsText || `${title}（来源于 ${tradeDate} 催化证据池 ${sourceIds.join('/')}）`,
    source: sourceLabel,
    evidenceLevel: String(cardInput.evidenceLevel || ''),
    industryImplications: implicationsText || '当日新增产业/政策实证催化，待人工复核后沉淀入认知库。',
    aShareMapping: aShareMappingText || '见同日盘面核心映射标的',
    confidence: String(cardInput.confidence || ''),
    invalidationConditions: invalidationText,
    tickers,
  };

  const candidate = {
    ...normalizeCandidateItem('new_card', 'cognition', rawObj, sourceTag),
    stagingKey,
    clusterKey: clusterKey || null,
    clusterId: cardInput.clusterId ? String(cardInput.clusterId).trim() : null,
    normTitleKey,
    stagedFromEveningBoard: true,
    evidenceTier,
    sourceIds,
    tradeDate,
    eventId: eventId || null,
  };

  const projectRoot = options.projectRoot || getActiveProjectRootReadOnly();
  const workspaceKey = intelWorkspaceKey(projectRoot);
  const stamp = nowOffsetISO();

  let targetBatch = (inbox.batches || []).find(
    (b) => b && b.trigger === 'evening_board_staging' && b.date === tradeDate && b.workspaceKey === workspaceKey
  );
  if (!targetBatch) {
    targetBatch = {
      id: `intel-stage-${tradeDate}-${crypto.randomUUID().slice(0, 8)}`,
      projectRoot,
      workspaceKey,
      createdAt: stamp,
      date: tradeDate,
      sinceDate: tradeDate,
      trigger: 'evening_board_staging',
      runAi: false,
      stats: {
        totalFetched: 0,
        freshCount: 0,
        byChannel: { evening_board: 0 },
        candidateCount: 0,
        cognitionCandidateCount: 0,
        methodologyCandidateCount: 0,
        discardedCount: 0,
      },
      aiSummaries: { cognition: `${tradeDate} 晚间定价看板 B 类实证催化手动推送待审队列`, methodology: '' },
      aiMeta: { provider: 'evening_board_staging', extractMode: 'manual_stage' },
      sentimentDigest: null,
      candidates: [],
      discarded: [],
      rawItems: [],
      errors: [],
    };
    inbox.batches = Array.isArray(inbox.batches) ? [targetBatch, ...inbox.batches] : [targetBatch];
  }

  targetBatch.candidates.unshift(candidate);
  targetBatch.rawItems.unshift({
    itemKey: stagingKey,
    channel: 'evening_board',
    stagedFromEveningBoard: true,
    sourceName: sourceTag,
    sourceId: eventId || stagingKey,
    route: 'cognition',
    title,
    author: '晚间定价看板',
    publishedAt: cardInput.availableAt || `${tradeDate}T19:30:00+08:00`,
    collectedAt: stamp,
    firstCollectedAt: stamp,
    date: tradeDate,
    url: String(cardInput.url || ''),
    tags: ['B类实证催化', ...(cardInput.theme ? [String(cardInput.theme)] : [])],
    wordCount: factsText.length,
    excerpt: cleanExcerpt(factsText, 200),
    content: factsText.slice(0, 4500),
  });
  targetBatch.stats.totalFetched = targetBatch.rawItems.length;
  targetBatch.stats.freshCount = targetBatch.rawItems.length;
  targetBatch.stats.byChannel = { ...(targetBatch.stats.byChannel || {}), evening_board: targetBatch.rawItems.length };
  targetBatch.stats.candidateCount = targetBatch.candidates.length;
  targetBatch.stats.cognitionCandidateCount = targetBatch.candidates.filter((c) => c.targetLibrary === 'cognition').length;
  targetBatch.updatedAt = stamp;

  saveInbox(inbox);
  return {
    ok: true,
    alreadyStaged: false,
    batchId: targetBatch.id,
    cid: candidate.cid,
    stagingKey,
    candidate,
  };
}

function getIntelHubOverview(options = {}) {
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const config = loadIntelConfig({ isResearchInstaller: researchMode });
  const inbox = loadInbox();
  normalizeInboxDates(inbox);
  Object.assign(config.schedule, scheduledRunMetadata(inbox));
  const wm = loadWatermarks(inbox);

  let batches = inbox.batches || [];
  if (researchMode) {
    batches = batches
      .map((b) => {
        if (!b || typeof b !== 'object') return null;
        if (
          String(b.channel || '').toLowerCase() === 'zsxq' ||
          /知识星球|zsxq/i.test(String(b.trigger || b.sourceName || ''))
        ) {
          return null;
        }
        const origRawLen = Array.isArray(b.rawItems) ? b.rawItems.length : 0;
        const origCandLen = Array.isArray(b.candidates) ? b.candidates.length : 0;
        const rawItems = (b.rawItems || []).filter((it) => !isPrivateZsxqInboxItem(it));
        const candidates = (b.candidates || []).filter((c) => !isPrivateZsxqInboxItem(c));
        const discarded = (b.discarded || []).filter((d) => !isPrivateZsxqInboxItem(d));
        const errors = (b.errors || []).filter((e) => !/知识星球|zsxq/i.test(String(e || '')));
        if ((origRawLen > 0 || origCandLen > 0) && rawItems.length === 0 && candidates.length === 0) {
          return null;
        }
        const byChannel = { ...(b.stats?.byChannel || {}) };
        delete byChannel.zsxq;
        delete byChannel.zsxq_archive;
        const aiSummaries = b.aiSummaries
          ? {
              cognition: /知识星球|zsxq/i.test(String(b.aiSummaries.cognition || ''))
                ? ''
                : b.aiSummaries.cognition,
              methodology: /知识星球|zsxq/i.test(String(b.aiSummaries.methodology || ''))
                ? ''
                : b.aiSummaries.methodology,
            }
          : b.aiSummaries;
        return {
          ...b,
          rawItems,
          candidates,
          discarded,
          errors,
          aiSummaries,
          stats: b.stats
            ? {
                ...b.stats,
                byChannel,
                totalFetched: rawItems.length,
                freshCount: rawItems.length,
                candidateCount: candidates.length,
                cognitionCandidateCount: candidates.filter((c) => c.targetLibrary === 'cognition').length,
                methodologyCandidateCount: candidates.filter((c) => c.targetLibrary === 'methodology').length,
                discardedCount: discarded.length,
              }
            : b.stats,
        };
      })
      .filter(Boolean);
  }

  const pendingCandidatesCount = batches.reduce(
    (sum, b) => sum + (b.candidates || []).filter((c) => c.status === 'pending').length,
    0
  );
  return {
    ok: true,
    isPortableMode: IS_PORTABLE_MODE,
    isResearchInstaller: researchMode,
    privateArchiveIsolated: researchMode,
    config,
    publicFeedCatalog: PUBLIC_FEED_CATALOG,
    rssPresetCatalog: RSS_PRESET_CATALOG,
    batches,
    pendingCandidatesCount,
    watermarkCount: Object.keys(wm.seen || {}).length,
  };
}

function updateCandidateStatusAsync(batchId, cid, status, options = {}) {
  return withInboxWriteQueue(options.workspaceKey || options.projectRoot || null, () =>
    updateCandidateStatus(batchId, cid, status)
  );
}

function batchUpdateCandidateStatusesAsync(input, options = {}) {
  return withInboxWriteQueue(options.workspaceKey || options.projectRoot || null, () =>
    batchUpdateCandidateStatuses(input)
  );
}

function resetWatermarksAsync(options = {}) {
  return withInboxWriteQueue(options.workspaceKey || options.projectRoot || null, () => resetWatermarks());
}

function stageCatalystToIntelInboxAsync(cardInput = {}, options = {}) {
  return withInboxWriteQueue(options.workspaceKey || options.projectRoot || null, () =>
    stageCatalystToIntelInbox(cardInput, options)
  );
}

module.exports = {
  normalizeCandidateItem,
  PUBLIC_FEED_CATALOG,
  RSS_PRESET_CATALOG,
  isResearchInstallerMode,
  isPrivateZsxqFolderEntry,
  detectLocalZsxqArchiveDir,
  parseZsxqArchivePostsMarkdown,
  parseZsxqDailySummaryMarkdown,
  parseZsxqArchiveDirectory,
  loadIntelConfig,
  readIntelNewsItems,
  saveIntelConfig,
  resolveLocalWebFetchPolicy,
  withInboxWriteQueue,
  getIntelHubOverview,
  probeZsxqGroups,
  getWechatBridgeStatus,
  launchWechatWebUi,
  triggerWechatIncrementalSync,
  fetchSinglePublicUrl,
  fetchPublicFeeds,
  parsePolymarketMarkets,
  parseStockTwitsStream,
  sanitizeHttpUrl,
  parseRssOrAtomXml,
  fetchRssFeeds,
  buildTrackDigestText,
  scoreAndDedupeIntelItems,
  runIntelPipeline,
  hasScheduledIntelRun,
  updateCandidateStatus,
  updateCandidateStatusAsync,
  batchUpdateCandidateStatuses,
  batchUpdateCandidateStatusesAsync,
  stageCatalystToIntelInbox,
  stageCatalystToIntelInboxAsync,
  resetWatermarks,
  resetWatermarksAsync,
};
