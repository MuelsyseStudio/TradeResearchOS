'use strict';

/**
 * Wave 2 (P1-1) · 动态核心池、三源概念聚类、五级角色状态机与看A做B物理隔离引擎
 *
 * 核心职责（100% 确定性前置计算，零 LLM 依赖）：
 * 1. 三源概念对齐（resolveFineGrainedTheme / alignLimitPoolsThemes）：
 *    - 源 1（实时优先）：东财细分概念标签（过滤 NON_THEME_CONCEPT_RE 噪音）
 *    - 源 2（语义/催化兜底）：当日 daily-catalyst-pool 催化证据精确映射 + 本地 embedTextsLocal 语义聚簇
 *    - 源 3（三通道共享）：输出与 server/three-channel-scanner.cjs evaluateThemeChainDivergence 共享口径的题材汇总
 *    - 严格保留原始 industryRaw 字段可溯源，彻底消灭宽泛申万二级/未分类误判
 * 2. 五级生态位状态机（S / A1 / A2 / B / C）：
 *    - S（定价锚）/ A1（主攻）/ A2（分支或容量核心）/ B（套利观察）/ C（掉队风险）
 *    - 基于 1m 分时首封、炸板回封、成交额分位生成盘中三阶段（早盘/午盘/收盘）角色跃迁
 *    - 真实 1m 数据标「实」，代理连续性推断强制标「推」；自动识别跨股虚线接力关系（relays）
 * 3. 看 A 做 B 物理隔离（evaluateSeatIsolation）：
 *    - 全天无量一字无换手通道、命中 contradiction-audit-engine.cjs HARD_VETO_CATALYST_RISK_RE
 *      （减持/问询/营收极小澄清等）、或近 6 日极度透支 + 风险公告者，强制标
 *      seatIsolation: 'anchor_only'（仅作定价观察锚·不入可交易候选席位）
 * 4. 预期计入水位（computePriceInLevel / priceInMatrix）：
 *    - 结合 5/10/20 日累计涨幅与近 60 日换手分位（支持本地量化/日K，不可得时合理降级），
 *      硬算「低计入 / 中计入 / 中高计入 / 高计入」
 * 5. 图表数据组装（themeHeatmap / initiativeBubbles / roleSwimlane）与有界动态核心池挑选（上限 16 只）
 */

const contradictionAuditMod = require('./contradiction-audit-engine.cjs');
function buildWordBoundaryStRiskRegex(baseRe) {
  const fallbackSrc =
    '减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|(?<![A-Za-z])\\*?ST(?![A-Za-z])|终止重组|重大诉讼';
  const rawSrc = baseRe instanceof RegExp ? baseRe.source : fallbackSrc;
  const patchedSrc = rawSrc.replace(/(^|\|)ST(\||$)/g, '$1(?<![A-Za-z])\\*?ST(?![A-Za-z])$2');
  const flags = baseRe instanceof RegExp ? baseRe.flags : '';
  return new RegExp(patchedSrc, flags);
}
const HARD_VETO_CATALYST_RISK_RE = buildWordBoundaryStRiskRegex(contradictionAuditMod.HARD_VETO_CATALYST_RISK_RE);
const { evaluateThemeChainDivergence } = require('./three-channel-scanner.cjs');

// ============================================================================
// 统一词表与常量
// ============================================================================

const ROLE_LEVELS = Object.freeze(['S', 'A1', 'A2', 'B', 'C']);

const ROLE_LABELS = Object.freeze({
  S: '定价锚',
  A1: '主攻',
  A2: '分支或容量核心',
  B: '套利观察',
  C: '掉队风险',
});

const ROLE_RANK = Object.freeze({
  S: 5,
  A1: 4,
  A2: 3,
  B: 2,
  C: 1,
});

const PRICE_IN_LEVELS = Object.freeze(['低计入', '中计入', '中高计入', '高计入']);

const SEAT_ISOLATION_STATUS = Object.freeze({
  ANCHOR_ONLY: 'anchor_only',
  TRADABLE_CANDIDATE: 'tradable_candidate',
});

const ANCHOR_ONLY_LABEL = '仅作定价观察锚·不入可交易候选席位';
const TRADABLE_CANDIDATE_LABEL = '可入观察候选席位';

const DYNAMIC_CORE_LIMITS = Object.freeze({
  maxTotal: 16,
  highestBoard: 4,
  capacityLeader: 4,
  elastic20cm: 3,
  negativeFeedback: 5,
});

// 复用与补充短线噪音概念过滤正则（排除指数成分、地域、风格、昨日涨停等非产业标签）
const NON_THEME_CONCEPT_RE =
  /融资融券|深股通|沪股通|MSCI|富时罗素|标准普尔|机构重仓|基金重仓|基金减仓|大盘|小盘|中盘|微盘|昨日|HS300|深成500|创业板综|中证500|中证1000|破净|预盈|预增|中报|季报|年报|ST股|转债|百元股|低价股|高价股|证金|社保|QFII|送转|分红|AB股|风格|成长|价值|蓝筹|白马|次新|注册制|新股|涨停|跌停|高振幅|放量|板块$|特区$|自贸区$|沪企改革|深国资|京津冀|长三角|粤港澳|西部大开发|长江三角|雄安|成渝|振兴东北|新疆板块|福建板块|浙江板块|江苏板块|广东板块|北京板块|上海板块|四川板块|山东板块|湖北板块|湖南板块|安徽板块|河南板块|陕西板块|重庆板块|天津板块|辽宁板块|黑龙江|吉林板块|江西板块|广西板块|云南板块|贵州板块|山西板块|河北板块|甘肃板块|海南板块|青海板块|宁夏板块|内蒙古|西藏板块|科创板做市|专精特新|股权激励|参股|拟减持|昨日连板|昨日触板|近期新高|近期强势|低价|高价/;

// 宽泛申万二级 / 未分类标识（触发源1/源2细粒度概念升级）
const BROAD_INDUSTRY_SET = new Set([
  '',
  '未分类',
  '其他',
  '综合',
  '未知',
  '无主线',
  '计算机设',
  '计算机设备',
  'IT服务Ⅱ',
  'IT服务',
  '软件开发',
  '通信设备',
  '通信服务',
  '化学制品',
  '化学原料',
  '农化制品',
  '通用设备',
  '专用设备',
  '光学光电',
  '元件',
  '电子元件',
  '其他电子',
  '消费电子',
  '塑料',
  '互联网服务',
  '文化传媒',
  '专业工程',
  '综合行业',
  '电网设备',
  '电力',
  '公用事业',
  '机械设备',
  '基础化工',
  '电子',
  '计算机',
]);

// 补充“营收极小澄清/减持窗口/异常波动风险提示”判定正则（与 HARD_VETO_CATALYST_RISK_RE 联合生效）
const CLARIFICATION_LOW_REVENUE_RISK_RE =
  /营收占比极小|收入占比极小|占比极小|占比不足|仅百万级|百万级收入|尚未形成.*收入|未产生.*收入|暂未产生.*收入|无实质.*订单|不涉及.*业务|不存在.*合作|澄清公告|股票交易严重异常波动|减持计划|减持股份|拟减持|实控人减持|控股股东减持|减持窗口|大股东减持|监管工作函/;

const ANOMALY_RISK_NOTICE_RE =
  /严重异常波动|交易异常波动|异动公告|风险提示公告|重大风险提示|股价短期涨幅较大|估值偏高|炒作风险|明显偏离/;

// 细粒度产业主线词典（与 server/daily-catalyst-pool.cjs FINE_CONCEPT_RULES 保持 100% 同名规范口径）
const FINE_THEME_TAXONOMY = Object.freeze([
  {
    theme: '后量子密码/量子网安',
    keywords: [
      '后量子密码',
      '量子网安',
      '后量子',
      'pqc',
      '抗量子',
      '量子加密',
      '量子安全',
      '量子密码',
      '量子通信',
      '量子计算',
      '量子信息',
      '量子科技',
      '商用密码',
      '国密',
      'pki',
      '防量子攻击',
      '抗量子pos',
      'qkd',
      '密码芯片',
      '网安',
    ],
    sectorAliases: ['量子科技', '网络安全', '软件开发', '计算机设备', '计算机设', 'IT服务Ⅱ'],
  },
  {
    theme: '特化央企整合/民爆',
    keywords: [
      '特化央企',
      '特化央企整合',
      '特种化工',
      '中国特种化工',
      '特化集团',
      '央企化工',
      '民爆',
      '民用爆破',
      '化工央企重组',
      '兵工化工',
      '央企重组',
    ],
    sectorAliases: ['民爆概念', '化学制品', '化学原料', '央企国企改革'],
  },
  {
    theme: '电子特气/半导体材料',
    keywords: ['电子特气', '电子气体', '特种气体', '光刻气', '高纯气体', '特气', '半导体材料'],
    sectorAliases: ['电子化学品', '半导体概念', '化学制品'],
  },
  {
    theme: '国产算力/昇腾链',
    keywords: [
      '国产算力',
      '昇腾链',
      '昇腾',
      '华为算力',
      '鲲鹏',
      '国模配国芯',
      '昇腾950',
      '昇腾910',
      '平头哥',
      '真武',
      '智算中心',
      '超节点',
      '算力租赁',
      '国产gpu',
      '国产芯片',
      '华为昇腾',
      '算力集群',
    ],
    sectorAliases: ['算力概念', '华为昇腾', '东数西算', 'IT服务Ⅱ', '计算机设备', '计算机设'],
  },
  {
    theme: '海外AI算力/光模块PCB',
    keywords: [
      '海外ai算力',
      '光模块',
      'cpo',
      '硅光',
      '光通信',
      '光芯片',
      '800g',
      '1.6t',
      '3.2t',
      '英伟达链',
      'gb200',
      'gb300',
      'rubin',
      'shuffle box',
      '海外算力',
      '高速铜缆',
      'ai服务器',
      'pcb',
    ],
    sectorAliases: ['CPO概念', '光通信模块', '通信设备', '元件'],
  },
  {
    theme: '光刻机/半导体设备',
    keywords: [
      '光刻机',
      '半导体设备',
      'match法案',
      '先进封装',
      'cowos',
      'hbm',
      '晶圆',
      '刻蚀',
      '薄膜沉积',
      '探针卡',
      'euv',
      'duv',
      '光刻胶',
      '封测',
    ],
    sectorAliases: ['光刻机', '半导体', '半导体概念', '电子化学品'],
  },
  {
    theme: '可控核聚变',
    keywords: ['可控核聚变', '核聚变', 'cuplasma', '人造太阳', '托卡马克', '超导磁体', '核电设备'],
    sectorAliases: ['可控核聚变', '核电', '专用设备'],
  },
  {
    theme: 'AI电力/SOFC与储能',
    keywords: [
      'sofc',
      '固体氧化物燃料电池',
      '燃料电池',
      'baaja',
      '北美电力',
      '数据中心电力',
      'ai电力',
      '特高压',
      '智能电网',
      '变压器',
      '储能容量电价',
      '电网设备',
      '储能',
    ],
    sectorAliases: ['电网设备', '燃料电池', '特高压', '电力设备'],
  },
  {
    theme: '人形机器人/物理AI',
    keywords: [
      '人形机器人',
      '物理ai',
      'optimus',
      '具身智能',
      '灵巧手',
      '谐波减速器',
      '滚柱丝杠',
      '行星滚柱丝杠',
      '微米级齿轮',
      '电子皮肤',
      '机器人',
      '减速器',
    ],
    sectorAliases: ['人形机器人', '减速器', '机器人概念', '通用设备', '专用设备'],
  },
  {
    theme: '商业航天/太空算力',
    keywords: ['商业航天', '太空算力', '低空经济', '卫星互联网', 'evtol', '无人机', '火箭回收', '星舰'],
    sectorAliases: ['商业航天', '低空经济', '卫星导航'],
  },
  {
    theme: '金刚石散热',
    keywords: ['金刚石散热', '单晶金刚石', 'cvd金刚石', '超硬材料', '金刚石晶圆'],
    sectorAliases: ['金刚石', '培育钻石', '超硬材料'],
  },
  {
    theme: '端侧AI/XR与多模态应用',
    keywords: ['端侧ai', 'ai眼镜', 'xr', '多模态', 'ai应用', 'ai智能体', 'agent', 'ai办公', 'aigc'],
    sectorAliases: ['AI应用', 'AIGC概念', '消费电子', '文化传媒'],
  },
  {
    theme: '消费白酒/内需防御',
    keywords: ['川酒', '白酒', '消费券', '高端白酒', '啤酒', '消费防御', '内需防御', '食品饮料', '休闲食品', '酿酒'],
    sectorAliases: ['白酒', '白酒概念', '食品饮料', '酿酒行业'],
  },
  {
    theme: '农业水产/厄尔尼诺',
    keywords: ['厄尔尼诺', '水产', '渔业', '海洋捕捞', '种业', '农业', '天然橡胶', '制糖'],
    sectorAliases: ['水产养殖', '农林牧渔', '渔业', '种植业与林业'],
  },
  {
    theme: '有机硅/电子布涨价',
    keywords: ['电子纱', '电子布', '有机硅', '钛白粉', '化工反内卷', '化工涨价', '协同减排'],
    sectorAliases: ['化学制品', '化学原料', '塑料', '新材料'],
  },
  {
    theme: '存储芯片/MLCC',
    keywords: ['存储芯片', 'dram', 'nand', 'ddr5', 'essd', 'mlcc', '被动元件'],
    sectorAliases: ['存储芯片', '半导体', '元件'],
  },
  {
    theme: '光学光电/消费电子',
    keywords: ['光学光电', 'oled', '折叠屏', '消费电子', '面板', '显示器件', '华为手机', '消费终端'],
    sectorAliases: ['光学光电', '消费电子', 'OLED'],
  },
  {
    theme: '军工/航展',
    keywords: ['珠海航展', '高超音速', '军工', '国防军工', '歼-35', '驱逐舰', '军用通信', '卫星通信'],
    sectorAliases: ['国防军工', '军工', '航空装备', '通信设备'],
  },
  {
    theme: '高股息/银行防御',
    keywords: ['高股息', '银行', '红利', '国有大行', '低波防御'],
    sectorAliases: ['银行', '国有大型银行Ⅱ', '高股息精选'],
  },
]);

// ============================================================================
// 基础数值与字符串工具
// ============================================================================

function toNum(v) {
  if (v === null || v === undefined || v === '' || v === '-' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round1(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(1)) : null;
}

function round2(v) {
  const n = toNum(v);
  return n != null ? Number(n.toFixed(2)) : null;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function cleanCode(raw) {
  const s = String(raw || '').trim();
  const mDot = s.match(/^[01]\.(\d{6})$/);
  if (mDot) return mDot[1];
  const mSuf = s.match(/^(\d{6})\.(SH|SZ|BJ|SS)$/i);
  if (mSuf) return mSuf[1];
  const mPref = s.match(/^(?:sh|sz|bj)(\d{6})$/i);
  if (mPref) return mPref[1];
  return /^\d{6}$/.test(s) ? s : '';
}

function is20cmOr30cmCode(code) {
  const c = cleanCode(code);
  return (
    c.startsWith('300') ||
    c.startsWith('301') ||
    c.startsWith('688') ||
    c.startsWith('689') ||
    c.startsWith('4') ||
    c.startsWith('8') ||
    c.startsWith('92')
  );
}

function normalizeTimeHHMMSS(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  if (/^\d{5,6}$/.test(s)) {
    const p = s.padStart(6, '0');
    return `${p.slice(0, 2)}:${p.slice(2, 4)}:${p.slice(4, 6)}`;
  }
  return '';
}

function timeToMinutes(hhmmOrSec) {
  const norm = normalizeTimeHHMMSS(hhmmOrSec);
  if (!norm) return null;
  const [hh, mm, ss] = norm.split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  return hh * 60 + mm + (Number.isFinite(ss) ? ss / 60 : 0);
}

function isBroadOrUnclassifiedIndustry(industryRaw) {
  const s = String(industryRaw || '').trim();
  if (!s) return true;
  if (BROAD_INDUSTRY_SET.has(s)) return true;
  if (/^(未分类|其他|综合|未知|无主线)/.test(s)) return true;
  return false;
}

function filterCleanConcepts(concepts) {
  const list = Array.isArray(concepts) ? concepts : typeof concepts === 'string' ? concepts.split(/[,，、;；/|]+/) : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const c = String(raw || '').trim();
    if (!c || c.length < 2 || c.length > 24) continue;
    if (NON_THEME_CONCEPT_RE.test(c)) continue;
    if (seen.has(c)) continue;
    seen.add(c);
    out.push(c);
  }
  return out;
}

function matchTaxonomyFromText(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower) return null;
  let best = null;
  let bestScore = 0;
  for (const item of FINE_THEME_TAXONOMY) {
    let score = 0;
    let hits = 0;
    for (const kw of item.keywords) {
      const k = kw.toLowerCase();
      if (!k) continue;
      if (lower.includes(k)) {
        hits += 1;
        // 更长、更具体的词权重更高（例如 “后量子密码” > “网安”）
        score += Math.min(8, k.length) + (k === item.theme.toLowerCase() ? 4 : 0);
      }
    }
    if (hits > 0 && score > bestScore) {
      bestScore = score;
      best = { theme: item.theme, score, hits, sectorAliases: item.sectorAliases };
    }
  }
  return best;
}

