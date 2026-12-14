'use strict';

/**
 * 雪球个人数据源连接器（仅限 personal 个人本地版使用）
 *
 * 覆盖 5 大类雪球数据：
 *   1. 社区内容与舆情：关注流、指定大 V 专栏/长文、个股热门/高赞讨论、7×24 快讯、雪球人气热股榜
 *   2. 雪球组合（Cube）：ZH 组合实时持仓权重、净值与历史调仓明细
 *   3. 个人账户数据：雪球自选股与自定义分组同步至工作台自选监控台
 *   4. 财务与基本面摘要：估值、关注人数、核心财务指标（ROE/毛利/营收净利同比）与公告列表
 *   5. 跨市场补充行情：A/港/美补充报价，重点补齐美股盘前/盘后/夜盘报价与市场交易状态
 *
 * 安全与合规红线：
 *   - 仅在 edition.features.allowCommunityScrapers === true（个人版）生效；商业版/开源版硬拦截
 *   - 个人 Cookie 经 server/secret-vault.cjs AES-256-GCM 静态加密存放于本地 xueqiu-config.local.json
 *   - 严禁任何自动解验证码/反爬绕过；遇到登录过期或雪球校验时诚实返回 sessionExpired 提示手动刷新
 *   - 内置温和限频与 LRU TTL 缓存，且支持「浏览器一键同步书签」剪藏导入（完全复用真实浏览器会话）
 */

const fs = require('node:fs');
const crypto = require('node:crypto');
const { stateFile } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { encryptSecret, decryptSecret } = require('./secret-vault.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { normalizeVolume } = require('./cn-volume-unit-contract.cjs');
const { classifyCnCode } = require('./cn-board-rules.cjs');

let _globalMarketsMod = null;
function getCuratedGlobalStocksSafe() {
  try {
    if (!_globalMarketsMod) _globalMarketsMod = require('./global-markets.cjs');
    return Array.isArray(_globalMarketsMod.CURATED_GLOBAL_STOCKS) ? _globalMarketsMod.CURATED_GLOBAL_STOCKS : [];
  } catch {
    return [];
  }
}

const CONFIG_PATH = stateFile('xueqiu-config.local.json');
const CLIPS_PATH = stateFile('xueqiu-clips.local.json');

const ROUTE_OPTIONS = ['cognition', 'methodology', 'both', 'sentiment'];

// 温和缓存，避免频繁请求触发风控
const quoteCache = new LruTtlCache({ maxEntries: 300, defaultTtlMs: 18 * 1000 });
const orderBookCache = new LruTtlCache({ maxEntries: 120, defaultTtlMs: 4 * 1000 });
const metaCache = new LruTtlCache({ maxEntries: 200, defaultTtlMs: 3 * 60 * 1000 });
const listCache = new LruTtlCache({ maxEntries: 80, defaultTtlMs: 60 * 1000 });

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ============================================================================
// 基础工具与符号映射
// ============================================================================

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offMin = -d.getTimezoneOffset();
  const sign = offMin >= 0 ? '+' : '-';
  const absOff = Math.abs(offMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(
    d.getMinutes()
  )}:${pad(d.getSeconds())}${sign}${pad(Math.floor(absOff / 60))}:${pad(absOff % 60)}`;
}

function toValidEpochMs(ts) {
  if (ts === null || ts === undefined || ts === '' || ts === '-' || typeof ts === 'boolean') return null;
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n);
  // Reject implausible pre-2000 epoch values (e.g., 0 or tiny placeholder integers)
  if (ms < 946684800000) return null;
  return ms;
}

const xqTzFmtCache = new Map();
function formatEpochInTzISO(epochMs, timeZone = 'Asia/Shanghai') {
  if (!Number.isFinite(epochMs)) return null;
  const tz = String(timeZone || 'Asia/Shanghai');
  let fmt = xqTzFmtCache.get(tz);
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
    xqTzFmtCache.set(tz, fmt);
  }
  const d = new Date(epochMs);
  if (Number.isNaN(d.getTime())) return null;
  const parts = fmt.formatToParts(d);
  const byType = {};
  for (const p of parts) {
    if (p.type !== 'literal') byType[p.type] = p.value;
  }
  const y = Number(byType.year);
  const mo = Number(byType.month);
  const da = Number(byType.day);
  const h = Number(byType.hour === '24' ? 0 : byType.hour);
  const mi = Number(byType.minute);
  const s = Number(byType.second);
  const localAsUtcMs = Date.UTC(y, mo - 1, da, h, mi, s);
  const truncatedEpochSecMs = Math.floor(epochMs / 1000) * 1000;
  const offsetMin = Math.round((localAsUtcMs - truncatedEpochSecMs) / 60000);
  const pad = (x) => String(x).padStart(2, '0');
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offsetStr = tz === 'UTC' ? 'Z' : `${sign}${pad(Math.floor(absMin / 60))}:${pad(absMin % 60)}`;
  return `${byType.year}-${byType.month}-${byType.day}T${pad(h)}:${pad(mi)}:${pad(s)}${offsetStr}`;
}

function inferXueqiuQuoteTimezone(secInfo, marketObj) {
  const mkt = String(secInfo?.marketKind || marketObj?.region || '').trim().toUpperCase();
  if (mkt === 'US') return 'America/New_York';
  if (mkt === 'HK') return 'Asia/Hong_Kong';
  if (mkt === 'CN') return 'Asia/Shanghai';
  if (mkt === 'JP') return 'Asia/Tokyo';
  if (mkt === 'KR') return 'Asia/Seoul';
  if (mkt === 'TW') return 'Asia/Taipei';
  if (mkt === 'UK') return 'Europe/London';
  if (mkt === 'FR') return 'Europe/Paris';
  if (mkt === 'DE') return 'Europe/Berlin';
  return 'Asia/Shanghai';
}

function formatTsISO(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return '';
  const ms = n < 1e12 ? n * 1000 : n;
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatCnDateTimeParts(ts) {
  const n = Number(ts);
  if (!Number.isFinite(n) || n <= 0) return null;
  const ms = n < 1e12 ? n * 1000 : n;
  // 统一换算为东八区（UTC+8）A股交易时区，避免跨时区运行偏移
  const d = new Date(ms + 8 * 3600 * 1000);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (x) => String(x).padStart(2, '0');
  const date = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const hhmm = `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
  return { date, hhmm, full: `${date} ${hhmm}` };
}

function roundNum(v, digits = 2) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Number(n.toFixed(digits));
}

function toNullableNum(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function sha1Short(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex').slice(0, 14);
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}

function assertPersonalXueqiuAllowed() {
  const ed = getEditionInfo();
  if (!ed.features.allowCommunityScrapers) {
    const err = new Error(
      ed.isOpenSource
        ? '开源版默认关闭第三方社区数据源连接器（雪球仅限本地个人研究版使用）'
        : '商业版已按合规边界关闭第三方社区数据源连接器（雪球仅限本地个人研究版使用）'
    );
    err.code = 'EDITION_FEATURE_DISABLED';
    err.statusCode = 403;
    throw err;
  }
}

function isPersonalXueqiuAllowed() {
  return Boolean(getEditionInfo().features.allowCommunityScrapers);
}

/**
 * 解析用户粘贴的 Cookie 文本：支持完整 Cookie 头、document.cookie 或单独 xq_a_token
 */
function parseCookieInput(rawCookie) {
  let clean = String(rawCookie || '').trim();
  if (!clean) return { normalized: '', xqAToken: '', userId: '' };
  clean = clean.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, '; ').trim();
  if (!clean.includes('=') && /^[A-Za-z0-9._-]{16,}$/.test(clean)) {
    clean = `xq_a_token=${clean}`;
  }
  const map = new Map();
  for (const seg of clean.split(';')) {
    const idx = seg.indexOf('=');
    if (idx <= 0) continue;
    const k = seg.slice(0, idx).trim();
    const v = seg.slice(idx + 1).trim();
    if (k && v) map.set(k, v);
  }
  const xqAToken = map.get('xq_a_token') || '';
  const userId = map.get('u') || map.get('xq_id_token_uid') || '';
  const normalized = Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
  return { normalized, xqAToken, userId };
}

function maskToken(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '****';
  return `${s.slice(0, 4)}...${s.slice(-4)}`;
}

/**
 * 工作台 secid -> 雪球 symbol
 *  - 1.600519 -> SH600519
 *  - 0.300308 -> SZ300308
 *  - 0.430047 / 0.83xxxx / 0.92xxxx -> BJ430047
 *  - 116.00700 -> 00700
 *  - 105.NVDA / 106.TSM / 107.SPY -> NVDA / TSM / SPY
 */
function secidToXueqiuSymbol(secidOrSym) {
  const raw = String(secidOrSym || '').trim();
  if (!raw) return null;

  // 已经是雪球格式（SH/SZ/BJ + 6位，或 5位港股，或纯美股字母）
  if (/^(SH|SZ|BJ)\d{6}$/i.test(raw)) return raw.toUpperCase();
  if (/^\d{5}$/.test(raw)) return raw;
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(raw) && !raw.includes('.SH') && !raw.includes('.SZ') && !raw.includes('.HK') && !raw.includes('.US')) {
    return raw.toUpperCase();
  }

  // 常见标准代码（600519.SH / 00700.HK / NVDA.US）
  const upper = raw.toUpperCase();
  if (/^\d{6}\.(SH|SZ|BJ)$/.test(upper)) {
    const cnInfo = classifyCnCode(upper);
    if (cnInfo) return `${cnInfo.market}${cnInfo.code}`;
    const [code, mkt] = upper.split('.');
    return `${mkt}${code}`;
  }
  if (/^\d{1,5}\.HK$/.test(upper)) {
    return upper.split('.')[0].padStart(5, '0');
  }
  if (/^[A-Z0-9.-]+\.US$/.test(upper)) {
    return upper.replace(/\.US$/, '');
  }

  // 工作台 secid 格式（mktNum.code）
  if (!raw.includes('.')) return null;
  const [mktNum, ...rest] = raw.split('.');
  const code = rest.join('.').trim();
  if (!code) return null;

  if ((mktNum === '0' || mktNum === '1') && /^\d{6}$/.test(code)) {
    const cnInfo = classifyCnCode(raw);
    if (cnInfo) return `${cnInfo.market}${cnInfo.code}`;
  }
  if (mktNum === '1') return `SH${code}`;
  if (mktNum === '0') {
    const isBj = /^(4|8|92)/.test(code);
    return `${isBj ? 'BJ' : 'SZ'}${code}`;
  }
  if (mktNum === '116' || mktNum === '128') {
    return /^\d+$/.test(code) ? code.padStart(5, '0') : code.toUpperCase();
  }
  if (['105', '106', '107', '153'].includes(mktNum)) {
    return code.toUpperCase();
  }
  return null;
}

/**
 * 雪球 symbol -> 工作台标准标的元信息（secid, code, secuCode, marketKind, currency, exchange）
 */
function xueqiuSymbolToSecidInfo(xqSymbol, hints = {}) {
  const sym = String(xqSymbol || '').trim().toUpperCase();
  if (!sym) return null;

  // 1. A股 SH/SZ/BJ
  const cnMatch = sym.match(/^(SH|SZ|BJ)(\d{6})$/);
  if (cnMatch) {
    const mkt = cnMatch[1];
    const code = cnMatch[2];
    const secid = mkt === 'SH' ? `1.${code}` : `0.${code}`;
    return {
      secid,
      code,
      secuCode: `${code}.${mkt}`,
      marketKind: 'CN',
      currency: 'CNY',
      exchange: mkt === 'SH' ? 'SSE' : mkt === 'BJ' ? 'BSE' : 'SZSE',
      xueqiuSymbol: sym,
    };
  }

  // 2. 港股 5 位数字
  if (/^\d{4,5}$/.test(sym)) {
    const code = sym.padStart(5, '0');
    return {
      secid: `116.${code}`,
      code,
      secuCode: `${code}.HK`,
      marketKind: 'HK',
      currency: 'HKD',
      exchange: 'HKEX',
      xueqiuSymbol: code,
    };
  }

  // 3. 优先匹配内置精选全球股票池（保留精确 105/106/107 交易所编号）
  const curated = getCuratedGlobalStocksSafe().find(
    (s) => String(s.code || '').toUpperCase() === sym && s.marketKind === 'US'
  );
  if (curated) {
    return {
      secid: curated.secid,
      code: curated.code,
      secuCode: curated.secuCode,
      marketKind: curated.marketKind,
      currency: curated.currency,
      exchange: curated.exchange,
      xueqiuSymbol: sym,
    };
  }

  // 4. 美股代码（排除 ZH 组合）
  if (!/^ZH\d+$/i.test(sym) && /^[A-Z][A-Z0-9.-]{0,9}$/.test(sym)) {
    const exRaw = String(hints.exchange || '').toUpperCase();
    let mktNum = '105';
    let exchange = 'NASDAQ';
    if (exRaw.includes('NYSE') && !exRaw.includes('ARCA')) {
      mktNum = '106';
      exchange = 'NYSE';
    } else if (exRaw.includes('AMEX') || exRaw.includes('ARCA') || exRaw.includes('BATS')) {
      mktNum = '107';
      exchange = 'AMEX';
    }
    return {
      secid: `${mktNum}.${sym}`,
      code: sym,
      secuCode: `${sym}.US`,
      marketKind: 'US',
      currency: 'USD',
      exchange,
      xueqiuSymbol: sym,
    };
  }

  return null;
}

