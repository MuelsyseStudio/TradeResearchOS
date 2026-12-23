'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { gzip } = require('node:zlib');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { APP_ROOT, stateSubDir } = require('./app-paths.cjs');
const { loadQuantConfig, resolvePythonExecutable } = require('./quant-bridge.cjs');
const { fetchCnBatchQuotes } = require('./market-fetcher.cjs');
const { computePriceStrengthSeries, fetchIndexKlines, INDEX_CATALOG } = require('./market-temperature-engine.cjs');
const { equitySession, isMarketTradingDay } = require('./equity-session-calendar.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { classifyCnCode, toEmSecid } = require('./cn-board-rules.cjs');

const run = promisify(execFile);
const compress = promisify(gzip);
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const ASIA_OFFSET = 8 * 60 * MINUTE;
const INTRADAY_POOL_IDS = Object.freeze(['cn_all', 'sh', 'hs300', 'cyb', 'kc50', 'zz500', 'zz1000']);
const definitions = INDEX_CATALOG.CN.filter(x => INTRADAY_POOL_IDS.includes(x.id));
const round = x => Math.round((x + Number.EPSILON) * 100) / 100;
const positive = x => Number.isFinite(x) && x > 0;
const iso = ms => new Date(ms).toISOString();
const digest = data => crypto.createHash('sha256').update(data).digest('hex').slice(0, 24);

function clock(ms) {
  const local = new Date(ms + ASIA_OFFSET);
  const date = local.toISOString();
  const day = date.slice(0, 10);
  const hhmmss = date.slice(11, 19);
  const dayInfo = isMarketTradingDay({ market: 'CN', date: day });
  let phase = 'trading';
  if (dayInfo.status === 'unknown_calendar') phase = 'unknown_calendar';
  else if ([0, 6].includes(local.getUTCDay()) || !dayInfo.isTradingDay) phase = 'closed';
  else if (hhmmss < '09:30:00') phase = 'preopen';
  else if (hhmmss >= '15:00:00') phase = 'after_close';
  else if (hhmmss > '11:30:00' && hhmmss < '13:00:00') phase = 'lunch';
  return { day, phase, hhmmss, calendarStatus: dayInfo.status };
}

function parseQuoteTime(text) {
  const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(text || '');
  if (!m) return NaN;
  const stamp = Date.parse(m[1] + '-' + m[2] + '-' + m[3] + 'T' + m[4] + ':' + m[5] + ':' + m[6] + '+08:00');
  if (!Number.isFinite(stamp)) return NaN;
  const check = new Date(stamp + ASIA_OFFSET).toISOString().slice(0, 19).replace(/\D/g,'');
  return check === text ? stamp : NaN;
}

function quoteProblem(q, symbol, cutoff, session) {
  if (!q || q.tencentSymbol !== symbol || q.code !== symbol.slice(2)) return 'missing';
  const expectedId = toEmSecid(symbol) || (symbol.startsWith('sh') ? '1.' : '0.') + symbol.slice(2);
  if (q.secid !== expectedId) return 'missing';
  if (q.suspended) return 'suspended';
  const stamp = parseQuoteTime(q.quoteTime);
  const received = Date.parse(q.receivedAt);
  const closing = session.phase === 'after_close';
  if (!Number.isFinite(stamp) || !Number.isFinite(received) || stamp > cutoff || received > cutoff ||
      (!closing && cutoff - stamp > MINUTE) || cutoff - received > MINUTE) return 'expired';
  const source = clock(stamp);
  if (source.day !== session.day || source.hhmmss < '09:30:00' ||
      (closing && (source.hhmmss < '15:00:00' || source.hhmmss >= '15:05:00')) ||
      (source.hhmmss > '11:30:00' && source.hhmmss < '13:00:00') ||
      (session.hhmmss >= '13:00:00' && source.hhmmss < '13:00:00')) return 'outsideSession';
  return positive(q.price) && positive(q.preClose) && positive(q.open) ? null : 'invalidPrice';
}

function symbolFor(code) {
  const info = classifyCnCode(code);
  return info ? info.txCode : null;
}

function referenceConflict(q, stock) {
  return positive(q?.preClose) && positive(stock?.prevRaw) && Math.abs(q.preClose - stock.prevRaw) > 0.00501;
}

// Only names whose reference price disagrees with yesterday's raw close require a second source.
async function fetchReferenceQuotes(symbols, signal) {
  const out = {};
  for (let i = 0; i < symbols.length; i += 80) {
    const names = symbols.slice(i, i + 80);
    const res = await fetch('https://hq.sinajs.cn/list=' + names.join(','), {
      headers: {Referer:'https://finance.sina.com.cn/'}, signal,
    });
    if (!res.ok) continue;
    const body = new TextDecoder('gb18030').decode(await res.arrayBuffer());
    const receivedAt = iso(Date.now());
    for (const match of body.matchAll(/var hq_str_((?:sh|sz|bj)\d{6})="([^"]*)"/g)) {
      const cols = match[2].split(',');
      const quoteTime = (String(cols[30] || '') + String(cols[31] || '')).replace(/[-:]/g, '');
      if (names.includes(match[1]) && positive(Number(cols[2]))) {
        out[match[1]] = {preClose:Number(cols[2]), quoteTime, receivedAt, source:'sina'};
      }
    }
  }
  return out;
}

