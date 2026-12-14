'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { resolveStateDirNoCreate } = require('./app-paths.cjs');
const bridge = require('./quant-phase2-bridge.cjs');
const {normalizeScreenerRuleSpec} = require('./quant-screener-spec.cjs');

function hunterSymbol(row, market) {
  if (market === 'US') return String(row.code).toUpperCase().replace(/\.US$/,'') + '.US';
  const code = String(row.code);
  return code + (row.secid?.startsWith('1.') ? '.SH' : /^(?:[48]|92)/.test(code) ? '.BJ' : '.SZ');
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeCnCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  return s
    .replace(/^(?:0|1|105|106|107|116)\./, '')
    .replace(/^(?:SH|SZ|BJ)(?=\d{6}$)/, '')
    .replace(/\.(?:SH|SZ|BJ|US|HK|O|N)$/i, '');
}

function normalizeThreeChannelSymbol(row) {
  if (row.symbol && /^\d{6}\.(?:SH|SZ|BJ)$/i.test(String(row.symbol).trim())) {
    return String(row.symbol).trim().toUpperCase();
  }
  const code = normalizeCnCode(row.code || row.symbol || row.secid);
  if (!code) return '';
  if (String(row.secid || '').startsWith('1.') || code.startsWith('6') || code.startsWith('5')) {
    return `${code}.SH`;
  }
  if (/^(?:[48]|92)/.test(code)) return `${code}.BJ`;
  return `${code}.SZ`;
}

function normalizeThreeChannelChannel(raw, fallback = 'launch') {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'ambush' || s === 'channel2' || s === 'ch2' || s.includes('蓄势')) return 'ambush';
  if (s === 'independent' || s === 'indep' || s === 'channel3' || s === 'ch3' || s.includes('独立')) {
    return 'independent';
  }
  if (s === 'launch' || s === 'channel1' || s === 'ch1' || s === 'core' || s.includes('启动')) {
    return 'launch';
  }
  return fallback;
}

function normalizeVetoReasons(row) {
  const raw = row.vetoReasons ?? row.vetos ?? row.rejectReasons ?? row.excludedReasons;
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) {
        if (!out.includes(item.trim())) out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const key = String(item.code || item.reason || item.rule || item.id || '').trim();
        if (key && !out.includes(key)) out.push(key);
      }
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    out.push(raw.trim());
  }
  return out;
}

function normalizeThreeChannelTier(row, channel, vetoReasons, forceReject) {
  const raw = String(row.tier || row.grade || row.bucket || '').trim().toLowerCase();
  if (forceReject || row.vetoed === true || row.eliminated === true || vetoReasons.length > 0) {
    return { tier: 'reject', rawTier: raw || (row.eliminated ? 'eliminated' : 'reject') };
  }
  if (raw === 'reject' || raw === 'rejected' || raw === 'eliminated' || raw === 'veto' || raw === 'avoid') {
    return { tier: 'reject', rawTier: raw };
  }
  if (raw === 'core' || raw === 'launch' || raw === 'mainline') {
    return { tier: 'core', rawTier: raw };
  }
  if (raw === 'independent' || raw === 'indep' || raw === 'confirmed') {
    return { tier: 'independent', rawTier: raw };
  }
  if (raw === 'ambush' || raw === 'coil' || raw === 'latent') {
    return { tier: 'ambush', rawTier: raw };
  }
  if (raw === 'watch' || raw === 'independent_watch' || raw === 'observe') {
    return { tier: 'watch', rawTier: raw };
  }
  if (channel === 'ambush') return { tier: 'ambush', rawTier: 'ambush' };
  if (channel === 'independent') {
    return row.catalystStatus === 'confirmed'
      ? { tier: 'independent', rawTier: 'independent' }
      : { tier: 'watch', rawTier: 'independent_watch' };
  }
  return { tier: 'core', rawTier: 'core' };
}

