'use strict';

/**
 * 方向 3 · 真实持仓联动组合配额与挤出顺位引擎
 *
 * 设计要点：
 * 1. 默认 `mode = 'incremental_real'` 联动 `server/trade-ledger.cjs` 当前真实未平仓持仓 `holdings`，
 *    自动归集已占总仓、已占核心槽位、同题材已占配额及已持标的代码；
 *    支持一键切换 `mode = 'standalone_sim'` 忽略现有持仓生成纯当日独立模拟组合。
 * 2. 总仓上限默认读取 `market-temperature-engine.cjs` 的 `computePositionV2` 正式参考仓位上限
 *    （支持用户显式覆写；未提供时采用稳健默认值并附说明），严格不改动 `computePositionV2` 自身口径。
 * 3. 硬配额纪律：
 *    - 通道① 启动核心池：同时持有 <= 5 只、单票 <= 15%、同题材合并（已持+新增）<= 30%；
 *    - 通道② 蓄势池：未触发配额强制 0%，进入挤出/待触发队列（`ambush_untriggered`）；
 *    - 通道③ 独立强度池：仅 `catalystStatus === 'confirmed'` 可配仓，单票 <= 5%、合计 <= 10%，
 *      独立统计且不占用主线题材配额及核心槽位；未实证标的进入 `catalyst_pending`；
 *    - 一票否决标的进入同权展示的 `avoidList`，不进入配额竞争。
 */

const DEFAULT_QUOTA_CONFIG = Object.freeze({
  defaultTotalPositionCapPct: 60,
  maxSinglePct: 15,
  maxCoreCount: 5,
  maxThemePct: 30,
  maxIndepSinglePct: 5,
  maxIndepTotalPct: 10,
  minAllocPct: 1,
  maxChase5dPct: 25,
  maxChase5dPct20cm: 35,
  ma60ExemptSingleScale: 0.5,
  accountFilter: 'real',
  withMarketData: false,
});

const CHANNEL_LABELS = Object.freeze({
  launch: '通道①·启动池',
  ambush: '通道②·蓄势池',
  independent: '通道③·独立强度池',
});

const SQUEEZE_OUT_REASONS = Object.freeze({
  theme_quota_full: '同题材已达30%上限',
  core_slots_full: '启动核心池满5只',
  total_cap_reached: '组合总仓位触顶',
  already_held: '当前已持有该标的',
  chase_guard: '5日涨幅过大不追高',
  ambush_untriggered: '蓄势池未触发（配额0%）',
  catalyst_pending: '独立催化待核（公告白名单未确认）',
  indep_quota_full: '独立通道已达10%合计上限',
});

const VETO_REASON_LABELS = Object.freeze({
  below_ma60: '收盘跌破MA60',
  ma20_overextended: '乖离MA20过高',
  one_word_untradable: '一字板买不进',
  low_liquidity: '流动性不足',
  copycat_noise: '跟风杂毛',
  anomaly_redline: '严重异动红线/174监控',
  collapsed_chain: '所属板块崩塌链硬剔除',
  divergent_chain: '所属板块链内分歧降权',
  st_excluded: 'ST/退市风险剔除',
  sub_new_excluded: '次新股(<55日)剔除',
});

function round2(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(2)) : 0;
}

function round4(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Number(n.toFixed(4)) : null;
}

