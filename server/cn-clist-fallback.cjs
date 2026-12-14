'use strict';

/**
 * A 股全市场榜单 / 板块 / 成分股 / 广度 / 活跃 ETF 统一备用数据源（server/cn-clist-fallback.cjs）
 *
 * 当东方财富 push2.eastmoney.com/api/qt/clist/get 出现网络断连（UND_ERR_SOCKET / 限流 / 超时）时，
 * 自动降级至公开实时源：
 *  - 腾讯财经排行接口 proxy.finance.qq.com（A 股成交额/涨跌幅/量比排行、31 行业、800+ 概念、板块成分股、全 A 广度）
 *  - 新浪财经资金流向与 ETF 排行接口 vip.stock.finance.sina.com.cn（个股主力净流入/流出排行、全市场活跃 ETF 池）
 *  - 腾讯 qt.gtimg.cn 批量快照（补齐竞价开盘价/昨收价）
 *
 * 输出严格对齐东财 clist 字段结构（f12/f13/f14/f2/f3/f4/f5/f6/f7/f8/f10/f15/f16/f17/f18/f20/f21/f24/f62/f104/f105/f109/f128/f136/f140/f160/f184），
 * 绝不编造任何不存在的字段；无法获取的字段保持 null / '-'。
 */

const { verifyAndNormalizeCapYi, normalizeSingleCapYi } = require('./cn-market-cap-contract.cjs');
const { classifyCnCode } = require('./cn-board-rules.cjs');

const QQ_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://gu.qq.com/',
};

const SINA_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  Referer: 'https://finance.sina.com.cn/',
};

const QQ_STOCK_RANK_BASE = 'https://proxy.finance.qq.com/cgi/cgi-bin/rank/hs/getBoardRankList?_appver=11.17.0';
const QQ_BOARD_RANK_BASE = 'https://proxy.finance.qq.com/cgi/cgi-bin/rank/pt/getRank';
const SINA_MONEYFLOW_STOCK = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_bkzj_ssggzj';
const SINA_ETF_LIST = 'https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/Market_Center.getHQNodeDataSimple';

// EastMoney push2 clist 短期熔断器：发生断连后 60 秒内直接走备用源，避免并发接口反复阻塞超时
const EM_CLIST_COOLDOWN_MS = 60 * 1000;
let emClistFailedUntil = 0;

function isEmClistInCooldown() {
  return Date.now() < emClistFailedUntil;
}

function markEmClistFailed(cooldownMs = EM_CLIST_COOLDOWN_MS) {
  emClistFailedUntil = Date.now() + Math.max(5000, Number(cooldownMs) || EM_CLIST_COOLDOWN_MS);
}

function resetEmClistCooldown() {
  emClistFailedUntil = 0;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  const n = numOrNull(v);
  return n === null ? null : Number(n.toFixed(2));
}

function parseCnSymbol(rawCode) {
  const info = classifyCnCode(rawCode);
  if (info) {
    return { code: info.code, market: info.emMarket };
  }
  return { code: String(rawCode || '').trim(), market: 90 };
}

function parseZgb(zgbStr) {
  const m = String(zgbStr || '').match(/^(\d+)\s*\/\s*(\d+)$/);
  if (!m) return { up: 0, down: 0, total: 0 };
  const up = Number(m[1]) || 0;
  const total = Number(m[2]) || 0;
  return { up, down: Math.max(0, total - up), total };
}