function inferMarketPathFromSymbol(xqSym) {
  if (/^(SH|SZ|BJ)\d{6}$/i.test(xqSym)) return 'cn';
  if (/^\d{5}$/.test(xqSym)) return 'hk';
  return 'us';
}

// ============================================================================
// 配置与剪藏本地持久化
// ============================================================================

function buildDefaultConfig() {
  return {
    version: 1,
    enabled: false,
    cookieEnc: '',
    userId: '',
    screenName: '',
    lastVerifiedAt: null,
    lastVerifyOk: null,
    lastVerifyMessage: '',
    supplementQuotes: true,
    intelEnabled: true,
    intelRoute: 'cognition',
    includeHomeTimeline: true,
    includeHotRank: true,
    includeFlashNews: true,
    minPostChars: 55,
    followedUsers: [], // [{ uid, name, note, enabled, route }]
    trackedCubes: [], // [{ symbol, name, enabled, route }]
    trackedStockSymbols: [], // ['SH600519', 'NVDA']
    updatedAt: null,
  };
}

function loadRawConfig() {
  const def = buildDefaultConfig();
  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        const cookiePlain = raw.cookieEnc ? decryptSecret(raw.cookieEnc) : raw.cookie ? decryptSecret(raw.cookie) : '';
        return {
          ...def,
          ...raw,
          cookiePlain,
          followedUsers: Array.isArray(raw.followedUsers) ? raw.followedUsers : [],
          trackedCubes: Array.isArray(raw.trackedCubes) ? raw.trackedCubes : [],
          trackedStockSymbols: Array.isArray(raw.trackedStockSymbols) ? raw.trackedStockSymbols : [],
        };
      }
    }
  } catch {
    // ignore malformed local file
  }
  return { ...def, cookiePlain: '' };
}

function getSafeConfig() {
  const raw = loadRawConfig();
  const parsed = parseCookieInput(raw.cookiePlain);
  const clips = loadClipStore();
  return {
    allowed: isPersonalXueqiuAllowed(),
    enabled: Boolean(raw.enabled),
    hasCookie: Boolean(parsed.xqAToken || parsed.normalized),
    hasToken: Boolean(parsed.xqAToken),
    tokenMasked: maskToken(parsed.xqAToken || parsed.normalized),
    userId: raw.userId || parsed.userId || '',
    screenName: raw.screenName || '',
    lastVerifiedAt: raw.lastVerifiedAt || null,
    lastVerifyOk: raw.lastVerifyOk,
    lastVerifyMessage: raw.lastVerifyMessage || '',
    supplementQuotes: raw.supplementQuotes !== false,
    intelEnabled: raw.intelEnabled !== false,
    intelRoute: ROUTE_OPTIONS.includes(raw.intelRoute) ? raw.intelRoute : 'cognition',
    includeHomeTimeline: raw.includeHomeTimeline !== false,
    includeHotRank: raw.includeHotRank !== false,
    includeFlashNews: raw.includeFlashNews !== false,
    minPostChars: Math.max(0, Math.min(500, Number(raw.minPostChars ?? 55))),
    followedUsers: raw.followedUsers || [],
    trackedCubes: raw.trackedCubes || [],
    trackedStockSymbols: raw.trackedStockSymbols || [],
    clipStats: {
      postsCount: (clips.posts || []).length,
      watchlistCount: (clips.watchlist || []).length,
      cubesCount: Object.keys(clips.cubes || {}).length,
      quotesCount: Object.keys(clips.quotes || {}).length,
      lastClipAt: clips.updatedAt || null,
    },
    updatedAt: raw.updatedAt || null,
  };
}

function saveConfig(patch = {}) {
  assertPersonalXueqiuAllowed();
  const cur = loadRawConfig();
  const next = {
    version: 1,
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
    cookieEnc: cur.cookieEnc || '',
    userId: typeof patch.userId === 'string' ? patch.userId.trim() : cur.userId,
    screenName: typeof patch.screenName === 'string' ? patch.screenName.trim() : cur.screenName,
    lastVerifiedAt: patch.lastVerifiedAt !== undefined ? patch.lastVerifiedAt : cur.lastVerifiedAt,
    lastVerifyOk: patch.lastVerifyOk !== undefined ? patch.lastVerifyOk : cur.lastVerifyOk,
    lastVerifyMessage: patch.lastVerifyMessage !== undefined ? patch.lastVerifyMessage : cur.lastVerifyMessage,
    supplementQuotes: typeof patch.supplementQuotes === 'boolean' ? patch.supplementQuotes : cur.supplementQuotes,
    intelEnabled: typeof patch.intelEnabled === 'boolean' ? patch.intelEnabled : cur.intelEnabled,
    intelRoute: ROUTE_OPTIONS.includes(patch.intelRoute) ? patch.intelRoute : cur.intelRoute,
    includeHomeTimeline:
      typeof patch.includeHomeTimeline === 'boolean' ? patch.includeHomeTimeline : cur.includeHomeTimeline,
    includeHotRank: typeof patch.includeHotRank === 'boolean' ? patch.includeHotRank : cur.includeHotRank,
    includeFlashNews: typeof patch.includeFlashNews === 'boolean' ? patch.includeFlashNews : cur.includeFlashNews,
    minPostChars:
      patch.minPostChars !== undefined
        ? Math.max(0, Math.min(500, Number(patch.minPostChars) || 0))
        : cur.minPostChars,
    followedUsers: Array.isArray(patch.followedUsers)
      ? patch.followedUsers
          .map((u) => ({
            uid: String(u?.uid || '').replace(/[^\d]/g, ''),
            name: String(u?.name || u?.uid || '').trim().slice(0, 40),
            note: String(u?.note || '').trim().slice(0, 80),
            enabled: u?.enabled !== false,
            route: ROUTE_OPTIONS.includes(u?.route) ? u.route : 'cognition',
          }))
          .filter((u) => u.uid)
          .slice(0, 40)
      : cur.followedUsers,
    trackedCubes: Array.isArray(patch.trackedCubes)
      ? patch.trackedCubes
          .map((c) => {
            const sym = String(c?.symbol || '')
              .trim()
              .toUpperCase();
            return {
              symbol: sym.startsWith('ZH') ? sym : /^\d+$/.test(sym) ? `ZH${sym}` : sym,
              name: String(c?.name || sym).trim().slice(0, 48),
              enabled: c?.enabled !== false,
              route: ROUTE_OPTIONS.includes(c?.route) ? c.route : 'cognition',
            };
          })
          .filter((c) => /^ZH\d+$/i.test(c.symbol))
          .slice(0, 30)
      : cur.trackedCubes,
    trackedStockSymbols: Array.isArray(patch.trackedStockSymbols)
      ? Array.from(
          new Set(
            patch.trackedStockSymbols
              .map((s) => secidToXueqiuSymbol(s) || String(s || '').trim().toUpperCase())
              .filter(Boolean)
          )
        ).slice(0, 30)
      : cur.trackedStockSymbols,
    updatedAt: nowOffsetISO(),
  };

  if (patch.clearCookie === true) {
    next.cookieEnc = '';
    next.lastVerifyOk = null;
    next.lastVerifyMessage = '已清除本地雪球登录 Cookie';
    next.screenName = '';
  } else if (typeof patch.cookie === 'string' && patch.cookie.trim()) {
    const parsed = parseCookieInput(patch.cookie);
    if (!parsed.normalized) {
      throw new Error('未能从输入中解析出有效 Cookie，请粘贴包含 xq_a_token 的完整 Cookie');
    }
    next.cookieEnc = encryptSecret(parsed.normalized);
    if (parsed.userId) {
      const parsedRealUid = /^\d{5,11}$/.test(parsed.userId) && parsed.userId !== '0';
      const curRealUid = /^\d{5,11}$/.test(next.userId || '') && next.userId !== '0';
      if (parsedRealUid || !curRealUid) {
        next.userId = parsed.userId;
      }
    }
    if (patch.enabled === undefined) next.enabled = true;
  }

  atomicWriteFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  clearXueqiuCaches();
  return getSafeConfig();
}

function loadClipStore() {
  try {
    if (fs.existsSync(CLIPS_PATH)) {
      const raw = JSON.parse(fs.readFileSync(CLIPS_PATH, 'utf8'));
      if (raw && typeof raw === 'object') {
        return {
          posts: Array.isArray(raw.posts) ? raw.posts : [],
          watchlist: Array.isArray(raw.watchlist) ? raw.watchlist : [],
          cubes: raw.cubes && typeof raw.cubes === 'object' ? raw.cubes : {},
          quotes: raw.quotes && typeof raw.quotes === 'object' ? raw.quotes : {},
          updatedAt: raw.updatedAt || null,
        };
      }
    }
  } catch {
    // ignore
  }
  return { posts: [], watchlist: [], cubes: {}, quotes: {}, updatedAt: null };
}

function saveClipStore(store) {
  const clean = {
    posts: (store.posts || []).slice(0, 120),
    watchlist: (store.watchlist || []).slice(0, 500),
    cubes: store.cubes || {},
    quotes: store.quotes || {},
    updatedAt: nowOffsetISO(),
  };
  atomicWriteFileSync(CLIPS_PATH, JSON.stringify(clean, null, 2) + '\n', 'utf8');
  return clean;
}

function clearXueqiuCaches() {
  quoteCache.clear();
  orderBookCache.clear();
  metaCache.clear();
  listCache.clear();
}

// ============================================================================
// 温和 HTTP 客户端（不自动绕过任何验证码/WAF，明确识别登录过期）
// ============================================================================

let lastReqTs = 0;

async function gentleRateWait(minGapMs = 180) {
  const now = Date.now();
  const wait = lastReqTs + minGapMs - now;
  if (wait > 0) {
    await new Promise((r) => setTimeout(r, Math.min(wait, 600)));
  }
  lastReqTs = Date.now();
}

function buildXueqiuHeaders(cookieStr, referer = 'https://xueqiu.com/') {
  const headers = {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    Referer: referer,
    Origin: 'https://xueqiu.com',
    'X-Requested-With': 'XMLHttpRequest',
  };
  if (cookieStr) headers.Cookie = cookieStr;
  return headers;
}