function normalizeOverridesIndex(rawOverrides) {
  const byCode = new Map();
  if (!rawOverrides) return byCode;
  // Unwrap loadCatalystOverrides() envelope `{ ok, date, items: [...], byCode: {...} }`
  let source = rawOverrides;
  if (!Array.isArray(source) && typeof source === 'object') {
    if (Array.isArray(source.items)) {
      source = source.items;
    } else if (source.byCode && typeof source.byCode === 'object') {
      source = source.byCode;
    }
  }
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== 'object') continue;
      const code = normalizeCnCode(item.code || item.symbol || item.secid);
      if (code) byCode.set(code, { ...item, code });
    }
  } else if (typeof source === 'object') {
    for (const [k, v] of Object.entries(source)) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
      const code = normalizeCnCode(v.code || k);
      if (code) byCode.set(code, { ...v, code });
    }
  }
  return byCode;
}

function collectList(val) {
  if (Array.isArray(val)) return val;
  if (val && typeof val === 'object') {
    if (Array.isArray(val.items)) return val.items;
    if (Array.isArray(val.all)) return val.all;
    if (Array.isArray(val.candidates)) return val.candidates;
    if (Array.isArray(val.rows)) return val.rows;
    if (Array.isArray(val.list)) return val.list;
    const buckets = [
      ...(Array.isArray(val.core) ? val.core : []),
      ...(Array.isArray(val.confirmed) ? val.confirmed : []),
      ...(Array.isArray(val.watch) ? val.watch : []),
    ];
    if (buckets.length) return buckets;
  }
  return [];
}

/**
 * 将三通道扫描结果（含 core/independent/ambush/watch/eliminated/reject 与催化放行覆写）
 * 转换为 frozen_ranking_ledger.py 不可变成员列表。
 */
