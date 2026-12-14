'use strict';

/**
 * A 股特色短线扩展模块（全面补齐弈盘精华 + 实时信息流）
 *
 * 1) fetchShortTermSprite()          -> 东财「短线精灵」实时盘口异动流（火箭发射/大笔买入/封涨停板/打开涨停/急速跳水等22种盘口信号）
 * 2) fetchHotRankBoard()             -> 东财人气热股榜 Top 25（实时排名 + 现价/涨跌幅/连板/换手）
 * 3) fetchShortTermNewsFeeds()       -> 短线专属实时信息流（短线精灵 + 华尔街见闻A股/全球 + 东财7×24 + 韭研公社热议直连摘要）
 * 4) fetchCloudTreemapData()         -> 弈盘双云图：题材云图（成交额面积×涨跌色）+ 情绪云图（涨停封单金额面积×题材分组）
 * 5) fetchAuctionSealRadar()         -> 弈盘竞价与封单强度雷达（早盘竞价抢筹/涨停封单Top10/封流比Top10）
 * 6) fetchDragonTigerList()          -> 弈盘风格龙虎榜（近10日上榜数与净额趋势 + 机构/游资/深沪股通标签明细）
 * 7) fetchSectorRotationQuadrant()   -> 弈盘板块轮动四象限（60日/20日涨幅 vs 近5日涨幅：高强/低强潜伏/高弱/低弱）
 * 8) loadReviewTraining / saveReviewTraining -> 弈盘复盘训练营（每日3步盘感打卡：情绪周期6态 + 主线/次主线 + 总龙头/题材龙头/中军/跟风）
 */

const fs = require('node:fs');
const path = require('node:path');
const { stateFile } = require('./app-paths.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { fetchEastmoneyJson, isEastmoneyUrl } = require('./eastmoney-rate-limiter.cjs');
const { fetchMultiTimeframeKlines } = require('./watchlist-service.cjs');
const {
  routeShortTermSprite,
  routeShortTermAuction,
  routeShortTermLhb,
  mergeRoutedNewsFeeds,
} = require('./data-source-router.cjs');
const {
  codeToSecid,
  fetchCnBatchQuotes,
  fetchTopicPoolAll,
  isSameTopicPoolSnapshot,
  resolveTradeCalendarDates,
  prevWeekdayYYYYMMDD,
} = require('./market-fetcher.cjs');
const { loadIntelConfig, fetchRssFeeds } = require('./intel-hub.cjs');
const {
  isEmClistInCooldown,
  markEmClistFailed,
  fetchClistFallback,
} = require('./cn-clist-fallback.cjs');
const { getLocalClockParts, isMarketTradingDay } = require('./equity-session-calendar.cjs');
const { classifyCnCode, getCnBoardPriceLimitPct, toEmSecid } = require('./cn-board-rules.cjs');
const {
  getLhbRowExplanation,
  isMultiDayLhbRow,
  checkLhbAmountAnomaly,
  buildDailyAmountMap,
  lookupDailyAmountYi,
} = require('./market-supplement-fetcher.cjs');

let cachedCommunityExt = undefined;
function getCommunityScrapersExt() {
  if (!getEditionInfo().features.allowCommunityScrapers) return null;
  if (cachedCommunityExt !== undefined) return cachedCommunityExt;
  try {
    const extPath = path.join(__dirname, 'extensions', 'community-scrapers.cjs');
    if (fs.existsSync(extPath)) {
      const dynamicRequire = eval('require');
      cachedCommunityExt = dynamicRequire(extPath);
      return cachedCommunityExt;
    }
  } catch {
    // ignore missing optional personal extension
  }
  cachedCommunityExt = null;
  return null;
}

const TRAINING_PATH = stateFile('review-training.local.json');

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://quote.eastmoney.com/',
};

const SPRITE_TYPE_MAP = {
  8201: { label: '火箭发射', labelEn: 'Rocket Surge', side: 'bull' },
  8202: { label: '快速反弹', labelEn: 'Quick Rebound', side: 'bull' },
  8193: { label: '大笔买入', labelEn: 'Big Buy Block', side: 'bull' },
  4: { label: '封涨停板', labelEn: 'Limit-Up Sealed', side: 'bull' },
  32: { label: '打开跌停', labelEn: 'Limit-Down Opened', side: 'bull' },
  64: { label: '有大买盘', labelEn: 'Large Bid Wall', side: 'bull' },
  8207: { label: '竞价上涨', labelEn: 'Auction Up', side: 'bull' },
  8209: { label: '高开5日线', labelEn: 'Gap Above MA5', side: 'bull' },
  8211: { label: '向上缺口', labelEn: 'Gap Up', side: 'bull' },
  8213: { label: '60日新高', labelEn: '60D New High', side: 'bull' },
  8215: { label: '60日大涨', labelEn: '60D Surge', side: 'bull' },
  8204: { label: '加速下跌', labelEn: 'Accel Drop', side: 'bear' },
  8203: { label: '高台跳水', labelEn: 'Flash Dive', side: 'bear' },
  8194: { label: '大笔卖出', labelEn: 'Big Sell Block', side: 'bear' },
  8: { label: '封跌停板', labelEn: 'Limit-Down Sealed', side: 'bear' },
  16: { label: '打开涨停', labelEn: 'Limit-Up Opened', side: 'bear' },
  128: { label: '有大卖盘', labelEn: 'Large Ask Wall', side: 'bear' },
  8208: { label: '竞价下跌', labelEn: 'Auction Down', side: 'bear' },
  8210: { label: '低开5日线', labelEn: 'Gap Below MA5', side: 'bear' },
  8212: { label: '向下缺口', labelEn: 'Gap Down', side: 'bear' },
  8214: { label: '60日新低', labelEn: '60D New Low', side: 'bear' },
  8216: { label: '60日大跌', labelEn: '60D Plunge', side: 'bear' },
};

const memCache = new Map();
function getCached(key, ttlMs) {
  const h = memCache.get(key);
  if (h && Date.now() - h.ts < ttlMs) return h.data;
  return null;
}
function setCached(key, data) {
  memCache.set(key, { ts: Date.now(), data });
  return data;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}
function toYi(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e8).toFixed(2)) : null;
}
function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
function todayYYYYMMDD(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr.replace(/-/g, '');
}

