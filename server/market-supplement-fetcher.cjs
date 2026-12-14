'use strict';

/**
 * 二级投研 · 免费官方/公开数据源补齐引擎（server/market-supplement-fetcher.cjs）
 *
 * 严格遵循防幻觉与时间顺序纪律：
 * 1. 每项数据均校验真实交易日（tradeDate），不匹配时绝不冒充目标交易日，未披露项明确返回 pendingDisclosure: true；
 * 2. 隔夜美股使用日 K 并严格过滤 date < targetCnDate，彻底杜绝 22:30 后抓数串入当晚美股盘中；
 * 3. 所有子源失败均降级返回 { ok: false, reason }，绝不填 0 或编造数值。
 */

const fs = require('node:fs');
const path = require('node:path');
const { resolveStateFileNoCreate, stateFile, stateSubDir } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { fetchEastmoneyText, isEastmoneyUrl } = require('./eastmoney-rate-limiter.cjs');

const PACKETS_DIR = stateSubDir('market_packets');
const BASE_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,text/html,*/*',
  Connection: 'close',
};

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : null;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

function toYi(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number((n / 1e8).toFixed(2)) : null;
}

function normalizeDateStr(raw) {
  const s = String(raw || '').trim();
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m2 = s.match(/^(\d{2})-(\d{2})-(\d{2})$/);
  if (m2) return `20${m2[1]}-${m2[2]}-${m2[3]}`;
  const m8 = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m8) return `${m8[1]}-${m8[2]}-${m8[3]}`;
  return '';
}

async function fetchTextWithTimeout(url, extraHeaders = {}, timeoutMs = 9000, retries = 1, signal = null) {
  const validSignal = signal && typeof signal.addEventListener === 'function' ? signal : null;
  if (isEastmoneyUrl(url)) {
    return fetchEastmoneyText(url, {
      headers: { ...BASE_HEADERS, ...extraHeaders },
      timeoutMs,
      retries,
      signal: validSignal,
    });
  }
  let lastErr = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (validSignal?.aborted) {
      throw Object.assign(new Error('请求已取消'), { name: 'AbortError', cancelled: true });
    }
    const ac = new AbortController();
    let timedOut = false;
    const onParentAbort = () => ac.abort();
    if (validSignal) {
      validSignal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const res = await fetch(url, {
        headers: { ...BASE_HEADERS, ...extraHeaders },
        signal: ac.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      if (validSignal?.aborted) {
        throw Object.assign(new Error('请求已取消'), { name: 'AbortError', cancelled: true });
      }
      if (timedOut || err?.name === 'TimeoutError') {
        lastErr = Object.assign(new Error(`上游请求超时 (${timeoutMs}ms)`), {
          name: 'TimeoutError',
          timedOut: true,
          cancelled: false,
        });
      } else if (err?.name === 'AbortError') {
        lastErr = Object.assign(new Error(err?.message || '上游请求中断'), {
          name: 'UpstreamAbortError',
          timedOut: true,
          cancelled: false,
        });
      } else {
        lastErr = err;
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    } finally {
      clearTimeout(timer);
      if (validSignal) {
        validSignal.removeEventListener('abort', onParentAbort);
      }
    }
  }
  throw lastErr;
}

async function fetchJsonWithTimeout(url, extraHeaders = {}, timeoutMs = 9000, signal = null) {
  const txt = await fetchTextWithTimeout(url, extraHeaders, timeoutMs, 1, signal);
  return JSON.parse(txt);
}

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

// ============================================================================
// 1. DR001 / DR007（中国外汇交易中心官方直出 JSON）
// ============================================================================
const CFETS_BASE = 'https://www.chinamoney.com.cn/r/cms/www/chinamoney/data/';
const CFETS_HEADERS = { Referer: 'https://www.chinamoney.com.cn/' };
const DR_HISTORY_URL = CFETS_BASE + 'currency/prr-chrt.csv';
const DR_CURRENT_URL = CFETS_BASE + 'currency/prr-md.json';
let cachedDrHistory = null;

function cfetsNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value.trim())) return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

async function fetchHistoricalDR001(targetDate, signal) {
  // The official chart uses columns 0, 6 and 7 for date, DR001 and DR007 respectively.
  // Cache only validated public data. Its original observation time belongs to the values.
  if (!cachedDrHistory || Date.now() - cachedDrHistory.fetchedMs >= 5 * 60_000) {
    const csv = await fetchTextWithTimeout(DR_HISTORY_URL, CFETS_HEADERS, 9000, 1, signal);
    const rows = new Map();
    for (const line of csv.replace(/^\uFEFF/, '').trim().split(/\r?\n/)) {
      const fields = line.split(',');
      const day = fields[0].trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || fields.length < 8 || rows.has(day)) {
        throw new Error('DR 历史图表列或日期格式异常');
      }
      rows.set(day, { dr001: cfetsNumber(fields[6]), dr007: cfetsNumber(fields[7]) });
    }
    if (![...rows.values()].some((row) => row.dr001 !== null)) throw new Error('DR 历史图表无有效加权利率');
    const dates = [...rows.keys()].sort();
    cachedDrHistory = { rows, oldest: dates[0], latest: dates.at(-1), observedAt: nowOffsetISO(), fetchedMs: Date.now() };
  }
  const { rows, oldest, latest, observedAt } = cachedDrHistory;
  const row = rows.get(targetDate);
  const base = {
    targetDate, source: '中国外汇交易中心·质押式回购成交历史走势图', sourceUrl: DR_HISTORY_URL,
    oldestAvailableDate: oldest, latestAvailableDate: latest, observationType: 'historical', observedAt, publishedAt: null,
  };
  if (row?.dr001 == null) {
    const pendingDisclosure = targetDate > latest;
    const reason = row ? '该日 DR001 加权利率缺失' : `历史图表未收录目标日（可见区间 ${oldest} 至 ${latest}）`;
    return { ...base, ok: false, tradeDate: row ? targetDate : null, dateMatched: Boolean(row), pendingDisclosure,
      errorCode: pendingDisclosure ? 'pending_disclosure' : row ? 'missing_rate' : 'history_unavailable', reason };
  }
  return {
    ...base, ok: true, tradeDate: targetDate, dateMatched: true, pendingDisclosure: false,
    dr001: { latestRatePct: null, weightedRatePct: row.dr001, bpChange: null },
    dr007: row.dr007 == null ? null : { latestRatePct: null, weightedRatePct: row.dr007 },
    shiborON: null, reason: null,
  };
}

async function fetchDR001(targetDate, options = {}) {
  const signal = options.signal;
  const chinaToday = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
  try {
    if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { cancelled: true });
    if (targetDate && targetDate < chinaToday) {
      return await fetchHistoricalDR001(targetDate, signal);
    }
    const [prrJson, shiborJson] = await Promise.all([
      fetchJsonWithTimeout(DR_CURRENT_URL, CFETS_HEADERS, 9000, signal),
      fetchJsonWithTimeout(CFETS_BASE + 'shibor/shibor.json', CFETS_HEADERS, 9000, signal).catch(() => null),
    ]);
    if (signal?.aborted) throw Object.assign(new Error('请求已取消'), { cancelled: true });
    if (!Array.isArray(prrJson?.records)) throw new Error('prr-md 缺少 records 数组');
    const dr001Row = prrJson.records.find((r) => String(r?.productCode).toUpperCase() === 'DR001');
    const tradeDate = normalizeDateStr(dr001Row?.date);
    const weightedRatePct = cfetsNumber(dr001Row?.weightedRate);
    const dateMatched = Boolean(tradeDate && (!targetDate || tradeDate === targetDate));
    const base = {
      tradeDate: tradeDate || null, targetDate: targetDate || tradeDate || null, dateMatched,
      source: '中国外汇交易中心 (chinamoney.com.cn prr-md)', sourceUrl: DR_CURRENT_URL,
      observationType: 'snapshot', observedAt: nowOffsetISO(), publishedAt: null,
    };
    if (!dateMatched || weightedRatePct == null) {
      const pendingDisclosure = !dr001Row || Boolean(tradeDate && targetDate && tradeDate < targetDate);
      const reason = !dr001Row ? '外汇交易中心 prr-md 暂未返回 DR001 记录'
        : !dateMatched ? `DR001 来源日期 ${tradeDate || '缺失'} 与目标日 ${targetDate || '最新'} 无法匹配`
        : 'DR001 加权利率缺失或格式异常';
      return { ...base, ok: false, pendingDisclosure, errorCode: pendingDisclosure ? 'pending_disclosure' : 'invalid_record', reason };
    }
    const dr007Row = prrJson.records.find((r) => String(r?.productCode).toUpperCase() === 'DR007' && normalizeDateStr(r.date) === tradeDate);
    const shiborDate = shiborJson?.data?.showDateCN;
    const shiborON = normalizeDateStr(shiborDate) === tradeDate && Array.isArray(shiborJson?.records)
      ? shiborJson.records.find((r) => String(r?.termCode).toUpperCase() === 'O/N') : null;
    return {
      ...base, ok: true, pendingDisclosure: false,
      dr001: { latestRatePct: cfetsNumber(dr001Row.latestRate), weightedRatePct, bpChange: cfetsNumber(dr001Row.bp) },
      dr007: dr007Row ? { latestRatePct: cfetsNumber(dr007Row.latestRate), weightedRatePct: cfetsNumber(dr007Row.weightedRate) } : null,
      shiborON: shiborON ? { ratePct: cfetsNumber(shiborON.shibor), bpChange: cfetsNumber(shiborON.shibIdUpDownNum), showDate: shiborDate } : null,
      reason: null,
    };
  } catch (err) {
    return {
      ok: false, pendingDisclosure: false, cancelled: Boolean(err.cancelled || signal?.aborted), tradeDate: null,
      targetDate: targetDate || null, observedAt: nowOffsetISO(), source: '中国外汇交易中心',
      errorCode: err.cancelled || signal?.aborted ? 'cancelled' : 'source_error', reason: `DR001 抓取失败：${err.message}`,
    };
  }
}

// ============================================================================
// 2. 央行公开市场逆回购操作规模及净投放（中国人民银行官网公告）
// ============================================================================
function stripHtmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parsePbcOmoNoticeText(text) {
  // 规范化表格里拆开的百分数（如 "1. 25 %" -> "1.25%"）
  const norm = String(text || '').replace(/(\d+)\s*\.\s*(\d+)\s*%/g, '$1.$2%');
  // 匹配 “开展了1234亿元7天期逆回购操作” 或 “开展了7940亿元隔夜逆回购操作”
  const opMatch = norm.match(/开展了\s*([\d,.]+)\s*亿元\s*(?:(\d+)\s*天期?|隔夜)\s*逆回购操作/);
  const isOvernight = /开展了\s*[\d,.]+\s*亿元\s*隔夜\s*逆回购操作/.test(norm);
  const rateMatch =
    norm.match(/(?:操作利率|中标利率)[^\d]{0,16}([\d.]+)\s*%/) ||
    norm.match(/(?:隔夜|\d+天)\s+([\d.]+)\s*%/);
  const maturityMatch = norm.match(/(?:当日|今日)有\s*([\d,.]+)\s*亿元逆回购到期/);
  const netMatch = norm.match(/实现净(投放|回笼)\s*([\d,.]+)\s*亿元/);
  const noOp = /未开展逆回购操作|不开展公开市场逆回购操作/.test(norm);

  const reverseRepoYi = opMatch ? round2(Number(opMatch[1].replace(/,/g, ''))) : noOp ? 0 : null;
  const tenorDays = opMatch ? (isOvernight ? 1 : Number(opMatch[2])) : null;
  const ratePct = rateMatch ? round4(Number(rateMatch[1])) : null;
  const maturityYi = maturityMatch ? round2(Number(maturityMatch[1].replace(/,/g, ''))) : null;
  let netInjectionYi = null;
  if (netMatch) {
    const val = round2(Number(netMatch[2].replace(/,/g, '')));
    netInjectionYi = netMatch[1] === '回笼' ? round2(-val) : val;
  } else if (reverseRepoYi != null && maturityYi != null) {
    netInjectionYi = round2(reverseRepoYi - maturityYi);
  }
  const idx = norm.indexOf('公开市场业务交易公告');
  const snippet = idx >= 0 ? norm.slice(idx, idx + 280) : norm.slice(0, 240);
  return { reverseRepoYi, tenorDays, ratePct, maturityYi, netInjectionYi, snippet };
}

function addCalendarDays(isoDate, deltaDays) {
  const dt = new Date(`${isoDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

async function fetchPbcOmo(targetDate) {
  const observedAt = nowOffsetISO();
  const listUrl = 'http://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/index.html';
  try {
    const listHtml = await fetchTextWithTimeout(listUrl, { Referer: 'http://www.pbc.gov.cn/' }, 9500);
    const links = [];
    const seen = new Set();
    for (const m of listHtml.matchAll(/href="([^"]*125475\/(\d{8})\d+\/index\.html)"/g)) {
      const href = m[1];
      const dateStr = normalizeDateStr(m[2]);
      if (!dateStr || seen.has(href)) continue;
      seen.add(href);
      links.push({
        href: href.startsWith('http') ? href : `http://www.pbc.gov.cn${href}`,
        date: dateStr,
      });
    }
    if (!links.length) {
      return { ok: false, pendingDisclosure: false, source: '中国人民银行官网', observedAt, reason: '未能从央行官网解析出公开市场公告列表' };
    }

    const effectiveDate = targetDate || links[0].date;
    const dayLinks = links.filter((l) => l.date === effectiveDate);
    if (!dayLinks.length) {
      const latestDate = links[0].date;
      return {
        ok: false,
        pendingDisclosure: Boolean(targetDate && latestDate < targetDate),
        tradeDate: latestDate,
        targetDate: effectiveDate,
        source: '中国人民银行官网',
        observedAt,
        reason: `央行官网尚未发现 ${effectiveDate} 的公开市场业务交易公告（最新为 ${latestDate}）`,
      };
    }

    // 读取当日全部公告（通常 1 条，偶有临时正/逆回购 2 条）
    const dayBodies = await Promise.all(
      dayLinks.slice(0, 2).map(async (l) => {
        const html = await fetchTextWithTimeout(l.href, { Referer: listUrl }, 8500);
        return { url: l.href, parsed: parsePbcOmoNoticeText(stripHtmlToText(html)) };
      })
    );
    const primary = dayBodies.find((b) => b.parsed.reverseRepoYi != null) || dayBodies[0];
    let reverseRepoYi = primary.parsed.reverseRepoYi;
    let tenorDays = primary.parsed.tenorDays || 7;
    let ratePct = primary.parsed.ratePct;
    let maturityYi = primary.parsed.maturityYi;
    let netInjectionYi = primary.parsed.netInjectionYi;

    // 若当日公告未直接写到期额，按期限自动查前一日（隔夜）或 7 天前公告推算到期量
    let maturityDerivedFrom = null;
    if (maturityYi == null && reverseRepoYi != null) {
      let matLink = null;
      if (tenorDays === 1) {
        matLink = links.find((l) => l.date < effectiveDate);
      } else {
        const matDate = addCalendarDays(effectiveDate, -(tenorDays || 7));
        matLink = links.find((l) => l.date === matDate);
      }
      if (matLink) {
        try {
          const matHtml = await fetchTextWithTimeout(matLink.href, { Referer: listUrl }, 7500);
          const matParsed = parsePbcOmoNoticeText(stripHtmlToText(matHtml));
          if (matParsed.reverseRepoYi != null && (matParsed.tenorDays == null || matParsed.tenorDays === tenorDays)) {
            maturityYi = matParsed.reverseRepoYi;
            netInjectionYi = round2(reverseRepoYi - maturityYi);
            maturityDerivedFrom = `${matLink.date} ${tenorDays === 1 ? '隔夜' : `${tenorDays}天期`}逆回购公告`;
          }
        } catch {
          // ignore
        }
      }
    }

    return {
      ok: reverseRepoYi != null,
      pendingDisclosure: false,
      tradeDate: effectiveDate,
      dateMatched: true,
      source: '中国人民银行官网·公开市场业务交易公告',
      observedAt,
      reverseRepoYi,
      tenorDays,
      ratePct,
      maturityYi,
      netInjectionYi,
      maturityDerivedFrom,
      noticeUrl: primary.url,
      rawSnippet: primary.parsed.snippet,
      reason: reverseRepoYi != null ? null : '已抓取当日央行公告，但未能解析出逆回购操作金额',
    };
  } catch (err) {
    return {
      ok: false,
      pendingDisclosure: false,
      source: '中国人民银行官网',
      observedAt,
      reason: `央行逆回购公告抓取失败：${err.message}`,
    };
  }
}

// ============================================================================
// 3. 严格对齐的隔夜美股正式收盘（含 251.SOX 费城半导体，严禁串入当晚美股盘中）
// ============================================================================
const US_KLINE_SYMBOLS = [
  { secid: '100.DJIA', tencentSym: 'usDJI', code: 'DJI', name: '道琼斯' },
  { secid: '100.IXIC', tencentSym: 'usIXIC', code: 'IXIC', name: '纳斯达克' },
  { secid: '100.SPX', tencentSym: 'usINX', code: 'SPX', name: '标普500' },
  { secid: '251.SOX', tencentSym: 'usSOXX.OQ', code: 'SOX', name: '费城半导体/SOXX' },
  { secid: '105.NVDA', tencentSym: 'usNVDA.OQ', code: 'NVDA', name: '英伟达' },
  { secid: '106.TSM', tencentSym: 'usTSM.N', code: 'TSM', name: '台积电' },
  { secid: '105.AMD', tencentSym: 'usAMD.OQ', code: 'AMD', name: 'AMD' },
];

async function fetchTencentUsDailyBars(tencentSym) {
  const url = `https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${tencentSym},day,,,10,qfq`;
  const json = await fetchJsonWithTimeout(url, { Referer: 'https://gu.qq.com/' }, 8000);
  const d = json?.data?.[tencentSym];
  const raw = d?.qfqday || d?.day || [];
  const bars = raw
    .map((row) => ({
      date: String(row[0] || '').slice(0, 10),
      open: round2(row[1]),
      close: round2(row[2]),
      high: round2(row[3]),
      low: round2(row[4]),
    }))
    .filter((b) => /^\d{4}-\d{2}-\d{2}$/.test(b.date) && Number.isFinite(b.close));
  return bars.map((b, i) => ({
    ...b,
    pct:
      i > 0 && bars[i - 1].close > 0
        ? round2(((b.close - bars[i - 1].close) / bars[i - 1].close) * 100)
        : null,
  }));
}

async function fetchStrictUSPriorClose(targetCnDate) {
  const observedAt = nowOffsetISO();
  const rows = await mapWithConcurrency(US_KLINE_SYMBOLS, 2, async (sym) => {
    // 1. 优先尝试东财日 K（含 251.SOX 费城半导体原指数）
    let parsed = [];
    let barSource = 'EastMoney 日K';
    try {
      const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${sym.secid}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f59&klt=101&fqt=0&end=20500101&lmt=8`;
      const json = await fetchJsonWithTimeout(url, { Referer: 'https://quote.eastmoney.com/' }, 6500);
      const klines = Array.isArray(json?.data?.klines) ? json.data.klines : [];
      parsed = klines.map((line) => {
        const [date, open, close, high, low, pct] = String(line).split(',');
        return {
          date,
          open: round2(open),
          close: round2(close),
          high: round2(high),
          low: round2(low),
          pct: round2(pct),
        };
      });
    } catch {
      parsed = [];
    }

    // 2. 东财限流/断连时自动降级到腾讯美股日 K（usfqkline），严格不串日
    if (!parsed.length && sym.tencentSym) {
      try {
        parsed = await fetchTencentUsDailyBars(sym.tencentSym);
        barSource = sym.code === 'SOX' ? 'Tencent 日K (SOXX代理)' : 'Tencent 美股日K';
      } catch {
        parsed = [];
      }
    }

    const eligible = parsed.filter((k) => k.date && (!targetCnDate || k.date < targetCnDate));
    if (!eligible.length) return null;
    const latest = eligible[eligible.length - 1];
    const prev = eligible.length >= 2 ? eligible[eligible.length - 2] : null;
    return {
      code: sym.code,
      secid: sym.secid,
      name: sym.code === 'SOX' && /SOXX/.test(barSource) ? '半导体ETF(SOXX)' : sym.name,
      tradeDateUS: latest.date,
      source: barSource,
      open: latest.open,
      close: latest.close,
      high: latest.high,
      low: latest.low,
      preClose: prev ? prev.close : null,
      pct: latest.pct,
    };
  });

  const items = rows.filter(Boolean);
  const usTradeDate = items.length ? items.map((x) => x.tradeDateUS).sort().slice(-1)[0] : null;
  return {
    ok: items.length > 0,
    source: '美股日K权威收盘（东财+腾讯双源，严格筛选 < A股交易日）',
    targetCnDate: targetCnDate || null,
    usTradeDate,
    observedAt,
    items,
  };
}

// ============================================================================
// 4. 当日宏观数据发布日历（华尔街见闻 macrodatas，CN/US）
// ============================================================================
async function fetchMacroCalendar(targetDate) {
  const observedAt = nowOffsetISO();
  const dtStr = targetDate || nowOffsetISO().slice(0, 10);
  try {
    const startSec = Math.floor(Date.parse(`${dtStr}T00:00:00+08:00`) / 1000);
    const endSec = Math.floor(Date.parse(`${dtStr}T23:59:59+08:00`) / 1000);
    const url = `https://api-one-wscn.awtmt.com/apiv1/finance/macrodatas?start=${startSec}&end=${endSec}&country=CN,US`;
    const json = await fetchJsonWithTimeout(url, { Referer: 'https://wallstreetcn.com/' }, 8500);
    const rawItems = Array.isArray(json?.data?.items) ? json.data.items : [];
    const filtered = rawItems
      .filter((x) => ['CN', 'US'].includes(String(x.country_id || '').toUpperCase()))
      .filter((x) => Number(x.importance || 0) >= 2 || x.actual !== '')
      .slice(0, 20)
      .map((x) => {
        const pubMs = Number(x.public_date || 0) * 1000;
        const pubTime = Number.isFinite(pubMs) && pubMs > 0 ? new Date(pubMs + 8 * 3600 * 1000).toISOString().slice(11, 16) : '';
        return {
          timeBjt: pubTime,
          country: x.country || x.country_id,
          title: x.title || x.event || '',
          actual: x.actual ?? '',
          forecast: x.forecast ?? '',
          previous: x.previous ?? '',
          unit: x.unit || '',
          importance: Number(x.importance || 0),
        };
      });

    return {
      ok: true,
      tradeDate: dtStr,
      source: '华尔街见闻宏观日历 (CN/US)',
      observedAt,
      count: filtered.length,
      items: filtered,
    };
  } catch (err) {
    return {
      ok: false,
      tradeDate: dtStr,
      source: '华尔街见闻宏观日历',
      observedAt,
      count: 0,
      items: [],
      reason: `宏观日历抓取失败：${err.message}`,
    };
  }
}

// ============================================================================
// 5. 行业连续净流向 & 上游资源板块全量表现（东财行业板块 + 5日资金流）
// ============================================================================
const UPSTREAM_SECTOR_RE = /有色|煤炭|石油|采掘|钢铁|化工|贵金属|黄金|小金属|能源金属|稀土|电力|天然气|化纤|农林/;

async function fetchIndustryFlowsAndUpstream(targetDate) {
  const observedAt = nowOffsetISO();
  try {
    const { isEmClistInCooldown, markEmClistFailed, fetchClistFallback } = require('./cn-clist-fallback.cjs');
    const listUrl =
      'https://push2.eastmoney.com/api/qt/clist/get?pn=1&pz=100&po=1&np=1&fltt=2&invt=2&fid=f62&fs=m:90+t:2&fields=f12,f14,f3,f6,f62,f184,f104,f105,f128,f136';
    let diff = [];
    if (!isEmClistInCooldown()) {
      const json = await fetchJsonWithTimeout(listUrl, { Referer: 'https://quote.eastmoney.com/' }, 7500).catch(() => {
        markEmClistFailed();
        return null;
      });
      diff = Array.isArray(json?.data?.diff) ? json.data.diff : [];
    }
    if (!diff.length) {
      const fb = await fetchClistFallback('m:90+t:2', 'f62', 1, 100, 1).catch(() => null);
      diff = Array.isArray(fb?.rows) ? fb.rows : [];
    }
    if (!diff.length) {
      return { ok: false, source: 'EastMoney 行业板块', observedAt, reason: '行业板块列表为空' };
    }

    const sectors = diff.map((r) => ({
      code: String(r.f12 || ''),
      name: String(r.f14 || ''),
      pct: round2(r.f3),
      amountYi: toYi(r.f6),
      mainNetYi: toYi(r.f62),
      mainNetRatioPct: round2(r.f184),
      upCount: Number(r.f104 || 0),
      downCount: Number(r.f105 || 0),
      leaderName: String(r.f128 || ''),
      leaderPct: round2(r.f136),
    }));

    const byPctDesc = [...sectors].sort((a, b) => (b.pct ?? -999) - (a.pct ?? -999));
    const byFlowDesc = [...sectors].sort((a, b) => (b.mainNetYi ?? -999) - (a.mainNetYi ?? -999));
    const upstreamSectors = sectors
      .filter((s) => UPSTREAM_SECTOR_RE.test(s.name))
      .sort((a, b) => (b.pct ?? -999) - (a.pct ?? -999));

    // 对主力净流入前 6 + 净流出前 3 + 上游代表前 3 拉取近 5 日连续净流向
    const flowTargetsMap = new Map();
    for (const s of [...byFlowDesc.slice(0, 6), ...byFlowDesc.slice(-3), ...upstreamSectors.slice(0, 3)]) {
      if (s && s.code && !flowTargetsMap.has(s.code)) flowTargetsMap.set(s.code, s);
    }
    const flowTargets = [...flowTargetsMap.values()];

    const continuousFlows = (
      await mapWithConcurrency(flowTargets, 4, async (sec) => {
        try {
          const url = `https://push2his.eastmoney.com/api/qt/stock/fflow/daykline/get?secid=90.${sec.code}&fields1=f1,f2,f3&fields2=f51,f52,f53,f54,f55,f56&lmt=5`;
          const fJson = await fetchJsonWithTimeout(url, { Referer: 'https://data.eastmoney.com/' }, 7000);
          const klines = Array.isArray(fJson?.data?.klines) ? fJson.data.klines : [];
          const days = klines.map((line) => {
            const [d, mainNet] = String(line).split(',');
            return { date: d, mainNetYi: toYi(mainNet) };
          });
          const latestDate = days.length ? days[days.length - 1].date : '';
          const net5dYi = round2(days.reduce((s, x) => s + (x.mainNetYi || 0), 0));
          let streakDays = 0;
          if (days.length) {
            const dir = (days[days.length - 1].mainNetYi || 0) >= 0 ? 1 : -1;
            for (let i = days.length - 1; i >= 0; i--) {
              const v = days[i].mainNetYi || 0;
              if ((dir > 0 && v > 0) || (dir < 0 && v < 0)) streakDays += dir;
              else break;
            }
          }
          return {
            code: sec.code,
            name: sec.name,
            pct: sec.pct,
            latestDate,
            todayMainNetYi: days.length ? days[days.length - 1].mainNetYi : sec.mainNetYi,
            net5dYi,
            streakDays,
            days,
          };
        } catch {
          return null;
        }
      })
    ).filter(Boolean);

    const latestFlowDate = continuousFlows.find((x) => x.latestDate)?.latestDate || targetDate || '';
    const dateMatched = !targetDate || !latestFlowDate || latestFlowDate === targetDate;

    return {
      ok: true,
      tradeDate: latestFlowDate || targetDate || '',
      dateMatched,
      source: 'EastMoney 行业板块 + 5日主力净流向',
      observedAt,
      totalSectors: sectors.length,
      topGainers: byPctDesc.slice(0, 8),
      topLosers: byPctDesc.slice(-5).reverse(),
      topInflow: byFlowDesc.slice(0, 8),
      topOutflow: byFlowDesc.slice(-5).reverse(),
      upstreamSectors,
      continuousFlows,
    };
  } catch (err) {
    return {
      ok: false,
      source: 'EastMoney 行业板块',
      observedAt,
      reason: `行业资金流抓取失败：${err.message}`,
    };
  }
}

// ============================================================================
// 6. 龙虎榜机构 & 游资营业部席位净额明细（当日 16:30–17:30 披露）
// ============================================================================
const LHB_MULTI_DAY_RE =
  /(?:连续)?(?:[2-9]|[1-9]\d+|[二两三四五六七八九十]+)个交易日|连续(?:[2-9]|[1-9]\d+|[二两三四五六七八九十]+)日|严重异常波动/;
const LHB_THREE_DAY_RE = LHB_MULTI_DAY_RE;
const LHB_PSEUDO_SEAT_RE = /^(?:自然人|中小投资者|其他自然人|机构|沪股通|深股通)$/;

function getLhbRowExplanation(row) {
  for (const candidate of [row?.EXPLANATION, row?.EXPLAIN, row?.REASON]) {
    const text = String(candidate ?? '').trim();
    if (text) return text;
  }
  return '';
}

function isMultiDayLhbRow(row) {
  const explain = getLhbRowExplanation(row);
  return Boolean(explain && LHB_MULTI_DAY_RE.test(explain));
}

function isThreeDayLhbRow(row) {
  return isMultiDayLhbRow(row);
}

function isPseudoLhbSeat(deptName) {
  return LHB_PSEUDO_SEAT_RE.test(String(deptName || '').trim());
}

function normalizeLhbCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  const m = s.match(/(\d{6})/);
  return m ? m[1] : s;
}

function toRawYi(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n / 1e8 : null;
}

function buildDailyAmountMap(dailyAmountByCode) {
  const out = new Map();
  if (!dailyAmountByCode) return out;
  const entries =
    dailyAmountByCode instanceof Map
      ? dailyAmountByCode.entries()
      : typeof dailyAmountByCode === 'object'
      ? Object.entries(dailyAmountByCode)
      : [];
  for (const [k, v] of entries) {
    const rawKey = String(k || '').trim().toUpperCase();
    if (!rawKey) continue;
    if (v && typeof v === 'object' && !(v instanceof Map) && !Array.isArray(v)) {
      for (const [innerK, innerV] of Object.entries(v)) {
        const innerNum = Number(innerV);
        if (!Number.isFinite(innerNum) || innerNum <= 0) continue;
        const innerRaw = String(innerK || '').trim().toUpperCase();
        const innerNorm = normalizeLhbCode(innerRaw);
        if (innerRaw) out.set(`${rawKey}::${innerRaw}`, innerNum);
        if (innerNorm) out.set(`${rawKey}::${innerNorm}`, innerNum);
      }
      continue;
    }
    const num = Number(v);
    if (!Number.isFinite(num) || num <= 0) continue;
    out.set(rawKey, num);
    const normKey = normalizeLhbCode(rawKey);
    if (rawKey.includes('::')) {
      const [dtPart, codePart] = rawKey.split('::');
      const dtNorm = normalizeDateStr(dtPart) || dtPart;
      const codeNorm = normalizeLhbCode(codePart);
      if (dtNorm && codeNorm) out.set(`${dtNorm}::${codeNorm}`, num);
    } else if (normKey && !out.has(normKey)) {
      out.set(normKey, num);
    }
  }
  return out;
}

function lookupDailyAmountYi(dailyAmountMap, code, tradeDate = '') {
  if (!dailyAmountMap || dailyAmountMap.size === 0) return null;
  const rawCode = String(code || '').trim().toUpperCase();
  const normCode = normalizeLhbCode(rawCode);
  const dt = normalizeDateStr(tradeDate);
  const keys = [];
  if (dt && rawCode) keys.push(`${dt}::${rawCode}`);
  if (dt && normCode && normCode !== rawCode) keys.push(`${dt}::${normCode}`);
  if (rawCode) keys.push(rawCode);
  if (normCode && normCode !== rawCode) keys.push(normCode);
  for (const k of keys) {
    if (dailyAmountMap.has(k)) return dailyAmountMap.get(k);
  }
  return null;
}

function checkLhbAmountAnomaly({ buyYi, sellYi, accumAmtYi, dailyAmtYi }) {
  const buy = Number.isFinite(Number(buyYi)) ? Math.abs(Number(buyYi)) : 0;
  const sell = Number.isFinite(Number(sellYi)) ? Math.abs(Number(sellYi)) : 0;
  const accum = Number.isFinite(Number(accumAmtYi)) && Number(accumAmtYi) > 0 ? Number(accumAmtYi) : null;
  const daily = Number.isFinite(Number(dailyAmtYi)) && Number(dailyAmtYi) > 0 ? Number(dailyAmtYi) : null;
  const eps = 1e-6;

  if (daily != null) {
    const cap = daily * 1.05;
    if (buy > cap + eps || sell > cap + eps) {
      return {
        anomalous: true,
        anomalyType: 'exceeds_daily_amount',
        reason: `单日买卖额(${round2(Math.max(buy, sell))}亿)超过当日成交额1.05倍上限(${round2(cap)}亿)`,
      };
    }
    const accumCap = daily * 1.15;
    if (accum != null && accum > accumCap + eps) {
      return {
        anomalous: true,
        anomalyType: 'accum_exceeds_daily_amount',
        reason: `榜单累计成交额(${round2(accum)}亿)超过当日成交额1.15倍(${round2(accumCap)}亿)，疑似多日污染`,
      };
    }
  }
  if (accum != null) {
    const accumSelfCap = accum * 1.05;
    if (buy > accumSelfCap + eps || sell > accumSelfCap + eps) {
      return {
        anomalous: true,
        anomalyType: 'exceeds_accum_amount',
        reason: `榜单买卖额(${round2(Math.max(buy, sell))}亿)超过榜单成交额1.05倍自检上限(${round2(accumSelfCap)}亿)`,
      };
    }
  }
  return { anomalous: false, anomalyType: null, reason: null };
}

async function fetchLhbSeatSummary(targetDate, opts = {}) {
  const observedAt = nowOffsetISO();
  if (!targetDate) {
    return { ok: false, pendingDisclosure: false, reason: '缺少目标交易日 targetDate', observedAt };
  }
  const dateFilter = encodeURIComponent(`(TRADE_DATE='${targetDate}')`);
  const baseUrl = 'https://datacenter-web.eastmoney.com/api/data/v1/get';
  const dailyAmountMap = buildDailyAmountMap(opts?.dailyAmountByCode);
  try {
    const [boardJson, instJson, buyJson, sellJson] = await Promise.all([
      fetchJsonWithTimeout(
        `${baseUrl}?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,EXPLAIN,ACCUM_AMOUNT,CLOSE_PRICE,CHANGE_RATE,BILLBOARD_NET_AMT,BILLBOARD_BUY_AMT,BILLBOARD_SELL_AMT&filter=${dateFilter}&sortColumns=BILLBOARD_NET_AMT&sortTypes=-1&pageSize=200&pageNumber=1`,
        { Referer: 'https://data.eastmoney.com/' }
      ),
      fetchJsonWithTimeout(
        `${baseUrl}?reportName=RPT_ORGANIZATION_TRADE_DETAILS&columns=SECURITY_CODE,SECURITY_NAME_ABBR,TRADE_DATE,EXPLANATION,ACCUM_AMOUNT,CHANGE_RATE,BUY_TIMES,SELL_TIMES,BUY_AMT,SELL_AMT,NET_BUY_AMT&filter=${dateFilter}&sortColumns=NET_BUY_AMT&sortTypes=-1&pageSize=200&pageNumber=1`,
        { Referer: 'https://data.eastmoney.com/' }
      ).catch(() => null),
      fetchJsonWithTimeout(
        `${baseUrl}?reportName=RPT_BILLBOARD_DAILYDETAILSBUY&columns=SECURITY_CODE,TRADE_DATE,EXPLANATION,ACCUM_AMOUNT,OPERATEDEPT_NAME,BUY,SELL,NET&filter=${dateFilter}&sortColumns=BUY&sortTypes=-1&pageSize=300&pageNumber=1`,
        { Referer: 'https://data.eastmoney.com/' }
      ).catch(() => null),
      fetchJsonWithTimeout(
        `${baseUrl}?reportName=RPT_BILLBOARD_DAILYDETAILSSELL&columns=SECURITY_CODE,TRADE_DATE,EXPLANATION,ACCUM_AMOUNT,OPERATEDEPT_NAME,BUY,SELL,NET&filter=${dateFilter}&sortColumns=SELL&sortTypes=-1&pageSize=300&pageNumber=1`,
        { Referer: 'https://data.eastmoney.com/' }
      ).catch(() => null),
    ]);

    const boardRows = Array.isArray(boardJson?.result?.data) ? boardJson.result.data : [];
    const instRows = Array.isArray(instJson?.result?.data) ? instJson.result.data : [];
    const buyRows = Array.isArray(buyJson?.result?.data) ? buyJson.result.data : [];
    const sellRows = Array.isArray(sellJson?.result?.data) ? sellJson.result.data : [];

    if (!boardRows.length && !instRows.length) {
      return {
        ok: false,
        pendingDisclosure: true,
        tradeDate: targetDate,
        source: 'EastMoney 龙虎榜数据中心',
        observedAt,
        reason: `${targetDate} 龙虎榜数据尚未披露（通常于盘后 16:30–17:30 公布）`,
      };
    }

    // 去重统计上榜个股：单日净额默认剔除多日累计/严重异动榜行与成交额熔断异常行，多日累计榜作为独立标签明细保留
    const stockMap = new Map();
    const threeDayStockMap = new Map();
    const singleDayBoardCodes = new Set();
    const threeDayBoardCodes = new Set();
    const boardAnomaliesExcluded = [];
    const seenBoardAnomaly = new Set();
    for (const r of boardRows) {
      const code = String(r.SECURITY_CODE || '').trim();
      if (!code) continue;
      const rowTradeDate = normalizeDateStr(r.TRADE_DATE) || targetDate;
      const explain = getLhbRowExplanation(r);
      const multiDay = isMultiDayLhbRow(r);
      const rawBuyYi = toRawYi(r.BILLBOARD_BUY_AMT);
      const rawSellYi = toRawYi(r.BILLBOARD_SELL_AMT);
      const rawAccumAmtYi = toRawYi(r.ACCUM_AMOUNT);
      const dailyAmtYi = lookupDailyAmountYi(dailyAmountMap, code, rowTradeDate);
      const entry = {
        code,
        name: String(r.SECURITY_NAME_ABBR || code),
        pct: round2(r.CHANGE_RATE),
        netYi: toYi(r.BILLBOARD_NET_AMT),
        buyYi: toYi(r.BILLBOARD_BUY_AMT),
        sellYi: toYi(r.BILLBOARD_SELL_AMT),
        accumAmtYi: toYi(r.ACCUM_AMOUNT),
        explain,
        listType: multiDay ? 'three_day' : 'single_day',
        isMultiDay: multiDay,
      };
      if (multiDay) {
        threeDayBoardCodes.add(code);
        if (!threeDayStockMap.has(code)) threeDayStockMap.set(code, entry);
        continue;
      }
      const anomaly = checkLhbAmountAnomaly({
        buyYi: rawBuyYi,
        sellYi: rawSellYi,
        accumAmtYi: rawAccumAmtYi,
        dailyAmtYi,
      });
      if (anomaly.anomalous) {
        const anomalyKey = `${code}::${rowTradeDate}::${explain}::${anomaly.anomalyType}`;
        if (!seenBoardAnomaly.has(anomalyKey)) {
          seenBoardAnomaly.add(anomalyKey);
          boardAnomaliesExcluded.push({
            code,
            name: entry.name,
            tradeDate: rowTradeDate,
            buyYi: entry.buyYi,
            sellYi: entry.sellYi,
            netYi: entry.netYi,
            accumAmtYi: entry.accumAmtYi,
            dailyAmtYi,
            explain,
            anomalyType: anomaly.anomalyType,
            reason: anomaly.reason,
          });
        }
        continue;
      }
      singleDayBoardCodes.add(code);
      if (!stockMap.has(code)) stockMap.set(code, entry);
    }
    const allStocks = [...stockMap.values()];
    const threeDayStocks = [...threeDayStockMap.values()];
    const totalBillboardNetYi = round2(allStocks.reduce((s, x) => s + (x.netYi || 0), 0));

    // 机构席位汇总（剔除多日累计/严重异动榜行 + 去重完全重复行 + 成交额1.05倍/1.15倍硬熔断）
    const instMap = new Map();
    const instThreeDayMap = new Map();
    const seenInstRow = new Set();
    const instAnomaliesExcluded = [];
    const seenInstAnomaly = new Set();
    for (const r of instRows) {
      const code = String(r.SECURITY_CODE || '').trim();
      if (!code) continue;
      const rowTradeDate = normalizeDateStr(r.TRADE_DATE) || targetDate;
      const explain = getLhbRowExplanation(r);
      const instRowKey = `${code}::${rowTradeDate}::${explain}::${r.BUY_AMT ?? ''}::${r.SELL_AMT ?? ''}::${r.NET_BUY_AMT ?? ''}`;
      if (seenInstRow.has(instRowKey)) continue;
      seenInstRow.add(instRowKey);

      const multiDay =
        isMultiDayLhbRow(r) || (!explain && threeDayBoardCodes.has(code) && !singleDayBoardCodes.has(code));
      const rawBuyYi = toRawYi(r.BUY_AMT);
      const rawSellYi = toRawYi(r.SELL_AMT);
      const rawAccumAmtYi = toRawYi(r.ACCUM_AMOUNT);
      const dailyAmtYi = lookupDailyAmountYi(dailyAmountMap, code, rowTradeDate);
      const entry = {
        code,
        name: String(r.SECURITY_NAME_ABBR || code),
        pct: round2(r.CHANGE_RATE),
        buyTimes: Number(r.BUY_TIMES || 0),
        sellTimes: Number(r.SELL_TIMES || 0),
        buyYi: toYi(r.BUY_AMT),
        sellYi: toYi(r.SELL_AMT),
        netYi: toYi(r.NET_BUY_AMT),
        accumAmtYi: toYi(r.ACCUM_AMOUNT),
        explain,
        listType: multiDay ? 'three_day' : 'single_day',
        isMultiDay: multiDay,
      };
      const stockDateKey = `${code}::${rowTradeDate}`;
      if (multiDay) {
        if (!instThreeDayMap.has(stockDateKey)) instThreeDayMap.set(stockDateKey, entry);
        continue;
      }
      const anomaly = checkLhbAmountAnomaly({
        buyYi: rawBuyYi,
        sellYi: rawSellYi,
        accumAmtYi: rawAccumAmtYi,
        dailyAmtYi,
      });
      if (anomaly.anomalous) {
        const anomalyKey = `${code}::${rowTradeDate}::${explain}::${anomaly.anomalyType}`;
        if (!seenInstAnomaly.has(anomalyKey)) {
          seenInstAnomaly.add(anomalyKey);
          instAnomaliesExcluded.push({
            code,
            name: entry.name,
            tradeDate: rowTradeDate,
            buyYi: entry.buyYi,
            sellYi: entry.sellYi,
            netYi: entry.netYi,
            accumAmtYi: entry.accumAmtYi,
            dailyAmtYi,
            explain,
            anomalyType: anomaly.anomalyType,
            reason: anomaly.reason,
          });
        }
        continue;
      }
      if (!instMap.has(stockDateKey)) {
        instMap.set(stockDateKey, entry);
      }
    }
    const instList = [...instMap.values()].sort((a, b) => (b.netYi ?? 0) - (a.netYi ?? 0));
    const instThreeDayList = [...instThreeDayMap.values()].sort((a, b) => (b.netYi ?? 0) - (a.netYi ?? 0));
    const instBuyTotalYi = round2(instList.reduce((s, x) => s + (x.buyYi || 0), 0));
    const instSellTotalYi = round2(instList.reduce((s, x) => s + (x.sellYi || 0), 0));
    const instNetTotalYi = round2(instList.reduce((s, x) => s + (x.netYi || 0), 0));

    // 营业部席位分类统计（剔除多日累计/严重异动榜行 + 剔除分类汇总伪席位 + 按 code::tradeDate::dept 去重 + 成交额熔断）
    const seenSeat = new Set();
    const seenThreeDaySeat = new Set();
    const seenPseudoSeat = new Set();
    const seenSeatAnomaly = new Set();
    let northboundNetYi = 0;
    let hotmoneyNetYi = 0;
    let lhasaNetYi = 0;
    let threeDaySeatExcludedRowCount = 0;
    let pseudoSeatExcludedCount = 0;
    const seatByName = new Map();
    const threeDaySeatByName = new Map();
    const seatAnomaliesExcluded = [];
    for (const r of [...buyRows, ...sellRows]) {
      const code = String(r.SECURITY_CODE || '').trim();
      const dept = String(r.OPERATEDEPT_NAME || '').trim();
      if (!code || !dept) continue;
      const rowTradeDate = normalizeDateStr(r.TRADE_DATE) || targetDate;
      const explain = getLhbRowExplanation(r);
      const multiDay =
        isMultiDayLhbRow(r) || (!explain && threeDayBoardCodes.has(code) && !singleDayBoardCodes.has(code));
      const key = `${code}::${rowTradeDate}::${dept}`;
      if (isPseudoLhbSeat(dept)) {
        if (!seenPseudoSeat.has(key)) {
          seenPseudoSeat.add(key);
          pseudoSeatExcludedCount += 1;
          if (multiDay) threeDaySeatExcludedRowCount += 1;
        }
        continue;
      }
      const net = toYi(r.NET) || 0;
      if (multiDay) {
        if (seenThreeDaySeat.has(key)) continue;
        seenThreeDaySeat.add(key);
        threeDaySeatExcludedRowCount += 1;
        if (!/机构专用|机构投资者/.test(dept)) {
          const cur3 = threeDaySeatByName.get(dept) || { name: dept, netYi: 0, count: 0, listType: 'three_day', isMultiDay: true };
          cur3.netYi = round2(cur3.netYi + net);
          cur3.count += 1;
          threeDaySeatByName.set(dept, cur3);
        }
        continue;
      }
      const rawBuyYi = toRawYi(r.BUY);
      const rawSellYi = toRawYi(r.SELL);
      const rawAccumAmtYi = toRawYi(r.ACCUM_AMOUNT);
      const dailyAmtYi = lookupDailyAmountYi(dailyAmountMap, code, rowTradeDate);
      const anomaly = checkLhbAmountAnomaly({
        buyYi: rawBuyYi,
        sellYi: rawSellYi,
        accumAmtYi: rawAccumAmtYi,
        dailyAmtYi,
      });
      if (anomaly.anomalous) {
        const anomalyKey = `${key}::${anomaly.anomalyType}`;
        if (!seenSeatAnomaly.has(anomalyKey)) {
          seenSeatAnomaly.add(anomalyKey);
          seatAnomaliesExcluded.push({
            code,
            tradeDate: rowTradeDate,
            dept,
            buyYi: toYi(r.BUY),
            sellYi: toYi(r.SELL),
            netYi: toYi(r.NET),
            accumAmtYi: toYi(r.ACCUM_AMOUNT),
            dailyAmtYi,
            explain,
            anomalyType: anomaly.anomalyType,
            reason: anomaly.reason,
          });
        }
        continue;
      }
      if (seenSeat.has(key)) continue;
      seenSeat.add(key);
      if (/机构专用|机构投资者/.test(dept)) continue;
      if (/沪股通专用|深股通专用/.test(dept)) {
        northboundNetYi += net;
      } else if (/东方财富证券股份有限公司拉萨/.test(dept)) {
        lhasaNetYi += net;
      } else {
        hotmoneyNetYi += net;
        const cur = seatByName.get(dept) || { name: dept, netYi: 0, count: 0 };
        cur.netYi = round2(cur.netYi + net);
        cur.count += 1;
        seatByName.set(dept, cur);
      }
    }

    const topActiveSeats = [...seatByName.values()]
      .sort((a, b) => Math.abs(b.netYi) - Math.abs(a.netYi))
      .slice(0, 8);
    const threeDaySeats = [...threeDaySeatByName.values()]
      .sort((a, b) => Math.abs(b.netYi) - Math.abs(a.netYi))
      .slice(0, 8);

    return {
      ok: true,
      pendingDisclosure: false,
      tradeDate: targetDate,
      dateMatched: true,
      source: 'EastMoney 龙虎榜总榜 + 机构明细 + 营业部买卖席位',
      observedAt,
      stockCount: allStocks.length,
      totalBillboardNetYi,
      threeDayExcludedFromDailyTotals: true,
      multiDayExcludedFromDailyTotals: true,
      threeDayStockCount: threeDayStocks.length,
      multiDayExcludedCount: threeDayStocks.length,
      threeDayStocks: threeDayStocks.slice(0, 20),
      anomaliesExcluded: boardAnomaliesExcluded,
      institution: {
        stockCount: instList.length,
        buyTotalYi: instBuyTotalYi,
        sellTotalYi: instSellTotalYi,
        netTotalYi: instNetTotalYi,
        topNetBuy: instList.filter((x) => (x.netYi || 0) > 0).slice(0, 6),
        topNetSell: instList.filter((x) => (x.netYi || 0) < 0).slice(-6).reverse(),
        threeDayExcludedCount: instThreeDayList.length,
        multiDayExcludedCount: instThreeDayList.length,
        threeDayItems: instThreeDayList.slice(0, 12),
        anomaliesExcluded: instAnomaliesExcluded,
      },
      seats: {
        hotmoneyNetYi: round2(hotmoneyNetYi),
        northboundNetYi: round2(northboundNetYi),
        lhasaNetYi: round2(lhasaNetYi),
        topActiveSeats,
        threeDayExcludedRowCount: threeDaySeatExcludedRowCount,
        multiDayExcludedCount: threeDaySeatExcludedRowCount,
        pseudoSeatExcludedCount,
        anomaliesExcluded: seatAnomaliesExcluded,
        threeDaySeats,
      },
      topNetBuyStocks: allStocks.filter((x) => (x.netYi || 0) > 0).slice(0, 8),
      topNetSellStocks: allStocks.filter((x) => (x.netYi || 0) < 0).slice(-5).reverse(),
    };
  } catch (err) {
    return {
      ok: false,
      pendingDisclosure: false,
      tradeDate: targetDate,
      source: 'EastMoney 龙虎榜数据中心',
      observedAt,
      reason: `龙虎榜抓取失败：${err.message}`,
    };
  }
}

// ============================================================================
// 7. 全市场两融余额、融资净买入 & 观察股个股融资盘（次一交易日早 08:30–09:15 披露）
// ============================================================================
async function fetchMarketMargin(targetDate) {
  const observedAt = nowOffsetISO();
  try {
    const url =
      'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ&columns=DIM_DATE,RZYE,RZMRE,RZCHE,RZJME,RQYE,RZRQYE,RZYEZB&sortColumns=DIM_DATE&sortTypes=-1&pageSize=10&pageNumber=1';
    const json = await fetchJsonWithTimeout(url, { Referer: 'https://data.eastmoney.com/' }, 9000);
    const rows = Array.isArray(json?.result?.data) ? json.result.data : [];
    if (!rows.length) {
      return { ok: false, pendingDisclosure: true, source: 'EastMoney 两融历史合计', observedAt, reason: '未返回全市场两融记录' };
    }

    const normalized = rows.map((r) => ({
      date: normalizeDateStr(r.DIM_DATE),
      rzyeYi: toYi(r.RZYE),
      rqyeYi: toYi(r.RQYE),
      rzrqyeYi: toYi(r.RZRQYE),
      rzmreYi: toYi(r.RZMRE),
      rzcheYi: toYi(r.RZCHE),
      rzjmeYi: toYi(r.RZJME),
      rzyezbPct: round2(r.RZYEZB),
    }));

    const latestAvailableDate = normalized[0].date;
    const matched = targetDate ? normalized.find((r) => r.date === targetDate) : normalized[0];
    if (!matched) {
      return {
        ok: false,
        pendingDisclosure: Boolean(targetDate && latestAvailableDate < targetDate),
        tradeDate: targetDate || latestAvailableDate,
        latestAvailableDate,
        source: 'EastMoney 全市场两融 (RPTA_RZRQ_LSHJ)',
        observedAt,
        reason: `${targetDate} 全市场两融尚未披露（当前最新披露为 ${latestAvailableDate}，通常次一交易日早 08:30–09:15 披露）`,
      };
    }

    const idx = normalized.findIndex((r) => r.date === matched.date);
    const prev = idx >= 0 && idx + 1 < normalized.length ? normalized[idx + 1] : null;
    const rzyeDeltaYi = prev && matched.rzyeYi != null && prev.rzyeYi != null ? round2(matched.rzyeYi - prev.rzyeYi) : null;
    const rzrqyeDeltaYi =
      prev && matched.rzrqyeYi != null && prev.rzrqyeYi != null ? round2(matched.rzrqyeYi - prev.rzrqyeYi) : null;

    return {
      ok: true,
      pendingDisclosure: false,
      tradeDate: matched.date,
      dateMatched: true,
      source: 'EastMoney 全市场两融 (RPTA_RZRQ_LSHJ)',
      observedAt,
      ...matched,
      rzyeDeltaYi,
      rzrqyeDeltaYi,
      prevDate: prev ? prev.date : null,
    };
  } catch (err) {
    return {
      ok: false,
      pendingDisclosure: false,
      tradeDate: targetDate || null,
      source: 'EastMoney 全市场两融',
      observedAt,
      reason: `全市场两融抓取失败：${err.message}`,
    };
  }
}

const MARGIN_HISTORY_CACHE_FILENAME = 'margin-balance-history.local.json';
const MARGIN_HISTORY_MAX_STORED = 750;
const MARGIN_HISTORY_DEFAULT_TTL_MS = 15 * 60 * 1000;

function normalizeMarginHistoryRow(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const date = normalizeDateStr(raw.DIM_DATE ?? raw.date);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const rzyeYi = raw.RZYE !== undefined ? toYi(raw.RZYE) : round2(raw.rzyeYi);
  const rqyeYi = raw.RQYE !== undefined ? toYi(raw.RQYE) : round2(raw.rqyeYi);
  const rzrqyeYi = raw.RZRQYE !== undefined ? toYi(raw.RZRQYE) : round2(raw.rzrqyeYi);
  const rzmreYi = raw.RZMRE !== undefined ? toYi(raw.RZMRE) : round2(raw.rzmreYi);
  const rzcheYi = raw.RZCHE !== undefined ? toYi(raw.RZCHE) : round2(raw.rzcheYi);
  const rzjmeYi = raw.RZJME !== undefined ? toYi(raw.RZJME) : round2(raw.rzjmeYi);
  const rzyezbPct = raw.RZYEZB !== undefined ? round2(raw.RZYEZB) : round2(raw.rzyezbPct);
  if (rzyeYi == null && rzrqyeYi == null) return null;
  return {
    date,
    rzyeYi,
    rqyeYi,
    rzrqyeYi,
    rzmreYi,
    rzcheYi,
    rzjmeYi,
    rzyezbPct,
  };
}

function loadMarginHistoryCache(cachePath) {
  try {
    if (cachePath && fs.existsSync(cachePath)) {
      const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
      const rawItems = Array.isArray(parsed?.items) ? parsed.items : [];
      const items = rawItems
        .map((r) => normalizeMarginHistoryRow(r))
        .filter(Boolean)
        .sort((a, b) => a.date.localeCompare(b.date));
      return {
        updatedAt: parsed?.updatedAt || null,
        fetchedMs: Number.isFinite(Number(parsed?.fetchedMs)) ? Number(parsed.fetchedMs) : 0,
        items,
      };
    }
  } catch {
    // ignore corrupt cache and rebuild on fetch
  }
  return { updatedAt: null, fetchedMs: 0, items: [] };
}

function saveMarginHistoryCache(cachePath, items, observedAt, fetchedMsOverride = undefined) {
  try {
    const dir = path.dirname(cachePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const payload = {
      updatedAt: observedAt,
      fetchedMs: fetchedMsOverride !== undefined ? fetchedMsOverride : Date.now(),
      count: items.length,
      items,
    };
    atomicWriteFileSync(cachePath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  } catch {
    // best-effort local cache write
  }
}

async function fetchMarketMarginHistory(limit = 260, options = {}) {
  const observedAt = nowOffsetISO();
  const todayIso = observedAt.slice(0, 10);
  const opts = options && typeof options === 'object' ? options : {};
  const reqLimit = Math.max(1, Math.min(600, Math.floor(Number(limit) || 260)));
  const asOfDate = normalizeDateStr(opts.asOfDate) || null;
  const isHistorical = Boolean(asOfDate && asOfDate < todayIso);
  const forceRefresh = Boolean(opts.forceRefresh);
  const cacheTtlMs = Number.isFinite(Number(opts.cacheTtlMs)) ? Math.max(0, Number(opts.cacheTtlMs)) : MARGIN_HISTORY_DEFAULT_TTL_MS;
  const readCachePath = opts.cachePath
    ? path.resolve(String(opts.cachePath))
    : resolveStateFileNoCreate(MARGIN_HISTORY_CACHE_FILENAME);
  const fetchJsonFn = typeof opts.fetchJson === 'function' ? opts.fetchJson : fetchJsonWithTimeout;
  const signal = opts.signal || null;

  const cached = loadMarginHistoryCache(readCachePath);
  const filterAndSlice = (rows) => {
    const filtered = asOfDate ? rows.filter((r) => r.date <= asOfDate) : rows;
    return filtered.slice(-reqLimit);
  };

  const cachedLatest = cached.items.length ? cached.items[cached.items.length - 1].date : null;
  const filteredCached = filterAndSlice(cached.items);
  const isWithinTtl = cached.fetchedMs > 0 && Date.now() - cached.fetchedMs < cacheTtlMs;
  // If cache holds a full rolling live window (>=200 rows) and asOfDate is near the oldest edge (<100 rows remaining), fetch deeper PIT history
  const needsDeeperHistory = Boolean(
    isHistorical &&
      cached.items.length >= 200 &&
      filteredCached.length < Math.min(reqLimit, 100)
  );
  const coversAsOfDate = Boolean(
    asOfDate &&
      cachedLatest &&
      asOfDate <= cachedLatest &&
      filteredCached.length > 0 &&
      !needsDeeperHistory
  );
  const cacheCoversRequest =
    !forceRefresh &&
    cached.items.length > 0 &&
    ((coversAsOfDate && (isWithinTtl || filteredCached.length >= reqLimit)) ||
      (!asOfDate && isWithinTtl && cached.items.length >= Math.min(reqLimit, 1)));

  if (cacheCoversRequest) {
    const items = filteredCached;
    return {
      ok: items.length > 0,
      source: 'EastMoney 全市场两融历史 (本地缓存 margin-balance-history.local.json)',
      observedAt,
      fromCache: true,
      degraded: false,
      latestAvailableDate: items.length ? items[items.length - 1].date : null,
      oldestAvailableDate: items.length ? items[0].date : null,
      count: items.length,
      items,
      reason: items.length > 0 ? null : '本地两融历史缓存无匹配区间记录',
    };
  }

  try {
    const pageSize = Math.min(500, Math.max(reqLimit, 260));
    const filterParam = isHistorical
      ? `&filter=${encodeURIComponent(`(DIM_DATE<='${asOfDate} 23:59:59')`)}`
      : '';
    const url =
      `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_RZRQ_LSHJ` +
      `&columns=DIM_DATE,RZYE,RZMRE,RZCHE,RZJME,RQYE,RZRQYE,RZYEZB` +
      `${filterParam}&sortColumns=DIM_DATE&sortTypes=-1&pageSize=${pageSize}&pageNumber=1`;
    const json = await fetchJsonFn(url, { Referer: 'https://data.eastmoney.com/' }, 10000, signal);
    const rawRows = Array.isArray(json?.result?.data) ? json.result.data : [];
    const fetchedRows = rawRows.map((r) => normalizeMarginHistoryRow(r)).filter(Boolean);

    if (!fetchedRows.length) {
      throw new Error('未返回全市场两融历史记录');
    }

    const byDate = new Map();
    for (const r of cached.items) byDate.set(r.date, r);
    for (const r of fetchedRows) byDate.set(r.date, r);
    const merged = [...byDate.values()]
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(-MARGIN_HISTORY_MAX_STORED);

    // Never overwrite or seed the default live cache file with a truncated historical subset;
    // only merge into an already-populated cache (preserving live fetchedMs) or write full live fetches.
    if (!isHistorical) {
      const writeCachePath = opts.cachePath
        ? path.resolve(String(opts.cachePath))
        : stateFile(MARGIN_HISTORY_CACHE_FILENAME);
      saveMarginHistoryCache(writeCachePath, merged, observedAt);
    } else if (cached.items.length > 0 && fs.existsSync(readCachePath)) {
      saveMarginHistoryCache(readCachePath, merged, cached.updatedAt || observedAt, cached.fetchedMs || 0);
    }
    const items = filterAndSlice(merged);

    return {
      ok: items.length > 0,
      source: 'EastMoney 全市场两融历史 (RPTA_RZRQ_LSHJ)',
      observedAt,
      fromCache: false,
      degraded: false,
      latestAvailableDate: items.length ? items[items.length - 1].date : null,
      oldestAvailableDate: items.length ? items[0].date : null,
      count: items.length,
      items,
      reason: items.length > 0 ? null : '目标日期之前无可用两融历史记录',
    };
  } catch (err) {
    const fallbackItems = filterAndSlice(cached.items);
    if (fallbackItems.length > 0) {
      return {
        ok: true,
        source: '本地两融历史缓存 (margin-balance-history.local.json · 上游降级)',
        observedAt,
        fromCache: true,
        degraded: true,
        latestAvailableDate: fallbackItems[fallbackItems.length - 1].date,
        oldestAvailableDate: fallbackItems[0].date,
        count: fallbackItems.length,
        items: fallbackItems,
        reason: `上游抓取失败已回退本地缓存：${err.message}`,
      };
    }
    return {
      ok: false,
      source: 'EastMoney 全市场两融历史 (RPTA_RZRQ_LSHJ)',
      observedAt,
      fromCache: false,
      degraded: true,
      latestAvailableDate: null,
      oldestAvailableDate: null,
      count: 0,
      items: [],
      reason: `全市场两融历史抓取失败：${err.message}`,
    };
  }
}

async function fetchStockMargins(targetDate, stockCodes = []) {
  const observedAt = nowOffsetISO();
  const codes = [...new Set((stockCodes || []).map((c) => String(c || '').replace(/[^\d]/g, '')).filter((c) => /^\d{6}$/.test(c)))].slice(
    0,
    12
  );
  if (!codes.length) {
    return { ok: false, pendingDisclosure: false, tradeDate: targetDate || null, items: [], reason: '无有效观察股代码', observedAt };
  }

  const results = await mapWithConcurrency(codes, 4, async (code) => {
    try {
      const filter = encodeURIComponent(`(SCODE="${code}")`);
      const url = `https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_RZRQ_GGMX&columns=DATE,SCODE,SECNAME,RZYE,RZMRE,RZCHE,RZJME,RQYE,RZRQYE,RZYEZB&filter=${filter}&sortColumns=DATE&sortTypes=-1&pageSize=6&pageNumber=1`;
      const json = await fetchJsonWithTimeout(url, { Referer: 'https://data.eastmoney.com/' }, 8000);
      const rows = Array.isArray(json?.result?.data) ? json.result.data : [];
      if (!rows.length) return null;
      const matched = targetDate ? rows.find((r) => normalizeDateStr(r.DATE) === targetDate) : rows[0];
      if (!matched) {
        return { code, matched: false, latestAvailableDate: normalizeDateStr(rows[0].DATE) };
      }
      return {
        code,
        matched: true,
        date: normalizeDateStr(matched.DATE),
        name: String(matched.SECNAME || code),
        rzyeYi: toYi(matched.RZYE),
        rzjmeYi: toYi(matched.RZJME),
        rzmreYi: toYi(matched.RZMRE),
        rzcheYi: toYi(matched.RZCHE),
        rqyeYi: toYi(matched.RQYE),
        rzyezbPct: round2(matched.RZYEZB),
      };
    } catch {
      return null;
    }
  });

  const matchedItems = results.filter((x) => x && x.matched);
  const latestAvail = results.find((x) => x && x.latestAvailableDate)?.latestAvailableDate || null;
  if (!matchedItems.length) {
    return {
      ok: false,
      pendingDisclosure: Boolean(targetDate && latestAvail && latestAvail < targetDate),
      tradeDate: targetDate || latestAvail,
      latestAvailableDate: latestAvail,
      source: 'EastMoney 个股两融明细 (RPTA_WEB_RZRQ_GGMX)',
      observedAt,
      items: [],
      reason: `${targetDate} 观察股个股融资盘尚未披露（最新披露为 ${latestAvail || '未知'}）`,
    };
  }

  return {
    ok: true,
    pendingDisclosure: false,
    tradeDate: matchedItems[0].date,
    dateMatched: true,
    source: 'EastMoney 个股两融明细 (RPTA_WEB_RZRQ_GGMX)',
    observedAt,
    coveredCount: matchedItems.length,
    totalRequested: codes.length,
    items: matchedItems,
  };
}

// ============================================================================
// 8. 沪深交易所 ETF 官方一级份额自动拉取并接入 importOfficialShares
// ============================================================================
function getTrackedEtfCodes() {
  const etfEngine = require('./etf-flow-engine.cjs');
  const broad = (etfEngine.CORE_20_BROAD_ETFS || []).map((e) => ({
    code: e.code,
    name: e.name,
    group: 'broad',
    theme: e.indexGroup,
  }));
  const theme = [];
  for (const b of etfEngine.THEME_ETF_BASKETS || []) {
    for (const secid of b.secids || []) {
      const code = String(secid).replace(/^\d+\./, '');
      theme.push({ code, name: '', group: 'theme', theme: b.name, basketId: b.id });
    }
  }
  const byCode = new Map();
  for (const item of [...broad, ...theme]) {
    if (!byCode.has(item.code)) byCode.set(item.code, item);
  }
  return byCode;
}

async function fetchExchangeEtfOfficialShares(targetDate, extraCodesOrOpts = [], options = {}) {
  const observedAt = nowOffsetISO();
  const opts =
    !Array.isArray(extraCodesOrOpts) && extraCodesOrOpts && typeof extraCodesOrOpts === 'object'
      ? extraCodesOrOpts
      : options || {};
  const extraCodes = Array.isArray(extraCodesOrOpts)
    ? extraCodesOrOpts
    : Array.isArray(opts.extraCodes)
    ? opts.extraCodes
    : [];
  const signal = opts?.signal || null;
  const isCancelled = () => Boolean(signal?.aborted || (typeof opts?.isCancelled === 'function' && opts.isCancelled()));

  if (!targetDate) {
    return { ok: false, pendingDisclosure: false, reason: '缺少目标交易日 targetDate', observedAt };
  }
  if (isCancelled()) {
    return { ok: false, cancelled: true, hardError: false, pendingDisclosure: false, tradeDate: targetDate, reason: '滞后回填任务已取消', observedAt };
  }

  const trackedMap = getTrackedEtfCodes();
  for (const c of extraCodes || []) {
    const clean = String(c || '').replace(/[^\d]/g, '');
    if (/^\d{6}$/.test(clean) && !trackedMap.has(clean)) {
      trackedMap.set(clean, { code: clean, name: '', group: 'custom', theme: '自定义' });
    }
  }

  const reqTimeoutMs = Number(opts?.timeoutMs) > 0 ? Number(opts.timeoutMs) : 12000;
  const fetchJsonRetry = async (url, extraHeaders) => {
    const txt = await fetchTextWithTimeout(url, extraHeaders, reqTimeoutMs, 2, signal);
    return JSON.parse(txt);
  };
  const [sseRes, szseRes] = await Promise.all([
    fetchJsonRetry(
      `https://query.sse.com.cn/commonQuery.do?sqlId=COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L&STAT_DATE=${targetDate}&isPagination=true&pageHelp.pageSize=1500&pageHelp.pageNo=1`,
      { Referer: 'https://www.sse.com.cn/', Accept: 'application/json, text/javascript, */*; q=0.01' }
    ).catch((e) => ({
      _err: e?.message || 'SSE 上游请求异常',
      _cancelled: Boolean(isCancelled() || (e?.cancelled === true && signal?.aborted)),
    })),
    fetchJsonRetry(
      `https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1945&txtQueryDate=${targetDate}&PAGENO=1&PAGESIZE=1200`,
      { Referer: 'https://www.szse.cn/', Accept: 'application/json, text/javascript, */*; q=0.01' }
    ).catch((e) => ({
      _err: e?.message || 'SZSE 上游请求异常',
      _cancelled: Boolean(isCancelled() || (e?.cancelled === true && signal?.aborted)),
    })),
  ]);

  if (isCancelled() || sseRes?._cancelled || szseRes?._cancelled) {
    return {
      ok: false,
      cancelled: true,
      hardError: false,
      pendingDisclosure: false,
      tradeDate: targetDate,
      source: '上交所 + 深交所 ETF 官方份额接口',
      observedAt,
      reason: '滞后回填任务已取消',
    };
  }

  const records = [];
  let sseCount = 0;
  let szseCount = 0;

  // 校验沪深交易所响应结构与传输状态，严禁将网络/HTTP/JSON/Schema 异常误报为 pendingDisclosure
  const sseOk = Boolean(sseRes && !sseRes._err && typeof sseRes === 'object' && Array.isArray(sseRes?.pageHelp?.data));
  const szseTab = Array.isArray(szseRes) ? szseRes[0] : null;
  const szseOk = Boolean(
    !szseRes?._err &&
      Array.isArray(szseRes) &&
      (szseRes.length === 0 || (szseTab && typeof szseTab === 'object' && Array.isArray(szseTab.data)))
  );

  // 解析上交所（统计合法结构记录数，防止全量脏记录被误报为 pendingDisclosure）
  const sseRows = sseOk ? sseRes.pageHelp.data : [];
  let sseSchemaValidCount = 0;
  let sseInvalidTracked = false;
  for (const r of sseRows) {
    if (!r || typeof r !== 'object') continue;
    const dt = normalizeDateStr(r.STAT_DATE);
    const code = String(r.SEC_CODE || '').trim();
    const vol = Number(String(r.TOT_VOL ?? '').replace(/,/g, ''));
    const hasRequiredFields = Boolean(dt && code && Number.isFinite(vol) && vol > 0);
    if (hasRequiredFields) sseSchemaValidCount += 1;
    if (dt === targetDate && trackedMap.has(code) && (!Number.isFinite(vol) || vol <= 0)) {
      sseInvalidTracked = true;
    }
    if (dt !== targetDate || !trackedMap.has(code) || !Number.isFinite(vol) || vol <= 0) continue;
    sseCount += 1;
    records.push({
      code,
      name: String(r.SEC_NAME || trackedMap.get(code).name || code).trim(),
      date: dt,
      totalSharesWan: round2(vol),
      clearingConfirmed: false,
      sourceRef: `SSE COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L (${dt})`,
    });
  }
  const sseSchemaInvalid = sseOk && ((sseRows.length > 0 && sseSchemaValidCount === 0) || sseInvalidTracked);

  // 解析深交所（CATALOGID=1945 返回 HTML 链接包裹的代码和万份规模 dqgm；优先读 dqgm 表头括号日期以对齐 T 日实际份额）
  const szseSubDate = normalizeDateStr(szseTab?.metadata?.cols?.dqgm) || normalizeDateStr(szseTab?.metadata?.subname);
  const szseRows = szseOk && Array.isArray(szseTab?.data) ? szseTab.data : [];
  let szseSchemaValidCount = 0;
  let szseInvalidTracked = false;
  const seenSzCodes = new Set();
  for (const r of szseRows) {
    if (!r || typeof r !== 'object') continue;
    const codeMatch = String(r.sys_key || '').match(/(\d{6})/);
    const code = codeMatch ? codeMatch[1] : '';
    const vol = Number(String(r.dqgm ?? '').replace(/,/g, ''));
    if (code && Number.isFinite(vol) && vol > 0) szseSchemaValidCount += 1;
    if (szseSubDate === targetDate && code && trackedMap.has(code) && (!Number.isFinite(vol) || vol <= 0)) {
      szseInvalidTracked = true;
    }
    if (szseSubDate !== targetDate) continue;
    const nameMatch = String(r.kzjcurl || '').match(/<u>([^<]+)<\/u>/);
    if (!code || !trackedMap.has(code) || !Number.isFinite(vol) || vol <= 0) continue;
    seenSzCodes.add(code);
    szseCount += 1;
    records.push({
      code,
      name: nameMatch ? nameMatch[1].trim() : trackedMap.get(code).name || code,
      date: szseSubDate,
      totalSharesWan: round2(vol),
      clearingConfirmed: false,
      sourceRef: `SZSE CATALOGID=1945 (${szseSubDate})`,
    });
  }
  const szseSchemaInvalid = szseOk && ((szseRows.length > 0 && (!szseSubDate || szseSchemaValidCount === 0)) || szseInvalidTracked);

  // 深交所 CATALOGID=1945 服务端强制每页 10 条（79 页），第 1 页仅覆盖 158xxx；
  // 当确认日期对齐且存在分页截断时，按追踪的 15xxxx 代码定向补齐，避免创业板/深市宽基份额长期落空
  if (
    szseOk &&
    !szseSchemaInvalid &&
    szseSubDate === targetDate &&
    Number(szseTab?.metadata?.pagecount || 1) > 1 &&
    !isCancelled()
  ) {
    const missingSzCodes = [...trackedMap.keys()].filter((c) => c.startsWith('15') && !seenSzCodes.has(c));
    let szIdx = 0;
    const szWorkers = Array.from({ length: Math.min(6, missingSzCodes.length) }, async () => {
      while (szIdx < missingSzCodes.length && !isCancelled()) {
        const code = missingSzCodes[szIdx++];
        try {
          const one = await fetchJsonRetry(
            `https://www.szse.cn/api/report/ShowReport/data?SHOWTYPE=JSON&CATALOGID=1945&txtQueryKeyAndJC=${code}`,
            { Referer: 'https://www.szse.cn/', Accept: 'application/json, text/javascript, */*; q=0.01' }
          );
          const tab = Array.isArray(one) ? one[0] : null;
          const dt = normalizeDateStr(tab?.metadata?.cols?.dqgm) || normalizeDateStr(tab?.metadata?.subname);
          if (dt !== targetDate) continue;
          for (const r of tab?.data || []) {
            const m = String(r.sys_key || '').match(/(\d{6})/);
            const rCode = m ? m[1] : '';
            const vol = Number(String(r.dqgm ?? '').replace(/,/g, ''));
            if (rCode !== code || !Number.isFinite(vol) || vol <= 0) continue;
            const nm = String(r.kzjcurl || '').match(/<u>([^<]+)<\/u>/);
            seenSzCodes.add(code);
            szseCount += 1;
            records.push({
              code,
              name: nm ? nm[1].trim() : trackedMap.get(code).name || code,
              date: dt,
              totalSharesWan: round2(vol),
              clearingConfirmed: false,
              sourceRef: `SZSE CATALOGID=1945 (${dt})`,
            });
          }
        } catch {
          // best-effort single-code supplement
        }
      }
    });
    await Promise.all(szWorkers);
  }

  const sseHealthy = sseOk && !sseSchemaInvalid;
  const szseHealthy = szseOk && !szseSchemaInvalid;

  if (!sseHealthy || !szseHealthy) {
    const errParts = [];
    if (!sseOk) errParts.push(`SSE: ${sseRes?._err || '响应结构异常'}`);
    else if (sseSchemaInvalid) errParts.push('SSE: 返回非空数组但记录缺少有效字段');
    if (!szseOk) errParts.push(`SZSE: ${szseRes?._err || '响应结构异常'}`);
    else if (szseSchemaInvalid) errParts.push('SZSE: 返回非空数组但记录缺少有效字段');
    const errSummary = errParts.join('; ');
    return {
      ok: false,
      cancelled: false,
      hardError: true,
      pendingDisclosure: false,
      partialExchangeFailure: records.length > 0,
      tradeDate: targetDate,
      source: '上交所 + 深交所 ETF 官方份额接口',
      observedAt,
      sseCount,
      szseCount,
      error: errSummary,
      reason: `沪深交易所 ETF 官方份额接口异常（${errSummary}）`,
    };
  }

  if (!records.length) {
    return {
      ok: false,
      cancelled: false,
      hardError: false,
      pendingDisclosure: true,
      tradeDate: targetDate,
      source: '上交所 + 深交所 ETF 官方份额接口',
      observedAt,
      sseCount: 0,
      szseCount: 0,
      reason: `${targetDate} 沪深交易所 ETF 官方份额尚未披露（通常晚间 20:00 至次早 09:00 公布）`,
    };
  }

  if (isCancelled()) {
    return {
      ok: false,
      cancelled: true,
      hardError: false,
      pendingDisclosure: false,
      tradeDate: targetDate,
      source: '上交所 + 深交所 ETF 官方份额接口',
      observedAt,
      reason: '滞后回填任务已取消',
    };
  }

  // 补充同日官方单位净值 (DWJZ)，使 etf-flow-engine 可计算官方净申赎金额(亿)与宽基热力图
  if (records.length > 0 && !isCancelled()) {
    let navIdx = 0;
    const navWorkers = Array.from({ length: Math.min(8, records.length) }, async () => {
      while (navIdx < records.length && !isCancelled()) {
        const rec = records[navIdx++];
        if (rec.nav != null) continue;
        try {
          const navTxt = await fetchTextWithTimeout(
            `https://api.fund.eastmoney.com/f10/lsjz?fundCode=${rec.code}&pageIndex=1&pageSize=10`,
            { Referer: 'https://fundf10.eastmoney.com/', Accept: 'application/json, */*; q=0.01' },
            Math.min(reqTimeoutMs, 6000),
            0,
            signal
          );
          const navJson = JSON.parse(navTxt);
          const match = (navJson?.Data?.LSJZList || []).find((row) => normalizeDateStr(row.FSRQ) === rec.date);
          const dwjz = Number(match?.DWJZ);
          if (Number.isFinite(dwjz) && dwjz > 0) {
            rec.nav = Number(dwjz.toFixed(4));
          }
        } catch {
          // best-effort official NAV enrichment; never fail share import
        }
      }
    });
    await Promise.all(navWorkers);
  }

  // deferPersist=true 时仅在内存校验结构并暂存待提交载荷，待外层回填门禁通过后再入库
  let importResult = null;
  let shareChanges = [];
  let pinnedShareWritePath = null;
  let pinnedShareReadPath = null;
  const importTodayDate = nowOffsetISO().slice(0, 10);
  try {
    const etfEngine = require('./etf-flow-engine.cjs');
    const { importOfficialShares, prepareOfficialShareImport, loadShareHistoryStore, computeOfficialShareFlow } = etfEngine;
    pinnedShareWritePath =
      opts?.etfShareHistoryWritePath ||
      opts?.shareHistoryWritePath ||
      (opts?.workspaceId && typeof etfEngine.resolveWorkspaceShareHistoryFile === 'function'
        ? etfEngine.resolveWorkspaceShareHistoryFile(opts.workspaceId, false)
        : null);
    pinnedShareReadPath =
      opts?.etfShareHistoryReadPath ||
      opts?.shareHistoryReadPath ||
      (opts?.workspaceId && typeof etfEngine.resolveWorkspaceShareHistoryFile === 'function'
        ? etfEngine.resolveWorkspaceShareHistoryFile(opts.workspaceId, true)
        : null);
    const baseImportOpts = {
      todayDate: importTodayDate,
      ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
      ...(pinnedShareWritePath ? { shareHistoryWritePath: pinnedShareWritePath } : {}),
      ...(pinnedShareReadPath ? { shareHistoryReadPath: pinnedShareReadPath } : {}),
    };
    let store = null;
    if (opts?.deferPersist === true) {
      const prepared = prepareOfficialShareImport(records, {
        ...baseImportOpts,
        signal,
        isCancelled,
      });
      if (!prepared || !Number.isFinite(prepared.imported) || prepared.imported <= 0) {
        return {
          ok: false,
          cancelled: false,
          hardError: true,
          pendingDisclosure: false,
          tradeDate: targetDate,
          source: '上交所 + 深交所 ETF 官方份额接口',
          observedAt,
          sseCount,
          szseCount,
          importedCount: 0,
          error: 'ETF 官方份额未能通过入库前校验',
          reason: 'ETF 官方份额未能通过入库前校验',
        };
      }
      importResult = { ok: true, imported: prepared.imported };
      store = prepared.store;
    } else {
      importResult = importOfficialShares(records, {
        ...baseImportOpts,
        signal,
        isCancelled,
      });
      if (!importResult || importResult.ok === false || !Number.isFinite(importResult.imported) || importResult.imported <= 0) {
        return {
          ok: false,
          cancelled: false,
          hardError: true,
          pendingDisclosure: false,
          tradeDate: targetDate,
          source: '上交所 + 深交所 ETF 官方份额接口',
          observedAt,
          sseCount,
          szseCount,
          importedCount: 0,
          error: importResult?.error || 'ETF 官方份额未能写入本地历史库',
          reason: importResult?.error || 'ETF 官方份额未能写入本地历史库',
        };
      }
      store = loadShareHistoryStore(pinnedShareWritePath || pinnedShareReadPath || null);
    }
    for (const rec of records) {
      const hist = store.byCode?.[rec.code] || [];
      const idx = hist.findIndex((h) => String(h.date).slice(0, 10) === targetDate);
      const cur = idx >= 0 ? hist[idx] : null;
      const prev = idx > 0 ? hist[idx - 1] : null;
      const deltaSharesWan =
        cur && prev && Number.isFinite(cur.totalSharesWan) && Number.isFinite(prev.totalSharesWan)
          ? round2(cur.totalSharesWan - prev.totalSharesWan)
          : null;
      const meta = trackedMap.get(rec.code) || {};
      const flowCalc = computeOfficialShareFlow(hist);
      shareChanges.push({
        code: rec.code,
        name: rec.name,
        group: meta.group || 'other',
        theme: meta.theme || '',
        totalSharesWan: rec.totalSharesWan,
        deltaSharesWan,
        officialNetFlowYi: flowCalc?.officialAsOfDate === targetDate ? flowCalc.officialNetFlowYi : null,
      });
    }
  } catch (err) {
    if (err?.cancelled || err?.statusCode === 499 || isCancelled()) {
      return {
        ok: false,
        cancelled: true,
        hardError: false,
        pendingDisclosure: false,
        tradeDate: targetDate,
        source: '上交所 + 深交所 ETF 官方份额接口',
        observedAt,
        reason: err?.message || '滞后回填任务已取消',
      };
    }
    return {
      ok: false,
      cancelled: false,
      hardError: true,
      pendingDisclosure: false,
      tradeDate: targetDate,
      source: '上交所 + 深交所 ETF 官方份额接口',
      observedAt,
      sseCount,
      szseCount,
      importedCount: 0,
      error: err?.message || 'ETF 官方份额入库失败',
      reason: `ETF 官方份额写入本地历史库失败（${err?.message || '未知错误'}）`,
    };
  }

  const techItems = shareChanges.filter((x) => /芯片|半导体|光模块|AI|机器人|军工|恒生科技/.test(x.theme));
  const broadItems = shareChanges.filter((x) => x.group === 'broad');

  const resultPayload = {
    ok: true,
    pendingDisclosure: false,
    ...(opts?.deferPersist === true ? { deferredPersist: true } : {}),
    tradeDate: targetDate,
    dateMatched: true,
    source:
      opts?.deferPersist === true
        ? '上交所 + 深交所 ETF 官方份额公告（待提交入库 etf-shares-history）'
        : '上交所 + 深交所 ETF 官方份额公告（已入库 etf-shares-history）',
    observedAt,
    sseCount,
    szseCount,
    totalCovered: records.length,
    importedCount: importResult.imported,
    broadSample: broadItems.slice(0, 8),
    techSample: techItems.slice(0, 10),
  };
  if (opts?.deferPersist === true) {
    Object.defineProperty(resultPayload, '_deferredShareImport', {
      value: {
        records,
        importOpts: {
          todayDate: importTodayDate,
          ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
          ...(pinnedShareWritePath ? { shareHistoryWritePath: pinnedShareWritePath } : {}),
          ...(pinnedShareReadPath ? { shareHistoryReadPath: pinnedShareReadPath } : {}),
        },
      },
      enumerable: false,
      configurable: true,
    });
  }
  return resultPayload;
}