function getTaxonomySectorAliases(theme) {
  const found = FINE_THEME_TAXONOMY.find((t) => t.theme === theme);
  return found ? [...found.sectorAliases] : [];
}

function loadKbRetrieverSafe() {
  try {
    return require('./kb/kb-retriever.cjs');
  } catch {
    return null;
  }
}

function loadCatalystPoolModuleSafe() {
  try {
    return require('./daily-catalyst-pool.cjs');
  } catch {
    return null;
  }
}

// ============================================================================
// 1. 催化证据索引与三源概念对齐（消灭「未分类」）
// ============================================================================

function normalizeTier(rawTier, cognitionRefs = [], evidenceRefs = []) {
  const s = String(rawTier || '').trim().toUpperCase();
  if (s === 'A' || s.startsWith('A类') || s === 'COGNITION' || s === 'KB_VERIFIED') return 'A';
  if (s === 'B' || s.startsWith('B类') || s === 'CATALYST' || s === 'STAGING') return 'B';
  if (s === 'C' || s.startsWith('C类') || s === 'CHIP' || s === 'UNROOTED') return 'C';
  if (Array.isArray(cognitionRefs) && cognitionRefs.length > 0) return 'A';
  if (Array.isArray(evidenceRefs) && evidenceRefs.length > 0) return 'B';
  return 'C';
}

function tierToLabel(tier) {
  if (tier === 'A') return 'A类·库内认知有根';
  if (tier === 'B') return 'B类·当日实证催化';
  return 'C类·纯筹码博弈';
}

function extractCognitionRefs(textOrArr) {
  const refs = new Set();
  const pushFromText = (str) => {
    const m = String(str || '').match(/C:\d{2,4}/gi) || [];
    for (const r of m) refs.add(r.toUpperCase());
  };
  if (Array.isArray(textOrArr)) {
    for (const item of textOrArr) {
      if (typeof item === 'string') pushFromText(item);
      else if (item && typeof item === 'object') {
        const id = item.id || item.cardId || item.ref;
        if (id) {
          const norm = String(id).trim();
          refs.add(/^C:/i.test(norm) ? norm.toUpperCase() : `C:${norm}`);
        }
      }
    }
  } else {
    pushFromText(textOrArr);
  }
  return [...refs];
}

function parseSummaryMarkdownIntoEntries(markdownText) {
  const raw = String(markdownText || '');
  if (!raw.trim()) return [];
  const lines = raw.split(/\r?\n/);
  const entries = [];
  let currentHeading = '';
  let seq = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    if (/^#{2,4}\s+/.test(line)) {
      currentHeading = line.replace(/^#{2,4}\s+/, '').trim();
      continue;
    }
    if (line.startsWith('| :---') || line === '---') continue;
    if (line.length < 12) continue;
    seq += 1;
    const combined = currentHeading ? `${currentHeading}：${line}` : line;
    const tax = matchTaxonomyFromText(combined);
    entries.push({
      id: `M${String(seq).padStart(2, '0')}`,
      title: currentHeading || line.slice(0, 48),
      summary: line.slice(0, 400),
      text: combined,
      theme: tax ? tax.theme : '',
      tier: 'B',
      cognitionRefs: extractCognitionRefs(combined),
      stockCodes: [...new Set((combined.match(/\b(?:00|30|60|68|83|87|92)\d{4}\b/g) || []))],
      stockNames: [],
      availableAt: null,
      isLongSection: true,
    });
  }
  return entries;
}

/**
 * 归一化 daily-catalyst-pool.cjs 产物（或原始摘要文本）为高效查询索引
 */
function extractCatalystIndex(catalystPool = null) {
  const byCode = new Map();
  const byName = new Map();
  const themeClusters = new Map();
  const allEntries = [];

  if (!catalystPool) {
    return { available: false, byCode, byName, themeClusters, allEntries, rawPool: null };
  }

  const pushMap = (map, key, val) => {
    if (!key) return;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(val);
  };

  const upsertThemeCluster = (themeName, patch = {}) => {
    const t = String(themeName || '').trim();
    if (!t || isBroadOrUnclassifiedIndustry(t)) return;
    if (!themeClusters.has(t)) {
      themeClusters.set(t, {
        theme: t,
        tier: 'C',
        cognitionRefs: [],
        evidenceRefs: [],
        mentions: 0,
        texts: [],
        stockCodes: new Set(),
        stockNames: new Set(),
      });
    }
    const c = themeClusters.get(t);
    const nextTier = normalizeTier(patch.tier, patch.cognitionRefs, patch.evidenceRefs);
    if (nextTier === 'A' || (nextTier === 'B' && c.tier === 'C')) c.tier = nextTier;
    for (const r of patch.cognitionRefs || []) if (!c.cognitionRefs.includes(r)) c.cognitionRefs.push(r);
    for (const r of patch.evidenceRefs || []) if (!c.evidenceRefs.includes(r)) c.evidenceRefs.push(r);
    c.mentions += Number(patch.mentions || 1);
    if (patch.text && c.texts.length < 12) c.texts.push(String(patch.text).slice(0, 360));
    for (const code of patch.stockCodes || []) c.stockCodes.add(code);
    for (const name of patch.stockNames || []) c.stockNames.add(name);
  };

  const ingestRawEntry = (raw, idx, listKind = 'item') => {
    if (!raw || typeof raw !== 'object') return;
    const isCluster = Boolean(listKind === 'cluster' || raw.clusterId || (raw.canonicalConcept && Array.isArray(raw.itemIds)));
    const id = String(raw.id || raw.clusterId || raw.sourceId || raw.evidenceId || raw.ref || `S${String(idx + 1).padStart(2, '0')}`).trim();
    const title = String(raw.title || raw.topic || raw.headline || raw.theme || raw.canonicalConcept || '').trim();
    const summary = String(raw.summary || raw.snippet || raw.content || raw.body || raw.text || '').trim();
    const fullText = [title, summary, raw.primaryConcept, raw.canonicalConcept, ...(Array.isArray(raw.themes) ? raw.themes : []), ...(Array.isArray(raw.concepts) ? raw.concepts : [])]
      .filter(Boolean)
      .join(' ');
    const explicitThemes = [
      raw.canonicalConcept,
      raw.primaryConcept,
      raw.theme,
      raw.canonicalTheme,
      raw.topic,
      ...(Array.isArray(raw.themes) ? raw.themes : []),
      ...(Array.isArray(raw.concepts) ? raw.concepts : []),
    ]
      .map((x) => String(x || '').trim())
      .filter((x) => x && !isBroadOrUnclassifiedIndustry(x) && !NON_THEME_CONCEPT_RE.test(x));
    const taxMatch = matchTaxonomyFromText(`${explicitThemes.join(' ')} ${fullText}`);
    const theme = (isCluster && raw.canonicalConcept && !isBroadOrUnclassifiedIndustry(raw.canonicalConcept) ? String(raw.canonicalConcept).trim() : '') || taxMatch?.theme || explicitThemes[0] || '';

    const cognitionRefs = extractCognitionRefs([
      ...(Array.isArray(raw.cognitionRefs) ? raw.cognitionRefs : []),
      ...(Array.isArray(raw.matchedCognitionCards) ? raw.matchedCognitionCards : []),
      ...(Array.isArray(raw.cognitionCards) ? raw.cognitionCards : []),
      ...(Array.isArray(raw.matchedCards) ? raw.matchedCards : []),
      ...(Array.isArray(raw.matchedCardIds) ? raw.matchedCardIds : []),
      raw.cognitionId || '',
      fullText,
    ]);
    const evidenceRefs = Array.isArray(raw.itemIds) && raw.itemIds.length > 0
      ? raw.itemIds.slice(0, 6)
      : Array.isArray(raw.sourceIds) && raw.sourceIds.length > 0
      ? raw.sourceIds.slice(0, 6)
      : id
      ? [id]
      : [];
    const tier = normalizeTier(raw.tier || raw.evidenceTier || raw.catalystTier || (theme || summary ? 'B' : 'C'), cognitionRefs, evidenceRefs);

    const stockCodes = new Set();
    const stockNames = new Set();
    const stockMentionCounts = new Map();
    const addStockRef = (ref) => {
      if (!ref) return;
      if (typeof ref === 'string') {
        const c = cleanCode(ref);
        if (c) stockCodes.add(c);
        else if (/^[\u4e00-\u9fa5A-Za-z*]{2,8}$/.test(ref.trim())) stockNames.add(ref.trim());
      } else if (typeof ref === 'object') {
        const c = cleanCode(ref.code || ref.symbol || ref.secid);
        const nm = ref.name ? String(ref.name).trim() : '';
        const cnt = Math.max(1, Number(ref.mentions || ref.count || 1) || 1);
        if (c) {
          stockCodes.add(c);
          stockMentionCounts.set(c, Math.max(stockMentionCounts.get(c) || 0, cnt));
        }
        if (nm) {
          stockNames.add(nm);
          stockMentionCounts.set(nm, Math.max(stockMentionCounts.get(nm) || 0, cnt));
        }
      }
    };
    for (const arr of [raw.stockCodes, raw.codes, raw.stocks, raw.relatedStocks, raw.mentionedStocks, raw.entities, raw.stockNames]) {
      if (Array.isArray(arr)) arr.forEach(addStockRef);
    }
    if (raw.code) addStockRef(raw.code);
    if (raw.stockName) addStockRef(raw.stockName);
    for (const m of fullText.match(/\b(?:00|30|60|68|83|87|92)\d{4}\b/g) || []) {
      stockCodes.add(m);
    }

    const isLongSection = Boolean(raw.isLongSection || listKind === 'markdown' || fullText.length > 360);
    const isMultiTopic = Boolean(
      !isCluster &&
        ((Array.isArray(raw.concepts) && raw.concepts.length > 1) ||
          (Array.isArray(raw.themes) && raw.themes.length > 1) ||
          isLongSection ||
          stockCodes.size > 4 ||
          stockNames.size > 4)
    );

    const entry = {
      id,
      title,
      summary: summary.slice(0, 600),
      text: fullText.slice(0, 2000),
      theme,
      tier,
      cognitionRefs,
      evidenceRefs,
      stockCodes: [...stockCodes],
      stockNames: [...stockNames],
      stockMentionCounts,
      availableAt: raw.availableAt || raw.latestAvailableAt || raw.publishedAt || raw.timestamp || null,
      source: raw.source || raw.sourceName || raw.channel || '',
      isRiskNotice: Boolean(raw.isRiskNotice || raw.hardVetoRisk),
      hardVetoRisk: Boolean(raw.hardVetoRisk),
      riskKeywords: Array.isArray(raw.riskKeywords) ? raw.riskKeywords : [],
      riskAlerts: Array.isArray(raw.riskAlerts) ? raw.riskAlerts : [],
      isCluster,
      isMultiTopic,
      isLongSection,
    };
    allEntries.push(entry);

    // 防止多题材综合长帖将不同赛道标的等权塞进该帖的 primaryConcept 造成跨题材串台：
    // 仅聚类簇（已去污染）与单主题短条目直接写入 byCode/byName；多题材长帖统一走局部 ±120 字窗口归因
    if (isCluster || !isMultiTopic) {
      for (const c of entry.stockCodes) pushMap(byCode, c, entry);
      for (const n of entry.stockNames) pushMap(byName, n, entry);
    }
    if (theme) {
      upsertThemeCluster(theme, {
        tier,
        cognitionRefs,
        evidenceRefs,
        mentions: Number(raw.mentionCount || raw.mentions || raw.itemCount || raw.count || 1),
        text: `${title} ${summary}`.trim(),
        stockCodes: isCluster || !isMultiTopic ? entry.stockCodes : [],
        stockNames: isCluster || !isMultiTopic ? entry.stockNames : [],
      });
    }
  };

  if (typeof catalystPool === 'string') {
    parseSummaryMarkdownIntoEntries(catalystPool).forEach((e, i) => ingestRawEntry(e, i, 'markdown'));
  } else if (Array.isArray(catalystPool)) {
    catalystPool.forEach((e, i) => ingestRawEntry(e, i, 'item'));
  } else if (typeof catalystPool === 'object') {
    const typedLists = [
      { kind: 'cluster', list: catalystPool.clusters },
      { kind: 'cluster', list: catalystPool.topics },
      { kind: 'cluster', list: catalystPool.themeQualities },
      { kind: 'cluster', list: catalystPool.themeCatalysts },
      { kind: 'item', list: catalystPool.evidence },
      { kind: 'item', list: catalystPool.items },
      { kind: 'item', list: catalystPool.entries },
    ];
    let seq = 0;
    for (const { kind, list } of typedLists) {
      if (Array.isArray(list)) {
        for (const item of list) ingestRawEntry(item, seq++, kind);
      }
    }
    if (catalystPool.summaryMarkdown || catalystPool.summaryText || catalystPool.rawText) {
      const mdEntries = parseSummaryMarkdownIntoEntries(
        catalystPool.summaryMarkdown || catalystPool.summaryText || catalystPool.rawText
      );
      mdEntries.forEach((e) => ingestRawEntry(e, seq++, 'markdown'));
    }
    if (catalystPool.themeMap && typeof catalystPool.themeMap === 'object') {
      for (const [k, v] of Object.entries(catalystPool.themeMap)) {
        if (v && typeof v === 'object') {
          upsertThemeCluster(k, {
            tier: v.tier || v.catalystTier,
            cognitionRefs: extractCognitionRefs(v.cognitionRefs || v.cognitionCards),
            evidenceRefs: Array.isArray(v.evidenceRefs) ? v.evidenceRefs : [],
            mentions: v.mentions || v.count || 1,
            text: v.summary || v.title || '',
          });
        }
      }
    }
  }

  return {
    available: allEntries.length > 0 || themeClusters.size > 0,
    byCode,
    byName,
    themeClusters,
    allEntries,
    rawPool: catalystPool,
  };
}

/**
 * 在催化剂全文条目中按「代码或名称局部窗口（±120字）」精准反查股票对应的细分题材
 */
function findStockCatalystMatches(stock, catalystIndex) {
  if (!catalystIndex || !catalystIndex.available) return [];
  const code = cleanCode(stock?.code);
  const name = String(stock?.name || '').trim();
  const matched = [];
  const seenIds = new Set();

  const addEntry = (entry, localWindowText = null, matchStrength = 2) => {
    if (!entry) return;
    const key = `${entry.id}|${localWindowText ? localWindowText.slice(0, 24) : ''}`;
    if (seenIds.has(key)) return;
    seenIds.add(key);
    let resolvedTheme = entry.theme || '';
    if (localWindowText) {
      const localTax = matchTaxonomyFromText(localWindowText);
      if (localTax && localTax.theme) {
        resolvedTheme = localTax.theme;
      } else if (entry.isMultiTopic) {
        // 多题材长帖若在个股 ±120 字局部窗口内未命中任何题材关键词，不得继承整帖 primaryConcept 防串台
        resolvedTheme = '';
      }
    }
    matched.push({
      entry,
      theme: resolvedTheme,
      localWindowText: localWindowText || entry.text,
      matchStrength,
    });
  };

  const directWeight = (entry) => {
    if (!entry) return 1;
    if (entry.isCluster) {
      const mCnt = (code && entry.stockMentionCounts?.get(code)) || (name && entry.stockMentionCounts?.get(name)) || 1;
      return 5 + Math.min(4, mCnt);
    }
    return 2;
  };

  if (code && catalystIndex.byCode.has(code)) {
    for (const e of catalystIndex.byCode.get(code)) addEntry(e, null, directWeight(e));
  }
  if (name && catalystIndex.byName.has(name)) {
    for (const e of catalystIndex.byName.get(name)) addEntry(e, null, directWeight(e));
  }

  // 全文局部窗口扫描（适配每日投研总结报告 / 多题材复盘长帖）
  if (name && name.length >= 2) {
    for (const entry of catalystIndex.allEntries) {
      const text = entry.text || '';
      if (!text) continue;
      let idx = text.indexOf(name);
      if (idx < 0 && code) idx = text.indexOf(code);
      if (idx < 0) continue;
      const start = Math.max(0, idx - 120);
      const end = Math.min(text.length, idx + name.length + 120);
      const localWin = text.slice(start, end);
      addEntry(entry, localWin, entry.isCluster ? 3 : 1);
    }
  }

  return matched;
}