function mapQqStockToEmRow(item) {
  if (!item || typeof item !== 'object') return null;
  const { code, market } = parseCnSymbol(item.code);
  if (!code) return null;
  const turnoverWan = numOrNull(item.turnover);
  const amountYuan = turnoverWan !== null ? Math.round(turnoverWan * 10000) : '-';
  const zljlrWan = numOrNull(item.zljlr);
  const mainNetYuan = zljlrWan !== null ? Math.round(zljlrWan * 10000) : '-';
  const mainNetPct =
    zljlrWan !== null && turnoverWan !== null && turnoverWan > 0 ? round2((zljlrWan / turnoverWan) * 100) : '-';
  const price = numOrNull(item.zxj);
  const secidRef = market === 1 || market === 0 ? `${market}.${code}` : code;
  const totalCapNorm = normalizeSingleCapYi(item.zsz, price, secidRef, 'tencent_qq_yi');
  const floatCapNorm = normalizeSingleCapYi(item.ltsz, price, secidRef, 'tencent_qq_yi', {
    isFloat: true,
    refTotalCapYi: totalCapNorm.capYi,
  });
  const zszYi = totalCapNorm.capYi;
  const ltszYi = floatCapNorm.capYi;
  return {
    f12: code,
    f13: market,
    f14: String(item.name || code).trim(),
    f2: price ?? '-',
    f3: numOrNull(item.zdf) ?? '-',
    f4: numOrNull(item.zd) ?? '-',
    f5: numOrNull(item.volume) ?? '-',
    f6: amountYuan,
    f7: numOrNull(item.zf) ?? '-',
    f8: numOrNull(item.hsl) ?? '-',
    f9: numOrNull(item.pe_ttm) ?? '-',
    f10: numOrNull(item.lb) ?? '-',
    f15: '-',
    f16: '-',
    f17: '-',
    f18: '-',
    f20: zszYi !== null ? Math.round(zszYi * 1e8) : '-',
    f21: ltszYi !== null ? Math.round(ltszYi * 1e8) : '-',
    f24: numOrNull(item.zdf_d60) ?? '-',
    f25: numOrNull(item.zdf_d20) ?? '-',
    f62: mainNetYuan,
    f100: '',
    f109: numOrNull(item.zdf_d5) ?? '-',
    f110: numOrNull(item.zdf_d20) ?? '-',
    f160: numOrNull(item.zdf_d10) ?? '-',
    f184: mainNetPct,
  };
}

function mapQqBoardToEmRow(item) {
  if (!item || typeof item !== 'object') return null;
  const code = String(item.code || '').trim();
  const name = String(item.name || '').trim();
  if (!code || !name) return null;
  const turnoverWan = numOrNull(item.turnover);
  const amountYuan = turnoverWan !== null ? Math.round(turnoverWan * 10000) : '-';
  const zljlrWan = numOrNull(item.zljlr);
  const mainNetYuan = zljlrWan !== null ? Math.round(zljlrWan * 10000) : '-';
  const mainNetPct =
    zljlrWan !== null && turnoverWan !== null && turnoverWan > 0 ? round2((zljlrWan / turnoverWan) * 100) : '-';
  const { up, down } = parseZgb(item.zgb);
  const lzg = item.lzg && typeof item.lzg === 'object' ? item.lzg : null;
  const lzgCode = lzg?.code ? parseCnSymbol(lzg.code).code : '';
  return {
    f12: code,
    f13: 90,
    f14: name,
    f2: numOrNull(item.zxj) ?? '-',
    f3: numOrNull(item.zdf) ?? '-',
    f4: numOrNull(item.zd) ?? '-',
    f5: numOrNull(item.volume) ?? '-',
    f6: amountYuan,
    f8: numOrNull(item.hsl) ?? '-',
    f10: numOrNull(item.lb) ?? '-',
    f24: numOrNull(item.zdf_d60) ?? '-',
    f25: numOrNull(item.zdf_d20) ?? '-',
    f62: mainNetYuan,
    f104: up,
    f105: down,
    f109: numOrNull(item.zdf_d5) ?? '-',
    f128: lzg ? String(lzg.name || '').trim() : '',
    f136: lzg && numOrNull(lzg.zdf) !== null ? round2(lzg.zdf) : '-',
    f140: lzgCode,
    f160: numOrNull(item.zdf_d10) ?? numOrNull(item.zdf_d5) ?? '-',
    f184: mainNetPct,
  };
}

function mapSinaMoneyFlowRowToEmRow(item) {
  if (!item || typeof item !== 'object') return null;
  const { code, market } = parseCnSymbol(item.symbol);
  if (!code) return null;
  const pct = numOrNull(item.changeratio);
  const r0Net = numOrNull(item.r0_net);
  const netAmt = numOrNull(item.netamount);
  const mainNet = r0Net !== null ? r0Net : netAmt;
  const r0Ratio = numOrNull(item.r0_ratio);
  const ratioAmt = numOrNull(item.ratioamount);
  const mainRatio = r0Ratio !== null ? r0Ratio : ratioAmt;
  const rawTurn = numOrNull(item.turnover);
  const turnPct = rawTurn !== null ? round2(rawTurn / 100) : '-';
  return {
    f12: code,
    f13: market,
    f14: String(item.name || code).trim(),
    f2: numOrNull(item.trade) ?? '-',
    f3: pct !== null ? round2(pct * 100) : '-',
    f4: '-',
    f5: '-',
    f6: numOrNull(item.amount) ?? '-',
    f7: '-',
    f8: turnPct,
    f10: '-',
    f62: mainNet !== null ? Math.round(mainNet) : '-',
    f184: mainRatio !== null ? round2(mainRatio * 100) : '-',
  };
}

