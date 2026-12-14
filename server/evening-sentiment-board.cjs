'use strict';

/**
 * 黑底《晚间调研纪要 & 三情景增量市值看板》后端引擎
 * （Wave 1 · P0-2 · server/evening-sentiment-board.cjs）
 *
 * 架构设计（混合双层）：
 * 1. 零 LLM 确定性秒出层（<50ms）：
 *    - 「舆情热度 TOP10 × 当日核心股涨跌幅背离雷达」（热度前5且核心股均跌<=-1%或显著跑输基准点亮预期差背离雷达）
 *    - 「同日风险/减持/问询/澄清公告并排对冲」（复用 HARD_VETO_CATALYST_RISK_RE）
 *    - 「涨停盘口遥测胶囊」（首封秒级时刻 / 炸板次数 / 封单额(亿) / 连板数）
 * 2. 单次 LLM 提纯层（点击生成或定时触发）：
 *    - 基于催化池 Top 15 话题簇，单次调用已配置 AI 模型产出 Top 8–12 事件卡（利好/利空/关注、材料摘要、三段式智能点评、估值模型与参数种子）
 *    - 100% 确定性估值引擎重算（estimateCatalystValuation + cn-market-cap-contract，零 LLM 心算）
 *    - 原子落盘至 market_packets/YYYY-MM-DD_evening_board.json
 * 3. B 类实证催化一键推送至 Intel Inbox 候选收件箱（严守 Diff 人工确认门）。
 */

const fs = require('node:fs');
const path = require('node:path');
const { PATHS } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { invokeModel, parseJsonFromModelOutput } = require('./ai-provider.cjs');
const { publishEvent } = require('./event-bus.cjs');
const {
  isResearchInstallerMode,
  stageCatalystToIntelInbox,
} = require('./intel-hub.cjs');
const {
  FINE_CONCEPT_RULES,
  getDailyCatalystPool,
  readCachedCatalystPool,
} = require('./daily-catalyst-pool.cjs');
const {
  MODEL_TYPES,
  MODEL_CATALOG,
  estimateCatalystValuation,
  scanRiskAnnouncementHedge,
} = require('./catalyst-valuation-estimator.cjs');

const SCHEMA_VERSION = '1.0';
const VALID_DIRECTIONS = new Set(['利好', '利空', '关注']);

function todayShanghaiISO() {
  return new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10);
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

function getEveningBoardFilePath(tradeDate, options = {}) {
  const date = String(tradeDate || todayShanghaiISO()).replace(/[^0-9-]/g, '');
  const dir = path.resolve(String(options.packetsDir || PATHS.packetsDir));
  const suffix = options.researchEditionFile === true ? '_evening_board.research.json' : '_evening_board.json';
  return path.join(dir, `${date}${suffix}`);
}

function readCachedEveningBoard(tradeDate, options = {}) {
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const primaryPath = getEveningBoardFilePath(tradeDate, {
    ...options,
    researchEditionFile: researchMode,
  });
  const fallbackPath = getEveningBoardFilePath(tradeDate, {
    ...options,
    researchEditionFile: !researchMode,
  });
  const candidatePaths = fs.existsSync(primaryPath)
    ? [primaryPath]
    : fs.existsSync(fallbackPath)
    ? [fallbackPath]
    : [];
  if (candidatePaths.length === 0) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(candidatePaths[0], 'utf8'));
    if (researchMode && parsed && typeof parsed === 'object') {
      const hasPrivateZsxq =
        parsed.privateArchiveIsolated !== true ||
        parsed.zsxqTodayAvailable === true ||
        parsed.poolMeta?.privateArchiveIsolated !== true;
      if (hasPrivateZsxq) {
        return null;
      }
      return {
        ...parsed,
        privateArchiveIsolated: true,
        poolMeta: parsed.poolMeta ? { ...parsed.poolMeta, privateArchiveIsolated: true, archiveBaseDir: null } : null,
      };
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeEveningBoard(board, options = {}) {
  const researchMode = isResearchInstallerMode(
    options.isResearchInstaller !== undefined ? options.isResearchInstaller : board?.privateArchiveIsolated
  );
  const filePath = getEveningBoardFilePath(board.tradeDate, {
    ...options,
    researchEditionFile: researchMode,
  });
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  atomicWriteFileSync(filePath, JSON.stringify(board, null, 2) + '\n', 'utf8');
  return filePath;
}

function loadMarketPacketForDate(tradeDate, options = {}) {
  if (options.packet && typeof options.packet === 'object') return options.packet;
  const date = String(tradeDate || todayShanghaiISO()).replace(/[^0-9-]/g, '');
  const candidates = [];
  if (options.packetsDir) {
    candidates.push(path.join(path.resolve(String(options.packetsDir)), `${date}_intraday_packet.json`));
  }
  candidates.push(path.join(PATHS.packetsDir, `${date}_intraday_packet.json`));
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        return JSON.parse(fs.readFileSync(p, 'utf8'));
      } catch {
        // ignore corrupted packet
      }
    }
  }
  return null;
}

/**
 * 从 marketPacket 与可选外部报价表提取涨停盘口遥测胶囊与个股收盘涨跌幅索引
 */