async function fetchJson(url, opts = {}, timeoutMs = 8000) {
  let reqOpts = opts;
  let reqTimeout = timeoutMs;
  if (typeof opts === 'number') {
    reqTimeout = opts;
    reqOpts = {};
  }
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyJson(url, {
      method: reqOpts?.method || 'GET',
      headers: { ...HEADERS, ...(reqOpts?.headers || {}) },
      body: reqOpts?.body,
      timeoutMs: reqTimeout,
    });
  }
  const res = await fetch(url, {
    method: reqOpts?.method || 'GET',
    headers: { ...HEADERS, ...(reqOpts?.headers || {}) },
    body: reqOpts?.body,
    signal: AbortSignal.timeout(reqTimeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// ============================================================================
// 1. A 股短线精灵（盘口实时异动信号流）
// ============================================================================

const SPRITE_LIMIT_TYPES = new Set([4, 8, 16, 32]);
const SPRITE_BIG_TRADE_TYPES = new Set([8193, 8194, 64, 128]);
const SPRITE_SPEED_TYPES = new Set([8201, 8202, 8203, 8204]);
const SPRITE_AUCTION_TYPES = new Set([8207, 8208]);
const SPRITE_BREAKOUT_TYPES = new Set([8209, 8210, 8211, 8212, 8213, 8214, 8215, 8216]);

function parseNullableFiniteNum(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  if (!s || s === '-') return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * 按东财 getAllStockChanges 异构 r.i 字段布局分类型解构：
 * - 封/开涨跌停（t ∈ {4, 8, 16, 32}）：r.i = price,sealVol,limitPrice,pctDecimal
 * - 大笔买卖/大买卖盘（t ∈ {8193, 8194, 64, 128}）：r.i = vol,price,pctDecimal,amount
 * - 火箭发射/反弹/跳水/加速跌（t ∈ {8201..8204}）：r.i = speedPctDecimal,price,pctDecimal
 * - 竞价涨跌（t ∈ {8207, 8208}）：r.i = volOrGap,price,pctDecimal[,amount]
 * - 均线/缺口/60日新高新低大涨大跌（t ∈ {8209..8216}）：2段(price,pctDecimal) 或 3段(ref,price,pctDecimal)
 * 并对非 N/C 新股加涨跌幅合理性护栏（<= 法定涨跌停幅度 + 2%），彻底杜绝把价格×100当涨幅（如 +1562%）。
 */
function parseShortTermSpriteInfo(tCode, infoRaw, code = '', name = '') {
  const parts = String(infoRaw || '')
    .split(',')
    .map((x) => x.trim());
  const numAt = (idx) => parseNullableFiniteNum(parts[idx]);

  let price = null;
  let rawPct = null;
  let sealVol = null;
  let limitPrice = null;
  let speedPct = null;
  let volume = null;
  let amount = null;

  if (SPRITE_LIMIT_TYPES.has(tCode)) {
    price = round2(numAt(0));
    sealVol = numAt(1);
    limitPrice = round2(numAt(2));
    const pctDec = numAt(3);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
  } else if (SPRITE_BIG_TRADE_TYPES.has(tCode)) {
    volume = numAt(0);
    price = round2(numAt(1));
    const pctDec = numAt(2);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
    amount = numAt(3);
  } else if (SPRITE_SPEED_TYPES.has(tCode)) {
    const speedDec = numAt(0);
    speedPct = speedDec != null ? round2(speedDec * 100) : null;
    price = round2(numAt(1));
    const pctDec = numAt(2);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
  } else if (SPRITE_AUCTION_TYPES.has(tCode)) {
    price = round2(numAt(1));
    const pctDec = numAt(2);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
    if (parts.length >= 4) {
      volume = numAt(0);
      amount = numAt(3);
    }
  } else if (SPRITE_BREAKOUT_TYPES.has(tCode)) {
    if (parts.length === 2) {
      price = round2(numAt(0));
      const pctDec = numAt(1);
      rawPct = pctDec != null ? round2(pctDec * 100) : null;
    } else {
      price = round2(numAt(1));
      const pctDec = numAt(2);
      rawPct = pctDec != null ? round2(pctDec * 100) : null;
    }
  } else if (parts.length === 2) {
    price = round2(numAt(0));
    const pctDec = numAt(1);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
  } else {
    price = round2(numAt(1));
    const pctDec = numAt(2);
    rawPct = pctDec != null ? round2(pctDec * 100) : null;
  }

  const cleanName = String(name || '').trim();
  const isNoLimitIpo = /^[NC]/i.test(cleanName);
  const limitPct = getCnBoardPriceLimitPct(code, cleanName);
  let pct = rawPct;
  let pctSanitized = false;
  if (pct != null && !isNoLimitIpo && Math.abs(pct) > limitPct + 2) {
    pct = null;
    pctSanitized = true;
  }

  return {
    price,
    pct,
    limitPct,
    pctSanitized,
    ...(sealVol != null ? { sealVol } : {}),
    ...(limitPrice != null ? { limitPrice } : {}),
    ...(speedPct != null ? { speedPct } : {}),
    ...(volume != null ? { volume } : {}),
    ...(amount != null ? { amount } : {}),
  };
}

async function fetchDefaultShortTermSprite(pageSize = 40, sideFilter = 'all', opts = {}) {
  const hasOverride = typeof opts?.fetchJsonOverride === 'function';
  const cacheKey = `sprite_${pageSize}_${sideFilter}`;
  if (!hasOverride && !opts?.bypassCache) {
    const hit = getCached(cacheKey, 12000);
    if (hit) return hit;
  }

  const bullTypes = '8201,8202,8193,4,32,64,8207,8209,8211,8213,8215';
  const bearTypes = '8204,8203,8194,8,16,128,8208,8210,8212,8214,8216';
  const limitTypes = '4,8,16,32';
  const types =
    sideFilter === 'bull' ? bullTypes : sideFilter === 'bear' ? bearTypes : sideFilter === 'limit' ? limitTypes : `${bullTypes},${bearTypes}`;

  const url = `https://push2ex.eastmoney.com/getAllStockChanges?type=${types}&pageindex=0&pagesize=${Math.min(pageSize, 80)}&ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wzchanges`;
  const json = hasOverride ? await opts.fetchJsonOverride(url, 7500) : await fetchJson(url, {}, 7500);
  const raw = json?.data?.allstock || [];

  const items = raw.map((r, idx) => {
    const tmStr = String(r.tm || '').padStart(6, '0');
    const time = `${tmStr.slice(0, 2)}:${tmStr.slice(2, 4)}:${tmStr.slice(4, 6)}`;
    const tCode = Number(r.t);
    const meta = SPRITE_TYPE_MAP[tCode] || { label: `异动(${tCode})`, labelEn: `Signal(${tCode})`, side: 'bull' };
    const code = String(r.c || '').trim();
    const name = String(r.n || '').trim();
    const cnInfo = classifyCnCode(code);
    const secid = cnInfo ? cnInfo.emSecid : `${Number(r.m) === 1 ? '1' : '0'}.${code}`;
    const parsedInfo = parseShortTermSpriteInfo(tCode, r.i, code, name);
    return {
      id: `sp-${code}-${r.tm}-${idx}`,
      time,
      code,
      secid,
      name,
      typeCode: tCode,
      typeLabel: meta.label,
      typeLabelEn: meta.labelEn,
      side: meta.side,
      infoRaw: String(r.i || ''),
      price: parsedInfo.price,
      pct: parsedInfo.pct,
      ...(parsedInfo.sealVol != null ? { sealVol: parsedInfo.sealVol } : {}),
      ...(parsedInfo.limitPrice != null ? { limitPrice: parsedInfo.limitPrice } : {}),
      ...(parsedInfo.speedPct != null ? { speedPct: parsedInfo.speedPct } : {}),
      ...(parsedInfo.volume != null ? { volume: parsedInfo.volume } : {}),
      ...(parsedInfo.amount != null ? { amount: parsedInfo.amount } : {}),
    };
  });

  const payload = {
    ok: true,
    totalCount: Number(json?.data?.tc || items.length),
    fetchedAt: nowOffsetISO(),
    items,
  };
  return hasOverride ? payload : setCached(cacheKey, payload);
}

async function fetchShortTermSprite(pageSize = 40, sideFilter = 'all') {
  return routeShortTermSprite(fetchDefaultShortTermSprite, pageSize, sideFilter);
}

// ============================================================================
// 2. 东财人气热股榜（对标弈盘顶部四平台热股榜）
// ============================================================================

async function fetchHotRankBoard(pageSize = 25) {
  const cacheKey = `hot_rank_${pageSize}`;
  const hit = getCached(cacheKey, 25000);
  if (hit) return hit;

  const json = await fetchJson(
    'https://emappdata.eastmoney.com/stockrank/getAllCurrentList',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appId: 'appId01',
        globalId: '786e4c21-70dc-435a-93bb-38',
        marketType: '',
        pageNo: 1,
        pageSize: Math.min(pageSize, 40),
      }),
    },
    7500
  );

  const list = json?.data || [];
  const secids = list.map((x) => codeToSecid(x.sc)).filter(Boolean);
  const [qMap, indJson] = await Promise.all([
    secids.length ? fetchCnBatchQuotes(secids).catch(() => new Map()) : Promise.resolve(new Map()),
    secids.length
      ? fetchJson(
          `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f12,f100&secids=${encodeURIComponent(secids.join(','))}`,
          5000
        ).catch(() => null)
      : Promise.resolve(null),
  ]);
  const indMap = new Map();
  for (const r of indJson?.data?.diff || []) {
    if (r?.f12 && r?.f100 && r.f100 !== '-') indMap.set(String(r.f12), String(r.f100));
  }

  const items = list.map((x) => {
    const secid = codeToSecid(x.sc);
    const code = String(x.sc || '').replace(/^(SH|SZ|BJ)/i, '');
    const q = qMap.get(code) || {};
    return {
      rank: Number(x.rk || 0),
      rankChange: Number(x.rc || 0),
      hisRankChange: Number(x.hisRc || 0),
      secid,
      code,
      name: String(q.name || code),
      industry: indMap.get(code) || '',
      price: q.price ?? null,
      pct: q.pct ?? null,
      amountYi: q.amountYi ?? null,
      turnoverPct: q.turnoverPct ?? null,
      platform: '东方财富人气',
    };
  });

  return setCached(cacheKey, { ok: true, fetchedAt: nowOffsetISO(), items });
}

// ============================================================================
// 3. 短线专属多源实时信息流（个人版启用扩展快讯；商业版严禁抓取未授权社区站点，仅走合规适配器/Webhook/RSS）
// ============================================================================

async function fetchDefaultNewsStreams() {
  const ed = getEditionInfo();
  if (!ed.features.allowCommunityScrapers) {
    return { defaultLiveNews: [], defaultCatalysts: [] };
  }
  const hit = getCached('st_news_default_streams', 20000);
  if (hit) return hit;

  const ext = getCommunityScrapersExt();
  if (!ext || typeof ext.fetchPersonalCommunityNewsStreams !== 'function') {
    return { defaultLiveNews: [], defaultCatalysts: [] };
  }
  const res = await ext.fetchPersonalCommunityNewsStreams().catch(() => ({
    defaultLiveNews: [],
    defaultCatalysts: [],
  }));
  const hasStreamItems = Boolean(
    (Array.isArray(res?.defaultLiveNews) && res.defaultLiveNews.length > 0) ||
    (Array.isArray(res?.defaultCatalysts) && res.defaultCatalysts.length > 0)
  );
  return hasStreamItems ? setCached('st_news_default_streams', res) : res;
}

async function fetchDefaultRssShortTermItems() {
  const hit = getCached('st_news_rss_default', 180000);
  if (hit) return hit;
  try {
    const intelCfg = loadIntelConfig();
    const since = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const rssRes = await Promise.race([
      fetchRssFeeds(intelCfg, since),
      new Promise((resolve) => setTimeout(() => resolve({ items: [] }), 3500)),
    ]);
    const mapped = (rssRes?.items || []).slice(0, 12).map((it) => {
      const ts = Date.parse(String(it.publishedAt || it.date || '').replace(' ', 'T')) || Date.now();
      return {
        id: `rss-${it.itemKey}`,
        time: String(it.publishedAt || '').slice(11, 16) || String(it.date || '').slice(5, 10) || '--:--',
        timestamp: ts,
        source: it.sourceName || 'RSS订阅',
        channel: 'rss',
        title: String(it.title || '').trim(),
        summary: String(it.content || '').slice(0, 240),
        content: String(it.content || '').slice(0, 4000),
        url: it.url || null,
        important: false,
      };
    });
    return mapped.length > 0 ? setCached('st_news_rss_default', mapped) : mapped;
  } catch {
    return [];
  }
}

async function fetchShortTermNewsFeeds() {
  const [spriteRes, hotRes, merged] = await Promise.all([
    fetchShortTermSprite(36, 'all').catch(() => ({ items: [], totalCount: 0 })),
    fetchHotRankBoard(20).catch(() => ({ items: [] })),
    mergeRoutedNewsFeeds(
      async () => (await fetchDefaultNewsStreams()).defaultLiveNews,
      async () => (await fetchDefaultNewsStreams()).defaultCatalysts,
      fetchDefaultRssShortTermItems
    ),
  ]);

  const ext = getCommunityScrapersExt();
  const communityLinks = ext && typeof ext.getPersonalCommunityLinks === 'function' ? ext.getPersonalCommunityLinks() : [];

  return {
    ok: true,
    fetchedAt: nowOffsetISO(),
    sprite: spriteRes,
    hotRanks: hotRes.items || [],
    liveNews: merged.liveNews,
    companyCatalysts: merged.companyCatalysts,
    webhookCount: merged.webhookCount,
    customPollCount: merged.customPollCount,
    sourceTier: merged.sourceTier,
    fallbackError: merged.fallbackError,
    communitySlot: merged.communitySlot,
    communityLinks,
  };
}

// ============================================================================
// 4. 弈盘双云图：题材云图（成交额面积×涨跌色）+ 情绪云图（封单金额面积×题材分组）
// ============================================================================

const NON_THEME_CONCEPT_RE = /融资融券|深股通|沪股通|MSCI|富时罗素|标准普尔|机构重仓|基金重仓|基金减仓|大盘|小盘|中盘|微盘|昨日|HS300|深成500|创业板综|中证500|中证1000|上证|国企改革|央国企|破净|预盈|预增|中报|季报|年报|ST股|转债|百元股|低价股|高价股|证金|社保|QFII|送转|分红|AB股|独角兽|风格|成长|价值|蓝筹|白马|次新|注册制|新股|专精特新|证监|股权|参股|举牌|增持|回购|摘帽|解禁|板块|沪企|深企|京企|浙企|粤企|苏企|鲁企|川渝|长三角|珠三角|雄安|自贸|地方|标准|高股息|红利|出海|并购|重组|活跃股|连板|涨停|跌停|高振幅|放量/;

async function fetchCloudTreemapData() {
  const hit = getCached('cloud_treemap', 25000);
  if (hit) return hit;

  const cal = await resolveTradeCalendarDates().catch(() => null);
  const ztDate = cal?.todayYMD || todayYYYYMMDD();

  const [conceptRes, ztRes] = await Promise.all([
    (async () => {
      if (!isEmClistInCooldown()) {
        try {
          const r = await fetchJson(
            'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=140&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:90+t:3+f:!50&fields=f12,f14,f2,f3,f6,f62,f104,f105,f128,f136',
            7000
          );
          if (Array.isArray(r?.data?.diff) && r.data.diff.length > 0) return r;
        } catch {
          markEmClistFailed();
        }
      }
      const fb = await fetchClistFallback('m:90+t:3+f:!50', 'f6', 1, 140, 1).catch(() => null);
      return fb?.rows?.length ? { data: { diff: fb.rows } } : null;
    })(),
    fetchTopicPoolAll('getTopicZTPool', ztDate, 'fund:desc', 500, { timeoutMs: 8500 }).catch(() => null),
  ]);

  const rawConcepts = conceptRes?.data?.diff || [];
  const themeBlocks = rawConcepts
    .filter((r) => r.f6 !== '-' && Number(r.f6) > 0 && !NON_THEME_CONCEPT_RE.test(String(r.f14 || '')))
    .slice(0, 32)
    .map((r) => ({
      code: String(r.f12 || ''),
      secid: `90.${r.f12}`,
      name: String(r.f14 || ''),
      pct: r.f3 !== '-' ? round2(r.f3) : 0,
      amountYi: toYi(r.f6) || 0,
      mainNetYi: r.f62 !== '-' ? toYi(r.f62) : null,
      upCount: Number(r.f104 || 0),
      downCount: Number(r.f105 || 0),
      totalCount: Number(r.f104 || 0) + Number(r.f105 || 0),
      leaderName: String(r.f128 || ''),
      leaderPct: r.f136 !== '-' ? round2(r.f136) : null,
    }));

  const ztPool = ztRes?.pool || ztRes?.data?.pool || [];
  let totalSealYi = 0;
  const byGroup = new Map();
  for (const s of ztPool) {
    const sealYi = round2(Number(s.fund || 0) / 1e8) || 0;
    const floatCapYi = round2(Number(s.ltsz || 0) / 1e8) || 0;
    const sealToFloatPct = floatCapYi > 0 ? round2((sealYi / floatCapYi) * 100) : null;
    totalSealYi += sealYi;
    const theme = String(s.hybk || '其他').trim();
    if (!byGroup.has(theme)) byGroup.set(theme, { theme, totalSealYi: 0, stocks: [] });
    const g = byGroup.get(theme);
    g.totalSealYi = round2(g.totalSealYi + sealYi);
    g.stocks.push({
      secid: toEmSecid(s.c) || codeToSecid(s.c),
      code: String(s.c || ''),
      name: String(s.n || ''),
      lbc: Number(s.lbc || 1),
      sealFundYi: sealYi,
      floatCapYi,
      sealToFloatPct,
      amountYi: round2(Number(s.amount || 0) / 1e8),
      pct: round2(Number(s.zdp)),
    });
  }

  const emotionGroups = [...byGroup.values()]
    .map((g) => ({
      ...g,
      stocks: g.stocks.sort((a, b) => b.sealFundYi - a.sealFundYi),
    }))
    .sort((a, b) => b.totalSealYi - a.totalSealYi);

  const payload = {
    ok: true,
    fetchedAt: nowOffsetISO(),
    themeBlocks,
    emotionSummary: {
      ztCount: ztPool.length,
      totalSealYi: round2(totalSealYi),
      groupCount: emotionGroups.length,
    },
    emotionGroups,
  };
  return themeBlocks.length > 0 || ztPool.length > 0 ? setCached('cloud_treemap', payload) : payload;
}

// ============================================================================
// 5. 弈盘竞价与封单强度雷达（涨停委买/封单额 Top10 + 封流比 Top10 + 竞价高开抢筹榜）
// ============================================================================

let frozenAuctionSnapshot = null; // { date, capturedAt, openMovers, valid: true }

function resetAuctionRadarStateForTest() {
  frozenAuctionSnapshot = null;
  memCache.clear();
}

function extractRowTradeDateYMD(row) {
  if (!row || typeof row !== 'object') return null;
  for (const raw of [row.f297, row.qdate, row.tradeDate, row.quoteDate]) {
    if (raw === null || raw === undefined || raw === '' || raw === '-') continue;
    const digits = String(raw).replace(/\D/g, '');
    if (digits.length >= 8) return digits.slice(0, 8);
  }
  const f124 = Number(row.f124);
  if (Number.isFinite(f124) && f124 > 946684800) {
    const ms = f124 < 1e12 ? f124 * 1000 : f124;
    return getLocalClockParts(new Date(ms), 'CN').dateStr.replace(/-/g, '');
  }
  return null;
}

async function fetchDefaultAuctionSealRadar(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const hasOverride = typeof opts.fetchJsonOverride === 'function';
  const fetcher = hasOverride ? opts.fetchJsonOverride : fetchJson;
  // 严格使用北京时间（Asia/Shanghai）与 A 股法定交易日历，防跨时区偏移与盘前早锁昨日数据
  const cnClock = getLocalClockParts(now, 'CN');
  const todayIso = cnClock.dateStr;
  const todayStr = todayIso.replace(/-/g, '');
  const hhmm = cnClock.minutesOfDay;
  const tradingDayInfo = isMarketTradingDay({ market: 'CN', date: todayIso });
  const isCnTradingDay = tradingDayInfo.isTradingDay === true;

  let phase = 'post_open_tone';
  let phaseLabel = '开盘定调（09:35 后锁定竞价快照，不再漂移）';
  if (!isCnTradingDay) {
    phase = 'closed';
    phaseLabel = '非交易日（休市，不锁定竞价快照）';
  } else if (hhmm < 555) {
    phase = 'pre_open';
    phaseLabel = '盘前待开盘（09:15 前严禁锁定竞价快照）';
  } else if (hhmm < 565) {
    phase = 'auction';
    phaseLabel = '集合竞价实时（09:15–09:25）';
  } else if (hhmm <= 575) {
    phase = 'opening_lock';
    phaseLabel = '竞价定格窗口（09:25–09:35 快照锁定）';
  }

  // 仅允许在交易日 09:25（hhmm >= 565）起进入定格窗口；09:15 前 pre_open 与休市日 closed 严禁写入 frozenAuctionSnapshot
  const isFreezeWindow = isCnTradingDay && hhmm >= 565 && (phase === 'opening_lock' || phase === 'post_open_tone');

  const hasValidFrozenToday = Boolean(
    frozenAuctionSnapshot && frozenAuctionSnapshot.date === todayStr && frozenAuctionSnapshot.valid === true
  );

  // 严格修复 Cursor P0-A + S2-05：
  // 1) 缓存键绑定 日期+阶段，防止 09:24 的 auction 缓存在 09:25–09:35 被误复用而跳过冻结；
  // 2) 在定格窗口（交易日 09:25 起）尚未完成当日有效冻结前，强制绕过 25s 短缓存确保立即捕获定格快照！
  const cacheKey = `auction_radar_${todayStr}_${phase}`;
  const mustAttemptFreeze = isFreezeWindow && !hasValidFrozenToday;
  if (!opts.bypassCache && !mustAttemptFreeze && phase !== 'pre_open' && phase !== 'closed') {
    const hit = getCached(cacheKey, 25000);
    if (hit) return hit;
  }

  // 计算真实交易日与昨日日期用于抓昨日涨停核按钮
  const cal = !hasOverride ? await resolveTradeCalendarDates({ now }).catch(() => null) : null;
  const ztQueryDate = cal?.todayYMD || todayStr;
  const prevYMD =
    cal?.prevYMD && cal.prevYMD < ztQueryDate ? cal.prevYMD : prevWeekdayYYYYMMDD(ztQueryDate);

  // 严格锁相门禁：当日已完成有效冻结后，opening_lock / post_open_tone 直接复用 frozenAuctionSnapshot，绝不再刷 live clist！
  const useFrozenOpenMovers = isFreezeWindow && hasValidFrozenToday;

  const [ztRes, openGapRes, yestZtRes] = await Promise.all([
    hasOverride
      ? fetcher(
          `https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=200&sort=fund:desc&date=${todayStr}`,
          8000
        ).catch(() => null)
      : fetchTopicPoolAll('getTopicZTPool', ztQueryDate, 'fund:desc', 500, { timeoutMs: 8000 }).catch(() => null),
    useFrozenOpenMovers
      ? Promise.resolve(null)
      : (async () => {
          if (hasOverride || !isEmClistInCooldown()) {
            try {
              const r = await fetcher(
                'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=60&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f10&fs=m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23&fields=f12,f13,f14,f2,f3,f6,f8,f10,f15,f17,f18,f21,f62,f100,f124,f297',
                7500
              );
              if (r && r.data && Array.isArray(r.data.diff)) return r;
            } catch {
              if (!hasOverride) markEmClistFailed();
            }
          }
          if (hasOverride) return null;
          const fb = await fetchClistFallback('m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23', 'f10', 1, 60, 1).catch(() => null);
          if (!fb?.rows?.length) return null;
          const secids = fb.rows.map((r) => toEmSecid(r.f12) || `${r.f13}.${r.f12}`);
          const qMap = await fetchCnBatchQuotes(secids).catch(() => new Map());
          const enriched = fb.rows.map((r) => {
            const q = qMap.get(String(r.f12 || ''));
            return {
              ...r,
              f2: q?.price ?? r.f2,
              f3: q?.pct ?? r.f3,
              f15: q?.high ?? r.f15,
              f17: q?.open ?? r.f17,
              f18: q?.preClose ?? r.f18,
              qdate: q?.qdate || q?.tradeDate || r.qdate || '',
            };
          });
          return { data: { diff: enriched } };
        })(),
    hasOverride
      ? fetcher(
          `https://push2ex.eastmoney.com/getTopicZTPool?ut=7eea3edcaed734bea9cbfc24409ed989&dpt=wz.ztzt&Pageindex=0&pagesize=300&sort=lbc:desc&date=${prevYMD}`,
          7000
        ).catch(() => null)
      : fetchTopicPoolAll('getTopicZTPool', prevYMD, 'lbc:desc', 500, { timeoutMs: 7000 }).catch(() => null),
  ]);

  const ztItems = (ztRes?.pool || ztRes?.data?.pool || []).map((s) => {
    const sealYi = round2(Number(s.fund || 0) / 1e8) || 0;
    const floatCapYi = round2(Number(s.ltsz || 0) / 1e8) || 0;
    const sealRatioPct = floatCapYi > 0 ? round2((sealYi / floatCapYi) * 100) : 0;
    const fbtRaw = String(s.fbt || '').padStart(6, '0');
    const firstSealTime = `${fbtRaw.slice(0, 2)}:${fbtRaw.slice(2, 4)}`;
    return {
      secid: toEmSecid(s.c) || codeToSecid(s.c),
      code: String(s.c || ''),
      name: String(s.n || ''),
      price: round2(Number(s.p || 0) / 1000),
      pct: round2(Number(s.zdp)),
      lbc: Number(s.lbc || 1),
      sealFundYi: sealYi,
      floatCapYi,
      sealRatioPct,
      amountYi: round2(Number(s.amount || 0) / 1e8),
      turnoverPct: round2(Number(s.hs)),
      firstSealTime,
      isAuctionSeal: firstSealTime === '09:25',
      industry: String(s.hybk || ''),
    };
  });

  const topSealAmount = [...ztItems].sort((a, b) => b.sealFundYi - a.sealFundYi).slice(0, 10);
  const topSealRatio = [...ztItems].sort((a, b) => b.sealRatioPct - a.sealRatioPct).slice(0, 10);

  let openMovers = [];
  let snapshotStatus =
    phase === 'pre_open'
      ? 'pre_open'
      : phase === 'closed'
      ? 'market_closed'
      : phase === 'auction'
      ? 'live_auction'
      : 'frozen';
  // 等待上游完成后优先二次复核当日定格状态：即便当前并发迟到请求上游失败，也绝不把已定格榜降级为 fetch_failed_retrying
  const frozenNowAfterFetch = Boolean(
    isFreezeWindow &&
      frozenAuctionSnapshot &&
      frozenAuctionSnapshot.date === todayStr &&
      frozenAuctionSnapshot.valid === true
  );
  if (useFrozenOpenMovers || frozenNowAfterFetch) {
    openMovers = frozenAuctionSnapshot.openMovers;
    snapshotStatus = 'frozen';
  } else {
    // 严格区分「接口请求成功（含合法空榜）」与「上游请求失败/结构异常」（Codex P2-7）：失败绝不锁成全天空榜！
    const openGapValidResponse = Boolean(openGapRes && openGapRes.data && Array.isArray(openGapRes.data.diff));
    if (openGapValidResponse) {
      const rawRows = openGapRes.data.diff;
      const datedRows = rawRows.map((r) => ({ row: r, tradeDate: extractRowTradeDateYMD(r) }));
      const observedRowDates = datedRows.map((x) => x.tradeDate).filter(Boolean);
      const hasObservedRowDates = observedRowDates.length > 0;
      const hasTodayRowDate = observedRowDates.some((d) => d === todayStr);
      const ztRawQdate = String(ztRes?.qdate || ztRes?.data?.qdate || '').replace(/\D/g, '').slice(0, 8);
      const ztDateMismatch = ztRawQdate.length === 8 && ztRawQdate !== todayStr;
      const calDateMismatch = !hasOverride && cal?.todayYMD && cal.todayYMD !== todayStr;

      // 定格前核实行情日期为当日：有行级日期字段时必须命中 todayStr，否则核实涨停池与交易日历日期一致
      const quoteDateVerified = hasObservedRowDates ? hasTodayRowDate : !ztDateMismatch && !calDateMismatch;
      const rowsForRanking = hasObservedRowDates
        ? datedRows.filter((x) => !x.tradeDate || x.tradeDate === todayStr).map((x) => x.row)
        : rawRows;

      openMovers = rowsForRanking
        .map((r) => {
          const open = r.f17 !== '-' ? Number(r.f17) : null;
          const preClose = r.f18 !== '-' ? Number(r.f18) : null;
          const openGapPct = open != null && preClose && preClose > 0 ? round2(((open - preClose) / preClose) * 100) : null;
          const code = String(r.f12 || '').trim();
          return {
            secid: toEmSecid(code) || `${r.f13}.${code}`,
            code,
            name: String(r.f14 || ''),
            price: r.f2 !== '-' ? round2(r.f2) : null,
            pct: r.f3 !== '-' ? round2(r.f3) : null,
            openGapPct,
            volumeRatio: r.f10 !== '-' ? round2(r.f10) : null,
            amountYi: r.f6 !== '-' ? toYi(r.f6) : null,
            mainNetYi: r.f62 !== '-' ? toYi(r.f62) : null,
            floatCapYi: r.f21 !== '-' ? toYi(r.f21) : null,
            turnoverPct: r.f8 !== '-' ? round2(r.f8) : null,
            industry: String(r.f100 || ''),
          };
        })
        .filter((x) => x.openGapPct != null && (phase !== 'auction' || (x.openGapPct >= 3 && (x.volumeRatio ?? 0) >= 2)))
        .sort((a, b) => (b.openGapPct ?? -99) - (a.openGapPct ?? -99))
        .slice(0, 24);

      if (isFreezeWindow) {
        if (quoteDateVerified) {
          frozenAuctionSnapshot = {
            date: todayStr,
            capturedAt: nowOffsetISO(),
            openMovers,
            valid: true,
          };
          snapshotStatus = 'frozen';
        } else {
          snapshotStatus = 'stale_date_retrying';
        }
      }
    } else if (isFreezeWindow) {
      snapshotStatus = 'fetch_failed_retrying';
    }
  }

  // 核按钮监测：全量分批拉取昨日涨停股今日实时价（腾讯 qt.gtimg.cn 批量，保留 fetchJsonOverride 离线测试分支；防 T==T-1 撞车）
  const rawYestPool = yestZtRes?.pool || yestZtRes?.data?.pool || [];
  const yestCollidesWithToday = !hasOverride && (prevYMD === ztQueryDate || isSameTopicPoolSnapshot(ztRes, yestZtRes));
  const yestPool = yestCollidesWithToday ? [] : rawYestPool;
  const nukeWatch = [];
  if (yestPool.length > 0) {
    const yestMeta = new Map(yestPool.map((s) => [String(s.c), s]));
    if (hasOverride) {
      const allSecids = yestPool.map((s) => codeToSecid(s.c)).filter(Boolean);
      const diffs = [];
      for (let i = 0; i < allSecids.length; i += 80) {
        const chunk = allSecids.slice(i, i + 80);
        const qRes = await fetcher(
          `https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&fields=f12,f13,f14,f2,f3,f15,f17,f18,f6&secids=${encodeURIComponent(chunk.join(','))}`,
          6500
        ).catch(() => null);
        if (Array.isArray(qRes?.data?.diff)) diffs.push(...qRes.data.diff);
      }
      for (const r of diffs) {
        const code = String(r.f12 || '');
        const ym = yestMeta.get(code);
        const price = r.f2 !== '-' ? Number(r.f2) : null;
        const pct = r.f3 !== '-' ? Number(r.f3) : null;
        const high = r.f15 !== '-' ? Number(r.f15) : null;
        const open = r.f17 !== '-' ? Number(r.f17) : null;
        const preClose = r.f18 !== '-' ? Number(r.f18) : null;
        if (price == null || !preClose || preClose <= 0) continue;
        const openGapPct = open != null ? round2(((open - preClose) / preClose) * 100) : null;
        const fromOpenPct = open && open > 0 ? round2(((price - open) / open) * 100) : null;
        const fromHighPct = high && high > 0 ? round2(((price - high) / high) * 100) : null;
        const highPct = high != null ? round2(((high - preClose) / preClose) * 100) : null;
        const isLowOpenNuke = openGapPct != null && openGapPct <= -3;
        const isDumpFromOpen = fromOpenPct != null && fromOpenPct <= -4;
        const isHighDrawdownNuke = fromHighPct != null && fromHighPct <= -6 && highPct != null && highPct >= 7;
        if (isLowOpenNuke || isDumpFromOpen || isHighDrawdownNuke) {
          nukeWatch.push({
            secid: toEmSecid(code) || `${r.f13}.${code}`,
            code,
            name: String(r.f14 || ym?.n || code),
            yestLbc: Number(ym?.lbc || 1),
            industry: String(ym?.hybk || '其他'),
            price: round2(price),
            pct: round2(pct),
            openGapPct,
            fromOpenPct,
            fromHighPct,
            amountYi: r.f6 !== '-' ? toYi(r.f6) : null,
            nukeType: isLowOpenNuke ? '竞价低开核按钮' : isHighDrawdownNuke ? '冲高大面回落' : '开盘跳水核按钮',
          });
        }
      }
    } else {
      const qMap = await fetchCnBatchQuotes(yestPool.map((s) => String(s.c || ''))).catch(() => new Map());
      for (const [code, q] of qMap.entries()) {
        if (!q || q.suspended || q.price == null || q.pct == null) continue;
        const ym = yestMeta.get(code);
        const openGapPct = q.openPct;
        const fromOpenPct = q.fromOpenPct;
        const fromHighPct = q.high && q.high > 0 ? round2(((q.price - q.high) / q.high) * 100) : null;
        const highPct = q.highPct;
        const isLowOpenNuke = openGapPct != null && openGapPct <= -3;
        const isDumpFromOpen = fromOpenPct != null && fromOpenPct <= -4;
        const isHighDrawdownNuke = fromHighPct != null && fromHighPct <= -6 && highPct != null && highPct >= 7;
        if (isLowOpenNuke || isDumpFromOpen || isHighDrawdownNuke) {
          nukeWatch.push({
            secid: toEmSecid(code) || q.secid || codeToSecid(code),
            code,
            name: String(q.name || ym?.n || code),
            yestLbc: Number(ym?.lbc || 1),
            industry: String(ym?.hybk || '其他'),
            price: q.price,
            pct: q.pct,
            openGapPct,
            fromOpenPct,
            fromHighPct,
            amountYi: q.amountYi,
            nukeType: isLowOpenNuke ? '竞价低开核按钮' : isHighDrawdownNuke ? '冲高大面回落' : '开盘跳水核按钮',
          });
        }
      }
    }
    nukeWatch.sort((a, b) => (a.pct ?? 99) - (b.pct ?? 99));
  }

  // 按题材聚合核按钮：同一题材 >= 2 只才标“题材核按钮警示”
  const nukeThemeMap = new Map();
  for (const item of nukeWatch) {
    const th = item.industry || '其他';
    if (!nukeThemeMap.has(th)) nukeThemeMap.set(th, []);
    nukeThemeMap.get(th).push(item);
  }
  const nukeThemes = [...nukeThemeMap.entries()]
    .filter(([, arr]) => arr.length >= 2)
    .sort((a, b) => b[1].length - a[1].length)
    .map(([theme, arr]) => ({
      theme,
      count: arr.length,
      worstPct: arr[0]?.pct ?? null,
      stocks: arr.slice(0, 5).map((x) => x.name),
    }));

  const payload = {
    ok: true,
    fetchedAt: nowOffsetISO(),
    phase,
    phaseLabel,
    snapshotStatus,
    snapshotFrozenAt: frozenAuctionSnapshot?.date === todayStr && frozenAuctionSnapshot?.valid ? frozenAuctionSnapshot.capturedAt : null,
    topSealAmount,
    topSealRatio,
    auctionSeals: ztItems.filter((x) => x.isAuctionSeal).slice(0, 20),
    openMovers,
    nukeWatchTotal: nukeWatch.length,
    nukeWatch: nukeWatch.slice(0, 80),
    nukeThemes,
  };
  // 盘前、休市、冻结失败、陈旧日或集合竞价空榜绝不写入短缓存，确保切换窗口时即时捕获新鲜数据
  if (
    snapshotStatus === 'fetch_failed_retrying' ||
    snapshotStatus === 'stale_date_retrying' ||
    phase === 'pre_open' ||
    phase === 'closed'
  ) {
    return payload;
  }
  if (phase === 'auction' && openMovers.length === 0) return payload;
  return setCached(cacheKey, payload);
}

async function fetchAuctionSealRadar() {
  return routeShortTermAuction(fetchDefaultAuctionSealRadar);
}

// ============================================================================
// 6. 弈盘风格龙虎榜（近10日上榜趋势 + 当日全部明细 + 机构/游资标签）
// ============================================================================

async function fetchDefaultDragonTigerList(daysBack = 21, opts = {}) {
  const hasOverride = typeof opts?.fetchJsonOverride === 'function';
  const hasCustomOpts = Boolean(opts?.bypassCache || opts?.dailyAmountByCode || hasOverride);
  if (!hasCustomOpts) {
    const hit = getCached(`lhb_${daysBack}`, 60000);
    if (hit) return hit;
  }

  const effectiveDaysBack = Math.max(21, Number(daysBack) || 21);
  const since = new Date(Date.now() - effectiveDaysBack * 86400000);
  const pad = (n) => String(n).padStart(2, '0');
  const sinceStr = `${since.getFullYear()}-${pad(since.getMonth() + 1)}-${pad(since.getDate())}`;
  const dailyAmountMap = buildDailyAmountMap(opts?.dailyAmountByCode);
  const fetcher = hasOverride ? opts.fetchJsonOverride : fetchJson;

  const rows = [];
  const seenDates = new Set();
  for (let pageNumber = 1; pageNumber <= 4; pageNumber++) {
    const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?sortColumns=TRADE_DATE,BILLBOARD_NET_AMT&sortTypes=-1,-1&pageSize=500&pageNumber=${pageNumber}&reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,EXPLAIN,CLOSE_PRICE,CHANGE_RATE,BILLBOARD_NET_AMT,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT,TURNOVERRATE,ACCUM_AMOUNT,D1_CLOSE_ADJCHRATE&filter=(TRADE_DATE%3E%3D%27${sinceStr}%27)`;
    const json = await (hasOverride ? fetcher(url, 9000) : fetchJson(url, {}, 9000)).catch((err) => {
      if (pageNumber === 1) throw err;
      return null;
    });
    const pageRows = json?.result?.data || [];
    if (!pageRows.length) break;
    rows.push(...pageRows);
    for (const r of pageRows) {
      const dt = String(r.TRADE_DATE || '').slice(0, 10);
      if (dt) seenDates.add(dt);
    }
    const totalPages = Number(json?.result?.pages || 1);
    if (seenDates.size >= 11 || pageNumber >= totalPages) break;
  }

  // 按交易日聚合近10日趋势（单日净额/买额剔除3/10/30日及严重异动多日累计榜与成交额1.05倍熔断异常行）
  const byDate = new Map();
  for (const r of rows) {
    const dt = String(r.TRADE_DATE || '').slice(0, 10);
    const code = String(r.SECURITY_CODE || '').trim();
    if (!dt || !code) continue;
    if (!byDate.has(dt)) {
      byDate.set(dt, {
        date: dt,
        codes: new Set(),
        singleDayCodes: new Set(),
        multiDayCodes: new Set(),
        seenAnomalies: new Set(),
        anomaliesExcluded: [],
        netAmtYi: 0,
        buyAmtYi: 0,
        items: [],
      });
    }
    const bucket = byDate.get(dt);
    const name = String(r.SECURITY_NAME_ABBR || code).trim();
    const reason = getLhbRowExplanation(r);
    const isMultiDayRow = isMultiDayLhbRow(r);
    const netYi = Number(r.BILLBOARD_NET_AMT || 0) / 1e8;
    const buyYi = Number(r.BILLBOARD_BUY_AMT || 0) / 1e8;
    const sellYi = Number(r.BILLBOARD_SELL_AMT || 0) / 1e8;
    const rawAccumAmtYi =
      r.ACCUM_AMOUNT !== null && r.ACCUM_AMOUNT !== undefined && r.ACCUM_AMOUNT !== '' && Number.isFinite(Number(r.ACCUM_AMOUNT))
        ? Number(r.ACCUM_AMOUNT) / 1e8
        : null;
    const dailyAmtYi = lookupDailyAmountYi(dailyAmountMap, code, dt);

    if (!isMultiDayRow) {
      const anomaly = checkLhbAmountAnomaly({
        buyYi,
        sellYi,
        accumAmtYi: rawAccumAmtYi,
        dailyAmtYi,
      });
      if (anomaly.anomalous) {
        const anomalyKey = `${dt}::${code}::${reason}::${anomaly.anomalyType}`;
        if (!bucket.seenAnomalies.has(anomalyKey)) {
          bucket.seenAnomalies.add(anomalyKey);
          bucket.anomaliesExcluded.push({
            code,
            name,
            date: dt,
            buyYi: round2(buyYi),
            sellYi: round2(sellYi),
            netYi: round2(netYi),
            accumAmtYi: rawAccumAmtYi != null ? round2(rawAccumAmtYi) : null,
            dailyAmtYi,
            reason,
            anomalyType: anomaly.anomalyType,
            anomalyReason: anomaly.reason,
          });
        }
        continue;
      }
    }

    bucket.codes.add(code);
    if (isMultiDayRow) {
      bucket.multiDayCodes.add(code);
    } else if (!bucket.singleDayCodes.has(code)) {
      bucket.singleDayCodes.add(code);
      bucket.netAmtYi += netYi;
      bucket.buyAmtYi += buyYi;
    }

    const limitPct = getCnBoardPriceLimitPct(code, name);
    const chgRate = Number(r.CHANGE_RATE);
    const limitTag =
      Number.isFinite(chgRate) && chgRate >= limitPct - 0.3
        ? limitPct >= 29
          ? '30cm涨停'
          : limitPct >= 19
          ? '20cm涨停'
          : '涨停上榜'
        : '';
    const isSevereMultiDay =
      /严重异常波动|(?:[1-9]\d+|[四五六七八九十]+)个交易日|连续(?:[1-9]\d+|[四五六七八九十]+)日/.test(reason);
    const multiDayTag = isSevereMultiDay ? '多日异动榜' : '三日榜';
    const multiDayMixTag = isSevereMultiDay ? '含多日异动榜' : '含三日榜';

    // 避免同日多条上榜原因重复展示：合并原因，单日行优先覆盖多日累计行作为主金额口径
    const existing = bucket.items.find((x) => x.code === code);
    if (existing) {
      if (reason && !existing.reasons.includes(reason)) existing.reasons.push(reason);
      if (existing.isThreeDay && !isMultiDayRow) {
        const prevMixTag = existing.tags.includes('多日异动榜') ? '含多日异动榜' : '含三日榜';
        existing.buyYi = round2(buyYi);
        existing.sellYi = round2(sellYi);
        existing.netYi = round2(netYi);
        existing.accumAmtYi = rawAccumAmtYi != null ? round2(rawAccumAmtYi) : existing.accumAmtYi ?? null;
        existing.isThreeDay = false;
        existing.isMultiDay = false;
        existing.tags = [
          '单日榜',
          prevMixTag,
          netYi >= 1 ? '大额净买≥1亿' : netYi <= -1 ? '大额净卖' : '',
          limitTag,
        ].filter(Boolean);
      } else if (!existing.isThreeDay && isMultiDayRow && !existing.tags.includes(multiDayMixTag)) {
        existing.tags.push(multiDayMixTag);
      }
    } else {
      bucket.items.push({
        secid: toEmSecid(code) || codeToSecid(code),
        code,
        name,
        date: dt,
        price: round2(r.CLOSE_PRICE),
        pct: round2(r.CHANGE_RATE),
        turnoverPct: round2(r.TURNOVERRATE),
        buyYi: round2(buyYi),
        sellYi: round2(sellYi),
        netYi: round2(netYi),
        accumAmtYi: rawAccumAmtYi != null ? round2(rawAccumAmtYi) : null,
        reasons: reason ? [reason] : [],
        isThreeDay: isMultiDayRow,
        isMultiDay: isMultiDayRow,
        tags: [
          isMultiDayRow ? multiDayTag : '单日榜',
          netYi >= 1 ? '大额净买≥1亿' : netYi <= -1 ? '大额净卖' : '',
          limitTag,
        ].filter(Boolean),
      });
    }
  }

  const trend = [...byDate.values()]
    .map((b) => ({
      date: b.date,
      stockCount: b.codes.size,
      singleDayStockCount: b.singleDayCodes.size,
      multiDayExcludedCount: b.multiDayCodes.size,
      anomalyExcludedCount: b.anomaliesExcluded.length,
      netAmtYi: round2(b.netAmtYi),
      buyAmtYi: round2(b.buyAmtYi),
    }))
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-10);

  const latestDate = trend.length ? trend[trend.length - 1].date : '';
  const latestBucket = latestDate ? byDate.get(latestDate) : null;
  const latestItems = latestBucket ? latestBucket.items.sort((a, b) => (b.netYi ?? 0) - (a.netYi ?? 0)) : [];
  const allAnomaliesExcluded = [...byDate.values()].flatMap((b) => b.anomaliesExcluded);

  const payload = {
    ok: true,
    fetchedAt: nowOffsetISO(),
    latestDate,
    multiDayExcludedCount: latestBucket ? latestBucket.multiDayCodes.size : 0,
    anomaliesExcluded: allAnomaliesExcluded,
    trend,
    items: latestItems,
  };
  return hasCustomOpts ? payload : setCached(`lhb_${daysBack}`, payload);
}

async function fetchDragonTigerList(daysBack = 14, opts = {}) {
  return routeShortTermLhb((d) => fetchDefaultDragonTigerList(d, opts), daysBack);
}

// ============================================================================
// 7. 弈盘板块轮动四象限（60日涨幅 vs 近5日涨幅：高强/低强/高弱/低弱）
// ============================================================================

async function fetchSectorRotationQuadrant() {
  const hit = getCached('sector_rotation_quad', 120000);
  if (hit) return hit;

  let res = null;
  if (!isEmClistInCooldown()) {
    res = await fetchJson(
      'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=32&po=1&np=1&ut=bd1d9ddb04089700cf9c27f6f7426281&fltt=2&invt=2&fid=f6&fs=m:90+t:2+f:!50&fields=f12,f14,f3,f6,f62,f109,f24',
      7000
    ).catch(() => {
      markEmClistFailed();
      return null;
    });
  }
  let rawDiff = res?.data?.diff || [];
  if (!Array.isArray(rawDiff) || rawDiff.length === 0) {
    const fb = await fetchClistFallback('m:90+t:2+f:!50', 'f6', 1, 32, 1).catch(() => null);
    rawDiff = fb?.rows || [];
  }
  const boards = (Array.isArray(rawDiff) ? rawDiff : Object.values(rawDiff)).slice(0, 28);

  const items = [];
  const needKlineBoards = [];
  for (const b of boards) {
    const hasDirect = b.f109 !== '-' && b.f109 != null && Number.isFinite(Number(b.f109)) &&
      b.f24 !== '-' && b.f24 != null && Number.isFinite(Number(b.f24));
    if (hasDirect) {
      const ret5dPct = round2(Number(b.f109));
      const ret60dPct = round2(Number(b.f24));
      const quadrant =
        ret60dPct >= 0 && ret5dPct >= 0
          ? 'high_strong'
          : ret60dPct < 0 && ret5dPct >= 0
          ? 'low_strong'
          : ret60dPct >= 0 && ret5dPct < 0
          ? 'high_weak'
          : 'low_weak';
      items.push({
        secid: `90.${b.f12}`,
        code: String(b.f12),
        name: String(b.f14),
        todayPct: b.f3 !== '-' && b.f3 != null ? round2(Number(b.f3)) : 0,
        mainNetYi: b.f62 !== '-' && b.f62 != null ? toYi(Number(b.f62)) : null,
        amountYi: b.f6 !== '-' && b.f6 != null ? toYi(Number(b.f6)) : null,
        ret5dPct,
        ret60dPct,
        quadrant,
      });
    } else {
      needKlineBoards.push(b);
    }
  }

  const batchSize = 6;
  for (let i = 0; i < needKlineBoards.length; i += batchSize) {
    const chunk = needKlineBoards.slice(i, i + batchSize);
    const out = await Promise.all(
      chunk.map(async (b) => {
        const secid = `90.${b.f12}`;
        let ks = await fetchMultiTimeframeKlines(secid, 'CN', 'day', 65).catch(() => []);
        if (!ks || ks.length < 10) {
          const direct = await fetchJson(
            `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&klt=101&fqt=1&end=20500101&lmt=65`,
            6500
          ).catch(() => null);
          ks = (direct?.data?.klines || []).map((line) => ({ close: Number(String(line).split(',')[2]) })).filter((x) => Number.isFinite(x.close) && x.close > 0);
        }
        if (!ks || ks.length < 10) return null;
        const last = ks[ks.length - 1].close;
        const p5 = ks[Math.max(0, ks.length - 6)].close;
        const p60 = ks[0].close;
        const ret5dPct = p5 > 0 ? round2(((last - p5) / p5) * 100) : 0;
        const ret60dPct = p60 > 0 ? round2(((last - p60) / p60) * 100) : 0;
        const quadrant =
          ret60dPct >= 0 && ret5dPct >= 0
            ? 'high_strong' // 高位走强（主线主升）
            : ret60dPct < 0 && ret5dPct >= 0
            ? 'low_strong' // 低位转强（潜伏轮动/超跌修复）
            : ret60dPct >= 0 && ret5dPct < 0
            ? 'high_weak' // 高位转弱（分歧兑现）
            : 'low_weak'; // 低位走弱（弱势回避）
        return {
          secid,
          code: String(b.f12),
          name: String(b.f14),
          todayPct: b.f3 !== '-' && b.f3 != null ? round2(Number(b.f3)) : 0,
          mainNetYi: b.f62 !== '-' && b.f62 != null ? toYi(Number(b.f62)) : null,
          amountYi: b.f6 !== '-' && b.f6 != null ? toYi(Number(b.f6)) : null,
          ret5dPct,
          ret60dPct,
          quadrant,
        };
      })
    );
    for (const x of out) if (x) items.push(x);
  }

  const payload = {
    ok: true,
    fetchedAt: nowOffsetISO(),
    items,
    counts: {
      high_strong: items.filter((x) => x.quadrant === 'high_strong').length,
      low_strong: items.filter((x) => x.quadrant === 'low_strong').length,
      high_weak: items.filter((x) => x.quadrant === 'high_weak').length,
      low_weak: items.filter((x) => x.quadrant === 'low_weak').length,
    },
  };
  return items.length > 0 ? setCached('sector_rotation_quad', payload) : payload;
}

// ============================================================================
// 8. 弈盘复盘训练营（每日 3 步盘感打卡与历史回溯）
// ============================================================================

function loadReviewTrainingStore() {
  try {
    if (fs.existsSync(TRAINING_PATH)) {
      const raw = JSON.parse(fs.readFileSync(TRAINING_PATH, 'utf8'));
      if (raw && Array.isArray(raw.entries)) return raw;
    }
  } catch {
    // ignore
  }
  return { entries: [], updatedAt: null };
}

function saveReviewTrainingEntry(entry = {}) {
  const store = loadReviewTrainingStore();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(entry.date || '')) ? entry.date : nowOffsetISO().slice(0, 10);
  const clean = {
    date,
    cycleStage: String(entry.cycleStage || '').trim(), // 冰点期|修复期|发酵期|高潮期|分歧期|退潮期
    mainThemes: Array.isArray(entry.mainThemes) ? entry.mainThemes.slice(0, 3) : [],
    subThemes: Array.isArray(entry.subThemes) ? entry.subThemes.slice(0, 3) : [],
    marketLeader: String(entry.marketLeader || '').trim(),
    themeLeaders: String(entry.themeLeaders || '').trim(),
    midCapArmy: String(entry.midCapArmy || '').trim(),
    followers: String(entry.followers || '').trim(),
    nextDayPlan: String(entry.nextDayPlan || '').trim().slice(0, 600),
    savedAt: nowOffsetISO(),
  };
  const idx = store.entries.findIndex((e) => e.date === date);
  if (idx >= 0) store.entries[idx] = clean;
  else store.entries.unshift(clean);
  store.entries.sort((a, b) => b.date.localeCompare(a.date));
  store.entries = store.entries.slice(0, 90);
  store.updatedAt = clean.savedAt;
  fs.writeFileSync(TRAINING_PATH, JSON.stringify(store, null, 2) + '\n', 'utf8');
  return { ok: true, entry: clean, store };
}

module.exports = {
  fetchShortTermSprite,
  fetchDefaultShortTermSprite,
  parseShortTermSpriteInfo,
  fetchHotRankBoard,
  fetchShortTermNewsFeeds,
  fetchCloudTreemapData,
  fetchAuctionSealRadar,
  fetchDefaultAuctionSealRadar,
  resetAuctionRadarStateForTest,
  fetchDragonTigerList,
  fetchDefaultDragonTigerList,
  fetchSectorRotationQuadrant,
  loadReviewTrainingStore,
  saveReviewTrainingEntry,
};