async function fetchJsonSimple(url, headers, timeoutMs = 8000) {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

// 缓存腾讯板块目录，便于按板块名把东财 BKxxxx 代码映射到腾讯 pt01/pt02 代码
let cachedQqBoardDirectory = null;
let cachedQqBoardDirectoryAt = 0;

async function readQqBoardDirectory(type, pageSize, sort = 'turnover') {
  const byCode = new Map();
  let offset = 0;
  let total = null;
  let complete = false;
  while (true) {
    const url = new URL(QQ_BOARD_RANK_BASE);
    url.search = new URLSearchParams({ board_type: type, sort_type: sort, direct: 'down',
      offset: String(offset), count: String(pageSize) }).toString();
    const json = await fetchJsonSimple(url.toString(), QQ_HEADERS, 7500).catch(() => null);
    const rows = json?.data?.rank_list;
    if (!Array.isArray(rows)) break;
    const reported = json.data.total;
    if (reported != null && Number.isSafeInteger(Number(reported)) && Number(reported) >= 0) {
      total = Math.max(total ?? 0, Number(reported));
    }
    const previousSize = byCode.size;
    for (const raw of rows) {
      const row = mapQqBoardToEmRow(raw);
      if (row) byCode.set(row.f12, row);
    }
    if (total !== null && byCode.size >= total) { complete = true; break; }
    if (!rows.length) { complete = total === null; break; }
    if (byCode.size === previousSize) break;
    offset += rows.length;
  }
  return { rows: [...byCode.values()], total: total ?? byCode.size, complete };
}

async function getQqBoardDirectory(force = false) {
  if (!force && cachedQqBoardDirectory && Date.now() - cachedQqBoardDirectoryAt < 3 * 60 * 1000) {
    return cachedQqBoardDirectory;
  }
  const [hy, gnByAmount] = await Promise.all([readQqBoardDirectory('hy', 100), readQqBoardDirectory('gn', 200)]);
  const gn = gnByAmount.rows.length || gnByAmount.complete ? gnByAmount : await readQqBoardDirectory('gn', 200, 'priceRatio');
  const hyRows = hy.rows, gnRows = gn.rows;
  const byName = new Map();
  for (const [kind, rows] of [['industry', hyRows], ['concept', gnRows]]) {
    for (const row of rows) {
      const name = String(row.f14 || '').trim().toLowerCase();
      if (!name) continue;
      for (const key of [name, kind + ':' + name]) {
        byName.set(key, byName.has(key) && byName.get(key) !== row.f12 ? null : row.f12);
      }
    }
  }
  const dir = {
    hy: hyRows,
    hyTotal: hy.total,
    gn: gnRows,
    gnTotal: gn.total,
    complete: { industry: hy.complete, concept: gn.complete },
    byName,
  };
  if (hyRows.length > 0 || gnRows.length > 0) {
    cachedQqBoardDirectory = dir;
    cachedQqBoardDirectoryAt = Date.now();
  }
  return dir;
}

function sortEmRows(rows, fid, po = 1) {
  const desc = Number(po) !== 0;
  const key = fid || 'f6';
  return [...rows].sort((a, b) => {
    const va = numOrNull(a[key]);
    const vb = numOrNull(b[key]);
    if (va === null && vb === null) return 0;
    if (va === null) return 1;
    if (vb === null) return -1;
    return desc ? vb - va : va - vb;
  });
}

function mapFidToQqStockSort(fid) {
  if (fid === 'f3') return 'priceRatio';
  if (fid === 'f10') return 'volumeRatio';
  if (fid === 'f6') return 'turnover';
  if (fid === 'f8') return 'hsl';
  return 'turnover';
}

async function resolveQqBoardCodeFromName(boardName, kind) {
  const clean = String(boardName || '').trim().toLowerCase();
  if (!clean) return null;
  const dir = await getQqBoardDirectory(false);
  const complete = kind ? dir.complete[kind] : dir.complete.industry && dir.complete.concept;
  return complete ? dir.byName.get(kind ? kind + ':' + clean : clean) || null : null;
}

/**
 * 通用东财 clist 备用查询接口：
 * 支持：
 * - A 股全市场排行（m:0+t:6...）：f6 成交额 / f3 涨跌幅 / f10 量比 / f62 主力净流入流出
 * - 行业板块（m:90+t:2...）：全部 31 行业，按 f6/f3/f62 排序
 * - 概念板块（m:90+t:3...）：200+ 核心概念，按 f6/f3/f62 排序
 * - 板块成分股（b:pt... 或传入 boardNameHint 的 b:BK...）
 */
async function fetchClistFallback(fsExpr, fid = 'f6', po = 1, pz = 20, pn = 1, opts = {}) {
  const fs = String(fsExpr || '');
  const page = Math.max(1, Number(pn) || 1);
  const pageSize = Math.max(1, Math.min(200, Number(pz) || 20));
  const offset = (page - 1) * pageSize;
  const direct = Number(po) === 0 ? 'up' : 'down';

  // 1) 行业板块 m:90+t:2
  if (fs.includes('m:90+t:2')) {
    const dir = await getQqBoardDirectory(Boolean(opts.force));
    const sorted = sortEmRows(dir.hy, fid, po);
    return { total: dir.hyTotal || sorted.length, rows: sorted.slice(offset, offset + pageSize), source: 'tencent_qq' };
  }

  // 2) 概念板块 m:90+t:3
  if (fs.includes('m:90+t:3')) {
    const dir = await getQqBoardDirectory(Boolean(opts.force));
    const sorted = sortEmRows(dir.gn, fid, po);
    return { total: dir.gnTotal || sorted.length, rows: sorted.slice(offset, offset + pageSize), source: 'tencent_qq' };
  }

  // 3) 板块成分股 b:pt... 或 b:BK...
  const boardMatch = fs.match(/\bb:([A-Za-z0-9_]+)/);
  if (boardMatch && !fs.includes('MK0021')) {
    let qqBoardCode = boardMatch[1];
    if (!qqBoardCode.startsWith('pt')) {
      qqBoardCode = await resolveQqBoardCodeFromName(opts.boardNameHint || '', opts.boardKind);
    }
    if (!qqBoardCode) {
      return { total: 0, rows: [], source: 'tencent_qq', mappingStatus: 'unmapped' };
    }
    const sortType = mapFidToQqStockSort(fid);
    const url = `${QQ_STOCK_RANK_BASE}&board_code=${encodeURIComponent(qqBoardCode)}&sort_type=${sortType}&direct=${direct}&offset=${offset}&count=${pageSize}`;
    const json = await fetchJsonSimple(url, QQ_HEADERS, 8000);
    if (!Array.isArray(json?.data?.rank_list)) throw new Error('腾讯板块成分数据不可用');
    const rawList = json.data.rank_list.map(mapQqStockToEmRow).filter(Boolean);
    const { rows: verifiedList, capUnitAudit } = verifyAndNormalizeCapYi(rawList, 'tencent-qq-board-constituents', {
      writeEmYuanFields: true,
      missingEmToken: '-',
      sourceHint: 'eastmoney_yuan',
    });
    return { total: Number(json?.data?.total || verifiedList.length), rows: verifiedList, source: 'tencent_qq', resolvedBoardCode: qqBoardCode, mappingStatus: 'matched', capUnitAudit };
  }

  // 4) A 股个股主力净流入/流出排行榜（fid=f62）：走新浪财经资金流向排行
  if (fid === 'f62') {
    const asc = Number(po) === 0 ? 1 : 0;
    const url = `${SINA_MONEYFLOW_STOCK}?page=${page}&num=${pageSize}&sort=r0_net&asc=${asc}&bankuai=&shichang=`;
    const json = await fetchJsonSimple(url, SINA_HEADERS, 8500);
    const arr = Array.isArray(json) ? json : [];
    const rows = arr.map(mapSinaMoneyFlowRowToEmRow).filter(Boolean);
    return { total: rows.length, rows, source: 'sina_moneyflow' };
  }

  // 5) A 股全市场排行（成交额 f6 / 涨跌幅 f3 / 量比 f10）
  const sortType = mapFidToQqStockSort(fid);
  const url = `${QQ_STOCK_RANK_BASE}&board_code=aStock&sort_type=${sortType}&direct=${direct}&offset=${offset}&count=${pageSize}`;
  const json = await fetchJsonSimple(url, QQ_HEADERS, 8500);
  const rawList = (json?.data?.rank_list || []).map(mapQqStockToEmRow).filter(Boolean);
  const { rows: verifiedList, capUnitAudit } = verifyAndNormalizeCapYi(rawList, 'tencent-qq-astock-rank', {
    writeEmYuanFields: true,
    missingEmToken: '-',
    sourceHint: 'eastmoney_yuan',
  });
  return { total: Number(json?.data?.total || verifiedList.length), rows: verifiedList, source: 'tencent_qq', capUnitAudit };
}

const ALL_A_MIN_UNIQUE_ROWS = 4500;
const ALL_A_MIN_COVERAGE_RATIO = 0.95;

function sleepDelay(ms) {
  const wait = Math.max(0, Math.trunc(Number(ms) || 0));
  if (wait <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, wait));
}