function defaultVersion() {
  const dir = loadQuantConfig().dataDir;
  const db = path.resolve(dir, 'duckdb', 'market.duckdb');
  const version = [db, db + '.wal'].map(file => {
    const s = fs.statSync(file, {throwIfNoEntry:false});
    return s ? s.size + '-' + s.mtimeMs : '-';
  });
  return [db, ...version].join('|');
}

function inspectLocalMarketDbReadiness(overrides = {}) {
  const getCfg = overrides.loadQuantConfig || loadQuantConfig;
  const resolvePy = overrides.resolvePythonExecutable || resolvePythonExecutable;
  let cfg;
  try {
    cfg = getCfg();
  } catch {
    return null;
  }
  const py = resolvePy(cfg?.pythonPath || null);
  if (!py?.found) {
    return {
      code: 'missing_python',
      reason: '尚未初始化本地量化环境：请先在「回测实验室」点击「初始化量化环境」，再在「量化数据管理」同步 A 股日线与成分股行情库',
    };
  }
  const dataDir = cfg?.dataDir;
  const dbPath = dataDir ? path.resolve(dataDir, 'duckdb', 'market.duckdb') : '';
  const stat = dbPath ? fs.statSync(dbPath, { throwIfNoEntry: false }) : null;
  if (!stat || !stat.isFile() || stat.size <= 0) {
    return {
      code: 'missing_database',
      reason: '尚未同步本地行情库：请先在「回测实验室 → 量化数据管理」下载并同步 A 股日线与指数成分股，完成后点击「刷新数据」',
    };
  }
  return null;
}

function formatBaselineReason(base) {
  const code = String(base?.reason || '').trim();
  if (code === 'missing_previous_bars') {
    return base?.previousDate
      ? `前一交易日（${base.previousDate}）A股日线未同步入库，请先在「回测实验室 → 量化数据管理」执行全A增量同步（missing_previous_bars）`
      : '前一交易日A股日线未同步入库，请先在「回测实验室 → 量化数据管理」执行全A增量同步（missing_previous_bars）';
  }
  if (code === 'missing_database') {
    return '尚未同步本地行情库：请先在「回测实验室」初始化量化环境，并在「量化数据管理」同步 A 股日线与指数成分股（missing_database）';
  }
  if (code === 'missing_rosters') {
    return '本地量化库缺少指数成分名册，请先在「回测实验室 → 量化数据管理」同步指数成分与 A 股日线（missing_rosters）';
  }
  return code || '无法准备当日基线';
}