/**
 * 三源概念对齐：解析单只股票的精准细分题材（严守保留 industryRaw）
 */
function resolveFineGrainedTheme(stock, options = {}) {
  const code = cleanCode(stock?.code);
  const name = String(stock?.name || '').trim();
  const industryRaw = String(stock?.industryRaw || stock?.hybk || stock?.industry || '未分类').trim() || '未分类';

  // 源 1：东财细分概念标签（支持 stock.concepts + conceptMap）
  const mapConcepts =
    options.conceptMap instanceof Map
      ? options.conceptMap.get(code) || options.conceptMap.get(name)
      : options.conceptMap && typeof options.conceptMap === 'object'
      ? options.conceptMap[code] || options.conceptMap[name]
      : null;
  const rawConcepts = [
    ...(Array.isArray(stock?.concepts) ? stock.concepts : []),
    ...(Array.isArray(mapConcepts) ? mapConcepts : typeof mapConcepts === 'string' ? [mapConcepts] : []),
  ];
  const concepts = filterCleanConcepts(rawConcepts);

  // 可选：调用 daily-catalyst-pool.cjs 导出的 matchFineGrainedConcept({ name, code, industryRaw, eastmoneyConcepts, catalystPool })
  let externalCatalystHint = null;
  if (typeof options.catalystConceptMatcher === 'function') {
    try {
      externalCatalystHint = options.catalystConceptMatcher({
        name,
        code,
        industryRaw,
        eastmoneyConcepts: concepts,
        catalystPool: options.catalystIndex?.rawPool || options.catalystPool || null,
      });
    } catch {
      externalCatalystHint = null;
    }
  }

  // 源 2：催化证据池精确映射
  const catalystMatches = findStockCatalystMatches(stock, options.catalystIndex);
  let catalystTheme = '';
  let catalystTier = 'C';
  const catalystRefs = [];
  const cognitionRefs = [];

  if (externalCatalystHint && typeof externalCatalystHint === 'object' && externalCatalystHint.source !== 'raw_fallback') {
    const extTheme = String(externalCatalystHint.primaryConcept || externalCatalystHint.concept || externalCatalystHint.theme || '').trim();
    if (extTheme && extTheme !== '待归类题材' && !isBroadOrUnclassifiedIndustry(extTheme)) {
      catalystTheme = extTheme;
    }
    const extTier = normalizeTier(
      externalCatalystHint.evidenceTier || externalCatalystHint.tier || externalCatalystHint.catalystTier,
      externalCatalystHint.matchedCardIds || externalCatalystHint.cognitionRefs,
      externalCatalystHint.sourceIds || externalCatalystHint.evidenceRefs
    );
    if (extTier === 'A' || (extTier === 'B' && catalystTier === 'C')) catalystTier = extTier;
    for (const r of externalCatalystHint.sourceIds || externalCatalystHint.evidenceRefs || []) {
      if (!catalystRefs.includes(r)) catalystRefs.push(r);
    }
    for (const r of externalCatalystHint.matchedCardIds || externalCatalystHint.cognitionRefs || []) {
      if (!cognitionRefs.includes(r)) cognitionRefs.push(r);
    }
  }

  if (catalystMatches.length > 0) {
    // 投票统计最佳细分题材
    const themeVotes = new Map();
    for (const m of catalystMatches) {
      if (m.theme && !isBroadOrUnclassifiedIndustry(m.theme)) {
        themeVotes.set(m.theme, (themeVotes.get(m.theme) || 0) + m.matchStrength);
      }
      const t = normalizeTier(m.entry.tier, m.entry.cognitionRefs, m.entry.evidenceRefs);
      if (t === 'A' || (t === 'B' && catalystTier === 'C')) catalystTier = t;
      for (const r of m.entry.evidenceRefs || []) if (!catalystRefs.includes(r)) catalystRefs.push(r);
      for (const r of m.entry.cognitionRefs || []) if (!cognitionRefs.includes(r)) cognitionRefs.push(r);
    }
    if (!catalystTheme && themeVotes.size > 0) {
      catalystTheme = [...themeVotes.entries()].sort((a, b) => b[1] - a[1])[0][0];
    }
  }

  // 源 1 东财概念归一化匹配
  const emTax = concepts.length > 0 ? matchTaxonomyFromText(concepts.join(' ')) : null;
  let emTheme = emTax ? emTax.theme : '';
  if (!emTheme && concepts.length > 0) {
    // 优先挑选与当日催化池热词重合的东财概念
    const hotHit = concepts.find((c) => options.catalystIndex?.themeClusters?.has(c));
    emTheme = hotHit || concepts[0];
  }

  // 已有预设细粒度 theme（例如调用方已经清洗过的非宽泛题材）
  const preTheme = String(stock?.theme || '').trim();
  const hasSharpPreTheme = Boolean(preTheme && !isBroadOrUnclassifiedIndustry(preTheme));

  // 语义嵌入兜底（由 async 入口预先计算并传入 options.semanticThemeByCode）
  const semHit =
    options.semanticThemeByCode instanceof Map
      ? options.semanticThemeByCode.get(code) || options.semanticThemeByCode.get(name)
      : null;

  let theme = '';
  let themeSource = 'fallback';
  let confidence = 'low';

  if (catalystTheme) {
    theme = catalystTheme;
    themeSource = concepts.length > 0 ? 'eastmoney+catalyst' : 'catalyst_exact';
    confidence = 'high';
  } else if (emTheme) {
    theme = emTheme;
    themeSource = 'eastmoney_concept';
    confidence = emTax ? 'high' : 'medium';
  } else if (hasSharpPreTheme) {
    theme = preTheme;
    themeSource = 'preset_theme';
    confidence = 'medium';
  } else if (semHit && semHit.theme && !isBroadOrUnclassifiedIndustry(semHit.theme)) {
    theme = semHit.theme;
    themeSource = 'catalyst_semantic';
    confidence = 'medium';
  } else {
    // 从标的自带描述/角色/行业文本尝试词典匹配
    const hintText = [name, industryRaw, stock?.role, stock?.coreHighlight, options.extraHintText].filter(Boolean).join(' ');
    const fallbackTax = matchTaxonomyFromText(hintText);
    if (fallbackTax && fallbackTax.theme) {
      theme = fallbackTax.theme;
      themeSource = 'taxonomy_fallback';
      confidence = 'medium';
    } else if (!isBroadOrUnclassifiedIndustry(industryRaw)) {
      theme = industryRaw;
      themeSource = 'industry_raw';
      confidence = 'medium';
    } else if (industryRaw && industryRaw !== '未分类' && industryRaw !== '其他') {
      theme = industryRaw;
      themeSource = 'industry_broad_fallback';
      confidence = 'low';
    } else {
      theme = '独立事件题材';
      themeSource = 'unclassified_guarded';
      confidence = 'low';
    }
  }

  // 若个股本身未直接点名但归属题材命中催化池，继承题材级催化定性与证据引用
  const clusterMeta = options.catalystIndex?.themeClusters?.get(theme);
  if (clusterMeta) {
    if (clusterMeta.tier === 'A' || (clusterMeta.tier === 'B' && catalystTier === 'C')) {
      catalystTier = clusterMeta.tier;
    }
    for (const r of clusterMeta.cognitionRefs || []) if (!cognitionRefs.includes(r)) cognitionRefs.push(r);
    for (const r of (clusterMeta.evidenceRefs || []).slice(0, 4)) if (!catalystRefs.includes(r)) catalystRefs.push(r);
  }

  return {
    theme,
    industryRaw,
    concepts,
    themeSource,
    catalystTier,
    catalystTierLabel: tierToLabel(catalystTier),
    catalystRefs: catalystRefs.slice(0, 6),
    cognitionRefs: cognitionRefs.slice(0, 4),
    confidence,
  };
}

/**
 * 异步语义补齐：对仍处于宽泛行业/未分类的个股，用 embedTextsLocal（RTX 5090 D bge-m3 / JS fallback）
 * 与当日催化池主题做余弦相似度归类
 */
async function computeSemanticThemeFallback(unresolvedStocks, catalystIndex, options = {}) {
  const result = new Map();
  if (!Array.isArray(unresolvedStocks) || unresolvedStocks.length === 0) return result;
  if (!catalystIndex || !catalystIndex.available) return result;

  const retriever = loadKbRetrieverSafe();
  if (!retriever || typeof retriever.embedTextsLocal !== 'function' || typeof retriever.cosineSimilarity !== 'function') {
    return result;
  }

  const targets = [];
  for (const [theme, meta] of catalystIndex.themeClusters.entries()) {
    const desc = `${theme} ${(meta.texts || []).slice(0, 3).join(' ')}`.slice(0, 480);
    targets.push({ theme, text: desc });
  }
  if (targets.length === 0) return result;

  const stockQueries = unresolvedStocks.map((s) =>
    [s.name, s.industryRaw, ...(s.concepts || []), s.role || ''].filter(Boolean).join(' ')
  );

  try {
    const allTexts = [...targets.map((t) => t.text), ...stockQueries];
    const emb = await retriever.embedTextsLocal(allTexts, {
      preferDaemon: options.preferDaemon ?? 'if_running',
      timeoutMs: options.embedTimeoutMs || 8000,
    });
    if (!emb || !Array.isArray(emb.vectors) || emb.vectors.length !== allTexts.length) return result;

    const threshold = emb.backend && String(emb.backend).includes('js') ? 0.24 : 0.42;
    const targetVecs = emb.vectors.slice(0, targets.length);
    for (let i = 0; i < unresolvedStocks.length; i++) {
      const sVec = emb.vectors[targets.length + i];
      if (!sVec) continue;
      let bestTheme = '';
      let bestSim = 0;
      for (let j = 0; j < targetVecs.length; j++) {
        const sim = retriever.cosineSimilarity(sVec, targetVecs[j]);
        if (sim > bestSim) {
          bestSim = sim;
          bestTheme = targets[j].theme;
        }
      }
      if (bestTheme && bestSim >= threshold) {
        const key = cleanCode(unresolvedStocks[i].code) || String(unresolvedStocks[i].name || '').trim();
        if (key) result.set(key, { theme: bestTheme, similarity: round2(bestSim), backend: emb.backend });
      }
    }
  } catch {
    // 语义嵌入失败静默降级
  }
  return result;
}

// ============================================================================
// 2. 看 A 做 B 物理隔离（确定性前置判定）
// ============================================================================