/**
 * 全 A 实时涨跌分布强化采集（腾讯全 A aStock 分页，并发 8，零东财配额）：
 * - 对所有失败页统一执行 1 次定向补拉；
 * - 汇总去重后必须满足 failedPages === 0 && uniqueRows >= expectedTotal * 0.95 && uniqueRows >= 4500
 *   才标记 available: true 并传出 totalTradableCount，严禁局部失败拿首页前 200 当全市场分布。
 */
async function fetchAllABreadthRowsFallback(opts = {}) {
  const pageSize = Math.max(50, Math.min(200, Number(opts.pageSize) || 200));
  const retryDelayMs = Number.isFinite(Number(opts.retryDelayMs)) ? Math.max(0, Number(opts.retryDelayMs)) : 120;
  const fetchJson =
    typeof opts.fetchJsonImpl === 'function'
      ? opts.fetchJsonImpl
      : typeof opts.fetchFn === 'function'
      ? async (url, headers, timeoutMs) => {
          const res = await opts.fetchFn(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          return res.json();
        }
      : fetchJsonSimple;

  const buildUrl = (off, cnt) =>
    `${QQ_STOCK_RANK_BASE}&board_code=aStock&sort_type=priceRatio&direct=down&offset=${off}&count=${cnt}`;

  let firstJson = null;
  let firstList = [];
  let retriedPages = 0;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const json = await fetchJson(buildUrl(0, pageSize), QQ_HEADERS, 8000);
      const rawArr = Array.isArray(json?.data?.rank_list) ? json.data.rank_list : null;
      const mapped = rawArr ? rawArr.map(mapQqStockToEmRow).filter(Boolean) : [];
      if (mapped.length > 0) {
        firstJson = json;
        firstList = mapped;
        break;
      }
    } catch {
      // retry once below
    }
    if (attempt === 0) {
      retriedPages += 1;
      await sleepDelay(retryDelayMs);
    }
  }

  const expectedTotal = Number(firstJson?.data?.total || firstList.length || 0);
  if (!firstList.length || !(expectedTotal > 0)) {
    return {
      ok: false,
      available: false,
      complete: false,
      total: 0,
      expectedTotal: 0,
      uniqueRows: 0,
      totalTradableCount: null,
      totalPages: 0,
      failedPages: 1,
      retriedPages,
      rows: [],
      source: 'tencent_qq',
      capUnitAudit: null,
    };
  }

  const effectivePageSize = expectedTotal > firstList.length ? Math.max(50, firstList.length) : pageSize;
  const totalPages = Math.min(100, Math.ceil(expectedTotal / effectivePageSize));
  const offsets = [];
  for (let p = 1; p < totalPages; p++) offsets.push(p * effectivePageSize);

  const concurrency = Math.max(2, Math.min(10, Number(opts.concurrency) || 8));
  const chunks = new Array(offsets.length);
  const failedFlags = new Array(offsets.length).fill(false);

  const fetchOneOffset = async (i) => {
    const off = offsets[i];
    const isLastPage = i === offsets.length - 1;
    try {
      const j = await fetchJson(buildUrl(off, effectivePageSize), QQ_HEADERS, 7500);
      const rawArr = Array.isArray(j?.data?.rank_list) ? j.data.rank_list : null;
      if (!rawArr) {
        chunks[i] = [];
        failedFlags[i] = true;
        return;
      }
      const mapped = rawArr.map(mapQqStockToEmRow).filter(Boolean);
      const reportedTotal = Number(j?.data?.total);
      const isValidEmptyTail =
        isLastPage &&
        rawArr.length === 0 &&
        Number.isFinite(reportedTotal) &&
        reportedTotal > 0 &&
        reportedTotal <= off;
      if (mapped.length > 0 || isValidEmptyTail) {
        chunks[i] = mapped;
        failedFlags[i] = false;
      } else {
        chunks[i] = [];
        failedFlags[i] = true;
      }
    } catch {
      chunks[i] = [];
      failedFlags[i] = true;
    }
  };

  if (offsets.length > 0) {
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(concurrency, offsets.length) }, async () => {
        while (cursor < offsets.length) {
          const i = cursor++;
          await fetchOneOffset(i);
        }
      })
    );

    // 对首次抓取失败的分页执行 1 次定向补拉
    const failedIndices = [];
    for (let i = 0; i < failedFlags.length; i++) {
      if (failedFlags[i]) failedIndices.push(i);
    }
    if (failedIndices.length > 0) {
      retriedPages += failedIndices.length;
      await sleepDelay(retryDelayMs);
      let retryCursor = 0;
      const retryConcurrency = Math.min(4, failedIndices.length);
      await Promise.all(
        Array.from({ length: retryConcurrency }, async () => {
          while (retryCursor < failedIndices.length) {
            const targetIdx = failedIndices[retryCursor++];
            await fetchOneOffset(targetIdx);
          }
        })
      );
    }
  }

  const failedPages = failedFlags.filter(Boolean).length;
  const seen = new Set();
  const rows = [];
  for (const r of [...firstList, ...chunks.flat()]) {
    if (!r || !r.f12 || seen.has(r.f12)) continue;
    seen.add(r.f12);
    rows.push(r);
  }

  const verified = rows.length
    ? verifyAndNormalizeCapYi(rows, 'tencent-qq-all-a-breadth', {
        writeEmYuanFields: true,
        missingEmToken: '-',
        sourceHint: 'eastmoney_yuan',
      })
    : { rows: [], capUnitAudit: null };
  const verifiedRows = verified.rows;
  const uniqueRows = verifiedRows.length;
  const complete =
    failedPages === 0 &&
    expectedTotal > 0 &&
    uniqueRows >= expectedTotal * ALL_A_MIN_COVERAGE_RATIO &&
    uniqueRows >= ALL_A_MIN_UNIQUE_ROWS;

  return {
    ok: complete,
    available: complete,
    complete,
    total: expectedTotal,
    expectedTotal,
    uniqueRows,
    totalTradableCount: complete ? uniqueRows : null,
    totalPages,
    failedPages,
    retriedPages,
    rows: complete ? verifiedRows : [],
    source: 'tencent_qq',
    capUnitAudit: verified.capUnitAudit,
  };
}