function buildThreeChannelFrozenMembers(scanPayload, options = {}) {
  const scan = scanPayload && typeof scanPayload === 'object' ? scanPayload : {};
  const signalDate = options.signalDate || scan.asOfDate || null;
  const overridesMap = normalizeOverridesIndex(options.catalystOverrides ?? scan.catalystOverrides);
  const bySymbol = new Map();

  const tierPriority = (tier) => {
    if (tier === 'reject') return 0;
    if (tier === 'core') return 5;
    if (tier === 'independent') return 4;
    if (tier === 'ambush') return 3;
    return 1;
  };

  const ingest = (raw, defaultChannel, forceReject = false) => {
    if (!raw || typeof raw !== 'object') return;
    const symbol = normalizeThreeChannelSymbol(raw);
    if (!symbol) return;
    const code = normalizeCnCode(raw.code || symbol);
    const channel = normalizeThreeChannelChannel(raw.channel || raw.channelId || raw.pool, defaultChannel);
    const vetoReasons = normalizeVetoReasons(raw);
    if (forceReject && vetoReasons.length === 0) vetoReasons.push('rule_veto');
    const { tier, rawTier } = normalizeThreeChannelTier(raw, channel, vetoReasons, forceReject);
    const price = finiteOrNull(raw.close ?? raw.price ?? raw.lastPrice);
    const validPrice = price !== null && price > 0 ? price : null;
    const preClose = finiteOrNull(raw.preClose ?? raw.prevClose);
    const rawAmount = finiteOrNull(raw.amount);
    const amountYi = finiteOrNull(raw.amountYi);
    const amount = rawAmount !== null ? rawAmount : amountYi !== null ? amountYi * 1e8 : null;
    const score = finiteOrNull(raw.compositeScore ?? raw.totalScore ?? raw.score ?? raw.finalScore);
    const scoreA = finiteOrNull(raw.scoreA ?? raw.scores?.A ?? raw.scores?.a);
    const scoreB = finiteOrNull(raw.scoreB ?? raw.scores?.B ?? raw.scores?.b);
    const scoreC = finiteOrNull(raw.scoreC ?? raw.scores?.C ?? raw.scores?.c);
    const anchors = raw.tradeAnchors || raw.anchors || null;
    const entryAnchor = finiteOrNull(
      raw.entryAnchor ?? anchors?.recommendedPullbackEntry ?? anchors?.platformUpper ?? validPrice
    );
    const defenseAnchor = finiteOrNull(
      raw.defenseAnchor ?? anchors?.recommendedDefense ?? anchors?.ma20 ?? anchors?.surgeDayLow
    );
    const override = raw.catalystOverride || overridesMap.get(code) || null;
    const catalystStatus = raw.catalystStatus
      ? String(raw.catalystStatus)
      : override
      ? 'confirmed'
      : channel === 'independent'
      ? 'rumor_pending'
      : null;
    const themes = Array.isArray(raw.themes)
      ? raw.themes.map((t) => String(t).trim()).filter(Boolean)
      : raw.theme || raw.mainTheme || raw.sector || raw.industry
      ? [String(raw.theme || raw.mainTheme || raw.sector || raw.industry).trim()]
      : [];

    const member = {
      symbol,
      code,
      name: String(raw.name || code || symbol).trim(),
      isMember: true,
      hasValidPrice: validPrice !== null,
      closePriceBasis: validPrice !== null ? 'raw' : null,
      priceDate: validPrice !== null ? signalDate : null,
      isEligible: false,
      compositeScore: score,
      fullPoolRank: null,
      excludedReasons: [...new Set([...vetoReasons, ...(validPrice === null ? ['missing_price'] : [])])],
      missingFields: validPrice === null ? ['close'] : [],
      close: validPrice,
      preClose: preClose !== null && preClose > 0 ? preClose : null,
      amount,
      factorScores: {
        ...(raw.factorScores && typeof raw.factorScores === 'object' ? raw.factorScores : {}),
        ...(scoreA !== null ? { scoreA } : {}),
        ...(scoreB !== null ? { scoreB } : {}),
        ...(scoreC !== null ? { scoreC } : {}),
      },
      channel,
      tier,
      rawTier,
      vetoReasons,
      catalystStatus,
      catalystOverride: override,
      theme: themes[0] || null,
      themes,
      entryAnchor,
      defenseAnchor,
      triggerCondition: raw.triggerCondition || null,
    };

    const prev = bySymbol.get(symbol);
    if (!prev) {
      bySymbol.set(symbol, member);
      return;
    }
    if (member.tier === 'reject' && prev.tier !== 'reject') {
      const mergedVetos = [...new Set([...prev.vetoReasons, ...member.vetoReasons])];
      bySymbol.set(symbol, {
        ...prev,
        ...member,
        compositeScore: member.compositeScore ?? prev.compositeScore,
        close: member.close ?? prev.close,
        hasValidPrice: member.hasValidPrice || prev.hasValidPrice,
        closePriceBasis: member.closePriceBasis || prev.closePriceBasis,
        priceDate: member.priceDate || prev.priceDate,
        vetoReasons: mergedVetos,
        excludedReasons: [...new Set([...mergedVetos, ...((member.close ?? prev.close) === null ? ['missing_price'] : [])])],
        missingFields: (member.close ?? prev.close) === null ? ['close'] : [],
      });
    } else if (prev.tier !== 'reject' && tierPriority(member.tier) > tierPriority(prev.tier)) {
      bySymbol.set(symbol, {
        ...prev,
        ...member,
        catalystOverride: member.catalystOverride || prev.catalystOverride,
      });
    }
  };

  const channelsObj = scan.channels && typeof scan.channels === 'object' ? scan.channels : null;
  if (channelsObj) {
    for (const r of collectList(channelsObj.launch)) ingest(r, 'launch', false);
    for (const r of collectList(channelsObj.ambush)) ingest(r, 'ambush', false);
    for (const r of collectList(channelsObj.independent)) ingest(r, 'independent', false);
    for (const r of [...(channelsObj.launch?.rejected || []), ...(channelsObj.launch?.reject || [])]) ingest(r, 'launch', true);
    for (const r of [...(channelsObj.ambush?.rejected || []), ...(channelsObj.ambush?.reject || [])]) ingest(r, 'ambush', true);
    for (const r of [...(channelsObj.independent?.rejected || []), ...(channelsObj.independent?.reject || [])]) ingest(r, 'independent', true);
  }

  for (const r of collectList(scan.launchPool || scan.launch || scan.corePool)) ingest(r, 'launch', false);
  for (const r of collectList(scan.ambushPool || scan.ambush)) ingest(r, 'ambush', false);
  for (const r of collectList(scan.independentPool || scan.independent)) ingest(r, 'independent', false);
  for (const r of collectList(scan.watchList || scan.independentWatch)) {
    ingest({ tier: 'watch', ...r }, normalizeThreeChannelChannel(r?.channel || r?.pool, 'launch'), false);
  }
  for (const r of collectList(scan.allEvaluated || scan.candidates || scan.items || scan.members)) {
    ingest(r, normalizeThreeChannelChannel(r?.channel || r?.pool, 'launch'), false);
  }
  for (const r of collectList(scan.avoidList || scan.rejected || scan.eliminated || scan.rejectPool)) {
    ingest(r, normalizeThreeChannelChannel(r?.channel || r?.pool, 'launch'), true);
  }

  return [...bySymbol.values()];
}