async function fetchXueqiuJson(url, options = {}) {
  assertPersonalXueqiuAllowed();
  const cfg = loadRawConfig();
  const cookieOverride = typeof options.cookie === 'string' ? parseCookieInput(options.cookie).normalized : null;
  const cookieStr = cookieOverride !== null ? cookieOverride : cfg.cookiePlain || '';
  const requireAuth = options.requireAuth !== false;

  if (requireAuth && !cookieStr) {
    const err = new Error('尚未登录雪球（可点击一键弹出雪球登录窗口，或使用浏览器剪藏书签）');
    err.code = 'XUEQIU_NOT_CONFIGURED';
    err.statusCode = 401;
    err.sessionExpired = false;
    throw err;
  }

  await gentleRateWait(options.minGapMs ?? 150);

  const timeoutMs = Math.max(2000, Math.min(12000, Number(options.timeoutMs || 6500)));
  const res = await fetch(url, {
    headers: buildXueqiuHeaders(cookieStr, options.referer || 'https://xueqiu.com/'),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const text = await res.text();
  const trimmed = text.trim();

  // 明确识别风控/验证页面或 HTML 登录跳转（绝不尝试绕过）
  if (
    res.status === 401 ||
    res.status === 403 ||
    trimmed.startsWith('<!DOCTYPE') ||
    trimmed.startsWith('<html') ||
    trimmed.includes('aliyun_waf') ||
    trimmed.includes('captcha') ||
    trimmed.includes('安全验证')
  ) {
    const err = new Error(
      res.status === 401
        ? '雪球登录态已过期（401），请在浏览器重新登录雪球后刷新本地 Cookie，或直接使用「浏览器一键剪藏书签」'
        : '雪球触发登录校验或访问验证（403/验证页），请手动在浏览器完成验证后更新 Cookie，或改用「浏览器一键剪藏书签」'
    );
    err.code = 'XUEQIU_SESSION_EXPIRED';
    err.statusCode = 401;
    err.sessionExpired = true;
    err.httpStatus = res.status;
    throw err;
  }

  let json;
  try {
    json = JSON.parse(trimmed);
  } catch {
    throw new Error(`雪球接口返回非 JSON 内容（HTTP ${res.status}）`);
  }

  // 雪球业务错误码：400016 登录失效 / 400012 需验证
  const errCode = Number(json?.error_code);
  if (Number.isFinite(errCode) && errCode !== 0) {
    const msg = String(json?.error_description || json?.message || `雪球接口错误 ${errCode}`);
    const isAuthErr = errCode === 400016 || errCode === 400012 || errCode === 20001 || /登录|token|cookie|验证/i.test(msg);
    const err = new Error(
      isAuthErr
        ? `雪球登录态无效或已过期（${errCode}：${msg}），请重新弹出雪球登录窗口或更新 Cookie`
        : `雪球接口返回错误（${errCode}）：${msg}`
    );
    err.code = isAuthErr ? 'XUEQIU_SESSION_EXPIRED' : 'XUEQIU_API_ERROR';
    if (isAuthErr) err.statusCode = 401;
    err.sessionExpired = isAuthErr;
    err.xueqiuErrorCode = errCode;
    throw err;
  }

  return json;
}

// ============================================================================
// 0. 登录态连通性验证
// ============================================================================

async function testXueqiuConnection(cookieDraft = null) {
  assertPersonalXueqiuAllowed();
  const started = Date.now();
  const cfg = loadRawConfig();
  const cookieToTest = typeof cookieDraft === 'string' && cookieDraft.trim() ? cookieDraft : cfg.cookiePlain;
  const parsed = parseCookieInput(cookieToTest);

  if (!parsed.normalized) {
    return {
      ok: false,
      sessionExpired: false,
      latencyMs: 0,
      message: '请先粘贴你在浏览器登录雪球后的 Cookie（需包含 xq_a_token）',
    };
  }

  try {
    // 用单股批量行情（包含美股盘前盘后字段）+ 个人自选组列表做双重轻量校验
    const quoteRes = await fetchXueqiuJson(
      'https://stock.xueqiu.com/v5/stock/batch/quote.json?symbol=SH600519,NVDA&extend=detail',
      { cookie: parsed.normalized, timeoutMs: 7000 }
    );
    const items = Array.isArray(quoteRes?.data?.items) ? quoteRes.data.items : [];
    const nvda = items.find((it) => String(it?.quote?.symbol || '').toUpperCase() === 'NVDA');
    const mt = items.find((it) => String(it?.quote?.symbol || '').toUpperCase() === 'SH600519');

    let userId = parsed.userId || cfg.userId || '';
    let screenName = cfg.screenName || '';
    let watchlistGroupCount = 0;

    try {
      const pfRes = await fetchXueqiuJson(
        'https://stock.xueqiu.com/v5/stock/portfolio/list.json?system=true',
        { cookie: parsed.normalized, timeoutMs: 5500 }
      );
      const cats = Array.isArray(pfRes?.data?.stocks) ? pfRes.data.stocks : [];
      watchlistGroupCount = cats.length;
    } catch {
      // 非致命：部分仅含访客 xq_a_token 的 Cookie 仍可读行情与热榜
    }

    if (userId) {
      try {
        const uRes = await fetchXueqiuJson(
          `https://xueqiu.com/statuses/original/show.json?user_id=${encodeURIComponent(userId)}`,
          { cookie: parsed.normalized, timeoutMs: 4500 }
        );
        if (uRes?.user?.screen_name) screenName = String(uRes.user.screen_name);
      } catch {
        // ignore optional profile probe
      }
    }

    const latencyMs = Date.now() - started;
    const extInfo = nvda ? normalizeXueqiuQuoteItem(nvda) : null;
    const parts = [
      `连通成功 (${latencyMs}ms)`,
      mt?.quote?.current != null ? `茅台 ${mt.quote.current}` : '',
      nvda?.quote?.current != null ? `NVDA $${nvda.quote.current}` : '',
      extInfo?.extendedPrice != null ? `${extInfo.extendedLabel} $${extInfo.extendedPrice}` : '',
      watchlistGroupCount > 0 ? `检测到 ${watchlistGroupCount} 个自选分组` : '',
    ].filter(Boolean);
    const message = parts.join(' / ');

    if (!cookieDraft) {
      saveConfig({
        userId,
        screenName,
        lastVerifiedAt: nowOffsetISO(),
        lastVerifyOk: true,
        lastVerifyMessage: message,
      });
    }

    return {
      ok: true,
      sessionExpired: false,
      latencyMs,
      userId,
      screenName,
      watchlistGroupCount,
      sampleQuote: extInfo,
      message,
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    if (!cookieDraft) {
      saveConfig({
        lastVerifiedAt: nowOffsetISO(),
        lastVerifyOk: false,
        lastVerifyMessage: err.message,
      });
    }
    return {
      ok: false,
      sessionExpired: Boolean(err.sessionExpired),
      latencyMs,
      message: err.message,
    };
  }
}

// ============================================================================
// 5. 跨市场补充行情（重点：美股盘前 / 盘后 / 夜盘 + 关注人数 + 估值补充）
// ============================================================================

function resolveExtendedSession(marketObj, quoteObj) {
  const statusStr = String(marketObj?.status || '').trim();
  const statusId = Number(marketObj?.status_id);
  const hasExt = toNullableNum(quoteObj?.current_ext) != null;

  if (/盘前|pre/i.test(statusStr) || statusId === 2) {
    return { session: 'pre', label: '盘前', marketStatus: statusStr || '盘前交易' };
  }
  if (/盘后|after|post/i.test(statusStr) || statusId === 7) {
    return { session: 'post', label: '盘后', marketStatus: statusStr || '盘后交易' };
  }
  if (/夜盘|overnight/i.test(statusStr) || statusId === 9) {
    return { session: 'overnight', label: '夜盘', marketStatus: statusStr || '夜盘交易' };
  }
  if (/交易中|盘中|trading/i.test(statusStr) || statusId === 5) {
    return { session: hasExt ? 'post' : 'regular', label: hasExt ? '盘前/盘后' : '盘中', marketStatus: statusStr || '交易中' };
  }
  if (hasExt) {
    return { session: 'post', label: '盘后/盘前', marketStatus: statusStr || '已收盘' };
  }
  return { session: 'closed', label: '', marketStatus: statusStr || '休市' };
}

function normalizeXueqiuQuoteItem(item) {
  const q = item?.quote || item || {};
  const m = item?.market || {};
  const xqSymbol = String(q.symbol || '').trim().toUpperCase();
  if (!xqSymbol) return null;

  const secInfo = xueqiuSymbolToSecidInfo(xqSymbol, { exchange: q.exchange });
  const price = roundNum(q.current, 3);
  const preClose = roundNum(q.last_close, 3);
  const pct = roundNum(q.percent, 2);
  const chg = roundNum(q.chg, 3);

  const rawTimestamp = toValidEpochMs(q.timestamp);
  const rawExtendedTimestamp = toValidEpochMs(q.timestamp_ext);
  const quoteTimezone = inferXueqiuQuoteTimezone(secInfo, m);
  const quoteTime = rawTimestamp != null ? formatEpochInTzISO(rawTimestamp, quoteTimezone) : null;
  const quoteDate = quoteTime ? quoteTime.slice(0, 10) : null;
  const extendedQuoteTime = rawExtendedTimestamp != null ? formatEpochInTzISO(rawExtendedTimestamp, quoteTimezone) : null;
  const marketStatusId = toNullableNum(m?.status_id);

  const extendedPrice = roundNum(q.current_ext, 3);
  const extendedPct = roundNum(q.percent_ext, 2);
  const extendedChg = roundNum(q.chg_ext, 3);
  const extendedTime = formatTsISO(q.timestamp_ext);
  const extMeta = resolveExtendedSession(m, q);

  const delayTag = Number(m?.delay_tag);
  const delayDesc =
    delayTag === 0
      ? '实时'
      : delayTag > 0
      ? `延时${delayTag}分钟`
      : String(m?.region || '').toUpperCase() === 'HK'
      ? '港股口径(依账号行情包)'
      : '雪球补充';

  return {
    xueqiuSymbol: xqSymbol,
    secid: secInfo?.secid || null,
    name: String(q.name || '').trim(),
    exchange: String(q.exchange || secInfo?.exchange || '').trim(),
    currency: String(q.currency || secInfo?.currency || '').trim(),
    price,
    preClose,
    open: roundNum(q.open, 3),
    high: roundNum(q.high, 3),
    low: roundNum(q.low, 3),
    pct,
    chg,
    volume: toNullableNum(q.volume),
    amount: toNullableNum(q.amount),
    turnoverPct: roundNum(q.turnover_rate, 2),
    amplitudePct: roundNum(q.amplitude, 2),
    volumeRatio: roundNum(q.volume_ratio, 2),
    peTtm: roundNum(q.pe_ttm, 2),
    peLyr: roundNum(q.pe_lyr, 2),
    pb: roundNum(q.pb, 2),
    ps: roundNum(q.ps, 2),
    dividendYield: roundNum(q.dividend_yield, 2),
    marketCap: toNullableNum(q.market_capital),
    floatMarketCap: toNullableNum(q.float_market_capital),
    high52w: roundNum(q.high52w, 3),
    low52w: roundNum(q.low52w, 3),
    limitUp: roundNum(q.limit_up, 3),
    limitDown: roundNum(q.limit_down, 3),
    avgPrice: roundNum(q.avg_price, 3),
    eps: roundNum(q.eps, 3),
    navps: roundNum(q.navps, 3),
    followers: toNullableNum(q.followers),
    extendedPrice,
    extendedPct,
    extendedChg,
    extendedTime,
    extendedQuoteTime,
    extendedSession: extMeta.session,
    extendedLabel: extMeta.label,
    marketStatus: extMeta.marketStatus,
    marketStatusId,
    delayTag: Number.isFinite(delayTag) ? delayTag : null,
    delayDesc,
    rawTimestamp,
    rawExtendedTimestamp,
    quoteTime,
    quoteDate,
    quoteTimezone,
    updatedAt: formatTsISO(q.timestamp) || null,
  };
}

/**
 * 批量获取雪球补充行情（用于 Watchlist / GlobalMarkets / FullscreenModal）
 * 默认静默降级：未启用或 Cookie 失效时返回空 Map 或本地剪藏缓存，绝不拖慢或打断主行情
 */
async function fetchXueqiuSupplementQuotes(secidList, options = {}) {
  const result = new Map();
  if (!isPersonalXueqiuAllowed()) return result;

  const list = Array.isArray(secidList) ? secidList.filter(Boolean) : [];
  if (list.length === 0) return result;

  const cfg = loadRawConfig();
  const clipStore = loadClipStore();

  // 先用本地剪藏的近期快照垫底（12小时内有效）
  const now = Date.now();
  for (const secid of list) {
    const xqSym = secidToXueqiuSymbol(secid);
    if (!xqSym) continue;
    const clipped = clipStore.quotes?.[xqSym];
    if (clipped && clipped._savedMs && now - clipped._savedMs < 12 * 3600 * 1000) {
      result.set(secid, { ...clipped, secid, fromClip: true });
    }
  }

  if (!cfg.enabled || !cfg.supplementQuotes || !cfg.cookiePlain) {
    return result;
  }

  const missingPairs = [];
  for (const secid of list) {
    const xqSym = secidToXueqiuSymbol(secid);
    if (!xqSym) continue;
    const cached = quoteCache.get(xqSym, options.ttlMs ?? 18 * 1000);
    if (cached) {
      result.set(secid, { ...cached, secid });
    } else {
      missingPairs.push({ secid, xqSym });
    }
  }

  if (missingPairs.length === 0) return result;

  // 单次批量最多 30 个标的，最多 2 批，防止拖慢看板
  const batches = [];
  for (let i = 0; i < Math.min(missingPairs.length, 60); i += 30) {
    batches.push(missingPairs.slice(i, i + 30));
  }

  for (const batch of batches) {
    const syms = Array.from(new Set(batch.map((b) => b.xqSym)));
    try {
      const json = await fetchXueqiuJson(
        `https://stock.xueqiu.com/v5/stock/batch/quote.json?symbol=${encodeURIComponent(syms.join(','))}&extend=detail`,
        { timeoutMs: options.timeoutMs ?? 3800 }
      );
      const rows = Array.isArray(json?.data?.items) ? json.data.items : [];
      const bySym = new Map();
      for (const row of rows) {
        const norm = normalizeXueqiuQuoteItem(row);
        if (norm) {
          quoteCache.set(norm.xueqiuSymbol, norm);
          bySym.set(norm.xueqiuSymbol, norm);
        }
      }
      for (const pair of batch) {
        const hit = bySym.get(pair.xqSym);
        if (hit) result.set(pair.secid, { ...hit, secid: pair.secid });
      }
    } catch {
      // 补充通道严格静默降级，绝不影响东财/腾讯主行情
      break;
    }
  }

  return result;
}

/**
 * 批量获取雪球实时报价（通道 1 主源适配器，失败时抛清晰错误以便 router 回退）
 */
async function fetchXueqiuBatchQuotes(secidList, options = {}) {
  assertPersonalXueqiuAllowed();
  const list = Array.isArray(secidList) ? secidList.filter(Boolean) : [];
  const result = new Map();
  if (list.length === 0) return result;

  const bypassCache = Boolean(options.bypassCache);
  const ttlMs = options.ttlMs ?? 12 * 1000;
  const missingPairs = [];
  for (const secid of list) {
    const xqSym = secidToXueqiuSymbol(secid);
    if (!xqSym) continue;
    const cached = !bypassCache ? quoteCache.get(xqSym, ttlMs) : null;
    if (cached) {
      result.set(secid, { ...cached, secid });
    } else {
      missingPairs.push({ secid, xqSym });
    }
  }

  if (missingPairs.length === 0) return result;

  const batches = [];
  for (let i = 0; i < missingPairs.length; i += 30) {
    batches.push(missingPairs.slice(i, i + 30));
  }

  for (const batch of batches) {
    const syms = Array.from(new Set(batch.map((b) => b.xqSym)));
    const json = await fetchXueqiuJson(
      `https://stock.xueqiu.com/v5/stock/batch/quote.json?symbol=${encodeURIComponent(syms.join(','))}&extend=detail`,
      { timeoutMs: options.timeoutMs ?? 6000 }
    );
    const rows = Array.isArray(json?.data?.items) ? json.data.items : [];
    const bySym = new Map();
    for (const row of rows) {
      const norm = normalizeXueqiuQuoteItem(row);
      if (norm) {
        quoteCache.set(norm.xueqiuSymbol, norm);
        bySym.set(norm.xueqiuSymbol, norm);
      }
    }
    for (const pair of batch) {
      const hit = bySym.get(pair.xqSym);
      if (hit) result.set(pair.secid, { ...hit, secid: pair.secid });
    }
  }

  if (result.size === 0) {
    throw new Error('雪球批量行情返回为空');
  }
  return result;
}

function normalizeXueqiuPankouLots(rawVol, isCnStock) {
  const n = toNullableNum(rawVol);
  if (n == null) return null;
  if (n === 0) return 0;
  if (!isCnStock) return Math.round(n);
  // 雪球 A 股 pankou 接口 bc1..bc5 / sc1..sc5 为股数，换算为标准手数（100股=1手）
  if (n > 0 && n < 100) return 1;
  return Math.round(n / 100);
}

/**
 * 雪球五档实时盘口（stock.xueqiu.com/v5/stock/realtime/pankou.json）
 * 返回兼容 fetchStockOrderBookAndTicks / fetchFreeTencentOrderBook 的标准结构
 */
async function fetchXueqiuOrderBook(secid, options = {}) {
  assertPersonalXueqiuAllowed();
  const xqSym = secidToXueqiuSymbol(secid);
  if (!xqSym) {
    throw new Error(`雪球盘口不支持该标的代码: ${secid}`);
  }

  const bypassCache = Boolean(options.bypassCache);
  const cacheKey = `ob_${xqSym}`;
  if (!bypassCache) {
    const hit = orderBookCache.get(cacheKey, options.ttlMs ?? 4000);
    if (hit) return { ...hit, secid };
  }

  const json = await fetchXueqiuJson(
    `https://stock.xueqiu.com/v5/stock/realtime/pankou.json?symbol=${encodeURIComponent(xqSym)}`,
    {
      timeoutMs: options.timeoutMs ?? 6000,
      referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
    }
  );
  const d = json?.data;
  if (!d || typeof d !== 'object') {
    throw new Error(`雪球五档盘口返回数据为空 (${xqSym})`);
  }

  const isCnStock = /^(SH|SZ|BJ)\d{6}$/i.test(xqSym);
  const allBids = [];
  const allAsks = [];
  for (let i = 1; i <= 10; i++) {
    const bp = roundNum(d[`bp${i}`], 2);
    if (bp != null && bp > 0) {
      allBids.push({
        level: i,
        price: bp,
        volume: normalizeXueqiuPankouLots(d[`bc${i}`], isCnStock),
      });
    }
    const sp = roundNum(d[`sp${i}`], 2);
    if (sp != null && sp > 0) {
      allAsks.push({
        level: i,
        price: sp,
        volume: normalizeXueqiuPankouLots(d[`sc${i}`], isCnStock),
      });
    }
  }

  const currentPrice = roundNum(d.current, 2);
  if (allBids.length === 0 && allAsks.length === 0 && currentPrice == null) {
    throw new Error(`雪球五档盘口无有效买卖档位 (${xqSym})`);
  }

  let qMeta = quoteCache.get(xqSym, 30 * 1000) || null;
  if (!qMeta && options.fetchQuoteMeta !== false) {
    try {
      const qMap = await fetchXueqiuBatchQuotes([secid], {
        timeoutMs: Math.min(options.timeoutMs ?? 6000, 4500),
      });
      qMeta = qMap.get(secid) || null;
    } catch {
      // 报价元数据补全失败不阻断已获取的五档盘口
    }
  }

  const bids = allBids.slice(0, 5);
  const asks = allAsks.slice(0, 5);
  const validBids = bids.filter((x) => x.volume != null);
  const validAsks = asks.filter((x) => x.volume != null);
  const bidSum = validBids.reduce((acc, x) => acc + x.volume, 0);
  const askSum = validAsks.reduce((acc, x) => acc + x.volume, 0);
  const computedWeicha = validBids.length || validAsks.length ? bidSum - askSum : null;
  const computedWeibi =
    computedWeicha != null && bidSum + askSum > 0 ? roundNum((computedWeicha / (bidSum + askSum)) * 100, 2) : null;

  const secInfo = xueqiuSymbolToSecidInfo(xqSym);
  const last = currentPrice ?? roundNum(qMeta?.price, 2);
  const preClose = roundNum(d.last_close ?? qMeta?.preClose, 2);
  const chg = roundNum(qMeta?.chg ?? (last != null && preClose != null ? last - preClose : null), 2);
  const pct = roundNum(qMeta?.pct ?? (last != null && preClose ? ((last - preClose) / preClose) * 100 : null), 2);

  const targetVolUnit = isCnStock ? 'lot' : 'share';
  const orderBookVolNorm =
    qMeta?.volume != null
      ? normalizeVolume({
          symbol: secid,
          provider: 'xueqiu',
          endpoint: 'batch_quote',
          freq: 'snapshot',
          rawVolume: qMeta.volume,
          targetUnit: targetVolUnit,
          amount: qMeta.amount,
          close: last,
        })
      : null;

  const out = {
    secid,
    code: secInfo?.code || String(secid).split('.').slice(1).join('.'),
    name: String(qMeta?.name || d.name || secInfo?.code || xqSym).trim(),
    last,
    preClose,
    open: roundNum(d.open ?? qMeta?.open, 2),
    high: roundNum(d.high ?? qMeta?.high, 2),
    low: roundNum(d.low ?? qMeta?.low, 2),
    chg,
    pct,
    avgPrice: roundNum(qMeta?.avgPrice, 2),
    volumeLots: orderBookVolNorm?.volume != null ? Math.round(orderBookVolNorm.volume) : null,
    volumeUnit: targetVolUnit,
    amountYi: qMeta?.amount != null ? roundNum(qMeta.amount / 1e8, 2) : null,
    outVol: null,
    inVol: null,
    turnoverPct: roundNum(qMeta?.turnoverPct, 2),
    peTtm: roundNum(qMeta?.peTtm, 2),
    amplitudePct: roundNum(qMeta?.amplitudePct, 2),
    circCapYi: qMeta?.floatMarketCap != null ? roundNum(qMeta.floatMarketCap / 1e8, 2) : null,
    totalCapYi: qMeta?.marketCap != null ? roundNum(qMeta.marketCap / 1e8, 2) : null,
    limitUp: roundNum(qMeta?.limitUp, 2),
    limitDown: roundNum(qMeta?.limitDown, 2),
    volumeRatio: roundNum(qMeta?.volumeRatio, 2),
    weibi: computedWeibi ?? roundNum(d.ratio, 2),
    weicha: computedWeicha ?? (d.diff != null ? normalizeXueqiuPankouLots(d.diff, isCnStock) : null),
    orderbookDepth: Math.max(allBids.length, allAsks.length),
    bids,
    asks,
    bids6to10: allBids.length > 5 ? allBids.slice(5, 10) : null,
    asks6to10: allAsks.length > 5 ? allAsks.slice(5, 10) : null,
    sourceTier: 'custom',
    sourceLabel: '雪球实时五档（复用工作台 Cookie）',
  };

  orderBookCache.set(cacheKey, out);
  return out;
}

/**
 * 雪球当日分时序列（stock.xueqiu.com/v5/stock/chart/minute.json?symbol=...&period=1d）
 * 兼容 routeCnIntraday 标准结构，缺失均价/量严格保留 null
 */
async function fetchXueqiuIntraday(secid, options = {}) {
  assertPersonalXueqiuAllowed();
  const xqSym = secidToXueqiuSymbol(secid);
  if (!xqSym) {
    throw new Error(`雪球分时不支持该标的代码: ${secid}`);
  }

  const bypassCache = Boolean(options.bypassCache);
  const cacheKey = `intra_${xqSym}`;
  if (!bypassCache) {
    const hit = listCache.get(cacheKey, options.ttlMs ?? 12 * 1000);
    if (hit) return hit;
  }

  const json = await fetchXueqiuJson(
    `https://stock.xueqiu.com/v5/stock/chart/minute.json?symbol=${encodeURIComponent(xqSym)}&period=1d`,
    {
      timeoutMs: options.timeoutMs ?? 6500,
      referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
    }
  );
  const d = json?.data;
  const rawItems = Array.isArray(d?.items) ? d.items : [];
  if (rawItems.length === 0) {
    throw new Error(`雪球分时数据为空 (${xqSym})`);
  }

  const isCnStock = /^(SH|SZ|BJ)\d{6}$/i.test(xqSym);
  const volumeUnit = isCnStock ? 'lot' : 'share';
  const preClose = roundNum(d?.last_close, 2);
  let tradeDate = '';
  const points = [];
  let prevPrice = preClose;

  for (const it of rawItems) {
    const p = roundNum(it?.current ?? it?.price ?? it?.close, 2);
    if (p == null) continue;
    const parts = formatCnDateTimeParts(it?.timestamp);
    const t = parts ? parts.hhmm : String(it?.time || it?.t || '').trim();
    if (!t) continue;
    if (parts?.date) tradeDate = parts.date;
    // 严禁把现价冒充均价：上游未返回 avg_price 时保留 null
    const a = roundNum(it?.avg_price ?? it?.avgPrice, 2);
    const rawVol = toNullableNum(it?.volume ?? it?.vol);
    const rawAmt = toNullableNum(it?.amount ?? it?.amt);
    // 雪球 A 股分时 volume 为「股」，经统一量纲契约换算为「手」（除以 100）；缺失保留 null，0 保留 0
    const volNorm =
      rawVol != null
        ? normalizeVolume({
            symbol: secid,
            provider: 'xueqiu',
            endpoint: 'minute',
            freq: '1m',
            rawVolume: rawVol,
            targetUnit: volumeUnit,
            amount: rawAmt,
            close: p,
          })
        : null;
    const v = volNorm ? volNorm.volume : null;
    const up = prevPrice != null ? p >= prevPrice : true;
    prevPrice = p;
    points.push({ t, p, a, v, volumeUnit, up });
  }

  if (points.length === 0) {
    throw new Error(`雪球分时未解析出有效价位点 (${xqSym})`);
  }

  const out = {
    available: true,
    barCount: points.length,
    preClose,
    tradeDate,
    volumeUnit,
    points,
    source: 'xueqiu',
  };
  listCache.set(cacheKey, out);
  return out;
}

/**
 * 雪球多周期前复权 K 线（stock.xueqiu.com/v5/stock/chart/kline.json）
 * 支持 day / week / 60m / 15m / 1m，兼容 routeCnKlines 标准结构，缺失量额严格保留 null
 */
async function fetchXueqiuKlines(secid, tf = 'day', count = 240, options = {}) {
  assertPersonalXueqiuAllowed();
  const xqSym = secidToXueqiuSymbol(secid);
  if (!xqSym) {
    throw new Error(`雪球 K 线不支持该标的代码: ${secid}`);
  }

  const periodMap = {
    day: 'day',
    week: 'week',
    '60m': '60m',
    '15m': '15m',
    '1m': '1m',
  };
  const period = periodMap[String(tf || 'day').trim()];
  if (!period) {
    throw new Error(`雪球 K 线不支持周期: ${tf}`);
  }

  const limit = Math.max(10, Math.min(600, Number(count) || (period === 'week' ? 150 : 240)));
  const bypassCache = Boolean(options.bypassCache);
  const cacheKey = `kl_${xqSym}_${period}_${limit}`;
  const defaultTtl = period === 'day' || period === 'week' ? 45 * 1000 : 15 * 1000;
  if (!bypassCache) {
    const hit = listCache.get(cacheKey, options.ttlMs ?? defaultTtl);
    if (hit) return hit;
  }

  const begin = Date.now() + 60 * 1000;
  const url =
    `https://stock.xueqiu.com/v5/stock/chart/kline.json?symbol=${encodeURIComponent(xqSym)}` +
    `&begin=${begin}&period=${encodeURIComponent(period)}&type=before&count=-${limit}&indicator=kline`;
  const json = await fetchXueqiuJson(url, {
    timeoutMs: options.timeoutMs ?? 7000,
    referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
  });

  const d = json?.data;
  const cols = Array.isArray(d?.column) ? d.column : [];
  const rows = Array.isArray(d?.item) ? d.item : [];
  if (rows.length === 0) {
    throw new Error(`雪球 K 线返回为空 (${xqSym}, ${period})`);
  }

  const fallbackIdx = {
    timestamp: 0,
    volume: 1,
    open: 2,
    high: 3,
    low: 4,
    close: 5,
    chg: 6,
    percent: 7,
    turnoverrate: 8,
    amount: 9,
  };
  const idxOf = (name) => {
    const i = cols.indexOf(name);
    if (i >= 0) return i;
    return cols.length === 0 ? fallbackIdx[name] ?? -1 : -1;
  };
  const iTs = idxOf('timestamp');
  const iVol = idxOf('volume');
  const iOpen = idxOf('open');
  const iHigh = idxOf('high');
  const iLow = idxOf('low');
  const iClose = idxOf('close');
  const iChg = idxOf('chg');
  const iPct = idxOf('percent');
  const iTurn = idxOf('turnoverrate');
  const iAmt = idxOf('amount');

  const isCnStock = /^(SH|SZ|BJ)\d{6}$/i.test(xqSym);
  const volumeUnit = isCnStock ? 'lot' : 'share';
  const isIntradayTf = period === '60m' || period === '15m' || period === '1m';
  let prevClose = null;
  const bars = [];

  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const rawTs = iTs >= 0 ? row[iTs] : null;
    const parts = formatCnDateTimeParts(rawTs);
    const date = parts ? (isIntradayTf ? parts.full : parts.date) : String(rawTs || '').trim();
    const open = iOpen >= 0 ? roundNum(row[iOpen], 2) : null;
    const close = iClose >= 0 ? roundNum(row[iClose], 2) : null;
    const high = iHigh >= 0 ? roundNum(row[iHigh], 2) : null;
    const low = iLow >= 0 ? roundNum(row[iLow], 2) : null;
    if (!date || close == null) continue;

    // 缺失成交量/成交额严格保留 null，绝不补 0；雪球 A 股成交量统一经量纲契约从「股」换算为「手」（÷100）
    const rawVol = iVol >= 0 ? toNullableNum(row[iVol]) : null;
    const amt = iAmt >= 0 ? toNullableNum(row[iAmt]) : null;
    const volNorm =
      rawVol != null
        ? normalizeVolume({
            symbol: secid,
            provider: 'xueqiu',
            endpoint: 'kline',
            freq: period,
            rawVolume: rawVol,
            targetUnit: volumeUnit,
            amount: amt,
            close,
          })
        : null;
    const vol = volNorm ? volNorm.volume : null;
    const chg =
      (iChg >= 0 ? roundNum(row[iChg], 2) : null) ??
      (prevClose != null ? roundNum(close - prevClose, 2) : null);
    const pct =
      (iPct >= 0 ? roundNum(row[iPct], 2) : null) ??
      (prevClose ? roundNum(((close - prevClose) / prevClose) * 100, 2) : null);
    const ampBase = prevClose || open;
    const ampPct = ampBase && high != null && low != null ? roundNum(((high - low) / ampBase) * 100, 2) : null;
    const turnoverPct = iTurn >= 0 ? roundNum(row[iTurn], 2) : null;
    prevClose = close;

    bars.push({
      date,
      open,
      close,
      high,
      low,
      vol,
      volumeUnit,
      amt,
      ampPct,
      pct,
      chg,
      turnoverPct,
    });
  }

  if (bars.length === 0) {
    throw new Error(`雪球 K 线未解析出有效柱体 (${xqSym}, ${period})`);
  }

  listCache.set(cacheKey, bars);
  return bars;
}

// ============================================================================
// 1. 社区内容与舆情（热股榜 / 个股讨论 / 关注流 / 大 V 专栏 / 7×24 快讯）
// ============================================================================

async function fetchXueqiuHotStocks(market = 'all', size = 20, options = {}) {
  assertPersonalXueqiuAllowed();
  const typeMap = { all: 10, cn: 12, us: 11, hk: 13 };
  const tCode = typeMap[String(market || 'all').toLowerCase()] ?? 10;
  const limit = Math.max(5, Math.min(40, Number(size) || 20));
  const cacheKey = `hot_${tCode}_${limit}`;
  if (!options?.bypassCache) {
    const hit = listCache.get(cacheKey, options?.ttlMs ?? 60 * 1000);
    if (hit) return hit;
  }

  const json = await fetchXueqiuJson(
    `https://stock.xueqiu.com/v5/stock/hot_stock/list.json?size=${limit}&_type=${tCode}&type=${tCode}`,
    { timeoutMs: options?.timeoutMs ?? 6500 }
  );
  const rawList = Array.isArray(json?.data?.items) ? json.data.items : [];
  const items = rawList.map((row, idx) => {
    const xqSymbol = String(row.symbol || row.code || '').trim().toUpperCase();
    const secInfo = xueqiuSymbolToSecidInfo(xqSymbol);
    return {
      rank: idx + 1,
      xueqiuSymbol: xqSymbol,
      secid: secInfo?.secid || null,
      marketKind: secInfo?.marketKind || 'CN',
      name: String(row.name || xqSymbol).trim(),
      price: roundNum(row.current, 3),
      pct: roundNum(row.percent, 2),
      heatValue: toNullableNum(row.value),
      increment: toNullableNum(row.increment),
      tag: String(row.ad === 1 ? '推广' : row.tag || '').trim(),
      url: xqSymbol ? `https://xueqiu.com/S/${encodeURIComponent(xqSymbol)}` : 'https://xueqiu.com/',
    };
  });

  const out = { ok: true, market: String(market || 'all'), fetchedAt: nowOffsetISO(), items };
  listCache.set(cacheKey, out);
  return out;
}

function normalizeXueqiuPost(row, sourceFallback = '雪球社区') {
  if (!row || typeof row !== 'object') return null;
  const id = String(row.id || row.status_id || sha1Short(row.text || row.title || Math.random()));
  const uid = String(row.user_id || row.user?.id || '');
  const author = String(row.user?.screen_name || row.author || '雪球用户').trim();
  const title = stripHtml(row.title || '');
  const rawBody = stripHtml(row.text || row.description || row.content || '');
  const retweetBody = row.retweeted_status
    ? stripHtml(row.retweeted_status.title ? `${row.retweeted_status.title}\n${row.retweeted_status.text || ''}` : row.retweeted_status.text || '')
    : '';
  const content = [title, rawBody, retweetBody ? `\n【转发原文】${retweetBody}` : ''].filter(Boolean).join('\n').trim();
  if (!content) return null;

  const createdStr = formatTsISO(row.created_at) || String(row.publishedAt || '');
  const date = createdStr ? createdStr.slice(0, 10) : nowOffsetISO().slice(0, 10);
  const url =
    row.url ||
    (row.target
      ? row.target.startsWith('http')
        ? row.target
        : `https://xueqiu.com${row.target}`
      : uid && /^\d+$/.test(id)
      ? `https://xueqiu.com/${uid}/${id}`
      : 'https://xueqiu.com/');

  return {
    id,
    userId: uid,
    author,
    sourceName: sourceFallback,
    title: title || content.slice(0, 48).replace(/\n/g, ' '),
    content,
    excerpt: content.replace(/\s+/g, ' ').slice(0, 220),
    wordCount: content.length,
    publishedAt: createdStr,
    publicationKnown: Boolean(createdStr),
    date,
    likeCount: toNullableNum(row.like_count ?? row.fav_count) || 0,
    replyCount: toNullableNum(row.reply_count) || 0,
    retweetCount: toNullableNum(row.retweet_count) || 0,
    viewCount: toNullableNum(row.view_count) || 0,
    url,
  };
}

async function fetchXueqiuStockDiscussions(secidOrSymbol, options = {}) {
  assertPersonalXueqiuAllowed();
  const xqSym = secidToXueqiuSymbol(secidOrSymbol);
  if (!xqSym) throw new Error(`无法识别雪球标的代码：${secidOrSymbol}`);
  const count = Math.max(5, Math.min(30, Number(options.count) || 12));
  const sort = options.sort === 'time' ? 'time' : 'alpha'; // alpha=热门高赞, time=最新
  const cacheKey = `disc_${xqSym}_${sort}_${count}`;
  const hit = listCache.get(cacheKey, 60 * 1000);
  if (hit && !options.force) return hit;

  let list = [];
  try {
    const json = await fetchXueqiuJson(
      `https://xueqiu.com/query/v1/symbol/search/status.json?count=${count}&comment=0&symbol=${encodeURIComponent(
        xqSym
      )}&hl=0&source=all&sort=${sort}&page=1&q=&type=11`,
      { referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}` }
    );
    list = Array.isArray(json?.list) ? json.list : [];
  } catch (err) {
    if (err.sessionExpired) throw err;
    const fallback = await fetchXueqiuJson(
      `https://xueqiu.com/statuses/stock_timeline.json?symbol_id=${encodeURIComponent(xqSym)}&count=${count}&source=自选股`,
      { referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}` }
    );
    list = Array.isArray(fallback?.list) ? fallback.list : [];
  }

  const posts = list.map((r) => normalizeXueqiuPost(r, `雪球讨论(${xqSym})`)).filter(Boolean);
  const out = { ok: true, xueqiuSymbol: xqSym, sort, fetchedAt: nowOffsetISO(), posts };
  listCache.set(cacheKey, out);
  return out;
}

async function fetchXueqiuUserTimeline(uid, options = {}) {
  assertPersonalXueqiuAllowed();
  const cleanUid = String(uid || '').replace(/[^\d]/g, '');
  if (!cleanUid) throw new Error('请提供有效的雪球用户 UID（数字）');
  const count = Math.max(5, Math.min(25, Number(options.count) || 12));
  const type = Number(options.type || 0); // 0=全部, 2=专栏长文
  const json = await fetchXueqiuJson(
    `https://xueqiu.com/v4/statuses/user_timeline.json?page=1&user_id=${encodeURIComponent(cleanUid)}&type=${type}&count=${count}`,
    { referer: `https://xueqiu.com/u/${cleanUid}` }
  );
  const statuses = Array.isArray(json?.statuses) ? json.statuses : [];
  const label = options.name ? `雪球大V(${options.name})` : `雪球大V(${cleanUid})`;
  return statuses.map((s) => normalizeXueqiuPost(s, label)).filter(Boolean);
}

async function fetchXueqiuHomeTimeline(count = 20) {
  assertPersonalXueqiuAllowed();
  const limit = Math.max(5, Math.min(30, Number(count) || 20));
  const json = await fetchXueqiuJson(
    `https://xueqiu.com/v4/statuses/home_timeline.json?count=${limit}`,
    { referer: 'https://xueqiu.com/' }
  );
  const statuses = Array.isArray(json?.statuses) ? json.statuses : [];
  return statuses.map((s) => normalizeXueqiuPost(s, '雪球关注流')).filter(Boolean);
}

async function fetchXueqiuFlashNews(count = 20) {
  assertPersonalXueqiuAllowed();
  const limit = Math.max(5, Math.min(40, Number(count) || 20));
  const cacheKey = `flash_${limit}`;
  const hit = listCache.get(cacheKey, 45 * 1000);
  if (hit) return hit;

  const json = await fetchXueqiuJson(
    `https://xueqiu.com/statuses/livenews/list.json?since_id=-1&max_id=-1&count=${limit}`,
    { referer: 'https://xueqiu.com/' }
  );
  const rows = Array.isArray(json?.items) ? json.items : [];
  const items = rows
    .map((r) => {
      const text = stripHtml(r.text || r.title || '');
      if (!text) return null;
      const publishedAt = formatTsISO(r.created_at) || '';
      return {
        id: String(r.id || sha1Short(text)),
        title: text.slice(0, 60),
        content: text,
        publishedAt,
        date: publishedAt.slice(0, 10),
        mark: Number(r.mark || 0),
        url: r.target || 'https://xueqiu.com/',
      };
    })
    .filter(Boolean);

  const out = { ok: true, fetchedAt: nowOffsetISO(), items };
  listCache.set(cacheKey, out);
  return out;
}

// ============================================================================
// 2. 雪球组合（Cube）持仓、净值与调仓记录
// ============================================================================

async function fetchXueqiuCube(cubeSymbol, options = {}) {
  assertPersonalXueqiuAllowed();
  let sym = String(cubeSymbol || '').trim().toUpperCase();
  if (/^\d+$/.test(sym)) sym = `ZH${sym}`;
  if (!/^ZH\d+$/i.test(sym)) {
    throw new Error('雪球组合代码格式应为 ZH 开头加数字，例如 ZH123456');
  }

  const cacheKey = `cube_${sym}`;
  const hit = metaCache.get(cacheKey, 90 * 1000);
  if (hit && !options.force) return hit;

  // 若未配置 Cookie 但本地有浏览器一键剪藏的该组合，直接返回剪藏数据
  const cfg = loadRawConfig();
  const clipStore = loadClipStore();
  if (!cfg.cookiePlain && clipStore.cubes?.[sym]) {
    return { ok: true, fromClip: true, ...clipStore.cubes[sym] };
  }

  const [quoteRes, rbRes] = await Promise.allSettled([
    fetchXueqiuJson(`https://xueqiu.com/cubes/quote.json?code=${encodeURIComponent(sym)}`, {
      referer: `https://xueqiu.com/P/${sym}`,
    }),
    fetchXueqiuJson(
      `https://xueqiu.com/cubes/rebalancing/history.json?cube_symbol=${encodeURIComponent(sym)}&count=15&page=1`,
      { referer: `https://xueqiu.com/P/${sym}` }
    ),
  ]);

  if (quoteRes.status === 'rejected' && rbRes.status === 'rejected') {
    throw quoteRes.reason || rbRes.reason;
  }

  const quoteObj = quoteRes.status === 'fulfilled' ? quoteRes.value?.[sym] || quoteRes.value : null;
  const rbList = rbRes.status === 'fulfilled' && Array.isArray(rbRes.value?.list) ? rbRes.value.list : [];

  // 最新一次成功调仓里的持仓列表即为当前最新持仓权重
  const latestSuccess = rbList.find((r) => r.status === 'success') || rbList[0] || null;
  const rawHoldings = Array.isArray(latestSuccess?.rebalancing_histories) ? latestSuccess.rebalancing_histories : [];
  const holdings = rawHoldings
    .filter((h) => Number(h.target_weight || 0) > 0)
    .map((h) => {
      const sInfo = xueqiuSymbolToSecidInfo(h.stock_symbol);
      return {
        stockSymbol: String(h.stock_symbol || '').toUpperCase(),
        secid: sInfo?.secid || null,
        stockName: String(h.stock_name || h.stock_symbol || ''),
        weight: roundNum(h.target_weight, 2),
        prevWeight: roundNum(h.prev_weight_adjusted ?? h.prev_weight, 2),
        price: roundNum(h.price, 3),
        segmentName: String(h.segment_name || ''),
      };
    })
    .sort((a, b) => (b.weight || 0) - (a.weight || 0));

  const rebalancings = rbList.slice(0, 12).map((r) => ({
    id: String(r.id || ''),
    status: String(r.status || ''),
    createdAt: formatTsISO(r.created_at),
    updatedAt: formatTsISO(r.updated_at),
    comment: stripHtml(r.comment || ''),
    changes: (r.rebalancing_histories || []).map((h) => ({
      stockSymbol: String(h.stock_symbol || '').toUpperCase(),
      stockName: String(h.stock_name || h.stock_symbol || ''),
      prevWeight: roundNum(h.prev_weight_adjusted ?? h.prev_weight, 2),
      targetWeight: roundNum(h.target_weight, 2),
      deltaWeight:
        toNullableNum(h.target_weight) != null && toNullableNum(h.prev_weight_adjusted ?? h.prev_weight) != null
          ? roundNum(Number(h.target_weight) - Number(h.prev_weight_adjusted ?? h.prev_weight), 2)
          : null,
      price: roundNum(h.price, 3),
    })),
  }));

  const out = {
    ok: true,
    symbol: sym,
    name: String(quoteObj?.name || sym),
    netValue: roundNum(quoteObj?.net_value, 4),
    dailyGain: roundNum(quoteObj?.daily_gain, 2),
    monthlyGain: roundNum(quoteObj?.monthly_gain, 2),
    totalGain: roundNum(quoteObj?.total_gain, 2),
    annualizedGainRate: roundNum(quoteObj?.annualized_gain_rate, 2),
    followerCount: toNullableNum(quoteObj?.follower_count),
    market: String(quoteObj?.market || 'cn').toUpperCase(),
    updatedAt: formatTsISO(quoteObj?.updated_at) || nowOffsetISO(),
    url: `https://xueqiu.com/P/${sym}`,
    holdings,
    rebalancings,
  };

  metaCache.set(cacheKey, out);
  return out;
}

// ============================================================================
// 3. 个人账户数据：雪球自选股分组拉取
// ============================================================================

async function fetchXueqiuWatchlist(options = {}) {
  assertPersonalXueqiuAllowed();
  const cfg = loadRawConfig();
  const clipStore = loadClipStore();

  // 若未填 Cookie 但用户通过「浏览器一键剪藏」同步过自选，直接提供剪藏自选
  if (!cfg.cookiePlain && (clipStore.watchlist || []).length > 0) {
    return {
      ok: true,
      fromClip: true,
      fetchedAt: clipStore.updatedAt || nowOffsetISO(),
      groups: Array.from(new Set(clipStore.watchlist.map((x) => x.group || '雪球自选'))),
      items: clipStore.watchlist,
    };
  }

  const [catRes, stockRes] = await Promise.all([
    fetchXueqiuJson('https://stock.xueqiu.com/v5/stock/portfolio/list.json?system=true', {
      timeoutMs: 6500,
    }).catch(() => ({ data: { stocks: [] } })),
    fetchXueqiuJson(
      'https://stock.xueqiu.com/v5/stock/portfolio/stock/list.json?size=1000&pid=-1&category=1',
      { timeoutMs: 7500 }
    ),
  ]);

  const groupNameById = new Map();
  for (const g of catRes?.data?.stocks || []) {
    if (g && g.id != null) groupNameById.set(String(g.id), String(g.name || '雪球自选').trim());
  }

  const rawStocks = Array.isArray(stockRes?.data?.stocks) ? stockRes.data.stocks : [];
  const items = [];
  const seen = new Set();

  for (const row of rawStocks) {
    const xqSym = String(row.symbol || '').trim().toUpperCase();
    const info = xueqiuSymbolToSecidInfo(xqSym, { exchange: row.exchange });
    if (!info || seen.has(info.secid)) continue;
    seen.add(info.secid);

    // 尝试匹配自选分组名
    let groupName = '雪球自选';
    const rawPids = String(row.pid || row.pids || '').split(',').filter(Boolean);
    for (const pid of rawPids) {
      if (groupNameById.has(pid) && pid !== '-1') {
        groupName = `雪球·${groupNameById.get(pid)}`;
        break;
      }
    }
    if (groupName === '雪球自选') {
      groupName = info.marketKind === 'US' ? '雪球美股' : info.marketKind === 'HK' ? '雪球港股' : '雪球A股';
    }

    items.push({
      secid: info.secid,
      code: info.code,
      secuCode: info.secuCode,
      name: String(row.name || info.code).trim(),
      marketKind: info.marketKind,
      currency: info.currency,
      exchange: info.exchange,
      group: groupName,
      xueqiuSymbol: info.xueqiuSymbol,
      note: String(row.remark || '同步自雪球自选').trim(),
    });
  }

  return {
    ok: true,
    fromClip: false,
    fetchedAt: nowOffsetISO(),
    groups: Array.from(new Set(items.map((x) => x.group))),
    items,
  };
}

// ============================================================================
// 4. 个股雪球综合档案（补充报价+盘前盘后 + 财务摘要 + 热门讨论 + 公告）
// ============================================================================

function pickIndicatorVal(pair) {
  if (Array.isArray(pair)) return toNullableNum(pair[0]);
  return toNullableNum(pair);
}

async function fetchXueqiuStockProfile(secidOrSymbol, options = {}) {
  assertPersonalXueqiuAllowed();
  const xqSym = secidToXueqiuSymbol(secidOrSymbol);
  if (!xqSym) {
    throw new Error(`该标的暂不支持雪球档案映射：${secidOrSymbol}`);
  }

  const cacheKey = `profile_${xqSym}`;
  const hit = metaCache.get(cacheKey, 60 * 1000);
  if (hit && !options.force) return hit;

  const cfg = loadRawConfig();
  const clipStore = loadClipStore();
  if (!cfg.cookiePlain) {
    const clippedQuote = clipStore.quotes?.[xqSym] || null;
    const clippedPosts = (clipStore.posts || []).filter(
      (p) => p.symbol === xqSym || (p.tags || []).includes(xqSym)
    );
    return {
      ok: true,
      configured: false,
      xueqiuSymbol: xqSym,
      xueqiuUrl: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
      quote: clippedQuote,
      financials: [],
      discussions: clippedPosts.slice(0, 10),
      announcements: [],
      notice: clippedQuote || clippedPosts.length
        ? '当前展示来自「浏览器一键剪藏」的本地雪球快照；在情报中枢填入个人 Cookie 可自动刷新。'
        : '尚未配置雪球个人 Cookie：请在「情报采集与中枢 → 雪球数据源」填入 Cookie 或使用浏览器一键剪藏。',
    };
  }

  const mktPath = inferMarketPathFromSymbol(xqSym);
  const [quoteRes, finRes, discRes, annRes] = await Promise.allSettled([
    fetchXueqiuJson(
      `https://stock.xueqiu.com/v5/stock/quote.json?symbol=${encodeURIComponent(xqSym)}&extend=detail`,
      { referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`, timeoutMs: 6000 }
    ),
    fetchXueqiuJson(
      `https://stock.xueqiu.com/v5/stock/finance/${mktPath}/indicator.json?symbol=${encodeURIComponent(
        xqSym
      )}&type=all&is_detail=true&count=4`,
      { referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`, timeoutMs: 6000 }
    ),
    fetchXueqiuStockDiscussions(xqSym, { count: 8, sort: 'alpha' }),
    fetchXueqiuJson(
      `https://xueqiu.com/statuses/stock_timeline.json?symbol_id=${encodeURIComponent(
        xqSym
      )}&count=6&source=%E5%85%AC%E5%91%8A`,
      { referer: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`, timeoutMs: 5500 }
    ),
  ]);

  // 如果全部因为登录态过期失败，明确上抛给 UI 显示刷新提示
  if (quoteRes.status === 'rejected' && quoteRes.reason?.sessionExpired) {
    throw quoteRes.reason;
  }

  const quote = quoteRes.status === 'fulfilled' ? normalizeXueqiuQuoteItem(quoteRes.value?.data) : null;
  if (quote) quoteCache.set(xqSym, quote);

  const rawFinList = finRes.status === 'fulfilled' && Array.isArray(finRes.value?.data?.list) ? finRes.value.data.list : [];
  const financials = rawFinList.slice(0, 4).map((row) => ({
    reportName: String(row.report_name || formatTsISO(row.report_date).slice(0, 10) || ''),
    revenue: pickIndicatorVal(row.total_revenue ?? row.revenue),
    revenueYoyPct: roundNum(
      Array.isArray(row.operating_income_yoy)
        ? row.operating_income_yoy[0]
        : Array.isArray(row.total_revenue)
        ? row.total_revenue[1] * 100
        : pickIndicatorVal(row.revenue_yoy),
      2
    ),
    netProfit: pickIndicatorVal(row.net_profit_atsopc ?? row.net_profit),
    netProfitYoyPct: roundNum(
      Array.isArray(row.net_profit_atsopc_yoy)
        ? row.net_profit_atsopc_yoy[0]
        : Array.isArray(row.net_profit_atsopc)
        ? row.net_profit_atsopc[1] * 100
        : pickIndicatorVal(row.net_profit_yoy),
      2
    ),
    roePct: roundNum(pickIndicatorVal(row.avg_roe ?? row.roe), 2),
    grossMarginPct: roundNum(pickIndicatorVal(row.gross_selling_rate ?? row.gross_margin), 2),
    netMarginPct: roundNum(pickIndicatorVal(row.net_selling_rate ?? row.net_profit_ratio), 2),
    debtRatioPct: roundNum(pickIndicatorVal(row.asset_liab_ratio), 2),
    eps: roundNum(pickIndicatorVal(row.basic_eps ?? row.eps), 3),
  }));

  const discussions = discRes.status === 'fulfilled' ? discRes.value.posts || [] : [];
  const rawAnn = annRes.status === 'fulfilled' && Array.isArray(annRes.value?.list) ? annRes.value.list : [];
  const announcements = rawAnn.slice(0, 6).map((a) => ({
    id: String(a.id || ''),
    title: stripHtml(a.title || a.text || '').slice(0, 100),
    date: formatTsISO(a.created_at).slice(0, 10),
    url: a.target
      ? a.target.startsWith('http')
        ? a.target
        : `https://xueqiu.com${a.target}`
      : `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
  }));

  const out = {
    ok: true,
    configured: true,
    xueqiuSymbol: xqSym,
    xueqiuUrl: `https://xueqiu.com/S/${encodeURIComponent(xqSym)}`,
    fetchedAt: nowOffsetISO(),
    quote,
    financials,
    discussions,
    announcements,
  };
  metaCache.set(cacheKey, out);
  return out;
}

// ============================================================================
// 情报中枢统一拉取适配器（供 server/intel-hub.cjs runIntelPipeline 调用）
// ============================================================================

async function fetchXueqiuIntelItems(sinceDate) {
  if (!isPersonalXueqiuAllowed()) return { items: [], errors: [] };
  const cfg = loadRawConfig();
  const clipStore = loadClipStore();
  const items = [];
  const errors = [];
  const minChars = Number(cfg.minPostChars ?? 55);
  const defaultRoute = ROUTE_OPTIONS.includes(cfg.intelRoute) ? cfg.intelRoute : 'cognition';

  // 1. 始终先收编「浏览器一键剪藏」的雪球帖子（免 Cookie 也生效）
  for (const cp of clipStore.posts || []) {
    if (!cp || !cp.content) continue;
    if (sinceDate && cp.date && cp.date < sinceDate) continue;
    items.push({
      itemKey: `xueqiu_clip:${cp.id || sha1Short(cp.title + cp.content.slice(0, 60))}`,
      channel: 'xueqiu',
      sourceName: cp.sourceName || '雪球剪藏',
      sourceId: `xueqiu_clip_${cp.symbol || 'post'}`,
      route: ROUTE_OPTIONS.includes(cp.route) ? cp.route : defaultRoute,
      title: cp.title || cp.content.slice(0, 48),
      author: cp.author || '雪球用户',
      publishedAt: cp.publicationKnown ? cp.publishedAt : '',
      date: cp.date || nowOffsetISO().slice(0, 10),
      url: cp.url || 'https://xueqiu.com/',
      tags: Array.isArray(cp.tags) && cp.tags.length ? cp.tags : ['雪球剪藏'],
      wordCount: cp.content.length,
      content: cp.content,
    });
  }

  if (!cfg.enabled || !cfg.intelEnabled || !cfg.cookiePlain) {
    return { items, errors };
  }

  const pushPostAsIntel = (post, sourceId, route, tags = []) => {
    if (!post || (post.wordCount || 0) < minChars) return;
    if (sinceDate && post.date && post.date < sinceDate) return;
    items.push({
      itemKey: `xueqiu:${post.id}`,
      channel: 'xueqiu',
      sourceName: post.sourceName || '雪球社区',
      sourceId,
      route: ROUTE_OPTIONS.includes(route) ? route : defaultRoute,
      title: post.title,
      author: post.author,
      publishedAt: post.publishedAt,
      date: post.date,
      url: post.url,
      tags: ['雪球', ...tags].slice(0, 5),
      wordCount: post.wordCount,
      content: post.content,
    });
  };

  // 2. 关注流
  if (cfg.includeHomeTimeline) {
    try {
      const homePosts = await fetchXueqiuHomeTimeline(18);
      for (const p of homePosts) pushPostAsIntel(p, 'xueqiu_home', defaultRoute, ['关注流']);
    } catch (err) {
      errors.push(`雪球关注流拉取失败: ${err.message}`);
      if (err.sessionExpired) return { items, errors };
    }
  }

  // 3. 指定大 V 专栏/动态
  for (const u of (cfg.followedUsers || []).filter((x) => x.enabled !== false).slice(0, 8)) {
    try {
      const posts = await fetchXueqiuUserTimeline(u.uid, { name: u.name, count: 10 });
      for (const p of posts) pushPostAsIntel(p, `xueqiu_u_${u.uid}`, u.route || defaultRoute, ['大V', u.name || u.uid]);
    } catch (err) {
      errors.push(`雪球大V(${u.name || u.uid})拉取失败: ${err.message}`);
      if (err.sessionExpired) return { items, errors };
    }
  }

  // 4. 指定跟踪个股的高赞讨论
  for (const sym of (cfg.trackedStockSymbols || []).slice(0, 6)) {
    try {
      const res = await fetchXueqiuStockDiscussions(sym, { count: 8, sort: 'alpha' });
      for (const p of res.posts || []) pushPostAsIntel(p, `xueqiu_s_${sym}`, defaultRoute, ['个股讨论', sym]);
    } catch (err) {
      errors.push(`雪球个股讨论(${sym})拉取失败: ${err.message}`);
      if (err.sessionExpired) return { items, errors };
    }
  }

  // 5. 指定跟踪组合的调仓记录
  for (const c of (cfg.trackedCubes || []).filter((x) => x.enabled !== false).slice(0, 6)) {
    try {
      const cube = await fetchXueqiuCube(c.symbol);
      for (const rb of (cube.rebalancings || []).slice(0, 3)) {
        const rbDate = (rb.createdAt || '').slice(0, 10) || nowOffsetISO().slice(0, 10);
        if (sinceDate && rbDate < sinceDate) continue;
        const lines = rb.changes.map(
          (ch) =>
            `- ${ch.stockName}(${ch.stockSymbol})：${ch.prevWeight ?? 0}% → ${ch.targetWeight ?? 0}%${
              ch.price != null ? ` @ ${ch.price}` : ''
            }`
        );
        const content = [
          `雪球组合 ${cube.name}（${cube.symbol}）调仓记录（净值 ${cube.netValue ?? '--'}，总收益 ${cube.totalGain ?? '--'}%）`,
          rb.comment ? `调仓说明：${rb.comment}` : '',
          ...lines,
        ]
          .filter(Boolean)
          .join('\n');
        items.push({
          itemKey: `xueqiu_cube:${cube.symbol}:${rb.id}`,
          channel: 'xueqiu',
          sourceName: `雪球组合(${cube.name})`,
          sourceId: `xueqiu_cube_${cube.symbol}`,
          route: c.route || defaultRoute,
          title: `[雪球调仓] ${cube.name} (${cube.symbol}) ${rb.changes.map((x) => x.stockName).slice(0, 3).join('、')}`,
          author: cube.name,
          publishedAt: rb.createdAt || '',
          date: rbDate,
          url: cube.url,
          tags: ['雪球组合', cube.symbol],
          wordCount: content.length,
          content,
        });
      }
    } catch (err) {
      errors.push(`雪球组合(${c.symbol})拉取失败: ${err.message}`);
      if (err.sessionExpired) return { items, errors };
    }
  }

  // 6. 雪球 7×24 快讯（走 sentiment 情绪参考轨）
  if (cfg.includeFlashNews) {
    try {
      const flash = await fetchXueqiuFlashNews(15);
      for (const f of flash.items || []) {
        if (sinceDate && f.date && f.date < sinceDate) continue;
        items.push({
          itemKey: `xueqiu_flash:${f.id}`,
          channel: 'xueqiu',
          sourceName: '雪球7×24快讯',
          sourceId: 'xueqiu_flash',
          route: 'sentiment',
          title: f.title,
          author: '雪球快讯',
          publishedAt: f.publishedAt,
          date: f.date,
          url: f.url,
          tags: ['雪球快讯'],
          wordCount: f.content.length,
          content: f.content,
        });
      }
    } catch (err) {
      errors.push(`雪球7×24快讯拉取失败: ${err.message}`);
    }
  }

  return { items, errors };
}

// ============================================================================
// 浏览器一键同步书签（Bookmarklet）生成与剪藏载荷导入
// ============================================================================

/**
 * 生成可拖拽至浏览器书签栏的「雪球一键同步」书签脚本
 * 运行在用户真实登录的 xueqiu.com 标签页中，自动识别页面类型（帖子/个股/组合/自选）并复制标准 JSON 剪藏包
 */
function generateXueqiuBookmarklet(port = 3721) {
  const wbUrl = `http://127.0.0.1:${port}/?tab=intel&xqClip=1`;
  // 精简可读的 IIFE，执行于用户已登录的 xueqiu.com 页面，同源拉取结构化 JSON（不触碰跨域或反爬绕过）
  const code = `(async()=>{try{const h=location.href,p=location.pathname,out={format:'srw_xueqiu_clip_v1',capturedAt:new Date().toISOString(),pageUrl:h,kind:'post',posts:[],watchlist:[],cubes:[],quotes:[]};const gj=async u=>{const r=await fetch(u,{credentials:'include'});if(!r.ok)throw new Error('HTTP '+r.status);return r.json();};const cubeM=p.match(/^\\/P\\/(ZH\\d+)/i);const stkM=p.match(/^\\/S\\/([A-Za-z0-9._-]+)/i);const postM=p.match(/^\\/\\d+\\/\\d+/);if(cubeM){out.kind='cube';const sym=cubeM[1].toUpperCase();const[q,rb]=await Promise.all([gj('/cubes/quote.json?code='+sym).catch(()=>null),gj('/cubes/rebalancing/history.json?cube_symbol='+sym+'&count=12&page=1').catch(()=>null)]);out.cubes.push({symbol:sym,quote:q&&q[sym]?q[sym]:q,rebalancings:rb&&rb.list?rb.list:[]});}else if(stkM){out.kind='stock';const sym=stkM[1].toUpperCase();const[q,ds]=await Promise.all([gj('https://stock.xueqiu.com/v5/stock/quote.json?symbol='+encodeURIComponent(sym)+'&extend=detail').catch(()=>null),gj('/query/v1/symbol/search/status.json?count=12&comment=0&symbol='+encodeURIComponent(sym)+'&hl=0&source=all&sort=alpha&page=1&type=11').catch(()=>null)]);if(q&&q.data)out.quotes.push(q.data);if(ds&&Array.isArray(ds.list))out.posts=ds.list.map(x=>({id:String(x.id||''),symbol:sym,title:x.title||'',text:x.text||x.description||'',author:x.user&&x.user.screen_name||'',created_at:x.created_at,url:x.target?'https://xueqiu.com'+x.target:h}));}else if(postM){out.kind='post';const ttl=(document.querySelector('h1,.article__bd__title')||{}).innerText||document.title;const body=(document.querySelector('.article__bd__detail,.status-content,article')||{}).innerText||window.getSelection().toString()||'';const au=(document.querySelector('.article__bd__from a,.user-name')||{}).innerText||'雪球作者';out.posts.push({id:p.replace(/\\D+/g,'_'),title:ttl.trim(),text:body.trim().slice(0,12000),author:au.trim(),created_at:Date.now(),url:h});}else{out.kind='watchlist_home';const[wl,hm]=await Promise.all([gj('https://stock.xueqiu.com/v5/stock/portfolio/stock/list.json?size=300&pid=-1&category=1').catch(()=>null),gj('/v4/statuses/home_timeline.json?count=15').catch(()=>null)]);if(wl&&wl.data&&Array.isArray(wl.data.stocks))out.watchlist=wl.data.stocks;if(hm&&Array.isArray(hm.statuses))out.posts=hm.statuses.map(x=>({id:String(x.id||''),title:x.title||'',text:x.text||x.description||'',author:x.user&&x.user.screen_name||'',created_at:x.created_at,url:x.target?'https://xueqiu.com'+x.target:h}));}const txt=JSON.stringify(out);await navigator.clipboard.writeText(txt);const b=document.createElement('div');b.style.cssText='position:fixed;top:16px;right:16px;z-index:999999;background:#0f172a;color:#f8fafc;padding:10px 14px;border:1px solid #38bdf8;font:12px/1.5 sans-serif;box-shadow:0 8px 24px rgba(0,0,0,.35)';b.innerHTML='<b>已复制雪球同步包</b> ('+out.kind+')<br/>帖子:'+out.posts.length+' 自选:'+out.watchlist.length+' 组合:'+out.cubes.length+' 行情:'+out.quotes.length+'<br/><a href="${wbUrl}" target="_blank" style="color:#38bdf8;text-decoration:underline">打开工作台粘贴导入 →</a>';document.body.appendChild(b);setTimeout(()=>b.remove(),8000);}catch(e){alert('雪球同步失败：'+e.message);}})();`;
  return {
    bookmarkletUrl: `javascript:${encodeURIComponent(code)}`,
    workbenchImportUrl: wbUrl,
    usageSteps: [
      '在 Chrome / Edge 书签栏新建书签（或直接将下方按钮拖到书签栏），名称填「同步到投研工作台」',
      '在你自己的浏览器里正常登录并浏览雪球（支持任意个股页、大 V 专栏帖、ZH 组合页或首页自选）',
      '点击书签，自动复用当前浏览器真实登录态提取结构化数据并复制到剪贴板',
      '回到工作台点「粘贴导入剪藏」，即可一键入库（完全免拷 Cookie、不触发风控）',
    ],
  };
}

/**
 * 导入来自「雪球一键同步书签」或手动粘贴的 JSON 剪藏包
 */
function importXueqiuClipPayload(rawPayload, options = {}) {
  assertPersonalXueqiuAllowed();
  let payload = rawPayload;
  if (typeof rawPayload === 'string') {
    const trimmed = rawPayload.trim();
    if (!trimmed) throw new Error('剪藏内容为空');
    try {
      payload = JSON.parse(trimmed);
    } catch {
      // 支持用户直接粘贴一段雪球纯文本文章快速转成剪藏帖
      payload = {
        format: 'srw_xueqiu_clip_v1',
        kind: 'post',
        posts: [
          {
            id: sha1Short(trimmed),
            title: trimmed.split('\n')[0].slice(0, 56),
            text: trimmed,
            author: '雪球剪藏',
            url: options.url || 'https://xueqiu.com/',
          },
        ],
      };
    }
  }

  if (!payload || typeof payload !== 'object') {
    throw new Error('无效的雪球剪藏格式');
  }

  const store = loadClipStore();
  const route = ROUTE_OPTIONS.includes(options.route) ? options.route : 'cognition';
  let importedPosts = 0;
  let importedWatchlist = 0;
  let importedCubes = 0;
  let importedQuotes = 0;

  // 1. 帖子/讨论
  const existingPostIds = new Set((store.posts || []).map((p) => p.id));
  for (const r of Array.isArray(payload.posts) ? payload.posts : []) {
    const norm = normalizeXueqiuPost(r, r.symbol ? `雪球剪藏(${r.symbol})` : '雪球剪藏');
    if (!norm || existingPostIds.has(norm.id)) continue;
    existingPostIds.add(norm.id);
    store.posts.unshift({
      ...norm,
      symbol: r.symbol ? String(r.symbol).toUpperCase() : '',
      route,
      tags: ['雪球剪藏', ...(r.symbol ? [String(r.symbol).toUpperCase()] : [])],
    });
    importedPosts += 1;
  }

  // 2. 自选股列表
  if (Array.isArray(payload.watchlist) && payload.watchlist.length > 0) {
    const mapped = [];
    const seen = new Set();
    for (const row of payload.watchlist) {
      const sym = String(row.symbol || row.xueqiuSymbol || '').trim().toUpperCase();
      const info = xueqiuSymbolToSecidInfo(sym, { exchange: row.exchange });
      if (!info || seen.has(info.secid)) continue;
      seen.add(info.secid);
      mapped.push({
        secid: info.secid,
        code: info.code,
        secuCode: info.secuCode,
        name: String(row.name || info.code).trim(),
        marketKind: info.marketKind,
        currency: info.currency,
        exchange: info.exchange,
        group: row.group || (info.marketKind === 'US' ? '雪球美股' : info.marketKind === 'HK' ? '雪球港股' : '雪球A股'),
        xueqiuSymbol: info.xueqiuSymbol,
        note: String(row.remark || '雪球剪藏自选').trim(),
      });
    }
    if (mapped.length > 0) {
      store.watchlist = mapped;
      importedWatchlist = mapped.length;
    }
  }

  // 3. 组合
  for (const c of Array.isArray(payload.cubes) ? payload.cubes : []) {
    const sym = String(c.symbol || '').trim().toUpperCase();
    if (!/^ZH\d+$/i.test(sym)) continue;
    const rbList = Array.isArray(c.rebalancings) ? c.rebalancings : [];
    const latest = rbList.find((r) => r.status === 'success') || rbList[0] || null;
    const holdings = (latest?.rebalancing_histories || [])
      .filter((h) => Number(h.target_weight || 0) > 0)
      .map((h) => {
        const sInfo = xueqiuSymbolToSecidInfo(h.stock_symbol);
        return {
          stockSymbol: String(h.stock_symbol || '').toUpperCase(),
          secid: sInfo?.secid || null,
          stockName: String(h.stock_name || h.stock_symbol || ''),
          weight: roundNum(h.target_weight, 2),
          price: roundNum(h.price, 3),
        };
      });
    store.cubes[sym] = {
      symbol: sym,
      name: String(c.quote?.name || sym),
      netValue: roundNum(c.quote?.net_value, 4),
      dailyGain: roundNum(c.quote?.daily_gain, 2),
      monthlyGain: roundNum(c.quote?.monthly_gain, 2),
      totalGain: roundNum(c.quote?.total_gain, 2),
      followerCount: toNullableNum(c.quote?.follower_count),
      updatedAt: nowOffsetISO(),
      url: `https://xueqiu.com/P/${sym}`,
      holdings,
      rebalancings: rbList.slice(0, 10).map((r) => ({
        id: String(r.id || ''),
        status: String(r.status || ''),
        createdAt: formatTsISO(r.created_at),
        comment: stripHtml(r.comment || ''),
        changes: (r.rebalancing_histories || []).map((h) => ({
          stockSymbol: String(h.stock_symbol || '').toUpperCase(),
          stockName: String(h.stock_name || h.stock_symbol || ''),
          prevWeight: roundNum(h.prev_weight_adjusted ?? h.prev_weight, 2),
          targetWeight: roundNum(h.target_weight, 2),
          price: roundNum(h.price, 3),
        })),
      })),
    };
    importedCubes += 1;
  }

  // 4. 补充行情（含美股盘前盘后）
  for (const qItem of Array.isArray(payload.quotes) ? payload.quotes : []) {
    const norm = normalizeXueqiuQuoteItem(qItem);
    if (!norm) continue;
    store.quotes[norm.xueqiuSymbol] = { ...norm, _savedMs: Date.now() };
    quoteCache.set(norm.xueqiuSymbol, norm);
    importedQuotes += 1;
  }

  const saved = saveClipStore(store);
  return {
    ok: true,
    importedPosts,
    importedWatchlist,
    importedCubes,
    importedQuotes,
    clipStats: {
      postsCount: saved.posts.length,
      watchlistCount: saved.watchlist.length,
      cubesCount: Object.keys(saved.cubes).length,
      quotesCount: Object.keys(saved.quotes).length,
      lastClipAt: saved.updatedAt,
    },
  };
}

function clearXueqiuClips() {
  assertPersonalXueqiuAllowed();
  saveClipStore({ posts: [], watchlist: [], cubes: {}, quotes: {} });
  return { ok: true };
}

module.exports = {
  CONFIG_PATH,
  CLIPS_PATH,
  isPersonalXueqiuAllowed,
  parseCookieInput,
  secidToXueqiuSymbol,
  xueqiuSymbolToSecidInfo,
  normalizeXueqiuQuoteItem,
  getSafeConfig,
  saveConfig,
  clearXueqiuCaches,
  testXueqiuConnection,
  fetchXueqiuSupplementQuotes,
  fetchXueqiuBatchQuotes,
  fetchXueqiuOrderBook,
  fetchXueqiuIntraday,
  fetchXueqiuKlines,
  fetchXueqiuHotStocks,
  fetchXueqiuStockDiscussions,
  fetchXueqiuUserTimeline,
  fetchXueqiuHomeTimeline,
  fetchXueqiuFlashNews,
  fetchXueqiuCube,
  fetchXueqiuWatchlist,
  fetchXueqiuStockProfile,
  fetchXueqiuIntelItems,
  generateXueqiuBookmarklet,
  importXueqiuClipPayload,
  clearXueqiuClips,
};