function extractStockTelemetryIndex(packet = null, stockQuotesMap = null) {
  const byCode = new Map();
  const byName = new Map();

  const upsert = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    const code = String(raw.code || '').replace(/[^\d]/g, '').slice(-6);
    const name = String(raw.name || '').trim();
    if (!code && !name) return;

    const existing = (code && byCode.get(code)) || (name && byName.get(name)) || {};
    const merged = {
      code: code || existing.code || '',
      name: name || existing.name || '',
      pct: numOrNull(raw.pct ?? raw.changePct ?? raw.dailyAuth?.pct ?? raw.intraday?.closePct) ?? existing.pct ?? null,
      price: numOrNull(raw.price ?? raw.close ?? raw.dailyAuth?.close) ?? existing.price ?? null,
      amountYi: numOrNull(raw.amountYi ?? raw.dailyAuth?.amountYi) ?? existing.amountYi ?? null,
      turnoverPct: numOrNull(raw.turnoverPct ?? raw.hsl) ?? existing.turnoverPct ?? null,
      marketCapYi: numOrNull(raw.marketCapYi ?? raw.totalCapYi ?? raw.zszYi) ?? existing.marketCapYi ?? null,
      limitStatus: raw.limitStatus || existing.limitStatus || 'normal',
      lbc: numOrNull(raw.lbc ?? raw.boards) ?? existing.lbc ?? null,
      stat: raw.stat || existing.stat || null,
      firstSealTime: raw.firstSealTime || existing.firstSealTime || null,
      lastSealTime: raw.lastSealTime || existing.lastSealTime || null,
      openCount: numOrNull(raw.openCount ?? raw.zbc) ?? existing.openCount ?? null,
      sealAmtYi: numOrNull(raw.sealAmtYi ?? raw.sealFundYi ?? raw.fdzjYi) ?? existing.sealAmtYi ?? null,
      boardStyle: raw.boardStyle || existing.boardStyle || null,
      industry: raw.industry || existing.industry || null,
    };

    if (merged.code) byCode.set(merged.code, merged);
    if (merged.name) byName.set(merged.name, merged);
  };

  if (packet && typeof packet === 'object') {
    for (const s of packet.watchStocks || []) {
      upsert({ ...s, limitStatus: 'normal' });
    }
    for (const s of packet.dynamicCoreStocks || []) {
      upsert({ ...s, limitStatus: s.limitStatus || 'normal' });
    }
    const lp = packet.limitPools || {};
    for (const group of lp.boardLadder || []) {
      for (const s of group.stocks || []) {
        upsert({ ...s, lbc: s.lbc ?? group.board, limitStatus: 'limit_up' });
      }
    }
    for (const s of lp.ztPool || []) {
      upsert({ ...s, limitStatus: 'limit_up' });
    }
    for (const s of lp.topLeaders || []) {
      upsert({ ...s, limitStatus: 'limit_up' });
    }
    for (const s of lp.zbSample || lp.zbPool || []) {
      upsert({ ...s, limitStatus: 'broken_board' });
    }
    for (const s of lp.dtStocks || lp.dtPool || []) {
      upsert({ ...s, limitStatus: 'limit_down' });
    }
    const thb = packet.trendHighBoardsSummary;
    if (thb && thb.available !== false) {
      for (const bucket of [thb.bucketA, thb.bucketB, thb.bucketC]) {
        for (const s of bucket || []) upsert(s);
      }
    }
  }

  if (stockQuotesMap && typeof stockQuotesMap === 'object') {
    const entries = stockQuotesMap instanceof Map ? [...stockQuotesMap.entries()] : Object.entries(stockQuotesMap);
    for (const [k, v] of entries) {
      if (typeof v === 'number') {
        const isCode = /^\d{6}$/.test(String(k));
        upsert(isCode ? { code: String(k), pct: v } : { name: String(k), pct: v });
      } else if (v && typeof v === 'object') {
        const isCode = /^\d{6}$/.test(String(k));
        upsert({
          ...(isCode ? { code: String(k) } : { name: String(k) }),
          ...v,
        });
      }
    }
  }

  // Extract benchmark index change % (上证指数 or first index)
  let benchmarkPct = null;
  let benchmarkName = '上证指数';
  if (Array.isArray(packet?.indices) && packet.indices.length > 0) {
    const sh = packet.indices.find((i) => i && (i.code === 'sh000001' || /上证指数/.test(String(i.name || '')))) || packet.indices[0];
    benchmarkPct = numOrNull(sh?.dailyAuth?.pct ?? sh?.intraday?.closePct);
    benchmarkName = sh?.name || '上证指数';
  }

  // Extract sector index pct map
  const sectorPcts = [];
  for (const list of [
    packet?.industryFlows?.topGainers,
    packet?.industryFlows?.topLosers,
    packet?.industryFlows?.industries,
    packet?.industryFlows?.sectors,
  ]) {
    if (!Array.isArray(list)) continue;
    for (const s of list) {
      if (!s || typeof s !== 'object') continue;
      const name = String(s.name || s.industry || s.sector || s.boardName || '').trim();
      const pct = numOrNull(s.pct ?? s.changePct ?? s.zdf ?? s.f3);
      if (name && pct !== null) sectorPcts.push({ name, pct });
    }
  }

  const lookup = ({ code = '', name = '' } = {}) => {
    const c = String(code || '').replace(/[^\d]/g, '').slice(-6);
    const n = String(name || '').trim();
    return (c && byCode.get(c)) || (n && byName.get(n)) || null;
  };

  return {
    byCode,
    byName,
    lookup,
    benchmarkPct,
    benchmarkName,
    sectorPcts,
  };
}