function buildEmptyVetoAuditSummary(body = {}) {
  const rawLayer = body.sourceLayer;
  if (rawLayer !== null && rawLayer !== undefined && rawLayer !== 'live_frozen' && rawLayer !== 'rebuilt') {
    throw Object.assign(new Error('Invalid sourceLayer'), { code: 'LEDGER_ERROR', statusCode: 400 });
  }
  const sourceLayer = rawLayer || 'all';
  const universeId = body.universeId || 'three_channel_CN';
  const limitBatches = Math.max(1, Number(body.limitBatches) || 20);
  const supportedHorizons = [1, 3, 5, 10, 20];
  const targetHorizons = Array.isArray(body.horizons) && body.horizons.length
    ? [...new Set(body.horizons.map((h) => Number(h)).filter((h) => Number.isInteger(h) && h >= 1))].sort((a, b) => a - b)
    : [...supportedHorizons];
  const emptyTier = () => ({
    n: 0,
    totalMembers: 0,
    winCount: 0,
    winRatePct: null,
    meanReturnPct: null,
    medianReturnPct: null,
    p20Pct: null,
    p80Pct: null,
  });
  const makeTierBreakdown = () => ({
    core: emptyTier(),
    independent: emptyTier(),
    ambush: emptyTier(),
    watch: emptyTier(),
    reject: emptyTier(),
  });
  const makeResultingGuard = () => ({
    minSamplesPerTier: 20,
    minTradeDays: 5,
    observedTradeDays: 0,
    coreSamples: 0,
    rejectSamples: 0,
    insufficientTiers: ['core', 'reject'],
    coreVsRejectSufficient: false,
    smallSample: true,
    warning:
      '样本不足（有效交易日 0/5 天，Core=0/20，REJECT=0/20），受 Resulting 防护约束，仅作复核线索，禁止据此修改过滤规则。',
  });
  const byHorizon = {};
  for (const h of targetHorizons) {
    byHorizon[String(h)] = {
      horizonDays: h,
      maturedBatchCount: 0,
      observedTradeDays: 0,
      tierBreakdown: makeTierBreakdown(),
      vetoRuleAudit: {},
      resultingGuard: makeResultingGuard(),
    };
  }
  const primaryHorizon = byHorizon['5'] ? 5 : (targetHorizons[0] || 5);
  const primary = byHorizon[String(primaryHorizon)] || {
    horizonDays: primaryHorizon,
    maturedBatchCount: 0,
    observedTradeDays: 0,
    tierBreakdown: makeTierBreakdown(),
    vetoRuleAudit: {},
    resultingGuard: makeResultingGuard(),
  };
  return {
    ok: true,
    sourceLayer,
    universeId,
    limitBatches,
    supportedHorizons,
    batchCount: 0,
    maturedBatchCount: 0,
    distinctSignalDays: 0,
    primaryHorizon,
    tierBreakdown: primary.tierBreakdown,
    vetoRuleAudit: primary.vetoRuleAudit,
    resultingGuard: primary.resultingGuard,
    byHorizon,
    horizons: targetHorizons.map((h) => byHorizon[String(h)]),
    batches: [],
  };
}