async function fetchBaseline(day) {
  const cfg = loadQuantConfig();
  const python = resolvePythonExecutable(cfg.pythonPath || null);
  if (!python.found) throw new Error('量化 Python 不可用');
  const engine = path.join(APP_ROOT, 'quant_engine');
  const env = {...process.env, PYTHONPATH: engine, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1'};
  try {
    const { trySendWarmRequest } = require('./quant-worker-client.cjs');
    const warmFrame = await trySendWarmRequest(
      'intraday-temperature',
      { dataDir: cfg.dataDir, day },
      { executable: python.executable, cwd: engine, env, timeoutMs: 45000 }
    );
    if (warmFrame?.data && warmFrame.data.day === day) {
      return warmFrame.data;
    }
  } catch {
    // fall through to one-shot CLI
  }
  const {stdout} = await run(python.executable, ['-B','-m','quant_engine.core.intraday_temperature',
    '--data-dir', cfg.dataDir, '--day', day], {
    cwd: engine, windowsHide: true, timeout: 45000, maxBuffer: 12 * 1024 * 1024, env,
  });
  return JSON.parse(stdout);
}

function priceStrength(def, q, bars, base, cutoff, session) {
  const problem = quoteProblem(q, def.qqSymbols[0], cutoff, session);
  if (problem) return {p:null,indexAt:null,reason:session.phase === 'after_close'
    ? '缺少当日 15:00–15:05 之前的指数收盘报价' : '指数报价缺失或超出 60 秒窗口'};
  const prior = bars.filter(bar => bar.date < session.day && positive(bar.close));
  if (prior.length < 272 || prior.at(-1).date !== base.previousDate ||
      Math.abs(prior.at(-1).close - q.preClose) > 0.011) {
    return {p:null,indexAt:null,reason:'指数历史或昨收未对齐'};
  }
  const today = {date:session.day,close:q.price,open:q.open,high:q.high,low:q.low,amt:q.amountYuan};
  const score = computePriceStrengthSeries([...prior,today]).at(-1);
  return {p:score.pScore, price:q.price, indexAt:iso(parseQuoteTime(q.quoteTime))};
}

function emptyPool(status, reason) {
  return {status,reason,p:null,b:null,f:null,t:null,price:null,sourceStart:null,sourceEnd:null,
    indexAt:null,nBreadth:0,nFlow:0,members:0,amountCoverage:null,lastValid:null,previous:null};
}

function computePool(def, base, rows, index, history, references, previousQuotes, cutoff, minWeight) {
  const session = clock(cutoff);
  const roster = base.pools[def.id];
  if (!roster?.members?.length) return emptyPool('partial', '缺少可核验的当日成员名册');
  const {members, historyFlow} = roster;
  const expectedCount = Number.isFinite(roster.expectedCount) && roster.expectedCount > 0
    ? Math.max(members.length, Math.round(roster.expectedCount))
    : members.length;
  const data = emptyPool('partial', '');
  data.members = expectedCount;
  data.previous = roster.previous || null;
  if (data.previous?.date === base.previousDate && history.at(-1)?.date === base.previousDate &&
      history.length >= 273 && Number.isFinite(data.previous.b) && Number.isFinite(data.previous.f)) {
    const previousP = computePriceStrengthSeries(history).at(-1).pScore;
    data.previous = {...data.previous,p:previousP,t:round(.45*previousP + .35*data.previous.b + .2*data.previous.f)};
  }
  data.rosterDate = roster.rosterDate || null;
  const indexPrice = priceStrength(def,index,history,base,cutoff,session);
  Object.assign(data,indexPrice);
  let sum = 0, up = 0, above50 = 0, above200 = 0, knownWeight = 0, includedWeight = 0, weightMembers = 0;
  let oldest = Infinity, latest = -Infinity, missingUnknown = 0;
  const rejected = {};
  for (const code of members) {
    const symbol = symbolFor(code);
    const q = rows[symbol], stock = base.stocks[code];
    const weight = stock?.amount20;
    // A verified zero (e.g. 20 suspended sessions) is a known zero weight.
    const hasWeight = Number.isFinite(weight) && weight >= 0;
    if (hasWeight) {knownWeight += weight; weightMembers++;}
    let error = quoteProblem(q,symbol,cutoff,session);
    if (!error && (!positive(stock?.prevAdjusted) || !positive(stock?.prevRaw))) error = 'noPrevious';
    if (!error && referenceConflict(q,stock)) {
      const ref = references[symbol];
      const refMs = parseQuoteTime(ref?.quoteTime);
      const recMs = Date.parse(ref?.receivedAt);
      const freshRef = Number.isFinite(refMs) && refMs <= cutoff && (session.phase === 'after_close'
        ? clock(refMs).day === session.day && clock(refMs).hhmmss >= '15:00:00' && clock(refMs).hhmmss < '15:05:00'
        : cutoff-refMs <= MINUTE);
      if (!positive(ref?.preClose) || Math.abs(ref.preClose-q.preClose) > 0.00501 || !freshRef ||
          !Number.isFinite(recMs) || recMs > cutoff || cutoff-recMs > MINUTE) error = 'unverifiedReference';
    }
    const prior = previousQuotes[symbol];
    if (!error && prior && q.quoteTime < prior.quoteTime) error = 'regressedQuote';
    if (error) rejected[error] = (rejected[error] || 0) + 1;
    const regressedAmount = !error && prior && Number.isFinite(q.amountYuan) && q.amountYuan < prior.amountYuan;
    if (regressedAmount) rejected.regressedAmount = (rejected.regressedAmount || 0) + 1;
    const usableFlow = !error && positive(q.amountYuan) && !regressedAmount;
    if (!usableFlow && !hasWeight) missingUnknown++;
    if (error) continue;
    const usableBreadth = positive(stock.sum49) && positive(stock.sum199);
    if (!usableBreadth && !usableFlow) continue;
    const source = parseQuoteTime(q.quoteTime);
    oldest = Math.min(oldest,source); latest = Math.max(latest,source);
    const adjusted = stock.prevAdjusted * (q.price / q.preClose);
    if (usableBreadth) {
      data.nBreadth++;
      if (adjusted > (stock.sum49 + adjusted) / 50) above50++;
      if (adjusted > (stock.sum199 + adjusted) / 200) above200++;
    }
    if (!usableFlow) continue;
    data.nFlow++;
    sum += q.amountYuan;
    up += q.amountYuan * (q.price > q.preClose ? 1 : q.price === q.preClose ? 0.5 : 0);
    if (positive(weight)) includedWeight += weight;
  }
  data.rejected = rejected;
  data.sourceStart = Number.isFinite(oldest) ? iso(oldest) : null;
  data.sourceEnd = Number.isFinite(latest) ? iso(latest) : null;
  data.amountCoverage = knownWeight > 0 ? includedWeight / knownWeight : null;
  data.amountCoverageSource = '过去20日成交额权重代理';
  data.weightMembers = weightMembers;
  data.missingWithoutWeight = missingUnknown;
  data.amountThreshold = minWeight;
  data.flowAmountYuan = sum;
  data.rawFlow = sum > 0 ? 100 * up/sum : null;
  if (data.nBreadth / expectedCount >= 0.85) data.b = round(100*(0.6*above50+0.4*above200)/data.nBreadth);
  const flowHistoryOK = Array.isArray(historyFlow) && historyFlow.length === 4 &&
    historyFlow.every(x => Number.isFinite(x) && x >= 0 && x <= 100);
  const weightOK = data.amountCoverage !== null && data.amountCoverage >= minWeight &&
    weightMembers / members.length >= 0.85 && missingUnknown === 0;
  if (data.nFlow / expectedCount >= 0.85 && data.rawFlow !== null && flowHistoryOK && weightOK) {
    data.f = round((historyFlow.reduce((a,b)=>a+b,0) + data.rawFlow)/5);
  }
  const reasons = [];
  if (indexPrice.reason) reasons.push(indexPrice.reason);
  if (data.b === null) reasons.push('B 有效家数不足 85%');
  if (data.nFlow / expectedCount < 0.85) reasons.push('F 有效家数不足 85%');
  if (!flowHistoryOK) reasons.push('缺少前四个交易日的有效成交参与');
  if (!weightOK) reasons.push('过去20日成交额权重代理覆盖不足');
  if (missingUnknown) reasons.push(missingUnknown+' 只未入样证券缺少可核验的历史成交额权重');
  if (data.p !== null && data.b !== null && data.f !== null) {
    data.t = round(0.45*data.p+0.35*data.b+0.20*data.f);
    data.status = 'live';
  } else if (!data.nFlow && !data.indexAt) data.status = 'delayed';
  data.reason = reasons.join('；');
  return data;
}

const latestFile = (root,day) => path.join(root, day, 'latest.json');

async function writeEvidence(root, result, evidence) {
  const dir = path.join(root, result.day);
  fs.mkdirSync(dir, {recursive:true});
  if (evidence) {
    const baselinePath = path.join(dir, 'base-' + evidence.baseId + '.json.gz');
    if (!fs.existsSync(baselinePath)) {
      atomicWriteFileSync(baselinePath,await compress(evidence.frozen),null);
    }
    const {frozen,...roundData} = evidence;
    atomicWriteFileSync(path.join(dir,result.batchId + '.json.gz'),await compress(JSON.stringify(roundData)),null);
  }
  fs.appendFileSync(path.join(dir,'batches.jsonl'), JSON.stringify(result) + '\n','utf8');
}

function createIntradayTemperatureService(deps = {}) {
  const now = deps.now || Date.now;
  const sourceQuotes = deps.quotes || fetchCnBatchQuotes;
  const sourceRefs = deps.references || fetchReferenceQuotes;
  const sourceBase = deps.baseline || fetchBaseline;
  const versionOf = deps.version || defaultVersion;
  const sourceHistory = deps.history || (async def => {
    const snapshot = await fetchIndexKlines(def, 'day', 600);
    return snapshot.sourceSecid === def.secid ? snapshot : {bars:[]};
  });
  const directory = () => deps.directory || process.env.SRW_INTRADAY_TEMPERATURE_DIR || stateSubDir('intraday-temperature');
  const keepRawEvidence = Boolean(deps.directory || process.env.SRW_INTRADAY_TEMPERATURE_DIR);
  const amountSetting = Number(deps.minWeight ?? process.env.SRW_INTRADAY_AMOUNT_COVERAGE ?? 0.95);
  const minWeight = amountSetting > 0 && amountSetting <= 1 ? amountSetting : 0.95;
  let currentKey = null, active = null;

  function stateFor(day) {
    const root = path.resolve(directory());
    const key = root + '|' + day;
    if (currentKey !== key) {
      currentKey = key;
      let restored = {};
      try { restored = JSON.parse(fs.readFileSync(latestFile(root,day),'utf8')); } catch { /* first session */ }
      if (restored.result?.day !== day || Date.parse(restored.result.completedAt) > now()) restored = {};
      active = {root,day,flight:null,version:null,base:null,bars:{},
        lastStart:Date.parse(restored.result?.startedAt) || -Infinity,
        lastCloseStart:restored.lastCloseStart || -Infinity,
        result:restored.result || null,good:restored.good || {},prior:restored.prior || {}};
    }
    return active;
  }

  function response(s, t, running) {
    const session = clock(t);
    if (s.base?.isTradingDay === false) session.phase = 'closed';
    const result = s.result || {ok:true,day:s.day,batchId:null,completedAt:null,pools:{}};
    const readiness = deps.readiness
      ? deps.readiness()
      : (!deps.baseline ? inspectLocalMarketDbReadiness() : null);
    const pools = {};
    for (const def of definitions) {
      const latest = result.pools[def.id] || emptyPool('partial','正在准备当日数据');
      const good = s.good[def.id];
      let item = {
        ...latest,
        lastValid: good
          ? {
              t: good.t,
              p: good.p ?? null,
              b: good.b ?? null,
              f: good.f ?? null,
              at: good.asOf || good.indexAt,
              sourceStart: good.sourceStart,
              sourceEnd: good.sourceEnd,
              nBreadth: good.nBreadth ?? null,
              members: good.members ?? null,
              amountCoverage: good.amountCoverage ?? null,
            }
          : null,
      };
      if (readiness && !good) {
        item = {
          ...emptyPool('partial', readiness.reason),
          setupRequired: readiness.code,
          previous: latest.previous,
          lastValid: item.lastValid,
        };
      } else if (session.phase === 'lunch' || session.phase === 'after_close') {
        if (good) item = {...good, lastValid:item.lastValid};
        item.status = session.phase === 'lunch' ? 'lunch' : 'pending_close';
        item.reason = session.phase === 'lunch' ? '午间休市' :
          (good?.closingQuotes ? '闭市报价待正式日线核验' :
            good ? '显示末次盘中估算，等待正式收盘核验' : '当天暂无有效盘中估算，等待正式收盘核验');
      } else if (session.phase === 'unknown_calendar') {
        item = {
          ...emptyPool('partial', '交易日历未发布（unknown_calendar），已阻断盘中实时采集'),
          calendarStatus: 'unknown_calendar',
          previous: latest.previous,
        };
      } else if (session.phase === 'preopen' || session.phase === 'closed') {
        item = {...emptyPool('partial',session.phase === 'closed' ? '非交易日' : '尚未开盘'),previous:latest.previous};
      } else if (['live','partial'].includes(item.status) && result.completedAt &&
          (t-Date.parse(result.completedAt) > MINUTE || [item.indexAt,item.sourceEnd].filter(Boolean).some(stamp =>
          Date.parse(stamp) > t || t-Date.parse(stamp) > MINUTE))) {
        item = {...emptyPool('delayed','上一轮有效报价已过期'),previous:item.previous,lastValid:item.lastValid};
      }
      pools[def.id] = item;
    }
    return {
      ...result,
      phase: session.phase,
      collecting: running,
      ...(readiness ? { setupRequired: readiness.code, setupReason: readiness.reason, reason: readiness.reason } : {}),
      pools,
    };
  }

  async function prepare(s,initialVersion) {
    if (!s.base || s.version !== initialVersion) {
      const base = await sourceBase(s.day);
      if (base.day !== s.day || (!base.ok && base.isTradingDay !== false)) throw new Error(formatBaselineReason(base));
      s.base = base; s.version = initialVersion; s.bars = {}; s.historySources = {}; s.frozen = null;
    }
    if (!s.base.isTradingDay) return;
    await Promise.all(definitions.map(async def => {
      if (s.bars[def.id]?.length || !s.base.pools[def.id]) return;
      try {
        const result = await sourceHistory(def, s.day);
        const raw = Array.isArray(result) ? result : result.bars;
        const byDate = new Map();
        for (const bar of raw || []) {
          const date = String(bar.date || '').slice(0,10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date < s.day && positive(bar.close)) byDate.set(date,{date,close:bar.close});
        }
        const hist = [...byDate.values()].sort((a,b)=>a.date.localeCompare(b.date));
        if (hist.length >= 272 && hist.at(-1).date === s.base.previousDate) {
          s.bars[def.id] = hist;
          s.historySources[def.id] = {method:deps.history ? 'provided' : 'fetchIndexKlines',secid:result.sourceSecid || def.secid,
            fetchedAt:result.barFetchedAt || null, firstDate:hist[0].date,lastDate:hist.at(-1).date,count:hist.length};
          s.frozen = null;
        }
      } catch { /* A missing index series affects only this pool. */ }
    }));
    if (!s.frozen) {
      s.frozen = JSON.stringify({baseline:s.base,indexHistories:s.bars,indexHistorySources:s.historySources});
      s.baseId = digest(s.frozen);
    }
  }

  async function collect(s, start) {
    const initVersion = versionOf();
    await prepare(s, initVersion);
    const base = s.base;
    if (base.isTradingDay === false || !['trading','after_close'].includes(clock(now()).phase)) return;
    const activeDefs = definitions.filter(def => base.pools[def.id]?.members?.length);
    const indexDefs = activeDefs.length ? activeDefs : definitions;
    const members = [...new Set(Object.values(base.pools).flatMap(pool=>pool.members))];
    const symbols = members.map(symbolFor).filter(Boolean);
    const options = {batchSize:80,concurrency:6,timeoutMs:2800,signal:AbortSignal.timeout(18000)};
    const [equities,indexQuotes] = await Promise.allSettled([
      sourceQuotes(symbols,options), sourceQuotes(indexDefs.map(def=>def.qqSymbols[0]),options),
    ]);
    const rows = {};
    const indices = {};
    function select(q) {
      const {secid,code,tencentSymbol,price,open,high,low,preClose,amountYuan,suspended,quoteTime,receivedAt} = q;
      return {secid,code,tencentSymbol,price,open,high,low,preClose,amountYuan,suspended,quoteTime,receivedAt};
    }
    if (equities.status === 'fulfilled') for (const q of equities.value.values()) rows[q.tencentSymbol] = select(q);
    if (indexQuotes.status === 'fulfilled') for (const q of indexQuotes.value.values()) indices[q.tencentSymbol] = select(q);
    const unusual = members.map(code => [symbolFor(code),base.stocks[code]])
      .filter(([name,stock])=>referenceConflict(rows[name],stock)).map(([name])=>name);
    let refs = {};
    if (unusual.length) {
      try {refs = await sourceRefs(unusual,AbortSignal.timeout(2200));} catch { /* Exclude each unverified reference. */ }
    }
    const cutoff = now();
    const session = clock(cutoff);
    if (s !== active || session.day !== s.day || (session.phase !== 'trading' &&
        !(session.phase === 'after_close' && session.hhmmss < '15:06:00') &&
        !(session.phase === 'lunch' && session.hhmmss < '11:31:00'))) return;
    if (versionOf() !== initVersion) throw new Error('行情基线已修订，本轮取消');
    const pools = {};
    for (const def of definitions) {
      pools[def.id] = computePool(def,base,rows,indices[def.qqSymbols[0]],s.bars[def.id] || [],refs,s.prior,cutoff,minWeight);
      pools[def.id].asOf = iso(cutoff);
      pools[def.id].observedPhase = session.phase;
      pools[def.id].closingQuotes = Boolean(pools[def.id].status === 'live' && session.phase === 'after_close' &&
        pools[def.id].sourceStart && pools[def.id].indexAt &&
        clock(Date.parse(pools[def.id].sourceStart)).hhmmss >= '15:00:00' &&
        clock(Date.parse(pools[def.id].indexAt)).hhmmss >= '15:00:00');
    }
    const batchId = 'round-' + cutoff + '-' + crypto.randomUUID().slice(0,8);
    const result = {ok:true,day:s.day,phase:session.phase,batchId,startedAt:iso(start),completedAt:iso(cutoff),
      elapsedMs:cutoff-start,baseId:s.baseId,previousDate:base.previousDate,pools};
    // Save all inputs used to accept/reject a quote, including monotonicity evidence for any rejected row.
    const regressed = {};
    for (const [sym,q] of Object.entries(rows)) {
      const prior = s.prior[sym];
      if (prior && (q.quoteTime < prior.quoteTime || (Number.isFinite(q.amountYuan) && q.amountYuan < prior.amountYuan))) regressed[sym] = prior;
    }
    const evidence = {baseId:s.baseId,frozen:s.frozen,cutoff:iso(cutoff),source:'Tencent',amountUnit:'CNY',
      minWeight,rows,indices,references:refs,regressed};
    await writeEvidence(s.root,result,keepRawEvidence ? evidence : null);
    for (const def of definitions) if (pools[def.id].status === 'live') s.good[def.id] = pools[def.id];
    for (const [sym,q] of Object.entries(rows)) {
      if (!regressed[sym] && positive(q.amountYuan) && !quoteProblem(q,sym,cutoff,session)) {
        s.prior[sym] = {quoteTime:q.quoteTime,amountYuan:q.amountYuan};
      }
    }
    s.result = result;
    atomicWriteFileSync(latestFile(s.root,s.day),JSON.stringify({result,good:s.good,prior:s.prior,lastCloseStart:s.lastCloseStart}));
  }

  function get({wait = false} = {}) {
    const t = now(), session = clock(t), s = stateFor(session.day);
    const activeDefs = s.base?.pools
      ? definitions.filter(def => s.base.pools[def.id]?.members?.length)
      : definitions;
    const allClosed = activeDefs.length > 0 && activeDefs.every(def => s.good[def.id]?.closingQuotes);
    const close = session.phase === 'after_close' && session.hhmmss < '15:06:00' && t-s.lastCloseStart >= MINUTE && !allClosed;
    const trade = session.phase === 'trading' && t-s.lastStart >= MINUTE;
    const preopen = session.phase === 'preopen' && !s.base && t-s.lastStart >= MINUTE;
    if ((close || trade || preopen) && !s.flight && s.base?.isTradingDay !== false) {
      s.lastStart = t;
      if (close) s.lastCloseStart = t;
      s.flight = collect(s,t).catch(async err => {
        if (s !== active || clock(now()).day !== s.day) return;
        const reason = String(err.message || '本轮未取得行情').slice(0,240);
        const completedAt = iso(now());
        const pools = Object.fromEntries(definitions.map(def => [def.id, {
          ...emptyPool('delayed',reason),previous:s.base?.pools?.[def.id]?.previous || null,
        }]));
        s.result = {ok:true,day:s.day,batchId:'failed-'+crypto.randomUUID(),startedAt:iso(t),completedAt,pools,reason};
        await writeEvidence(s.root,s.result,null).catch(()=>{});
      }).finally(()=>{s.flight = null;});
    }
    if (wait && s.flight) return s.flight.then(()=>get());
    return response(s,t,Boolean(s.flight));
  }
  return {get};
}

let service;
function getIntradayTemperature(options) {
  service ||= createIntradayTemperatureService();
  return service.get(options);
}
function preheatIntradayTemperature() {
  const readiness = inspectLocalMarketDbReadiness();
  if (readiness) return { ok: false, skipped: readiness.code };
  const session = clock(Date.now());
  if (!['preopen', 'trading', 'lunch'].includes(session.phase)) {
    return { ok: true, skipped: session.phase };
  }
  const snap = getIntradayTemperature({ wait: false });
  return { ok: true, phase: session.phase, collecting: Boolean(snap?.collecting) };
}
module.exports = {getIntradayTemperature,preheatIntradayTemperature,createIntradayTemperatureService,computePool,parseQuoteTime,clock,symbolFor,INTRADAY_POOL_IDS,inspectLocalMarketDbReadiness,formatBaselineReason};