function formatTelemetryCapsule(tel) {
  if (!tel) return null;
  const hasLimitMeta =
    tel.limitStatus === 'limit_up' ||
    tel.limitStatus === 'broken_board' ||
    tel.limitStatus === 'limit_down' ||
    tel.firstSealTime ||
    tel.lbc;
  return {
    code: tel.code,
    name: tel.name,
    pct: tel.pct,
    price: tel.price,
    amountYi: tel.amountYi,
    turnoverPct: tel.turnoverPct,
    marketCapYi: tel.marketCapYi,
    limitStatus: tel.limitStatus,
    lbc: tel.lbc,
    stat: tel.stat,
    firstSealTime: tel.firstSealTime,
    lastSealTime: tel.lastSealTime,
    openCount: tel.openCount,
    sealAmtYi: tel.sealAmtYi,
    boardStyle: tel.boardStyle,
    hasLimitTelemetry: Boolean(hasLimitMeta),
    capsuleText: [
      tel.lbc ? `${tel.lbc}板` : tel.limitStatus === 'broken_board' ? '炸板' : tel.limitStatus === 'limit_down' ? '跌停' : null,
      tel.firstSealTime ? `首封 ${tel.firstSealTime}` : null,
      tel.openCount !== null && tel.openCount !== undefined ? `炸板 ${tel.openCount}次` : null,
      tel.sealAmtYi !== null && tel.sealAmtYi !== undefined ? `封单 ${tel.sealAmtYi.toFixed(2)}亿` : null,
      tel.amountYi !== null && tel.amountYi !== undefined ? `成交 ${tel.amountYi.toFixed(2)}亿` : null,
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

/**
 * 零 LLM 确定性模块（秒级先出）：
 * - 舆情热度 TOP10 × 核心股当日涨跌幅背离雷达
 * - 同日风险/减持/问询/澄清公告全量冷水池
 * - 涨停盘口遥测摘要
 */
function buildDeterministicEveningLayer({
  catalystPool,
  packet = null,
  stockQuotesMap = null,
  announcements = [],
} = {}) {
  const pool = catalystPool || { tradeDate: todayShanghaiISO(), clusters: [], items: [] };
  const telemetryIdx = extractStockTelemetryIndex(packet, stockQuotesMap);

  // 1) Heat TOP 10 × Core Stock Intraday Pct Divergence Radar
  const clusters = Array.isArray(pool.clusters) ? pool.clusters : [];
  const top10Clusters = clusters.slice(0, 10);
  const maxHeat = Math.max(
    1,
    ...top10Clusters.map((c) => Number(c.mentionCount || 0) * 0.6 + Number(c.dedupedItemCount || 0) * 1.4)
  );

  const ruleByConcept = new Map(FINE_CONCEPT_RULES.map((r) => [r.concept, r]));

  const heatDivergenceRadar = top10Clusters.map((cl, idx) => {
    const rank = idx + 1;
    const heatScore = round2(Number(cl.mentionCount || 0) * 0.6 + Number(cl.dedupedItemCount || 0) * 1.4);
    const heatPct = Math.round((heatScore / maxHeat) * 100);

    // Gather candidate core stocks: cluster stocks first, then canonical concept rule stocks that have quote/telemetry
    const candidateMap = new Map();
    for (const s of cl.stocks || []) {
      const k = s.code || s.name;
      if (k && !candidateMap.has(k)) candidateMap.set(k, { code: s.code || '', name: s.name || '' });
    }
    const rule = cl.canonicalConcept ? ruleByConcept.get(cl.canonicalConcept) : null;
    if (rule) {
      for (const s of rule.stocks) {
        const tel = telemetryIdx.lookup(s);
        const k = s.code || s.name;
        if (tel && !candidateMap.has(k)) {
          candidateMap.set(k, { code: s.code, name: s.name });
        }
      }
    }

    const coreStocks = [];
    for (const st of candidateMap.values()) {
      const tel = telemetryIdx.lookup(st);
      if (tel) {
        coreStocks.push({
          code: tel.code || st.code,
          name: tel.name || st.name,
          pct: tel.pct,
          price: tel.price,
          amountYi: tel.amountYi,
          limitStatus: tel.limitStatus,
          lbc: tel.lbc,
          firstSealTime: tel.firstSealTime,
          openCount: tel.openCount,
          sealAmtYi: tel.sealAmtYi,
        });
      }
    }
    // Sort quoted core stocks: limit_up / largest turnover / most negative (for visibility)
    coreStocks.sort((a, b) => (b.amountYi || 0) - (a.amountYi || 0));
    const quotedStocks = coreStocks.filter((s) => s.pct !== null).slice(0, 6);

    // If no individual quotes found, keep top mentioned stock names (pct: null)
    const displayStocks =
      quotedStocks.length > 0
        ? quotedStocks
        : [...candidateMap.values()].slice(0, 4).map((s) => ({
            code: s.code,
            name: s.name,
            pct: null,
            price: null,
            limitStatus: 'normal',
          }));

    const avgCorePct =
      quotedStocks.length > 0
        ? round2(quotedStocks.reduce((sum, s) => sum + s.pct, 0) / quotedStocks.length)
        : null;

    const relativeToBenchmarkPct =
      avgCorePct !== null && telemetryIdx.benchmarkPct !== null
        ? round2(avgCorePct - telemetryIdx.benchmarkPct)
        : null;

    // Divergence radar rule: Top 5 heat AND avgCorePct <= -1.0% (or significantly underperforms benchmark <= -1.5%)
    const isExpectationGapDivergence =
      rank <= 5 &&
      avgCorePct !== null &&
      (avgCorePct <= -1.0 || (relativeToBenchmarkPct !== null && relativeToBenchmarkPct <= -1.5));

    const isConsensusOverheated = rank <= 5 && avgCorePct !== null && avgCorePct >= 3.5;

    let divergenceDirection = 'neutral';
    let divergenceBadge = null;
    let divergenceNote = '舆情热度与盘面表现基本匹配，继续跟踪量能与持续性。';

    if (isExpectationGapDivergence) {
      divergenceDirection = 'heat_high_price_down';
      divergenceBadge = '预期差背离雷达';
      const stockPreview = quotedStocks
        .slice(0, 3)
        .map((s) => `${s.name}(${s.pct >= 0 ? '+' : ''}${s.pct.toFixed(2)}%)`)
        .join('、');
      divergenceNote = `热度第 ${rank}（提及 ${cl.mentionCount} 次 / 去重 ${cl.dedupedItemCount} 条）但核心股均跌 ${avgCorePct.toFixed(2)}%（${stockPreview}），舆情高密与股价滞涨/杀跌背离，重点观察次日资金回流确认。`;
    } else if (isConsensusOverheated) {
      divergenceDirection = 'heat_high_price_up';
      divergenceBadge = '高热一致·防透支';
      divergenceNote = `热度第 ${rank} 且核心代表股均涨 +${avgCorePct.toFixed(2)}%，短线共识已充分定价，谨防次日高开兑现与缩圈分歧。`;
    } else if (avgCorePct === null) {
      divergenceNote = '当日行情包未覆盖该方向核心股收盘涨跌幅，仅展示舆情热度与催化分级。';
    }

    return {
      rank,
      clusterId: cl.clusterId,
      theme: cl.theme,
      mentionCount: cl.mentionCount,
      dedupedCount: cl.dedupedItemCount,
      heatScore,
      heatPct,
      tier: cl.tier,
      tierLabel: cl.tierLabel,
      matchedCardIds: (cl.matchedCognitionCards || []).map((c) => c.id),
      sourceIds: (cl.itemIds || []).slice(0, 6),
      periods: cl.periods || { pre_market: 0, intraday: 0, post_market: 0 },
      coreStocks: displayStocks,
      avgCorePct,
      benchmarkName: telemetryIdx.benchmarkName,
      benchmarkPct: telemetryIdx.benchmarkPct,
      relativeToBenchmarkPct,
      divergenceAlert: isExpectationGapDivergence,
      divergenceDirection,
      divergenceBadge,
      divergenceNote,
    };
  });

  // 2) Same-day risk / reduction / inquiry / clarification announcement hedge pool
  const riskHedgeGlobal = scanRiskAnnouncementHedge({
    items: pool.items || [],
    announcements: announcements || [],
  });

  // 3) Limit telemetry summary from marketPacket
  const lp = packet?.limitPools || null;
  const highlightedCapsules = [...telemetryIdx.byCode.values()]
    .filter((t) => t.limitStatus === 'limit_up' || t.limitStatus === 'broken_board' || t.limitStatus === 'limit_down')
    .sort((a, b) => (b.lbc || 0) - (a.lbc || 0) || (b.amountYi || 0) - (a.amountYi || 0))
    .slice(0, 20)
    .map(formatTelemetryCapsule);

  const limitTelemetrySummary = {
    available: Boolean(lp),
    ztCount: lp?.ztCount ?? null,
    zbCount: lp?.zbCount ?? null,
    dtCount: lp?.dtCount ?? null,
    sealRatePct: lp?.sealRatePct ?? null,
    burstRatePct: lp?.burstRatePct ?? null,
    maxBoard: lp?.maxBoard ?? null,
    highlightedCapsules,
  };

  // 4) Zero-LLM deterministic preview cards (so UI shows full structure immediately before clicking LLM)
  const deterministicCards = top10Clusters.map((cl, idx) => {
    const relatedStocks = (cl.stocks || []).slice(0, 5).map((st) => {
      const tel = telemetryIdx.lookup(st);
      return {
        code: tel?.code || st.code || '',
        name: tel?.name || st.name || '',
        pct: tel?.pct ?? null,
        price: tel?.price ?? null,
        telemetry: tel ? formatTelemetryCapsule(tel) : null,
      };
    });

    const cardRiskAlerts = [];
    const seenRisk = new Set();
    for (const st of relatedStocks) {
      const h = scanRiskAnnouncementHedge({
        stockCode: st.code,
        stockName: st.name,
        items: pool.items || [],
        announcements: announcements || [],
      });
      for (const a of h.alerts) {
        const k = `${a.code}:${a.title}`;
        if (!seenRisk.has(k)) {
          seenRisk.add(k);
          cardRiskAlerts.push(a);
        }
      }
    }

    const hasHardRisk = cardRiskAlerts.some((a) => a.hardVeto);
    const radarRow = heatDivergenceRadar[idx];
    const direction =
      hasHardRisk && radarRow?.avgCorePct !== null && radarRow.avgCorePct <= -3
        ? '利空'
        : cl.tier === 'A' || cl.tier === 'B'
        ? '利好'
        : '关注';

    return {
      id: `det_${String(idx + 1).padStart(2, '0')}`,
      clusterId: cl.clusterId,
      title: `${cl.theme}（${cl.mentionCount}次提及 / ${cl.dedupedItemCount}条去重）`,
      direction,
      theme: cl.theme,
      concepts: [cl.theme],
      evidenceTier: cl.tier,
      tierLabel: cl.tierLabel,
      matchedCognitionCards: cl.matchedCognitionCards || [],
      sourceIds: (cl.itemIds || []).slice(0, 6),
      availableAt: cl.latestAvailableAt || pool.pitAudit?.pitCutoff || null,
      materialSummary: cl.summary || (cl.topEvidence || []).map((e) => e.title).join('；'),
      smartCommentary: {
        marginalDelta: `当日催化池捕获 ${cl.mentionCount} 次提及（盘前 ${cl.periods?.pre_market || 0} / 盘中 ${cl.periods?.intraday || 0} / 盘后 ${cl.periods?.post_market || 0}），定性为 ${cl.tierLabel}。`,
        industryTransmission: relatedStocks.length
          ? `高频映射标的：${relatedStocks.map((s) => `${s.name}${s.pct !== null ? `(${s.pct >= 0 ? '+' : ''}${s.pct.toFixed(2)}%)` : ''}`).join('、')}。`
          : '待点击「生成晚间定价看板（单次 LLM）」提炼产业链传导细节。',
        expectationGapAndRisk:
          cardRiskAlerts.length > 0
            ? `同日检出 ${cardRiskAlerts.length} 条风险/减持/澄清预警，严禁无视冷水追高。`
            : radarRow?.divergenceNote || '尚未运行单次 LLM 深度点评，可点击上方按钮提纯三段点评与三情景估值种子。',
      },
      relatedStocks,
      riskHedges: cardRiskAlerts,
      valuationSeed: null,
      valuationResult: null,
      canStageToCognition: cl.tier === 'B',
      stagePayload: cl.stagePayload || null,
      isDeterministicPreview: true,
    };
  });

  return {
    heatDivergenceRadar,
    divergenceAlertCount: heatDivergenceRadar.filter((r) => r.divergenceAlert).length,
    riskHedgeFeed: riskHedgeGlobal.alerts,
    riskHedgeSummary: {
      hasRisk: riskHedgeGlobal.hasRisk,
      hardVetoTriggered: riskHedgeGlobal.hardVetoTriggered,
      totalRiskCount: riskHedgeGlobal.alerts.length,
      hardVetoCount: riskHedgeGlobal.alerts.filter((a) => a.hardVeto).length,
      matchedKeywords: riskHedgeGlobal.matchedKeywords,
    },
    limitTelemetrySummary,
    deterministicCards,
    telemetryIdx,
  };
}

function buildEveningLlmPrompt(pool, deterministicLayer) {
  const top15Clusters = (pool.clusters || []).slice(0, 15);
  const evidenceMap = new Map((pool.items || []).map((it) => [it.id, it]));

  const clusterDigest = top15Clusters
    .map((cl, idx) => {
      const evLines = (cl.itemIds || [])
        .slice(0, 4)
        .map((sid) => {
          const ev = evidenceMap.get(sid);
          return ev ? `  - [${ev.id}] (${ev.period} ${ev.availableAt?.slice(11, 16) || ''}) ${ev.title}：${ev.snippet}` : null;
        })
        .filter(Boolean)
        .join('\n');
      const radar = deterministicLayer.heatDivergenceRadar.find((r) => r.clusterId === cl.clusterId);
      const stockCtx = radar?.coreStocks?.length
        ? radar.coreStocks
            .map((s) => `${s.name}(${s.code || ''}${s.pct !== null ? `, 收盘${s.pct >= 0 ? '+' : ''}${s.pct}%` : ''}${s.lbc ? `, ${s.lbc}板` : ''})`)
            .join('、')
        : (cl.stocks || []).slice(0, 5).map((s) => s.name).join('、');

      return `### 簇 ${idx + 1} [${cl.clusterId}] ${cl.theme} | 热度 ${cl.mentionCount}次/${cl.dedupedItemCount}条 | 定性 ${cl.tierLabel}${cl.matchedCognitionCards?.length ? ` (${cl.matchedCognitionCards.map((c) => c.id).join('/')})` : ''}\n- 关联标的与盘面：${stockCtx || '无'}\n${evLines}`;
    })
    .join('\n\n');

  const riskLines = (deterministicLayer.riskHedgeFeed || [])
    .slice(0, 12)
    .map((r) => `- [${r.sourceId || 'RISK'}] ${r.name || ''}(${r.code || ''}) ${r.title} [关键词: ${r.matchedKeywords.join('/')}]`)
    .join('\n');

  const systemPrompt = `你是顶级买方二级投研晚间调研纪要定价分析师。你的任务是将过去 24 小时 (${pool.window?.start} 至 ${pool.window?.end}) 的催化证据池提纯为「黑底晚间定价看板」Top 8–12 张高密度事件卡。

【严格工程与合规红线】
1. 去荐股化：严禁输出"立即买入/满仓/目标价XX元/强烈推荐"等荐股指令，仅做客观边际增量、产业链传导、预期差与风险对冲分析；
2. 严禁编造不存在的数据、金额或来源编号，所有事实必须引用输入中的 [Sxx] 编号；
3. 零 LLM 估值心算：对可做定量增量市值测算的事件，你只输出 valuationSeed（模型分型 + 公告披露事实 + 悲观/中性/乐观参数种子），最终增量市值与涨跌幅百分比全部由后端确定性引擎计算；
4. 四类估值模型分型：
   - order_capacity（订单/产能扩张）：需给 incrementalRevenueYi, netMargin(0-1), equityRatio(0-1), targetPE, uncertaintyDiscount(0.2-0.5)
   - cash_ma（现金并购净值）：需给 targetNetProfitYi, targetPE, acquireRatio(0-1), cashConsiderationYi（严禁漏填现金对价）
   - one_off_gain（一次性处置损益）：需给 oneOffNetProfitYi, realizationDiscount(0-0.5)（后端硬锁 1.0x，禁止填持续PE）
   - valuation_stress（高估值透支压力测试）：需给 stressedProfitYi, conservativePE
5. 必须输出严格合法的单个 JSON 对象，不要包含任何 Markdown 之外的多余解释。`;

  const userPrompt = `交易日：${pool.tradeDate}（阶段：${pool.stageLabel}）
大盘基准：${deterministicLayer.heatDivergenceRadar[0]?.benchmarkName || '上证指数'} ${deterministicLayer.heatDivergenceRadar[0]?.benchmarkPct ?? '未知'}%

【Top 15 催化话题簇】
${clusterDigest}

【同日风险/减持/问询/澄清冷水池】
${riskLines || '暂无'}

请输出 JSON：
{
  "boardHeadline": "一句话总结今晚机构舆情核心主线与最大预期差",
  "eventCards": [
    {
      "id": "evt_01",
      "clusterId": "CL01",
      "title": "事件卡标题（精炼直出核心事件）",
      "direction": "利好 | 利空 | 关注",
      "theme": "对应细分题材名",
      "concepts": ["细分概念1"],
      "sourceIds": ["S01", "S02"],
      "materialSummary": "客观硬事实摘要（附关键数据与 [Sxx] 编号）",
      "smartCommentary": {
        "marginalDelta": "① 边际增量是什么",
        "industryTransmission": "② 产业链传导路径与核心映射标的",
        "expectationGapAndRisk": "③ 预期差位置与兑现/减持/澄清冷水提醒"
      },
      "relatedStocks": [{ "code": "603232", "name": "格尔软件", "roleHint": "核心映射/观察锚" }],
      "valuationSeed": null
    }
  ]
}
注意：请产出 8 到 12 张 eventCards（若输入簇少于 8 个则按实际覆盖输出），对具备清晰订单/并购/一次性损益/高估值压力数据的核心卡提供完整 valuationSeed。`;

  return { systemPrompt, userPrompt };
}

function hydrateEventCard(rawCard, idx, { pool, telemetryIdx, announcements = [] }) {
  const cluster =
    (pool.clusters || []).find((c) => c.clusterId === rawCard.clusterId || c.theme === rawCard.theme) || null;
  const direction = VALID_DIRECTIONS.has(rawCard.direction) ? rawCard.direction : '关注';
  const sourceIds = Array.isArray(rawCard.sourceIds) && rawCard.sourceIds.length > 0
    ? rawCard.sourceIds.map((s) => String(s || '').trim()).filter(Boolean)
    : (cluster?.itemIds || []).slice(0, 5);

  const rawStocks = Array.isArray(rawCard.relatedStocks) && rawCard.relatedStocks.length > 0
    ? rawCard.relatedStocks
    : (cluster?.stocks || []).slice(0, 5);

  const relatedStocks = rawStocks.slice(0, 6).map((s) => {
    const obj = typeof s === 'string' ? { name: s } : s || {};
    const tel = telemetryIdx.lookup(obj);
    return {
      code: tel?.code || String(obj.code || '').replace(/[^\d]/g, '').slice(-6),
      name: tel?.name || String(obj.name || '').trim(),
      roleHint: obj.roleHint ? String(obj.roleHint) : null,
      pct: tel?.pct ?? null,
      price: tel?.price ?? null,
      telemetry: tel ? formatTelemetryCapsule(tel) : null,
    };
  }).filter((s) => s.code || s.name);

  // Side-by-side red-box risk announcement hedge for all related stocks
  const riskHedges = [];
  const seenRisk = new Set();
  for (const st of relatedStocks) {
    const h = scanRiskAnnouncementHedge({
      stockCode: st.code,
      stockName: st.name,
      items: pool.items || [],
      announcements,
    });
    for (const a of h.alerts) {
      const k = `${a.code}:${a.title}`;
      if (!seenRisk.has(k)) {
        seenRisk.add(k);
        riskHedges.push(a);
      }
    }
  }

  // Deterministic valuation execution from LLM seed (ZERO LLM ARITHMETIC!)
  let valuationSeed = rawCard.valuationSeed && typeof rawCard.valuationSeed === 'object' ? rawCard.valuationSeed : null;
  let valuationResult = null;
  let valuationError = null;
  if (valuationSeed && valuationSeed.modelType) {
    const targetStock =
      telemetryIdx.lookup({ code: valuationSeed.stockCode, name: valuationSeed.stockName }) ||
      (relatedStocks[0] ? telemetryIdx.lookup(relatedStocks[0]) : null);
    const enrichedSeed = {
      ...valuationSeed,
      stockCode: valuationSeed.stockCode || targetStock?.code || relatedStocks[0]?.code || '',
      stockName: valuationSeed.stockName || targetStock?.name || relatedStocks[0]?.name || '',
      baseMarketCapYi: valuationSeed.baseMarketCapYi ?? targetStock?.marketCapYi ?? null,
      closePrice: valuationSeed.closePrice ?? targetStock?.price ?? null,
      catalystItems: pool.items || [],
      announcements,
    };
    try {
      valuationResult = estimateCatalystValuation(enrichedSeed);
      valuationSeed = {
        modelType: valuationResult.modelType,
        stockCode: valuationResult.stockCode,
        stockName: valuationResult.stockName,
        baseMarketCapYi: valuationResult.baseMarketCapYi,
        closePrice: enrichedSeed.closePrice,
        disclosedFacts: valuationResult.disclosedFacts,
        scenarios: {
          pessimistic: valuationResult.scenarios.pessimistic.inputs,
          neutral: valuationResult.scenarios.neutral.inputs,
          optimistic: valuationResult.scenarios.optimistic.inputs,
        },
      };
    } catch (err) {
      valuationError = err.message;
    }
  }

  const evidenceTier = cluster?.tier || (sourceIds.length > 0 ? 'B' : 'C');
  const tierLabel =
    evidenceTier === 'A'
      ? 'A类·库内认知有根'
      : evidenceTier === 'B'
      ? 'B类·当日新增实证催化'
      : 'C类·纯筹码博弈';
  const matchedCognitionCards = cluster?.matchedCognitionCards || [];
  const availableAt = cluster?.latestAvailableAt || pool.pitAudit?.pitCutoff || null;
  const sc = rawCard.smartCommentary && typeof rawCard.smartCommentary === 'object' ? rawCard.smartCommentary : {};

  return {
    id: String(rawCard.id || `evt_${String(idx + 1).padStart(2, '0')}`),
    clusterId: cluster?.clusterId || rawCard.clusterId || null,
    title: String(rawCard.title || cluster?.theme || `晚间催化事件 ${idx + 1}`).trim(),
    direction,
    theme: String(rawCard.theme || cluster?.theme || '综合催化').trim(),
    concepts: Array.isArray(rawCard.concepts) && rawCard.concepts.length > 0
      ? rawCard.concepts.map((c) => String(c).trim()).filter(Boolean)
      : [String(rawCard.theme || cluster?.theme || '综合催化')],
    evidenceTier,
    tierLabel,
    matchedCognitionCards,
    sourceIds,
    availableAt,
    materialSummary: String(rawCard.materialSummary || cluster?.summary || '').trim(),
    smartCommentary: {
      marginalDelta: String(sc.marginalDelta || '').trim(),
      industryTransmission: String(sc.industryTransmission || '').trim(),
      expectationGapAndRisk: String(sc.expectationGapAndRisk || '').trim(),
    },
    relatedStocks,
    riskHedges,
    valuationSeed,
    valuationResult,
    ...(valuationError ? { valuationError } : {}),
    canStageToCognition: evidenceTier === 'B',
    stagePayload:
      evidenceTier === 'B'
        ? {
            tradeDate: pool.tradeDate,
            eventId: String(rawCard.id || `evt_${String(idx + 1).padStart(2, '0')}`),
            clusterId: cluster?.clusterId || rawCard.clusterId || null,
            clusterKey: cluster?.clusterId || rawCard.clusterId || `${String(rawCard.theme || cluster?.theme || '').trim()}::${String(rawCard.title || cluster?.theme || '').trim()}`,
            title: String(rawCard.title || cluster?.theme || '').trim(),
            theme: String(rawCard.theme || cluster?.theme || '').trim(),
            categoryTag: String(rawCard.theme || cluster?.theme || 'B类实证催化').trim(),
            evidenceTier: 'B',
            sourceIds,
            availableAt,
            materialSummary: String(rawCard.materialSummary || cluster?.summary || '').trim(),
            smartCommentary: {
              marginalDelta: String(sc.marginalDelta || '').trim(),
              industryTransmission: String(sc.industryTransmission || '').trim(),
              expectationGapAndRisk: String(sc.expectationGapAndRisk || '').trim(),
            },
            relatedStocks: relatedStocks.map((s) => ({ code: s.code, name: s.name })),
          }
        : null,
    isDeterministicPreview: false,
  };
}

/**
 * 读取晚间定价看板（零 LLM 秒出热度背离雷达 + 风险公告对冲 + 遥测胶囊；若已生成 LLM 事件卡则合并返回）
 */
async function getEveningSentimentBoard(tradeDate, options = {}) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate || '').trim())
    ? String(tradeDate).trim()
    : todayShanghaiISO();
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const pool =
    options.catalystPool ||
    (await getDailyCatalystPool(date, {
      ...options,
      isResearchInstaller: researchMode,
    }));
  const packet = loadMarketPacketForDate(date, options);
  const det = buildDeterministicEveningLayer({
    catalystPool: pool,
    packet,
    stockQuotesMap: options.stockQuotesMap,
    announcements: options.announcements,
  });

  const cached = !options.ignoreCache ? readCachedEveningBoard(date, options) : null;
  const stageCompatible = !cached?.stage || !pool?.stage || cached.stage === pool.stage;
  const hasFreshLlmCards = Boolean(
    cached &&
      stageCompatible &&
      cached.llmDistilled &&
      Array.isArray(cached.eventCards) &&
      cached.eventCards.length > 0
  );

  return {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    tradeDate: date,
    generatedAt: hasFreshLlmCards ? cached.generatedAt : nowOffsetISO(),
    llmDistilled: hasFreshLlmCards,
    llmMeta: hasFreshLlmCards ? cached.llmMeta : null,
    boardHeadline: hasFreshLlmCards
      ? cached.boardHeadline
      : `${date} 零 LLM 实时舆情雷达就绪（${pool.stageLabel} · ${det.divergenceAlertCount} 个预期差背离方向 · ${det.riskHedgeSummary.totalRiskCount} 条同日风险预警）`,
    stage: pool.stage,
    stageLabel: pool.stageLabel,
    zsxqTodayAvailable: pool.zsxqTodayAvailable,
    zsxqTodayPending: pool.zsxqTodayPending,
    privateArchiveIsolated: researchMode,
    window: pool.window,
    pitAudit: pool.pitAudit,
    periodCounts: pool.periodCounts,
    poolMeta: {
      totalVisibleItems: pool.pitAudit?.visibleCount ?? 0,
      evidenceCount: pool.items?.length ?? 0,
      clusterCount: pool.clusters?.length ?? 0,
      tierCounts: pool.tierCounts,
      clusteringBackend: pool.clusteringMeta?.backend || 'unknown',
      privateArchiveIsolated: researchMode,
      archiveBaseDir: researchMode ? null : pool.archiveBaseDir,
    },
    heatDivergenceRadar: det.heatDivergenceRadar,
    divergenceAlertCount: det.divergenceAlertCount,
    riskHedgeFeed: det.riskHedgeFeed,
    riskHedgeSummary: det.riskHedgeSummary,
    limitTelemetrySummary: det.limitTelemetrySummary,
    eventCards: hasFreshLlmCards ? cached.eventCards : det.deterministicCards,
    modelCatalog: MODEL_CATALOG,
  };
}

