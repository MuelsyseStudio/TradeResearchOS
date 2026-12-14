'use strict';

/**
 * 全天候 19:30 日切催化证据池引擎（Wave 1 · P0-1 · server/daily-catalyst-pool.cjs）
 *
 * 核心能力：
 * 1. 严格定义交易日 T 的催化窗口为 (T-1 19:30:00+08:00, T 19:30:00+08:00]，切分为三时段：
 *    - pre_market  : (T-1 19:30, T 09:15)
 *    - intraday    : [T 09:15,   T 15:00]
 *    - post_market : (T 15:00,   T 19:30]
 * 2. 两阶段时序运行模式：
 *    - post_close_preliminary（15:30–20:00 初版）：T-1 19:30+ 归档 + 当日公开电报/公告/收件箱，标明 zsxqTodayPending: true
 *    - evening_complete（20:00+ 完整版）：纳入 T 日知识星球投研归档（每日投研总结报告 + 帖子全文归档），支持一键增量刷新
 * 3. 严格 PIT 防前视门禁（availableAt <= cutoff），零跨日/未来条目泄漏并输出 pitAudit。
 * 4. 优先调用本地 bge-m3 语义嵌入（embedTextsLocal）聚簇去重，不可用时自动降级关键词/Jaccard 聚簇。
 * 5. 对照《行业前沿认知库》存量卡（C:xxx）执行 A / B / C 三级证据定性，落盘 market_packets/YYYY-MM-DD_catalyst_pool.json。
 * 6. 导出细粒度概念匹配辅助函数（matchFineGrainedConcept / classifyThemeEvidenceTier / buildCatalystPoolSummary）供 P1 复用。
 * 7. 当 isResearchInstaller() 为真时，彻底隔离且绝不暴露本机私人知识星球目录路径。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PATHS } = require('./app-paths.cjs');
const { classify, positiveEvidenceSpan } = require('./kb/kb-evidence.cjs');
const { isUsableCard, cardKnownAt } = require('./kb/kb-replay.cjs');
const { parseTargetId } = require('./kb/kb-candidate.cjs');
const { resolveReplayDates } = require('./replay-time.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { embedTextsLocal, decodeEmbedResult } = require('./kb/kb-retriever.cjs');
const contradictionAuditMod = require('./contradiction-audit-engine.cjs');
const { getPreviousTradingDay } = require('./equity-session-calendar.cjs');
function buildWordBoundaryStRiskRegex(baseRe) {
  const fallbackSrc =
    '减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|(?<![A-Za-z])\\*?ST(?![A-Za-z])|终止重组|重大诉讼';
  const rawSrc = baseRe instanceof RegExp ? baseRe.source : fallbackSrc;
  const patchedSrc = rawSrc.replace(/(^|\|)ST(\||$)/g, '$1(?<![A-Za-z])\\*?ST(?![A-Za-z])$2');
  const flags = baseRe instanceof RegExp ? baseRe.flags : '';
  return new RegExp(patchedSrc, flags);
}
const HARD_VETO_CATALYST_RISK_RE = buildWordBoundaryStRiskRegex(contradictionAuditMod.HARD_VETO_CATALYST_RISK_RE);
const { publishEvent } = require('./event-bus.cjs');
const {
  isResearchInstallerMode,
  isPrivateZsxqFolderEntry,
  detectLocalZsxqArchiveDir,
  parseZsxqArchiveDirectory,
  loadIntelConfig,
  fetchPublicFeeds,
  readIntelNewsItems,
} = require('./intel-hub.cjs');

const SCHEMA_VERSION = '1.2';

const SUPPLEMENTAL_RISK_RE =
  /营收占比极小|收入占比(?:极小|较小|不足|低于)|收入(?:仅|约)?(?:数)?百万|尚未形成(?:规模)?收入|不涉及(?:相关)?业务|无实质性|异常波动.*风险提示|股票交易异常波动|风险提示公告|控股股东.*减持|实控人.*减持|董监高.*减持|拟减持/;

const FINE_CONCEPT_RULES = Object.freeze([
  {
    id: 'pqc_quantum_security',
    concept: '后量子密码/量子网安',
    aliases: ['量子网安', '后量子密码', 'PQC', '量子安全', '量子计算', '量子科技', '网络安全', '密码安全', '抗量子'],
    keywords: [
      '后量子', 'pqc', '抗量子', '量子密码', '量子加密', '量子安全', '量子通信', '量子计算',
      'qkd', '格密码', '椭圆曲线', 'secp256k1', 'nist', '密码迁移', '防量子', '量子纠错',
      'groq 3 lpx', 'ml-kem', 'ml-dsa', '网安', '网络安全', 'ai安全', 'ai攻防', '漏洞利用',
    ],
    stocks: [
      { code: '603232', name: '格尔软件' },
      { code: '688489', name: '三未信安' },
      { code: '000555', name: '神州信息' },
      { code: '002268', name: '电科网安' },
      { code: '003029', name: '吉大正元' },
      { code: '300579', name: '数字认证' },
      { code: '688027', name: '国盾量子' },
      { code: '688262', name: '国芯科技' },
      { code: '300077', name: '国民技术' },
      { code: '600571', name: '信雅达' },
      { code: '688201', name: '信安世纪' },
      { code: '688081', name: '兴图新科' },
      { code: '002104', name: '恒宝股份' },
      { code: '300454', name: '深信服' },
      { code: '688561', name: '奇安信' },
      { code: '002439', name: '启明星辰' },
      { code: '300369', name: '绿盟科技' },
      { code: '688023', name: '安恒信息' },
      { code: '300017', name: '网宿科技' },
      { code: '688337', name: '普源精电' },
      { code: '300682', name: '朗新集团' },
      { code: '688709', name: '成都华微' },
    ],
  },
  {
    id: 'special_chem_soe',
    concept: '特化央企整合/民爆',
    aliases: ['特化央企', '中国特种化工', '特种化工', '民爆', '含能材料', '央企重组'],
    keywords: [
      '中国特种化工', '特种化工集团', '特化集团', '特化央企', '民爆', '火工品', '火炸药',
      '硝化棉', '含能材料', '托管划转', '兵器系', '无偿划转', '矿安78号',
    ],
    stocks: [
      { code: '002246', name: '北化股份' },
      { code: '002226', name: '江南化工' },
      { code: '002096', name: '易普力' },
      { code: '002037', name: '保利联合' },
      { code: '002683', name: '广东宏大' },
      { code: '603227', name: '雪峰科技' },
      { code: '002783', name: '凯龙股份' },
      { code: '603977', name: '国泰集团' },
      { code: '002917', name: '金奥博' },
      { code: '300836', name: '佰奥智能' },
    ],
  },
  {
    id: 'electronic_special_gas',
    concept: '电子特气/半导体材料',
    aliases: ['电子特气', '特气', '光刻胶', '氟化工', '半导体材料'],
    keywords: [
      '电子特气', '特种气体', '六氟化钨', '发泡级fep', 'fep', '光刻胶', '光掩膜', 'arf',
      '对位芳纶', '芳纶纸', '氟化工', '半导体材料', '电子级', '抛光液', 'cmp',
    ],
    stocks: [
      { code: '688146', name: '中船特气' },
      { code: '688268', name: '华特气体' },
      { code: '688548', name: '广钢气体' },
      { code: '688106', name: '金宏气体' },
      { code: '002971', name: '和远气体' },
      { code: '605020', name: '永和股份' },
      { code: '600160', name: '巨化股份' },
      { code: '002407', name: '多氟多' },
      { code: '601678', name: '滨化股份' },
      { code: '002768', name: '国恩股份' },
      { code: '688549', name: '中巨芯' },
      { code: '600378', name: '昊华科技' },
      { code: '603650', name: '彤程新材' },
      { code: '300054', name: '鼎龙股份' },
      { code: '002643', name: '万润股份' },
      { code: '688199', name: '久日新材' },
      { code: '002254', name: '泰和新材' },
      { code: '833394', name: '民士达' },
      { code: '688323', name: '瑞华泰' },
      { code: '002388', name: '新亚制程' },
    ],
  },
  {
    id: 'domestic_ai_compute',
    concept: '国产算力/昇腾链',
    aliases: ['国产算力', '华为算力', '昇腾', '国产AI芯片', '国模配国芯', '昇腾950'],
    keywords: [
      '国产算力', '昇腾', '950dt', 'deepinfer', '国模配国芯', 'minimax', 'm4',
      '华为算力', '平头哥', '真武m890', '国产芯片', '国产ai芯片', '自主可控算力',
      '超节点', 'atlas 950', '昇腾生态', '壁仞', '寒武纪', '海光', 'deepseek',
    ],
    stocks: [
      { code: '600410', name: '华胜天成' },
      { code: '600839', name: '四川长虹' },
      { code: '000158', name: '常山北明' },
      { code: '002261', name: '拓维信息' },
      { code: '000034', name: '神州数码' },
      { code: '688256', name: '寒武纪' },
      { code: '688041', name: '海光信息' },
      { code: '603019', name: '中科曙光' },
      { code: '688629', name: '华丰科技' },
      { code: '300339', name: '润和软件' },
      { code: '301236', name: '软通动力' },
      { code: '603881', name: '数据港' },
      { code: '300657', name: '弘信电子' },
      { code: '688519', name: '南亚新材' },
      { code: '300602', name: '飞荣达' },
      { code: '002947', name: '恒铭达' },
      { code: '603353', name: '和顺石油' },
      { code: '600198', name: '大唐电信' },
    ],
  },
  {
    id: 'lithography_semi_equip',
    concept: '光刻机/半导体设备',
    aliases: ['光刻机', '半导体设备', '先进封装', '国产替代设备', 'MATCH法案'],
    keywords: [
      '光刻机', 'match法案', 'duv', 'euv', 'arfi', 'wfe', '晶圆厂设备', 'mfc',
      '射频电源', '真空泵', 'gas box', '半导体设备', '离子注入', '先进封装', 'cowos',
      'hbm', '混合键合', '盛合晶微', '玻璃载板', '电镀', '沉铜',
    ],
    stocks: [
      { code: '002371', name: '北方华创' },
      { code: '688012', name: '中微公司' },
      { code: '688072', name: '拓荆科技' },
      { code: '688120', name: '华海清科' },
      { code: '688502', name: '茂莱光学' },
      { code: '301209', name: '联合化学' },
      { code: '600895', name: '张江高科' },
      { code: '688596', name: '正帆科技' },
      { code: '688082', name: '盛美上海' },
      { code: '300666', name: '江丰电子' },
      { code: '688652', name: '京仪装备' },
      { code: '603283', name: '赛腾股份' },
      { code: '688630', name: '芯碁微装' },
      { code: '600584', name: '长电科技' },
      { code: '002156', name: '通富微电' },
      { code: '688372', name: '伟测科技' },
      { code: '688603', name: '天承科技' },
      { code: '301307', name: '美利信' },
      { code: '002026', name: '山东威达' },
      { code: '300820', name: '英杰电气' },
      { code: '300554', name: '三超新材' },
      { code: '835438', name: '戈碧迦' },
    ],
  },
  {
    id: 'overseas_ai_optical_pcb',
    concept: '海外AI算力/光模块PCB',
    aliases: ['光模块', 'CPO', '海外算力', 'PCB', '英伟达链', 'AI服务器'],
    keywords: [
      '光模块', 'cpo', '800g', '1.6t', '3.2t', 'shuffle box', '英伟达', 'nvda',
      'gb200', 'gb300', 'blackwell', 'vera rubin', 'trainium', 'pcb', 'ccl', '覆铜板',
      '高速铜缆', 'openai', 'anthropic', '黄仁勋', '光芯片', 'lumentum', 'mrvl',
    ],
    stocks: [
      { code: '300308', name: '中际旭创' },
      { code: '300502', name: '新易盛' },
      { code: '300394', name: '天孚通信' },
      { code: '603083', name: '剑桥科技' },
      { code: '300570', name: '太辰光' },
      { code: '688498', name: '源杰科技' },
      { code: '300548', name: '长芯博创' },
      { code: '688025', name: '杰普特' },
      { code: '300476', name: '胜宏科技' },
      { code: '002463', name: '沪电股份' },
      { code: '002384', name: '东山精密' },
      { code: '600601', name: '方正科技' },
      { code: '600183', name: '生益科技' },
      { code: '002975', name: '博杰股份' },
      { code: '601138', name: '工业富联' },
      { code: '002179', name: '中航光电' },
      { code: '688048', name: '长光华芯' },
    ],
  },
  {
    id: 'ai_power_sofc_storage',
    concept: 'AI电力/SOFC与储能',
    aliases: ['SOFC', 'AI电力', 'AIDC电力', '电网设备', '储能', 'BAAJA法案'],
    keywords: [
      'baaja', 'sofc', '固体氧化物燃料电池', 'bloom energy', 'aidc电力', '数据中心电力',
      '表后发电', '燃气轮机', '航改燃机', '特高压', '电网设备', '变压器', '金属连接体',
      '隔膜片', '大储', '容量电价', '冷水机组', '储能',
    ],
    stocks: [
      { code: '600641', name: '先导基电' },
      { code: '300408', name: '三环集团' },
      { code: '300943', name: '春晖智控' },
      { code: '603067', name: '振华股份' },
      { code: '002028', name: '思源电气' },
      { code: '688676', name: '金盘科技' },
      { code: '301291', name: '明阳电气' },
      { code: '688411', name: '海博思创' },
      { code: '300274', name: '阳光电源' },
      { code: '300750', name: '宁德时代' },
      { code: '300827', name: '上能电气' },
    ],
  },
  {
    id: 'humanoid_physical_ai',
    concept: '人形机器人/物理AI',
    aliases: ['人形机器人', '物理AI', '具身智能', '特斯拉机器人', '灵巧手'],
    keywords: [
      '人形机器人', 'optimus', '物理ai', '具身智能', '具身数据', '灵巧手', '谐波减速器',
      '行星滚柱丝杠', '滚柱丝杠', '电子皮肤', 'fsd', 'cybercab', 'robotaxi', 'gr00t',
      '特斯拉股东大会', '宇树',
    ],
    stocks: [
      { code: '601100', name: '恒立液压' },
      { code: '603009', name: '北特科技' },
      { code: '002472', name: '双环传动' },
      { code: '002050', name: '三花智控' },
      { code: '601689', name: '拓普集团' },
      { code: '603667', name: '五洲新春' },
      { code: '300969', name: '恒帅股份' },
      { code: '605488', name: '福莱新材' },
      { code: '301550', name: '斯菱智驱' },
      { code: '603119', name: '浙江荣泰' },
      { code: '603270', name: '金帝股份' },
      { code: '300984', name: '金沃股份' },
      { code: '300031', name: '宝通科技' },
      { code: '301313', name: '凡拓数创' },
      { code: '603466', name: '风语筑' },
      { code: '300440', name: '运达科技' },
      { code: '600699', name: '均胜电子' },
      { code: '688322', name: '奥比中光' },
      { code: '688017', name: '绿的谐波' },
    ],
  },
  {
    id: 'nuclear_fusion',
    concept: '可控核聚变',
    aliases: ['核聚变', '可控核聚变'],
    keywords: ['核聚变', '可控核聚变', 'cuplasma', '托卡马克', '超导磁体', '等离子体', '聚变'],
    stocks: [
      { code: '603169', name: '兰石重装' },
      { code: '871396', name: '常辅股份' },
      { code: '688776', name: '国光电气' },
      { code: '688122', name: '西部超导' },
      { code: '603011', name: '合锻智能' },
      { code: '430300', name: '辰光医疗' },
      { code: '600105', name: '永鼎股份' },
    ],
  },
  {
    id: 'space_compute_aerospace',
    concept: '商业航天/太空算力',
    aliases: ['太空算力', '商业航天', '卫星互联网'],
    keywords: [
      '太空算力', '商业航天', '星舰', 'starlink', 'spacex', 'kyber galaxy',
      '卫星互联网', '低轨卫星', '钙钛矿入轨', 'cpi薄膜', '太空液冷', 'terafab',
    ],
    stocks: [
      { code: '002865', name: '钧达股份' },
      { code: '301252', name: '同星科技' },
      { code: '688323', name: '瑞华泰' },
      { code: '002565', name: '顺灏股份' },
      { code: '002149', name: '西部材料' },
      { code: '300136', name: '信维通信' },
      { code: '688552', name: '航天南湖' },
      { code: '688543', name: '国科军工' },
    ],
  },
  {
    id: 'diamond_thermal',
    concept: '金刚石散热',
    aliases: ['金刚石散热', '超硬材料'],
    keywords: ['金刚石散热', '单晶金刚石', 'cvd金刚石', '超硬材料', '金刚石晶圆', '热沉'],
    stocks: [
      { code: '002046', name: '国机精工' },
      { code: '688028', name: '沃尔德' },
      { code: '600172', name: '黄河旋风' },
      { code: '688485', name: '九州一轨' },
      { code: '301071', name: '力量钻石' },
    ],
  },
  {
    id: 'edge_ai_xr_media',
    concept: '端侧AI/XR与多模态应用',
    aliases: ['端侧AI', 'AI眼镜', 'XR', 'AI应用', '多模态'],
    keywords: ['pico', 'ai眼镜', 'seedance', '短剧', '端侧ai', 'micro-oled', 'pancake', '多模态', 'ai应用'],
    stocks: [
      { code: '002241', name: '歌尔股份' },
      { code: '300951', name: '博硕科技' },
      { code: '603341', name: '龙旗科技' },
      { code: '002045', name: '国光电器' },
      { code: '603893', name: '瑞芯微' },
      { code: '688111', name: '金山办公' },
      { code: '300058', name: '蓝色光标' },
      { code: '300315', name: '掌趣科技' },
      { code: '000681', name: '视觉中国' },
      { code: '300418', name: '昆仑万维' },
      { code: '300413', name: '芒果超媒' },
    ],
  },
  {
    id: 'consumer_baijiu_defense',
    concept: '消费白酒/内需防御',
    aliases: ['白酒', '消费防御', '高股息'],
    keywords: ['川酒', '消费券', '白酒', '茅台', '啤酒', '内需防御', '高股息', '红利'],
    stocks: [
      { code: '600519', name: '贵州茅台' },
      { code: '000858', name: '五粮液' },
      { code: '603919', name: '金徽酒' },
      { code: '600809', name: '山西汾酒' },
      { code: '000596', name: '古井贡酒' },
      { code: '603198', name: '迎驾贡酒' },
      { code: '601398', name: '工商银行' },
    ],
  },
  {
    id: 'agri_aquaculture_elnino',
    concept: '农业水产/厄尔尼诺',
    aliases: ['厄尔尼诺', '农业', '水产', '种业'],
    keywords: ['厄尔尼诺', '种业', '水产', '鳀鱼', '渔业', '糖业', '天然橡胶'],
    stocks: [
      { code: '600371', name: '万向德农' },
      { code: '002086', name: '东方海洋' },
      { code: '002069', name: '獐子岛' },
      { code: '000523', name: '红棉股份' },
      { code: '601118', name: '海南橡胶' },
    ],
  },
  {
    id: 'silicone_efabric_chem',
    concept: '有机硅/电子布涨价',
    aliases: ['有机硅', '电子布', '电子纱', '化工反内卷'],
    keywords: ['有机硅', '协同减排', '化工反内卷', '电子纱', '电子布', '7628', '钛白粉'],
    stocks: [
      { code: '603260', name: '合盛硅业' },
      { code: '300821', name: '东岳硅材' },
      { code: '605399', name: '晨光新材' },
      { code: '300019', name: '硅宝科技' },
      { code: '000545', name: '金浦钛业' },
      { code: '600309', name: '万华化学' },
    ],
  },
  {
    id: 'memory_mlcc_passive',
    concept: '存储芯片/MLCC',
    aliases: ['存储', 'MLCC', '被动元件'],
    keywords: ['dram', 'nand', 'ddr5', 'essd', '存储涨价', '美光', '闪迪', 'mlcc', '村田', '三星电机'],
    stocks: [
      { code: '603986', name: '兆易创新' },
      { code: '688008', name: '澜起科技' },
      { code: '301308', name: '江波龙' },
      { code: '688525', name: '佰维存储' },
      { code: '001309', name: '德明利' },
      { code: '002859', name: '洁美科技' },
      { code: '002138', name: '顺络电子' },
    ],
  },
]);

// Build reverse maps from stock code & stock name to fine-grained concept rules
const STOCK_TO_CONCEPT_MAP = new Map();
const ALL_KNOWN_STOCKS = [];
for (const rule of FINE_CONCEPT_RULES) {
  for (const st of rule.stocks) {
    ALL_KNOWN_STOCKS.push({ ...st, concept: rule.concept, ruleId: rule.id });
    if (st.code) {
      const arr = STOCK_TO_CONCEPT_MAP.get(st.code) || [];
      if (!arr.includes(rule.concept)) arr.push(rule.concept);
      STOCK_TO_CONCEPT_MAP.set(st.code, arr);
    }
    if (st.name) {
      const arr = STOCK_TO_CONCEPT_MAP.get(st.name) || [];
      if (!arr.includes(rule.concept)) arr.push(rule.concept);
      STOCK_TO_CONCEPT_MAP.set(st.name, arr);
    }
  }
}

const GENERIC_INDUSTRY_RE = /^(?:未分类|未知|其他|综合|计算机设|计算机设备|软件开发|IT服务Ⅱ?|化学制品|化学原料|通信设备|专用设备|光学光电|元件|塑料|电子|机械设备)$/i;

function todayShanghaiISO(offsetDays = 0) {
  const now = new Date(Date.now() + 8 * 3600000 + offsetDays * 86400000);
  return now.toISOString().slice(0, 10);
}

function shiftCalendarDate(dateStr, deltaDays) {
  const ms = Date.parse(`${dateStr}T12:00:00Z`);
  if (!Number.isFinite(ms)) return todayShanghaiISO(deltaDays);
  return new Date(ms + deltaDays * 86400000).toISOString().slice(0, 10);
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * 严格解析时间戳为毫秒（默认补齐 +08:00 北京时间）
 */