/**
 * 全市场活跃 ETF 列表备用抓取（新浪 ETF 按成交额降序，返回东财格式 secid 数组，供腾讯 qt.gtimg.cn 批量取 IOPV 与份额）
 */
async function fetchActiveEtfSecidsFallback(limit = 160) {
  const want = Math.max(20, Math.min(240, Number(limit) || 160));
  const pageSize = 80;
  const pages = Math.ceil(want / pageSize);
  const secids = [];
  const seen = new Set();
  const results = await Promise.all(
    Array.from({ length: pages }, (_, idx) => {
      const url = `${SINA_ETF_LIST}?page=${idx + 1}&num=${pageSize}&sort=amount&asc=0&node=etf_hq_fund`;
      return fetchJsonSimple(url, SINA_HEADERS, 8000).catch(() => []);
    })
  );
  for (const arr of results) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      const { code, market } = parseCnSymbol(item?.symbol);
      if (!/^\d{6}$/.test(code) || seen.has(code)) continue;
      seen.add(code);
      secids.push(`${market}.${code}`);
      if (secids.length >= want) break;
    }
    if (secids.length >= want) break;
  }
  return secids;
}

module.exports = {
  isEmClistInCooldown,
  markEmClistFailed,
  resetEmClistCooldown,
  fetchClistFallback,
  fetchAllABreadthRowsFallback,
  fetchActiveEtfSecidsFallback,
  getQqBoardDirectory,
  resolveQqBoardCodeFromName,
  mapQqStockToEmRow,
  mapQqBoardToEmRow,
  mapSinaMoneyFlowRowToEmRow,
};
