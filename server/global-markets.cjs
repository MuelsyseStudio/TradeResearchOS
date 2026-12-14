'use strict';

const { routeCryptoTickers, routeGlobalEquityQuotes } = require('./data-source-router.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { getMarketExtension } = require('./extensions/index.cjs');
const { fetchEastmoneyJson, isEastmoneyUrl } = require('./eastmoney-rate-limiter.cjs');
const { evaluateMarketSession } = require('./equity-session-calendar.cjs');

/**
 * 全球股票交易所 & 世界各地期货交易所统一市场协议层
 *
 * 实测直连零 API Key 覆盖：
 * - 股票交易所：A股(CN)、美股(US)、港股(HK)、台湾(TW/TWSE m:178)、韩国(KR/KRX m:177)、
 *              法国(FR/Euronext Paris m:186)、英国(UK/LSE m:155/156)、日本(JP/JPX m:176)、德国(DE/XETR m:185)
 * - 世界期货交易所：COMEX(101)、NYMEX(102)、CBOT/CME(103)、SGX(104)、ICE(108/112)、LME(109)、
 *                  SHFE上期所(113)、DCE大商所(114)、CZCE郑商所(115)、SGE上金所(118)、INE上期能源(142)、
 *                  CFFEX中金所(220)、GFEX广期所(225)、VIX/美债宏观锚(167/171)
 */

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const BASE_MARKET_KINDS = ['CN', 'US', 'HK', 'TW', 'KR', 'FR', 'UK', 'JP', 'DE', 'FUT'];
const BASE_CURRENCIES = ['CNY', 'USD', 'HKD', 'TWD', 'KRW', 'EUR', 'GBP', 'GBp', 'JPY', 'PTS'];

function getCryptoExt() {
  const ed = getEditionInfo();
  if (!ed.features.crypto) return null;
  return getMarketExtension('crypto');
}

function getValidMarketKinds() {
  const ext = getCryptoExt();
  return ext && Array.isArray(ext.extraMarketKinds)
    ? [...BASE_MARKET_KINDS, ...ext.extraMarketKinds]
    : [...BASE_MARKET_KINDS];
}

function getValidCurrencies() {
  const ext = getCryptoExt();
  return ext && Array.isArray(ext.extraCurrencies)
    ? [...BASE_CURRENCIES, ...ext.extraCurrencies]
    : [...BASE_CURRENCIES];
}

const VALID_MARKET_KINDS = getValidMarketKinds();
const VALID_CURRENCIES = getValidCurrencies();

const FUTURES_EXCHANGE_BY_MKT = {
  '101': { exchange: 'COMEX', labelZh: '纽约COMEX', labelEn: 'COMEX', currency: 'USD' },
  '102': { exchange: 'NYMEX', labelZh: '纽约NYMEX', labelEn: 'NYMEX', currency: 'USD' },
  '103': { exchange: 'CBOT', labelZh: '芝加哥CBOT/CME', labelEn: 'CBOT/CME', currency: 'USD' },
  '104': { exchange: 'SGX', labelZh: '新加坡SGX', labelEn: 'SGX', currency: 'USD' },
  '108': { exchange: 'ICE', labelZh: '洲际ICE', labelEn: 'ICE', currency: 'USD' },
  '109': { exchange: 'LME', labelZh: '伦敦LME', labelEn: 'LME', currency: 'USD' },
  '112': { exchange: 'ICE-EU', labelZh: '欧洲ICE', labelEn: 'ICE EU', currency: 'USD' },
  '113': { exchange: 'SHFE', labelZh: '上海期货SHFE', labelEn: 'SHFE', currency: 'CNY' },
  '114': { exchange: 'DCE', labelZh: '大连商品DCE', labelEn: 'DCE', currency: 'CNY' },
  '115': { exchange: 'CZCE', labelZh: '郑州商品CZCE', labelEn: 'CZCE', currency: 'CNY' },
  '118': { exchange: 'SGE', labelZh: '上海金交所SGE', labelEn: 'SGE', currency: 'CNY' },
  '142': { exchange: 'INE', labelZh: '上期能源INE', labelEn: 'INE', currency: 'CNY' },
  '220': { exchange: 'CFFEX', labelZh: '中金所CFFEX', labelEn: 'CFFEX', currency: 'CNY' },
  '225': { exchange: 'GFEX', labelZh: '广期所GFEX', labelEn: 'GFEX', currency: 'CNY' },
  '167': { exchange: 'CBOE', labelZh: 'CBOE波动率', labelEn: 'CBOE', currency: 'PTS' },
  '171': { exchange: 'UST', labelZh: '美国国债收益率', labelEn: 'US Treasury', currency: 'PTS' },
};

const CURATED_GLOBAL_STOCKS = [
  { secid: '105.AAPL', code: 'AAPL', secuCode: 'AAPL.US', name: '苹果', nameEn: 'Apple Inc.', marketKind: 'US', currency: 'USD', exchange: 'NASDAQ', group: '美股 · 纳斯达克', usF10Code: 'AAPL.O', classify: 'UsStock', aliases: ['aapl.us'] },
  // Taiwan (TWSE m:178)
  { secid: '178.2330', code: '2330', secuCode: '2330.TW', name: '台积电', nameEn: 'TSMC', marketKind: 'TW', currency: 'TWD', exchange: 'TWSE', group: '台股 · 台湾证交所', aliases: ['tsmc', 'taiwan semiconductor', '2330.tw', '台积电'] },
  { secid: '178.2317', code: '2317', secuCode: '2317.TW', name: '鸿海', nameEn: 'Hon Hai (Foxconn)', marketKind: 'TW', currency: 'TWD', exchange: 'TWSE', group: '台股 · 台湾证交所', aliases: ['foxconn', 'hon hai', '2317.tw', '鸿海', '富士康'] },
  { secid: '178.2454', code: '2454', secuCode: '2454.TW', name: '联发科', nameEn: 'MediaTek', marketKind: 'TW', currency: 'TWD', exchange: 'TWSE', group: '台股 · 台湾证交所', aliases: ['mediatek', '2454.tw', '联发科'] },
  { secid: '178.2308', code: '2308', secuCode: '2308.TW', name: '台达电', nameEn: 'Delta Electronics', marketKind: 'TW', currency: 'TWD', exchange: 'TWSE', group: '台股 · 台湾证交所', aliases: ['delta', '2308.tw', '台达电'] },
  { secid: '178.2382', code: '2382', secuCode: '2382.TW', name: '广达', nameEn: 'Quanta Computer', marketKind: 'TW', currency: 'TWD', exchange: 'TWSE', group: '台股 · 台湾证交所', aliases: ['quanta', '2382.tw', '广达'] },

  // Korea (KRX m:177)
  { secid: '177.005930', code: '005930', secuCode: '005930.KS', name: '三星电子', nameEn: 'Samsung Electronics', marketKind: 'KR', currency: 'KRW', exchange: 'KRX', group: '韩股 · 韩国交易所', aliases: ['samsung', '005930.ks', '三星', '三星电子'] },
  { secid: '177.000660', code: '000660', secuCode: '000660.KS', name: 'SK海力士', nameEn: 'SK Hynix', marketKind: 'KR', currency: 'KRW', exchange: 'KRX', group: '韩股 · 韩国交易所', aliases: ['sk hynix', 'hynix', '000660.ks', '海力士', 'sk海力士'] },
  { secid: '177.005380', code: '005380', secuCode: '005380.KS', name: '现代汽车', nameEn: 'Hyundai Motor', marketKind: 'KR', currency: 'KRW', exchange: 'KRX', group: '韩股 · 韩国交易所', aliases: ['hyundai', '005380.ks', '现代汽车'] },
  { secid: '177.035420', code: '035420', secuCode: '035420.KS', name: 'NAVER', nameEn: 'NAVER Corp', marketKind: 'KR', currency: 'KRW', exchange: 'KRX', group: '韩股 · 韩国交易所', aliases: ['naver', '035420.ks'] },
  { secid: '177.373220', code: '373220', secuCode: '373220.KS', name: 'LG新能源', nameEn: 'LG Energy Solution', marketKind: 'KR', currency: 'KRW', exchange: 'KRX', group: '韩股 · 韩国交易所', aliases: ['lg energy', 'lges', '373220.ks', 'lg新能源'] },

  // France (Euronext Paris m:186)
  { secid: '186.MC', code: 'MC', secuCode: 'MC.PA', name: '路易威登 LVMH', nameEn: 'LVMH Moet Hennessy', marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['lvmh', 'mc.pa', 'louis vuitton', '路易威登', '路威酩轩'] },
  { secid: '186.TTE', code: 'TTE', secuCode: 'TTE.PA', name: '道达尔能源', nameEn: 'TotalEnergies', marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['totalenergies', 'total', 'tte.pa', '道达尔'] },
  { secid: '186.OR', code: 'OR', secuCode: 'OR.PA', name: '欧莱雅', nameEn: "L'Oreal", marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['loreal', "l'oreal", 'or.pa', '欧莱雅'] },
  { secid: '186.SU', code: 'SU', secuCode: 'SU.PA', name: '施耐德电气', nameEn: 'Schneider Electric', marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['schneider', 'su.pa', '施耐德'] },
  { secid: '186.AIR', code: 'AIR', secuCode: 'AIR.PA', name: '空中客车', nameEn: 'Airbus SE', marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['airbus', 'air.pa', '空客', '空中客车'] },
  { secid: '186.RMS', code: 'RMS', secuCode: 'RMS.PA', name: '爱马仕', nameEn: 'Hermes International', marketKind: 'FR', currency: 'EUR', exchange: 'Euronext Paris', group: '法股 · 泛欧巴黎', aliases: ['hermes', 'rms.pa', '爱马仕'] },

  // UK (London Stock Exchange m:155)
  { secid: '155.SHEL', code: 'SHEL', secuCode: 'SHEL.L', name: '壳牌 (UK)', nameEn: 'Shell plc (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['shell', 'shel.l', '壳牌'] },
  { secid: '155.AZN', code: 'AZN', secuCode: 'AZN.L', name: '阿斯利康 (UK)', nameEn: 'AstraZeneca (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['astrazeneca', 'azn.l', '阿斯利康'] },
  { secid: '155.HSBA', code: 'HSBA', secuCode: 'HSBA.L', name: '汇丰控股 (UK)', nameEn: 'HSBC Holdings (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['hsbc', 'hsba.l', '汇丰', '汇丰控股'] },
  { secid: '155.ULVR', code: 'ULVR', secuCode: 'ULVR.L', name: '联合利华 (UK)', nameEn: 'Unilever (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['unilever', 'ulvr.l', '联合利华'] },
  { secid: '155.BP.', code: 'BP.', secuCode: 'BP.L', name: '英国石油 BP', nameEn: 'BP plc (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['bp', 'bp.l', '英国石油'] },
  { secid: '155.RIO', code: 'RIO', secuCode: 'RIO.L', name: '力拓 (UK)', nameEn: 'Rio Tinto (LSE)', marketKind: 'UK', currency: 'GBp', exchange: 'LSE', group: '英股 · 伦敦交易所', aliases: ['rio tinto', 'rio.l', '力拓'] },

  // Japan & Germany bonus global leaders
  { secid: '176.7203', code: '7203', secuCode: '7203.T', name: '丰田汽车', nameEn: 'Toyota Motor', marketKind: 'JP', currency: 'JPY', exchange: 'JPX', group: '日股 · 东京证交所', aliases: ['toyota', '7203.t', '丰田'] },
  { secid: '176.8035', code: '8035', secuCode: '8035.T', name: '东京电子', nameEn: 'Tokyo Electron', marketKind: 'JP', currency: 'JPY', exchange: 'JPX', group: '日股 · 东京证交所', aliases: ['tokyo electron', 'tel', '8035.t', '东京电子'] },
  { secid: '185.SAP', code: 'SAP', secuCode: 'SAP.DE', name: 'SAP SE', nameEn: 'SAP SE (XETRA)', marketKind: 'DE', currency: 'EUR', exchange: 'XETR', group: '德股 · 法兰克福', aliases: ['sap', 'sap.de'] },
  { secid: '185.SIE', code: 'SIE', secuCode: 'SIE.DE', name: '西门子', nameEn: 'Siemens AG', marketKind: 'DE', currency: 'EUR', exchange: 'XETR', group: '德股 · 法兰克福', aliases: ['siemens', 'sie.de', '西门子'] },
];

const CURATED_GLOBAL_FUTURES = [
  // Precious Metals
  { secid: '101.GC00Y', code: 'GC00Y', secuCode: 'COMEX.GC', name: 'COMEX黄金', nameEn: 'COMEX Gold', category: 'precious', categoryZh: '贵金属', categoryEn: 'Precious Metals', exchange: 'COMEX', currency: 'USD', aliases: ['gold', 'gc=f', 'comex黄金', '纽约金', '黄金'] },
  { secid: '101.SI00Y', code: 'SI00Y', secuCode: 'COMEX.SI', name: 'COMEX白银', nameEn: 'COMEX Silver', category: 'precious', categoryZh: '贵金属', categoryEn: 'Precious Metals', exchange: 'COMEX', currency: 'USD', aliases: ['silver', 'si=f', 'comex白银', '白银'] },
  { secid: '113.aum', code: 'aum', secuCode: 'SHFE.AU', name: '沪金主连', nameEn: 'SHFE Gold Continuous', category: 'precious', categoryZh: '贵金属', categoryEn: 'Precious Metals', exchange: 'SHFE', currency: 'CNY', aliases: ['shfe gold', '沪金', '黄金期货'] },
  { secid: '113.agm', code: 'agm', secuCode: 'SHFE.AG', name: '沪银主连', nameEn: 'SHFE Silver Continuous', category: 'precious', categoryZh: '贵金属', categoryEn: 'Precious Metals', exchange: 'SHFE', currency: 'CNY', aliases: ['shfe silver', '沪银'] },

  // Energy
  { secid: '102.CL00Y', code: 'CL00Y', secuCode: 'NYMEX.CL', name: 'WTI原油', nameEn: 'NYMEX WTI Crude', category: 'energy', categoryZh: '能源化工', categoryEn: 'Energy', exchange: 'NYMEX', currency: 'USD', aliases: ['wti', 'crude', 'oil', 'cl=f', '原油', '美油'] },
  { secid: '112.B00Y', code: 'B00Y', secuCode: 'ICE.BRENT', name: '布伦特原油', nameEn: 'ICE Brent Crude', category: 'energy', categoryZh: '能源化工', categoryEn: 'Energy', exchange: 'ICE', currency: 'USD', aliases: ['brent', 'bz=f', '布油', '布伦特原油'] },
  { secid: '102.NG00Y', code: 'NG00Y', secuCode: 'NYMEX.NG', name: 'NYMEX天然气', nameEn: 'NYMEX Natural Gas', category: 'energy', categoryZh: '能源化工', categoryEn: 'Energy', exchange: 'NYMEX', currency: 'USD', aliases: ['natural gas', 'ng=f', '天然气'] },
  { secid: '142.scm', code: 'scm', secuCode: 'INE.SC', name: 'INE原油主连', nameEn: 'INE Crude Oil', category: 'energy', categoryZh: '能源化工', categoryEn: 'Energy', exchange: 'INE', currency: 'CNY', aliases: ['ine crude', '上海原油', 'sc原油'] },

  // Industrial Metals & New Energy
  { secid: '101.HG00Y', code: 'HG00Y', secuCode: 'COMEX.HG', name: 'COMEX铜', nameEn: 'COMEX Copper', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'COMEX', currency: 'USD', aliases: ['copper', 'hg=f', '美铜', 'comex铜'] },
  { secid: '109.LCPT', code: 'LCPT', secuCode: 'LME.CA', name: 'LME伦铜3月', nameEn: 'LME Copper 3M', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'LME', currency: 'USD', aliases: ['lme copper', '伦铜', 'lcad', 'lcpt'] },
  { secid: '109.LZNT', code: 'LZNT', secuCode: 'LME.ZN', name: 'LME伦锌3月', nameEn: 'LME Zinc 3M', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'LME', currency: 'USD', aliases: ['lme zinc', '伦锌'] },
  { secid: '109.LTNT', code: 'LTNT', secuCode: 'LME.SN', name: 'LME伦锡3月', nameEn: 'LME Tin 3M', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'LME', currency: 'USD', aliases: ['lme tin', '伦锡'] },
  { secid: '113.cum', code: 'cum', secuCode: 'SHFE.CU', name: '沪铜主连', nameEn: 'SHFE Copper', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'SHFE', currency: 'CNY', aliases: ['shfe copper', '沪铜'] },
  { secid: '225.lcm', code: 'lcm', secuCode: 'GFEX.LC', name: '碳酸锂主连', nameEn: 'GFEX Lithium Carbonate', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'GFEX', currency: 'CNY', aliases: ['lithium', '碳酸锂'] },
  { secid: '114.im', code: 'im', secuCode: 'DCE.I', name: '铁矿石主连', nameEn: 'DCE Iron Ore', category: 'metals', categoryZh: '工业金属与新能源', categoryEn: 'Industrial Metals', exchange: 'DCE', currency: 'CNY', aliases: ['iron ore', '铁矿石'] },

  // Equity Index & Macro Futures
  { secid: '104.CN00Y', code: 'CN00Y', secuCode: 'SGX.A50', name: '富时A50期指', nameEn: 'SGX FTSE China A50', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'SGX', currency: 'PTS', aliases: ['a50', 'ftse a50', '富时a50', '新加坡a50'] },
  { secid: '103.YM00Y', code: 'YM00Y', secuCode: 'CBOT.YM', name: '小型道指期货', nameEn: 'E-mini Dow Futures', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'CBOT', currency: 'PTS', aliases: ['dow futures', 'ym=f', '道指期货'] },
  { secid: '103.NQ00Y', code: 'NQ00Y', secuCode: 'CME.NQ', name: '小型纳指期货', nameEn: 'E-mini Nasdaq 100', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'CME', currency: 'PTS', aliases: ['nasdaq futures', 'nq=f', '纳指期货'] },
  { secid: '103.ES00Y', code: 'ES00Y', secuCode: 'CME.ES', name: '小型标普期货', nameEn: 'E-mini S&P 500', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'CME', currency: 'PTS', aliases: ['sp500 futures', 'es=f', '标普期货'] },
  { secid: '167.VIX', code: 'VIX', secuCode: 'CBOE.VIX', name: 'VIX恐慌指数', nameEn: 'CBOE VIX Index', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'CBOE', currency: 'PTS', aliases: ['vix', '恐慌指数'] },
  { secid: '171.US10Y', code: 'US10Y', secuCode: 'UST.10Y', name: '美债10年收益率', nameEn: 'US 10Y Treasury Yield', category: 'index', categoryZh: '全球期指与宏观', categoryEn: 'Index & Macro', exchange: 'UST', currency: 'PTS', aliases: ['us10y', '10y yield', '美债', '十年美债'] },

  // Agriculture & Chemicals
  { secid: '103.ZS00Y', code: 'ZS00Y', secuCode: 'CBOT.ZS', name: 'CBOT大豆', nameEn: 'CBOT Soybeans', category: 'agri', categoryZh: '农产品与化工', categoryEn: 'Agriculture & Chem', exchange: 'CBOT', currency: 'USD', aliases: ['soybean', 'zs=f', '美豆', '大豆'] },
  { secid: '103.ZC00Y', code: 'ZC00Y', secuCode: 'CBOT.ZC', name: 'CBOT玉米', nameEn: 'CBOT Corn', category: 'agri', categoryZh: '农产品与化工', categoryEn: 'Agriculture & Chem', exchange: 'CBOT', currency: 'USD', aliases: ['corn', 'zc=f', '玉米'] },
  { secid: '115.MAM', code: 'MAM', secuCode: 'CZCE.MA', name: '甲醇主连', nameEn: 'CZCE Methanol', category: 'agri', categoryZh: '农产品与化工', categoryEn: 'Agriculture & Chem', exchange: 'CZCE', currency: 'CNY', aliases: ['methanol', '甲醇'] },
  { secid: '114.mm', code: 'mm', secuCode: 'DCE.M', name: '豆粕主连', nameEn: 'DCE Soybean Meal', category: 'agri', categoryZh: '农产品与化工', categoryEn: 'Agriculture & Chem', exchange: 'DCE', currency: 'CNY', aliases: ['soybean meal', '豆粕'] },
];

function getCuratedAll() {
  const ext = getCryptoExt();
  return [
    ...CURATED_GLOBAL_STOCKS,
    ...CURATED_GLOBAL_FUTURES.map((f) => ({
      ...f,
      marketKind: 'FUT',
      group: `全球期货 · ${f.exchange}`,
    })),
    ...(ext ? ext.curatedAssets : []),
  ];
}

function isUnsupportedAssetSecid(secid) {
  const s = String(secid || '').trim();
  if (!/^crypto\.[A-Za-z0-9_-]+$/i.test(s)) return false;
  return !getCryptoExt();
}

function isCryptoSecid(secid) {
  const ext = getCryptoExt();
  return ext ? ext.isCryptoSecid(secid) : false;
}

function cryptoPairFromSecid(secid) {
  const ext = getCryptoExt();
  return ext ? ext.cryptoPairFromSecid(secid) : '';
}

async function fetchCryptoTickers(pairs = null) {
  const ext = getCryptoExt();
  if (!ext) return new Map();
  const targetPairs = Array.isArray(pairs) && pairs.length > 0 ? pairs : ext.curatedAssets.map((c) => c.pair);
  return routeCryptoTickers(targetPairs, ext.fetchDefaultGateCryptoTickers);
}

async function fetchCryptoKlines(secid, timeframe = 'day', limit = 240) {
  const ext = getCryptoExt();
  if (!ext) return [];
  return ext.fetchCryptoKlines(secid, timeframe, limit);
}

function inferMarketMetaFromSecid(secid) {
  const clean = String(secid || '').trim();
  const curated = getCuratedAll().find((x) => x.secid.toLowerCase() === clean.toLowerCase());
  if (curated) {
    return {
      marketKind: curated.marketKind,
      currency: curated.currency,
      secuCode: curated.secuCode,
      code: curated.code,
      exchange: curated.exchange,
      name: curated.name,
      nameEn: curated.nameEn || curated.name,
    };
  }

  const ext = getCryptoExt();
  if (ext) {
    const extMeta = ext.inferCryptoMeta(clean);
    if (extMeta) return extMeta;
  }
  const [mktNum, ...rest] = clean.split('.');
  const code = rest.join('.');
  if (mktNum === '1') {
    return { marketKind: 'CN', currency: 'CNY', secuCode: `${code}.SH`, code, exchange: 'SSE' };
  }
  if (mktNum === '0') {
    const mkt = code.startsWith('4') || code.startsWith('8') || code.startsWith('92') ? 'BJ' : 'SZ';
    return { marketKind: 'CN', currency: 'CNY', secuCode: `${code}.${mkt}`, code, exchange: mkt === 'BJ' ? 'BSE' : 'SZSE' };
  }
  if (['105', '106', '107', '153'].includes(mktNum)) {
    const ex = mktNum === '105' ? 'NASDAQ' : mktNum === '106' ? 'NYSE' : mktNum === '107' ? 'AMEX' : 'OTC';
    return { marketKind: 'US', currency: 'USD', secuCode: `${code}.US`, code, exchange: ex };
  }
  if (mktNum === '116' || mktNum === '128') {
    return { marketKind: 'HK', currency: 'HKD', secuCode: `${code}.HK`, code, exchange: 'HKEX' };
  }
  if (mktNum === '178') {
    return { marketKind: 'TW', currency: 'TWD', secuCode: `${code}.TW`, code, exchange: 'TWSE' };
  }
  if (mktNum === '177') {
    return { marketKind: 'KR', currency: 'KRW', secuCode: `${code}.KS`, code, exchange: 'KRX' };
  }
  if (mktNum === '186') {
    return { marketKind: 'FR', currency: 'EUR', secuCode: `${code}.PA`, code, exchange: 'Euronext Paris' };
  }
  if (mktNum === '155' || mktNum === '156') {
    return { marketKind: 'UK', currency: 'GBp', secuCode: `${code}.L`, code, exchange: 'LSE' };
  }
  if (mktNum === '176') {
    return { marketKind: 'JP', currency: 'JPY', secuCode: `${code}.T`, code, exchange: 'JPX' };
  }
  if (mktNum === '185') {
    return { marketKind: 'DE', currency: 'EUR', secuCode: `${code}.DE`, code, exchange: 'XETR' };
  }
  if (FUTURES_EXCHANGE_BY_MKT[mktNum]) {
    const fm = FUTURES_EXCHANGE_BY_MKT[mktNum];
    return {
      marketKind: 'FUT',
      currency: fm.currency,
      secuCode: `${fm.exchange}.${code}`,
      code,
      exchange: fm.exchange,
    };
  }
  return { marketKind: 'CN', currency: 'CNY', secuCode: code, code, exchange: 'GLOBAL' };
}

function searchCuratedGlobalCatalog(query) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return [];
  const hits = [];
  for (const item of getCuratedAll()) {
    const hay = [
      item.secid,
      item.code,
      item.secuCode,
      item.name,
      item.nameEn || '',
      item.exchange || '',
      ...(item.aliases || []),
    ]
      .join(' ')
      .toLowerCase();
    if (hay.includes(q)) {
      hits.push({
        resolved: true,
        marketKind: item.marketKind,
        currency: item.currency,
        mktNum: item.secid.split('.')[0],
        secid: item.secid,
        code: item.code,
        market: item.exchange,
        secuCode: item.secuCode,
        f10Code: '',
        usF10Code: item.usF10Code || '',
        name: item.name,
        nameEn: item.nameEn || item.name,
        boardType: `${item.exchange} · ${item.marketKind === 'FUT' ? '期货' : item.marketKind}`,
        classify: item.classify || item.marketKind,
      });
    }
  }
  return hits;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

// ============================================================================
// Row-level Quote Provenance & Cross-Market Timing Warning (Phase 2 Lane A-1)
// ============================================================================

const QUOTE_TIME_KIND_LABELS = {
  direct_quote: '直接报价',
  intraday_last: '分时末点',
  prev_close: '上次收盘',
  time_unknown: '时点未知',
};

const PRICE_SOURCE_LABELS = {
  eastmoney_direct: '东财直接报价',
  tencent_intraday: '腾讯分时末点回退',
  sina_intraday: '新浪美股分时末点回退',
  eastmoney_intraday: '东财分时末点回退',
  crypto_intraday: '加密分时末点回退',
  cnbc_us_supplement: 'CNBC 美股公开补充',
  sina_us_supplement: '新浪美股公开补充',
  xueqiu_supplement: '雪球补充行情',
  xueqiu_cookie: '雪球行情源（复用 Cookie）',
  finnhub: 'Finnhub 自定义行情源',
  polygon_snapshot: 'Polygon Snapshot 行情源',
  polygon_prev: 'Polygon 上日聚合收盘源',
  alpha_vantage: 'Alpha Vantage 行情源',
  custom_global: '自定义全球行情源',
  custom_ws: '自定义 WebSocket 行情源',
  custom_provider: '自定义行情源',
  crypto_ticker: '加密现货行情通道',
  kline_close_fallback: 'K 线末根收盘回退',
  replay_muted: '历史回放态（已静默实时源）',
  unavailable: '暂无可用行情',
};

const MARKET_TIMEZONE_BY_KIND = {
  CN: 'Asia/Shanghai',
  HK: 'Asia/Hong_Kong',
  US: 'America/New_York',
  TW: 'Asia/Taipei',
  KR: 'Asia/Seoul',
  JP: 'Asia/Tokyo',
  FR: 'Europe/Paris',
  UK: 'Europe/London',
  DE: 'Europe/Berlin',
  CRYPTO: 'UTC',
};

const FUTURES_TIMEZONE_BY_EXCHANGE = {
  SHFE: 'Asia/Shanghai',
  DCE: 'Asia/Shanghai',
  CZCE: 'Asia/Shanghai',
  SGE: 'Asia/Shanghai',
  INE: 'Asia/Shanghai',
  CFFEX: 'Asia/Shanghai',
  GFEX: 'Asia/Shanghai',
  SGX: 'Asia/Singapore',
  LME: 'Europe/London',
  'ICE-EU': 'Europe/London',
  COMEX: 'America/New_York',
  NYMEX: 'America/New_York',
  CBOT: 'America/New_York',
  CME: 'America/New_York',
  ICE: 'America/New_York',
  CBOE: 'America/New_York',
  UST: 'America/New_York',
};

const provTzFmtCache = new Map();
function getProvTzFormatter(timeZone) {
  const tz = String(timeZone || 'UTC');
  let fmt = provTzFmtCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    provTzFmtCache.set(tz, fmt);
  }
  return fmt;
}

function isValidIsoDateStr(str) {
  if (typeof str !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(str)) return false;
  const [y, m, d] = str.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function getQuoteTimezoneForMarket(marketKind, exchangeOrSecid = '') {
  const mk = String(marketKind || '').trim().toUpperCase();
  if (MARKET_TIMEZONE_BY_KIND[mk]) return MARKET_TIMEZONE_BY_KIND[mk];
  if (mk === 'FUT') {
    const ex = String(exchangeOrSecid || '').trim().toUpperCase();
    if (FUTURES_TIMEZONE_BY_EXCHANGE[ex]) return FUTURES_TIMEZONE_BY_EXCHANGE[ex];
    const mktNum = String(exchangeOrSecid || '').split('.')[0];
    if (FUTURES_EXCHANGE_BY_MKT[mktNum]) {
      const mappedEx = FUTURES_EXCHANGE_BY_MKT[mktNum].exchange;
      if (FUTURES_TIMEZONE_BY_EXCHANGE[mappedEx]) return FUTURES_TIMEZONE_BY_EXCHANGE[mappedEx];
    }
    return 'America/New_York';
  }
  return 'UTC';
}

function formatOffsetStr(offsetMin, timeZone) {
  if (timeZone === 'UTC' && offsetMin === 0) return 'Z';
  const pad = (x) => String(x).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  return `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
}

function getTzLocalParts(epochMs, timeZone) {
  const parts = getProvTzFormatter(timeZone).formatToParts(new Date(epochMs));
  const byType = {};
  for (const p of parts) {
    if (p.type !== 'literal') byType[p.type] = p.value;
  }
  const hour = Number(byType.hour === '24' ? 0 : byType.hour);
  const minute = Number(byType.minute);
  const second = Number(byType.second);
  const localAsUtcMs = Date.UTC(
    Number(byType.year),
    Number(byType.month) - 1,
    Number(byType.day),
    hour,
    minute,
    second
  );
  return { year: byType.year, month: byType.month, day: byType.day, hour, minute, second, localAsUtcMs };
}

function formatEpochInTimeZone(epochInput, timeZone = 'Asia/Shanghai') {
  if (epochInput === null || epochInput === undefined || epochInput === '' || epochInput === '-' || typeof epochInput === 'boolean') {
    return null;
  }
  const n = Number(epochInput);
  if (!Number.isFinite(n) || n <= 0) return null;
  let ms = n;
  if (n >= 1e17) ms = Math.trunc(n / 1e6);
  else if (n >= 1e14) ms = Math.trunc(n / 1e3);
  else if (n < 1e12) ms = Math.trunc(n * 1000);
  // Reject pre-2000 placeholder timestamps (0, small integers, etc.)
  if (ms < 946684800000) return null;
  const tz = String(timeZone || 'UTC');
  try {
    const p = getTzLocalParts(ms, tz);
    const offsetMin = Math.round((p.localAsUtcMs - Math.floor(ms / 1000) * 1000) / 60000);
    const pad = (x) => String(x).padStart(2, '0');
    return `${p.year}-${p.month}-${p.day}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}${formatOffsetStr(offsetMin, tz)}`;
  } catch {
    return null;
  }
}

function parseIsoWithOffset(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(s)) return null;
  const ms = Date.parse(s);
  if (!Number.isFinite(ms) || ms < 946684800000) return null;
  const m = s.match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}:\d{2})$/);
  return m ? `${m[1]}${m[2]}` : s;
}

function combineDateAndTimeInTimeZone(dateStr, timeStr, timeZone = 'Asia/Shanghai') {
  if (!isValidIsoDateStr(dateStr)) return null;
  const tm = String(timeStr || '').trim().match(/^(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!tm) return null;
  const hh = Number(tm[1]);
  const mm = Number(tm[2]);
  const ss = Number(tm[3] || 0);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59 || ss < 0 || ss > 59) return null;
  const [y, mo, da] = dateStr.split('-').map(Number);
  const tz = String(timeZone || 'UTC');
  try {
    const guessUtc = Date.UTC(y, mo - 1, da, hh, mm, ss);
    const p1 = getTzLocalParts(guessUtc, tz);
    const off1 = Math.round((p1.localAsUtcMs - guessUtc) / 60000);
    const refinedUtc = guessUtc - off1 * 60000;
    const p2 = getTzLocalParts(refinedUtc, tz);
    const off2 = Math.round((p2.localAsUtcMs - refinedUtc) / 60000);
    const pad = (x) => String(x).padStart(2, '0');
    return `${dateStr}T${pad(hh)}:${pad(mm)}:${pad(ss)}${formatOffsetStr(off2, tz)}`;
  } catch {
    return null;
  }
}

function parseEastmoneyDateField(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === '-' || raw === 0 || raw === '0') return null;
  const s = String(raw).trim();
  if (/^\d{8}$/.test(s)) {
    const iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
    return isValidIsoDateStr(iso) ? iso : null;
  }
  const m = s.match(/^(\d{4})[-/](\d{2})[-/](\d{2})$/);
  if (m) {
    const iso = `${m[1]}-${m[2]}-${m[3]}`;
    return isValidIsoDateStr(iso) ? iso : null;
  }
  return null;
}

const EASTMONEY_F292_MAP = {
  1: { closed: false, timeKind: 'direct_quote', note: '集合竞价/盘前' },
  2: { closed: false, timeKind: 'direct_quote', note: null },
  3: { closed: false, timeKind: 'direct_quote', note: '午间休市' },
  4: { closed: true, timeKind: 'prev_close', note: '已收盘' },
  5: { closed: true, timeKind: 'prev_close', note: '休市' },
  6: { closed: true, timeKind: 'prev_close', note: '停牌' },
  7: { closed: true, timeKind: 'prev_close', note: '退市' },
  8: { closed: true, timeKind: 'prev_close', note: '临时停牌' },
  10: { closed: false, timeKind: 'direct_quote', note: '盘前交易' },
  11: { closed: false, timeKind: 'direct_quote', note: '盘后交易' },
  13: { closed: true, timeKind: 'prev_close', note: '已收盘（盘后定盘）' },
  14: { closed: true, timeKind: 'prev_close', note: '休市' },
};

function classifySessionClosedState(marketKind, quoteDate, now = new Date()) {
  const mk = String(marketKind || '').trim().toUpperCase();
  if (mk === 'CRYPTO') {
    return { isMarketClosed: false, timeKind: 'direct_quote', note: null };
  }
  if (!['CN', 'HK', 'US'].includes(mk)) {
    return { isMarketClosed: null, timeKind: 'direct_quote', note: null };
  }
  try {
    const session = evaluateMarketSession({ market: mk, now });
    if (session.status === 'unknown_calendar') {
      return { isMarketClosed: null, timeKind: 'direct_quote', note: '交易日历待核' };
    }
    if (session.status === 'open') {
      if (quoteDate && session.localDate && quoteDate < session.localDate) {
        return { isMarketClosed: true, timeKind: 'prev_close', note: '非当日最新成交（停牌或上一收盘）' };
      }
      return { isMarketClosed: false, timeKind: 'direct_quote', note: null };
    }
    if (session.phase === 'lunch') {
      if (quoteDate && session.localDate && quoteDate < session.localDate) {
        return { isMarketClosed: true, timeKind: 'prev_close', note: '上一收盘' };
      }
      return { isMarketClosed: false, timeKind: 'direct_quote', note: '午间休市' };
    }
    const note = session.phase === 'preopen' ? '盘前未开盘（上一收盘）' : '已收盘';
    return { isMarketClosed: true, timeKind: 'prev_close', note };
  } catch {
    return { isMarketClosed: null, timeKind: 'direct_quote', note: null };
  }
}

function makeProvenance({
  timeKind = 'time_unknown',
  quoteTime = null,
  quoteDate = null,
  quoteTimezone = null,
  priceSource = 'unavailable',
  priceSourceLabel = null,
  fallbackChain = [],
  isMarketClosed = null,
  note = null,
} = {}) {
  const safeKind = Object.prototype.hasOwnProperty.call(QUOTE_TIME_KIND_LABELS, timeKind)
    ? timeKind
    : 'time_unknown';
  return {
    timeKind: safeKind,
    timeKindLabel: QUOTE_TIME_KIND_LABELS[safeKind],
    quoteTime: safeKind === 'time_unknown' ? null : quoteTime || null,
    quoteDate: quoteDate && isValidIsoDateStr(quoteDate) ? quoteDate : null,
    quoteTimezone: quoteTimezone || null,
    priceSource: priceSource || 'unavailable',
    priceSourceLabel: priceSourceLabel || PRICE_SOURCE_LABELS[priceSource] || priceSource || '未知来源',
    fallbackChain: Array.isArray(fallbackChain) ? fallbackChain.filter(Boolean) : [],
    isMarketClosed: typeof isMarketClosed === 'boolean' ? isMarketClosed : null,
    note: note || null,
  };
}

function buildWatchlistRowProvenance({
  item = {},
  price = null,
  emRow = null,
  customQuote = null,
  intraday = null,
  usFree = null,
  xueqiu = null,
  cryptoLive = null,
  klineFallbackDate = null,
  selectedSource = null, // 'eastmoney_direct' | 'intraday_last' | 'us_free' | 'xueqiu' | 'custom' | 'crypto' | 'kline_close_fallback' | 'none'
  fallbackChain = [],
  now = new Date(),
} = {}) {
  const marketKind = String(item.marketKind || '').trim().toUpperCase() || 'CN';
  const tz = getQuoteTimezoneForMarket(marketKind, item.exchange || item.secid || '');

  // 1. Crypto
  if (selectedSource === 'crypto') {
    const rawTs = cryptoLive?.quoteTime ?? cryptoLive?.timestamp ?? cryptoLive?.ts ?? null;
    const quoteTime =
      typeof rawTs === 'string' ? parseIsoWithOffset(rawTs) : formatEpochInTimeZone(rawTs, 'UTC');
    const quoteDate = quoteTime ? quoteTime.slice(0, 10) : parseEastmoneyDateField(cryptoLive?.barDate || cryptoLive?.quoteDate);
    if (quoteTime) {
      return makeProvenance({
        timeKind: 'direct_quote',
        quoteTime,
        quoteDate,
        quoteTimezone: 'UTC',
        priceSource: cryptoLive?.priceSource || 'crypto_ticker',
        fallbackChain,
        isMarketClosed: false,
        note: null,
      });
    }
    return makeProvenance({
      timeKind: 'time_unknown',
      quoteTime: null,
      quoteDate,
      quoteTimezone: 'UTC',
      priceSource: cryptoLive?.priceSource || 'crypto_ticker',
      fallbackChain,
      isMarketClosed: false,
      note: '加密行情通道未返回可核验时间戳',
    });
  }

  // 2. Custom primary source (Finnhub / Polygon / Alpha Vantage / Xueqiu cookie / custom HTTP / WS)
  if (selectedSource === 'custom' && customQuote) {
    const providerKey = String(customQuote.provider || (customQuote.sourceTier === 'custom_ws' ? 'custom_ws' : 'custom_provider'));
    const customTz = customQuote.quoteTimezone || tz;
    const rawTs = customQuote.quoteTime ?? customQuote.timestamp ?? null;
    const quoteTime =
      typeof rawTs === 'string' ? parseIsoWithOffset(rawTs) : formatEpochInTimeZone(rawTs, customTz);
    const quoteDate =
      parseEastmoneyDateField(customQuote.quoteDate ?? customQuote.barDate) ||
      (quoteTime ? quoteTime.slice(0, 10) : null);

    if (!quoteTime) {
      return makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate,
        quoteTimezone: customTz,
        priceSource: providerKey,
        fallbackChain,
        isMarketClosed: customQuote.isPrevClose ? true : null,
        note: customQuote.quoteNote || '自定义主源未返回可核验时间戳',
      });
    }

    if (customQuote.isPrevClose) {
      return makeProvenance({
        timeKind: 'prev_close',
        quoteTime,
        quoteDate,
        quoteTimezone: customTz,
        priceSource: providerKey,
        fallbackChain,
        isMarketClosed: true,
        note: customQuote.quoteNote || '上一交易日收盘聚合口径',
      });
    }

    const calState = classifySessionClosedState(marketKind, quoteDate, now);
    return makeProvenance({
      timeKind: calState.timeKind,
      quoteTime,
      quoteDate,
      quoteTimezone: customTz,
      priceSource: providerKey,
      fallbackChain,
      isMarketClosed: calState.isMarketClosed,
      note: customQuote.quoteNote || calState.note,
    });
  }

  // 3. EastMoney direct quote
  if (selectedSource === 'eastmoney_direct' && emRow) {
    const f124Valid = formatEpochInTimeZone(emRow.f124, tz);
    const f297Date = parseEastmoneyDateField(emRow.f297);
    const quoteDate = f297Date || (f124Valid ? f124Valid.slice(0, 10) : null);
    const f292Num = emRow.f292 !== undefined && emRow.f292 !== null && emRow.f292 !== '' && emRow.f292 !== '-' ? Number(emRow.f292) : null;
    const f292Info = Number.isInteger(f292Num) && EASTMONEY_F292_MAP[f292Num] ? EASTMONEY_F292_MAP[f292Num] : null;

    if (!f124Valid) {
      return makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate,
        quoteTimezone: tz,
        priceSource: 'eastmoney_direct',
        fallbackChain,
        isMarketClosed: f292Info ? f292Info.closed : null,
        note: '上游未返回可核验逐股时间戳 (f124 缺失)',
      });
    }

    if (f292Info) {
      // Even if f292 says open, check whether quoteDate is stale vs trading day calendar
      if (!f292Info.closed && ['CN', 'HK', 'US'].includes(marketKind)) {
        const calState = classifySessionClosedState(marketKind, quoteDate, now);
        if (calState.isMarketClosed && calState.timeKind === 'prev_close' && quoteDate) {
          // If exchange explicitly reports active session (f292=2/1/10/11) and quoteDate matches localDate, trust direct_quote
          const session = evaluateMarketSession({ market: marketKind, now });
          if (session.localDate && quoteDate < session.localDate) {
            return makeProvenance({
              timeKind: 'prev_close',
              quoteTime: f124Valid,
              quoteDate,
              quoteTimezone: tz,
              priceSource: 'eastmoney_direct',
              fallbackChain,
              isMarketClosed: true,
              note: '报价交易日早于当前交易日（上一收盘）',
            });
          }
        }
      }
      return makeProvenance({
        timeKind: f292Info.timeKind,
        quoteTime: f124Valid,
        quoteDate,
        quoteTimezone: tz,
        priceSource: 'eastmoney_direct',
        fallbackChain,
        isMarketClosed: f292Info.closed,
        note: f292Info.note,
      });
    }

    const calState = classifySessionClosedState(marketKind, quoteDate, now);
    return makeProvenance({
      timeKind: calState.timeKind,
      quoteTime: f124Valid,
      quoteDate,
      quoteTimezone: tz,
      priceSource: 'eastmoney_direct',
      fallbackChain,
      isMarketClosed: calState.isMarketClosed,
      note: calState.note,
    });
  }

  // 4. Intraday last point fallback
  if (selectedSource === 'intraday_last' && intraday) {
    const intraSource = intraday.source || (marketKind === 'US' ? 'sina_intraday' : marketKind === 'CRYPTO' ? 'crypto_intraday' : 'tencent_intraday');
    const verifiedDate =
      intraday.tradeDateVerified !== false && isValidIsoDateStr(intraday.tradeDate) ? intraday.tradeDate : null;
    const lastTime = typeof intraday.lastTime === 'string' ? intraday.lastTime.trim() : '';
    const quoteTime = verifiedDate && lastTime ? combineDateAndTimeInTimeZone(verifiedDate, lastTime, tz) : null;
    const calState = classifySessionClosedState(marketKind, verifiedDate, now);
    if (quoteTime) {
      return makeProvenance({
        timeKind: 'intraday_last',
        quoteTime,
        quoteDate: verifiedDate,
        quoteTimezone: tz,
        priceSource: intraSource,
        fallbackChain,
        isMarketClosed: calState.isMarketClosed,
        note: '直接报价缺失，已回退至分时曲线末点',
      });
    }
    return makeProvenance({
      timeKind: 'time_unknown',
      quoteTime: null,
      quoteDate: verifiedDate,
      quoteTimezone: tz,
      priceSource: intraSource,
      fallbackChain,
      isMarketClosed: calState.isMarketClosed,
      note: '分时回退缺少可核验交易日期或末点时刻',
    });
  }

  // 5. US Free Supplement (CNBC / Sina)
  if (selectedSource === 'us_free' && usFree) {
    const srcKey = usFree.source === 'sina' ? 'sina_us_supplement' : 'cnbc_us_supplement';
    const quoteTime = parseIsoWithOffset(usFree.quoteTime);
    const quoteDate = parseEastmoneyDateField(usFree.quoteDate) || (quoteTime ? quoteTime.slice(0, 10) : null);
    if (!quoteTime) {
      return makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate,
        quoteTimezone: usFree.quoteTimezone || 'America/New_York',
        priceSource: srcKey,
        fallbackChain,
        isMarketClosed: null,
        note: '美股公开补充源未返回可核验时间戳',
      });
    }
    const rawSt = String(usFree.rawMarketStatus || '').toUpperCase();
    if (rawSt === 'CLOSED') {
      return makeProvenance({
        timeKind: 'prev_close',
        quoteTime,
        quoteDate,
        quoteTimezone: usFree.quoteTimezone || 'America/New_York',
        priceSource: srcKey,
        fallbackChain,
        isMarketClosed: true,
        note: '美股休市（CNBC）',
      });
    }
    if (rawSt === 'PRE_MKT' || rawSt === 'POST_MKT' || rawSt === 'AFTER_HOURS' || rawSt === 'REG_MKT') {
      const noteMap = { PRE_MKT: '美股盘前交易（CNBC）', POST_MKT: '美股盘后交易（CNBC）', AFTER_HOURS: '美股盘后交易（CNBC）', REG_MKT: null };
      return makeProvenance({
        timeKind: 'direct_quote',
        quoteTime,
        quoteDate,
        quoteTimezone: usFree.quoteTimezone || 'America/New_York',
        priceSource: srcKey,
        fallbackChain,
        isMarketClosed: false,
        note: noteMap[rawSt] ?? null,
      });
    }
    const calState = classifySessionClosedState('US', quoteDate, now);
    return makeProvenance({
      timeKind: calState.timeKind,
      quoteTime,
      quoteDate,
      quoteTimezone: usFree.quoteTimezone || 'America/New_York',
      priceSource: srcKey,
      fallbackChain,
      isMarketClosed: calState.isMarketClosed,
      note: calState.note,
    });
  }

  // 6. Xueqiu Supplement
  if (selectedSource === 'xueqiu' && xueqiu) {
    const xqTz = xueqiu.quoteTimezone || tz;
    const quoteTime =
      parseIsoWithOffset(xueqiu.quoteTime) ||
      (xueqiu.rawTimestamp != null ? formatEpochInTimeZone(xueqiu.rawTimestamp, xqTz) : null);
    const quoteDate = parseEastmoneyDateField(xueqiu.quoteDate) || (quoteTime ? quoteTime.slice(0, 10) : null);
    if (!quoteTime) {
      return makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate,
        quoteTimezone: xqTz,
        priceSource: 'xueqiu_supplement',
        fallbackChain,
        isMarketClosed: null,
        note: '雪球补充源未返回可核验时间戳',
      });
    }
    const statusId = Number(xueqiu.marketStatusId);
    const isClosedByXq = xueqiu.extendedSession === 'closed' || statusId === 8 || /休市|已收盘/i.test(String(xueqiu.marketStatus || ''));
    const isActiveByXq =
      ['regular', 'pre', 'post', 'overnight'].includes(xueqiu.extendedSession) ||
      [2, 5, 7, 9].includes(statusId);
    if (isClosedByXq) {
      return makeProvenance({
        timeKind: 'prev_close',
        quoteTime,
        quoteDate,
        quoteTimezone: xqTz,
        priceSource: 'xueqiu_supplement',
        fallbackChain,
        isMarketClosed: true,
        note: xueqiu.marketStatus || '休市',
      });
    }
    if (isActiveByXq) {
      return makeProvenance({
        timeKind: 'direct_quote',
        quoteTime,
        quoteDate,
        quoteTimezone: xqTz,
        priceSource: 'xueqiu_supplement',
        fallbackChain,
        isMarketClosed: false,
        note: xueqiu.extendedLabel && xueqiu.extendedSession !== 'regular' ? `雪球${xueqiu.extendedLabel}` : null,
      });
    }
    const calState = classifySessionClosedState(marketKind, quoteDate, now);
    return makeProvenance({
      timeKind: calState.timeKind,
      quoteTime,
      quoteDate,
      quoteTimezone: xqTz,
      priceSource: 'xueqiu_supplement',
      fallbackChain,
      isMarketClosed: calState.isMarketClosed,
      note: calState.note,
    });
  }

  // 7. Kline close fallback (used by detail chart when direct quote is absent)
  if (selectedSource === 'kline_close_fallback') {
    const kDate = parseEastmoneyDateField(klineFallbackDate);
    return makeProvenance({
      timeKind: 'time_unknown',
      quoteTime: null,
      quoteDate: kDate,
      quoteTimezone: tz,
      priceSource: 'kline_close_fallback',
      fallbackChain,
      isMarketClosed: true,
      note: kDate ? `直接报价缺失，已回退至 ${kDate} K线收盘价` : '直接报价缺失，已回退至最近K线收盘价',
    });
  }

  // 8. Unavailable / price missing
  return makeProvenance({
    timeKind: 'time_unknown',
    quoteTime: null,
    quoteDate: null,
    quoteTimezone: tz,
    priceSource: price != null ? 'unknown' : 'unavailable',
    fallbackChain,
    isMarketClosed: null,
    note: price != null ? '上游未返回可核验行情时间戳' : '暂无可用行情',
  });
}

function buildCrossPairTimingWarning(usLegs = [], cnLegs = []) {
  const validUs = (Array.isArray(usLegs) ? usLegs : []).filter(Boolean);
  const validCn = (Array.isArray(cnLegs) ? cnLegs : []).filter(Boolean);
  const allLegs = [...validUs, ...validCn];

  const extractDates = (legs) =>
    Array.from(
      new Set(
        legs
          .map((x) => x?.quoteProvenance?.quoteDate || (isValidIsoDateStr(x?.barDate) ? x.barDate : null))
          .filter((d) => isValidIsoDateStr(d))
      )
    ).sort();

  const usDates = extractDates(validUs);
  const cnDates = extractDates(validCn);

  const hasUnknownLeg = allLegs.some((x) => {
    if (x.price == null && x.pct == null) return true;
    const prov = x.quoteProvenance;
    if (!prov) return true;
    return prov.timeKind === 'time_unknown';
  });
  const hasFallbackLeg = allLegs.some((x) => {
    const prov = x.quoteProvenance;
    if (!prov) return false;
    return prov.timeKind === 'intraday_last' || (Array.isArray(prov.fallbackChain) && prov.fallbackChain.length > 0);
  });

  if (validUs.length === 0 || validCn.length === 0) {
    return {
      level: 'none',
      reason: null,
      usDates,
      cnDates,
      hasUnknownLeg: false,
      hasFallbackLeg: false,
    };
  }

  const sameSideMixedDates = usDates.length > 1 || cnDates.length > 1;
  const crossDateDiff =
    usDates.length > 0 &&
    cnDates.length > 0 &&
    (usDates.length !== cnDates.length || usDates.some((d, i) => d !== cnDates[i]));

  const usClosedFlags = new Set(validUs.map((x) => x?.quoteProvenance?.isMarketClosed).filter((v) => typeof v === 'boolean'));
  const cnClosedFlags = new Set(validCn.map((x) => x?.quoteProvenance?.isMarketClosed).filter((v) => typeof v === 'boolean'));
  const sessionMismatch =
    usClosedFlags.size === 1 &&
    cnClosedFlags.size === 1 &&
    [...usClosedFlags][0] !== [...cnClosedFlags][0];

  const warnReasons = [];
  if (hasUnknownLeg) warnReasons.push('含时点未知腿');
  if (hasFallbackLeg) warnReasons.push('含分时回退/备源补价腿');
  if (sameSideMixedDates) warnReasons.push('同侧成分存在跨日口径不一致');

  if (warnReasons.length > 0) {
    if (crossDateDiff) {
      warnReasons.push(`跨日口径差异（美股 ${usDates.join('/')} vs A股 ${cnDates.join('/')}）`);
    }
    return {
      level: 'warn',
      reason: warnReasons.join('；'),
      usDates,
      cnDates,
      hasUnknownLeg,
      hasFallbackLeg,
    };
  }

  if (crossDateDiff) {
    return {
      level: 'info',
      reason: `中美两腿交易日不同（美股 ${usDates.join('/')} vs A股 ${cnDates.join('/')}）`,
      usDates,
      cnDates,
      hasUnknownLeg,
      hasFallbackLeg,
    };
  }

  if (sessionMismatch) {
    return {
      level: 'info',
      reason: '中美两腿盘态不同步（一侧已收盘、一侧交易中）',
      usDates,
      cnDates,
      hasUnknownLeg,
      hasFallbackLeg,
    };
  }

  return {
    level: 'none',
    reason: null,
    usDates,
    cnDates,
    hasUnknownLeg,
    hasFallbackLeg,
  };
}

async function fetchJson(url, timeoutMs = 8000) {
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, { headers: HEADERS, timeoutMs });
  }
  const res = await fetch(url, { headers: HEADERS, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

/**
 * 拉取全球期货大宗 + 亚欧美核心个股实时矩阵看板
 */
async function fetchGlobalMarketsOverview(options = {}) {
  const fetchedAt = new Date().toISOString();
  const ext = getCryptoExt();
  const replayCutoff =
    options?.replayAsOfDate || options?.asOfDate
      ? String(options.replayAsOfDate || options.asOfDate).trim().replace(/\//g, '-').slice(0, 10)
      : null;
  const replayBlocked = Boolean(
    replayCutoff || options?.replayOnly === true || options?.isReplaying === true || options?.replayActive === true
  );
  if (replayBlocked) {
    const muteItem = (item) => ({
      ...item,
      price: null,
      pct: null,
      chg: null,
      high: null,
      low: null,
      open: null,
      preClose: null,
      volume: null,
      amplitudePct: null,
      barDate: null,
      quoteNote: replayCutoff ? `历史回放态（截至 ${replayCutoff}）已静默实时行情` : '历史回放态已静默实时行情',
      sourceTier: 'replay_muted',
      extendedQuote: null,
      xueqiuFollowers: null,
      quoteProvenance: makeProvenance({
        timeKind: 'time_unknown',
        quoteTime: null,
        quoteDate: null,
        quoteTimezone: getQuoteTimezoneForMarket(item.marketKind, item.exchange || item.secid),
        priceSource: 'replay_muted',
        note: replayCutoff ? `回放截点 ${replayCutoff}，严禁返回未来实时行情` : '回放态严禁返回实时行情',
      }),
    });
    return {
      ok: true,
      fetchedAt,
      replayMode: true,
      replayBlocked: true,
      asOfDate: replayCutoff,
      futures: CURATED_GLOBAL_FUTURES.map((f) => muteItem({ ...f, marketKind: 'FUT' })),
      globalStocks: CURATED_GLOBAL_STOCKS.map(muteItem),
      cryptos: ext ? ext.curatedAssets.map(muteItem) : [],
      exchanges: [
        { code: 'TW', nameZh: '台湾证交所 (TWSE)', nameEn: 'Taiwan (TWSE)', currency: 'TWD' },
        { code: 'KR', nameZh: '韩国交易所 (KRX)', nameEn: 'Korea (KRX)', currency: 'KRW' },
        { code: 'FR', nameZh: '法国泛欧巴黎 (XPAR)', nameEn: 'France (Euronext Paris)', currency: 'EUR' },
        { code: 'UK', nameZh: '英国伦敦交易所 (LSE)', nameEn: 'UK (LSE)', currency: 'GBp' },
        { code: 'JP', nameZh: '日本东京证交所 (JPX)', nameEn: 'Japan (JPX)', currency: 'JPY' },
        { code: 'DE', nameZh: '德国法兰克福 (XETR)', nameEn: 'Germany (XETRA)', currency: 'EUR' },
        { code: 'FUT', nameZh: '全球期货 (COMEX/NYMEX/CME/LME/ICE/SGX/国内五所)', nameEn: 'World Futures (COMEX/NYMEX/CME/LME/ICE/SGX/CN)', currency: 'MULTI' },
        ...(ext ? [ext.MARKET_DIRECTORY_ENTRY] : []),
      ],
    };
  }

  const fields = 'f2,f3,f4,f5,f6,f7,f12,f13,f14,f15,f16,f17,f18,f124,f148,f292,f297';

  const fetchEmQuoteMap = async (items) => {
    const m = new Map();
    const secids = (items || []).map((x) => x.secid).filter(Boolean);
    if (!secids.length) return m;
    const res = await fetchEastmoneyJson(
      `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=${fields}&secids=${encodeURIComponent(secids.join(','))}`,
      { headers: HEADERS, timeoutMs: 8500 }
    ).catch(() => null);
    for (const q of res?.data?.diff || []) {
      const price = q && q.f2 !== '-' ? round2(q.f2) : null;
      const preClose = q && q.f18 !== '-' ? round2(q.f18) : null;
      m.set(`${q.f13}.${q.f12}`, {
        name: q.f14,
        price,
        preClose,
        pct: q && q.f3 !== '-' ? round2(q.f3) : price != null && preClose ? round2(((price - preClose) / preClose) * 100) : null,
        chg: q && q.f4 !== '-' ? round2(q.f4) : null,
        high: q && q.f15 !== '-' ? round2(q.f15) : null,
        low: q && q.f16 !== '-' ? round2(q.f16) : null,
        open: q && q.f17 !== '-' ? round2(q.f17) : null,
        volume: q && q.f5 !== '-' ? Number(q.f5) : null,
        amplitudePct: q && q.f7 !== '-' ? round2(q.f7) : null,
        f124: q.f124,
        f148: q.f148,
        f292: q.f292,
        f297: q.f297,
        _isEastmoney: true,
      });
    }
    return m;
  };

  const { fetchXueqiuSupplementQuotes } = require('./xueqiu-service.cjs');
  const { fetchUsExtendedQuotesBatch, pickBestExtendedQuote } = require('./us-extended-quote.cjs');
  const [futMap, stkMap, cryptoMap, xqSuppMap, usFreeMap] = await Promise.all([
    fetchEmQuoteMap(CURATED_GLOBAL_FUTURES),
    routeGlobalEquityQuotes(CURATED_GLOBAL_STOCKS, fetchEmQuoteMap).catch(() => new Map()),
    ext ? fetchCryptoTickers().catch(() => new Map()) : Promise.resolve(new Map()),
    fetchXueqiuSupplementQuotes(
      CURATED_GLOBAL_STOCKS.map((x) => x.secid),
      { timeoutMs: 3600 }
    ).catch(() => new Map()),
    fetchUsExtendedQuotesBatch(CURATED_GLOBAL_STOCKS, { timeoutMs: 4200 }).catch(() => new Map()),
  ]);

  const bySecid = new Map([...futMap.entries(), ...stkMap.entries()]);
  const refNow = options?.now ? new Date(options.now) : new Date();

  const mapLive = (item) => {
    const q = bySecid.get(item.secid) || {};
    const xq = xqSuppMap.get(item.secid) || null;
    const usFree = usFreeMap.get(item.secid) || null;
    const isCustom = q.sourceTier === 'custom';
    const hasPrimary = q.price != null;
    const usedUsFree = !hasPrimary && usFree?.price != null;
    const usedXq = !hasPrimary && !usedUsFree && xq?.price != null;
    const price = hasPrimary ? q.price : usedUsFree ? usFree.price : usedXq ? xq.price : null;
    const preClose = q.preClose ?? usFree?.preClose ?? xq?.preClose ?? null;
    const pct = q.pct ?? usFree?.pct ?? xq?.pct ?? null;
    const chg = q.chg ?? usFree?.chg ?? xq?.chg ?? null;

    const fallbackChain = [];
    let selectedSource = 'none';
    if (hasPrimary) {
      selectedSource = isCustom ? 'custom' : 'eastmoney_direct';
    } else if (usedUsFree) {
      fallbackChain.push('eastmoney_direct:empty', `${usFree.source === 'sina' ? 'sina_us_supplement' : 'cnbc_us_supplement'}:ok`);
      selectedSource = 'us_free';
    } else if (usedXq) {
      fallbackChain.push('eastmoney_direct:empty', 'xueqiu_supplement:ok');
      selectedSource = 'xueqiu';
    }

    const quoteProvenance = buildWatchlistRowProvenance({
      item,
      price,
      emRow: !isCustom && hasPrimary ? q : null,
      customQuote: isCustom ? q : null,
      usFree: usedUsFree ? usFree : null,
      xueqiu: usedXq ? xq : null,
      selectedSource,
      fallbackChain,
      now: refNow,
    });

    const xqExtQuote =
      xq && (xq.extendedPrice != null || (item.marketKind === 'US' && xq.marketStatus))
        ? {
            session: xq.extendedSession,
            label: xq.extendedLabel || (xq.extendedPrice != null ? '盘前/盘后' : ''),
            price: xq.extendedPrice,
            pct: xq.extendedPct,
            chg: xq.extendedChg,
            time: xq.extendedTime || '',
            quoteTime: xq.extendedQuoteTime || null,
            marketStatus: xq.marketStatus || '',
            delayDesc: xq.delayDesc || '雪球补充',
            source: 'xueqiu',
          }
        : null;
    const extendedQuote = pickBestExtendedQuote(usFree?.extendedQuote || null, xqExtQuote);
    return {
      ...item,
      name: item.name || q.name || xq?.name || item.code,
      price,
      pct,
      chg,
      high: q.high ?? xq?.high ?? null,
      low: q.low ?? xq?.low ?? null,
      open: q.open ?? xq?.open ?? null,
      preClose,
      volume: q.volume ?? xq?.volume ?? null,
      amplitudePct: q.amplitudePct ?? xq?.amplitudePct ?? null,
      barDate: quoteProvenance.quoteDate,
      quoteProvenance,
      quoteNote: q.quoteNote ?? (usedXq ? '雪球补充行情' : null),
      sourceTier: q.sourceTier || (usedXq ? 'xueqiu_supplement' : 'free'),
      extendedQuote,
      xueqiuFollowers: xq?.followers ?? null,
    };
  };

  const cryptos = ext
    ? ext.curatedAssets.map((c) => {
        const live = cryptoMap.get(c.pair) || {};
        const quoteProvenance = buildWatchlistRowProvenance({
          item: c,
          price: live.price ?? null,
          cryptoLive: live,
          selectedSource: live.price != null ? 'crypto' : 'none',
          fallbackChain: [],
          now: refNow,
        });
        return {
          ...c,
          price: live.price ?? null,
          pct: live.pct ?? null,
          chg: live.chg ?? null,
          high: live.high ?? null,
          low: live.low ?? null,
          open: live.open ?? null,
          preClose: live.preClose ?? null,
          volume: live.volume ?? null,
          amountUsdM: live.amountUsdM ?? null,
          amplitudePct: live.amplitudePct ?? null,
          barDate: quoteProvenance.quoteDate,
          quoteProvenance,
        };
      })
    : [];

  return {
    ok: true,
    fetchedAt,
    futures: CURATED_GLOBAL_FUTURES.map((f) => mapLive({ ...f, marketKind: 'FUT' })),
    globalStocks: CURATED_GLOBAL_STOCKS.map(mapLive),
    cryptos,
    exchanges: [
      { code: 'TW', nameZh: '台湾证交所 (TWSE)', nameEn: 'Taiwan (TWSE)', currency: 'TWD' },
      { code: 'KR', nameZh: '韩国交易所 (KRX)', nameEn: 'Korea (KRX)', currency: 'KRW' },
      { code: 'FR', nameZh: '法国泛欧巴黎 (XPAR)', nameEn: 'France (Euronext Paris)', currency: 'EUR' },
      { code: 'UK', nameZh: '英国伦敦交易所 (LSE)', nameEn: 'UK (LSE)', currency: 'GBp' },
      { code: 'JP', nameZh: '日本东京证交所 (JPX)', nameEn: 'Japan (JPX)', currency: 'JPY' },
      { code: 'DE', nameZh: '德国法兰克福 (XETR)', nameEn: 'Germany (XETRA)', currency: 'EUR' },
      { code: 'FUT', nameZh: '全球期货 (COMEX/NYMEX/CME/LME/ICE/SGX/国内五所)', nameEn: 'World Futures (COMEX/NYMEX/CME/LME/ICE/SGX/CN)', currency: 'MULTI' },
      ...(ext ? [ext.MARKET_DIRECTORY_ENTRY] : []),
    ],
  };
}

module.exports = {
  VALID_MARKET_KINDS,
  VALID_CURRENCIES,
  getValidMarketKinds,
  getValidCurrencies,
  FUTURES_EXCHANGE_BY_MKT,
  CURATED_GLOBAL_STOCKS,
  CURATED_GLOBAL_FUTURES,
  isUnsupportedAssetSecid,
  isCryptoSecid,
  cryptoPairFromSecid,
  fetchCryptoTickers,
  fetchCryptoKlines,
  inferMarketMetaFromSecid,
  searchCuratedGlobalCatalog,
  fetchGlobalMarketsOverview,
  QUOTE_TIME_KIND_LABELS,
  PRICE_SOURCE_LABELS,
  getQuoteTimezoneForMarket,
  formatEpochInTimeZone,
  parseIsoWithOffset,
  combineDateAndTimeInTimeZone,
  parseEastmoneyDateField,
  makeProvenance,
  buildWatchlistRowProvenance,
  buildCrossPairTimingWarning,
};