function invokeLedgerModule(operation, body, options = {}) {
  if (typeof options.invokeLedger === 'function') {
    return options.invokeLedger(operation, body, options);
  }
  const { resolvePythonExecutable, getDataDirReadOnly } = require('./quant-bridge.cjs');
  const dataDir = getDataDirReadOnly(options.dataDir);
  const stateDir =
    options.stateDir ||
    (process.env.SRW_STATE_DIR ? path.resolve(process.env.SRW_STATE_DIR) : null) ||
    resolveStateDirNoCreate() ||
    dataDir;
  const ledgerSqlitePath = path.join(stateDir, 'frozen_ranking_ledger', 'rankings.sqlite');
  if (operation === 'veto-audit' && !fs.existsSync(ledgerSqlitePath)) {
    try {
      return Promise.resolve(buildEmptyVetoAuditSummary(body));
    } catch (err) {
      return Promise.reject(err);
    }
  }
  const executable = resolvePythonExecutable(options.pythonBin || process.env.SRW_PYTHON_BIN || null);
  if (!executable.found) throw new Error(executable.reason);
  const args = [
    '-m',
    'quant_engine.core.frozen_ranking_ledger',
    operation,
    '--data-dir',
    dataDir,
    '--state-dir',
    stateDir,
  ];
  const input = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const child = execFile(
      executable.executable,
      args,
      {
        cwd: path.resolve(__dirname, '../quant_engine'),
        windowsHide: true,
        timeout: options.timeoutMs || 180000,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: {
          ...process.env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
        },
      },
      (error, stdout, stderr) => {
        let result;
        try {
          result = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1));
        } catch {
          // stderr fallback
        }
        if (error || !result?.ok) {
          const message = result?.error || result?.msg || String(stderr || '').trim() || error?.message || '冻结台账量化进程未返回结果';
          const unknownCalendar = message === 'LIVE_FREEZE_UNKNOWN_CALENDAR';
          const detail = unknownCalendar
            ? '该市场当年的交易日历尚未核验，仅可使用事后重建（rebuilt）。'
            : message;
          reject(
            Object.assign(new Error(detail), {
              code: unknownCalendar ? message : result?.code || (message.includes('IMMUTABLE') ? 'LIVE_FROZEN_IMMUTABLE' : 'LEDGER_ERROR'),
              statusCode: result?.statusCode || (message.includes('IMMUTABLE') || message.includes('EXISTS') ? 409 : 400),
            })
          );
        } else {
          resolve(result);
        }
      }
    );
    child.stdin.on('error', (err) => {
      if (err.code !== 'EPIPE') reject(err);
    });
    child.stdin.end(input);
  });
}