function finiteOrNull(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function normalizeCode(raw) {
  const s = String(raw || '').trim().toUpperCase();
  if (!s) return '';
  return s
    .replace(/^(?:0|1|105|106|107|116)\./, '')
    .replace(/^(?:SH|SZ|BJ)(?=\d{6}$)/, '')
    .replace(/\.(?:SH|SZ|BJ|US|HK|O|N)$/i, '');
}

function inferCnSymbol(code, secid) {
  const clean = normalizeCode(code || secid);
  if (!clean) return '';
  if (/^\d{6}$/.test(clean)) {
    if (String(secid || '').startsWith('1.') || clean.startsWith('6') || clean.startsWith('5')) {
      return `${clean}.SH`;
    }
    if (/^(?:[48]|92)/.test(clean)) return `${clean}.BJ`;
    return `${clean}.SZ`;
  }
  return clean;
}

function inferCnSecid(code, secid) {
  if (secid && /^\d+\.\d{6}$/.test(String(secid).trim())) return String(secid).trim();
  const clean = normalizeCode(code);
  if (/^\d{6}$/.test(clean)) {
    return clean.startsWith('6') || clean.startsWith('5') ? `1.${clean}` : `0.${clean}`;
  }
  return clean;
}

function inferBoardType(code, explicitBoardType) {
  const raw = String(explicitBoardType || '').toLowerCase();
  if (raw === '20cm' || raw === '30cm' || raw === '10cm') return raw;
  const clean = normalizeCode(code);
  if (/^(?:300|301|688|689)/.test(clean)) return '20cm';
  if (/^(?:4|8|92)/.test(clean)) return '30cm';
  return '10cm';
}

function normalizeChannel(raw, fallback = 'launch') {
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

function normalizeThemes(rawThemes, fallbackTheme) {
  const list = [];
  const pushOne = (val) => {
    const s = String(val || '').trim();
    if (s && s !== '未分组' && s !== '未知' && !list.includes(s)) {
      list.push(s);
    }
  };
  if (Array.isArray(rawThemes)) {
    for (const t of rawThemes) pushOne(t);
  } else if (typeof rawThemes === 'string' && rawThemes.trim()) {
    for (const t of rawThemes.split(/[,，/、;；]+/)) pushOne(t);
  }
  if (fallbackTheme) {
    if (Array.isArray(fallbackTheme)) {
      for (const t of fallbackTheme) pushOne(t);
    } else {
      for (const t of String(fallbackTheme).split(/[,，/、;；]+/)) pushOne(t);
    }
  }
  return list;
}

function normalizeVetoReasons(item) {
  const raw = item.vetoReasons ?? item.vetos ?? item.rejectReasons ?? item.excludedReasons;
  const list = [];
  if (Array.isArray(raw)) {
    for (const r of raw) {
      if (typeof r === 'string' && r.trim()) {
        if (!list.includes(r.trim())) list.push(r.trim());
      } else if (r && typeof r === 'object') {
        const key = String(r.code || r.reason || r.rule || r.id || '').trim();
        if (key && !list.includes(key)) list.push(key);
      }
    }
  } else if (typeof raw === 'string' && raw.trim()) {
    list.push(raw.trim());
  }
  return list;
}

function normalizeTier(item, channel, vetoReasons) {
  const raw = String(item.tier || item.grade || item.bucket || '').trim().toLowerCase();
  if (item.vetoed === true || item.eliminated === true || vetoReasons.length > 0) return 'reject';
  if (raw === 'reject' || raw === 'rejected' || raw === 'eliminated' || raw === 'veto' || raw === 'avoid') {
    return 'reject';
  }
  if (channel === 'ambush') {
    if (raw === 'core' && item.triggered === true && item.executable === true) return 'core';
    return 'ambush';
  }
  if (channel === 'independent') {
    if (raw === 'independent' || raw === 'core' || raw === 'confirmed') return 'independent';
    if (raw === 'independent_watch' || raw === 'watch') return 'independent_watch';
    return item.catalystStatus === 'confirmed' ? 'independent' : 'independent_watch';
  }
  if (raw === 'watch' || raw === 'observe') return 'watch';
  return 'core';
}

function extractScore(item) {
  const candidates = [
    item.compositeScore,
    item.totalScore,
    item.score,
    item.finalScore,
    item.rankScore,
  ];
  for (const v of candidates) {
    const n = finiteOrNull(v);
    if (n !== null) return round4(n);
  }
  return 0;
}

function normalizeCandidate(raw, defaultChannel = 'launch', forceReject = false) {
  if (!raw || typeof raw !== 'object') return null;
  const code = normalizeCode(raw.code || raw.symbol || raw.secid);
  if (!code) return null;
  const channel = normalizeChannel(raw.channel || raw.channelId || raw.pool, defaultChannel);
  const vetoReasons = normalizeVetoReasons(raw);
  if (forceReject && vetoReasons.length === 0) {
    vetoReasons.push('rule_veto');
  }
  const tier = forceReject ? 'reject' : normalizeTier(raw, channel, vetoReasons);
  const themes = normalizeThemes(raw.themes, raw.theme || raw.mainTheme || raw.sector || raw.industry);
  const theme = themes[0] || '未分组';
  const score = extractScore(raw);
  const anchors = raw.tradeAnchors || raw.anchors || null;
  const entryAnchor = finiteOrNull(
    raw.entryAnchor ?? anchors?.recommendedPullbackEntry ?? anchors?.platformUpper ?? raw.price ?? raw.close
  );
  const defenseAnchor = finiteOrNull(
    raw.defenseAnchor ?? anchors?.recommendedDefense ?? anchors?.ma20 ?? anchors?.surgeDayLow
  );
  const price = finiteOrNull(raw.price ?? raw.close ?? raw.lastPrice);
  const pct = finiteOrNull(raw.pct ?? raw.changePct ?? raw.chgPct);
  const pct5d = finiteOrNull(
    raw.pct5d ?? raw.gain5dPct ?? raw.chg5dPct ?? raw.change5dPct ?? raw.fiveDayPct ?? raw.cumReturn5dPct ?? raw.return5dPct
  );
  const catalystStatus = raw.catalystStatus
    ? String(raw.catalystStatus).trim()
    : channel === 'independent'
    ? 'rumor_pending'
    : null;
  const triggered =
    channel === 'ambush'
      ? Boolean(raw.triggered === true && raw.executable === true)
      : raw.executable !== false;

  return {
    code,
    secid: inferCnSecid(code, raw.secid),
    symbol: raw.symbol && String(raw.symbol).includes('.') ? String(raw.symbol).toUpperCase() : inferCnSymbol(code, raw.secid),
    name: String(raw.name || code).trim(),
    channel,
    channelLabel: CHANNEL_LABELS[channel] || channel,
    tier,
    rawTier: raw.tier ? String(raw.tier) : tier,
    theme,
    themes: themes.length ? themes : [theme],
    score,
    compositeScore: score,
    vetoReasons,
    vetoReasonLabels: vetoReasons.map((r) => VETO_REASON_LABELS[r] || r),
    catalystStatus,
    catalystInfo: raw.catalystInfo || raw.catalyst || null,
    catalystOverride: raw.catalystOverride || null,
    executable: triggered,
    triggered: Boolean(raw.triggered === true),
    triggerCondition: raw.triggerCondition || null,
    boardType: inferBoardType(code, raw.boardType || anchors?.boardType),
    price,
    pct,
    pct5d,
    chaseGuard: Boolean(raw.chaseGuard === true || raw.chaseRisk === true),
    ma60Exempt: Boolean(raw.ma60Exempt === true || raw.ma60Exemption === true || raw.positionStrict === true),
    entryAnchor,
    defenseAnchor,
    note: raw.note || '',
  };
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

function extractCandidatesFromScanResult(scanResult) {
  if (!scanResult || typeof scanResult !== 'object') return [];
  const byCode = new Map();

  const tierPriority = (c) => {
    if (c.tier === 'reject') return 0;
    if (c.tier === 'core') return 5;
    if (c.tier === 'independent') return 4;
    if (c.tier === 'ambush') return 3;
    if (c.tier === 'independent_watch') return 2;
    return 1;
  };

  const add = (raw, defaultChannel, forceReject = false) => {
    const c = normalizeCandidate(raw, defaultChannel, forceReject);
    if (!c) return;
    const prev = byCode.get(c.code);
    if (!prev) {
      byCode.set(c.code, c);
      return;
    }
    // Preserve hard veto if either source flagged a veto; otherwise keep higher-priority / richer record.
    if (c.tier === 'reject' && prev.tier !== 'reject') {
      byCode.set(c.code, {
        ...prev,
        ...c,
        vetoReasons: [...new Set([...prev.vetoReasons, ...c.vetoReasons])],
        vetoReasonLabels: [...new Set([...prev.vetoReasonLabels, ...c.vetoReasonLabels])],
      });
    } else if (prev.tier !== 'reject' && tierPriority(c) > tierPriority(prev)) {
      byCode.set(c.code, c);
    }
  };

  const channelsObj = scanResult.channels && typeof scanResult.channels === 'object' ? scanResult.channels : null;
  if (channelsObj) {
    for (const r of collectList(channelsObj.launch)) add(r, 'launch', false);
    for (const r of collectList(channelsObj.ambush)) add(r, 'ambush', false);
    for (const r of collectList(channelsObj.independent)) add(r, 'independent', false);
    for (const r of [...(channelsObj.launch?.rejected || []), ...(channelsObj.launch?.reject || [])]) add(r, 'launch', true);
    for (const r of [...(channelsObj.ambush?.rejected || []), ...(channelsObj.ambush?.reject || [])]) add(r, 'ambush', true);
    for (const r of [...(channelsObj.independent?.rejected || []), ...(channelsObj.independent?.reject || [])]) add(r, 'independent', true);
  }

  for (const r of collectList(scanResult.launchPool || scanResult.launch || scanResult.corePool)) add(r, 'launch', false);
  for (const r of collectList(scanResult.ambushPool || scanResult.ambush)) add(r, 'ambush', false);
  for (const r of collectList(scanResult.independentPool || scanResult.independent)) add(r, 'independent', false);
  for (const r of collectList(scanResult.allEvaluated || scanResult.candidates || scanResult.items || scanResult.members)) {
    add(r, normalizeChannel(r?.channel || r?.pool, 'launch'), false);
  }
  for (const r of collectList(scanResult.avoidList || scanResult.rejected || scanResult.eliminated || scanResult.rejectPool)) {
    add(r, normalizeChannel(r?.channel || r?.pool, 'launch'), true);
  }

  return [...byCode.values()];
}

async function resolveTotalPositionCapPct({ totalPositionCapPct, scanResult, config = {} }, deps = {}) {
  const warnings = [];
  const explicitOverride = finiteOrNull(totalPositionCapPct ?? config.totalPositionCapPct);
  if (explicitOverride !== null) {
    const clamped = round2(clamp(explicitOverride, 0, 100));
    return {
      totalPositionCapPct: clamped,
      totalCapSource: config.totalCapSource || 'user_override',
      newOrderAllowed: true,
      warnings,
    };
  }

  const scanCap = finiteOrNull(
    scanResult?.totalPositionCapPct ??
      scanResult?.positionCapPct ??
      scanResult?.positionV2?.executedPosPct ??
      scanResult?.positionV2?.finalPosPct ??
      scanResult?.positionV2?.hardCapPct
  );
  if (scanCap !== null) {
    const newOrderAllowed = scanResult?.positionV2?.newOrderAllowed !== false;
    if (!newOrderAllowed) {
      warnings.push('正式仓位模型 computePositionV2 触发账户回撤≥15%停买护栏，本次新增买入归零。');
    }
    return {
      totalPositionCapPct: round2(clamp(scanCap, 0, 100)),
      totalCapSource: 'position_v2_from_scan',
      newOrderAllowed,
      warnings,
    };
  }

  if (deps.positionV2 && typeof deps.positionV2 === 'object') {
    const depCap = finiteOrNull(
      deps.positionV2.executedPosPct ?? deps.positionV2.finalPosPct ?? deps.positionV2.hardCapPct
    );
    if (depCap !== null) {
      const newOrderAllowed = deps.positionV2.newOrderAllowed !== false;
      if (!newOrderAllowed) {
        warnings.push('正式仓位模型 computePositionV2 触发账户回撤≥15%停买护栏，本次新增买入归零。');
      }
      return {
        totalPositionCapPct: round2(clamp(depCap, 0, 100)),
        totalCapSource: 'position_v2',
        newOrderAllowed,
        warnings,
      };
    }
  }

  if (typeof deps.computePositionV2 === 'function' && deps.positionV2Context) {
    const posV2 = deps.computePositionV2(deps.positionV2Context);
    const depCap = finiteOrNull(posV2?.executedPosPct ?? posV2?.finalPosPct ?? posV2?.hardCapPct);
    if (depCap !== null) {
      const newOrderAllowed = posV2?.newOrderAllowed !== false;
      if (!newOrderAllowed) {
        warnings.push('正式仓位模型 computePositionV2 触发账户回撤≥15%停买护栏，本次新增买入归零。');
      }
      return {
        totalPositionCapPct: round2(clamp(depCap, 0, 100)),
        totalCapSource: 'position_v2',
        newOrderAllowed,
        warnings,
      };
    }
  }

  if (typeof deps.getPositionCapPct === 'function') {
    const res = await deps.getPositionCapPct();
    const val = typeof res === 'number' ? finiteOrNull(res) : finiteOrNull(res?.executedPosPct ?? res?.finalPosPct ?? res?.totalPositionCapPct);
    if (val !== null) {
      return {
        totalPositionCapPct: round2(clamp(val, 0, 100)),
        totalCapSource: 'position_v2',
        newOrderAllowed: typeof res === 'object' && res !== null ? res.newOrderAllowed !== false : true,
        warnings,
      };
    }
  }

  const fallback = round2(clamp(finiteOrNull(config.defaultTotalPositionCapPct) ?? DEFAULT_QUOTA_CONFIG.defaultTotalPositionCapPct, 0, 100));
  warnings.push(`未传入 computePositionV2 参考总仓上限，已按默认总仓上限 ${fallback}% 测算（支持手动覆写）。`);
  return {
    totalPositionCapPct: fallback,
    totalCapSource: 'default_fallback',
    newOrderAllowed: true,
    warnings,
  };
}

async function loadExistingHoldingsNormalized({ mode, existingHoldings, config, scanResult, candidateByCode }, deps = {}) {
  const warnings = [];
  if (mode === 'standalone_sim') {
    return { holdings: [], warnings };
  }

  let rawHoldings = null;
  let accountCapital = finiteOrNull(config.accountCapital);

  if (Array.isArray(existingHoldings)) {
    rawHoldings = existingHoldings;
  } else {
    try {
      const analyticsFn =
        typeof deps.computeTradeLedgerAnalytics === 'function'
          ? deps.computeTradeLedgerAnalytics
          : require('./trade-ledger.cjs').computeTradeLedgerAnalytics;
      const ledgerRes = await analyticsFn(deps.workspace || null, {
        accountFilter: config.accountFilter || DEFAULT_QUOTA_CONFIG.accountFilter,
        withMarketData: Boolean(config.withMarketData),
        asOfDate: scanResult?.asOfDate,
      });
      rawHoldings = Array.isArray(ledgerRes?.holdings) ? ledgerRes.holdings : [];
      if (accountCapital === null) {
        accountCapital = finiteOrNull(ledgerRes?.settings?.accountCapital);
      }
    } catch (err) {
      warnings.push(`读取交易账本持仓失败（${err?.message || '未知错误'}），本次按空持仓口径继续测算。`);
      return { holdings: [], warnings };
    }
  }

  const mergedByCode = new Map();
  for (const h of rawHoldings || []) {
    if (!h || typeof h !== 'object') continue;
    const code = normalizeCode(h.code || h.symbol || h.secid);
    if (!code) continue;

    // Skip closed / zero-position records
    const qty = finiteOrNull(h.quantity);
    const explicitWeight = finiteOrNull(h.weightPct ?? h.positionPct ?? h.exposurePct);
    const refVal = finiteOrNull(h.marketValue ?? h.costBasisValue);
    if (qty !== null && qty <= 0 && (explicitWeight === null || explicitWeight <= 0)) continue;

    const currency = String(h.currency || 'CNY').toUpperCase();
    if (h.weightStatus === 'unverified_fx' || (currency !== 'CNY' && explicitWeight === null)) {
      warnings.push(`现有持仓 ${h.name || code}（${currency}）缺少本位币换算口径，未混计入 A 股配额百分比。`);
      continue;
    }

    let weightPct = explicitWeight;
    if (weightPct === null && refVal !== null && accountCapital && accountCapital > 0) {
      weightPct = round2((refVal / accountCapital) * 100);
    }
    if (weightPct === null || weightPct <= 0) continue;

    const inferredScan = candidateByCode.get(code);
    const rawThemes = normalizeThemes(h.themes, h.theme || h.direction || h.sector);
    const themes = rawThemes.length
      ? rawThemes
      : inferredScan && inferredScan.theme !== '未分组'
      ? [...inferredScan.themes]
      : ['未分组'];
    const channel = h.channel
      ? normalizeChannel(h.channel, 'launch')
      : inferredScan?.channel
      ? normalizeChannel(inferredScan.channel, 'launch')
      : 'launch';
    const channelInferredFromScan = !h.channel && Boolean(inferredScan?.channel);

    if (!mergedByCode.has(code)) {
      mergedByCode.set(code, {
        code,
        secid: inferCnSecid(code, h.secid),
        symbol: inferCnSymbol(code, h.secid),
        name: String(h.name || inferredScan?.name || code).trim(),
        channel,
        channelInferredFromScan,
        weightPct: round2(weightPct),
        themes,
        theme: themes[0] || '未分组',
        themeInferredFromScan: rawThemes.length === 0 && Boolean(inferredScan && inferredScan.theme !== '未分组'),
        accountType: h.accountType || 'real',
        valuationBasis: h.valuationBasis || (h.quoteVerified ? 'live_quote' : 'cost_or_injected'),
      });
    } else {
      const prev = mergedByCode.get(code);
      prev.weightPct = round2(prev.weightPct + weightPct);
      if (prev.channel === 'launch' && channel === 'independent') {
        prev.channel = 'independent';
      }
      for (const th of themes) {
        if (th !== '未分组' && !prev.themes.includes(th)) prev.themes.push(th);
      }
      prev.themes = prev.themes.filter((t, _, arr) => t !== '未分组' || arr.length === 1);
      prev.theme = prev.themes[0] || '未分组';
    }
  }

  return { holdings: [...mergedByCode.values()], warnings };
}

/**
 * 构建组合配额与挤出顺位方案
 *
 * @param {object} params
 * @param {object} params.scanResult - 三通道扫描结果（或含 launch/ambush/independent/avoidList 的对象）
 * @param {'incremental_real'|'standalone_sim'} [params.mode='incremental_real']
 * @param {number|null} [params.totalPositionCapPct] - 用户手动覆写总仓上限(%)；留空则读取 computePositionV2
 * @param {Array<object>} [params.existingHoldings] - 可选注入当前持仓（绕过磁盘读取，便于测试/前端传入）
 * @param {object} [params.config] - 配额上限参数覆盖
 * @param {object} [deps] - 依赖注入（computeTradeLedgerAnalytics / computePositionV2 / positionV2 / workspace）
 */
async function buildPortfolioQuotaPlan(
  {
    scanResult = {},
    mode = 'incremental_real',
    totalPositionCapPct = null,
    existingHoldings = null,
    config = {},
  } = {},
  deps = {}
) {
  const normalizedMode = mode === 'standalone_sim' ? 'standalone_sim' : 'incremental_real';
  const cfg = {
    ...DEFAULT_QUOTA_CONFIG,
    ...(config && typeof config === 'object' ? config : {}),
  };

  const maxSinglePct = round2(clamp(finiteOrNull(cfg.maxSinglePct) ?? DEFAULT_QUOTA_CONFIG.maxSinglePct, 1, 100));
  const maxCoreCount = Math.max(1, Math.floor(finiteOrNull(cfg.maxCoreCount) ?? DEFAULT_QUOTA_CONFIG.maxCoreCount));
  const maxThemePct = round2(clamp(finiteOrNull(cfg.maxThemePct) ?? DEFAULT_QUOTA_CONFIG.maxThemePct, 1, 100));
  const maxIndepSinglePct = round2(clamp(finiteOrNull(cfg.maxIndepSinglePct) ?? DEFAULT_QUOTA_CONFIG.maxIndepSinglePct, 0.5, 100));
  const maxIndepTotalPct = round2(clamp(finiteOrNull(cfg.maxIndepTotalPct) ?? DEFAULT_QUOTA_CONFIG.maxIndepTotalPct, 0.5, 100));
  const minAllocPct = round2(clamp(finiteOrNull(cfg.minAllocPct) ?? DEFAULT_QUOTA_CONFIG.minAllocPct, 0.1, maxSinglePct));
  const maxChase5dPct = finiteOrNull(cfg.maxChase5dPct) ?? DEFAULT_QUOTA_CONFIG.maxChase5dPct;
  const maxChase5dPct20cm = finiteOrNull(cfg.maxChase5dPct20cm) ?? DEFAULT_QUOTA_CONFIG.maxChase5dPct20cm;
  const ma60ExemptSingleScale = clamp(
    finiteOrNull(cfg.ma60ExemptSingleScale) ?? DEFAULT_QUOTA_CONFIG.ma60ExemptSingleScale,
    0.2,
    1
  );

  const capResolved = await resolveTotalPositionCapPct(
    { totalPositionCapPct, scanResult, config: cfg },
    deps
  );
  const resolvedTotalCapPct = capResolved.totalPositionCapPct;
  const newOrderAllowed = capResolved.newOrderAllowed;
  const warnings = [...capResolved.warnings];

  const allCandidates = extractCandidatesFromScanResult(scanResult);
  const candidateByCode = new Map(allCandidates.map((c) => [c.code, c]));

  const loadedHoldings = await loadExistingHoldingsNormalized(
    { mode: normalizedMode, existingHoldings, config: cfg, scanResult, candidateByCode },
    deps
  );
  warnings.push(...loadedHoldings.warnings);
  const holdings = loadedHoldings.holdings;

  // Build initial exposure state from existing holdings
  const existingHeldMap = new Map();
  const themeState = new Map(); // theme -> { existingPct, plannedNewPct, existingCodes[], plannedCodes[] }
  const ensureTheme = (th) => {
    const key = th || '未分组';
    if (!themeState.has(key)) {
      themeState.set(key, {
        theme: key,
        existingPct: 0,
        plannedNewPct: 0,
        existingCodes: [],
        plannedCodes: [],
      });
    }
    return themeState.get(key);
  };

  let existingExposurePct = 0;
  let existingCoreCount = 0;
  let existingIndepExposurePct = 0;

  for (const h of holdings) {
    existingHeldMap.set(h.code, h);
    existingExposurePct = round2(existingExposurePct + h.weightPct);
    if (h.channel === 'independent') {
      existingIndepExposurePct = round2(existingIndepExposurePct + h.weightPct);
    } else {
      existingCoreCount += 1;
      for (const th of h.themes) {
        const ts = ensureTheme(th);
        ts.existingPct = round2(ts.existingPct + h.weightPct);
        if (!ts.existingCodes.includes(h.code)) ts.existingCodes.push(h.code);
      }
    }
  }

  if (normalizedMode === 'incremental_real' && existingExposurePct > resolvedTotalCapPct + 1e-6) {
    warnings.push(
      `当前真实持仓总暴露 ${existingExposurePct}% 已超过总仓上限 ${resolvedTotalCapPct}%，本次不新增仓位。`
    );
  }
  for (const ts of themeState.values()) {
    if (ts.theme !== '未分组' && ts.existingPct > maxThemePct + 1e-6) {
      warnings.push(
        `现有持仓题材「${ts.theme}」占比 ${ts.existingPct}% 已超过单题材上限 ${maxThemePct}%，该题材停止新增配额。`
      );
    }
  }

  // Partition candidates
  const avoidList = [];
  const launchCandidates = [];
  const ambushCandidates = [];
  const indepCandidates = [];
  const watchList = [];

  for (const c of allCandidates) {
    if (c.tier === 'reject' || c.vetoReasons.length > 0) {
      avoidList.push({
        code: c.code,
        secid: c.secid,
        symbol: c.symbol,
        name: c.name,
        channel: c.channel,
        channelLabel: c.channelLabel,
        tier: 'reject',
        theme: c.theme,
        themes: c.themes,
        score: c.score,
        compositeScore: c.compositeScore,
        vetoReasons: c.vetoReasons,
        vetoReasonLabels: c.vetoReasonLabels,
        catalystStatus: c.catalystStatus,
        price: c.price,
        pct: c.pct,
        entryAnchor: c.entryAnchor,
        defenseAnchor: c.defenseAnchor,
        note: c.note,
      });
      continue;
    }

    if (c.channel === 'ambush') {
      if (c.triggered && c.executable) {
        launchCandidates.push({ ...c, originChannel: 'ambush', tier: 'core' });
      } else {
        ambushCandidates.push(c);
      }
      continue;
    }

    if (c.channel === 'independent') {
      indepCandidates.push(c);
      continue;
    }

    // Channel 1 (launch)
    if (c.tier === 'watch' && cfg.includeWatchInCore !== true) {
      watchList.push(c);
    } else {
      launchCandidates.push(c);
    }
  }

  const byScoreDesc = (a, b) => (b.score - a.score) || a.code.localeCompare(b.code);
  avoidList.sort(byScoreDesc);
  launchCandidates.sort(byScoreDesc);
  ambushCandidates.sort(byScoreDesc);
  indepCandidates.sort(byScoreDesc);
  watchList.sort(byScoreDesc);

  const allocations = [];
  const squeezeOutList = [];

  let plannedNewPct = 0;
  let plannedCoreCount = 0;
  let plannedIndepExposurePct = 0;

  const combinedExposureNow = () => round2(existingExposurePct + plannedNewPct);
  const remainingTotalNow = () => (newOrderAllowed ? round2(Math.max(0, resolvedTotalCapPct - combinedExposureNow())) : 0);

  const pushSqueeze = (c, reason, detail, extra = {}) => {
    squeezeOutList.push({
      code: c.code,
      secid: c.secid,
      symbol: c.symbol,
      name: c.name,
      channel: c.channel,
      channelLabel: c.channelLabel,
      tier: c.tier,
      theme: c.theme,
      themes: c.themes,
      score: c.score,
      compositeScore: c.compositeScore,
      reason,
      squeezeReason: reason,
      reasonLabel: SQUEEZE_OUT_REASONS[reason] || reason,
      squeezeReasonLabel: SQUEEZE_OUT_REASONS[reason] || reason,
      detail,
      blockingTheme: extra.blockingTheme || null,
      triggerCondition: extra.triggerCondition ?? c.triggerCondition ?? null,
      catalystStatus: c.catalystStatus,
      existingPct: extra.existingPct ?? (existingHeldMap.get(c.code)?.weightPct || 0),
      pct5d: c.pct5d,
      price: c.price,
      pct: c.pct,
      entryAnchor: c.entryAnchor,
      defenseAnchor: c.defenseAnchor,
    });
  };

  const isChaseGuarded = (c) => {
    if (c.chaseGuard) return { blocked: true, threshold: c.boardType === '10cm' ? maxChase5dPct : maxChase5dPct20cm };
    if (c.pct5d === null) return { blocked: false, threshold: null };
    const threshold = c.boardType === '10cm' ? maxChase5dPct : maxChase5dPct20cm;
    return { blocked: c.pct5d > threshold + 1e-9, threshold };
  };

  // Phase A: Channel 1 (启动核心池)
  for (const c of launchCandidates) {
    const held = normalizedMode === 'incremental_real' ? existingHeldMap.get(c.code) : null;
    if (held) {
      pushSqueeze(
        c,
        'already_held',
        `当前实盘已持有 ${c.name}（占比 ${held.weightPct}%），不重复分配新仓位。`,
        { existingPct: held.weightPct }
      );
      continue;
    }

    const chase = isChaseGuarded(c);
    if (chase.blocked) {
      pushSqueeze(
        c,
        'chase_guard',
        c.pct5d !== null
          ? `近5日累计涨幅 ${round2(c.pct5d)}% 超过 ${c.boardType} 追高红线 ${chase.threshold}%，纪律放弃追高。`
          : '触发盘口/短线追高防护，纪律让位等待回踩。'
      );
      continue;
    }

    const remTotal = remainingTotalNow();
    if (!newOrderAllowed || remTotal < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        'total_cap_reached',
        !newOrderAllowed
          ? '账户回撤护栏禁止新增买入（总新增预算 0%）。'
          : `组合已达总仓上限 ${resolvedTotalCapPct}%（当前合并 ${combinedExposureNow()}%，剩余 ${remTotal}%），主动让位。`
      );
      continue;
    }

    const activeCore = existingCoreCount + plannedCoreCount;
    if (activeCore >= maxCoreCount) {
      pushSqueeze(
        c,
        'core_slots_full',
        `启动核心池槽位已满（现有 ${existingCoreCount} + 计划 ${plannedCoreCount} = ${activeCore}/${maxCoreCount} 只），按评分顺位挤出。`
      );
      continue;
    }

    // Check theme quota across real named themes ('未分组' is NOT a theme and is exempt from the 30% single-theme cap)
    const realThemes = c.themes.filter((th) => th && th !== '未分组');
    let minThemeRem = Infinity;
    let blockingTheme = null;
    let blockingUsed = 0;
    for (const th of realThemes) {
      const ts = ensureTheme(th);
      const used = round2(ts.existingPct + ts.plannedNewPct);
      const rem = round2(Math.max(0, maxThemePct - used));
      if (rem < minThemeRem) {
        minThemeRem = rem;
        blockingTheme = th;
        blockingUsed = used;
      }
    }

    if (realThemes.length > 0 && minThemeRem < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        'theme_quota_full',
        `题材「${blockingTheme || c.theme}」合并占比已达 ${blockingUsed}%（上限 ${maxThemePct}%），触发同题材挤出。`,
        { blockingTheme: blockingTheme || c.theme }
      );
      continue;
    }

    const desiredSingle = c.ma60Exempt ? round2(maxSinglePct * ma60ExemptSingleScale) : maxSinglePct;
    const allocPct = round2(Math.min(desiredSingle, remTotal, minThemeRem));
    if (allocPct < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        remTotal <= minThemeRem ? 'total_cap_reached' : 'theme_quota_full',
        `剩余可用配额 ${allocPct}% 低于最小单笔阈值 ${minAllocPct}%。`,
        { blockingTheme: remTotal > minThemeRem ? blockingTheme || c.theme : null }
      );
      continue;
    }

    plannedNewPct = round2(plannedNewPct + allocPct);
    plannedCoreCount += 1;

    let maxThemeAfter = 0;
    for (const th of c.themes) {
      const ts = ensureTheme(th);
      ts.plannedNewPct = round2(ts.plannedNewPct + allocPct);
      if (!ts.plannedCodes.includes(c.code)) ts.plannedCodes.push(c.code);
      if (th !== '未分组') {
        maxThemeAfter = Math.max(maxThemeAfter, round2(ts.existingPct + ts.plannedNewPct));
      }
    }

    const clippedByTheme = realThemes.length > 0 && allocPct < desiredSingle - 1e-6 && minThemeRem <= remTotal;
    const clippedByTotal = allocPct < desiredSingle - 1e-6 && remTotal < minThemeRem;
    const nearCap =
      clippedByTheme ||
      clippedByTotal ||
      c.ma60Exempt ||
      (realThemes.length > 0 && maxThemeAfter >= maxThemePct - 2) ||
      combinedExposureNow() >= resolvedTotalCapPct - 2;

    const notes = [];
    if (c.ma60Exempt) notes.push(`MA60待收复·单票从严上限 ${desiredSingle}%`);
    if (clippedByTheme) notes.push(`受题材「${blockingTheme || c.theme}」${maxThemePct}%上限裁剪至 ${allocPct}%`);
    if (clippedByTotal) notes.push(`受总仓 ${resolvedTotalCapPct}%上限裁剪至 ${allocPct}%`);
    if (!notes.length && realThemes.length > 0 && maxThemeAfter >= maxThemePct - 2) {
      notes.push(`题材「${c.theme}」合并占比 ${maxThemeAfter}% 贴近 ${maxThemePct}% 上限`);
    }

    allocations.push({
      code: c.code,
      secid: c.secid,
      symbol: c.symbol,
      name: c.name,
      channel: c.channel,
      channelLabel: c.channelLabel,
      tier: c.tier,
      theme: c.theme,
      themes: c.themes,
      score: c.score,
      compositeScore: c.compositeScore,
      existingPct: 0,
      plannedPct: allocPct,
      plannedNewPct: allocPct,
      allocatedPct: allocPct,
      combinedStockPct: allocPct,
      combinedPct: allocPct,
      themeCombinedPct:
        c.theme === '未分组'
          ? null
          : round2(ensureTheme(c.theme).existingPct + ensureTheme(c.theme).plannedNewPct),
      consumesMainlineThemeQuota: realThemes.length > 0,
      capStatus: nearCap ? 'near_cap' : 'ok',
      capNote: notes.join('；') || '通过单票/题材/总仓全部校验',
      catalystStatus: c.catalystStatus,
      price: c.price,
      pct: c.pct,
      entryAnchor: c.entryAnchor,
      defenseAnchor: c.defenseAnchor,
    });
  }

  // Phase B: Channel 3 (独立强度池 — 仅 catalystStatus === 'confirmed' 可配仓，独立统计不占主线题材配额及核心槽位)
  for (const c of indepCandidates) {
    if (c.catalystStatus !== 'confirmed') {
      pushSqueeze(
        c,
        'catalyst_pending',
        `独立通道催化状态为 ${c.catalystStatus || 'rumor_pending'}（公告白名单未确认），留观察档不配仓。`
      );
      continue;
    }

    const held = normalizedMode === 'incremental_real' ? existingHeldMap.get(c.code) : null;
    if (held) {
      pushSqueeze(
        c,
        'already_held',
        `当前实盘已持有 ${c.name}（占比 ${held.weightPct}%），不重复分配新仓位。`,
        { existingPct: held.weightPct }
      );
      continue;
    }

    const chase = isChaseGuarded(c);
    if (chase.blocked) {
      pushSqueeze(
        c,
        'chase_guard',
        c.pct5d !== null
          ? `近5日累计涨幅 ${round2(c.pct5d)}% 超过追高红线 ${chase.threshold}%，纪律放弃追高。`
          : '触发追高防护，纪律放弃追高。'
      );
      continue;
    }

    const remTotal = remainingTotalNow();
    if (!newOrderAllowed || remTotal < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        'total_cap_reached',
        !newOrderAllowed
          ? '账户回撤护栏禁止新增买入（总新增预算 0%）。'
          : `组合已达总仓上限 ${resolvedTotalCapPct}%，独立通道不再新增。`
      );
      continue;
    }

    const usedIndep = round2(existingIndepExposurePct + plannedIndepExposurePct);
    const remIndep = round2(Math.max(0, maxIndepTotalPct - usedIndep));
    if (remIndep < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        'indep_quota_full',
        `独立强度通道合计占比已达 ${usedIndep}%（上限 ${maxIndepTotalPct}%），按评分顺位挤出。`
      );
      continue;
    }

    const allocPct = round2(Math.min(maxIndepSinglePct, remIndep, remTotal));
    if (allocPct < minAllocPct - 1e-9) {
      pushSqueeze(
        c,
        remTotal <= remIndep ? 'total_cap_reached' : 'indep_quota_full',
        `剩余独立通道或总仓空间 ${allocPct}% 低于最小单笔阈值 ${minAllocPct}%。`
      );
      continue;
    }

    plannedNewPct = round2(plannedNewPct + allocPct);
    plannedIndepExposurePct = round2(plannedIndepExposurePct + allocPct);

    const indepAfter = round2(existingIndepExposurePct + plannedIndepExposurePct);
    const clipped = allocPct < maxIndepSinglePct - 1e-6;
    const nearCap = clipped || indepAfter >= maxIndepTotalPct - 1 || combinedExposureNow() >= resolvedTotalCapPct - 2;

    allocations.push({
      code: c.code,
      secid: c.secid,
      symbol: c.symbol,
      name: c.name,
      channel: 'independent',
      channelLabel: CHANNEL_LABELS.independent,
      tier: 'independent',
      theme: c.theme,
      themes: c.themes,
      score: c.score,
      compositeScore: c.compositeScore,
      existingPct: 0,
      plannedPct: allocPct,
      plannedNewPct: allocPct,
      allocatedPct: allocPct,
      combinedStockPct: allocPct,
      combinedPct: allocPct,
      themeCombinedPct: null, // 独立通道不占用主线题材配额
      consumesMainlineThemeQuota: false,
      capStatus: nearCap ? 'near_cap' : 'ok',
      capNote: clipped
        ? `独立通道实证放行，受上限裁剪至 ${allocPct}%（独立合计 ${indepAfter}%/${maxIndepTotalPct}%，不占主线题材配额）`
        : `独立通道实证放行（单票≤${maxIndepSinglePct}%，独立合计 ${indepAfter}%/${maxIndepTotalPct}%，不占主线题材配额）`,
      catalystStatus: c.catalystStatus,
      price: c.price,
      pct: c.pct,
      entryAnchor: c.entryAnchor,
      defenseAnchor: c.defenseAnchor,
    });
  }

  // Phase C: Channel 2 (蓄势池未触发 — 强制 0% 配额，全量进入挤出/待触发清单)
  for (const c of ambushCandidates) {
    const held = normalizedMode === 'incremental_real' ? existingHeldMap.get(c.code) : null;
    const triggerText = c.triggerCondition || '等待放量突破结构上沿或同题材首板共振触发';
    pushSqueeze(
      c,
      'ambush_untriggered',
      `蓄势池标的未触发（强制配额 0%，严禁左侧提前满仓）；触发条件：${triggerText}`,
      {
        triggerCondition: triggerText,
        existingPct: held ? held.weightPct : 0,
      }
    );
  }

  const themeExposure = [...themeState.values()]
    .map((ts) => {
      const isUngrouped = ts.theme === '未分组';
      const combinedPct = round2(ts.existingPct + ts.plannedNewPct);
      const remainingPct = isUngrouped ? null : round2(Math.max(0, maxThemePct - combinedPct));
      const exceedsCap = isUngrouped ? false : combinedPct > maxThemePct + 1e-6;
      const atCap = isUngrouped ? false : !exceedsCap && combinedPct >= maxThemePct - 1e-6;
      const nearCap = isUngrouped ? false : !exceedsCap && !atCap && combinedPct >= maxThemePct - 3;
      return {
        theme: ts.theme,
        existingPct: round2(ts.existingPct),
        plannedNewPct: round2(ts.plannedNewPct),
        combinedPct,
        maxThemePct: isUngrouped ? null : maxThemePct,
        themeCapExempt: isUngrouped,
        remainingPct,
        exceedsCap,
        nearCap: nearCap || atCap,
        status: exceedsCap ? 'over_cap' : atCap ? 'at_cap' : nearCap ? 'near_cap' : 'ok',
        existingCodes: ts.existingCodes,
        plannedCodes: ts.plannedCodes,
      };
    })
    .sort((a, b) => b.combinedPct - a.combinedPct || a.theme.localeCompare(b.theme));

  const combinedExposurePct = combinedExposureNow();
  const combinedCoreCount = existingCoreCount + plannedCoreCount;
  const combinedIndepExposurePct = round2(existingIndepExposurePct + plannedIndepExposurePct);

  return {
    ok: true,
    mode: normalizedMode,
    asOfDate: scanResult?.asOfDate || null,
    totalPositionCapPct: resolvedTotalCapPct,
    totalCapSource: capResolved.totalCapSource,
    newOrderAllowed,
    existingExposurePct: round2(existingExposurePct),
    plannedNewPct: round2(plannedNewPct),
    combinedExposurePct,
    remainingTotalCapPct: remainingTotalNow(),
    existingHoldingsCount: holdings.length,
    existingCoreCount,
    plannedCoreCount,
    combinedCoreCount,
    existingIndepExposurePct: round2(existingIndepExposurePct),
    plannedIndepExposurePct: round2(plannedIndepExposurePct),
    combinedIndepExposurePct,
    existingHoldings: holdings,
    allocations,
    squeezeOutList,
    avoidList,
    watchList,
    themeExposure,
    caps: {
      totalPositionCapPct: resolvedTotalCapPct,
      maxSinglePct,
      maxCoreCount,
      maxThemePct,
      maxIndepSinglePct,
      maxIndepTotalPct,
      maxChase5dPct,
      maxChase5dPct20cm,
    },
    warnings,
  };
}

module.exports = {
  DEFAULT_QUOTA_CONFIG,
  CHANNEL_LABELS,
  SQUEEZE_OUT_REASONS,
  VETO_REASON_LABELS,
  buildPortfolioQuotaPlan,
  resolveTotalPositionCapPct,
  extractCandidatesFromScanResult,
};