function parseTimestampMs(raw, fallbackDateEnd = false) {
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  const s = String(raw).trim();
  if (!s) return null;
  // Date-only YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const suffix = fallbackDateEnd ? 'T19:30:00+08:00' : 'T00:00:00+08:00';
    const ms = Date.parse(`${s}${suffix}`);
    return Number.isFinite(ms) ? ms : null;
  }
  // YYYY-MM-DD HH:MM or YYYY-MM-DD HH:MM:SS without timezone -> assume +08:00
  const m = s.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2})(?:\.(\d+))?)?(Z|[+-]\d{2}:?\d{2})?$/);
  if (m) {
    const [, dt, hm, sec = '00', frac, tz] = m;
    const normTz = tz ? (tz === 'Z' ? 'Z' : tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`) : '+08:00';
    const fracPart = frac ? `.${frac.slice(0, 3)}` : '';
    const ms = Date.parse(`${dt}T${hm}:${sec}${fracPart}${normTz}`);
    return Number.isFinite(ms) ? ms : null;
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) ? parsed : null;
}

function formatShanghaiIso(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms + 8 * 3600000);
  return d.toISOString().replace('Z', '+08:00').replace(/\.\d{3}/, '');
}

function resolvePreviousOpenTradingDate(dateStr) {
  try {
    const res = getPreviousTradingDay({ market: 'CN', date: dateStr, maxLookbackDays: 30 });
    if (res && res.ok && res.date) {
      return res.date;
    }
  } catch {
    // Fall through to weekday fallback
  }
  for (let step = 1; step <= 14; step++) {
    const cand = shiftCalendarDate(dateStr, -step);
    const ms = Date.parse(`${cand}T00:00:00Z`);
    if (!Number.isFinite(ms)) break;
    const dow = new Date(ms).getUTCDay();
    if (dow >= 1 && dow <= 5) return cand;
  }
  return shiftCalendarDate(dateStr, -1);
}

function enumerateCalendarDates(startDate, endDate, maxDays = 31) {
  if (!startDate || !endDate || startDate > endDate) {
    return endDate ? [endDate] : [];
  }
  const out = [];
  let cursor = startDate;
  for (let i = 0; i < maxDays; i++) {
    out.push(cursor);
    if (cursor >= endDate) break;
    const next = shiftCalendarDate(cursor, 1);
    if (!next || next <= cursor) break;
    cursor = next;
  }
  if (out[out.length - 1] !== endDate) out.push(endDate);
  return out;
}

/**
 * 计算交易日 T 的 (T_prev_open 19:30, T 19:30] 三时段边界（自动跨周末/法定长假）
 */
function buildTradingDayWindow(tradeDate, options = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate || '').trim())
    ? String(tradeDate).trim()
    : todayShanghaiISO();
  const prevDate =
    options.prevDate && /^\d{4}-\d{2}-\d{2}$/.test(String(options.prevDate).trim())
      ? String(options.prevDate).trim()
      : resolvePreviousOpenTradingDate(date);
  const archiveDates = enumerateCalendarDates(prevDate, date);

  const windowStart = `${prevDate}T19:30:00+08:00`;
  const intradayStart = `${date}T09:15:00+08:00`;
  const intradayEnd = `${date}T15:00:00+08:00`;
  const windowEnd = `${date}T19:30:00+08:00`;

  const windowStartMs = Date.parse(windowStart);
  const intradayStartMs = Date.parse(intradayStart);
  const intradayEndMs = Date.parse(intradayEnd);
  const windowEndMs = Date.parse(windowEnd);

  let effectiveCutoffMs = windowEndMs;
  let explicitCutoff = null;
  const rawCutoff = options.cutoff || options.pitCutoff || options.asOfTimestamp || null;
  if (rawCutoff) {
    const parsed = parseTimestampMs(rawCutoff, true);
    if (parsed !== null) {
      explicitCutoff = formatShanghaiIso(parsed);
      effectiveCutoffMs = Math.min(windowEndMs, parsed);
    }
  }

  return {
    tradeDate: date,
    prevDate,
    archiveDates,
    windowStart,
    intradayStart,
    intradayEnd,
    windowEnd,
    windowStartMs,
    intradayStartMs,
    intradayEndMs,
    windowEndMs,
    explicitCutoff,
    effectiveCutoff: formatShanghaiIso(effectiveCutoffMs),
    effectiveCutoffMs,
  };
}

function classifyPeriod(availableAtMs, win) {
  if (!Number.isFinite(availableAtMs)) return null;
  if (availableAtMs <= win.windowStartMs) return 'prior';
  if (availableAtMs > win.windowEndMs) return 'next_day';
  if (availableAtMs < win.intradayStartMs) return 'pre_market';
  if (availableAtMs <= win.intradayEndMs) return 'intraday';
  return 'post_market';
}

function tokenizeText(text) {
  const s = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const m of s.matchAll(/[a-z0-9][a-z0-9._-]{1,20}/g)) {
    tokens.add(m[0]);
  }
  const zhRuns = s.match(/[\u4e00-\u9fa5]{2,}/g) || [];
  for (const run of zhRuns) {
    const capped = run.slice(0, 240);
    for (let i = 0; i < capped.length - 1; i++) {
      tokens.add(capped.slice(i, i + 2));
    }
  }
  return tokens;
}

function jaccardSimilarity(setA, setB) {
  if (!setA || !setB || setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tk of smaller) {
    if (larger.has(tk)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function dotProductNormalized(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i];
  return dot;
}

function extractStocksAndConcepts(text) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const matchedStocks = new Map();
  const conceptScores = new Map();

  for (const rule of FINE_CONCEPT_RULES) {
    let score = 0;
    for (const kw of rule.keywords) {
      if (lower.includes(kw.toLowerCase())) {
        score += kw.length >= 4 ? 3 : 2;
      }
    }
    for (const st of rule.stocks) {
      if ((st.name && raw.includes(st.name)) || (st.code && raw.includes(st.code))) {
        score += 2.5;
        const key = st.code || st.name;
        if (!matchedStocks.has(key)) {
          matchedStocks.set(key, { code: st.code || '', name: st.name });
        }
      }
    }
    if (score > 0) {
      conceptScores.set(rule.concept, (conceptScores.get(rule.concept) || 0) + score);
    }
  }

  // Also capture explicit 6-digit A-share codes with nearby stock name if not already matched
  for (const m of raw.matchAll(/([\u4e00-\u9fa5A-Za-z*]{2,8})[（(](\d{6})(?:\.(?:SH|SZ|BJ))?[)）]/g)) {
    const [, name, code] = m;
    if (/^(?:00|30|60|68|83|87|43|92)/.test(code) && !matchedStocks.has(code)) {
      matchedStocks.set(code, { code, name: name.trim() });
    }
  }

  const rankedConcepts = [...conceptScores.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([concept, score]) => ({ concept, score }));

  const riskKeywords = [];
  const hardVeto = HARD_VETO_CATALYST_RISK_RE.test(raw);
  if (hardVeto) {
    const m = raw.match(new RegExp(HARD_VETO_CATALYST_RISK_RE.source, 'g')) || [];
    for (const k of m) if (!riskKeywords.includes(k)) riskKeywords.push(k);
  }
  const suppMatch = raw.match(new RegExp(SUPPLEMENTAL_RISK_RE.source, 'g')) || [];
  for (const k of suppMatch) if (!riskKeywords.includes(k)) riskKeywords.push(k);

  return {
    concepts: rankedConcepts.map((c) => c.concept),
    primaryConcept: rankedConcepts[0]?.concept || null,
    conceptScores: Object.fromEntries(rankedConcepts.map((c) => [c.concept, c.score])),
    stocks: [...matchedStocks.values()],
    isRiskNotice: hardVeto || riskKeywords.length > 0,
    hardVetoRisk: hardVeto,
    riskKeywords,
  };
}

function resolveArchiveBaseDir(options = {}) {
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  if (researchMode) {
    return {
      archiveBaseDir: null,
      privateArchiveIsolated: true,
      archiveSourceExposed: false,
      source: 'isolated_research_installer',
    };
  }

  if (options.archiveBaseDir) {
    const resolved = path.resolve(String(options.archiveBaseDir));
    if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
      return {
        archiveBaseDir: resolved,
        privateArchiveIsolated: false,
        archiveSourceExposed: true,
        source: 'explicit_option',
      };
    }
    return {
      archiveBaseDir: null,
      privateArchiveIsolated: false,
      archiveSourceExposed: false,
      source: 'explicit_missing',
    };
  }

  // Check intel-hub config for configured zsxq_archive local folder
  try {
    const cfg = loadIntelConfig({ isResearchInstaller: false });
    const zsxqFolder = (cfg.localFolders || []).find(
      (f) => f && f.enabled && f.dirPath && isPrivateZsxqFolderEntry(f) && fs.existsSync(f.dirPath)
    );
    if (zsxqFolder) {
      return {
        archiveBaseDir: path.resolve(String(zsxqFolder.dirPath)),
        privateArchiveIsolated: false,
        archiveSourceExposed: true,
        source: 'intel_config',
      };
    }
  } catch {
    // ignore config read error
  }

  const detected = detectLocalZsxqArchiveDir({
    isResearchInstaller: false,
    projectRoot: options.projectRoot,
    allowDesktopFallback: options.allowDesktopFallback !== false,
  });
  if (detected) {
    return {
      archiveBaseDir: detected,
      privateArchiveIsolated: false,
      archiveSourceExposed: true,
      source: 'auto_detected',
    };
  }

  return {
    archiveBaseDir: null,
    privateArchiveIsolated: false,
    archiveSourceExposed: false,
    source: 'not_found',
  };
}

function collectZsxqArchiveRawItems(archiveBaseDir, win) {
  const rawItems = [];
  let prevArchiveExists = false;
  let todayArchiveExists = false;
  let todaySummaryMeta = null;

  if (!archiveBaseDir || !fs.existsSync(archiveBaseDir)) {
    return { rawItems, prevArchiveExists, todayArchiveExists, todaySummaryMeta };
  }

  // 1) T-1 archive: ONLY items after T-1 19:30:00+08:00 enter T's pre_market window
  const prevDir = path.join(archiveBaseDir, win.prevDate);
  if (fs.existsSync(prevDir)) {
    const parsedPrev = parseZsxqArchiveDirectory(prevDir, win.prevDate);
    prevArchiveExists = parsedPrev.exists;
    for (const p of parsedPrev.posts) {
      const ms = parseTimestampMs(p.availableAt);
      if (ms !== null && ms > win.windowStartMs) {
        rawItems.push({
          rawId: `zsxq_post:${win.prevDate}:${p.refId}`,
          title: p.title,
          content: p.content,
          sourceType: 'zsxq_post',
          sourceName: `知识星球 · ${p.group}`,
          channel: 'zsxq_archive',
          author: p.author,
          url: p.url,
          refId: p.refId,
          publishedAt: p.publishedAt,
          availableAt: p.availableAt,
          availableAtMs: ms,
          archiveDate: win.prevDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }
    for (const r of parsedPrev.reports) {
      const ms = parseTimestampMs(r.availableAt);
      if (ms !== null && ms > win.windowStartMs) {
        rawItems.push({
          rawId: `zsxq_report:${win.prevDate}:${r.refId}`,
          title: r.title,
          content: `${r.group} 研报归档：${r.title}`,
          sourceType: 'zsxq_report',
          sourceName: `星球研报 · ${r.group}`,
          channel: 'zsxq_archive',
          author: r.group,
          url: '',
          refId: r.refId,
          publishedAt: r.publishedAt,
          availableAt: r.availableAt,
          availableAtMs: ms,
          archiveDate: win.prevDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }
  }

  // 1b) Intermediate weekend / holiday archives strictly between prevDate and tradeDate:
  //     all posts, reports, and weekend/holiday summaries fall into T's pre_market window (prevDate 19:30, T 09:15)
  const archiveDates =
    Array.isArray(win.archiveDates) && win.archiveDates.length > 0
      ? win.archiveDates
      : enumerateCalendarDates(win.prevDate, win.tradeDate);
  for (const interDate of archiveDates) {
    if (!interDate || interDate <= win.prevDate || interDate >= win.tradeDate) continue;
    const interDir = path.join(archiveBaseDir, interDate);
    if (!fs.existsSync(interDir)) continue;
    const parsedInter = parseZsxqArchiveDirectory(interDir, interDate);
    if (parsedInter.exists) prevArchiveExists = true;
    const interRefMap = new Map();
    for (const p of parsedInter.posts) {
      const ms = parseTimestampMs(p.availableAt);
      if (ms !== null && ms > win.windowStartMs) {
        interRefMap.set(p.refId, ms);
        rawItems.push({
          rawId: `zsxq_post:${interDate}:${p.refId}`,
          title: p.title,
          content: p.content,
          sourceType: 'zsxq_post',
          sourceName: `知识星球 · ${p.group}`,
          channel: 'zsxq_archive',
          author: p.author,
          url: p.url,
          refId: p.refId,
          publishedAt: p.publishedAt,
          availableAt: p.availableAt,
          availableAtMs: ms,
          archiveDate: interDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }
    for (const r of parsedInter.reports) {
      const ms = parseTimestampMs(r.availableAt);
      if (ms !== null && ms > win.windowStartMs) {
        rawItems.push({
          rawId: `zsxq_report:${interDate}:${r.refId}`,
          title: r.title,
          content: `${r.group} 研报归档：${r.title}`,
          sourceType: 'zsxq_report',
          sourceName: `星球研报 · ${r.group}`,
          channel: 'zsxq_archive',
          author: r.group,
          url: '',
          refId: r.refId,
          publishedAt: r.publishedAt,
          availableAt: r.availableAt,
          availableAtMs: ms,
          archiveDate: interDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }
    if (parsedInter.summary) {
      const interDayEndMs = Date.parse(`${interDate}T19:30:00+08:00`);
      for (let i = 0; i < parsedInter.summary.coreHighlights.length; i++) {
        const hl = parsedInter.summary.coreHighlights[i];
        let maxRefMs = null;
        for (const ref of hl.refs || []) {
          const rMs = interRefMap.get(ref.refId);
          if (rMs !== null && rMs !== undefined && (maxRefMs === null || rMs > maxRefMs)) {
            maxRefMs = rMs;
          }
        }
        const availMs = maxRefMs !== null ? maxRefMs : interDayEndMs;
        rawItems.push({
          rawId: `zsxq_summary:${interDate}:hl:${i + 1}`,
          title: hl.title,
          content: hl.body,
          sourceType: 'zsxq_summary',
          sourceName: '每日投研总结报告',
          channel: 'zsxq_archive',
          author: '每日投研总结',
          url: hl.refs?.[0]?.url || '',
          refId: `summary-${interDate}-${i + 1}`,
          publishedAt: formatShanghaiIso(availMs),
          availableAt: formatShanghaiIso(availMs),
          availableAtMs: availMs,
          archiveDate: interDate,
          evidenceQuality: 'B_institutional',
          isSummaryHighlight: true,
        });
      }
      let interBulletIdx = 0;
      for (const sec of parsedInter.summary.sectorSections || []) {
        for (const bullet of sec.bullets || []) {
          interBulletIdx += 1;
          let maxRefMs = null;
          for (const ref of bullet.refs || []) {
            const rMs = interRefMap.get(ref.refId);
            if (rMs !== null && rMs !== undefined && (maxRefMs === null || rMs > maxRefMs)) {
              maxRefMs = rMs;
            }
          }
          const availMs = maxRefMs !== null ? maxRefMs : interDayEndMs;
          const cleanLead = bullet.text.replace(/\*\*/g, '').slice(0, 76);
          rawItems.push({
            rawId: `zsxq_summary:${interDate}:sec:${interBulletIdx}`,
            title: `${sec.heading.replace(/^\d+\.\d+\s*/, '')}：${cleanLead}`.slice(0, 96),
            content: bullet.text,
            sourceType: 'zsxq_summary',
            sourceName: '每日投研总结报告',
            channel: 'zsxq_archive',
            author: '每日投研总结',
            url: bullet.refs?.[0]?.url || '',
            refId: `summary-${interDate}-sec-${interBulletIdx}`,
            publishedAt: formatShanghaiIso(availMs),
            availableAt: formatShanghaiIso(availMs),
            availableAtMs: availMs,
            archiveDate: interDate,
            evidenceQuality: 'B_institutional',
            isSummaryHighlight: true,
          });
        }
      }
    }
  }

  // 2) Day T archive: parse posts first to build exact refId -> timestamp map for PIT-clean summary attribution
  const todayDir = path.join(archiveBaseDir, win.tradeDate);
  if (fs.existsSync(todayDir)) {
    const parsedToday = parseZsxqArchiveDirectory(todayDir, win.tradeDate);
    todayArchiveExists = parsedToday.exists;
    const refTimestampMap = new Map();

    for (const p of parsedToday.posts) {
      const ms = parseTimestampMs(p.availableAt);
      if (ms !== null) {
        refTimestampMap.set(p.refId, ms);
        rawItems.push({
          rawId: `zsxq_post:${win.tradeDate}:${p.refId}`,
          title: p.title,
          content: p.content,
          sourceType: 'zsxq_post',
          sourceName: `知识星球 · ${p.group}`,
          channel: 'zsxq_archive',
          author: p.author,
          url: p.url,
          refId: p.refId,
          publishedAt: p.publishedAt,
          availableAt: p.availableAt,
          availableAtMs: ms,
          archiveDate: win.tradeDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }

    for (const r of parsedToday.reports) {
      const ms = parseTimestampMs(r.availableAt);
      if (ms !== null) {
        rawItems.push({
          rawId: `zsxq_report:${win.tradeDate}:${r.refId}`,
          title: r.title,
          content: `${r.group} 研报归档：${r.title}`,
          sourceType: 'zsxq_report',
          sourceName: `星球研报 · ${r.group}`,
          channel: 'zsxq_archive',
          author: r.group,
          url: '',
          refId: r.refId,
          publishedAt: r.publishedAt,
          availableAt: r.availableAt,
          availableAtMs: ms,
          archiveDate: win.tradeDate,
          evidenceQuality: 'B_institutional',
        });
      }
    }

    if (parsedToday.summary) {
      todaySummaryMeta = {
        noteSummary: parsedToday.summary.noteSummary,
        highlightCount: parsedToday.summary.coreHighlights.length,
        sectorCount: parsedToday.summary.sectorSections.length,
      };
      // Include core highlights with exact max referenced post timestamp (defaulting to T 19:30:00+08:00)
      for (let i = 0; i < parsedToday.summary.coreHighlights.length; i++) {
        const hl = parsedToday.summary.coreHighlights[i];
        let maxRefMs = null;
        for (const ref of hl.refs || []) {
          const rMs = refTimestampMap.get(ref.refId);
          if (rMs !== null && rMs !== undefined && (maxRefMs === null || rMs > maxRefMs)) {
            maxRefMs = rMs;
          }
        }
        const availMs = maxRefMs !== null ? maxRefMs : win.windowEndMs;
        rawItems.push({
          rawId: `zsxq_summary:${win.tradeDate}:hl:${i + 1}`,
          title: hl.title,
          content: hl.body,
          sourceType: 'zsxq_summary',
          sourceName: '每日投研总结报告',
          channel: 'zsxq_archive',
          author: '每日投研总结',
          url: hl.refs?.[0]?.url || '',
          refId: `summary-${i + 1}`,
          publishedAt: formatShanghaiIso(availMs),
          availableAt: formatShanghaiIso(availMs),
          availableAtMs: availMs,
          archiveDate: win.tradeDate,
          evidenceQuality: 'B_institutional',
          isSummaryHighlight: true,
        });
      }

      // Include sector section bullets with exact max referenced post timestamp (PIT-clean)
      let secBulletIdx = 0;
      for (const sec of parsedToday.summary.sectorSections || []) {
        for (const bullet of sec.bullets || []) {
          secBulletIdx += 1;
          let maxRefMs = null;
          for (const ref of bullet.refs || []) {
            const rMs = refTimestampMap.get(ref.refId);
            if (rMs !== null && rMs !== undefined && (maxRefMs === null || rMs > maxRefMs)) {
              maxRefMs = rMs;
            }
          }
          const availMs = maxRefMs !== null ? maxRefMs : win.windowEndMs;
          const cleanLead = bullet.text.replace(/\*\*/g, '').slice(0, 76);
          rawItems.push({
            rawId: `zsxq_summary:${win.tradeDate}:sec:${secBulletIdx}`,
            title: `${sec.heading.replace(/^\d+\.\d+\s*/, '')}：${cleanLead}`.slice(0, 96),
            content: bullet.text,
            sourceType: 'zsxq_summary',
            sourceName: '每日投研总结报告',
            channel: 'zsxq_archive',
            author: '每日投研总结',
            url: bullet.refs?.[0]?.url || '',
            refId: `summary-sec-${secBulletIdx}`,
            publishedAt: formatShanghaiIso(availMs),
            availableAt: formatShanghaiIso(availMs),
            availableAtMs: availMs,
            archiveDate: win.tradeDate,
            evidenceQuality: 'B_institutional',
            isSummaryHighlight: true,
          });
        }
      }
    }
  }

  return { rawItems, prevArchiveExists, todayArchiveExists, todaySummaryMeta };
}

function normalizeExternalItem(it, idx) {
  if (!it || typeof it !== 'object') return null;
  const title = String(it.title || '').trim();
  const content = String(it.content || it.summary || it.body || title).trim();
  if (!title && !content) return null;

  const rawTime = it.availableAt || it.publishedAt || it.collectedAt || it.firstCollectedAt || (it.date ? `${it.date}T12:00:00+08:00` : '');
  const availMs = parseTimestampMs(rawTime, false);
  const sourceId = String(it.sourceId || it.channel || 'public_feed');
  const isOfficial =
    sourceId === 'em_company' ||
    it.sourceType === 'announcement' ||
    it.evidenceQuality === 'A_official' ||
    (Array.isArray(it.tags) && it.tags.some((t) => /公告|法定|年报|季报/.test(String(t))));

  return {
    rawId: String(it.itemKey || it.id || `ext:${sourceId}:${idx}:${sha1Short(title + content)}`),
    title: title || content.slice(0, 72),
    content,
    sourceType: isOfficial ? 'announcement' : String(it.sourceType || it.channel || 'public_feed'),
    sourceName: String(it.sourceName || it.author || sourceId),
    channel: String(it.channel || 'public_feed'),
    author: String(it.author || it.sourceName || ''),
    url: String(it.url || ''),
    refId: String(it.refId || it.itemKey || ''),
    publishedAt: availMs !== null ? formatShanghaiIso(availMs) : '',
    availableAt: availMs !== null ? formatShanghaiIso(availMs) : '',
    availableAtMs: availMs,
    evidenceQuality: it.evidenceQuality || (isOfficial ? 'A_official' : 'B_institutional'),
  };
}

function loadCognitionCardsSafe(options = {}) {
  if (Array.isArray(options.cognitionCards)) return options.cognitionCards;
  if (Array.isArray(options.workspace?.cognition?.cards)) return options.workspace.cognition.cards;
  if (options.skipWorkspaceLoad) return [];
  try {
    const { loadWorkspace } = require('./knowledge-store.cjs');
    const ws = loadWorkspace();
    return Array.isArray(ws?.cognition?.cards) ? ws.cognition.cards : [];
  } catch {
    return [];
  }
}

function eligibleCognitionCards(cards, pool) {
  const day = pool?.tradeDate || todayShanghaiISO();
  const { cutoff } = resolveReplayDates([`${day}T19:30:00+08:00`, pool?.pitAudit?.pitCutoff, pool?.pitCutoff], true);
  if (!cutoff) return [];
  return cards.filter(card => parseTargetId(card?.id, 'C') && isUsableCard(card, day) && cardKnownAt(card, cutoff));
}

function cognitionSupportText(card) {
  // Keep lexical and embedding inputs identical. Mapping and commentary
  // remain discoverable on the card, but cannot substantiate a catalyst.
  return String(card.facts || '').split(/[\r\n。！？；]+/).filter(text =>
    positiveEvidenceSpan({ text, claimType: classify(text, '事实') })).join('\n');
}

function cognitionEvidenceLevel(card) {
  // Workspace primaryGrade may be synthesized from a missing evidence_grades list.
  const raw = card.evidenceLevelRaw?.trim?.() || card.evidenceLevel?.trim?.();
  if (raw) return raw;
  return card.evidenceLevelRaw == null && /^[ABCD]$/.test(card.primaryGrade || '') ? card.primaryGrade : '未定级';
}

function checkReviewDueWarning(card, tradeDate) {
  const target = String(card.v2Meta?.nextCheckDate || card.nextCheckDate || card.v2Meta?.validUntil || card.validUntil || '').slice(0, 10);
  if (!target || !/^\d{4}-\d{2}-\d{2}$/.test(target)) return null;
  if (target <= tradeDate) {
    return `复核到期(${target})`;
  }
  return null;
}

/**
 * 将单个聚簇或主题与认知库 C:xxx 卡比对，输出 A / B / C 三级证据定性
 */
function matchCognitionCardsForText({ theme = '', text = '', stocks = [], cognitionCards = [], queryVec = null, cardVecs = null, tradeDate = todayShanghaiISO() }) {
  if (!Array.isArray(cognitionCards) || cognitionCards.length === 0) return [];
  const qTokens = tokenizeText(`${theme} ${text}`);
  const stockNames = new Set(stocks.map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean));
  const stockCodes = new Set(stocks.map((s) => (typeof s === 'string' ? s : s?.code)).filter(Boolean));
  const normTheme = String(theme || '').toLowerCase();
  const rule = FINE_CONCEPT_RULES.find(r => r.concept.toLowerCase() === normTheme);
  const themeParts = [...new Set([...normTheme.split(/[\/、,\s]+/), ...(rule?.aliases || []).map(a => a.toLowerCase())])]
    .filter(p => p.length >= 2);

  const hits = [];
  for (let i = 0; i < cognitionCards.length; i++) {
    const card = cognitionCards[i];
    const cardText = cognitionSupportText(card);
    if (!cardText.trim()) continue;
    const cardLower = cardText.toLowerCase();

    let stockHitCount = 0;
    for (const nm of stockNames) {
      if (nm.length >= 2 && cardText.includes(nm)) stockHitCount += 1;
    }
    for (const cd of stockCodes) {
      if (/^\d{6}$/.test(cd) && cardText.includes(cd)) stockHitCount += 1;
    }

    let themeHitCount = 0;
    for (const part of themeParts) {
      if (cardLower.includes(part)) themeHitCount += 1;
    }

    const cTokens = tokenizeText(cardText.slice(0, 1200));
    const jaccard = jaccardSimilarity(qTokens, cTokens);
    const vecSim = queryVec && cardVecs && cardVecs[i] ? dotProductNormalized(queryVec, cardVecs[i]) : null;

    // Combined evidence score for cognition hit
    const score =
      (themeHitCount > 0 ? 0.45 : 0) +
      Math.min(0.45, stockHitCount * 0.25) +
      jaccard * 0.65 +
      (vecSim !== null ? Math.max(0, vecSim) * 0.55 : 0);

    const qualified =
      themeHitCount >= 1 ||
      stockHitCount >= 2 ||
      (stockHitCount >= 1 && (jaccard >= 0.08 || (vecSim !== null && vecSim >= 0.48))) ||
      jaccard >= 0.24 ||
      (vecSim !== null && vecSim >= 0.68 && jaccard >= 0.06);

    if (qualified) {
      hits.push({
        id: `C:${parseTargetId(card.id, 'C')}`,
        cardId: String(card.id || ''),
        title: String(card.title || ''),
        evidenceLevel: cognitionEvidenceLevel(card),
        validUntil: card.v2Meta?.validUntil || card.validUntil || '',
        nextCheckDate: card.v2Meta?.nextCheckDate || card.nextCheckDate || '',
        reviewDueWarning: checkReviewDueWarning(card, tradeDate),
        similarity: Number(Math.min(1, score).toFixed(4)),
        stockHitCount,
        themeHitCount,
      });
    }
  }

  return hits.sort((a, b) => b.similarity - a.similarity).slice(0, 4);
}

/**
 * 聚簇去重引擎：优先调用 embedTextsLocal（RTX 5090 D / bge-m3 / js_hash），不可用或失败时自动降级关键词 Jaccard
 */
async function clusterCatalystItems(filteredItems, cognitionCards, win, options = {}) {
  if (!filteredItems.length) {
    return {
      items: [],
      clusters: [],
      clusteringMeta: {
        backend: 'empty',
        modelId: '',
        fallbackUsed: false,
        rawCount: 0,
        dedupedCount: 0,
        clusterCount: 0,
      },
    };
  }

  // Enrich items with extracted concepts, stocks, risk tags, and tokens
  const enriched = filteredItems.map((it) => {
    const combinedText = `${it.title}\n${it.content}`;
    const ext = extractStocksAndConcepts(combinedText);
    const period = classifyPeriod(it.availableAtMs, win);
    return {
      ...it,
      period,
      concepts: ext.concepts,
      primaryConcept: ext.primaryConcept,
      conceptScores: ext.conceptScores,
      stocks: ext.stocks,
      isRiskNotice: ext.isRiskNotice,
      hardVetoRisk: ext.hardVetoRisk,
      riskKeywords: ext.riskKeywords,
      tokens: tokenizeText(`${it.title} ${it.content.slice(0, 600)}`),
    };
  });

  // Sort deterministically: official announcements & summary highlights & higher density first, then newest
  const sourceWeight = { announcement: 5, zsxq_summary: 4, zsxq_post: 3, public_feed: 2, zsxq_report: 1 };
  enriched.sort(
    (a, b) =>
      (sourceWeight[b.sourceType] || 0) - (sourceWeight[a.sourceType] || 0) ||
      (b.concepts.length > 0 ? 1 : 0) - (a.concepts.length > 0 ? 1 : 0) ||
      (b.wordCount || b.content.length) - (a.wordCount || a.content.length) ||
      (b.availableAtMs || 0) - (a.availableAtMs || 0) ||
      String(a.rawId).localeCompare(String(b.rawId))
  );

  // Attempt local semantic embedding (cap items sent to embedder for speed on 400+ post archives)
  const maxEmbedItems = Math.max(40, Math.min(500, Number(options.maxEmbedItems || 260)));
  const embedTargetItems = enriched.slice(0, maxEmbedItems);
  const itemTexts = embedTargetItems.map((it) => `${it.title}\n${String(it.content || '').slice(0, 420)}`);
  const cardTexts = (cognitionCards || []).map(
    (c) => cognitionSupportText(c).slice(0, 400)
  );

  let itemVecs = null;
  let cardVecs = null;
  let backend = 'keyword_jaccard_fallback';
  let modelId = '';
  let fallbackUsed = true;

  if (!options.disableEmbeddings) {
    const embedFn =
      typeof options.embedFn === 'function'
        ? options.embedFn
        : (texts) => embedTextsLocal(texts, { preferDaemon: options.preferDaemon ?? 'if_running' });
    try {
      const combined = [...itemTexts, ...cardTexts];
      const rawRes = await embedFn(combined);
      const decoded = decodeEmbedResult(rawRes, combined.length);
      if (decoded.vectors.length === combined.length && decoded.dims > 0) {
        itemVecs = decoded.vectors.slice(0, itemTexts.length);
        cardVecs = decoded.vectors.slice(itemTexts.length);
        backend = decoded.backend || 'local_embed';
        modelId = decoded.modelId || '';
        fallbackUsed = false;
      }
    } catch {
      // Automatic fallback to keyword/Jaccard clustering
      itemVecs = null;
      cardVecs = null;
      backend = 'keyword_jaccard_fallback';
      fallbackUsed = true;
    }
  }

  // Group into clusters:
  // 1. Items with a matched fine-grained concept go into that canonical concept cluster (with intra-cluster dedup).
  // 2. Items without a rule-based concept are clustered via embedding cosine (>= 0.72) or Jaccard (>= 0.24).
  const conceptClusterMap = new Map();
  const adhocClusters = [];
  const dedupedKeepList = [];

  const getVec = (itemIdx) => (itemVecs && itemIdx < itemVecs.length ? itemVecs[itemIdx] : null);

  for (let idx = 0; idx < enriched.length; idx++) {
    const item = enriched[idx];
    const vec = getVec(idx);

    let cluster = null;
    if (item.primaryConcept) {
      cluster = conceptClusterMap.get(item.primaryConcept);
      if (!cluster) {
        cluster = {
          key: item.primaryConcept,
          theme: item.primaryConcept,
          canonicalConcept: item.primaryConcept,
          isCanonical: true,
          mentionCount: 0,
          items: [],
          repVecs: [],
          periods: { pre_market: 0, intraday: 0, post_market: 0 },
          stocksMap: new Map(),
          riskAlerts: [],
        };
        conceptClusterMap.set(item.primaryConcept, cluster);
      }
    } else {
      // Try matching an existing ad-hoc cluster by semantic cosine or Jaccard
      let bestCluster = null;
      let bestSim = 0;
      for (const ac of adhocClusters) {
        const rep = ac.items[0];
        const repVec = ac.repVecs[0] || null;
        const sim =
          vec && repVec ? dotProductNormalized(vec, repVec) : jaccardSimilarity(item.tokens, rep.tokens);
        const threshold = vec && repVec ? 0.74 : 0.24;
        if (sim >= threshold && sim > bestSim) {
          bestSim = sim;
          bestCluster = ac;
        }
      }
      if (bestCluster) {
        cluster = bestCluster;
      } else {
        const label = item.title.replace(/^[\[【(（].*?[\]】)）]\s*/, '').slice(0, 26) || '市场综合动态';
        cluster = {
          key: `adhoc:${sha1Short(label)}`,
          theme: label,
          canonicalConcept: null,
          isCanonical: false,
          mentionCount: 0,
          items: [],
          repVecs: [],
          periods: { pre_market: 0, intraday: 0, post_market: 0 },
          stocksMap: new Map(),
          riskAlerts: [],
        };
        adhocClusters.push(cluster);
      }
    }

    cluster.mentionCount += 1;
    if (item.period && Object.prototype.hasOwnProperty.call(cluster.periods, item.period)) {
      cluster.periods[item.period] += 1;
    }

    // Also count & attach secondary concept mentions so cross-cutting posts reflect real heat and evidence
    for (const secConcept of item.concepts.slice(1, 5)) {
      let secCluster = conceptClusterMap.get(secConcept);
      if (!secCluster) {
        secCluster = {
          key: secConcept,
          theme: secConcept,
          canonicalConcept: secConcept,
          isCanonical: true,
          mentionCount: 0,
          items: [],
          repVecs: [],
          periods: { pre_market: 0, intraday: 0, post_market: 0 },
          stocksMap: new Map(),
          riskAlerts: [],
        };
        conceptClusterMap.set(secConcept, secCluster);
      }
      secCluster.mentionCount += 1;
      if (item.period && Object.prototype.hasOwnProperty.call(secCluster.periods, item.period)) {
        secCluster.periods[item.period] += 1;
      }
      if (secCluster.items.length < 8 && !secCluster.items.some((x) => x.rawId === item.rawId)) {
        secCluster.items.push(item);
        secCluster.repVecs.push(vec);
      }
    }

    // Intra-cluster near-duplicate check
    let isDuplicate = false;
    for (let k = 0; k < Math.min(cluster.items.length, 30); k++) {
      const existing = cluster.items[k];
      const existingVec = cluster.repVecs[k] || null;
      const sim =
        vec && existingVec
          ? dotProductNormalized(vec, existingVec)
          : jaccardSimilarity(item.tokens, existing.tokens);
      const dupThreshold = vec && existingVec ? 0.90 : 0.72;
      if (sim >= dupThreshold && !item.isRiskNotice && item.sourceType !== 'announcement') {
        isDuplicate = true;
        break;
      }
    }

    for (const st of item.stocks) {
      const knownConcepts =
        (st.code && STOCK_TO_CONCEPT_MAP.get(st.code)) ||
        (st.name && STOCK_TO_CONCEPT_MAP.get(st.name)) ||
        null;
      // Avoid polluting a canonical cluster with unrelated stocks from broad multi-topic market recap posts
      if (knownConcepts && knownConcepts.length > 0 && cluster.canonicalConcept && !knownConcepts.includes(cluster.canonicalConcept)) {
        // Instead attribute this stock mention to its own canonical cluster if already created
        const targetConcept = knownConcepts.find((kc) => item.concepts.includes(kc)) || knownConcepts[0];
        let targetCl = conceptClusterMap.get(targetConcept);
        if (targetCl) {
          const sk = st.code || st.name;
          const prev = targetCl.stocksMap.get(sk);
          targetCl.stocksMap.set(sk, {
            code: st.code || prev?.code || '',
            name: st.name || prev?.name || '',
            mentions: (prev?.mentions || 0) + 1,
          });
        }
        continue;
      }
      const sk = st.code || st.name;
      const prev = cluster.stocksMap.get(sk);
      cluster.stocksMap.set(sk, {
        code: st.code || prev?.code || '',
        name: st.name || prev?.name || '',
        mentions: (prev?.mentions || 0) + 1,
      });
    }

    if (!isDuplicate) {
      cluster.items.push(item);
      cluster.repVecs.push(vec);
      dedupedKeepList.push({ item, cluster, vec });
    }
  }

  // Merge all clusters & rank by heat score (canonical themes & multi-mention topics first)
  const allClusters = [...conceptClusterMap.values(), ...adhocClusters]
    .filter((c) => c.items.length > 0 || c.mentionCount > 0)
    .sort(
      (a, b) =>
        (b.isCanonical ? 1 : 0) - (a.isCanonical ? 1 : 0) ||
        b.mentionCount * 0.6 + b.items.length * 1.4 - (a.mentionCount * 0.6 + a.items.length * 1.4) ||
        b.items.length - a.items.length ||
        String(a.theme).localeCompare(String(b.theme))
    );

  // Assign stable [S01..Snn] IDs to top representative items across clusters (plus all risk/announcement items)
  const selectedForEvidence = [];
  const selectedRawIds = new Set();
  const maxItemsPerCluster = Number(options.maxItemsPerCluster || 12);
  const maxTotalEvidence = Number(options.maxTotalEvidence || 140);

  // Pass 1: risk notices & official announcements first
  for (const entry of dedupedKeepList) {
    if (entry.item.isRiskNotice || entry.item.sourceType === 'announcement') {
      if (!selectedRawIds.has(entry.item.rawId)) {
        selectedRawIds.add(entry.item.rawId);
        selectedForEvidence.push(entry);
      }
    }
  }
  // Pass 2: top items from each cluster in rank order
  for (const c of allClusters) {
    let added = 0;
    for (const it of c.items) {
      if (selectedForEvidence.length >= maxTotalEvidence) break;
      if (added >= maxItemsPerCluster) break;
      if (!selectedRawIds.has(it.rawId)) {
        selectedRawIds.add(it.rawId);
        selectedForEvidence.push({ item: it, cluster: c });
        added += 1;
      }
    }
  }

  const evidenceItems = selectedForEvidence.map((entry, idx) => {
    const num = idx + 1;
    const id = num < 100 ? `S${String(num).padStart(2, '0')}` : `S${num}`;
    const it = entry.item;
    const snippet = String(it.content || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 260);
    return {
      id,
      rawId: it.rawId,
      title: it.title,
      summary: snippet.slice(0, 140),
      snippet,
      sourceType: it.sourceType,
      sourceName: it.sourceName,
      channel: it.channel,
      author: it.author,
      url: it.url,
      refId: it.refId,
      publishedAt: it.publishedAt,
      availableAt: it.availableAt,
      period: it.period,
      concepts: it.concepts,
      primaryConcept: it.primaryConcept || entry.cluster?.theme || '市场综合动态',
      stocks: it.stocks,
      evidenceQuality: it.evidenceQuality,
      isRiskNotice: it.isRiskNotice,
      hardVetoRisk: it.hardVetoRisk,
      riskKeywords: it.riskKeywords,
    };
  });

  const evidenceByRawId = new Map(evidenceItems.map((e) => [e.rawId, e]));

  // Finalize cluster objects + A/B/C three-tier classification against cognition library
  const finalClusters = allClusters.slice(0, 32).map((c, idx) => {
    const clusterId = `CL${String(idx + 1).padStart(2, '0')}`;
    const clusterEvidence = c.items.map((it) => evidenceByRawId.get(it.rawId)).filter(Boolean);
    const itemIds = clusterEvidence.map((e) => e.id);
    const stocks = [...c.stocksMap.values()]
      .sort((a, b) => b.mentions - a.mentions || String(a.name).localeCompare(String(b.name)))
      .slice(0, 14);
    const summaryText = clusterEvidence
      .slice(0, 3)
      .map((e) => e.title)
      .join('；');

    const matchedCognitionCards = matchCognitionCardsForText({
      theme: c.theme,
      text: `${c.theme} ${summaryText} ${clusterEvidence.slice(0, 3).map((e) => e.snippet).join(' ')}`,
      stocks,
      cognitionCards,
      queryVec: c.repVecs[0] || null,
      cardVecs,
      tradeDate: win.tradeDate,
    });

    const hasEmpiricalEvidence = clusterEvidence.some(
      (e) => e.evidenceQuality === 'A_official' || e.evidenceQuality === 'B_institutional'
    );
    const tier = matchedCognitionCards.length > 0 ? 'A' : hasEmpiricalEvidence ? 'B' : 'C';
    const tierLabel =
      tier === 'A'
        ? 'A类·库内认知有根'
        : tier === 'B'
        ? 'B类·当日新增实证催化'
        : 'C类·纯筹码博弈';

    const riskAlerts = clusterEvidence
      .filter((e) => e.isRiskNotice)
      .map((e) => ({
        sourceId: e.id,
        title: e.title,
        availableAt: e.availableAt,
        hardVetoRisk: e.hardVetoRisk,
        riskKeywords: e.riskKeywords,
        stocks: e.stocks,
      }));

    const latestAvailableAt = clusterEvidence
      .map((e) => e.availableAt)
      .filter(Boolean)
      .sort()
      .slice(-1)[0] || win.effectiveCutoff;

    return {
      clusterId,
      theme: c.theme,
      canonicalConcept: c.canonicalConcept,
      mentionCount: c.mentionCount,
      dedupedItemCount: c.items.length,
      itemIds,
      periods: c.periods,
      stocks,
      summary: summaryText || c.theme,
      topEvidence: clusterEvidence.slice(0, 5).map((e) => ({
        id: e.id,
        title: e.title,
        sourceName: e.sourceName,
        availableAt: e.availableAt,
        period: e.period,
        url: e.url,
        evidenceQuality: e.evidenceQuality,
      })),
      tier,
      tierLabel,
      // A cached match is only established at this snapshot's own cutoff.
      matchedCognitionCards: matchedCognitionCards.map(hit => ({ ...hit, knownFrom: win.effectiveCutoff })),
      canStageToCognition: tier === 'B',
      latestAvailableAt,
      stagePayload:
        tier === 'B'
          ? {
              tradeDate: win.tradeDate,
              eventId: clusterId,
              title: `${c.theme}：${clusterEvidence[0]?.title || summaryText}`.slice(0, 88),
              theme: c.theme,
              categoryTag: c.theme,
              evidenceTier: 'B',
              sourceIds: itemIds.slice(0, 6),
              availableAt: latestAvailableAt,
              facts: clusterEvidence
                .slice(0, 3)
                .map((e) => `[${e.id}] ${e.title}：${e.snippet.slice(0, 140)}`)
                .join('\n'),
              tickers: stocks.slice(0, 8).map((s) => (s.code ? `${s.code} ${s.name}` : s.name)),
            }
          : null,
      riskAlerts,
    };
  });

  return {
    items: evidenceItems,
    clusters: finalClusters,
    clusteringMeta: {
      backend,
      modelId,
      fallbackUsed,
      rawCount: filteredItems.length,
      dedupedCount: dedupedKeepList.length,
      evidenceCount: evidenceItems.length,
      clusterCount: finalClusters.length,
    },
  };
}

/**
 * 构建交易日 T 的全天候 19:30 日切催化证据池
 */
async function buildDailyCatalystPool(options = {}) {
  const t0 = Date.now();
  const win = buildTradingDayWindow(options.tradeDate || options.date, options);
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const archiveResolution = resolveArchiveBaseDir({
    isResearchInstaller: researchMode,
    archiveBaseDir: options.archiveBaseDir,
    projectRoot: options.projectRoot,
    allowDesktopFallback: options.allowDesktopFallback,
  });

  const allCandidates = [];
  const sourceErrors = [];

  // 1) Local ZSXQ Archive (isolated when isResearchInstaller is true)
  const zsxqRes = collectZsxqArchiveRawItems(archiveResolution.archiveBaseDir, win);
  allCandidates.push(...zsxqRes.rawItems);

  // 2) Public feeds & announcements (injected or live when enabled)
  if (Array.isArray(options.publicItems)) {
    for (let i = 0; i < options.publicItems.length; i++) {
      const norm = normalizeExternalItem(options.publicItems[i], i);
      if (norm) allCandidates.push(norm);
    }
  }

  const rawCutoffOpt = options.cutoff || options.pitCutoff || options.asOfTimestamp || null;
  const shouldFetchLive =
    options.fetchLiveFeeds === true ||
    (options.fetchLiveFeeds !== false && win.tradeDate === todayShanghaiISO() && !rawCutoffOpt);
  if (shouldFetchLive) {
    try {
      const cfg = loadIntelConfig({ isResearchInstaller: researchMode });
      const fetchFn = typeof options.fetchPublicFeedsFn === 'function' ? options.fetchPublicFeedsFn : fetchPublicFeeds;
      const pubRes = await fetchFn(cfg, win.prevDate);
      if (Array.isArray(pubRes?.items)) {
        for (let i = 0; i < pubRes.items.length; i++) {
          const norm = normalizeExternalItem(pubRes.items[i], i);
          if (norm) allCandidates.push(norm);
        }
      }
      if (Array.isArray(pubRes?.errors)) sourceErrors.push(...pubRes.errors);
    } catch (err) {
      sourceErrors.push(`公开电报抓取异常: ${err.message}`);
    }
  }

  // 3) Cached Intel Inbox raw items (optional, strictly PIT-filtered)
  if (options.includeInboxItems !== false) {
    try {
      const inboxItems = readIntelNewsItems();
      for (let i = 0; i < inboxItems.length; i++) {
        const it = inboxItems[i];
        if (!it || typeof it !== 'object') continue;
        if (
          it.channel === 'evening_board' ||
          it.stagedFromEveningBoard === true ||
          /^evening_catalyst:/.test(String(it.itemKey || it.sourceId || ''))
        ) {
          continue;
        }
        if (researchMode && (it.channel === 'zsxq' || /知识星球/.test(String(it.sourceName || '')))) continue;
        const norm = normalizeExternalItem(it, i);
        if (norm) allCandidates.push(norm);
      }
    } catch {
      // Ignore if inbox is missing or malformed
    }
  }

  // 4) Strict PIT filtering: windowStartMs < availableAtMs <= effectiveCutoffMs
  let filteredFutureCount = 0;
  let overflowNextDayCount = 0;
  let filteredPriorCount = 0;
  let filteredNoTimestampCount = 0;
  const visibleItems = [];
  const seenRawIds = new Set();

  for (const item of allCandidates) {
    if (!item || seenRawIds.has(item.rawId)) continue;
    seenRawIds.add(item.rawId);

    if (item.availableAtMs === null || !Number.isFinite(item.availableAtMs)) {
      filteredNoTimestampCount += 1;
      continue;
    }
    if (item.availableAtMs <= win.windowStartMs) {
      filteredPriorCount += 1;
      continue;
    }
    if (item.availableAtMs > win.windowEndMs) {
      overflowNextDayCount += 1;
      filteredFutureCount += 1;
      continue;
    }
    if (item.availableAtMs > win.effectiveCutoffMs) {
      filteredFutureCount += 1;
      continue;
    }
    visibleItems.push(item);
  }

  const cognitionCards = eligibleCognitionCards(loadCognitionCardsSafe(options), {
    tradeDate: win.tradeDate, pitCutoff: win.effectiveCutoff,
  });
  const clustered = await clusterCatalystItems(visibleItems, cognitionCards, win, options);

  const periodCounts = { pre_market: 0, intraday: 0, post_market: 0 };
  for (const it of visibleItems) {
    const p = classifyPeriod(it.availableAtMs, win);
    if (p && Object.prototype.hasOwnProperty.call(periodCounts, p)) {
      periodCounts[p] += 1;
    }
  }

  const zsxqTodayAvailable = !researchMode && Boolean(zsxqRes.todayArchiveExists);
  const stage =
    !options.forcePreliminary && zsxqTodayAvailable && win.effectiveCutoffMs >= win.windowEndMs
      ? 'evening_complete'
      : 'post_close_preliminary';
  const zsxqTodayPending = !researchMode && stage !== 'evening_complete';

  const pool = {
    schemaVersion: SCHEMA_VERSION,
    tradeDate: win.tradeDate,
    prevDate: win.prevDate,
    generatedAt: nowOffsetISO(),
    elapsedMs: Date.now() - t0,
    stage,
    stageLabel: stage === 'evening_complete' ? '晚间完整版（含当日星球归档）' : '盘后初版（昨夜归档 + 实时电报/公告）',
    zsxqTodayAvailable,
    zsxqTodayPending,
    privateArchiveIsolated: researchMode,
    archiveSourceExposed: archiveResolution.archiveSourceExposed,
    archiveBaseDir: researchMode ? null : archiveResolution.archiveBaseDir,
    window: {
      start: win.windowStart,
      intradayStart: win.intradayStart,
      intradayEnd: win.intradayEnd,
      end: win.windowEnd,
    },
    pitAudit: {
      pitCutoff: win.effectiveCutoff,
      explicitCutoff: win.explicitCutoff,
      windowStart: win.windowStart,
      windowEnd: win.windowEnd,
      totalCandidateCount: allCandidates.length,
      visibleCount: visibleItems.length,
      filteredFutureCount,
      overflowNextDayCount,
      filteredPriorCount,
      filteredNoTimestampCount,
      zeroFutureLeakage: true,
    },
    periodCounts,
    summaryContext: researchMode ? null : zsxqRes.todaySummaryMeta,
    clusteringMeta: clustered.clusteringMeta,
    items: clustered.items,
    clusters: clustered.clusters,
    riskNoticeCount: clustered.items.filter((i) => i.isRiskNotice).length,
    tierCounts: {
      A: clustered.clusters.filter((c) => c.tier === 'A').length,
      B: clustered.clusters.filter((c) => c.tier === 'B').length,
      C: clustered.clusters.filter((c) => c.tier === 'C').length,
    },
    errors: sourceErrors,
  };

  if (options.persist !== false) {
    writeCatalystPool(pool, options);
  }

  return pool;
}

function getCatalystPoolFilePath(tradeDate, options = {}) {
  const date = String(tradeDate || todayShanghaiISO()).replace(/[^0-9-]/g, '');
  const dir = path.resolve(String(options.packetsDir || PATHS.packetsDir));
  return path.join(dir, `${date}_catalyst_pool.json`);
}

function writeCatalystPool(pool, options = {}) {
  const filePath = getCatalystPoolFilePath(pool.tradeDate, options);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify(pool, null, 2) + '\n', 'utf8');
  return filePath;
}

function readCachedCatalystPool(tradeDate, options = {}) {
  const filePath = getCatalystPoolFilePath(tradeDate, options);
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    // Older snapshots did not check card visibility and fabricated B grades.
    if (parsed?.schemaVersion !== SCHEMA_VERSION) return null;
    if (isResearchInstallerMode(options.isResearchInstaller) && parsed && typeof parsed === 'object') {
      const hasPrivateZsxq =
        parsed.privateArchiveIsolated !== true ||
        parsed.zsxqTodayAvailable === true ||
        Boolean(parsed.summaryContext) ||
        (Array.isArray(parsed.items) && parsed.items.some((it) => it && it.channel === 'zsxq_archive'));
      if (hasPrivateZsxq) {
        return null;
      }
      return {
        ...parsed,
        privateArchiveIsolated: true,
        archiveSourceExposed: false,
        archiveBaseDir: null,
        summaryContext: null,
      };
    }
    return parsed;
  } catch {
    return null;
  }
}

async function getDailyCatalystPool(tradeDate, options = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate || '').trim())
    ? String(tradeDate).trim()
    : todayShanghaiISO();
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const effectiveCutoff = options.cutoff || options.pitCutoff || options.asOfTimestamp || null;
  const cutoffMs = effectiveCutoff ? parseTimestampMs(effectiveCutoff, true) : null;
  const windowEndMs = Date.parse(`${date}T19:30:00+08:00`);
  const isSubWindowCutoff = cutoffMs !== null && Number.isFinite(cutoffMs) && cutoffMs < windowEndMs;

  if (!options.forceRefresh && !effectiveCutoff && !options.archiveBaseDir) {
    const cached = readCachedCatalystPool(date, options);
    if (cached && cached.tradeDate === date) {
      // If cached was preliminary and today's archive now exists, auto-upgrade
      if (cached.stage === 'post_close_preliminary' && !researchMode) {
        const res = resolveArchiveBaseDir(options);
        if (res.archiveBaseDir && fs.existsSync(path.join(res.archiveBaseDir, date))) {
          return refreshCatalystPool(date, options);
        }
      }
      return cached;
    }
  } else if (!options.forceRefresh && !isSubWindowCutoff && effectiveCutoff && !options.archiveBaseDir) {
    // effectiveCutoff >= 19:30 window end: cached full 19:30 pool is PIT-safe to reuse
    const cached = readCachedCatalystPool(date, options);
    if (cached && cached.tradeDate === date) {
      if (cached.stage === 'post_close_preliminary' && !researchMode) {
        const res = resolveArchiveBaseDir(options);
        if (res.archiveBaseDir && fs.existsSync(path.join(res.archiveBaseDir, date))) {
          return refreshCatalystPool(date, options);
        }
      }
      return cached;
    }
  }
  const hasExistingDiskCache = fs.existsSync(getCatalystPoolFilePath(date, options));
  const persist =
    options.persist !== undefined
      ? options.persist
      : !(isSubWindowCutoff || (researchMode && hasExistingDiskCache));
  return buildDailyCatalystPool({ ...options, tradeDate: date, persist });
}

async function refreshCatalystPool(tradeDate, options = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate || '').trim())
    ? String(tradeDate).trim()
    : todayShanghaiISO();
  const pool = await buildDailyCatalystPool({ ...options, tradeDate: date, persist: options.persist !== false });
  if (options.emitEvent !== false) {
    try {
      publishEvent('catalyst_pool_ready', {
        tradeDate: pool.tradeDate,
        stage: pool.stage,
        stageLabel: pool.stageLabel,
        zsxqTodayAvailable: pool.zsxqTodayAvailable,
        zsxqTodayPending: pool.zsxqTodayPending,
        clusterCount: pool.clusters.length,
        evidenceCount: pool.items.length,
        riskNoticeCount: pool.riskNoticeCount,
        generatedAt: pool.generatedAt,
      });
    } catch {
      // non-fatal
    }
  }
  return pool;
}

/**
 * 细粒度概念匹配辅助函数（供 Wave 2 p1-role-fetcher / market-fetcher / three-channel-scanner 复用）
 * 消灭宽泛申万二级（计算机设/IT服务Ⅱ/软件开发）或「未分类」，精准回溯具体细分题材并附 A/B/C 定性。
 */
function matchFineGrainedConcept({
  name = '',
  code = '',
  industryRaw = '',
  eastmoneyConcepts = [],
  text = '',
  catalystPool = null,
  cognitionCards = null,
} = {}) {
  const cleanCode = String(code || '').replace(/[^\d]/g, '').slice(-6);
  const cleanName = String(name || '').trim();
  const rawInd = String(industryRaw || '').trim();
  const emConcepts = Array.isArray(eastmoneyConcepts)
    ? eastmoneyConcepts.map((c) => String(c || '').trim()).filter(Boolean)
    : [];

  let matchedConcept = null;
  let source = 'raw_fallback';
  let confidence = 0.35;
  const matchedConcepts = [];

  const pushConcept = (c) => {
    if (c && !matchedConcepts.includes(c)) matchedConcepts.push(c);
  };

  // 1) Known fine-grained stock-to-concept mapping (prevents multi-topic market recap cross-contamination)
  let matchedCluster = null;
  const byCode = cleanCode ? STOCK_TO_CONCEPT_MAP.get(cleanCode) : null;
  const byName = cleanName ? STOCK_TO_CONCEPT_MAP.get(cleanName) : null;
  const knownMapped = (byCode && byCode.length ? byCode : byName) || [];
  if (knownMapped.length > 0) {
    // If multiple known concepts, prefer the one active in today's catalystPool
    let bestKnown = knownMapped[0];
    if (catalystPool && Array.isArray(catalystPool.clusters)) {
      const activeCluster = catalystPool.clusters.find(
        (cl) => cl.canonicalConcept && knownMapped.includes(cl.canonicalConcept)
      );
      if (activeCluster) {
        bestKnown = activeCluster.canonicalConcept;
        matchedCluster = activeCluster;
      }
    }
    matchedConcept = bestKnown;
    knownMapped.forEach(pushConcept);
    source = matchedCluster ? 'catalyst_pool' : 'stock_map';
    confidence = matchedCluster ? 0.95 : 0.88;
  }

  // 2) Check catalystPool clusters by highest stock mention count for unlisted/new stocks
  if (!matchedConcept && catalystPool && Array.isArray(catalystPool.clusters)) {
    let bestCl = null;
    let bestMentions = 0;
    for (const cl of catalystPool.clusters) {
      const hit = (cl.stocks || []).find(
        (s) => (cleanCode && s.code === cleanCode) || (cleanName && s.name === cleanName)
      );
      if (hit && cl.canonicalConcept && (hit.mentions || 1) > bestMentions) {
        bestMentions = hit.mentions || 1;
        bestCl = cl;
      }
    }
    if (bestCl) {
      matchedCluster = bestCl;
      matchedConcept = bestCl.canonicalConcept;
      pushConcept(bestCl.canonicalConcept);
      source = 'catalyst_pool';
      confidence = 0.92;
    }
  }

  // 3) Match eastmoney concept tags + text against FINE_CONCEPT_RULES
  const combinedText = [cleanName, cleanCode, rawInd, ...emConcepts, text].filter(Boolean).join(' ');
  const ext = extractStocksAndConcepts(combinedText);
  for (const c of ext.concepts) pushConcept(c);
  if (!matchedConcept && ext.primaryConcept) {
    matchedConcept = ext.primaryConcept;
    source = emConcepts.length > 0 ? 'eastmoney_concept' : 'keyword_rule';
    confidence = emConcepts.length > 0 ? 0.85 : 0.75;
  }

  // 4) Eastmoney specific concept fallback (non-generic)
  if (!matchedConcept && emConcepts.length > 0) {
    const specific = emConcepts.find((c) => !GENERIC_INDUSTRY_RE.test(c) && c.length >= 2);
    if (specific) {
      matchedConcept = specific;
      pushConcept(specific);
      source = 'eastmoney_concept';
      confidence = 0.72;
    }
  }

  // 5) Final fallback to industryRaw (if non-empty)
  if (!matchedConcept) {
    matchedConcept = rawInd || '待归类题材';
    source = 'raw_fallback';
    confidence = GENERIC_INDUSTRY_RE.test(matchedConcept) ? 0.2 : 0.45;
  }

  // Resolve matching cluster in catalystPool by concept name if not yet found
  if (!matchedCluster && catalystPool && Array.isArray(catalystPool.clusters)) {
    matchedCluster =
      catalystPool.clusters.find(
        (cl) => cl.theme === matchedConcept || cl.canonicalConcept === matchedConcept
      ) || null;
  }

  // Determine A/B/C tier
  let matchedCardIds = catalystPool?.schemaVersion === SCHEMA_VERSION && !Array.isArray(cognitionCards)
    ? eligibleCognitionCards(matchedCluster?.matchedCognitionCards || [], catalystPool).map(c => c.id)
    : [];
  let evidenceTier = matchedCardIds.length ? 'A' : hasEmpiricalCatalyst(matchedCluster) ? 'B' : 'C';
  let sourceIds = (matchedCluster?.itemIds || []).slice(0, 6);

  if (evidenceTier !== 'A' && Array.isArray(cognitionCards) && cognitionCards.length > 0) {
    const cogHits = matchCognitionCardsForText({
      theme: matchedConcept,
      text: combinedText,
      stocks: [{ code: cleanCode, name: cleanName }],
      cognitionCards: eligibleCognitionCards(cognitionCards, catalystPool),
      tradeDate: catalystPool?.tradeDate || todayShanghaiISO(),
    });
    if (cogHits.length > 0) {
      evidenceTier = 'A';
      matchedCardIds = cogHits.map((c) => c.id);
    }
  }

  const tierLabel =
    evidenceTier === 'A'
      ? 'A类·库内认知有根'
      : evidenceTier === 'B'
      ? 'B类·当日新增实证催化'
      : 'C类·纯筹码博弈';

  return {
    concept: matchedConcept,
    primaryConcept: matchedConcept,
    concepts: matchedConcepts.length > 0 ? matchedConcepts : [matchedConcept],
    industryRaw: rawInd || '未分类',
    source,
    confidence,
    evidenceTier,
    tierLabel,
    matchedCardIds,
    sourceIds,
    canStageToCognition: evidenceTier === 'B',
  };
}

function hasEmpiricalCatalyst(cluster) {
  return cluster?.tier === 'B' || cluster?.topEvidence?.some(e =>
    e.evidenceQuality === 'A_official' || e.evidenceQuality === 'B_institutional');
}

/**
 * 主题/涨停集群三级证据定性（A类·认知有根 / B类·当日实证催化 / C类·纯筹码博弈）
 */
function classifyThemeEvidenceTier(themeInput, { catalystPool = null, cognitionCards = null } = {}) {
  const theme = typeof themeInput === 'string' ? themeInput : String(themeInput?.theme || themeInput?.concept || themeInput?.industry || '');
  const stocks = Array.isArray(themeInput?.stocks) ? themeInput.stocks : [];
  const text = typeof themeInput === 'object' && themeInput?.text ? String(themeInput.text) : '';
  const tradeDate = catalystPool?.tradeDate || todayShanghaiISO();

  const cards = Array.isArray(cognitionCards) ? cognitionCards : loadCognitionCardsSafe({ skipWorkspaceLoad: false });

  // First try direct cluster match in catalystPool
  let matchedCluster = null;
  if (catalystPool && Array.isArray(catalystPool.clusters)) {
    const norm = theme.toLowerCase();
    matchedCluster =
      catalystPool.clusters.find(
        (cl) =>
          cl.theme === theme ||
          cl.canonicalConcept === theme ||
          (norm && cl.theme.toLowerCase().includes(norm)) ||
          (norm && norm.includes(cl.theme.toLowerCase()))
      ) || null;
    if (!matchedCluster && stocks.length > 0) {
      const names = new Set(stocks.map((s) => (typeof s === 'string' ? s : s?.name)).filter(Boolean));
      matchedCluster =
        catalystPool.clusters.find((cl) => (cl.stocks || []).some((st) => names.has(st.name))) || null;
    }
  }

  const matchedCognitionCards = matchCognitionCardsForText({
    theme: matchedCluster?.theme || theme,
    text: `${theme} ${text} ${matchedCluster?.summary || ''}`,
    stocks: stocks.length > 0 ? stocks : matchedCluster?.stocks || [],
    cognitionCards: eligibleCognitionCards(cards, catalystPool),
    tradeDate,
  });

  const matchedEvidence = matchedCluster?.topEvidence || [];
  const matchedEvidenceIds = matchedCluster?.itemIds || [];
  const hasEmpirical = hasEmpiricalCatalyst(matchedCluster);

  const tier = matchedCognitionCards.length > 0 ? 'A' : hasEmpirical ? 'B' : 'C';
  const tierLabel =
    tier === 'A'
      ? 'A类·库内认知有根'
      : tier === 'B'
      ? 'B类·当日新增实证催化'
      : 'C类·纯筹码博弈';

  return {
    theme: matchedCluster?.theme || theme,
    tier,
    tierLabel,
    matchedCognitionCards,
    matchedEvidenceIds: matchedEvidenceIds.slice(0, 8),
    matchedEvidence: matchedEvidence.slice(0, 5),
    canStageToCognition: tier === 'B',
    summary:
      tier === 'A'
        ? `命中既有认知卡 ${matchedCognitionCards.map((c) => c.id).join('/')}${matchedEvidenceIds.length ? ` + 当日催化 ${matchedEvidenceIds.slice(0, 3).join('/')}` : ''}`
        : tier === 'B'
        ? `当日新增实证催化 ${matchedEvidenceIds.slice(0, 4).join('/')}（可一键推送至认知库候选收件箱）`
        : '库内无认知卡且当日催化池无直接实证线索（纯筹码博弈）',
  };
}

/**
 * 供 market-fetcher.cjs 挂载于 packet.catalystPoolSummary 的轻量摘要对象
 */
function buildCatalystPoolSummary(pool) {
  if (!pool || typeof pool !== 'object') return null;
  return {
    schemaVersion: pool.schemaVersion || SCHEMA_VERSION,
    tradeDate: pool.tradeDate,
    stage: pool.stage,
    stageLabel: pool.stageLabel,
    zsxqTodayAvailable: Boolean(pool.zsxqTodayAvailable),
    zsxqTodayPending: Boolean(pool.zsxqTodayPending),
    privateArchiveIsolated: Boolean(pool.privateArchiveIsolated),
    pitCutoff: pool.pitAudit?.pitCutoff || null,
    filteredFutureCount: pool.pitAudit?.filteredFutureCount ?? 0,
    totalVisibleItems: pool.pitAudit?.visibleCount ?? 0,
    evidenceCount: Array.isArray(pool.items) ? pool.items.length : 0,
    clusterCount: Array.isArray(pool.clusters) ? pool.clusters.length : 0,
    riskNoticeCount: pool.riskNoticeCount ?? 0,
    tierCounts: pool.tierCounts || { A: 0, B: 0, C: 0 },
    periodCounts: pool.periodCounts || { pre_market: 0, intraday: 0, post_market: 0 },
    topThemes: (pool.clusters || []).slice(0, 10).map((c) => ({
      clusterId: c.clusterId,
      theme: c.theme,
      mentionCount: c.mentionCount,
      dedupedItemCount: c.dedupedItemCount,
      tier: c.tier,
      tierLabel: c.tierLabel,
      matchedCardIds: (c.matchedCognitionCards || []).map((k) => k.id),
      sourceIds: (c.itemIds || []).slice(0, 5),
      topStocks: (c.stocks || []).slice(0, 6),
    })),
    generatedAt: pool.generatedAt,
  };
}

module.exports = {
  SCHEMA_VERSION,
  FINE_CONCEPT_RULES,
  STOCK_TO_CONCEPT_MAP,
  buildTradingDayWindow,
  classifyPeriod,
  extractStocksAndConcepts,
  resolveArchiveBaseDir,
  buildDailyCatalystPool,
  getDailyCatalystPool,
  refreshCatalystPool,
  readCachedCatalystPool,
  writeCatalystPool,
  getCatalystPoolFilePath,
  matchFineGrainedConcept,
  classifyThemeEvidenceTier,
  buildCatalystPoolSummary,
};