async function freezeRankingLedger(body, options = {}) {
  if (body.hunterMembers) throw new Error('猎手成分由服务端生成');
  if (!body.hunterRule) {
    const rules = normalizeScreenerRuleSpec({...body.screener, ...body.portfolio, ...body});
    return bridge.freezeRankingLedger({...body, ...rules}, options);
  }
  const {screenPool, todayInMarketTz} = require('./market-hunter-engine.cjs');
  const rule = body.hunterRule;
  const market = rule.market || 'CN';
  const targetDate = body.signalDate || todayInMarketTz(market, options.now);
  if (market === 'US') {
    const denied = require('./entitlement-guard.cjs').checkFeatureEntitlement('cross_market_hunter');
    if (denied) throw Object.assign(new Error(denied.message),{statusCode:402});
  }
  async function screen(criteria) {
    let rows;
    const result = await screenPool({...criteria, market,asOfDate:targetDate,attachForwardReturns:false},
      {...options.hunterDeps,now:options.now,captureFullRanking:items => { rows = items; }});
    if (!result.ok || result.signalFilterApplied === false || !rows) throw new Error(result.error || '猎手规则数据不足');
    if (result.asOfDate !== targetDate) throw new Error('猎手筛选日期与冻结日期不一致');
    return rows;
  }
  const all = await screen({windowDays:rule.windowDays,thresholdPct:rule.thresholdPct,excludeSt:false,dedupe:true});
  const selected = await screen(rule);
  const ranks = new Map();
  for (const row of selected) if (!ranks.has(row.secid)) ranks.set(row.secid,ranks.size+1);
  const members = all.map(row => {
    const rank = ranks.get(row.secid) ?? null;
    const sameDay = (row.appearDate || row.latestHitDate) === targetDate;
    const price = sameDay && Number.isFinite(row.price) && row.price > 0 ? row.price : null;
    return {symbol:hunterSymbol(row,market),name:row.name,isMember:true,hasValidPrice:price !== null,
      closePriceBasis:price !== null && market === 'CN' ? 'raw' : null,
      isEligible:false,compositeScore:null,fullPoolRank:null,
      excludedReasons:[...(rank === null ? ['custom_filter'] : []),...(!price ? ['missing_price'] : [])],
      missingFields:price ? [] : ['close'],close:price,preClose:null,amount:sameDay && row.amountYi != null ? row.amountYi*1e8 : null,
      factorScores:{hunterRank:rank}};
  });
  return bridge.freezeRankingLedger({...body, market, universeId:'hunter_'+market,signalDate:targetDate,
    hunterMembers:members},options);
}

/**
 * 将当日三通道扫描完整结果（包含 core / independent / ambush / watch / eliminated / reject 及催化放行留痕）
 * 写入不可变冻结台账（universeId: 'three_channel_CN'），绝不污染 server/judgment-tracker.cjs 人工 Veto 台账。
 */