/**
 * 执行单次 LLM 提纯 + 确定性三情景估值算账 + 原子落盘 market_packets/YYYY-MM-DD_evening_board.json
 */
async function generateEveningSentimentBoard(tradeDate, options = {}) {
  const t0 = Date.now();
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(tradeDate || '').trim())
    ? String(tradeDate).trim()
    : todayShanghaiISO();
  const researchMode = isResearchInstallerMode(options.isResearchInstaller);
  const pool =
    options.catalystPool ||
    (await getDailyCatalystPool(date, {
      ...options,
      isResearchInstaller: researchMode,
    }));
  const packet = loadMarketPacketForDate(date, options);
  const det = buildDeterministicEveningLayer({
    catalystPool: pool,
    packet,
    stockQuotesMap: options.stockQuotesMap,
    announcements: options.announcements,
  });

  let eventCards = det.deterministicCards;
  let boardHeadline = `${date} 晚间调研纪要定价看板（${pool.stageLabel}）`;
  let llmDistilled = false;
  let llmMeta = null;

  if (!options.deterministicOnly) {
    const { systemPrompt, userPrompt } = buildEveningLlmPrompt(pool, det);
    const callModel = typeof options.invokeModelFn === 'function' ? options.invokeModelFn : invokeModel;
    const llmRes = await callModel({
      systemPrompt,
      userPrompt,
      providerOverride: options.provider,
      expectJson: true,
      taskType: 'evening_sentiment_board',
      maxTokens: options.maxTokens || 5500,
    });
    const parsed = parseJsonFromModelOutput(llmRes?.rawText || llmRes?.text || '');
    const rawCards = Array.isArray(parsed?.eventCards) ? parsed.eventCards : [];
    if (rawCards.length === 0) {
      throw new Error('晚间定价看板单次 LLM 提纯未返回有效的 eventCards 数组');
    }

    eventCards = rawCards.slice(0, 12).map((rc, idx) =>
      hydrateEventCard(rc, idx, {
        pool,
        telemetryIdx: det.telemetryIdx,
        announcements: options.announcements || [],
      })
    );
    if (parsed.boardHeadline) boardHeadline = String(parsed.boardHeadline).trim();
    llmDistilled = true;
    llmMeta = {
      provider: llmRes?.provider || options.provider || 'configured',
      model: llmRes?.model || '',
      latencyMs: Date.now() - t0,
      cardCount: eventCards.length,
      valuationCardCount: eventCards.filter((c) => Boolean(c.valuationResult)).length,
    };
  }

  const board = {
    ok: true,
    schemaVersion: SCHEMA_VERSION,
    tradeDate: date,
    generatedAt: nowOffsetISO(),
    elapsedMs: Date.now() - t0,
    llmDistilled,
    llmMeta,
    boardHeadline,
    stage: pool.stage,
    stageLabel: pool.stageLabel,
    zsxqTodayAvailable: pool.zsxqTodayAvailable,
    zsxqTodayPending: pool.zsxqTodayPending,
    privateArchiveIsolated: researchMode,
    window: pool.window,
    pitAudit: pool.pitAudit,
    periodCounts: pool.periodCounts,
    poolMeta: {
      totalVisibleItems: pool.pitAudit?.visibleCount ?? 0,
      evidenceCount: pool.items?.length ?? 0,
      clusterCount: pool.clusters?.length ?? 0,
      tierCounts: pool.tierCounts,
      clusteringBackend: pool.clusteringMeta?.backend || 'unknown',
      privateArchiveIsolated: researchMode,
      archiveBaseDir: researchMode ? null : pool.archiveBaseDir,
    },
    heatDivergenceRadar: det.heatDivergenceRadar,
    divergenceAlertCount: det.divergenceAlertCount,
    riskHedgeFeed: det.riskHedgeFeed,
    riskHedgeSummary: det.riskHedgeSummary,
    limitTelemetrySummary: det.limitTelemetrySummary,
    eventCards,
    modelCatalog: MODEL_CATALOG,
  };

  if (options.persist !== false) {
    writeEveningBoard(board, options);
  }

  if (options.emitEvent !== false) {
    try {
      publishEvent('catalyst_pool_ready', {
        tradeDate: board.tradeDate,
        stage: board.stage,
        boardReady: true,
        llmDistilled: board.llmDistilled,
        cardCount: board.eventCards.length,
        divergenceAlertCount: board.divergenceAlertCount,
        generatedAt: board.generatedAt,
      });
    } catch {
      // non-fatal
    }
  }

  return board;
}