function collectStockRiskAlerts(stock, options = {}) {
  const code = cleanCode(stock?.code);
  const name = String(stock?.name || '').trim();
  const alerts = [];
  const seen = new Set();

  const scanTextRecord = (text, meta = {}, requireLocalWindow = false) => {
    const raw = String(text || '').trim();
    if (!raw) return;
    let sliceToCheck = raw;
    if (requireLocalWindow && name) {
      const idx = raw.indexOf(name);
      const codeIdx = code ? raw.indexOf(code) : -1;
      const pos = idx >= 0 ? idx : codeIdx;
      if (pos < 0) return;
      sliceToCheck = raw.slice(Math.max(0, pos - 90), Math.min(raw.length, pos + name.length + 90));
    }

    const mHard = sliceToCheck.match(HARD_VETO_CATALYST_RISK_RE);
    const mClar = sliceToCheck.match(CLARIFICATION_LOW_REVENUE_RISK_RE);
    const mAnom = sliceToCheck.match(ANOMALY_RISK_NOTICE_RE);

    if (mHard || mClar) {
      const keyword = (mHard && mHard[0]) || (mClar && mClar[0]);
      const dedupeKey = `${keyword}|${meta.sourceId || ''}|${(meta.title || sliceToCheck).slice(0, 32)}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      alerts.push({
        severity: 'hard_veto',
        keyword,
        matchedHardVeto: Boolean(mHard),
        matchedClarification: Boolean(mClar),
        title: String(meta.title || sliceToCheck).slice(0, 140),
        sourceId: meta.sourceId || null,
        availableAt: meta.availableAt || null,
      });
    } else if (mAnom) {
      const keyword = mAnom[0];
      const dedupeKey = `anom|${keyword}|${meta.sourceId || ''}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      alerts.push({
        severity: 'anomaly_notice',
        keyword,
        matchedHardVeto: false,
        matchedClarification: false,
        title: String(meta.title || sliceToCheck).slice(0, 140),
        sourceId: meta.sourceId || null,
        availableAt: meta.availableAt || null,
      });
    }
  };

  // 1) 个股自带公告与风险文本
  for (const ann of Array.isArray(stock?.announcements) ? stock.announcements : []) {
    if (typeof ann === 'string') scanTextRecord(ann, { title: ann }, false);
    else if (ann && typeof ann === 'object') {
      scanTextRecord(`${ann.title || ''} ${ann.summary || ''} ${ann.content || ''}`, {
        title: ann.title || ann.summary || '',
        sourceId: ann.sourceId || ann.id || null,
        availableAt: ann.availableAt || ann.date || ann.noticeDate || null,
      }, false);
    }
  }
  for (const rt of Array.isArray(stock?.riskTexts) ? stock.riskTexts : []) {
    scanTextRecord(rt, { title: String(rt) }, false);
  }

  // 2) 外部注入 announcementsByCode（支持按 code 或 name 检索）
  const annMap = options.announcementsByCode;
  if (annMap) {
    const hits = [];
    if (annMap instanceof Map) {
      if (code && annMap.has(code)) hits.push(...(annMap.get(code) || []));
      if (name && annMap.has(name)) hits.push(...(annMap.get(name) || []));
    } else if (typeof annMap === 'object') {
      if (code && Array.isArray(annMap[code])) hits.push(...annMap[code]);
      if (name && Array.isArray(annMap[name])) hits.push(...annMap[name]);
    }
    for (const ann of hits) {
      if (typeof ann === 'string') scanTextRecord(ann, { title: ann }, false);
      else if (ann && typeof ann === 'object') {
        scanTextRecord(`${ann.title || ''} ${ann.summary || ''} ${ann.content || ''}`, {
          title: ann.title || ann.summary || '',
          sourceId: ann.sourceId || ann.id || null,
          availableAt: ann.availableAt || ann.date || ann.noticeDate || null,
        }, false);
      }
    }
  }

  // 3) 当日催化池提及的同股风险/减持/澄清条目（联动 daily-catalyst-pool.cjs isRiskNotice / hardVetoRisk / riskAlerts）
  if (options.catalystIndex && options.catalystIndex.available) {
    const cMatches = findStockCatalystMatches(stock, options.catalystIndex);
    for (const m of cMatches) {
      const e = m.entry;
      const isDedicated = !e.isLongSection && (e.stockCodes.length <= 2 || e.stockNames.length <= 2);
      if (e.hardVetoRisk && isDedicated) {
        const kw = (e.riskKeywords && e.riskKeywords[0]) || '风险公告';
        const dedupeKey = `cp_hv|${kw}|${e.id}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          alerts.push({
            severity: 'hard_veto',
            keyword: kw,
            matchedHardVeto: true,
            matchedClarification: false,
            title: String(e.title || e.summary || '').slice(0, 140),
            sourceId: e.id || null,
            availableAt: e.availableAt || null,
          });
        }
      }
      scanTextRecord(
        isDedicated ? `${e.title} ${e.summary}` : m.localWindowText,
        { title: e.title || m.localWindowText.slice(0, 80), sourceId: e.id, availableAt: e.availableAt },
        !isDedicated
      );
      if (Array.isArray(e.riskAlerts)) {
        for (const ra of e.riskAlerts) {
          const raText = `${ra?.title || ''} ${ra?.snippet || ''}`;
          if ((code && raText.includes(code)) || (name && raText.includes(name))) {
            scanTextRecord(raText, { title: ra?.title || raText, sourceId: ra?.id || ra?.sourceId || e.id, availableAt: ra?.availableAt || e.availableAt }, false);
          }
        }
      }
    }
  }

  return alerts;
}

/**
 * 确定性前置判定：看 A 做 B 物理隔离
 */
function evaluateSeatIsolation(stock, options = {}) {
  const isolationReasons = [];
  const isolationReasonTexts = [];

  const pct = toNum(stock?.pct ?? stock?.dailyAuth?.pct);
  const openPct = toNum(stock?.openPct ?? stock?.intraday?.openPct);
  const turnoverPct = toNum(stock?.turnoverPct ?? stock?.dailyAuth?.turnoverPct);
  const amountYi = toNum(stock?.amountYi ?? stock?.dailyAuth?.amountYi);
  const openCount = toNum(stock?.openCount);
  const fbt = normalizeTimeHHMMSS(stock?.firstSealTime);
  const boardStyle = String(stock?.boardStyle || '').trim();
  const isZt = Boolean(stock?.isZt || (pct != null && pct >= (is20cmOr30cmCode(stock?.code) ? 19.5 : 9.7) && !stock?.isZb));

  const openPx = toNum(stock?.open ?? stock?.dailyAuth?.open);
  const highPx = toNum(stock?.high ?? stock?.dailyAuth?.high);
  const lowPx = toNum(stock?.low ?? stock?.dailyAuth?.low);
  const closePx = toNum(stock?.close ?? stock?.price ?? stock?.dailyAuth?.close);
  const zeroRangeBar =
    openPx != null && highPx != null && lowPx != null && closePx != null && openPx > 0 && openPx === highPx && highPx === lowPx && lowPx === closePx;
  const zeroIntradayAmp =
    stock?.intraday?.available === true &&
    toNum(stock?.intraday?.amplitudePct) === 0 &&
    (openPct == null || openPct >= 9.5);
  const isOpeningOneWordTime = Boolean(fbt && fbt >= '09:25:00' && fbt <= '09:25:59');
  const noTurnoverChannel =
    turnoverPct == null
      ? true
      : turnoverPct < 4.5 || (turnoverPct < 5.0 && (amountYi == null || amountYi < 8));

  // 条件 1：全天无量一字无换手通道
  const isOneWordNoChannel =
    isZt &&
    (openCount == null || openCount === 0) &&
    (boardStyle === '一字板' || ((isOpeningOneWordTime || zeroRangeBar || zeroIntradayAmp) && noTurnoverChannel));

  if (isOneWordNoChannel) {
    isolationReasons.push('one_word_no_channel');
    const hsDesc = turnoverPct != null ? `换手 ${turnoverPct}%` : '无有效换手';
    const amtDesc = amountYi != null ? `成交 ${amountYi} 亿` : '';
    isolationReasonTexts.push(
      `全天无量一字封死（${[hsDesc, amtDesc].filter(Boolean).join(' · ')}，无实际换手通道）`
    );
  }

  // 条件 2：命中 HARD_VETO_CATALYST_RISK_RE 或营收极小澄清公告
  const riskAlerts = collectStockRiskAlerts(stock, options);
  const hardAlerts = riskAlerts.filter((a) => a.severity === 'hard_veto');
  const anomalyAlerts = riskAlerts.filter((a) => a.severity === 'anomaly_notice');

  if (hardAlerts.length > 0) {
    isolationReasons.push('hard_veto_catalyst_risk');
    const kws = [...new Set(hardAlerts.map((a) => a.keyword))].join('、');
    isolationReasonTexts.push(`命中风险公告硬隔离（${kws}）：${hardAlerts[0].title}`);
  }

  // 条件 3：近 6 日极度透支 + 异动/风险公告
  const ret6dPct = toNum(stock?.ret6dPct ?? stock?.priceInMetrics?.ret6dPct ?? stock?.ret5dPct);
  const lbc = toNum(stock?.lbc) || 0;
  const statStr = String(stock?.stat || '');
  const statMatch = statStr.match(/(\d+)\s*天\s*(\d+)\s*板/);
  const statBoards = statMatch ? Number(statMatch[2]) : lbc;
  const extremeOverextended =
    (ret6dPct != null && ret6dPct >= 95) ||
    (is20cmOr30cmCode(stock?.code) && ret6dPct != null && ret6dPct >= 85) ||
    lbc >= 6 ||
    statBoards >= 5;
  const hasAnomalyOrRiskNotice =
    hardAlerts.length > 0 ||
    anomalyAlerts.length > 0 ||
    stock?.anomaly?.riskLevel === 'triggered' ||
    stock?.anomaly?.isManualRedline === true ||
    Boolean(stock?.hasAnomalyRiskNotice);

  if (extremeOverextended && hasAnomalyOrRiskNotice) {
    isolationReasons.push('overextended_with_risk');
    const gainTxt = ret6dPct != null ? `近6日累计 +${round1(ret6dPct)}%` : statStr || `${lbc}连板`;
    isolationReasonTexts.push(`短期极度透支（${gainTxt}）叠加异动/风险提示公告`);
  }

  const isAnchorOnly = isolationReasons.length > 0;
  return {
    seatIsolation: isAnchorOnly ? SEAT_ISOLATION_STATUS.ANCHOR_ONLY : SEAT_ISOLATION_STATUS.TRADABLE_CANDIDATE,
    seatIsolationLabel: isAnchorOnly ? ANCHOR_ONLY_LABEL : TRADABLE_CANDIDATE_LABEL,
    anchorOnly: isAnchorOnly,
    isolationReasons,
    isolationReasonTexts,
    riskAlerts,
  };
}

// ============================================================================
// 3. 预期计入水位（priceInLevel）硬算引擎
// ============================================================================

/**
 * 从日 K 序列计算 5/6/10/20 日累计涨幅与近 60 日换手分位（纯函数）
 */
function computePriceInMetricsFromKlines(klines) {
  if (!Array.isArray(klines) || klines.length < 2) return null;
  const valid = klines
    .map((k) => ({
      date: String(k?.date || '').slice(0, 10),
      close: toNum(k?.close),
      turnoverPct: toNum(k?.turnoverPct ?? k?.turnover ?? k?.hs),
      amount: toNum(k?.amt ?? k?.amount ?? (toNum(k?.amountWan) != null ? toNum(k.amountWan) * 1e4 : null)),
    }))
    .filter((k) => k.close != null && k.close > 0);
  if (valid.length < 2) return null;

  const latest = valid[valid.length - 1];
  const calcRet = (days) => {
    if (valid.length <= days) return null;
    const base = valid[valid.length - 1 - days].close;
    return base > 0 ? round2(((latest.close - base) / base) * 100) : null;
  };

  const ret5dPct = calcRet(5);
  const ret6dPct = calcRet(6);
  const ret10dPct = calcRet(10);
  const ret20dPct = calcRet(20);

  // 近 60 日换手分位（优先用 turnoverPct，缺失时回退成交额分位）
  const win60 = valid.slice(-60);
  let turnoverPctile60d = null;
  const hsVals = win60.map((k) => k.turnoverPct).filter((v) => v != null && v >= 0);
  if (hsVals.length >= 10 && latest.turnoverPct != null) {
    const le = hsVals.filter((v) => v <= latest.turnoverPct).length;
    turnoverPctile60d = round1((le / hsVals.length) * 100);
  } else {
    const amtVals = win60.map((k) => k.amount).filter((v) => v != null && v > 0);
    if (amtVals.length >= 10 && latest.amount != null) {
      const le = amtVals.filter((v) => v <= latest.amount).length;
      turnoverPctile60d = round1((le / amtVals.length) * 100);
    }
  }

  return {
    ret5dPct,
    ret6dPct,
    ret10dPct,
    ret20dPct,
    turnoverPctile60d,
    latestTurnoverPct: latest.turnoverPct,
    barCount: valid.length,
    dataSource: 'local_klines',
  };
}

/**
 * 硬算预期计入水位：低计入 / 中计入 / 中高计入 / 高计入
 */
function computePriceInLevel(metrics = {}) {
  const ret5dPct = toNum(metrics.ret5dPct);
  const ret10dPct = toNum(metrics.ret10dPct);
  const ret20dPct = toNum(metrics.ret20dPct);
  const turnoverPctile60d = toNum(metrics.turnoverPctile60d);
  const avgTurnoverPct = toNum(metrics.avgTurnoverPct);
  const maxBoard = toNum(metrics.maxBoard) || 0;
  const todayPct = toNum(metrics.todayPct ?? metrics.sectorPct);
  const catalystTier = String(metrics.catalystTier || 'C').toUpperCase();
  const isFadingMarket = Boolean(metrics.isFadingMarket);

  // 1) 累计涨幅子分 (0..100)
  const gainComponents = [];
  if (ret5dPct != null) gainComponents.push({ w: 0.45, score: clamp((ret5dPct / 35) * 100, 0, 100) });
  if (ret10dPct != null) gainComponents.push({ w: 0.30, score: clamp((ret10dPct / 50) * 100, 0, 100) });
  if (ret20dPct != null) gainComponents.push({ w: 0.25, score: clamp((ret20dPct / 70) * 100, 0, 100) });

  let gainScore = null;
  if (gainComponents.length > 0) {
    const wSum = gainComponents.reduce((s, x) => s + x.w, 0);
    gainScore = gainComponents.reduce((s, x) => s + x.w * x.score, 0) / wSum;
  }

  // 2) 换手分位子分 (0..100)
  let turnoverScore = null;
  if (turnoverPctile60d != null) {
    turnoverScore = clamp(turnoverPctile60d, 0, 100);
  } else if (avgTurnoverPct != null) {
    turnoverScore = clamp((avgTurnoverPct / 18) * 100, 0, 100);
  }

  let isProxy = false;
  let dataSource = metrics.dataSource || 'local_klines';
  let priceInScore = null;

  if (gainScore != null && turnoverScore != null) {
    priceInScore = 0.65 * gainScore + 0.35 * turnoverScore;
    if (turnoverPctile60d == null) isProxy = true;
  } else if (gainScore != null) {
    priceInScore = gainScore;
    isProxy = true;
  } else {
    // 合理降级：仅有当日池/连板高度与换手快照时的代理评估
    isProxy = true;
    dataSource = metrics.dataSource || 'packet_proxy';
    const boardProxy = clamp(maxBoard * 20, 0, 85);
    const pctProxy = todayPct != null ? clamp((todayPct + 4) * 5, 0, 80) : 25;
    const baseGainProxy = Math.max(boardProxy, pctProxy);
    priceInScore = turnoverScore != null ? 0.65 * baseGainProxy + 0.35 * turnoverScore : baseGainProxy;
  }

  priceInScore = round1(clamp(priceInScore, 0, 100));

  let level = '低计入';
  let tierKey = 'low';
  if (priceInScore >= 72) {
    level = '高计入';
    tierKey = 'high';
  } else if (priceInScore >= 50) {
    level = '中高计入';
    tierKey = 'medium_high';
  } else if (priceInScore >= 25) {
    level = '中计入';
    tierKey = 'medium';
  }

  let gap = '';
  if (level === '高计入') {
    gap = isFadingMarket
      ? '短期涨幅与换手已充分计入，退潮环境下暂无极致预期差，警惕兑现压力'
      : '高换手高涨幅已充分定价，后续仅看业绩/订单超预期验证';
  } else if (level === '中高计入') {
    gap =
      catalystTier === 'A' || catalystTier === 'B'
        ? '催化已部分计入，需防一致抢跑，待分歧换手验证二次承接'
        : '偏筹码驱动且位置偏高，预期差收窄';
  } else if (level === '中计入') {
    gap =
      catalystTier === 'A' || catalystTier === 'B'
        ? '催化初现发酵但筹码尚未透支，重点跟踪订单/景气兑现斜率'
        : '中位轮动区间，需等待硬催化落地或梯队扩散确认';
  } else {
    gap =
      catalystTier === 'A' || catalystTier === 'B'
        ? '位置与换手水位偏低，催化尚未充分计入，存在正向预期差观察空间'
        : '低位潜伏区，当前缺乏主线资金共识';
  }

  return {
    level,
    priceInLevel: level,
    tierKey,
    priceInScore,
    ret5dPct,
    ret10dPct,
    ret20dPct,
    turnoverPctile60d,
    avgTurnoverPct,
    dataSource,
    isProxy,
    gap,
  };
}

// ============================================================================
// 4. 动态核心池有界挑选（上限 16 只：4 + 4 + 3 + 5）
// ============================================================================

function extractAllZtStocksFromLimitPools(limitPools) {
  if (!limitPools || typeof limitPools !== 'object') return [];
  const byCode = new Map();
  const upsert = (raw, extra = {}) => {
    if (!raw || typeof raw !== 'object') return;
    const code = cleanCode(raw.code || raw.c);
    if (!code) return;
    const prev = byCode.get(code) || {};
    byCode.set(code, {
      ...prev,
      ...raw,
      ...extra,
      code,
      name: String(raw.name || raw.n || prev.name || code).trim(),
      lbc: Math.max(toNum(raw.lbc) || 0, toNum(extra.lbc) || 0, toNum(prev.lbc) || 0, 1),
      amountYi: toNum(raw.amountYi) ?? prev.amountYi ?? null,
      turnoverPct: toNum(raw.turnoverPct) ?? prev.turnoverPct ?? null,
      pct: toNum(raw.pct) ?? prev.pct ?? null,
      firstSealTime: normalizeTimeHHMMSS(raw.firstSealTime || prev.firstSealTime),
      lastSealTime: normalizeTimeHHMMSS(raw.lastSealTime || prev.lastSealTime),
      openCount: toNum(raw.openCount) ?? prev.openCount ?? 0,
      boardStyle: raw.boardStyle || prev.boardStyle || '换手板',
      industryRaw: raw.industryRaw || raw.hybk || raw.industry || prev.industryRaw || '未分类',
      industry: raw.industry || raw.hybk || prev.industry || '未分类',
      isZt: true,
    });
  };

  if (Array.isArray(limitPools.ztStocks)) {
    limitPools.ztStocks.forEach((s) => upsert(s));
  }
  for (const tier of Array.isArray(limitPools.boardLadder) ? limitPools.boardLadder : []) {
    const board = toNum(tier?.board) || 1;
    for (const s of Array.isArray(tier?.stocks) ? tier.stocks : []) {
      upsert(s, { lbc: Math.max(board, toNum(s?.lbc) || 1) });
    }
  }
  for (const leader of Array.isArray(limitPools.topLeaders) ? limitPools.topLeaders : []) {
    upsert(leader);
  }
  return [...byCode.values()];
}

/**
 * 有界挑选当日动态核心股候选（严格上限 16 只：最高连板前4 + 高成交容量中军前4 + 20cm/30cm弹性前3 + 负反馈核心前5）
 */
function selectDynamicCoreStockCandidates({
  limitPools = null,
  prevPoolContinuation = null,
  watchStocks = [],
  trendHighBoardsSummary = null,
  excludeCodes = null,
  maxCount = DYNAMIC_CORE_LIMITS.maxTotal,
} = {}) {
  const cap = Math.min(DYNAMIC_CORE_LIMITS.maxTotal, Math.max(1, Number(maxCount) || DYNAMIC_CORE_LIMITS.maxTotal));
  const watchCodeSet = new Set();
  for (const w of Array.isArray(watchStocks) ? watchStocks : []) {
    const c = cleanCode(typeof w === 'string' ? w : w?.code || w?.fullCode);
    if (c) watchCodeSet.add(c);
  }
  const excluded = new Set();
  if (excludeCodes) {
    for (const c of excludeCodes) {
      const nc = cleanCode(c);
      if (nc) excluded.add(nc);
    }
  }

  const selected = [];
  const pickedCodes = new Set();

  const tryPick = (item, bucket, bucketLabel, roleReason) => {
    if (selected.length >= cap) return false;
    const code = cleanCode(item?.code);
    if (!code || pickedCodes.has(code) || excluded.has(code)) return false;
    pickedCodes.add(code);
    selected.push({
      code,
      name: String(item.name || code).trim(),
      bucket,
      bucketLabel,
      roleReason,
      alreadyInWatchStocks: watchCodeSet.has(code),
      lbc: toNum(item.lbc) || 0,
      prevBoard: toNum(item.prevBoard) || 0,
      pct: toNum(item.pct ?? item.todayPct),
      amountYi: toNum(item.amountYi),
      turnoverPct: toNum(item.turnoverPct),
      firstSealTime: normalizeTimeHHMMSS(item.firstSealTime),
      lastSealTime: normalizeTimeHHMMSS(item.lastSealTime),
      openCount: toNum(item.openCount),
      boardStyle: item.boardStyle || '',
      industryRaw: String(item.industryRaw || item.industry || '未分类').trim() || '未分类',
      theme: String(item.theme || '').trim(),
      concepts: Array.isArray(item.concepts) ? item.concepts : [],
      isZt: Boolean(item.isZt),
      isZb: Boolean(item.isZb),
      isDt: Boolean(item.isDt),
    });
    return true;
  };

  const ztStocks = extractAllZtStocksFromLimitPools(limitPools);

  // 1) 最高连板梯队前 4 只
  const byBoard = [...ztStocks].sort((a, b) => {
    if ((b.lbc || 0) !== (a.lbc || 0)) return (b.lbc || 0) - (a.lbc || 0);
    const ta = a.firstSealTime || '23:59:59';
    const tb = b.firstSealTime || '23:59:59';
    if (ta !== tb) return ta.localeCompare(tb);
    return (b.amountYi || 0) - (a.amountYi || 0);
  });
  let count1 = 0;
  for (const s of byBoard) {
    if (count1 >= DYNAMIC_CORE_LIMITS.highestBoard) break;
    if (tryPick(s, 'highest_board', '最高连板梯队', `最高连板(${s.stat || `${s.lbc}板`})`)) {
      count1 += 1;
    }
  }

  // 2) 涨停池高成交容量中军前 4 只
  const byAmt = [...ztStocks]
    .filter((s) => (s.amountYi || 0) > 0)
    .sort((a, b) => (b.amountYi || 0) - (a.amountYi || 0));
  let count2 = 0;
  for (const s of byAmt) {
    if (count2 >= DYNAMIC_CORE_LIMITS.capacityLeader) break;
    if (tryPick(s, 'capacity_leader', '涨停容量中军', `涨停高成交(${s.amountYi}亿)`)) {
      count2 += 1;
    }
  }

  // 3) 20cm / 30cm 弹性涨停前排 3 只
  const elasticList = ztStocks
    .filter((s) => is20cmOr30cmCode(s.code) || (s.pct != null && s.pct >= 18.5))
    .sort((a, b) => {
      if ((b.lbc || 0) !== (a.lbc || 0)) return (b.lbc || 0) - (a.lbc || 0);
      const ta = a.firstSealTime || '23:59:59';
      const tb = b.firstSealTime || '23:59:59';
      if (ta !== tb) return ta.localeCompare(tb);
      return (b.amountYi || 0) - (a.amountYi || 0);
    });
  let count3 = 0;
  for (const s of elasticList) {
    if (count3 >= DYNAMIC_CORE_LIMITS.elastic20cm) break;
    if (tryPick(s, 'elastic_20cm', '20cm/30cm弹性前排', `高弹性涨停(+${s.pct ?? 20}%)`)) {
      count3 += 1;
    }
  }

  // 4) 昨日高标断板 / 当日跌停或重挫高成交负反馈核心前 5 只
  const negCandidates = [];
  for (const bh of Array.isArray(prevPoolContinuation?.brokenHighBoards) ? prevPoolContinuation.brokenHighBoards : []) {
    negCandidates.push({
      code: bh.code,
      name: bh.name,
      prevBoard: toNum(bh.prevBoard) || 2,
      pct: toNum(bh.todayPct),
      amountYi: toNum(bh.amountYi),
      industryRaw: bh.industry || '未分类',
      priority: 300 + (toNum(bh.prevBoard) || 0) * 20 - (toNum(bh.todayPct) || 0),
      reason: `昨日${bh.prevBoard || 2}板断板(${bh.todayPct != null ? `${bh.todayPct}%` : '断板'})`,
    });
  }
  for (const dt of Array.isArray(limitPools?.dtStocks) ? limitPools.dtStocks : []) {
    negCandidates.push({
      code: dt.code,
      name: dt.name,
      pct: toNum(dt.pct) ?? -10,
      amountYi: toNum(dt.amountYi) ?? 0,
      industryRaw: dt.industryRaw || dt.industry || '未分类',
      isDt: true,
      priority: 200 + Math.min(80, (toNum(dt.amountYi) || 0) * 3) + (toNum(dt.days) || 1) * 5,
      reason: `当日跌停高成交(${dt.amountYi ?? '?'}亿)`,
    });
  }
  for (const zb of Array.isArray(limitPools?.zbSample) ? limitPools.zbSample : []) {
    const pct = toNum(zb.pct);
    const amt = toNum(zb.amountYi) || 0;
    if ((pct != null && pct <= -1.5) || (amt >= 15 && pct != null && pct <= 0)) {
      negCandidates.push({
        code: zb.code,
        name: zb.name,
        pct,
        amountYi: amt,
        industryRaw: zb.industryRaw || zb.industry || '未分类',
        isZb: true,
        openCount: toNum(zb.openCount),
        firstSealTime: zb.firstSealTime,
        priority: 150 + Math.min(60, amt * 2) - (pct || 0) * 3,
        reason: `高成交炸板翻绿(${amt}亿/${pct}%)`,
      });
    }
  }
  for (const ws of Array.isArray(watchStocks) ? watchStocks : []) {
    const pct = toNum(ws?.dailyAuth?.pct ?? ws?.pct);
    const amt = toNum(ws?.dailyAuth?.amountYi ?? ws?.amountYi) || 0;
    if (pct != null && pct <= -8) {
      negCandidates.push({
        code: ws.code,
        name: ws.name,
        pct,
        amountYi: amt,
        industryRaw: ws.industryRaw || ws.industry || '未分类',
        priority: 180 + Math.min(70, amt * 0.4) - pct * 2,
        reason: `高成交重挫(${amt}亿/${pct}%)`,
      });
    }
  }
  if (trendHighBoardsSummary?.available && Array.isArray(trendHighBoardsSummary?.bucketB)) {
    for (const raw of trendHighBoardsSummary.bucketB) {
      const m = String(raw || '').match(/^([^(（]+)[(（](\d{6})/);
      if (m) {
        negCandidates.push({
          code: m[2],
          name: m[1].trim(),
          priority: 120,
          reason: '前期趋势高标分歧',
        });
      }
    }
  }

  negCandidates.sort((a, b) => (b.priority || 0) - (a.priority || 0));
  let count4 = 0;
  for (const s of negCandidates) {
    if (count4 >= DYNAMIC_CORE_LIMITS.negativeFeedback) break;
    if (tryPick(s, 'negative_feedback', '高位断板/负反馈核心', s.reason)) {
      count4 += 1;
    }
  }

  return {
    candidates: selected,
    counts: {
      total: selected.length,
      highestBoard: count1,
      capacityLeader: count2,
      elastic20cm: count3,
      negativeFeedback: count4,
      maxAllowed: cap,
    },
  };
}

// ============================================================================
// 5. 五级角色状态机 + 盘中三阶段跃迁（实/推）+ 跨股虚线接力（relays）
// ============================================================================

function getSparklinePctAt(intraday, targetMin, targetMax) {
  const spark = Array.isArray(intraday?.sparkline) ? intraday.sparkline : [];
  if (!spark.length) return null;
  const inRange = spark.filter((pt) => pt?.t && pt.t >= targetMin && pt.t <= targetMax && toNum(pt.p) != null);
  if (!inRange.length) return null;
  return {
    first: toNum(inRange[0].p),
    last: toNum(inRange[inRange.length - 1].p),
    max: Math.max(...inRange.map((x) => toNum(x.p))),
    min: Math.min(...inRange.map((x) => toNum(x.p))),
  };
}

function classifyClosingRole(stock, context = {}) {
  const maxBoard = Math.max(1, toNum(context.maxBoardInMarket) || 1);
  const amtP80 = toNum(context.ztAmtP80) || 12;
  const pct = toNum(stock.pct) ?? 0;
  const lbc = toNum(stock.lbc) || 0;
  const prevBoard = toNum(stock.prevBoard) || 0;
  const openCount = toNum(stock.openCount) || 0;
  const amt = toNum(stock.amountYi) || 0;
  const fbt = normalizeTimeHHMMSS(stock.firstSealTime);
  const is20 = is20cmOr30cmCode(stock.code) || pct >= 18.5;

  // C 掉队风险：跌停、深跌 <= -5%、炸板翻绿、昨高标断板大跌
  if (stock.isDt || pct <= -5 || (stock.isZb && pct <= 0) || (prevBoard >= 2 && pct <= -3)) {
    return 'C';
  }

  // S 定价锚：全市场最高连板（>=3板且非极端烂板）或 2板+早盘一字且为全市场空间锚
  if (stock.isZt) {
    if (lbc >= 3 && lbc >= maxBoard && openCount <= 1) return 'S';
    if (lbc >= 3 && lbc >= maxBoard && fbt && fbt <= '09:30:00' && openCount <= 2) return 'S';
    if (lbc >= 2 && lbc >= maxBoard && maxBoard <= 2 && fbt && fbt <= '09:35:00' && openCount === 0) return 'S';

    // A1 主攻：20cm/30cm弹性涨停、高成交容量涨停、早盘干净连板、或全市场最高连板烂板回封
    if (is20 && (lbc >= 2 || amt >= 8 || (fbt && fbt <= '10:30:00'))) return 'A1';
    if (amt >= Math.max(12, amtP80)) return 'A1';
    if (lbc >= 3) return 'A1';
    if (lbc >= 2 && openCount <= 1 && (!fbt || fbt <= '10:30:00')) return 'A1';

    // A2 分支或容量核心：其余干净首板/连板烂板/午后回封板
    if (lbc >= 2 || amt >= 5 || !fbt || fbt < '14:00:00') return 'A2';

    // B 套利观察：尾盘偷袭小成交首板
    return 'B';
  }

  // 炸板但收盘仍红盘强势 -> B 套利观察（或高成交强承接）
  if (stock.isZb && pct > 0) {
    return pct >= 5 && amt >= 15 ? 'A2' : 'B';
  }

  // 非涨停容量防御/趋势中军
  if (pct >= 1.5 && amt >= 40) return 'A2';
  if (prevBoard >= 3 && pct > -3 && amt >= 15) return 'A2';
  if (pct >= 3 && amt >= 10) return 'A2';
  if (pct > -3) return 'B';
  return 'C';
}

function classifyStockRolePath(stock, context = {}) {
  const hasReal1m = Boolean(stock?.intraday?.available && (toNum(stock?.intraday?.barCount) || 0) >= 30);
  const badge = hasReal1m ? '实' : '推';
  const inferred = !hasReal1m;

  const pct = toNum(stock.pct ?? stock.dailyAuth?.pct);
  const openPct = toNum(stock.openPct ?? stock.intraday?.openPct);
  const lbc = toNum(stock.lbc) || 0;
  const prevBoard = toNum(stock.prevBoard) || 0;
  const openCount = toNum(stock.openCount) || 0;
  const amt = toNum(stock.amountYi ?? stock.dailyAuth?.amountYi) || 0;
  const fbt = normalizeTimeHHMMSS(stock.firstSealTime);
  const lbt = normalizeTimeHHMMSS(stock.lastSealTime);
  const limitThresh = is20cmOr30cmCode(stock.code) ? 18.5 : 9.4;

  const closeRole = classifyClosingRole(stock, context);

  // Stage 1: 早盘 (09:25 - 10:00)
  let openRole = closeRole;
  let openNote = '';
  let openStagePct = openPct;
  if (hasReal1m) {
    const segOpen = stock.intraday?.segments?.open30m;
    const spOpen = getSparklinePctAt(stock.intraday, '09:30', '10:00');
    const endOpenPct = toNum(segOpen?.endPct) ?? spOpen?.last ?? openPct ?? pct;
    openStagePct = round2(endOpenPct);
    if ((fbt && fbt <= '09:35:00') || (endOpenPct != null && endOpenPct >= limitThresh)) {
      openRole = lbc >= (context.maxBoardInMarket || 3) || prevBoard >= 4 ? 'S' : 'A1';
      openNote = fbt && fbt <= '09:26:00' ? `09:25 一字高开封板` : `早盘快速封板(${endOpenPct != null ? `+${endOpenPct}%` : '涨停'})`;
    } else if (endOpenPct != null && endOpenPct >= 4) {
      openRole = amt >= 15 || lbc >= 2 ? 'A1' : 'A2';
      openNote = `早盘冲高(+${endOpenPct}%)`;
    } else if (endOpenPct != null && endOpenPct <= -4) {
      openRole = 'C';
      openNote = `早盘承压杀跌(${endOpenPct}%)`;
    } else {
      openRole = prevBoard >= 4 ? 'A2' : 'B';
      openNote = `早盘震荡(${endOpenPct != null ? `${endOpenPct >= 0 ? '+' : ''}${endOpenPct}%` : '平开'})`;
    }
  } else {
    // 代理连续性推断（强制标 推）
    if (prevBoard >= 4) {
      openRole = 'S';
      openNote = `昨${prevBoard}板空间锚开盘观察(推)`;
    } else if (fbt && fbt <= '09:26:00') {
      openRole = lbc >= (context.maxBoardInMarket || 3) ? 'S' : 'A1';
      openNote = `09:25 首封抢跑(推)`;
    } else if (fbt && fbt <= '10:00:00') {
      openRole = stock.isZt ? 'A1' : 'A2';
      openNote = `${fbt.slice(0, 5)} 早盘首封(推)`;
    } else if (stock.isDt) {
      openRole = 'C';
      openNote = `早盘承压走弱(推)`;
    } else {
      openRole = 'B';
      openNote = fbt ? `早盘蓄势(首封${fbt.slice(0, 5)}·推)` : '早盘震荡观察(推)';
    }
  }

  // Stage 2: 午盘 (10:01 - 13:00)
  let middayRole = closeRole;
  let middayNote = '';
  let middayStagePct = null;
  if (hasReal1m) {
    const amClosePct = toNum(stock.intraday?.amSession?.closePct) ?? toNum(stock.intraday?.segments?.amRest?.endPct);
    const spMid = getSparklinePctAt(stock.intraday, '10:01', '13:05');
    middayStagePct = round2(amClosePct ?? spMid?.last ?? pct);
    if (middayStagePct != null && middayStagePct >= limitThresh) {
      middayRole = openRole === 'S' && openCount === 0 ? 'S' : closeRole === 'S' ? 'S' : 'A1';
      middayNote = openCount === 0 ? '午盘稳封未开板' : `午盘回封(${middayStagePct >= 0 ? '+' : ''}${middayStagePct}%)`;
    } else if (middayStagePct != null && middayStagePct >= 3) {
      middayRole = openRole === 'S' || openRole === 'A1' ? 'A2' : 'A2';
      middayNote = openCount > 0 ? `盘中炸板分歧(+${middayStagePct}%)` : `午盘维持强势(+${middayStagePct}%)`;
    } else if (middayStagePct != null && middayStagePct <= -4) {
      middayRole = 'C';
      middayNote = `午盘放量走弱(${middayStagePct}%)`;
    } else {
      middayRole = 'B';
      middayNote = `午盘回落震荡(${middayStagePct != null ? `${middayStagePct >= 0 ? '+' : ''}${middayStagePct}%` : ''})`;
    }
  } else {
    if (stock.isZt && fbt && fbt <= '11:30:00' && openCount === 0) {
      middayRole = closeRole;
      middayNote = '午盘持续封板(推)';
    } else if (stock.isZt && openCount >= 1 && lbt && lbt >= '13:00:00') {
      middayRole = closeRole === 'S' || closeRole === 'A1' ? 'A2' : 'B';
      middayNote = `盘中炸板分歧(${openCount}次开板·推)`;
    } else if (stock.isZb) {
      middayRole = pct != null && pct <= 0 ? 'C' : 'B';
      middayNote = `炸板分歧(${openCount || 1}次炸·推)`;
    } else if (stock.isDt || (pct != null && pct <= -5)) {
      middayRole = 'C';
      middayNote = '午盘下探掉队(推)';
    } else {
      middayRole = closeRole === 'A1' ? 'A2' : closeRole;
      middayNote = '午盘状态延续(推)';
    }
  }

  // Stage 3: 收盘 (13:01 - 15:00)
  const closeNote = stock.isZt
    ? `${lbc}板收盘封死${openCount > 0 ? `(${openCount}次炸回封)` : ''}${amt ? `·${amt}亿` : ''}`
    : stock.isZb
    ? `炸板未回封(${pct != null ? `${pct >= 0 ? '+' : ''}${pct}%` : ''}·${amt}亿)`
    : stock.isDt
    ? `跌停收盘(${amt}亿)`
    : `收盘 ${pct != null ? `${pct >= 0 ? '+' : ''}${pct}%` : ''}${amt ? `·${amt}亿` : ''}`;

  const prevRole = prevBoard >= 4 ? 'S' : openRole;
  const delta = (ROLE_RANK[closeRole] || 0) - (ROLE_RANK[prevRole] || 0);
  const transitionType = delta > 0 ? 'upgrade' : delta < 0 ? 'downgrade' : 'hold';

  // 下一阶段客观升/降档触发条件（严守去荐股化：只写客观盘口观测条件）
  const upgradeTrigger =
    closeRole === 'S'
      ? '次日竞价维持强势且同线二排形成换手梯队共振，继续锚定空间高度'
      : closeRole === 'A1'
      ? '次日高标断板或放量换手承接不破均价线，可接棒升档为板块空间定价锚'
      : closeRole === 'A2'
      ? '早盘主动领涨且板块涨停扩散至≥3家，可升档为同线 A1 主攻'
      : closeRole === 'B'
      ? '放量突破当日分时压力并伴随同线龙头封板确认，才观察升档至 A2'
      : '须等待放量反包站回5日线且同板块止跌企稳，方解除掉队风险';

  const downgradeTrigger =
    closeRole === 'C'
      ? '跌破前低或继续缩量阴跌，维持负面清单规避观察'
      : '次日大幅低开、放量跌破分时均价线或炸板后30分钟无力回封，即触发降档/失效';

  return {
    hasReal1m,
    evidenceMode: hasReal1m ? 'real' : 'inferred',
    badge,
    inferred,
    prevRole,
    currentRole: closeRole,
    roleLabel: ROLE_LABELS[closeRole],
    transitionType,
    stagePath: [
      { stage: 'open', role: openRole, pct: openStagePct, inferred, badge, note: openNote },
      { stage: 'midday', role: middayRole, pct: middayStagePct, inferred, badge, note: middayNote },
      { stage: 'close', role: closeRole, pct: pct != null ? round2(pct) : null, inferred, badge, note: closeNote },
    ],
    upgradeTrigger,
    downgradeTrigger,
  };
}

/**
 * 识别跨股虚线接力关系（relays）
 */
function detectCrossStockRelays(nodes, maxRelays = 6) {
  const relays = [];
  const seenPairs = new Set();
  const pushRelay = (r) => {
    if (relays.length >= maxRelays) return;
    const key = `${r.fromCode}->${r.toCode}`;
    if (r.fromCode === r.toCode || seenPairs.has(key)) return;
    seenPairs.add(key);
    relays.push(r);
  };

  // 1) 同题材内时序/角色接力（早盘定价锚/一字锚 -> 盘中/午后弹性或容量主攻；或炸板分歧 -> 同线回封）
  const byTheme = new Map();
  for (const n of nodes) {
    if (!n.theme) continue;
    if (!byTheme.has(n.theme)) byTheme.set(n.theme, []);
    byTheme.get(n.theme).push(n);
  }

  for (const [theme, list] of byTheme.entries()) {
    if (list.length < 2) continue;
    const anchors = list.filter((n) => n.currentRole === 'S' || n.stagePath?.[0]?.role === 'S' || (n.firstSealTime && n.firstSealTime <= '09:35:00'));
    const attackers = list.filter((n) => n.currentRole === 'A1' || n.currentRole === 'A2');

    for (const a of anchors) {
      const aMin = timeToMinutes(a.firstSealTime) ?? 565;
      for (const b of attackers) {
        if (a.code === b.code) continue;
        const bSealMin = timeToMinutes(b.lastSealTime || b.firstSealTime);
        const isLaterOrElastic =
          (bSealMin != null && bSealMin >= aMin + 10) ||
          (is20cmOr30cmCode(b.code) && !is20cmOr30cmCode(a.code)) ||
          (b.amountYi >= Math.max(10, (a.amountYi || 0) * 2));
        if (!isLaterOrElastic) continue;
        const inferred = Boolean(a.inferred || b.inferred);
        pushRelay({
          fromCode: a.code,
          fromName: a.name,
          fromStage: 'open',
          fromRole: a.stagePath?.[0]?.role || a.currentRole,
          toCode: b.code,
          toName: b.name,
          toStage: bSealMin != null && bSealMin >= 780 ? 'close' : 'midday',
          toRole: b.currentRole,
          theme,
          kind: is20cmOr30cmCode(b.code) ? 'elastic_relay' : 'intratheme_relay',
          label: is20cmOr30cmCode(b.code) ? '同线20cm弹性接力' : '同线换手容量接棒',
          inferred,
          badge: inferred ? '推' : '实',
        });
        break;
      }
    }
  }

  // 2) 高标断板降档 -> 新空间定价锚/午后容量主攻 跨股换棒
  const downgradedHighs = nodes.filter(
    (n) => (n.prevBoard >= 3 || n.prevRole === 'S') && (n.currentRole === 'A2' || n.currentRole === 'C')
  );
  const newLeaders = nodes.filter((n) => (n.currentRole === 'S' || n.currentRole === 'A1') && n.transitionType !== 'downgrade');
  for (const old of downgradedHighs) {
    const target =
      newLeaders.find((x) => x.theme === old.theme && x.code !== old.code) ||
      newLeaders.find((x) => x.currentRole === 'S' && x.code !== old.code) ||
      newLeaders.find((x) => x.currentRole === 'A1' && (x.amountYi || 0) >= 15 && x.code !== old.code);
    if (!target) continue;
    const inferred = Boolean(old.inferred || target.inferred);
    pushRelay({
      fromCode: old.code,
      fromName: old.name,
      fromStage: 'open',
      fromRole: old.prevRole || 'S',
      toCode: target.code,
      toName: target.name,
      toStage: 'close',
      toRole: target.currentRole,
      theme: target.theme || old.theme,
      kind: 'height_replacement',
      label: '高标断板换棒',
      inferred,
      badge: inferred ? '推' : '实',
    });
  }

  return relays;
}

// ============================================================================
// 6. 动态脉冲时间窗 + 热力矩阵（themeHeatmap）+ 主动性×厚度气泡（initiativeBubbles）
// ============================================================================

function buildDynamicPulseWindows(packet, stocks = []) {
  const shIdx = (Array.isArray(packet?.indices) ? packet.indices : []).find((x) => x.code === 'sh000001') || packet?.indices?.[0];
  const dayLowTime = shIdx?.intraday?.dayLow?.time || '';
  const maxDownTo = shIdx?.intraday?.maxDown10m?.toTime || '';
  const maxUpTo = shIdx?.intraday?.maxUp10m?.toTime || '';

  // 按当日真实封板密度确定首波截止点（09:45 vs 10:00）
  const earlySealMins = stocks
    .filter((s) => s.isZt && s.firstSealTime)
    .map((s) => timeToMinutes(s.firstSealTime))
    .filter((m) => m != null && m >= 565 && m <= 615)
    .sort((a, b) => a - b);
  const w1End = earlySealMins.length >= 4 && earlySealMins[Math.floor(earlySealMins.length * 0.7)] <= 585 ? '09:45' : '10:00';

  // 午后拐点按指数极值微调（不死板切整点）
  let pmSplit = '13:50';
  if (dayLowTime && dayLowTime >= '13:10' && dayLowTime <= '14:25') {
    pmSplit = dayLowTime;
  } else if (maxUpTo && maxUpTo >= '13:10' && maxUpTo <= '14:25') {
    pmSplit = maxUpTo;
  }

  const amDriver = maxDownTo && maxDownTo >= '10:00' && maxDownTo <= '11:30'
    ? `早盘分歧换手(${maxDownTo}波谷)`
    : '早盘分歧换手';
  const pmDriver = dayLowTime && dayLowTime >= '13:00' && dayLowTime <= '14:30'
    ? `午后探底承接(${dayLowTime}低点)`
    : '午盘回流博弈';

  return [
    { id: 'w1', label: `09:25-${w1End}`, start: '09:25', end: w1End, driver: '竞价一字与早盘首波' },
    { id: 'w2', label: `${w1End}-11:30`, start: w1End, end: '11:30', driver: amDriver },
    { id: 'w3', label: `13:00-${pmSplit}`, start: '13:00', end: pmSplit, driver: pmDriver },
    { id: 'w4', label: `${pmSplit}-15:00`, start: pmSplit, end: '15:00', driver: '尾盘确认与回封' },
  ];
}

function scoreThemeInWindow(themeStocks, win, winIndex, chainStatus) {
  const startMin = timeToMinutes(win.start) ?? 565;
  const endMin = timeToMinutes(win.end) ?? 900;

  let ztInWin = 0;
  let ztHeldByWin = 0;
  let zbInWin = 0;
  let dtCount = 0;
  let strongAmtCount = 0;
  const realPcts = [];

  for (const s of themeStocks) {
    if (s.isDt) dtCount += 1;
    const fMin = timeToMinutes(s.firstSealTime);
    const lMin = timeToMinutes(s.lastSealTime || s.firstSealTime);
    if (s.isZt) {
      if (fMin != null && fMin >= startMin && fMin <= endMin) ztInWin += 1;
      if (fMin != null && fMin <= endMin && (s.openCount === 0 || (lMin != null && lMin <= endMin))) {
        ztHeldByWin += 1;
      }
      if ((s.amountYi || 0) >= 10) strongAmtCount += 1;
    } else if (s.isZb) {
      if (fMin != null && fMin <= endMin) zbInWin += 1;
    }
    if (s.intraday?.available) {
      const sp = getSparklinePctAt(s.intraday, win.start, win.end);
      if (sp && sp.last != null) realPcts.push(sp.last);
    }
  }

  let heat = 1;
  if (chainStatus === 'collapsed_excluded' || dtCount >= 3) {
    heat = winIndex === 0 && zbInWin > 0 ? 2 : 0;
  } else if (ztHeldByWin >= 4 || (ztInWin >= 2 && ztHeldByWin >= 3)) {
    heat = 5;
  } else if (ztHeldByWin >= 2 || ztInWin >= 2 || (ztHeldByWin >= 1 && strongAmtCount >= 1)) {
    heat = 4;
  } else if (ztHeldByWin >= 1 || zbInWin >= 2) {
    heat = 3;
  } else if (realPcts.length > 0) {
    const avgPct = realPcts.reduce((a, b) => a + b, 0) / realPcts.length;
    if (avgPct >= 3) heat = 4;
    else if (avgPct >= 1) heat = 3;
    else if (avgPct >= -2) heat = 2;
    else if (avgPct >= -6) heat = 1;
    else heat = 0;
  } else if (zbInWin >= 1) {
    heat = 2;
  } else if (dtCount >= 1) {
    heat = 0;
  }

  // 主动性 (1..5) 与厚度 (solo / local / multi_tier)
  const initiative = round1(clamp(heat === 0 ? 1.0 : 1.0 + heat * 0.78 + (ztInWin > 0 ? 0.3 : 0), 1.0, 5.0));
  const activeCount = ztHeldByWin + zbInWin + realPcts.filter((p) => p >= 2).length;
  let thickness = 'solo';
  let thicknessLabel = '独核';
  let radius = 8;
  if (ztHeldByWin >= 3 || activeCount >= 5) {
    thickness = 'multi_tier';
    thicknessLabel = '多层梯队';
    radius = 17;
  } else if (ztHeldByWin >= 2 || activeCount >= 2) {
    thickness = 'local';
    thicknessLabel = '局部扩散';
    radius = 12;
  }

  return { heat, initiative, thickness, thicknessLabel, radius, activeCount };
}

function buildThemeHeatmapAndBubbles(themeSummaries, allStocks, windows, options = {}) {
  const topThemes = themeSummaries.slice(0, 8);
  const rows = [];
  const series = [];

  for (const th of topThemes) {
    const members = allStocks.filter((s) => s.theme === th.theme);
    const cells = [];
    const points = [];
    const hasAnyReal1m = members.some((m) => m.intraday?.available);

    for (let i = 0; i < windows.length; i++) {
      const w = windows[i];
      const sc = scoreThemeInWindow(members, w, i, th.chainStatus);
      cells.push(sc.heat);
      points.push({
        window: w.label,
        initiative: sc.initiative,
        thickness: sc.thickness,
        thicknessLabel: sc.thicknessLabel,
        radius: sc.radius,
        activeCount: sc.activeCount,
      });
    }

    const firstCell = cells[0] ?? 0;
    const lastCell = cells[cells.length - 1] ?? 0;
    let roleStatus = '支线';
    if (th.chainStatus === 'mainline' && th.ztCount >= 3) roleStatus = '主线';
    else if (th.chainStatus === 'collapsed_excluded' || th.dtCount >= 3 || (th.avgPct != null && th.avgPct <= -5)) roleStatus = '旧线';
    else if (th.ztCount >= 2 || (th.totalAmtYi || 0) >= 30) roleStatus = '次主线';

    let phase = '震荡';
    if (roleStatus === '旧线' || lastCell === 0) phase = '出清';
    else if (lastCell >= 4 && firstCell >= 4) phase = '发酵';
    else if (lastCell > firstCell) phase = '扩散';
    else if (lastCell < firstCell && lastCell >= 2) phase = '缩圈';
    else if (th.chainStatus === 'divergent_demoted' || th.zbCount >= 2) phase = '分化';

    rows.push({
      theme: th.theme,
      rawIndustries: th.rawIndustries,
      cells,
      statusLabel: `${roleStatus} · ${phase}`,
      roleStatus,
      phase,
      catalystTier: th.catalystTier,
      catalystLabel: th.catalystTierLabel,
      priceInLevel: th.priceInLevel,
      chainStatus: th.chainStatus,
      chainBadge: th.chainBadge,
      ztCount: th.ztCount,
      zbCount: th.zbCount,
      dtCount: th.dtCount,
      maxBoard: th.maxBoard,
      sectorPct: th.sectorPct,
      inferred: !hasAnyReal1m,
    });

    if (series.length < 6) {
      series.push({
        theme: th.theme,
        catalystTier: th.catalystTier,
        chainStatus: th.chainStatus,
        points,
      });
    }
  }

  const strongest = rows.filter((r) => r.roleStatus === '主线' || r.roleStatus === '次主线').slice(0, 2);
  const fading = rows.filter((r) => r.phase === '出清' || r.chainStatus === 'collapsed_excluded').slice(0, 2);
  const heatmapTitle =
    strongest.length > 0
      ? `${strongest.map((r) => `${r.theme}(${r.phase})`).join('与')}领衔盘面${fading.length ? `，${fading.map((r) => r.theme).join('、')}出清退潮` : ''}`
      : '盘面题材轮动分散，缺乏持续发酵主线';

  const multiTierThemes = series.filter((s) => s.points.some((p) => p.thickness === 'multi_tier')).map((s) => s.theme);
  const bubbleTitle =
    multiTierThemes.length > 0
      ? `${multiTierThemes.slice(0, 2).join('、')}形成多层梯队共振，其余方向偏独核/局部轮动`
      : '当前活跃题材以独核与局部扩散为主，多层梯队共振不足';

  return {
    themeHeatmap: {
      opinionTitle: options.heatmapTitle || heatmapTitle,
      windows,
      rows,
    },
    initiativeBubbles: {
      opinionTitle: options.bubbleTitle || bubbleTitle,
      windows: windows.map((w) => w.label),
      series,
    },
  };
}

function buildRoleSwimlane(nodes, relays, options = {}) {
  const sNodes = nodes.filter((n) => n.currentRole === 'S');
  const a1Nodes = nodes.filter((n) => n.currentRole === 'A1');
  const cNodes = nodes.filter((n) => n.currentRole === 'C');
  const isolatedAnchors = sNodes.filter((n) => n.seatIsolation === 'anchor_only');

  const parts = [];
  if (sNodes.length > 0) {
    parts.push(
      `${sNodes.slice(0, 2).map((n) => n.name).join('、')}占S定价锚${isolatedAnchors.length > 0 ? '(一字/风险隔离)' : ''}`
    );
  }
  if (a1Nodes.length > 0) {
    parts.push(`${a1Nodes.slice(0, 2).map((n) => n.name).join('、')}担当A1主攻`);
  }
  if (cNodes.length > 0) {
    parts.push(`${cNodes.slice(0, 2).map((n) => n.name).join('、')}落入C掉队风险`);
  }
  const opinionTitle = options.swimlaneTitle || (parts.length ? parts.join('，') : '核心标的生态位分布');

  return {
    opinionTitle,
    lanes: [...ROLE_LEVELS],
    laneLabels: {
      S: 'S 定价锚',
      A1: 'A1 主攻',
      A2: 'A2 分支或容量核心',
      B: 'B 套利观察',
      C: 'C 掉队风险',
    },
    stages: ['open', 'midday', 'close'],
    stageLabels: { open: '早盘', midday: '午盘', close: '收盘' },
    nodes,
    relays,
  };
}

// ============================================================================
// 7. 统一入口：三源聚类 + 链内分歧 + 状态机 + 席位隔离 + 预期计入水位
// ============================================================================

function buildSectorQuoteMapFromPacket(packet, extraSectorQuoteMap = null) {
  const map = new Map();
  const put = (name, val) => {
    const k = String(name || '').trim();
    if (!k) return;
    if (typeof val === 'number' && Number.isFinite(val)) {
      if (!map.has(k)) map.set(k, { pct: round2(val) });
    } else if (val && typeof val === 'object') {
      const pct = toNum(val.pct ?? val.sectorPct ?? val.changePct ?? val.zdf);
      if (pct != null && !map.has(k)) map.set(k, { ...val, pct: round2(pct) });
    }
  };

  if (extraSectorQuoteMap instanceof Map) {
    for (const [k, v] of extraSectorQuoteMap.entries()) put(k, v);
  } else if (extraSectorQuoteMap && typeof extraSectorQuoteMap === 'object') {
    for (const [k, v] of Object.entries(extraSectorQuoteMap)) put(k, v);
  }

  const flows = packet?.industryFlows;
  if (flows && typeof flows === 'object') {
    for (const arr of [flows.topGainers, flows.topLosers, flows.topInflow, flows.topOutflow, flows.industries, flows.sectors, flows.items]) {
      if (!Array.isArray(arr)) continue;
      for (const s of arr) {
        if (s && typeof s === 'object') {
          const up = toNum(s.upCount);
          const down = toNum(s.downCount);
          const total = up != null && down != null ? up + down : null;
          put(s.name || s.industry || s.sector, {
            pct: toNum(s.pct ?? s.sectorPct ?? s.changePct),
            redCount: up,
            totalCount: total,
          });
        }
      }
    }
  }
  return map;
}

/**
 * 合并数据包内全部股票样本（ztStocks / boardLadder / clustersGe3 / zbSample / dtStocks / watchStocks / dynamicCoreStocks / brokenHighBoards）
 */
function collectUnifiedStocksFromPacket(packet) {
  const byKey = new Map();

  const mergeStock = (raw, extra = {}) => {
    if (!raw || typeof raw !== 'object') return;
    const code = cleanCode(raw.code || raw.c || extra.code);
    const name = String(raw.name || raw.n || extra.name || '').trim();
    const key = code || (name ? `name:${name}` : '');
    if (!key) return;

    // 若已有同名但缺 code 的条目，升级为按 code 索引
    if (code && name && byKey.has(`name:${name}`) && !byKey.has(code)) {
      const legacy = byKey.get(`name:${name}`);
      byKey.delete(`name:${name}`);
      byKey.set(code, { ...legacy, code });
    }
    const existing = byKey.get(key) || {};
    const dailyAuth = raw.dailyAuth || existing.dailyAuth || null;
    const intraday =
      raw.intraday?.available
        ? raw.intraday
        : existing.intraday?.available
        ? existing.intraday
        : raw.intraday || existing.intraday || null;

    const merged = {
      ...existing,
      ...raw,
      ...extra,
      code: code || existing.code || '',
      name: name || existing.name || code,
      dailyAuth,
      intraday,
      pct: toNum(raw.pct ?? dailyAuth?.pct ?? extra.pct) ?? existing.pct ?? null,
      openPct: toNum(raw.openPct ?? intraday?.openPct ?? extra.openPct) ?? existing.openPct ?? null,
      amountYi: toNum(raw.amountYi ?? dailyAuth?.amountYi ?? extra.amountYi) ?? existing.amountYi ?? null,
      turnoverPct: toNum(raw.turnoverPct ?? dailyAuth?.turnoverPct ?? extra.turnoverPct) ?? existing.turnoverPct ?? null,
      lbc: Math.max(toNum(raw.lbc) || 0, toNum(extra.lbc) || 0, toNum(existing.lbc) || 0),
      prevBoard: Math.max(toNum(raw.prevBoard) || 0, toNum(extra.prevBoard) || 0, toNum(existing.prevBoard) || 0),
      firstSealTime: normalizeTimeHHMMSS(raw.firstSealTime || extra.firstSealTime || existing.firstSealTime),
      lastSealTime: normalizeTimeHHMMSS(raw.lastSealTime || extra.lastSealTime || existing.lastSealTime),
      openCount: toNum(raw.openCount ?? extra.openCount) ?? existing.openCount ?? null,
      boardStyle: raw.boardStyle || extra.boardStyle || existing.boardStyle || '',
      industryRaw:
        (raw.industryRaw && raw.industryRaw !== '未分类' ? raw.industryRaw : '') ||
        (existing.industryRaw && existing.industryRaw !== '未分类' ? existing.industryRaw : '') ||
        raw.hybk ||
        raw.industry ||
        extra.industryRaw ||
        existing.industryRaw ||
        '未分类',
      concepts: filterCleanConcepts([...(existing.concepts || []), ...(raw.concepts || []), ...(extra.concepts || [])]),
      isZt: Boolean(existing.isZt || raw.isZt || extra.isZt),
      isZb: Boolean(existing.isZb || raw.isZb || extra.isZb),
      isDt: Boolean(existing.isDt || raw.isDt || extra.isDt),
      isWatch: Boolean(existing.isWatch || extra.isWatch),
      isDynamicCore: Boolean(existing.isDynamicCore || extra.isDynamicCore),
    };
    byKey.set(merged.code || key, merged);
  };

  const lp = packet?.limitPools || {};
  for (const s of Array.isArray(lp.ztStocks) ? lp.ztStocks : []) mergeStock(s, { isZt: true });
  for (const tier of Array.isArray(lp.boardLadder) ? lp.boardLadder : []) {
    const b = toNum(tier?.board) || 1;
    for (const s of Array.isArray(tier?.stocks) ? tier.stocks : []) {
      mergeStock(s, { isZt: true, lbc: Math.max(b, toNum(s?.lbc) || 1) });
    }
  }
  // 兼容旧 packet（无 ztStocks 时从 clustersGe3.sampleStocks 补充 1 板代表股）
  for (const cl of Array.isArray(lp.clustersGe3) ? lp.clustersGe3 : []) {
    const rawInd = String(cl?.industryRaw || cl?.industry || '未分类').trim();
    for (const label of Array.isArray(cl?.sampleStocks) ? cl.sampleStocks : []) {
      const m = String(label || '').match(/^([^(（]+)[(（](\d+)板/);
      if (!m) continue;
      const nm = m[1].trim();
      const lb = Number(m[2]) || 1;
      const already = [...byKey.values()].find((x) => x.name === nm);
      if (!already) {
        mergeStock({ name: nm, lbc: lb, industryRaw: rawInd, isZt: true, pct: 10.0 });
      }
    }
  }
  for (const s of Array.isArray(lp.zbSample) ? lp.zbSample : []) mergeStock(s, { isZb: true });
  for (const s of Array.isArray(lp.dtStocks) ? lp.dtStocks : []) mergeStock(s, { isDt: true });
  for (const s of Array.isArray(packet?.watchStocks) ? packet.watchStocks : []) mergeStock(s, { isWatch: true });
  for (const s of Array.isArray(packet?.dynamicCoreStocks) ? packet.dynamicCoreStocks : []) mergeStock(s, { isDynamicCore: true });
  for (const bh of Array.isArray(packet?.prevPoolContinuation?.brokenHighBoards) ? packet.prevPoolContinuation.brokenHighBoards : []) {
    mergeStock(
      { code: bh.code, name: bh.name, pct: bh.todayPct, industryRaw: bh.industry || '未分类' },
      { prevBoard: toNum(bh.prevBoard) || 2 }
    );
  }

  return [...byKey.values()];
}

/**
 * 同步纯确定性主分析函数（供单测与 market-fetcher 复用）
 */
function analyzeMarketReviewRolesSync({
  packet = {},
  catalystPool = null,
  conceptMap = null,
  announcementsByCode = null,
  klinesByCode = null,
  priceInMetricsByTheme = null,
  sectorQuoteMap = null,
  semanticThemeByCode = null,
  catalystConceptMatcher = undefined,
} = {}) {
  const tradeDate = String(packet?.actualTradeDate || packet?.requestedDate || '').slice(0, 10) || '';
  const catalystIndex = extractCatalystIndex(catalystPool);
  const effectiveSectorQuotes = buildSectorQuoteMapFromPacket(packet, sectorQuoteMap);

  // 与异步入口保持一致：同步入口默认懒加载 daily-catalyst-pool.cjs 的 matchFineGrainedConcept（显式传 null 可禁用）
  let resolvedCatalystMatcher = catalystConceptMatcher;
  if (resolvedCatalystMatcher === undefined) {
    const cpMod = loadCatalystPoolModuleSafe();
    if (cpMod && typeof cpMod.matchFineGrainedConcept === 'function') {
      resolvedCatalystMatcher = cpMod.matchFineGrainedConcept;
    } else {
      resolvedCatalystMatcher = null;
    }
  }

  const rawStocks = collectUnifiedStocksFromPacket(packet);

  // 检测是否主跌/退潮环境（供 priceInMatrix gap 提示使用）
  const redRatePct = toNum(packet?.marketSummary?.breadth?.redRatePct);
  const dtCountTotal = toNum(packet?.limitPools?.dtCount) || 0;
  const isFadingMarket = Boolean((redRatePct != null && redRatePct < 25) || dtCountTotal >= 30);

  // 1) 三源概念对齐 + K线计入指标 + 看A做B物理隔离
  const enrichedStocks = rawStocks.map((s) => {
    const themeRes = resolveFineGrainedTheme(s, {
      conceptMap,
      catalystIndex,
      semanticThemeByCode,
      catalystConceptMatcher: resolvedCatalystMatcher,
    });

    const code = cleanCode(s.code);
    let klineMetrics = null;
    if (klinesByCode) {
      const kArr = klinesByCode instanceof Map ? klinesByCode.get(code) : klinesByCode[code];
      if (Array.isArray(kArr) && kArr.length >= 2) {
        klineMetrics = computePriceInMetricsFromKlines(kArr);
      }
    } else if (Array.isArray(s.dailyKlines) && s.dailyKlines.length >= 2) {
      klineMetrics = computePriceInMetricsFromKlines(s.dailyKlines);
    }

    const stockWithTheme = {
      ...s,
      code,
      theme: themeRes.theme,
      industryRaw: themeRes.industryRaw,
      concepts: themeRes.concepts,
      themeSource: themeRes.themeSource,
      catalystTier: themeRes.catalystTier,
      catalystTierLabel: themeRes.catalystTierLabel,
      catalystRefs: themeRes.catalystRefs,
      cognitionRefs: themeRes.cognitionRefs,
      priceInMetrics: klineMetrics,
      ret5dPct: s.ret5dPct ?? klineMetrics?.ret5dPct ?? null,
      ret6dPct: s.ret6dPct ?? klineMetrics?.ret6dPct ?? null,
      ret10dPct: s.ret10dPct ?? klineMetrics?.ret10dPct ?? null,
      ret20dPct: s.ret20dPct ?? klineMetrics?.ret20dPct ?? null,
      turnoverPctile60d: s.turnoverPctile60d ?? klineMetrics?.turnoverPctile60d ?? null,
    };

    const isolation = evaluateSeatIsolation(stockWithTheme, {
      announcementsByCode,
      catalystIndex,
    });

    return {
      ...stockWithTheme,
      ...isolation,
    };
  });

  // 2) 按细分题材聚合并联动 evaluateThemeChainDivergence（源 3 三通道共享口径）
  const themeBuckets = new Map();
  for (const s of enrichedStocks) {
    const th = s.theme;
    if (!themeBuckets.has(th)) {
      themeBuckets.set(th, {
        theme: th,
        rawIndustries: new Set(),
        ztStocks: [],
        zbStocks: [],
        dtStocks: [],
        allStocks: [],
        catalystTier: 'C',
        catalystRefs: new Set(),
        cognitionRefs: new Set(),
      });
    }
    const b = themeBuckets.get(th);
    if (s.industryRaw && s.industryRaw !== '未分类') b.rawIndustries.add(s.industryRaw);
    b.allStocks.push(s);
    if (s.isZt) b.ztStocks.push(s);
    if (s.isZb) b.zbStocks.push(s);
    if (s.isDt) b.dtStocks.push(s);
    if (s.catalystTier === 'A' || (s.catalystTier === 'B' && b.catalystTier === 'C')) b.catalystTier = s.catalystTier;
    for (const r of s.catalystRefs || []) b.catalystRefs.add(r);
    for (const r of s.cognitionRefs || []) b.cognitionRefs.add(r);
  }

  const divergenceInput = [];
  for (const b of themeBuckets.values()) {
    const rawInds = [...b.rawIndustries];
    const pctVals = b.allStocks.map((x) => toNum(x.pct)).filter((v) => v != null);
    const redCount = pctVals.filter((p) => p > 0).length;
    divergenceInput.push({
      key: b.theme,
      label: b.theme,
      ztCount: b.ztStocks.length,
      lianbanCount: b.ztStocks.filter((x) => (x.lbc || 0) >= 2).length,
      dtCount: b.dtStocks.length,
      redCount: pctVals.length >= 3 ? redCount : undefined,
      totalCount: pctVals.length >= 3 ? pctVals.length : undefined,
      sectorAliases: [...new Set([...getTaxonomySectorAliases(b.theme), ...rawInds])],
    });
  }

  const chainDivergence = evaluateThemeChainDivergence(divergenceInput, effectiveSectorQuotes);

  // 3) 组装每条题材汇总 + 预期计入水位矩阵（priceInMatrix）
  const themeSummaries = [];
  const priceInMatrix = [];

  for (const b of themeBuckets.values()) {
    const divRec = chainDivergence.byTheme[b.theme] || {
      chainStatus: 'non_mainline',
      chainBadge: '非主线',
      chainNote: '',
      sectorPct: null,
      hardExcluded: false,
      demoted: false,
    };

    const avgOf = (getter) => {
      const arr = b.allStocks.map(getter).filter((v) => v != null);
      return arr.length ? round2(arr.reduce((x, y) => x + y, 0) / arr.length) : null;
    };

    const injectedMetrics =
      priceInMetricsByTheme instanceof Map
        ? priceInMetricsByTheme.get(b.theme)
        : priceInMetricsByTheme && typeof priceInMetricsByTheme === 'object'
        ? priceInMetricsByTheme[b.theme]
        : null;

    const maxBoard = b.ztStocks.reduce((m, x) => Math.max(m, x.lbc || 0), 0);
    const totalAmtYi = round2(b.allStocks.reduce((sum, x) => sum + (toNum(x.amountYi) || 0), 0));
    const avgPct = avgOf((x) => toNum(x.pct));

    const priceIn = computePriceInLevel({
      ret5dPct: injectedMetrics?.ret5dPct ?? avgOf((x) => toNum(x.ret5dPct)),
      ret10dPct: injectedMetrics?.ret10dPct ?? avgOf((x) => toNum(x.ret10dPct)),
      ret20dPct: injectedMetrics?.ret20dPct ?? avgOf((x) => toNum(x.ret20dPct)),
      turnoverPctile60d: injectedMetrics?.turnoverPctile60d ?? avgOf((x) => toNum(x.turnoverPctile60d)),
      avgTurnoverPct: injectedMetrics?.avgTurnoverPct ?? avgOf((x) => toNum(x.turnoverPct)),
      maxBoard,
      todayPct: divRec.sectorPct ?? avgPct,
      catalystTier: b.catalystTier,
      isFadingMarket,
      dataSource: injectedMetrics?.dataSource || (avgOf((x) => toNum(x.ret5dPct)) != null ? 'local_klines' : 'packet_proxy'),
    });

    const summary = {
      theme: b.theme,
      industry: b.theme,
      rawIndustries: [...b.rawIndustries],
      ztCount: b.ztStocks.length,
      zbCount: b.zbStocks.length,
      dtCount: b.dtStocks.length,
      lianbanCount: b.ztStocks.filter((x) => (x.lbc || 0) >= 2).length,
      maxBoard,
      totalAmtYi,
      avgPct,
      sectorPct: divRec.sectorPct,
      chainStatus: divRec.chainStatus,
      chainBadge: divRec.chainBadge,
      chainNote: divRec.chainNote,
      hardExcluded: divRec.hardExcluded,
      demoted: divRec.demoted,
      catalystTier: b.catalystTier,
      catalystTierLabel: tierToLabel(b.catalystTier),
      catalystRefs: [...b.catalystRefs].slice(0, 6),
      cognitionRefs: [...b.cognitionRefs].slice(0, 4),
      priceInLevel: priceIn.level,
      priceInScore: priceIn.priceInScore,
      priceInGap: priceIn.gap,
      lianbanStocks: b.ztStocks
        .filter((x) => (x.lbc || 0) >= 2)
        .sort((a, c) => (c.lbc || 0) - (a.lbc || 0))
        .map((x) => `${x.name}(${x.lbc}板/${x.boardStyle || '换手板'})`),
      sampleStocks: b.ztStocks
        .sort((a, c) => (c.lbc || 0) - (a.lbc || 0) || (c.amountYi || 0) - (a.amountYi || 0))
        .slice(0, 6)
        .map((x) => `${x.name}(${x.lbc || 1}板)`),
      memberCodes: b.allStocks.map((x) => x.code).filter(Boolean),
    };
    themeSummaries.push(summary);

    priceInMatrix.push({
      theme: b.theme,
      tier: b.catalystTier,
      tierLabel: tierToLabel(b.catalystTier),
      level: priceIn.level,
      priceInLevel: priceIn.level,
      priceInScore: priceIn.priceInScore,
      ret5dPct: priceIn.ret5dPct,
      ret10dPct: priceIn.ret10dPct,
      ret20dPct: priceIn.ret20dPct,
      turnoverPctile60d: priceIn.turnoverPctile60d,
      dataSource: priceIn.dataSource,
      isProxy: priceIn.isProxy,
      chainStatus: divRec.chainStatus,
      gap: priceIn.gap,
      evidenceRefs: summary.catalystRefs,
      cognitionRefs: summary.cognitionRefs,
    });
  }

  themeSummaries.sort((a, b) => {
    const scoreOf = (x) => x.ztCount * 10 + x.maxBoard * 4 + x.zbCount * 2 + Math.min(20, (x.totalAmtYi || 0) / 10) - x.dtCount * 1.5;
    return scoreOf(b) - scoreOf(a);
  });
  priceInMatrix.sort((a, b) => {
    const idxA = themeSummaries.findIndex((t) => t.theme === a.theme);
    const idxB = themeSummaries.findIndex((t) => t.theme === b.theme);
    return idxA - idxB;
  });

  // 4) 五级角色状态机（筛选最具代表性的核心股，按角色/1m/连板/成交额排序，最多 18 只供泳道渲染）
  const ztAmts = enrichedStocks
    .filter((s) => s.isZt && toNum(s.amountYi) != null)
    .map((s) => toNum(s.amountYi))
    .sort((a, b) => a - b);
  const ztAmtP80 = ztAmts.length > 0 ? ztAmts[Math.floor(ztAmts.length * 0.8)] : 12;
  const maxBoardInMarket = Math.max(
    toNum(packet?.limitPools?.maxBoard) || 0,
    enrichedStocks.reduce((m, s) => Math.max(m, s.lbc || 0), 0),
    1
  );

  const roleContext = { maxBoardInMarket, ztAmtP80 };
  const allRoleNodes = enrichedStocks.map((s) => {
    const pathRes = classifyStockRolePath(s, roleContext);
    return {
      code: s.code,
      name: s.name,
      theme: s.theme,
      industryRaw: s.industryRaw,
      concepts: s.concepts,
      themeSource: s.themeSource,
      catalystTier: s.catalystTier,
      catalystRefs: s.catalystRefs,
      cognitionRefs: s.cognitionRefs,
      lbc: s.lbc || 0,
      prevBoard: s.prevBoard || 0,
      pct: s.pct,
      amountYi: s.amountYi,
      turnoverPct: s.turnoverPct,
      firstSealTime: s.firstSealTime,
      lastSealTime: s.lastSealTime,
      openCount: s.openCount,
      boardStyle: s.boardStyle,
      isZt: s.isZt,
      isZb: s.isZb,
      isDt: s.isDt,
      ...pathRes,
      seatIsolation: s.seatIsolation,
      seatIsolationLabel: s.seatIsolationLabel,
      anchorOnly: s.anchorOnly,
      isolationReasons: s.isolationReasons,
      isolationReasonTexts: s.isolationReasonTexts,
      riskAlerts: s.riskAlerts,
    };
  });

  // 精选泳道展示节点（覆盖 S / A1 / A2 / B / C 五档，优先含真实 1m 与高关注核心股）
  const swimlaneCandidates = [...allRoleNodes]
    .sort((a, b) => {
      const prio = (n) =>
        (n.hasReal1m ? 30 : 0) +
        (n.currentRole === 'S' ? 40 : n.currentRole === 'A1' ? 32 : n.currentRole === 'A2' ? 20 : n.currentRole === 'C' ? 18 : 10) +
        (n.lbc || 0) * 6 +
        Math.min(25, (n.amountYi || 0) * 0.5) +
        (n.anchorOnly ? 8 : 0);
      return prio(b) - prio(a);
    })
    .slice(0, 18);

  const relays = detectCrossStockRelays(swimlaneCandidates, 6);
  const roleSwimlane = buildRoleSwimlane(swimlaneCandidates, relays);

  // 5) 物理隔离清单（确保 anchorOnlyStocks ∩ tradableCandidates === ∅）
  const anchorOnlyStocks = allRoleNodes
    .filter((n) => n.seatIsolation === SEAT_ISOLATION_STATUS.ANCHOR_ONLY)
    .sort((a, b) => (b.lbc || 0) - (a.lbc || 0) || (b.amountYi || 0) - (a.amountYi || 0))
    .map((n) => ({
      code: n.code,
      name: n.name,
      theme: n.theme,
      industryRaw: n.industryRaw,
      role: n.currentRole,
      roleLabel: n.roleLabel,
      lbc: n.lbc,
      pct: n.pct,
      amountYi: n.amountYi,
      turnoverPct: n.turnoverPct,
      boardStyle: n.boardStyle,
      seatIsolation: SEAT_ISOLATION_STATUS.ANCHOR_ONLY,
      seatIsolationLabel: ANCHOR_ONLY_LABEL,
      isolationReasons: n.isolationReasons,
      isolationReasonTexts: n.isolationReasonTexts,
      riskAlerts: n.riskAlerts,
    }));

  const anchorCodeSet = new Set(anchorOnlyStocks.map((x) => x.code || x.name));
  const tradableCandidates = allRoleNodes
    .filter(
      (n) =>
        n.seatIsolation === SEAT_ISOLATION_STATUS.TRADABLE_CANDIDATE &&
        !anchorCodeSet.has(n.code || n.name) &&
        n.currentRole !== 'C' &&
        (n.currentRole === 'S' || n.currentRole === 'A1' || n.currentRole === 'A2' || (n.currentRole === 'B' && (n.amountYi || 0) >= 8))
    )
    .sort((a, b) => {
      const ra = ROLE_RANK[a.currentRole] || 0;
      const rb = ROLE_RANK[b.currentRole] || 0;
      if (rb !== ra) return rb - ra;
      return (b.amountYi || 0) - (a.amountYi || 0);
    })
    .slice(0, 12)
    .map((n) => ({
      code: n.code,
      name: n.name,
      theme: n.theme,
      industryRaw: n.industryRaw,
      role: n.currentRole,
      roleLabel: n.roleLabel,
      lbc: n.lbc,
      pct: n.pct,
      amountYi: n.amountYi,
      turnoverPct: n.turnoverPct,
      hasReal1m: n.hasReal1m,
      badge: n.badge,
      catalystTier: n.catalystTier,
      catalystRefs: n.catalystRefs,
      seatIsolation: SEAT_ISOLATION_STATUS.TRADABLE_CANDIDATE,
      seatIsolationLabel: TRADABLE_CANDIDATE_LABEL,
      upgradeTrigger: n.upgradeTrigger,
      downgradeTrigger: n.downgradeTrigger,
    }));

  // 6) 动态脉冲时间窗 + 热力矩阵 + 主动性×厚度气泡折线
  const windows = buildDynamicPulseWindows(packet, enrichedStocks);
  const { themeHeatmap, initiativeBubbles } = buildThemeHeatmapAndBubbles(themeSummaries, enrichedStocks, windows);

  // 7) 细粒度 >=3 集群（替代宽泛申万二级，保留 rawIndustries）
  const fineClustersGe3 = themeSummaries
    .filter((t) => t.ztCount >= 3)
    .map((t) => ({
      industry: t.theme,
      theme: t.theme,
      rawIndustries: t.rawIndustries,
      count: t.ztCount,
      maxBoard: t.maxBoard,
      lianbanStocks: t.lianbanStocks,
      sampleStocks: t.sampleStocks,
      catalystTier: t.catalystTier,
      catalystTierLabel: t.catalystTierLabel,
      priceInLevel: t.priceInLevel,
      chainStatus: t.chainStatus,
      chainBadge: t.chainBadge,
      catalystRefs: t.catalystRefs,
      cognitionRefs: t.cognitionRefs,
    }));

  const unclassifiedRemaining = enrichedStocks.filter((s) => s.theme === '未分类' || !s.theme).length;

  return {
    version: '2.0',
    tradeDate,
    catalystAvailable: catalystIndex.available,
    themes: themeSummaries,
    fineClustersGe3,
    chainDivergence,
    roleSwimlane,
    themeHeatmap,
    initiativeBubbles,
    priceInMatrix,
    anchorOnlyStocks,
    tradableCandidates,
    stocksByCode: Object.fromEntries(
      allRoleNodes.filter((n) => n.code).map((n) => [
        n.code,
        {
          code: n.code,
          name: n.name,
          theme: n.theme,
          industryRaw: n.industryRaw,
          concepts: n.concepts,
          themeSource: n.themeSource,
          catalystTier: n.catalystTier,
          currentRole: n.currentRole,
          roleLabel: n.roleLabel,
          badge: n.badge,
          inferred: n.inferred,
          seatIsolation: n.seatIsolation,
          seatIsolationLabel: n.seatIsolationLabel,
          isolationReasons: n.isolationReasons,
        },
      ])
    ),
    stats: {
      totalEvaluatedStocks: allRoleNodes.length,
      real1mCount: allRoleNodes.filter((n) => n.hasReal1m).length,
      inferredCount: allRoleNodes.filter((n) => n.inferred).length,
      anchorOnlyCount: anchorOnlyStocks.length,
      tradableCandidateCount: tradableCandidates.length,
      themeCount: themeSummaries.length,
      clustersGe3Count: fineClustersGe3.length,
      unclassifiedRemaining,
      roleCounts: {
        S: allRoleNodes.filter((n) => n.currentRole === 'S').length,
        A1: allRoleNodes.filter((n) => n.currentRole === 'A1').length,
        A2: allRoleNodes.filter((n) => n.currentRole === 'A2').length,
        B: allRoleNodes.filter((n) => n.currentRole === 'B').length,
        C: allRoleNodes.filter((n) => n.currentRole === 'C').length,
      },
    },
  };
}

/**
 * 异步主分析入口：自动支持本地 embedTextsLocal 语义补齐 + 懒加载 daily-catalyst-pool 概念匹配器
 */
async function analyzeMarketReviewRoles(input = {}) {
  const {
    packet = {},
    catalystPool = null,
    conceptMap = null,
    useSemanticEmbedding = true,
    preferDaemon = 'if_running',
  } = input;

  const catalystIndex = extractCatalystIndex(catalystPool);

  // 检测 daily-catalyst-pool.cjs 是否导出了细粒度概念匹配辅助函数（显式传 null 可禁用）
  let catalystConceptMatcher = input.catalystConceptMatcher;
  if (catalystConceptMatcher === undefined) {
    const cpMod = loadCatalystPoolModuleSafe();
    if (cpMod && typeof cpMod.matchFineGrainedConcept === 'function') {
      catalystConceptMatcher = cpMod.matchFineGrainedConcept;
    } else {
      catalystConceptMatcher = null;
    }
  }

  let semanticThemeByCode = input.semanticThemeByCode || null;
  if (!semanticThemeByCode && useSemanticEmbedding && catalystIndex.available) {
    const rawStocks = collectUnifiedStocksFromPacket(packet);
    const unresolved = rawStocks.filter((s) => {
      const r = resolveFineGrainedTheme(s, { conceptMap, catalystIndex, catalystConceptMatcher });
      return r.themeSource === 'industry_broad_fallback' || r.themeSource === 'unclassified_guarded';
    });
    if (unresolved.length > 0) {
      semanticThemeByCode = await computeSemanticThemeFallback(unresolved, catalystIndex, { preferDaemon });
    }
  }

  return analyzeMarketReviewRolesSync({
    ...input,
    semanticThemeByCode,
    catalystConceptMatcher,
  });
}

/**
 * 将分析结果回写至 limitPools（保留 industryRaw、补充 theme/concepts、更新 clustersGe3 为细粒度题材）
 */
function applyAlignedThemesToLimitPools(limitPools, roleSummary) {
  if (!limitPools || typeof limitPools !== 'object' || !roleSummary) return limitPools;
  const byCode = roleSummary.stocksByCode || {};

  const patchItem = (s) => {
    if (!s || typeof s !== 'object') return s;
    const code = cleanCode(s.code);
    const hit = code ? byCode[code] : null;
    const industryRaw = String(s.industryRaw || s.industry || '未分类').trim() || '未分类';
    if (!hit) {
      return { ...s, industryRaw };
    }
    return {
      ...s,
      industryRaw,
      industry: hit.theme || industryRaw,
      theme: hit.theme || industryRaw,
      concepts: hit.concepts || s.concepts || [],
      themeSource: hit.themeSource,
      catalystTier: hit.catalystTier,
      role: hit.currentRole,
      seatIsolation: hit.seatIsolation,
    };
  };

  if (Array.isArray(limitPools.ztStocks)) {
    limitPools.ztStocks = limitPools.ztStocks.map(patchItem);
  }
  if (Array.isArray(limitPools.boardLadder)) {
    limitPools.boardLadder = limitPools.boardLadder.map((tier) => ({
      ...tier,
      stocks: Array.isArray(tier.stocks) ? tier.stocks.map(patchItem) : [],
    }));
  }
  if (Array.isArray(limitPools.topLeaders)) {
    limitPools.topLeaders = limitPools.topLeaders.map(patchItem);
  }
  if (Array.isArray(limitPools.dtStocks)) {
    limitPools.dtStocks = limitPools.dtStocks.map(patchItem);
  }
  if (Array.isArray(limitPools.zbSample)) {
    limitPools.zbSample = limitPools.zbSample.map(patchItem);
  }

  // 保留原始宽泛 clustersGe3Raw，同时将 clustersGe3 升级为细粒度题材集群（若存在）
  if (!Array.isArray(limitPools.clustersGe3Raw) && Array.isArray(limitPools.clustersGe3)) {
    limitPools.clustersGe3Raw = limitPools.clustersGe3;
  }
  if (Array.isArray(roleSummary.fineClustersGe3) && roleSummary.fineClustersGe3.length > 0) {
    limitPools.clustersGe3 = roleSummary.fineClustersGe3;
  }
  limitPools.themeAligned = true;
  return limitPools;
}

module.exports = {
  ROLE_LEVELS,
  ROLE_LABELS,
  ROLE_RANK,
  PRICE_IN_LEVELS,
  SEAT_ISOLATION_STATUS,
  ANCHOR_ONLY_LABEL,
  TRADABLE_CANDIDATE_LABEL,
  DYNAMIC_CORE_LIMITS,
  HARD_VETO_CATALYST_RISK_RE,
  NON_THEME_CONCEPT_RE,
  CLARIFICATION_LOW_REVENUE_RISK_RE,
  ANOMALY_RISK_NOTICE_RE,
  FINE_THEME_TAXONOMY,
  isBroadOrUnclassifiedIndustry,
  filterCleanConcepts,
  matchTaxonomyFromText,
  extractCatalystIndex,
  resolveFineGrainedTheme,
  computeSemanticThemeFallback,
  evaluateSeatIsolation,
  computePriceInMetricsFromKlines,
  computePriceInLevel,
  selectDynamicCoreStockCandidates,
  classifyClosingRole,
  classifyStockRolePath,
  detectCrossStockRelays,
  buildDynamicPulseWindows,
  buildThemeHeatmapAndBubbles,
  buildRoleSwimlane,
  analyzeMarketReviewRolesSync,
  analyzeMarketReviewRoles,
  applyAlignedThemesToLimitPools,
};