async function freezeThreeChannelSnapshot(body = {}, options = {}) {
  const reqBody = body && typeof body === 'object' ? body : {};
  const market = String(reqBody.market || 'CN').toUpperCase();
  const { todayInMarketTz } = require('./market-hunter-engine.cjs');

  let scan = reqBody.scanResult && typeof reqBody.scanResult === 'object' ? reqBody.scanResult : null;
  if (
    !scan &&
    (reqBody.channels ||
      reqBody.members ||
      reqBody.candidates ||
      reqBody.launchPool ||
      reqBody.launch ||
      reqBody.ambushPool ||
      reqBody.independentPool ||
      reqBody.avoidList)
  ) {
    scan = reqBody;
  }
  if (!scan) {
    const scanFn =
      typeof options.scanThreeChannels === 'function'
        ? options.scanThreeChannels
        : require('./three-channel-scanner.cjs').scanThreeChannels;
    scan = await scanFn(
      {
        asOfDate: reqBody.signalDate || reqBody.asOfDate,
        totalCapPctOverride: reqBody.totalCapPctOverride,
        portfolioMode: reqBody.portfolioMode,
      },
      options.scannerDeps || {}
    );
    if (!scan || scan.ok === false) {
      throw new Error(scan?.error || '三通道扫描数据不足，无法冻结快照');
    }
  }

  const signalDate = reqBody.signalDate || scan.asOfDate || todayInMarketTz(market, options.now);
  let rawOverrides = reqBody.catalystOverrides ?? scan.catalystOverrides ?? null;
  if (!rawOverrides) {
    try {
      const loader =
        typeof options.loadCatalystOverrides === 'function'
          ? options.loadCatalystOverrides
          : require('./three-channel-scanner.cjs').loadCatalystOverrides;
      if (typeof loader === 'function') {
        rawOverrides = loader(signalDate);
      }
    } catch {
      rawOverrides = null;
    }
  }
  const normalizedOverridesMap = normalizeOverridesIndex(rawOverrides);
  const catalystOverrides = normalizedOverridesMap.size > 0
    ? Object.fromEntries(normalizedOverridesMap.entries())
    : null;

  const members = buildThreeChannelFrozenMembers(scan, { signalDate, catalystOverrides });
  const tierCounts = { core: 0, independent: 0, ambush: 0, watch: 0, reject: 0 };
  for (const m of members) {
    if (tierCounts[m.tier] !== undefined) tierCounts[m.tier] += 1;
  }

  const payload = {
    sourceLayer: reqBody.sourceLayer || 'live_frozen',
    market,
    universeId: reqBody.universeId || `three_channel_${market}`,
    signalDate,
    ruleVersion: reqBody.ruleVersion || scan.ruleVersion || 'three_channel_v3',
    ...(reqBody.freezeBatchId ? { freezeBatchId: reqBody.freezeBatchId } : {}),
    ...(catalystOverrides ? { catalystOverrides } : {}),
    members,
  };

  const result = await invokeLedgerModule('freeze-three-channel', payload, options);
  return {
    ...result,
    memberCount: members.length,
    tierCounts,
  };
}

/**
 * 查询三通道冻结台账的多日滚动 REJECT vs Core 误杀率与 Resulting 防护汇总。
 */
async function getThreeChannelVetoAuditSummary(params = {}, options = {}) {
  const q = params && typeof params === 'object' ? params : {};
  const rawLayer = q.sourceLayer;
  const sourceLayer = rawLayer === 'all' ? null : rawLayer || 'live_frozen';
  const universeId = q.universeId || 'three_channel_CN';
  const rawLimit = Number(q.limitBatches ?? q.limit ?? 20);
  const limitBatches = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.floor(rawLimit))) : 20;

  let horizons = undefined;
  if (Array.isArray(q.horizons)) {
    horizons = q.horizons.map((h) => Number(h)).filter((h) => Number.isInteger(h) && h >= 1);
  } else if (typeof q.horizons === 'string' && q.horizons.trim()) {
    horizons = q.horizons
      .split(/[,，\s]+/)
      .map((h) => Number(h))
      .filter((h) => Number.isInteger(h) && h >= 1);
  }

  return invokeLedgerModule(
    'veto-audit',
    {
      sourceLayer,
      universeId,
      limitBatches,
      ...(horizons && horizons.length ? { horizons } : {}),
    },
    options
  );
}

async function backfillThreeChannelHorizons(body = {}, options = {}) {
  const reqBody = body && typeof body === 'object' ? body : {};
  return invokeLedgerModule(
    'backfill-horizons',
    {
      freezeBatchId: reqBody.freezeBatchId,
      sourceLayer: reqBody.sourceLayer || 'live_frozen',
      ...(reqBody.horizons ? { horizons: reqBody.horizons } : {}),
      ...(reqBody.feeAssumptions ? { feeAssumptions: reqBody.feeAssumptions } : {}),
      ...(reqBody.signalDate ? { signalDate: reqBody.signalDate } : {}),
      ...(reqBody.ruleVersion ? { ruleVersion: reqBody.ruleVersion } : {}),
    },
    options
  );
}

module.exports = {
  ...bridge,
  freezeRankingLedger,
  freezeThreeChannelSnapshot,
  getThreeChannelVetoAuditSummary,
  backfillThreeChannelHorizons,
  buildThreeChannelFrozenMembers,
};