/**
 * 实时交互式四类三情景增量市值重算（纯确定性 <5ms，供 POST /api/intel/evening-board/estimate）
 */
function recalculateValuationEstimate(input = {}) {
  return estimateCatalystValuation(input);
}

/**
 * 将单张 B 类实证催化卡一键推送至 Intel Inbox 候选收件箱（Staging）
 */
function stageEveningCardToCognition(input = {}, options = {}) {
  const tradeDate = String(input.tradeDate || input.date || todayShanghaiISO()).slice(0, 10);
  let card = input.card && typeof input.card === 'object' ? input.card : null;

  if (!card && (input.cardId || input.eventId || input.clusterId)) {
    const targetId = String(input.cardId || input.eventId || input.clusterId).trim();
    const board = readCachedEveningBoard(tradeDate, options);
    if (board && Array.isArray(board.eventCards)) {
      card = board.eventCards.find((c) => c.id === targetId || c.clusterId === targetId) || null;
    }
    if (!card) {
      const pool = readCachedCatalystPool(tradeDate, options);
      const cl = pool?.clusters?.find((c) => c.clusterId === targetId);
      if (cl) card = cl.stagePayload || { ...cl, eventId: cl.clusterId, evidenceTier: cl.tier, tradeDate };
    }
  }

  const resolvedTier = String(
    input.evidenceTier || card?.evidenceTier || card?.tier || card?.stagePayload?.evidenceTier || 'B'
  )
    .trim()
    .toUpperCase();
  if (resolvedTier === 'C' && options.allowTierC !== true && input.allowTierC !== true) {
    const err = new Error('C类纯筹码博弈题材缺乏实证催化依据，禁止推送至认知库候选收件箱（evidenceTier=C）');
    err.code = 'TIER_C_STAGING_REJECTED';
    throw err;
  }

  const resolvedClusterId = String(
    input.clusterId || card?.clusterId || card?.stagePayload?.clusterId || ''
  ).trim();
  const resolvedTitle = String(
    input.title || card?.title || card?.stagePayload?.title || card?.theme || ''
  ).trim();
  const resolvedClusterKey = String(
    input.clusterKey ||
      card?.clusterKey ||
      card?.stagePayload?.clusterKey ||
      resolvedClusterId ||
      ''
  ).trim();

  const payload = card?.stagePayload
    ? {
        ...card.stagePayload,
        tradeDate,
        evidenceTier: resolvedTier,
        clusterId: resolvedClusterId || card.stagePayload.clusterId || null,
        clusterKey: resolvedClusterKey || card.stagePayload.clusterKey || null,
        allowTierC: options.allowTierC === true || input.allowTierC === true,
      }
    : {
        tradeDate,
        eventId: input.eventId || input.cardId || card?.id || card?.clusterId || '',
        clusterId: resolvedClusterId || null,
        clusterKey: resolvedClusterKey || null,
        title: resolvedTitle,
        theme: input.theme || card?.theme || '',
        categoryTag: input.categoryTag || card?.theme || 'B类实证催化',
        evidenceTier: resolvedTier,
        allowTierC: options.allowTierC === true || input.allowTierC === true,
        sourceIds: input.sourceIds || card?.sourceIds || [],
        availableAt: input.availableAt || card?.availableAt || `${tradeDate}T19:30:00+08:00`,
        materialSummary: input.materialSummary || input.facts || card?.materialSummary || card?.summary || '',
        smartCommentary: input.smartCommentary || card?.smartCommentary || null,
        relatedStocks: input.relatedStocks || card?.relatedStocks || [],
      };

  return stageCatalystToIntelInbox(payload, options);
}

module.exports = {
  SCHEMA_VERSION,
  MODEL_TYPES,
  MODEL_CATALOG,
  getEveningBoardFilePath,
  readCachedEveningBoard,
  writeEveningBoard,
  extractStockTelemetryIndex,
  buildDeterministicEveningLayer,
  getEveningSentimentBoard,
  generateEveningSentimentBoard,
  recalculateValuationEstimate,
  stageEveningCardToCognition,
};