// ============================================================================
// 9. 上期候选池、各梯队晋级率及断板次日行情
// ============================================================================
function medianOf(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return round2(s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}

async function fetchPrevPoolContinuation(targetDate, prevTradeDate, todayLimitPools, deps = {}) {
  const observedAt = nowOffsetISO();
  if (!prevTradeDate || prevTradeDate >= targetDate) {
    return { ok: false, reason: '缺少有效的上一交易日 prevTradeDate', observedAt };
  }

  try {
    const prevYYYYMMDD = prevTradeDate.replaceAll('-', '');
    let prevZtList = [];
    let prevZbList = [];
    let prevSource = '';

    // 优先读固定工作区本地存档的上一交易日数据包，其次调东财历史三池
    const effectivePacketsDir = deps.packetsDir
      ? path.resolve(String(deps.packetsDir).trim())
      : deps.workspaceId
      ? require('./delayed-backfill-service.cjs').resolveWorkspacePacketsDir(deps.workspaceId)
      : PACKETS_DIR;
    const prevPacketPath = path.join(effectivePacketsDir, `${prevTradeDate}_intraday_packet.json`);
    if (fs.existsSync(prevPacketPath)) {
      try {
        const prevPkt = JSON.parse(fs.readFileSync(prevPacketPath, 'utf8'));
        if (prevPkt?.limitPools?.ok) {
          // 优先读取未截断的完整 limitPools.ztStocks（含全部首板 lbc===1 与全量高连板），仅在旧存档缺失时回退 boardLadder
          const prevZtByCode = new Map();
          if (Array.isArray(prevPkt.limitPools.ztStocks) && prevPkt.limitPools.ztStocks.length > 0) {
            for (const s of prevPkt.limitPools.ztStocks) {
              const code = String(s.code || s.c || '').trim();
              if (!code) continue;
              const board = Number(s.lbc ?? s.board ?? 1) || 1;
              const prev = prevZtByCode.get(code);
              if (!prev || board > prev.board) {
                prevZtByCode.set(code, {
                  code,
                  name: String(s.name || s.n || code),
                  board,
                  industry: String(s.industry || s.hybk || ''),
                });
              }
            }
          } else {
            for (const b of prevPkt.limitPools.boardLadder || []) {
              for (const s of b.stocks || []) {
                const code = String(s.code || s.c || '').trim();
                if (!code) continue;
                const board = Number(s.lbc ?? b.board ?? 1) || 1;
                if (!prevZtByCode.has(code)) {
                  prevZtByCode.set(code, {
                    code,
                    name: String(s.name || s.n || code),
                    board,
                    industry: String(s.industry || s.hybk || ''),
                  });
                }
              }
            }
          }
          prevZtList = [...prevZtByCode.values()];
          const rawPrevZb =
            Array.isArray(prevPkt.limitPools.zbStocks) && prevPkt.limitPools.zbStocks.length > 0
              ? prevPkt.limitPools.zbStocks
              : prevPkt.limitPools.zbSample || [];
          prevZbList = rawPrevZb
            .map((s) => ({
              code: String(s.code || s.c || '').trim(),
              name: String(s.name || s.n || ''),
              industry: String(s.industry || s.hybk || ''),
            }))
            .filter((s) => s.code);
          prevSource = `本地存档 ${prevTradeDate}_intraday_packet.json`;
        }
      } catch {
        // fallback to live pool
      }
    }

    if (!prevZtList.length && typeof deps.fetchTopicPoolAll === 'function') {
      const [ztRes, zbRes] = await Promise.all([
        deps.fetchTopicPoolAll('getTopicZTPool', prevYYYYMMDD, 'lbc:desc', 500, { timeoutMs: 7500 }).catch(() => null),
        deps.fetchTopicPoolAll('getTopicZBPool', prevYYYYMMDD, 'fbt:asc', 500, { timeoutMs: 7500 }).catch(() => null),
      ]);
      if (ztRes && (!ztRes.qdate || normalizeDateStr(ztRes.qdate) === prevTradeDate)) {
        prevZtList = (ztRes.pool || []).map((s) => ({
          code: String(s.c || ''),
          name: String(s.n || ''),
          board: Number(s.lbc || 1),
          industry: String(s.hybk || ''),
        }));
      }
      if (zbRes && (!zbRes.qdate || normalizeDateStr(zbRes.qdate) === prevTradeDate)) {
        prevZbList = (zbRes.pool || []).map((s) => ({
          code: String(s.c || ''),
          name: String(s.n || ''),
          industry: String(s.hybk || ''),
        }));
      }
      prevSource = `EastMoney 历史涨跌停三池 (${prevTradeDate})`;
    }

    if (!prevZtList.length) {
      return {
        ok: false,
        prevTradeDate,
        targetDate,
        observedAt,
        reason: `未能获取上一交易日 (${prevTradeDate}) 涨停候选池`,
      };
    }

    // 今日涨停代码集合：优先读取完整未截断的 todayLimitPools.ztStocks（含全部首板 lbc===1），并兼容并入 boardLadder
    const todayZtSet = new Set();
    if (Array.isArray(todayLimitPools?.ztStocks) && todayLimitPools.ztStocks.length > 0) {
      for (const s of todayLimitPools.ztStocks) {
        const c = String(s?.code || s?.c || '').trim();
        if (c) todayZtSet.add(c);
      }
    }
    for (const b of todayLimitPools?.boardLadder || []) {
      for (const s of b.stocks || []) {
        const c = String(s?.code || s?.c || '').trim();
        if (c) todayZtSet.add(c);
      }
    }

    // 批量查今日行情（计算溢价、断板次日表现）
    const allCodes = [...new Set([...prevZtList.map((x) => x.code), ...prevZbList.map((x) => x.code)])];
    const quoteMap =
      typeof deps.fetchCnBatchQuotes === 'function' ? await deps.fetchCnBatchQuotes(allCodes).catch(() => new Map()) : new Map();

    // 按昨日连板高度统计晋级率（1进2、2进3、3进4、4进5+）
    const ladderBuckets = new Map();
    const ztNextPcts = [];
    const brokenHighBoards = [];
    let promotedTotal = 0;

    for (const s of prevZtList) {
      const promoted = todayZtSet.has(s.code);
      if (promoted) promotedTotal += 1;
      const bKey = s.board >= 4 ? '4进5+' : `${s.board}进${s.board + 1}`;
      if (!ladderBuckets.has(bKey)) ladderBuckets.set(bKey, { tier: bKey, prevCount: 0, promotedCount: 0, promotedNames: [], brokenNames: [] });
      const bkt = ladderBuckets.get(bKey);
      bkt.prevCount += 1;
      if (promoted) {
        bkt.promotedCount += 1;
        bkt.promotedNames.push(s.name);
      } else {
        bkt.brokenNames.push(s.name);
      }

      const q = quoteMap.get(s.code);
      const pct = Number.isFinite(q?.pct) ? round2(q.pct) : null;
      if (pct != null) ztNextPcts.push(pct);
      if (!promoted && s.board >= 2) {
        brokenHighBoards.push({
          code: s.code,
          name: s.name,
          prevBoard: s.board,
          industry: s.industry,
          todayPct: pct,
        });
      }
    }

    const tierOrder = { '1进2': 1, '2进3': 2, '3进4': 3, '4进5+': 4 };
    const ladderPromotion = [...ladderBuckets.values()]
      .sort((a, b) => (tierOrder[a.tier] ?? 99) - (tierOrder[b.tier] ?? 99))
      .map((b) => ({
        tier: b.tier,
        prevCount: b.prevCount,
        promotedCount: b.promotedCount,
        promotionRatePct: b.prevCount > 0 ? round2((b.promotedCount / b.prevCount) * 100) : null,
        promotedSample: b.promotedNames.slice(0, 6),
      }));

    // 昨日炸板次日反包/承接表现
    const zbNextPcts = [];
    let zbReboundZtCount = 0;
    for (const s of prevZbList) {
      if (todayZtSet.has(s.code)) zbReboundZtCount += 1;
      const q = quoteMap.get(s.code);
      if (Number.isFinite(q?.pct)) zbNextPcts.push(round2(q.pct));
    }

    const avg = (a) => (a.length ? round2(a.reduce((x, y) => x + y, 0) / a.length) : null);

    return {
      ok: true,
      prevTradeDate,
      targetDate,
      source: prevSource,
      observedAt,
      prevZtCount: prevZtList.length,
      promotedTotal,
      overallPromotionRatePct: prevZtList.length > 0 ? round2((promotedTotal / prevZtList.length) * 100) : null,
      ztNextDayAvgPct: avg(ztNextPcts),
      ztNextDayMedianPct: medianOf(ztNextPcts),
      ztNextDayWinRatePct: ztNextPcts.length ? round2((ztNextPcts.filter((x) => x > 0).length / ztNextPcts.length) * 100) : null,
      ladderPromotion,
      brokenHighBoards: brokenHighBoards.sort((a, b) => b.prevBoard - a.prevBoard).slice(0, 12),
      prevZbCount: prevZbList.length,
      zbReboundZtCount,
      zbNextDayAvgPct: avg(zbNextPcts),
      zbNextDayMedianPct: medianOf(zbNextPcts),
    };
  } catch (err) {
    return {
      ok: false,
      prevTradeDate,
      targetDate,
      observedAt,
      reason: `上期候选池晋级统计失败：${err.message}`,
    };
  }
}

module.exports = {
  fetchDR001,
  fetchPbcOmo,
  fetchStrictUSPriorClose,
  fetchMacroCalendar,
  fetchIndustryFlowsAndUpstream,
  fetchLhbSeatSummary,
  fetchMarketMargin,
  fetchMarketMarginHistory,
  fetchStockMargins,
  fetchExchangeEtfOfficialShares,
  fetchPrevPoolContinuation,
  parsePbcOmoNoticeText,
  normalizeDateStr,
  LHB_MULTI_DAY_RE,
  LHB_THREE_DAY_RE,
  LHB_PSEUDO_SEAT_RE,
  getLhbRowExplanation,
  isMultiDayLhbRow,
  isThreeDayLhbRow,
  isPseudoLhbSeat,
  checkLhbAmountAnomaly,
  buildDailyAmountMap,
  lookupDailyAmountYi,
  medianOf,
};
