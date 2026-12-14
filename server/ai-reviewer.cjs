'use strict';

const { recordedAlertChecksForPacket } = require('./session-tracker/engine.cjs');
const { normalizeLegacyCheck } = require('./daily-review-anchors.cjs');

/**
 * 二级投研 · GPT / Gemini 真实分钟数据驱动的防幻觉日度复盘自动执行引擎
 */

const { invokeModel, parseJsonFromModelOutput, testProviderConnection, compactJson } = require('./ai-provider.cjs');
const {
  reconcileDailyReviewDraft,
  auditEtfClaimsInDraft,
  auditDailyReviewSidecar,
} = require('./reconcile-service.cjs');
const { hasCompleteBreadth } = require('./daily-market-breadth.cjs');
const { compileAgentMemoryContext } = require('./memory/index.cjs');
const {registerDailyEvidence, resolveDailyEvidence, evidenceResolver, cognitionRevision} = require('./kb/kb-daily-evidence.cjs');
const {hash, classify, positiveEvidenceSpan} = require('./kb/kb-evidence.cjs');
const { projectWorkspaceAt, isUsableCard, cardKnownAt } = require('./kb/kb-replay.cjs');
const { parseIntelCutoff, visibleByCutoff } = require('./phase3-intel-bridge.cjs');
const { dailyReviewMemoryOptions } = require('./memory/memory-context.cjs');
const {
  runContradictionAudit,
  evaluateContradictionResponseCoverage,
} = require('./contradiction-audit-engine.cjs');
const { computeTradeAnchorsFromKlines } = require('./trade-anchor-engine.cjs');

const SIDECAR_SCHEMA_VERSION = '2.0';
const ROLE_SWIMLANE_LANES = Object.freeze(['S', 'A1', 'A2', 'B', 'C']);
const HARD_VETO_ISOLATION_RE =
  /减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|终止重组|重大诉讼|澄清公告|风险提示公告|异动风险|收入占比极小|营收占比不足|未产生收入/;

function safeLoadCatalystPoolModule() {
  try {
    return require('./daily-catalyst-pool.cjs');
  } catch {
    return null;
  }
}

function safeLoadReviewRoleEngineModule() {
  try {
    return require('./review-role-engine.cjs');
  } catch {
    return null;
  }
}

function compactRoleSummaryForPrompt(rs) {
  if (!rs || typeof rs !== 'object') return null;
  const clean = stripVolatileTimestampsDeep({
    version: rs.version || '2.0',
    catalystAvailable: Boolean(rs.catalystAvailable),
    stats: rs.stats || null,
    fineClustersGe3: Array.isArray(rs.fineClustersGe3) ? rs.fineClustersGe3.slice(0, 10) : undefined,
    chainDivergence: rs.chainDivergence
      ? {
          mainlineThemes: (Array.isArray(rs.chainDivergence.mainlineThemes) ? rs.chainDivergence.mainlineThemes : [])
            .map((x) => (typeof x === 'string' ? x : String(x?.theme || x?.industry || x?.name || '').trim()))
            .filter(Boolean),
          divergentThemes: (Array.isArray(rs.chainDivergence.divergentThemes) ? rs.chainDivergence.divergentThemes : [])
            .map((x) => (typeof x === 'string' ? x : String(x?.theme || x?.industry || x?.name || '').trim()))
            .filter(Boolean),
          collapsedThemes: (Array.isArray(rs.chainDivergence.collapsedThemes) ? rs.chainDivergence.collapsedThemes : [])
            .map((x) => (typeof x === 'string' ? x : String(x?.theme || x?.industry || x?.name || '').trim()))
            .filter(Boolean),
          summary: rs.chainDivergence.summary || '',
        }
      : undefined,
    anchorOnlyStocks: Array.isArray(rs.anchorOnlyStocks)
      ? rs.anchorOnlyStocks.slice(0, 12).map((s) => ({
          code: s.code,
          name: s.name,
          theme: s.theme,
          role: s.role,
          lbc: s.lbc,
          boardStyle: s.boardStyle,
          seatIsolation: s.seatIsolation || 'anchor_only',
          isolationReasonTexts: s.isolationReasonTexts || (s.reason ? [s.reason] : []),
          riskAlerts: s.riskAlerts || s.riskTags || [],
        }))
      : [],
    tradableCandidates: Array.isArray(rs.tradableCandidates)
      ? rs.tradableCandidates.slice(0, 10).map((s) => ({
          code: s.code,
          name: s.name,
          theme: s.theme,
          role: s.role,
          lbc: s.lbc,
          pct: s.pct,
          amountYi: s.amountYi,
          hasReal1m: s.hasReal1m,
          catalystTier: s.catalystTier,
          upgradeTrigger: s.upgradeTrigger,
          downgradeTrigger: s.downgradeTrigger,
        }))
      : [],
    priceInMatrix: Array.isArray(rs.priceInMatrix) ? rs.priceInMatrix.slice(0, 10) : [],
    roleSwimlane: rs.roleSwimlane
      ? {
          opinionTitle: rs.roleSwimlane.opinionTitle || '',
          nodes: Array.isArray(rs.roleSwimlane.nodes)
            ? rs.roleSwimlane.nodes.slice(0, 14).map((n) =>
                Array.isArray(n.stagePath)
                  ? {
                      code: n.code,
                      name: n.name,
                      theme: n.theme,
                      currentRole: n.currentRole,
                      badge: n.badge,
                      seatIsolation: n.seatIsolation,
                      stagePath: n.stagePath.map((sp) => `${sp.stage}:${sp.role}(${sp.badge || ''})`),
                    }
                  : {
                      code: n.code,
                      name: n.name,
                      role: n.role || n.lane,
                      window: n.window || n.stage,
                      precision: n.precision || n.badge,
                      seatIsolation: n.seatIsolation,
                    }
              )
            : [],
          relays: Array.isArray(rs.roleSwimlane.relays) ? rs.roleSwimlane.relays.slice(0, 6) : [],
        }
      : undefined,
  });
  return clean;
}

function stripVolatileTimestampsDeep(value) {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripVolatileTimestampsDeep);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === 'fetchedAt' || k === 'generatedAt' || k === 'updatedAt' || k === 'savedAt' || k === 'startedAt') {
      continue;
    }
    out[k] = stripVolatileTimestampsDeep(v);
  }
  return out;
}

function normCode6(raw) {
  const m = String(raw || '').trim().match(/(?:^|[^0-9])(\d{6})(?:$|[^0-9])/);
  return m ? m[1] : '';
}

function normNameKey(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/[\s·\-_()（）【】\[\]]+/g, '');
}

function numOrNull(v) {
  if (v === null || v === undefined || v === '' || v === '-') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function fmtSignedPct(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return `${n >= 0 ? '+' : ''}${n.toFixed(digits)}%`;
}

function fmtNum(val, digits = 2) {
  const n = Number(val);
  if (!Number.isFinite(n)) return '—';
  return n.toFixed(digits);
}

function collectMissingDataGaps(packet) {
  if (!packet || typeof packet !== 'object') return [];
  if (Array.isArray(packet.evidenceRecord?.facts)) {
    return packet.evidenceRecord.facts
      .filter((f) => f && f.state === 'missing')
      .map((f) => ({
        metric: f.metric,
        reason: f.reason,
        pendingDisclosure: Boolean(f.pendingDisclosure),
        expectedWindow: f.expectedWindow || null,
      }));
  }
  if (Array.isArray(packet.missingDataGaps)) {
    return packet.missingDataGaps.map((f) => ({
      metric: f?.metric || '',
      reason: f?.reason || '',
      pendingDisclosure: Boolean(f?.pendingDisclosure),
      expectedWindow: f?.expectedWindow || null,
    }));
  }
  return [];
}

/**
 * 确定性零幻觉渲染：二、隔夜美股与宏观货币事实骨架（<1 ms，0% 数值幻觉）
 */
function renderDeterministicMacroFacts(packet) {
  if (!packet || typeof packet !== 'object') return '';
  const lines = [];

  const us = packet.usOvernight;
  if (us && us.ok && Array.isArray(us.items) && us.items.length > 0) {
    const etStamp = us.items[0]?.tradeTimeET ? `（美东 ${us.items[0].tradeTimeET}）` : '';
    const itemsStr = us.items
      .map((u) => `${u.name} ${fmtNum(u.close, 2)}（${fmtSignedPct(u.pct)}）`)
      .join('；');
    lines.push(`- **隔夜美股快照${etStamp}**：${itemsStr}`);
  } else if (us && us.ok === false) {
    lines.push(`- **隔夜美股快照**：未获得（${us.error || '已记缺口'}）`);
  }

  const dr = packet.dr001Summary || packet.lateBackfills?.items?.dr001;
  if (dr && dr.ok && dr.dr001) {
    const w = dr.dr001.weightedRatePct != null ? `加权 ${fmtNum(dr.dr001.weightedRatePct, 4)}%` : '';
    const l = dr.dr001.latestRatePct != null ? `最新 ${fmtNum(dr.dr001.latestRatePct, 4)}%` : '';
    const d7 = dr.dr007?.weightedRatePct != null ? `；DR007 加权 ${fmtNum(dr.dr007.weightedRatePct, 4)}%` : '';
    const detail = [w, l].filter(Boolean).join(' / ');
    lines.push(`- **资金面 DR001（${dr.tradeDate || packet.actualTradeDate || ''}）**：${detail || '已获取'}${d7}`);
  } else if (packet.dr001Summary !== undefined || packet.evidenceRecord) {
    lines.push('- **资金面 DR001**：待披露或未获得（已入自动回填队列/已记缺口）');
  }

  const omo = packet.pbcOmoSummary || packet.lateBackfills?.items?.pbcOmo;
  if (omo && omo.ok) {
    const parts = [];
    if (omo.reverseRepoYi != null) parts.push(`${omo.tenorDays || 7}天逆回购 ${omo.reverseRepoYi}亿元`);
    if (omo.ratePct != null) parts.push(`利率 ${omo.ratePct}%`);
    if (omo.netInjectionYi != null) parts.push(`净投放 ${omo.netInjectionYi >= 0 ? '+' : ''}${omo.netInjectionYi}亿元`);
    lines.push(`- **央行公开市场操作（${omo.tradeDate || packet.actualTradeDate || ''}）**：${parts.join('，') || '已获取'}`);
  } else if (packet.pbcOmoSummary !== undefined || packet.evidenceRecord) {
    lines.push('- **央行公开市场操作**：未获得（已记缺口）');
  }

  const mc = packet.macroCalendar;
  if (mc && mc.ok && Array.isArray(mc.items) && mc.items.length > 0) {
    const evts = mc.items
      .slice(0, 8)
      .map((e) => `${e.time || ''} ${e.country || ''}${e.title || e.event || ''}${e.actual != null ? `（实际 ${e.actual} / 预期 ${e.forecast ?? '—'} / 前值 ${e.previous ?? '—'}）` : ''}`.trim())
      .join('；');
    lines.push(`- **宏观日历事件**：${evts}`);
  }

  return lines.join('\n');
}

/**
 * 确定性零幻觉渲染：三、指数与盘面事实骨架（<1 ms，严格对齐 reconcileDailyReviewDraft 零漂移）
 */
function renderDeterministicMarketFacts(packet) {
  if (!packet || typeof packet !== 'object') return '';
  const lines = [];
  const ms = packet.marketSummary || {};

  // 1. 量能与广度（显式标注口径；若交易所含B股分市合计与主两市成交额不一致或并存A股累加口径，严格分列禁止冒号混列）
  const volParts = [];
  const basisAuditParts = [];
  const twoAmt = Number(ms.twoMarketAmtYi);
  const b = ms.breadth || null;
  const shAmt = b && b.shAmtYi != null && Number.isFinite(Number(b.shAmtYi)) ? Number(b.shAmtYi) : null;
  const szAmt = b && b.szAmtYi != null && Number.isFinite(Number(b.szAmtYi)) ? Number(b.szAmtYi) : null;
  const bjAmt = b && b.bjAmtYi != null && Number.isFinite(Number(b.bjAmtYi)) ? Number(b.bjAmtYi) : null;
  const exchangeTwoAmt = shAmt != null && szAmt != null ? Number((shAmt + szAmt).toFixed(2)) : null;
  const aShareTwoRaw = ms.aShareTwoMarketAmtYi ?? b?.aShareTwoMarketAmtYi;
  const aShareTwoAmt =
    aShareTwoRaw != null && Number.isFinite(Number(aShareTwoRaw)) && Number(aShareTwoRaw) > 0
      ? Number(aShareTwoRaw)
      : null;
  const aShareShRaw = ms.aShareShAmtYi ?? b?.aShareShAmtYi;
  const aShareSzRaw = ms.aShareSzAmtYi ?? b?.aShareSzAmtYi;
  const aShareShAmt = aShareShRaw != null && Number.isFinite(Number(aShareShRaw)) ? Number(aShareShRaw) : null;
  const aShareSzAmt = aShareSzRaw != null && Number.isFinite(Number(aShareSzRaw)) ? Number(aShareSzRaw) : null;
  const rawBasis = String(ms.turnoverBasis || b?.turnoverBasis || 'exchange_index_incl_b_share');
  const hasExchangeMismatch =
    Number.isFinite(twoAmt) &&
    twoAmt > 0 &&
    exchangeTwoAmt != null &&
    Math.abs(exchangeTwoAmt - twoAmt) > 0.5;
  const primaryBasisLabel =
    rawBasis === 'a_share_sum'
      ? '沪深A股累加口径'
      : hasExchangeMismatch
      ? '非同口径主汇总'
      : '沪深交易所口径含B股';

  if (Number.isFinite(twoAmt) && twoAmt > 0) {
    let amtText = `两市成交额 ${twoAmt.toFixed(0)}亿元（${(twoAmt / 10000).toFixed(2)}万亿，${primaryBasisLabel}）`;
    if (Number.isFinite(Number(ms.volDeltaYi))) {
      const dy = Number(ms.volDeltaYi);
      const dp = Number.isFinite(Number(ms.volDeltaPct)) ? ` / ${fmtSignedPct(ms.volDeltaPct)}` : '';
      amtText += `，较前一日${dy >= 0 ? '放量' : '缩量'} ${Math.abs(dy).toFixed(0)}亿元（${dy >= 0 ? '+' : ''}${dy.toFixed(0)}亿${dp}）`;
    }
    volParts.push(amtText);
  }
  if (hasCompleteBreadth(ms.breadth)) {
    const marketBreakdown = [
      shAmt != null ? `沪${shAmt.toFixed(0)}亿` : '',
      szAmt != null ? `深${szAmt.toFixed(0)}亿` : '',
      bjAmt != null ? `北${bjAmt.toFixed(0)}亿` : '',
    ].filter(Boolean).join('/');
    const allowInlineBreakdown = !hasExchangeMismatch && aShareTwoAmt == null && marketBreakdown;
    volParts.push(
      `涨 ${b.up}家 / 跌 ${b.down}家 / 平 ${b.flat}家（总 ${b.total}家），红盘率 ${b.redRatePct}%${
        allowInlineBreakdown ? `（沪深京交易所口径含B股分市：${marketBreakdown}）` : ''
      }`
    );
  } else if (ms.breadth && ms.breadth.ok === false && (Number.isFinite(twoAmt) || (packet.indices || []).length > 0)) {
    volParts.push(`沪深京涨跌家数未获得（${ms.breadth.error || '已记缺口'}）`);
  }
  if (volParts.length > 0) {
    lines.push(`- **量能与广度**：${volParts.join('；')}`);
  }
  if (hasExchangeMismatch || aShareTwoAmt != null) {
    if (exchangeTwoAmt != null) {
      basisAuditParts.push(
        `沪深交易所指数口径（含B股）合计 ${exchangeTwoAmt.toFixed(2)}亿元（沪${shAmt.toFixed(2)}亿 + 深${szAmt.toFixed(2)}亿${
          bjAmt != null ? `；另北交所 ${bjAmt.toFixed(2)}亿` : ''
        }）`
      );
    }
    if (aShareTwoAmt != null) {
      const aShareBreakdown =
        aShareShAmt != null && aShareSzAmt != null
          ? `（沪A ${aShareShAmt.toFixed(2)}亿 + 深A ${aShareSzAmt.toFixed(2)}亿）`
          : '';
      basisAuditParts.push(`沪深A股累加口径 ${aShareTwoAmt.toFixed(2)}亿元${aShareBreakdown}`);
    } else if (hasExchangeMismatch && Number.isFinite(twoAmt) && twoAmt > 0) {
      basisAuditParts.push(
        `${rawBasis === 'a_share_sum' ? '沪深A股累加口径' : '数据包主成交额口径'} ${twoAmt.toFixed(2)}亿元（与交易所含B股分市合计相差 ${Math.abs(
          exchangeTwoAmt - twoAmt
        ).toFixed(2)}亿元，已分列避免混用）`
      );
    }
    if (basisAuditParts.length > 0) {
      lines.push(`- **分口径成交额核对**：${basisAuditParts.join('；')}`);
    }
  }

  // 2. 核心指数日 K（严格将 dailyAuth.pct 紧跟指数名后输出，确保对账 0 漂移）
  const indices = Array.isArray(packet.indices) ? packet.indices : [];
  if (indices.length > 0) {
    const idxItems = indices.map((idx) => {
      const pct = Number(idx.dailyAuth?.pct ?? idx.intraday?.closePct);
      const close = idx.dailyAuth?.close;
      const open = idx.dailyAuth?.open;
      const high = idx.dailyAuth?.high;
      const low = idx.dailyAuth?.low;
      const amtYi = idx.dailyAuth?.amountYi;
      const detailParts = [];
      if (close != null) detailParts.push(`收${fmtNum(close, 2)}`);
      if (open != null && high != null && low != null) detailParts.push(`开${fmtNum(open, 2)}/高${fmtNum(high, 2)}/低${fmtNum(low, 2)}`);
      if (amtYi != null) detailParts.push(`额${fmtNum(amtYi, 0)}亿`);
      return `${idx.name} ${fmtSignedPct(pct)}${detailParts.length ? `（${detailParts.join('，')}）` : ''}`;
    });
    lines.push(`- **核心指数日K**：${idxItems.join('；')}`);
  }

  // 3. 情绪三池与连板梯队
  const lp = packet.limitPools;
  if (lp && lp.ok) {
    const poolSummary = [
      `涨停 ${lp.ztCount}只`,
      `跌停 ${lp.dtCount}只`,
      `炸板 ${lp.zbCount}只`,
      lp.sealRatePct != null ? `封板率 ${lp.sealRatePct}%` : '',
      lp.burstRatePct != null ? `炸板率 ${lp.burstRatePct}%` : '',
      lp.maxBoard != null ? `最高连板 ${lp.maxBoard}板` : '',
      lp.lianbanCount != null ? `连板共 ${lp.lianbanCount}只` : '',
    ].filter(Boolean).join('，');
    lines.push(`- **情绪三池与高度**：${poolSummary}`);

    if (Array.isArray(lp.boardLadder) && lp.boardLadder.length > 0) {
      const ladderStr = lp.boardLadder
        .map((b) => {
          const stks = (b.stocks || [])
            .map((s) =>
              typeof s === 'string'
                ? s
                : `${s.name}(${s.code},${s.industry || '-'}${s.firstSealTime ? `,首封${String(s.firstSealTime).slice(0, 5)}` : ''}${s.turnoverPct != null ? `,换手${s.turnoverPct}%` : ''})`
            )
            .join('、');
          return `${b.board}板(${b.count}只)：${stks}`;
        })
        .join('；');
      lines.push(`- **连板梯队**：${ladderStr}`);
    }

    // 4. 框架增订③：穷举全部 ≥3 只涨停板块集群
    if (Array.isArray(lp.clustersGe3) && lp.clustersGe3.length > 0) {
      const clusterLines = lp.clustersGe3.map((cl) => {
        const samples = Array.isArray(cl.sampleStocks) && cl.sampleStocks.length > 0
          ? cl.sampleStocks.slice(0, 5).join('、')
          : Array.isArray(cl.lianbanStocks) && cl.lianbanStocks.length > 0
            ? cl.lianbanStocks.slice(0, 5).join('、')
            : '';
        return `${cl.industry} ${cl.count}只（最高${cl.maxBoard ?? '-'}板${samples ? `，代表：${samples}` : ''}）`;
      });
      lines.push(`- **≥3只涨停板块集群穷举（共${lp.clustersGe3.length}个）**：${clusterLines.join('；')}`);
    } else {
      lines.push('- **≥3只涨停板块集群穷举**：无满足 ≥3 只涨停的板块集群');
    }

    if (Array.isArray(lp.dtStocks) && lp.dtStocks.length > 0) {
      const dtStr = lp.dtStocks
        .slice(0, 12)
        .map((s) => (typeof s === 'string' ? s : `${s.name}(${s.industry || '-'}${s.days ? `,${s.days}连跌` : ''})`))
        .join('、');
      lines.push(`- **跌停池样本**：${dtStr}`);
    }
    if (Array.isArray(lp.zbSample) && lp.zbSample.length > 0) {
      const zbStr = lp.zbSample
        .slice(0, 10)
        .map((s) => (typeof s === 'string' ? s : `${s.name}(${s.industry || '-'},${fmtSignedPct(s.pct)}${s.openCount != null ? `,炸${s.openCount}次` : ''})`))
        .join('、');
      lines.push(`- **炸板池样本**：${zbStr}`);
    }
  }

  // 5. 重点观察股日K
  const watchStocks = Array.isArray(packet.watchStocks) ? packet.watchStocks : [];
  if (watchStocks.length > 0) {
    const wsStr = watchStocks
      .map((s) => {
        const da = s.dailyAuth || {};
        const extra = [
          da.close != null ? `收${fmtNum(da.close, 2)}` : '',
          da.amountYi != null ? `额${fmtNum(da.amountYi, 1)}亿` : '',
          da.turnoverPct != null ? `换手${fmtNum(da.turnoverPct, 2)}%` : '',
        ].filter(Boolean).join('，');
        return `${s.name}(${s.code}${s.role ? `·${s.role}` : ''}) ${fmtSignedPct(da.pct)}${extra ? `（${extra}）` : ''}`;
      })
      .join('；');
    lines.push(`- **观察股日K**：${wsStr}`);
  }

  // 6. 资金与结构增量摘要（严守 ETF 二级估算 vs 官方份额口径边界，不混用申赎措辞）
  const etf = packet.etfFlowSummary;
  if (etf && etf.available) {
    const etfParts = [];
    if (etf.broadTotalAmountYi != null) etfParts.push(`宽基二级成交估算 ${fmtNum(etf.broadTotalAmountYi, 1)}亿`);
    if (etf.broadMainNetYi != null) etfParts.push(`二级市场主力净额估算 ${etf.broadMainNetYi >= 0 ? '+' : ''}${fmtNum(etf.broadMainNetYi, 1)}亿（仅作盘中成交估算参考）`);
    if (etf.hasConfirmedPrimary && etf.officialNetFlowYi != null) {
      etfParts.push(`盘后官方份额推导净流 ${etf.officialNetFlowYi >= 0 ? '+' : ''}${fmtNum(etf.officialNetFlowYi, 1)}亿（${etf.officialLatestDate || etf.tradeDate || ''}）`);
    } else {
      etfParts.push('盘后官方份额数据待披露/待核');
    }
    if (etfParts.length > 0) lines.push(`- **ETF 资金口径**：${etfParts.join('；')}`);
  }

  const lhb = packet.lhbSummary || packet.lateBackfills?.items?.lhb;
  if (lhb && lhb.ok) {
    const lhbParts = [];
    if (lhb.stockCount != null) lhbParts.push(`上榜 ${lhb.stockCount}只`);
    if (lhb.totalBillboardNetYi != null) lhbParts.push(`净额 ${lhb.totalBillboardNetYi >= 0 ? '+' : ''}${fmtNum(lhb.totalBillboardNetYi, 2)}亿`);
    if (lhb.institution?.netTotalYi != null) lhbParts.push(`机构席位净额 ${lhb.institution.netTotalYi >= 0 ? '+' : ''}${fmtNum(lhb.institution.netTotalYi, 2)}亿`);
    if (lhb.seats?.hotmoneyNetYi != null) lhbParts.push(`游资席位净额 ${lhb.seats.hotmoneyNetYi >= 0 ? '+' : ''}${fmtNum(lhb.seats.hotmoneyNetYi, 2)}亿`);
    if (lhbParts.length > 0) lines.push(`- **龙虎榜摘要**：${lhbParts.join('，')}`);
  }

  const margin = packet.marginSummary || packet.lateBackfills?.items?.marginMarket;
  if (margin && margin.ok && margin.balanceYi != null) {
    const deltaStr = margin.deltaYi != null ? `（环比 ${margin.deltaYi >= 0 ? '+' : ''}${fmtNum(margin.deltaYi, 2)}亿）` : '';
    lines.push(`- **两融余额（${margin.tradeDate || ''}）**：${fmtNum(margin.balanceYi, 2)}亿元${deltaStr}`);
  }

  return lines.join('\n');
}

/**
 * 确定性零幻觉渲染：四、日内结构精确分钟转折骨架（<1 ms，0% 数值幻觉）
 */
function renderDeterministicIntradayStructure(packet) {
  if (!packet || typeof packet !== 'object') return '';
  const lines = [];

  const indices = (Array.isArray(packet.indices) ? packet.indices : []).filter((idx) => idx?.intraday?.available);
  if (indices.length > 0) {
    lines.push('- **指数分时精确节点（东财1m正式交易241条）**：');
    for (const idx of indices) {
      const intra = idx.intraday;
      // 指数名后紧跟权威收盘涨跌幅，防止对账正则误匹配开盘涨幅
      const authPct = Number(idx.dailyAuth?.pct ?? intra.closePct);
      const parts = [
        `收 ${fmtSignedPct(authPct)}`,
        intra.openPct != null ? `开盘 ${fmtSignedPct(intra.openPct)}` : '',
        intra.amplitudePct != null ? `振幅 ${fmtNum(intra.amplitudePct, 2)}%` : '',
        intra.closePosPct != null ? `收盘位置 ${intra.closePosPct}%` : '',
        intra.firstMinAmtYi != null ? `首分钟 ${fmtNum(intra.firstMinAmtYi, 1)}亿` : '',
        intra.dayHigh?.time ? `日高 ${intra.dayHigh.time}(${fmtNum(intra.dayHigh.price, 2)}/${fmtSignedPct(intra.dayHigh.pct)})` : '',
        intra.dayLow?.time ? `日低 ${intra.dayLow.time}(${fmtNum(intra.dayLow.price, 2)}/${fmtSignedPct(intra.dayLow.pct)})` : '',
        intra.amSession?.closePct != null ? `午收 ${fmtSignedPct(intra.amSession.closePct)}` : '',
        intra.pmEarlyHigh?.time ? `午后初高 ${intra.pmEarlyHigh.time}(${fmtSignedPct(intra.pmEarlyHigh.pct)})` : '',
        intra.maxUp10m?.fromTime ? `最大10m拉升 ${intra.maxUp10m.fromTime}-${intra.maxUp10m.toTime}(${fmtSignedPct(intra.maxUp10m.deltaPct)})` : '',
        intra.maxDown10m?.fromTime ? `最大10m下杀 ${intra.maxDown10m.fromTime}-${intra.maxDown10m.toTime}(${fmtSignedPct(intra.maxDown10m.deltaPct)})` : '',
        intra.aboveAvgRatioPct != null ? `均价线上方 ${intra.aboveAvgRatioPct}%` : '',
        intra.tail30mPct != null ? `尾盘30m ${fmtSignedPct(intra.tail30mPct)}${intra.tailDirection ? `(${intra.tailDirection})` : ''}` : '',
      ].filter(Boolean);
      lines.push(`  - **${idx.name}** ${parts.join('｜')}`);
    }
  }

  const watchStocks = (Array.isArray(packet.watchStocks) ? packet.watchStocks : []).filter((s) => s?.intraday?.available);
  if (watchStocks.length > 0) {
    lines.push('- **观察股分时精确节点**：');
    for (const s of watchStocks) {
      const intra = s.intraday;
      const parts = [
        intra.openPct != null ? `开 ${fmtSignedPct(intra.openPct)}` : '',
        intra.closePct != null ? `收 ${fmtSignedPct(intra.closePct)}` : '',
        intra.closePosPct != null ? `收盘位 ${intra.closePosPct}%` : '',
        intra.dayHigh?.time ? `日高 ${intra.dayHigh.time}(${fmtNum(intra.dayHigh.price, 2)}/${fmtSignedPct(intra.dayHigh.pct)})` : '',
        intra.dayLow?.time ? `日低 ${intra.dayLow.time}(${fmtNum(intra.dayLow.price, 2)}/${fmtSignedPct(intra.dayLow.pct)})` : '',
        intra.maxUp10m?.fromTime ? `10m急拉 ${intra.maxUp10m.fromTime}-${intra.maxUp10m.toTime}(${fmtSignedPct(intra.maxUp10m.deltaPct)})` : '',
        intra.maxDown10m?.fromTime ? `10m急杀 ${intra.maxDown10m.fromTime}-${intra.maxDown10m.toTime}(${fmtSignedPct(intra.maxDown10m.deltaPct)})` : '',
        intra.tail30mPct != null ? `尾盘30m ${fmtSignedPct(intra.tail30mPct)}${intra.tailDirection ? `(${intra.tailDirection})` : ''}` : '',
      ].filter(Boolean);
      lines.push(`  - **${s.name}(${s.code})**：${parts.join('｜')}`);
    }
  }

  const dynStocks = (Array.isArray(packet.dynamicCoreStocks) ? packet.dynamicCoreStocks : []).filter((s) => s?.intraday?.available);
  if (dynStocks.length > 0) {
    lines.push('- **动态核心池分时精确节点（当日自动补采 1m）**：');
    for (const s of dynStocks.slice(0, 16)) {
      const intra = s.intraday;
      const parts = [
        s.role || s.roleLane ? `角色 ${s.role || s.roleLane}` : '',
        s.theme || s.concept ? `题材 ${s.theme || s.concept}` : '',
        intra.openPct != null ? `开 ${fmtSignedPct(intra.openPct)}` : '',
        intra.closePct != null ? `收 ${fmtSignedPct(intra.closePct)}` : '',
        intra.dayHigh?.time ? `日高 ${intra.dayHigh.time}(${fmtSignedPct(intra.dayHigh.pct)})` : '',
        intra.dayLow?.time ? `日低 ${intra.dayLow.time}(${fmtSignedPct(intra.dayLow.pct)})` : '',
        intra.tail30mPct != null ? `尾盘30m ${fmtSignedPct(intra.tail30mPct)}` : '',
      ].filter(Boolean);
      lines.push(`  - **${s.name}(${s.code})**：${parts.join('｜')}`);
    }
  }

  return lines.join('\n');
}

/**
 * 确定性零幻觉渲染：缺失数据缺口清单（<1 ms）
 */
function renderDeterministicGaps(packet) {
  const gaps = collectMissingDataGaps(packet);
  if (gaps.length === 0) return '';
  return gaps
    .map((g) => {
      const tag = g.pendingDisclosure
        ? `待披露（已入自动回填队列${g.expectedWindow ? `，预计窗口 ${g.expectedWindow}` : ''}）`
        : '未获得（已记缺口）';
      return `- **${g.metric || '未命名指标'}**：${tag}${g.reason ? ` — ${g.reason}` : ''}`;
    })
    .join('\n');
}

function buildDailyReviewDeterministicSkeleton(packet) {
  const t0 = Date.now();
  const macroNotes = renderDeterministicMacroFacts(packet);
  const marketFacts = renderDeterministicMarketFacts(packet);
  const intradayStructure = renderDeterministicIntradayStructure(packet);
  const gaps = renderDeterministicGaps(packet);
  return {
    macroNotes,
    marketFacts,
    intradayStructure,
    gaps,
    elapsedMs: Date.now() - t0,
  };
}

function mergeDeterministicSection(skeletonText, analysisText, analysisHeader) {
  const skel = String(skeletonText || '').trim();
  const ana = String(analysisText || '').trim();
  if (!skel) return ana;
  if (!ana) return skel;
  if (ana.includes(skel.slice(0, Math.min(80, skel.length)))) return ana;
  return `${skel}\n\n${analysisHeader ? `- **${analysisHeader}**：\n` : ''}${ana}`;
}

/**
 * 精炼压缩硬数据包给大模型（保留全部精确数字、分钟转折、集群与个股分时，剔除冗余 241 点数组以节省 Token）
 */
function buildCompactPacketForPrompt(packet) {
  return {
    actualTradeDate: packet.actualTradeDate,
    fetchedAt: packet.fetchedAt,
    totalIntradayBars: packet.totalIntradayBars,
    dateMismatchWarning: packet.dateMismatchWarning,
    marketSummary: {
      twoMarketAmtYi: packet.marketSummary.twoMarketAmtYi,
      prevTwoMarketAmtYi: packet.marketSummary.prevTwoMarketAmtYi,
      volDeltaYi: packet.marketSummary.volDeltaYi,
      volDeltaPct: packet.marketSummary.volDeltaPct,
      breadth: hasCompleteBreadth(packet.marketSummary.breadth)
        ? {
            up: packet.marketSummary.breadth.up,
            down: packet.marketSummary.breadth.down,
            flat: packet.marketSummary.breadth.flat,
            total: packet.marketSummary.breadth.total,
            asOfDate: packet.marketSummary.breadth.asOfDate || packet.actualTradeDate,
            source: packet.marketSummary.breadth.source,
            fromArchive: Boolean(packet.marketSummary.breadth.fromArchive),
            redRatePct: packet.marketSummary.breadth.redRatePct,
            shAmtYi: packet.marketSummary.breadth.shAmtYi,
            szAmtYi: packet.marketSummary.breadth.szAmtYi,
            bjAmtYi: packet.marketSummary.breadth.bjAmtYi,
          }
        : { ok: false, error: packet.marketSummary.breadth?.error || '沪深京涨跌家数暂缺' },
    },
    indices: packet.indices.map((idx) => ({
      name: idx.name,
      code: idx.code,
      dailyAuth: idx.dailyAuth,
      intraday: idx.intraday.available
        ? {
            barCount: idx.intraday.barCount,
            openPct: idx.intraday.openPct,
            closePct: idx.intraday.closePct,
            amplitudePct: idx.intraday.amplitudePct,
            closePosPct: idx.intraday.closePosPct,
            firstMinAmtYi: idx.intraday.firstMinAmtYi,
            dayHigh: idx.intraday.dayHigh,
            dayLow: idx.intraday.dayLow,
            amSession: idx.intraday.amSession,
            pmEarlyHigh: idx.intraday.pmEarlyHigh,
            maxUp10m: idx.intraday.maxUp10m,
            maxDown10m: idx.intraday.maxDown10m,
            aboveAvgRatioPct: idx.intraday.aboveAvgRatioPct,
            tail30mPct: idx.intraday.tail30mPct,
            tailDirection: idx.intraday.tailDirection,
          }
        : { available: false },
    })),
    limitPools: packet.limitPools.ok
      ? {
          ztCount: packet.limitPools.ztCount,
          dtCount: packet.limitPools.dtCount,
          zbCount: packet.limitPools.zbCount,
          sealRatePct: packet.limitPools.sealRatePct,
          burstRatePct: packet.limitPools.burstRatePct,
          maxBoard: packet.limitPools.maxBoard,
          lianbanCount: packet.limitPools.lianbanCount,
          boardLadder: packet.limitPools.boardLadder.map((b) => ({
            board: b.board,
            count: b.count,
            stocks: b.stocks.map((s) => `${s.name}(${s.code},${s.stat},${s.industry},${s.boardStyle},首封${s.firstSealTime},换手${s.turnoverPct}%,额${s.amountYi}亿)`),
          })),
          clustersGe3: packet.limitPools.clustersGe3,
          dtStocks: packet.limitPools.dtStocks.map((s) => `${s.name}(${s.code},${s.industry},${s.days}连跌,封单${s.sealFundYi}亿)`),
          zbSample: packet.limitPools.zbSample.map((s) => `${s.name}(${s.code},${s.industry},${s.pct}%,首封${s.firstSealTime},炸${s.openCount}次)`),
        }
      : { ok: false, error: packet.limitPools.error },
    watchStocks: (Array.isArray(packet.watchStocks) ? packet.watchStocks : []).map((s) => ({
      name: s.name,
      code: s.code,
      role: s.role,
      dailyAuth: s.dailyAuth,
      intraday: s.intraday?.available
        ? {
            barCount: s.intraday.barCount,
            openPct: s.intraday.openPct,
            closePct: s.intraday.closePct,
            closePosPct: s.intraday.closePosPct,
            firstMinAmtYi: s.intraday.firstMinAmtYi,
            dayHigh: s.intraday.dayHigh,
            dayLow: s.intraday.dayLow,
            amSession: s.intraday.amSession,
            pmEarlyHigh: s.intraday.pmEarlyHigh,
            maxUp10m: s.intraday.maxUp10m,
            maxDown10m: s.intraday.maxDown10m,
            aboveAvgRatioPct: s.intraday.aboveAvgRatioPct,
            tail30mPct: s.intraday.tail30mPct,
            tailDirection: s.intraday.tailDirection,
            segments: s.intraday.segments || null,
          }
        : { available: false },
    })),
    ...(Array.isArray(packet.dynamicCoreStocks) && packet.dynamicCoreStocks.length > 0
      ? {
          dynamicCoreStocks: packet.dynamicCoreStocks.slice(0, 16).map((s) => ({
            name: s.name,
            code: s.code,
            role: s.role || s.roleLane || s.selectionReason || null,
            theme: s.theme || s.concept || s.industry || null,
            seatIsolation: s.seatIsolation || null,
            boardStyle: s.boardStyle || null,
            firstSealTime: s.firstSealTime || null,
            dailyAuth: s.dailyAuth || null,
            intraday: s.intraday?.available
              ? {
                  barCount: s.intraday.barCount,
                  openPct: s.intraday.openPct,
                  closePct: s.intraday.closePct,
                  closePosPct: s.intraday.closePosPct,
                  dayHigh: s.intraday.dayHigh,
                  dayLow: s.intraday.dayLow,
                  amSession: s.intraday.amSession,
                  pmEarlyHigh: s.intraday.pmEarlyHigh,
                  maxUp10m: s.intraday.maxUp10m,
                  maxDown10m: s.intraday.maxDown10m,
                  tail30mPct: s.intraday.tail30mPct,
                  tailDirection: s.intraday.tailDirection,
                }
              : { available: false },
          })),
        }
      : {}),
    ...(packet.catalystPoolSummary ? { catalystPoolSummary: stripVolatileTimestampsDeep(packet.catalystPoolSummary) } : {}),
    ...(packet.reviewRoleSummary ? { reviewRoleSummary: compactRoleSummaryForPrompt(packet.reviewRoleSummary) } : {}),
    ...(packet.eveningBoardSummary ? { eveningBoardSummary: stripVolatileTimestampsDeep(packet.eveningBoardSummary) } : {}),
    usOvernight: packet.usOvernight,
    etfFlowSummary: packet.etfFlowSummary || null,
    profitEffectSummary: packet.profitEffectSummary || null,
    trendHighBoardsSummary: packet.trendHighBoardsSummary || null,
    dr001Summary: packet.dr001Summary || null,
    pbcOmoSummary: packet.pbcOmoSummary || null,
    macroCalendar: packet.macroCalendar || null,
    industryFlows: packet.industryFlows || null,
    lhbSummary: packet.lhbSummary || null,
    marginSummary: packet.marginSummary || null,
    stockMargins: packet.stockMargins || null,
    prevPoolContinuation: packet.prevPoolContinuation || null,
    lateBackfills: packet.lateBackfills || null,
    missingDataGaps: (packet.evidenceRecord?.facts || [])
      .filter((f) => f.state === 'missing')
      .map((f) => ({
        metric: f.metric,
        reason: f.reason,
        pendingDisclosure: Boolean(f.pendingDisclosure),
        expectedWindow: f.expectedWindow || null,
      })),
  };
}

/**
 * 基于当日行情数据包自动推断市场 Regime（对齐 KB v2 受控词表）
 */
function inferMarketRegimeFromPacket(packet) {
  const dtCount = Number(packet?.limitPools?.ok ? packet.limitPools.dtCount : NaN);
  const ztCount = Number(packet?.limitPools?.ok ? packet.limitPools.ztCount : NaN);
  const breadth = packet?.marketSummary?.breadth;
  const redRate = hasCompleteBreadth(breadth) ? breadth.redRatePct : NaN;
  const twoMarketAmtYi = Number(packet?.marketSummary?.twoMarketAmtYi ?? NaN);

  if ((Number.isFinite(dtCount) && dtCount >= 15) || (Number.isFinite(redRate) && redRate < 30)) {
    return 'sentiment_ice_point';
  }
  if (Number.isFinite(ztCount) && ztCount >= 90 && Number.isFinite(redRate) && redRate >= 70) {
    return 'sentiment_climax';
  }
  if (Number.isFinite(redRate) && redRate >= 60 && Number.isFinite(twoMarketAmtYi) && twoMarketAmtYi >= 15000) {
    return 'bull_main_wave';
  }
  if (Number.isFinite(twoMarketAmtYi) && twoMarketAmtYi < 10000) {
    return 'weak_choppy';
  }
  return 'structural_rotation';
}

function extractClusterTopicsQuery(packet, extraNotes = '') {
  const parts = [];
  if (packet?.limitPools?.ok && Array.isArray(packet.limitPools.clustersGe3)) {
    for (const cl of packet.limitPools.clustersGe3.slice(0, 10)) {
      if (cl?.industry) parts.push(String(cl.industry));
      if (Array.isArray(cl?.lianbanStocks)) {
        parts.push(cl.lianbanStocks.slice(0, 3).join(' '));
      }
    }
  }
  if (Array.isArray(packet?.watchStocks)) {
    for (const s of packet.watchStocks.slice(0, 8)) {
      if (s?.name) parts.push(String(s.name));
    }
  }
  if (extraNotes && String(extraNotes).trim()) {
    parts.push(String(extraNotes).trim().slice(0, 400));
  }
  return parts.join(' ').trim();
}

function tryCompileDailyReviewV2Context(workspace, opts) {
  try {
    const { PATHS } = require('./app-paths.cjs');
    const isV2 = workspace?.kbMode ? workspace.kbMode === 'v2' : PATHS.kbMode === 'v2';
    if (!isV2) return null;
    const explicitDir = workspace?.paths?.kbDir;
    if (explicitDir && explicitDir !== PATHS.kbDir) return require('./kb/index.cjs').compileAiContext(explicitDir, opts);
    const kbStore = require('./knowledge-store.cjs');
    if (typeof kbStore.compileAiContextForActiveWorkspace === 'function') {
      const ctx = kbStore.compileAiContextForActiveWorkspace(opts);
      if (ctx && ctx.promptText) return ctx;
    }
    const kbDir = workspace?.paths?.kbDir || PATHS.kbDir;
    if (kbDir) {
      const { compileAiContext } = require('./kb/index.cjs');
      if (typeof compileAiContext === 'function') {
        const ctx = compileAiContext(kbDir, opts);
        if (ctx && ctx.promptText) return ctx;
      }
    }
  } catch (error) {
    if (opts.replayCutoff || workspace?.kbMode === 'v2') throw error;
    // Graceful fallback to v1 prompt building
  }
  return null;
}

function resolveDailyContradictionAudit(packet, options = {}) {
  const existing = options?.contradictionAudit || options?.contradictions || packet?.contradictionAudit;
  if (existing && Array.isArray(existing.items)) return existing;
  return runContradictionAudit({
    packet: packet || null,
    temperature: options?.temperature || packet?.temperature || null,
    bottomDiagnostics: options?.bottomDiagnostics || packet?.bottomDiagnostics || null,
    threeChannelScan: options?.threeChannelScan || packet?.threeChannelScan || null,
    frozenMaturities: options?.frozenMaturities || packet?.frozenMaturities || null,
    asOfDate: packet?.actualTradeDate || options?.asOfDate || null,
  });
}

/**
 * 组装严格防幻觉的系统与用户提示词（同时可供前端一键复制用于网页版 GPT/Gemini）
 */
const KNOWLEDGE_TIME = /^(?:availableAt|knownFrom|recordedAt|publishedAt|asKnownAt|createdAt|updatedAt|computedAt|generatedAt|acquiredAt|disclosedAt|ingestedAt|asOfDate|replayAsOfDate|tradeDate|date|publishDate|eventDate|available_at|recorded_at|published_at|known_from|as_known_at|updated_at|created_at|publish_date|ingested_at)$/;

function reviewInputsAt(workspace, packet, options) {
  const mode = dailyReviewMemoryOptions(packet, options);
  if (!mode.replayActive) return { workspace, packet, options: { ...options, ...mode }, mode };
  const cutoff = parseIntelCutoff(mode.asOfDate);
  if (!cutoff) throw new Error('日复盘回放缺少有效截止时刻。');
  const close = parseIntelCutoff(packet.actualTradeDate + 'T15:00:00+08:00');
  if (!close || cutoff.instant < close.instant) throw new Error('回放截止早于交易日收盘，禁止发送全天行情。');

  // A refetched daily bar is dated by its own trading session. Collection time does
  // not prove when disclosures, revisions, or an external summary were knowable.
  function project(value, root = false) {
    if (Array.isArray(value)) return value.map(v => project(v)).filter(v => v !== undefined);
    if (!value || typeof value !== 'object') return value;
    const entries = Object.entries(value);
    if (!root && entries.some(([key, v]) => KNOWLEDGE_TIME.test(key) && v != null && v !== '' &&
        !visibleByCutoff(cutoff, v))) return undefined;
    return Object.fromEntries(entries.map(([k,v]) => [k, project(v)]).filter(([,v]) => v !== undefined));
  }
  const historical = projectWorkspaceAt(workspace, mode.asOfDate);
  const inputs = [project(packet, true), project(options, true)];
  for (const data of inputs) {
    for (const key of ['contradictionAudit', 'contradictions', 'reviewRoleSummary', 'catalystPoolSummary',
      'eveningBoardSummary', 'lateBackfills', 'temperature', 'marketTemperature', 'bottomDiagnostics',
      'threeChannelScan', 'frozenMaturities', 'tradeAnchorsByCode', 'usOvernight', 'etfFlowSummary',
      'profitEffectSummary', 'trendHighBoardsSummary', 'dr001Summary', 'pbcOmoSummary', 'macroCalendar',
      'industryFlows', 'lhbSummary', 'marginSummary', 'stockMargins', 'prevPoolContinuation']) {
      const val = data[key];
      if (!val) continue;
      const dated = v => v && typeof v === 'object' &&
        Object.entries(v).some(([k,t]) => k !== 'generatedAt' && KNOWLEDGE_TIME.test(k) && visibleByCutoff(cutoff, t));
      if (Array.isArray(val)) data[key] = val.filter(dated);
      else if (!dated(val)) delete data[key];
    }
    if (data.catalystPool) {
      const items = (data.catalystPool.items || []).filter(x => visibleByCutoff(cutoff, x.availableAt || x.publishedAt));
      const ids = new Set(items.map(x => x.sourceId || x.id).filter(Boolean));
      const clusters = (data.catalystPool.clusters || []).filter(c =>
        c.itemIds?.length && c.itemIds.every(id => ids.has(id)));
      data.catalystPool = { items, clusters, stage: data.catalystPool.stage };
    }
  }
  if (!inputs[0].marketSummary || !inputs[0].limitPools || !inputs[0].indices) {
    throw new Error('回放截止时缺少当时可见的行情数据包。');
  }
  return { workspace: historical, packet: inputs[0], options: { ...inputs[1], ...mode, loadCachedCatalystPool: false }, mode };
}

function legacyCognitionQuote(card) {
  const text = String(card.facts || '').trim().match(/^[^\r\n。！？]{1,240}(?:[。！？]|(?=[\r\n]|$))/u)?.[0];
  const section = '事实与要点';
  return text && positiveEvidenceSpan({ text, section, claimType: classify(text, section) }) ? text : '';
}

function buildDailyReviewPrompt(workspace, packet, extraNotes = '', userMemoryContext = null, options = {}) {
  const projected = reviewInputsAt(workspace, packet, options);
  ({ workspace, packet, options } = projected);
  const { replayActive, asOfDate, reviewMode } = projected.mode;
  if (replayActive) {
    if (userMemoryContext?.asOfDate !== asOfDate) userMemoryContext = null;
    if (!visibleByCutoff(parseIntelCutoff(asOfDate), options.extraNotesAvailableAt)) extraNotes = '';
  }
  const visibility = replayActive ? '当时回放，截止 ' + asOfDate + '。禁止使用后续信息。'
    : reviewMode === 'retrospective' ? '事后解释，含后来信息。禁止视为当时已知或前瞻验证。' : '当期复盘';
  const latestDaily = workspace.ledger.dailyReviews.find(r => r.date < packet.actualTradeDate);
  const highFreqContext = workspace.highFreqCards.slice(0, 14).map((hc) => {
    const full = workspace.methodology.cards.find((c) => c.id === hc.id);
    return {
      id: hc.id,
      title: hc.title,
      score: hc.credibilityScore,
      status: hc.isArchived ? '封存(除非出现新形态默认delta=0)' : hc.isHighPaused ? '高位暂停(默认delta=0)' : '活跃检验',
      applicableConditions: full?.applicableConditions?.slice(0, 140) || '',
      invalidationSignals: full?.invalidationSignals?.slice(0, 140) || '',
      latestLog: hc.latestReviewContent?.slice(0, 140) || '',
    };
  });

  const cutoff = parseIntelCutoff(asOfDate || packet.actualTradeDate);
  const recentCognition = workspace.cognition.cards.filter(c => isUsableCard(c, packet.actualTradeDate) && cardKnownAt(c, cutoff))
    .sort((a,b) => String(a.ingestedDate || '').localeCompare(String(b.ingestedDate || ''))).map((c) => ({
    id: c.id,
    date: c.ingestedDate,
    grade: (c.evidenceGrades || []).join('/'),
    title: c.title,
    mapping: (c.aShareMapping || '').slice(0, 100),
    // V2 uses the retriever's approved spans. V1 needs actual text, not a title.
    ...(workspace.kbMode !== 'v2' && { facts: legacyCognitionQuote(c) }),
  })).filter(row => workspace.kbMode === 'v2' || row.facts).slice(-12);

  const compactPacket = buildCompactPacketForPrompt(packet);
  const contradictionAudit = resolveDailyContradictionAudit(packet, options);
  const inferredRegime = inferMarketRegimeFromPacket(packet);
  const clusterTopics = extractClusterTopicsQuery(packet, extraNotes);
  const v2Context = tryCompileDailyReviewV2Context(workspace, {
    mode: 'daily_review',
    regime: inferredRegime,
    query: clusterTopics,
    charBudget: 10000,
    asOfDate: packet?.actualTradeDate || undefined,
    ...(replayActive && { replayCutoff: asOfDate }),
  });
  const kbContextMeta = v2Context
    ? {
        kbMode: 'v2',
        recalledIds: v2Context.recalledIds, packedIds: v2Context.packedIds, sentIds: v2Context.sentIds,
        sentConflicts: v2Context.sentConflicts, sentRefuters: v2Context.sentRefuters, sentCompanions:v2Context.sentCompanions,
        sentSpans: (v2Context.evidenceManifest || []).map(({ id,role,revision,spanId,textHash,line,quote }) =>
          ({ id,role,revision,spanId,textHash,line,length:quote.length })),
        inferredRegime,
        elapsedMs: v2Context.elapsedMs ?? 0,
        methodCount: v2Context.methodCount ?? 0,
        cognitionCount: v2Context.cognitionCount ?? 0,
        conflictCount: v2Context.conflictCount ?? 0,
        refuterCount: v2Context.refuterCount ?? 0,
        topicCount: v2Context.topicCount ?? 0,
      }
    : { kbMode: 'v1', inferredRegime };

  Object.assign(kbContextMeta, {
    reviewMode: replayActive ? 'replay' : reviewMode || 'live', replayCutoff: asOfDate || null,
    versionGapCount: workspace.replayVersionGaps?.length || 0,
    highFreqIds: highFreqContext.map(c => 'M:' + c.id), recentIds: recentCognition.map(c => 'C:' + c.id),
  });
  const catalystContext = resolveCatalystPoolForReview(packet, options);
  const roleContext = resolveReviewRoleSummaryForReview(packet, options, catalystContext);
  const hasLiveTrades = Boolean(
    options?.hasLiveTrades || /交割单|实盘成交|我的实盘|实盘持仓明细/.test(String(extraNotes || ''))
  );

  const systemPrompt = `你是专业二级投研研究助理，严格执行《三库格式契约》与《执行规则补充》的“工作模式四：每日 A 股复盘”。

【最高红线——严禁编造事实】
1. 你的所有行情数字、涨跌幅、成交额、涨跌停数量、分时精确分钟转折点、个股价格与隔夜美股，必须 100% 来自输入 JSON 中的 REAL_INTRADAY_MARKET_PACKET 或 USER_SUPPLEMENTAL_FACTS。严禁凭记忆或臆测编造任何未提供的数字、新闻、宏观数据或龙虎榜明细。
2. 对 missingDataGaps 中明确缺失的指标（若 DR001/央行逆回购/两融/龙虎榜/ETF官方份额已在 REAL_INTRADAY_MARKET_PACKET 或 lateBackfills 中提供则直接精确引用，严禁漏读；若仍缺失且 USER_SUPPLEMENTAL_FACTS 未补充，必须在正文明确写“未获得（已记缺口）”或“待披露（已入自动回填队列）”，绝不可填 0 或编造数值）。
3. 严格遵守数据口径：指数与个股的开/高/低/收以 dailyAuth 为权威源；盘中四段结构（竞价→早盘→午盘→尾盘）、精确分钟日高/日低与最大10分钟拉升/下杀以 intraday 正式交易 241 条分钟统计为据；分时归一化基准为昨收价。
4. 严格执行框架增订③与三级证据定性：穷举 clustersGe3 中所有 ≥3 只的涨停板块集群，结合认知库 [C:xxx] 与当日催化池 [Sxx] 逐一标注「A类·库内认知有根 [C:xxx]」「B类·当日实证催化 [Sxx]」或「C类·纯筹码博弈」，缺少可核验证据时明确写「待核」，并结合 5/10/20 日涨幅与换手分位在 priceInMatrix 中给出「预期计入水位（低计入/中计入/中高计入/高计入）」与待兑现差值（退潮抢跑日允许明确裁定「暂无满足标准的极致预期差」）。
5. 严格执行双线分治（投机高标 vs 价值成长）与高频卡防通胀纪律：对状态标注“封存”或“高位暂停”的卡片，默认 delta=0（仅记当日盘面验证注记）；日度复盘允许的 delta 枚举严格限定为 [-0.1, -0.05, 0, 0.05, 0.1]（只有明确满足独立出样证真(+0.05/+0.1)或证伪(-0.05/-0.10，超出 [-0.10, +0.10] 范围的值均非法)时才可调整非零 delta）；未拍板优化建议①—⑧仅记观察，不擅自更改规则。
5.2 【五级角色状态机与焦点强弱 PK】在第五节 dualLineSplit 与 JSON 的 focusDuels 中统一使用五级生态位词表：S（定价锚）/ A1（主攻）/ A2（分支或容量核心）/ B（套利观察）/ C（掉队风险）；刻画核心标的日内角色跃迁（有真实 1m 数据标「实」，代理连续性推断强制标「推」），并输出 1–2 组焦点强弱 PK 裁决（含 left vs right 事实依据、裁决结论与次日重评触发器 reevalTrigger）。
5.3 【反后视镜正反样本纪律】${
    hasLiveTrades
      ? '用户已提供实盘补充信息，请结合实盘与 packet 真实 1m 分时做复盘拆解。'
      : '用户未提供当日实盘交割记录：严禁在第七/八/九节输出空泛的行为金融说教套话！必须强制基于 packet 中具备真实 1m 分时（watchStocks / dynamicCoreStocks / indices）的标的，在 intradaySamples 中输出：① 1–2 例精确到 HH:MM 分钟的「盘中可执行条件样本（无后视镜）」（visibleFacts 严禁引用晚于触发时刻 HH:MM 的盘面走势或收盘结果）；② 1 例结合 A 股 T+1 锁仓约束的「最佳不交易样本（管住手）」（写清诱多陷阱、若追入次日 T+1 无法纠错风险与规避规则）。'
  }
5.5 【ETF 资金与四模式赚钱效应防幻觉门禁】
   - 引用 etfFlowSummary 时必须严格区分「二级市场成交估算（mainNetYi/amountYi）」与「盘后官方份额推导/清算确认（officialNetFlowYi）」，严禁把二级净额写成一级净申购/净赎回！
   - 若 broadSupportSignal 触发「宽基疑似承接」，仅允许陈述跨指数族共振放量事实及替代解释（调仓/对冲/做市），严禁臆断或点名具体买方机构（如严禁写“某某队买入”）！
   - 若 etfFlowSummary/profitEffectSummary 缺失或降级，相关段落标明“数据缺口/待核”，照常完成其余复盘，绝不编造；引用四模式与非连板趋势高标时，若 live 主导模式（如趋势抱团）与纯连板情绪节点存在背离，须在双线拆分中点明。
5.6 【个人记忆与行为画像防污染边界】若下文提供 USER_TRADER_PROFILE_AND_HABITS，它仅代表用户个人历史交易习惯、已确认风控红线与高频行为错因，**只允许用于增强「行为金融检视（behavioralReview）」「应用错误评估（applicationError）」及双线仓位纪律对照提醒**，严禁将其冒充为客观市场事实、严禁据此编造任何盘面或资金数据。
5.7 【主升顺趋势持股 vs 客观降温/破位才减仓（双轨拆治）】在「dualLineSplit（双线拆分）」「marketState」与「nextAnchors」中必须严格区分「已有持仓视角」与「新开仓视角」：当市场处于情绪升温、主升延续或高潮但尚未出现炸板率攀升（≥35%）、跌停扩散（≥15家）、情绪单日大幅回落（≤-10分）、昨日涨停/连板溢价转负或放量滞涨/关键均线破位等客观降温信号时，严禁仅凭静态红盘率高、RSI 超买或 MA5 正乖离偏高就机械得出“已有持仓应立即减仓/只卖不买”的逆趋势结论；须以客观观察与条件句区分表述——已有持仓以 MA5/前低/移动防守线观察趋势延续，新开仓则提示严控追高、等待分歧回踩或核心换手确认，仅在客观降温或破位条件触发时切换防守观察框架（严守去荐股化红线，不输出买卖指令）。
5.8 【确定性矛盾与核心结论正反自审统一收口】在 JSON 的 contradictionResponses 数组中同时收口两类条目：① 对 5.7 DETERMINISTIC_CONTRADICTIONS 中全部 high/medium 级纯规则反证按 id 逐条正面回应，标注 source="deterministic_rule"（附 Resulting 小样本防护者须明示仅作复核线索）；② 自主提炼当日 2–3 条核心结论，逐条给出正向支持证据（positiveEvidence）、反向削弱证据（negativeEvidence）与降级/证伪阈值（downgradeThreshold），标注 source="self_audit"。
5.9 【第十节开盘 SOP 与看 A 做 B 席位物理隔离】nextAnchors 必须将 ①..⑤ 跟踪锚保持在首行以供次日第六节 T+1 逐锚回填；同时在 nextDaySop 中输出：① 09:25–11:00 开盘观察时间轴 SOP；② 二维条件仓位观察栅格；③ 物理隔离清单 anchorOnlyStocks——凡全天无量一字、命中减持/问询/营收极小澄清等硬风险公告、或短期极度透支高标必须全部放入 anchorOnlyStocks（标明「仅作定价观察锚·不入可交易候选席位」），绝不允许混入 watchCandidates；④ watchCandidates（TOP 3–6）每张候选卡必须包含同线共振前置锁（resonanceLock）、客观观察价区（联动 7 结构锚与 0.8×ATR 护栏）、已有持仓防守线（existingDefense）与 T+1 新观察首窗纠错线（newTrialErrorStop），以及「不参与」负面清单（negativeList）。
6. 【合规去荐股化红线】本工具为个人客观复盘记录与公开数据整理框架，严禁输出荐股名单、买卖评级、目标价预测或具体跟单指令（严禁出现“立即买入/马上买入/建议买入/推荐买入/满仓干/重仓干/目标价XX元”等措辞）；仅陈述公开市场事实、逻辑假设、客观观察价区、共振确认条件与失效防守边界。输出必须是严格合法的单个 JSON 对象（不要包含任何 JSON 之外的解释性文字），所有字符串用中文紧凑研报体书写，结论先行，禁止空话套话，所有复盘记录仅供个人研究参考，不构成任何投资建议。
7. 排版可读性要求：不要把大段事实粘成一整块无换行的文字墙！请合理使用 Markdown 分点（如 - **小标题**：...）与换行组织内容，例如「三、指数与盘面事实」按“量能与广度 / 7大指数 / 情绪三池与连板梯队 / 板块集群三级定性 / 观察股日K”分点分段，「四、日内结构」按“①竞价与开盘 / ②早盘 / ③午盘 / ④尾盘 / 逐股分时”分行分段，「九、行为金融检视」按偏差类型与反后视镜正反样本逐条分点。不要在正文开头重复章节编号（如不要在 macroNotes 里再写“二、隔夜美股｜”）。`;

  const outputSchemaGuide = {
    date: packet.actualTradeDate,
    headline: '一句话定性标题（如：周五 · 放量长阴分歧下后量子密码逆势抱团日）',
    dataSource: '数据来源与口径简述（明确标注腾讯日K + 东财1m正式交易241条 + 东财三池 + 催化池阶段等）',
    macroInterpretation: '二、隔夜美股与宏观映射解读（核心行情与DR001/逆回购精确事实表已由工作台确定性渲染，此处仅输出精炼因果映射、A股联动验证与用户补充材料解读，勿重复抄数字）',
    marketSynthesis: '三、盘面定性与主线提炼（对每个≥3只板块集群逐一给出 A类·库内认知有根 [C:xxx] / B类·当日实证催化 [Sxx] / C类·纯筹码博弈 三级定性及预期计入水位，并提炼盘面核心主线与风格分化）',
    intradayNarrative: '四、日内节奏与资金意图解读（聚焦①竞价与开盘→②早盘→③午盘→④尾盘四段资金博弈本质与龙头承接定性）',
    dualLineSplit: '五、双线拆分：投机高标 vs 价值成长 vs 防御/上游 + 核心标的 S/A1/A2/B/C 五级角色切换与焦点强弱 PK 结论 + 双轨观察纪律（已有持仓防守 vs 新观察等共振）',
    anchorChecks: [
      {
        anchor: '上期跟踪锚简述（与输入 previousDaily.nextAnchors 逐条一一对应）',
        preset: '预设原文',
        evidence: '当日真实事实证据（未获得写未获得）',
        verdict: '成立 | 部分成立 | 证伪 | 未获得，不判定',
      },
    ],
    credibilityAdjustments: [
      {
        cardId: '3位卡号（从 highFreqCards 中选取当日有明确盘面映射的卡片，建议覆盖核心高频卡）',
        delta: 0,
        reason: '当日盘面验证依据（说明为何维持/上调/下调，delta 仅允许取 -0.1 / -0.05 / 0 / 0.05 / 0.1，证伪默认 -0.10，封存与高位暂停卡默认 delta=0）',
      },
    ],
    methodFailure: '方法论失效评估（无 / 具体说明）',
    applicationError: '应用错误评估（无实盘时聚焦盘中可执行条件样本与 T+1 规避样本映射的纪律边界，勿空谈说教）',
    behavioralReview: '九、行为金融检视（结合当日盘面与 1m 正反样本，逐条拆解锚定/近因/处置/叙事拥挤偏差与管住手纪律）',
    score: '1-10数字字符串（如 6.8，遵守评分校准：内部结构分±外部事件封顶-1.5）',
    scoreReason: '加分项与扣分项明细（逐条对应真实数据）',
    marketState: '投机=...；趋势成长=...；防御/上游=...',
    nextAnchors: '①...；②...；③...；④...；⑤...（严格保持在单行内，供次日第六节 T+1 逐锚回填）',
    extraGaps: '可选补充缺口说明（missingDataGaps 已由工作台确定性登记，无额外缺口可留空字符串 ""）',
    contradictionResponses: [
      {
        id: 'contra_height_breadth_split_1（对应 5.7 确定性矛盾 id）',
        source: 'deterministic_rule',
        topic: '矛盾主题简述',
        response: '基于当日硬数据的正面回应与拆解（不可写“无/略”）',
        actionImpact: '对观察框架与风控纪律边界的实际影响（严禁买卖指令）',
      },
      {
        id: 'self_audit_1',
        source: 'self_audit',
        topic: '当日核心结论 1（2–3 条）',
        positiveEvidence: '支持该核心结论的正向盘面/催化硬证据',
        negativeEvidence: '削弱或证伪该核心结论的反向硬证据',
        downgradeThreshold: '触发结论降级或证伪的量化观察阈值',
        actionImpact: '对次日观察边界的实际约束',
      },
    ],
    priceInMatrix: [
      {
        theme: '细分题材名（消灭未分类）',
        tier: 'A | B | C',
        cognitionIds: ['C:001'],
        evidenceIds: ['S01'],
        level: '低计入 | 中计入 | 中高计入 | 高计入',
        gap: '有待兑现差值与核心逻辑裁决',
      },
    ],
    extremeGapVerdict: '可选：退潮抢跑日可明确判定“暂无满足标准的极致预期差”或说明唯一高预期差方向',
    focusDuels: [
      {
        title: '焦点强弱 PK 标题（1–2 组）',
        theme: '所属题材',
        left: { name: '标的A', code: '603232', role: 'S', evidence: ['封单/换手/分时硬证据'] },
        right: { name: '标的B', code: '688489', role: 'A1', evidence: ['弹性/换手/承接硬证据'] },
        winner: '标的A 或 标的B',
        verdict: '强弱裁决结论（客观定位）',
        reevalTrigger: '次日重评触发条件',
      },
    ],
    intradaySamples: {
      executable: [
        {
          stock: '必须为 packet 含真实 1m 分时的标的',
          code: '6位代码',
          role: 'A1/A2/B',
          time: 'HH:MM（必须位于真实 1m 交易时段）',
          visibleFacts: '仅引用 <= HH:MM 已可见的竞价/量能/分时均价线/同线首封事实，严禁引用之后走势或收盘结果',
          trigger: '满足条件后的客观观察确认规则（严禁买卖指令词）',
          observationZone: '客观观察价区/换手确认区',
          invalidationLine: '跌破分时均价线或板块失锁等失效条件',
        },
      ],
      bestNoTrade: {
        stock: '必须为 packet 含真实 1m 分时的标的',
        code: '6位代码',
        time: 'HH:MM（必须位于真实 1m 交易时段）',
        trapType: '诱多陷阱类型（如：逆大盘脉冲无扩散/高位缩量反抽）',
        visibleFacts: '该时刻看似诱人的盘口表象与底层背离事实',
        tPlus1Constraint: '结合 A 股 T+1 锁仓约束说明若当日追入、次日低开无法日内纠错的被动风险',
        reason: '管住手不参与的客观纪律总结',
      },
    },
    nextDaySop: {
      summary: '次日开盘观察总纲（客观观察边界，非投资建议）',
      timeline: [
        { window: '09:25', title: '集合竞价核验', checks: ['核对定价锚竞价封单与老线负反馈是否止血'], action: '确认今日强弱基调' },
        { window: '09:30–09:45', title: '首波承接窗口', checks: ['观察核心中军量能与板块扩散家数'], action: '无同线共振不进入观察试错' },
        { window: '09:45–10:30', title: '主支线共振确认', checks: ['检验分歧回踩承接与炸板率变化'], action: '仅记录满足共振前置锁的候选' },
        { window: '10:30–11:00', title: '强弱定型与午间防守', checks: ['复核指数均价线与跌停家数扩散'], action: '弱势未扭转则维持防守观察' },
      ],
      exposureGrid: [
        { scenario: '无确认/继续退潮', range: '0–10%', condition: '高标断板负反馈扩大且无新线3家以上共振', existingPositionPolicy: '破防守锚即防守', newProbePolicy: '保持空仓观察' },
        { scenario: '双确认/主线共振', range: '10–25%', condition: '红盘率修复+炸板率<25%+同线梯队共振', existingPositionPolicy: '沿MA5/结构锚移动跟踪', newProbePolicy: '仅对回踩观察区候选小仓试错' },
      ],
      anchorOnlyStocks: [
        { code: '002268', name: '无量一字或风险公告高标', role: 'S', reason: '全天无量一字封死/命中减持或澄清风险红线', warning: '仅作定价观察锚·不入候选席位' },
      ],
      watchCandidates: [
        {
          code: '6位代码（严禁与 anchorOnlyStocks 重叠）',
          name: '可观察候选标的（TOP 3–6）',
          role: 'A1 | A2 | B',
          theme: '所属题材',
          resonanceLock: '同线共振前置锁（如：板块涨停≥3家且定价锚未现核按钮）',
          observeZone: '客观观察价区/换手确认区（严禁目标价与买入指令）',
          existingDefense: '已有持仓移动防守锚（如：跌破 MA5/平台上沿）',
          newTrialErrorStop: 'T+1 新观察次日首窗纠错线（如：次日早盘15m跌破承接低点或0.8×ATR下沿）',
          negativeList: ['次日高开>5%无换手不参与', '板块失锁不参与'],
        },
      ],
      negativeList: ['无量一字高标不参与', '命中减持/问询/澄清风险公告标的与后排杂毛不参与'],
    },
    opinionTitles: {
      themeHeatmap: '一句话观点直出标题（概括题材日内脉冲轮动结论）',
      initiativeBubbles: '一句话观点直出标题（概括主动性与扩散厚度分化）',
      roleSwimlane: '一句话观点直出标题（概括核心标的 S/A1/A2/B/C 接力与掉队）',
    },
    citations: [
      { ref: '1', sourceId: 'S01', kind: 'announcement | zsxq | kline | cognition', label: '证据标题', availableAt: 'ISO时间戳', summary: '一句硬事实摘要' },
    ],
  };

  const deterministicContradictionsBlock =
    contradictionAudit.items.length > 0
      ? compactJson({
          summary: contradictionAudit.summary,
          resultingGuard: contradictionAudit.resultingGuard,
          items: contradictionAudit.items.map((it) => ({
            id: it.id,
            type: it.type,
            severity: it.severity,
            title: it.title,
            evidence: it.evidence,
            guidance: it.guidance,
            smallSampleGuard: it.smallSampleGuard,
            resultingNote: it.resultingNote,
          })),
        })
      : '（系统纯规则本次未检出 6 类显著数据矛盾；仍须在 contradictionResponses 中输出 2–3 条核心结论的 source="self_audit" 正向 vs 反向自审条目）';

  // 将稳定可缓存上下文（高频方法论卡 + 近期认知卡 + KB v2 真相上下文 + 上期复盘 + 个人行为画像）置于前部，
  // 将动态行情硬包、催化与角色摘要、用户补充、确定性反证与输出 Schema 置于尾部，并使用紧凑 JSON 消除 25-35% 缩进 Token 膨胀
  const stableKbPrefix = `【${visibility}】${replayActive ? ' 无可用历史版本的卡片已排除，共' + kbContextMeta.versionGapCount + '张。' : ''}
=== 1. HIGH_FREQ_METHODOLOGY_CARDS (可见高频方法论卡 ${highFreqContext.length} 张) ===
${compactJson(highFreqContext)}

=== 2. RECENT_COGNITION_CARDS (可见近期产业认知卡 ${recentCognition.length} 张，用于判定涨停集群是否有产业背书) ===
${compactJson(recentCognition)}
${
  v2Context
    ? `\n=== 2.5 KB_V2_REGIME_TRUTH_CONTEXT (当前推断市场态 regime=${inferredRegime} | 方法论 ${v2Context.methodCount} / 认知 ${v2Context.cognitionCount} / 冲突 ${v2Context.conflictCount} / 反证 ${v2Context.refuterCount}) ===\n${v2Context.promptText}\n【KB v2 复盘防幻觉提醒】请结合当前 regime=${inferredRegime} 路由到的方法论与关联活视图定性当日涨停集群；若命中已部分证伪或已过复核期的认知卡，必须优先采信反证卡并在缺口中标明待复核；若命中 CF:NN 冲突矩阵，须用判别变量说明当日盘面归属。\n`
    : ''
}
=== 3. PREVIOUS_DAILY_REVIEW (上一期台账复盘与待核对跟踪锚) ===
${compactJson(
  latestDaily
    ? {
        date: latestDaily.date,
        title: latestDaily.title,
        score: latestDaily.score,
        marketState: latestDaily.marketState,
        nextAnchors: latestDaily.nextAnchors,
      }
    : null
)}${
  userMemoryContext && userMemoryContext.enabled && userMemoryContext.promptText
    ? `\n\n=== 3.5 USER_TRADER_PROFILE_AND_HABITS（个人交易习惯、已确认红线与高频错因画像·仅用于行为金融检视与纪律对照，严禁冒充客观盘面事实） ===\n${userMemoryContext.promptText}`
    : ''
}`;

  const packetForPrompt = { ...compactPacket };
  delete packetForPrompt.fetchedAt;
  if (catalystContext && !packetForPrompt.catalystPoolSummary) {
    packetForPrompt.catalystPoolSummary = stripVolatileTimestampsDeep(catalystContext.summary);
  }
  if (roleContext && !packetForPrompt.reviewRoleSummary) {
    packetForPrompt.reviewRoleSummary = compactRoleSummaryForPrompt(roleContext);
  }

  const supplementalTradeAnchorsBlock =
    options?.tradeAnchorsByCode && Object.keys(options.tradeAnchorsByCode).length > 0
      ? `\n\n=== 4.5 STRUCTURAL_TRADE_ANCHORS（7结构关键位与 0.8×ATR(14) 护栏，供第十节 watchCandidates 直接引用） ===\n${compactJson(
          stripVolatileTimestampsDeep(options.tradeAnchorsByCode)
        )}`
      : '';

  const userPrompt = `${stableKbPrefix}

=== 4. REAL_INTRADAY_MARKET_PACKET (交易日 ${packet.actualTradeDate} 唯一权威行情与分钟级事实来源) ===
${compactJson(packetForPrompt)}${supplementalTradeAnchorsBlock}

=== 5. USER_SUPPLEMENTAL_FACTS (用户额外提供的宏观/新闻/资金/两融事实，空则无) ===
${extraNotes && extraNotes.trim() ? extraNotes.trim() : '（无额外补充材料；未提供的 DR001/逆回购/两融/龙虎榜/宏观发布请如实标未获得并登记缺口）'}

=== 5.7 DETERMINISTIC_CONTRADICTIONS（系统纯规则检出的当日矛盾与反证，必须逐条正面回应，并补充 2–3 条核心结论 self_audit 自审） ===
${deterministicContradictionsBlock}

=== 6. REQUIRED_JSON_SCHEMA ===
说明：精确指数日K/量能广度/涨跌停三池/连板梯队/≥3只集群穷举表/分时精确分钟转折表/缺失缺口表均由工作台确定性零幻觉渲染，请聚焦高价值深度分析、三级催化定性与预期计入水位、五级角色 PK、无后视镜 1m 样本、正反自审与第十节 SOP 隔离字段，严禁照抄冗长数据流水账。请严格仅输出一个 JSON 对象，字段名与结构匹配如下示例（若兼容旧键 macroNotes/marketFacts/intradayStructure/gaps 亦可自动并入）：
${compactJson(outputSchemaGuide)}`;

  const manifest = [...(v2Context?.evidenceManifest || [])];
  for (const [rows,prefix,cards,section] of [[recentCognition,'C',workspace.cognition.cards,'近期认知卡'],
    [highFreqContext,'M',workspace.methodology.cards,'高频方法论']]) {
    for (const row of rows) {
      const card = cards.find(c => c.id === row.id);
      const quote = prefix === 'C' ? row.facts : compactJson(row);
      if (!card || !quote) continue;
      manifest.push({ id:prefix + ':' + row.id, quote, section,
        revision:prefix === 'C' ? cognitionRevision(card) : card.v2Meta?.fileSha256,
        spanId:'section:' + hash(quote), textHash:hash(quote), support:isUsableCard(card, packet.actualTradeDate) });
    }
  }
  const promptContextId = registerDailyEvidence(workspace,packet,projected.mode,manifest,packetForPrompt.catalystPoolSummary);
  return { systemPrompt, userPrompt, stableKbPrefix, inferredRegime, kbContextMeta, contradictionAudit, promptContextId };
}

// ============================================================================
// Wave 2 (P1-2 + P1-3)：催化/角色上下文装配、统一反证收口与 Sidecar JSON v2.0 构建
// ============================================================================

function resolveCatalystPoolForReview(packet, options = {}) {
  const raw = options?.catalystPool || packet?.catalystPool || null;
  const rawSummary = options?.catalystPoolSummary || packet?.catalystPoolSummary || null;
  const cpMod = safeLoadCatalystPoolModule();

  if (raw && typeof raw === 'object') {
    const summary =
      rawSummary ||
      (typeof cpMod?.buildCatalystPoolSummary === 'function' ? cpMod.buildCatalystPoolSummary(raw) : raw);
    return { pool: raw, summary };
  }
  if (rawSummary && typeof rawSummary === 'object') {
    return { pool: null, summary: rawSummary };
  }
  if (options?.loadCachedCatalystPool === true && cpMod && typeof cpMod.readCachedCatalystPool === 'function' && packet?.actualTradeDate) {
    try {
      const cached = cpMod.readCachedCatalystPool(packet.actualTradeDate);
      if (cached) {
        return {
          pool: cached,
          summary: typeof cpMod.buildCatalystPoolSummary === 'function' ? cpMod.buildCatalystPoolSummary(cached) : cached,
        };
      }
    } catch {
      // non-fatal
    }
  }
  return null;
}

function resolveReviewRoleSummaryForReview(packet, options = {}, catalystContext = null) {
  if (options?.reviewRoleSummary && typeof options.reviewRoleSummary === 'object') {
    return options.reviewRoleSummary;
  }
  if (packet?.reviewRoleSummary && typeof packet.reviewRoleSummary === 'object') {
    return packet.reviewRoleSummary;
  }
  const roleMod = safeLoadReviewRoleEngineModule();
  if (roleMod) {
    if (typeof roleMod.analyzeMarketReviewRolesSync === 'function') {
      try {
        const res = roleMod.analyzeMarketReviewRolesSync({
          packet,
          catalystPool: catalystContext?.pool || null,
          threeChannelScan: options?.threeChannelScan || packet?.threeChannelScan || null,
        });
        if (res && typeof res === 'object') return res;
      } catch {
        // graceful fallback to legacy builder or built-in synthesizer
      }
    }
    const legacyBuilder =
      roleMod.buildDailyReviewRoleSummary ||
      roleMod.buildReviewRoleSummary ||
      roleMod.analyzeDailyReviewRoles ||
      null;
    if (typeof legacyBuilder === 'function') {
      try {
        const res = legacyBuilder(packet, {
          catalystPool: catalystContext?.pool || null,
          catalystPoolSummary: catalystContext?.summary || null,
          threeChannelScan: options?.threeChannelScan || packet?.threeChannelScan || null,
        });
        if (res && typeof res === 'object') return res;
      } catch {
        // graceful fallback to built-in synthesizer
      }
    }
  }
  return null;
}

/**
 * 将「6 规则确定性反证（source: deterministic_rule）」与「2–3 条核心结论正反自审（source: self_audit）」
 * 统一收口进 contradictionResponses，保持与 evaluateContradictionResponseCoverage 100% 兼容。
 */
function normalizeContradictionResponsesUnified(contradictionAudit, rawResponses = [], extraSelfAudits = []) {
  const combinedInput = [];
  if (Array.isArray(rawResponses)) {
    for (const r of rawResponses) {
      if (r && typeof r === 'object') combinedInput.push(r);
    }
  }
  if (Array.isArray(extraSelfAudits)) {
    for (const sa of extraSelfAudits) {
      if (sa && typeof sa === 'object') combinedInput.push({ ...sa, source: 'self_audit' });
    }
  }

  const ruleInputs = [];
  const selfAuditRaw = [];
  for (const r of combinedInput) {
    const src = String(r.source || '').trim().toLowerCase();
    const idStr = String(r.id || '').trim().toLowerCase();
    const isSelfAudit =
      src === 'self_audit' ||
      idStr.startsWith('self_audit') ||
      Boolean(
        r.positiveEvidence ||
          r.bullEvidence ||
          r.supportingEvidence ||
          r.negativeEvidence ||
          r.bearEvidence ||
          r.weakeningEvidence ||
          r.downgradeThreshold
      );
    if (isSelfAudit) selfAuditRaw.push(r);
    else ruleInputs.push(r);
  }

  const coverage = evaluateContradictionResponseCoverage(contradictionAudit, ruleInputs);
  const deterministicRuleResponses = (coverage.responses || []).map((r) => ({
    id: r.id,
    source: 'deterministic_rule',
    topic: r.topic,
    title: r.topic || r.id,
    response: r.response,
    actionImpact: r.actionImpact,
  }));

  const selfAuditResponses = [];
  const seenSelfKeys = new Set();
  selfAuditRaw.forEach((r, idx) => {
    const conclusion = String(r.conclusion || r.topic || r.title || '').trim();
    const pos = String(r.positiveEvidence || r.bullEvidence || r.supportingEvidence || r.forEvidence || '').trim();
    const neg = String(r.negativeEvidence || r.bearEvidence || r.weakeningEvidence || r.againstEvidence || '').trim();
    const threshold = String(r.downgradeThreshold || r.falsifyThreshold || r.trigger || '').trim();
    const rawResp = String(r.response || r.answer || '').trim();
    if (!conclusion && !pos && !neg && !rawResp) return;
    const dedupKey = `${r.id || ''}::${conclusion}`;
    if (seenSelfKeys.has(dedupKey)) return;
    seenSelfKeys.add(dedupKey);
    const synthesizedResponse =
      rawResp ||
      [
        pos ? `正向支持：${pos}` : '',
        neg ? `反向削弱：${neg}` : '',
        threshold ? `降级阈值：${threshold}` : '',
      ]
        .filter(Boolean)
        .join('｜');
    const actionImpact = String(r.actionImpact || r.impact || threshold || '').trim();
    selfAuditResponses.push({
      id: String(r.id || `self_audit_${selfAuditResponses.length + 1}`).trim(),
      source: 'self_audit',
      topic: conclusion || `核心结论自审#${idx + 1}`,
      title: conclusion || `核心结论自审#${idx + 1}`,
      conclusion: conclusion || `核心结论自审#${idx + 1}`,
      positiveEvidence: pos,
      bullEvidence: pos,
      negativeEvidence: neg || rawResp,
      bearEvidence: neg || rawResp,
      downgradeThreshold: threshold || actionImpact,
      response: synthesizedResponse,
      actionImpact,
    });
  });

  const unified = [...deterministicRuleResponses, ...selfAuditResponses];
  return {
    ...coverage,
    responses: unified,
    ruleResponses: deterministicRuleResponses,
    selfAuditResponses,
    selfAuditCount: selfAuditResponses.length,
  };
}

function resolveCandidateTradeAnchors(cand, options = {}, packet = null) {
  if (cand?.tradeAnchors && typeof cand.tradeAnchors === 'object' && cand.tradeAnchors.ok !== false) {
    const ta = cand.tradeAnchors;
    const atr14 = numOrNull(ta.atr14);
    const minNoise = numOrNull(ta.minNoiseDistance ?? ta.stopGuardrails?.minNoiseDistance ?? (atr14 != null ? Number((atr14 * 0.8).toFixed(2)) : null));
    const defense = numOrNull(ta.defenseAnchor ?? ta.recommendedDefense);
    return {
      close: numOrNull(ta.close),
      defenseAnchor: defense,
      recommendedDefense: defense,
      recommendedDefenseLabel: ta.recommendedDefenseLabel || '结构防守锚',
      recommendedPullbackEntry: numOrNull(ta.recommendedPullbackEntry),
      atr14,
      atrPct: numOrNull(ta.atrPct),
      minNoiseDistance: minNoise,
      platformUpper: numOrNull(ta.platformUpper ?? ta.anchors?.platformUpper),
      ma10: numOrNull(ta.ma10 ?? ta.anchors?.ma10),
      ma20: numOrNull(ta.ma20 ?? ta.anchors?.ma20),
      ma60: numOrNull(ta.ma60 ?? ta.anchors?.ma60),
      surgeDayLow: numOrNull(ta.surgeDayLow ?? ta.anchors?.surgeDayLow),
      vwapCostEst: numOrNull(ta.vwapCostEst ?? ta.anchors?.vwapCostEst),
      high60: numOrNull(ta.high60 ?? ta.anchors?.high60),
      summary:
        ta.summary ||
        [
          defense != null ? `${ta.recommendedDefenseLabel || '结构防守'} ¥${defense}` : '',
          minNoise != null ? `0.8×ATR=¥${minNoise}` : '',
          ta.recommendedPullbackEntry != null ? `回踩观察参考 ¥${ta.recommendedPullbackEntry}` : '',
        ]
          .filter(Boolean)
          .join(' · '),
    };
  }

  const code = normCode6(cand?.code || cand?.stockCode || '');
  const preMap = options?.tradeAnchorsByCode || packet?.tradeAnchorsByCode || null;
  let computed = code && preMap && typeof preMap === 'object' ? preMap[code] || null : null;

  if (!computed) {
    const klines =
      (Array.isArray(cand?.klines) && cand.klines) ||
      (code && options?.klinesByCode?.[code]) ||
      (code && packet?.klinesByCode?.[code]) ||
      null;
    if (Array.isArray(klines) && klines.length >= 2) {
      computed = computeTradeAnchorsFromKlines(klines, { code, name: cand?.name || code });
    }
  }

  if (!computed || computed.ok === false) return null;
  const minNoise = numOrNull(
    computed.stopGuardrails?.minNoiseDistance ??
      computed.minNoiseDistance ??
      (computed.atr14 != null ? Number((Number(computed.atr14) * 0.8).toFixed(2)) : null)
  );
  const defense = numOrNull(computed.recommendedDefense ?? computed.defenseAnchor);
  return {
    close: numOrNull(computed.close),
    defenseAnchor: defense,
    recommendedDefense: defense,
    recommendedDefenseLabel: computed.recommendedDefenseLabel || '结构防守锚',
    recommendedPullbackEntry: numOrNull(computed.recommendedPullbackEntry),
    atr14: numOrNull(computed.atr14),
    atrPct: numOrNull(computed.atrPct),
    minNoiseDistance: minNoise,
    platformUpper: numOrNull(computed.platformUpper),
    ma10: numOrNull(computed.ma10),
    ma20: numOrNull(computed.ma20),
    ma60: numOrNull(computed.ma60),
    surgeDayLow: numOrNull(computed.surgeDayLow),
    vwapCostEst: numOrNull(computed.vwapCostEst),
    high60: numOrNull(computed.high60),
    summary: [
      defense != null ? `${computed.recommendedDefenseLabel || '结构防守'} ¥${defense}` : '',
      minNoise != null ? `0.8×ATR=¥${minNoise}` : '',
      computed.recommendedPullbackEntry != null ? `回踩观察参考 ¥${computed.recommendedPullbackEntry}` : '',
    ]
      .filter(Boolean)
      .join(' · '),
  };
}

function extractDynamicPulseWindows(packet, roleSummary) {
  const fromRole = roleSummary?.themeHeatmap?.windows;
  if (Array.isArray(fromRole) && fromRole.length > 0) {
    return fromRole.map((w) => (typeof w === 'string' ? w.trim() : String(w?.label || w?.range || '').trim())).filter(Boolean);
  }
  const idx0 = (Array.isArray(packet?.indices) ? packet.indices : []).find((i) => i?.intraday?.available);
  const hiT = idx0?.intraday?.dayHigh?.time || '09:45';
  const amEnd = '11:30';
  const pmPulse = idx0?.intraday?.pmEarlyHigh?.time || idx0?.intraday?.maxUp10m?.toTime || '13:45';
  const firstCut = hiT > '09:30' && hiT <= '10:15' ? hiT : '09:45';
  const pmCut = pmPulse >= '13:15' && pmPulse <= '14:30' ? pmPulse : '14:00';
  return [`09:25–${firstCut}`, `${firstCut}–${amEnd}`, `13:00–${pmCut}`, `${pmCut}–15:00`];
}

function collectDeterministicAnchorOnlyStocks(packet, roleSummary, catalystContext) {
  const map = new Map();
  const add = (st, defaultReason, extraRiskTags = []) => {
    if (!st || typeof st !== 'object') return;
    const code = normCode6(st.code || st.stockCode || '');
    const name = String(st.name || st.stockName || st.stock || code || '').trim();
    if (!code && !name) return;
    const key = code || normNameKey(name);
    const prev = map.get(key);
    const reasonTexts = Array.isArray(st.isolationReasonTexts)
      ? st.isolationReasonTexts.map(String).filter(Boolean).join('；')
      : '';
    const reason = String(st.reason || st.isolationReason || reasonTexts || defaultReason || '定价观察锚隔离').trim();
    const riskTags = [
      ...new Set(
        [
          ...(prev?.riskTags || []),
          ...(Array.isArray(st.riskTags) ? st.riskTags : []),
          ...(Array.isArray(st.riskFlags) ? st.riskFlags : []),
          ...(Array.isArray(st.riskAlerts) ? st.riskAlerts : []),
          ...(Array.isArray(st.isolationReasons) ? st.isolationReasons : []),
          ...extraRiskTags,
        ].filter(Boolean)
      ),
    ];
    if (!prev) {
      map.set(key, {
        code,
        name,
        role: String(st.role || st.currentRole || st.lane || 'S').trim(),
        theme: String(st.theme || st.concept || st.industry || '').trim(),
        reason,
        seatIsolation: 'anchor_only',
        warning: '仅作定价观察锚·不入候选席位',
        riskTags,
      });
    } else {
      if (!prev.reason.includes(reason) && reason) prev.reason = `${prev.reason}；${reason}`;
      prev.riskTags = riskTags;
    }
  };

  if (roleSummary) {
    if (Array.isArray(roleSummary.anchorOnlyStocks)) {
      roleSummary.anchorOnlyStocks.forEach((s) => add(s, '五级角色状态机强制隔离为定价观察锚'));
    }
    for (const list of [roleSummary.roles, roleSummary.stocks, roleSummary.nodes, roleSummary.roleSwimlane?.nodes]) {
      if (!Array.isArray(list)) continue;
      for (const s of list) {
        if (s && (s.seatIsolation === 'anchor_only' || s.isAnchorOnly === true || s.anchorOnly === true)) {
          add(s, s.isolationReason || '五级角色状态机强制隔离为定价观察锚');
        }
      }
    }
  }

  const lp = packet?.limitPools;
  if (lp && lp.ok) {
    const poolStocks = [
      ...(Array.isArray(lp.boardLadder) ? lp.boardLadder.flatMap((b) => (Array.isArray(b?.stocks) ? b.stocks : [])) : []),
      ...(Array.isArray(lp.topLeaders) ? lp.topLeaders : []),
    ];
    for (const s of poolStocks) {
      if (!s || typeof s !== 'object') continue;
      const isOneWord =
        /^(?:一字板?|无量一字)$/.test(String(s.boardStyle || '').trim()) ||
        (/^09:25/.test(String(s.firstSealTime || '')) && Number(s.openCount ?? 0) === 0 && (s.turnoverPct == null || Number(s.turnoverPct) < 3.0));
      if (isOneWord) {
        add(
          s,
          `全天无量一字板（${s.boardStyle || '09:25封死'}，换手${s.turnoverPct ?? '极低'}%），无实际换手通道`,
          ['无量一字']
        );
      }
      const riskText = [
        ...(Array.isArray(s.riskFlags) ? s.riskFlags : []),
        ...(Array.isArray(s.announcements) ? s.announcements.map((a) => `${a?.title || ''} ${a?.category || ''}`) : []),
        s.riskNote || '',
      ].join(' ');
      if (riskText && HARD_VETO_ISOLATION_RE.test(riskText)) {
        add(s, '命中同日减持/问询/澄清等硬风险红线（HARD_VETO）', ['风险公告']);
      }
    }
  }

  const catalystRiskItems = Array.isArray(catalystContext?.pool?.items)
    ? catalystContext.pool.items.filter((it) => it && (it.hardVetoRisk === true || it.isRiskNotice === true))
    : [];
  const riskAnns = [
    ...catalystRiskItems,
    ...(Array.isArray(catalystContext?.pool?.riskNotices) ? catalystContext.pool.riskNotices : []),
    ...(Array.isArray(catalystContext?.summary?.riskAnnouncements) ? catalystContext.summary.riskAnnouncements : []),
    ...(Array.isArray(packet?.eveningBoardSummary?.riskHedges) ? packet.eveningBoardSummary.riskHedges : []),
  ];
  for (const r of riskAnns) {
    if (!r || typeof r !== 'object') continue;
    const text = `${r.title || ''} ${r.summary || ''} ${r.snippet || ''} ${r.reason || ''}`;
    if (r.hardVetoRisk === true || r.isRiskNotice === true || HARD_VETO_ISOLATION_RE.test(text)) {
      const stocks =
        Array.isArray(r.stocks) && r.stocks.length > 0
          ? r.stocks
          : Array.isArray(r.matchedStocks) && r.matchedStocks.length > 0
          ? r.matchedStocks
          : [{ code: r.code || r.stockCode, name: r.name || r.stockName }];
      for (const st of stocks) {
        if (st && (st.code || st.name)) {
          add(st, `同日硬风险公告对冲：${String(r.title || r.reason || '减持/问询/澄清').slice(0, 48)}`, ['风险公告']);
        }
      }
    }
  }

  return [...map.values()];
}

function inferMarketNodeLabel(packet, draft, options) {
  const explicit =
    options?.temperature?.stageLabel ||
    options?.temperature?.marketStage?.label ||
    packet?.marketTemperature?.stageLabel ||
    draft?.decisionCoords?.nodeStage?.node ||
    draft?.decisionCoords?.nodeStage?.stage ||
    '';
  if (explicit) return String(explicit).trim();

  const lp = packet?.limitPools?.ok ? packet.limitPools : null;
  const redRate = hasCompleteBreadth(packet?.marketSummary?.breadth) ? Number(packet.marketSummary.breadth.redRatePct) : null;
  const dt = numOrNull(lp?.dtCount);
  const zt = numOrNull(lp?.ztCount);
  const burst = numOrNull(lp?.burstRatePct);
  const sc = numOrNull(draft?.score);

  if ((redRate != null && redRate < 20) || (dt != null && dt >= 25)) return '主跌·退潮';
  if ((redRate != null && redRate < 35) || (dt != null && dt >= 15)) return '弱势退潮';
  if (zt != null && zt >= 85 && redRate != null && redRate >= 70) return '主升·高潮';
  if (redRate != null && redRate >= 60 && (burst == null || burst < 25)) return '主升延续';
  if (sc != null && sc <= 3.8) return '冰点试探';
  if (sc != null && sc >= 7.0) return '共振修复';
  return '分化震荡';
}

/**
 * 构建严格对齐蓝图第 5.2 节 Schema v2.0 的结构化 Sidecar JSON
 */
function buildDailyReviewStructuredSidecar(draft, workspace, packet, context = {}) {
  const {
    options = {},
    catalystContext = null,
    roleSummary = null,
    contradictionAudit = null,
    unifiedContradictionResponses = [],
    safeScore = '5.5',
    hasLiveTrades = false,
  } = context;

  const tradeDate = String(packet?.actualTradeDate || draft?.date || '').trim();
  const cpMod = safeLoadCatalystPoolModule();
  const allCards = Array.isArray(workspace?.cognition?.cards) ? workspace.cognition.cards : [];
  // Recheck V1 independently of the prompt. Keep the original card for revision
  // matching, and limit direct sidecar calls without a manifest to the same quote.
  const cognitionCards = workspace?.kbMode === 'v2' ? allCards : allCards.flatMap(card => {
    const facts = card && legacyCognitionQuote(card);
    if (!facts) return [];
    return [options.deliveredEvidence ? card : { ...card, facts }];
  });
  const evidence = evidenceResolver(cognitionCards, catalystContext?.pool, tradeDate, options);
  const threeCh = options?.threeChannelScan || packet?.threeChannelScan || roleSummary?.threeChannelScan || null;
  const tempObj = options?.temperature || packet?.temperature || packet?.marketTemperature || null;
  const bottomObj = options?.bottomDiagnostics || packet?.bottomDiagnostics || null;
  const lp = packet?.limitPools?.ok ? packet.limitPools : null;

  // 1) 三通道主题状态查找表
  const channelStatusMap = new Map();
  const mainlineThemes = [];
  const divergentThemes = [];
  const collapsedThemes = [];
  const registerChannelTheme = (rawTheme, status) => {
    const clean =
      typeof rawTheme === 'string'
        ? rawTheme.trim()
        : rawTheme && typeof rawTheme === 'object'
        ? String(rawTheme.theme || rawTheme.industry || rawTheme.name || '').trim()
        : '';
    if (!clean) return;
    const st = String(status || '').toLowerCase();
    channelStatusMap.set(normNameKey(clean), st);
    if (st === 'mainline' && !mainlineThemes.includes(clean)) mainlineThemes.push(clean);
    else if (st === 'divergent_demoted' && !divergentThemes.includes(clean)) divergentThemes.push(clean);
    else if (st === 'collapsed_excluded' && !collapsedThemes.includes(clean)) collapsedThemes.push(clean);
  };
  const divItems =
    (Array.isArray(threeCh?.themeDivergence) && threeCh.themeDivergence) ||
    (Array.isArray(threeCh?.themeDivergence?.items) && threeCh.themeDivergence.items) ||
    (Array.isArray(threeCh?.chainDivergence) && threeCh.chainDivergence) ||
    (Array.isArray(threeCh?.chainDivergence?.items) && threeCh.chainDivergence.items) ||
    (Array.isArray(roleSummary?.chainDivergence?.items) && roleSummary.chainDivergence.items) ||
    (Array.isArray(roleSummary?.chainDivergence) && roleSummary.chainDivergence) ||
    (Array.isArray(roleSummary?.themeDivergence) && roleSummary.themeDivergence) ||
    [];
  for (const row of divItems) {
    if (row && typeof row === 'object') {
      registerChannelTheme(row.theme || row.industry || row.name, row.chainStatus || row.status);
    }
  }
  if (roleSummary?.chainDivergence && typeof roleSummary.chainDivergence === 'object') {
    for (const t of Array.isArray(roleSummary.chainDivergence.mainlineThemes) ? roleSummary.chainDivergence.mainlineThemes : []) {
      registerChannelTheme(t, 'mainline');
    }
    for (const t of Array.isArray(roleSummary.chainDivergence.divergentThemes) ? roleSummary.chainDivergence.divergentThemes : []) {
      registerChannelTheme(t, 'divergent_demoted');
    }
    for (const t of Array.isArray(roleSummary.chainDivergence.collapsedThemes) ? roleSummary.chainDivergence.collapsedThemes : []) {
      registerChannelTheme(t, 'collapsed_excluded');
    }
  }

  // 2) priceInMatrix（融合 LLM priceInMatrix + reviewRoleSummary + clustersGe3 + A/B/C 三级催化定性）
  const rolePriceMap = new Map();
  if (Array.isArray(roleSummary?.priceInMatrix)) {
    for (const row of roleSummary.priceInMatrix) {
      if (row?.theme) rolePriceMap.set(normNameKey(row.theme), row);
    }
  }
  const draftPriceMap = new Map();
  const rawDraftPrice = Array.isArray(draft?.priceInMatrix) ? draft.priceInMatrix : [];
  for (const row of rawDraftPrice) {
    if (row && typeof row === 'object' && (row.theme || row.name)) {
      draftPriceMap.set(normNameKey(row.theme || row.name), row);
    }
  }

  const priceInMatrix = [];
  const seenPriceThemes = new Set();
  const pushPriceInRow = (themeRaw, baseInfo = {}) => {
    const theme = String(themeRaw || '').trim();
    const key = normNameKey(theme);
    if (!theme || !key || seenPriceThemes.has(key)) return;
    seenPriceThemes.add(key);

    const draftRow = draftPriceMap.get(key) || null;
    const roleRow = rolePriceMap.get(key) || null;

    let tier = String(draftRow?.tier || roleRow?.tier || baseInfo.tier || '').trim().toUpperCase();
    const rawCogIds = Array.isArray(draftRow?.cognitionIds)
      ? draftRow.cognitionIds
      : Array.isArray(roleRow?.cognitionIds || roleRow?.cognitionRefs)
      ? (roleRow.cognitionIds || roleRow.cognitionRefs)
      : [];
    let cognitionIds = rawCogIds
      .map((id) => String(id || '').trim())
      .filter(Boolean)
      .map((id) => (id.startsWith('C:') ? id : /^\d+$/.test(id) ? `C:${id}` : id));
    let evidenceIds = Array.isArray(draftRow?.evidenceIds || draftRow?.catalystIds)
      ? (draftRow.evidenceIds || draftRow.catalystIds).map(String).filter(Boolean)
      : Array.isArray(roleRow?.evidenceIds || roleRow?.evidenceRefs || roleRow?.sourceIds)
      ? (roleRow.evidenceIds || roleRow.evidenceRefs || roleRow.sourceIds).map(String).filter(Boolean)
      : [];

    if ((!tier || !['A', 'B', 'C'].includes(tier)) && cpMod && typeof cpMod.classifyThemeEvidenceTier === 'function') {
      try {
        const cls = cpMod.classifyThemeEvidenceTier(
          { theme, stocks: baseInfo.sampleStocks || [] },
          { catalystPool: catalystContext?.pool || null, cognitionCards }
        );
        tier = cls.tier;
        if (cognitionIds.length === 0 && Array.isArray(cls.matchedCognitionCards)) {
          cognitionIds = cls.matchedCognitionCards.map((c) => (String(c.id).startsWith('C:') ? String(c.id) : `C:${c.id}`));
        }
        if (evidenceIds.length === 0 && Array.isArray(cls.matchedEvidenceIds)) {
          evidenceIds = cls.matchedEvidenceIds.slice(0, 5);
        }
      } catch {
        // fallback below
      }
    }

    // 兜底基于 catalystPoolSummary.topThemes 或 cognitionCards 匹配
    if (!['A', 'B', 'C'].includes(tier)) {
      const topThemes = Array.isArray(catalystContext?.summary?.topThemes) ? catalystContext.summary.topThemes : [];
      const hitTop = topThemes.find((t) => normNameKey(t.theme) === key || String(t.theme).includes(theme) || theme.includes(String(t.theme)));
      if (hitTop) {
        tier = String(hitTop.tier || 'B').toUpperCase();
        if (cognitionIds.length === 0 && Array.isArray(hitTop.matchedCardIds)) {
          cognitionIds = hitTop.matchedCardIds.map((id) => (String(id).startsWith('C:') ? String(id) : `C:${id}`));
        }
        if (evidenceIds.length === 0 && Array.isArray(hitTop.sourceIds)) {
          evidenceIds = hitTop.sourceIds.slice(0, 5);
        }
      } else {
        const hitCog = cognitionCards.find((c) => {
          const hay = `${c.title || ''} ${c.aShareMapping || ''} ${c.facts || ''}`;
          return hay.includes(theme) || (Array.isArray(baseInfo.sampleStocks) && baseInfo.sampleStocks.some((s) => {
            const sn = typeof s === 'string' ? s.replace(/[（(].*$/, '').trim() : s?.name;
            return sn && sn.length >= 2 && hay.includes(sn);
          }));
        });
        if (hitCog) {
          tier = 'A';
          cognitionIds = [String(hitCog.id).startsWith('C:') ? String(hitCog.id) : `C:${hitCog.id}`];
        } else {
          tier = 'C';
        }
      }
    }

    const assertedTier = tier;
    cognitionIds = [...new Set(cognitionIds.map(id => evidence.eligible(id, theme, true)).filter(Boolean))];
    evidenceIds = [...new Set(evidenceIds.map(id => evidence.eligible(id, theme, false)).filter(Boolean))];
    if ((assertedTier === 'A' && !cognitionIds.length) || (assertedTier === 'B' && !evidenceIds.length)) {
      tier = '待核';
      cognitionIds = [];
      evidenceIds = [];
    } else if (cognitionIds.length) tier = 'A';
    else if (evidenceIds.length) tier = 'B';
    else if (tier !== 'C' || rawCogIds.length) tier = '待核';

    const tierLabel =
      tier === 'A'
        ? `A类·库内认知有根${cognitionIds.length ? ` [${cognitionIds.slice(0, 2).join('/')}]` : ''}`
        : tier === 'B'
        ? `B类·当日实证催化${evidenceIds.length ? ` [${evidenceIds.slice(0, 2).join('/')}]` : ''}`
        : tier === 'C' ? 'C类·纯筹码博弈' : '待核·缺少可用的同题材证据';

    const ret5d = numOrNull(draftRow?.ret5dPct ?? draftRow?.ret5d ?? roleRow?.ret5dPct ?? roleRow?.ret5d);
    const ret10d = numOrNull(draftRow?.ret10dPct ?? draftRow?.ret10d ?? roleRow?.ret10dPct ?? roleRow?.ret10d);
    const ret20d = numOrNull(draftRow?.ret20dPct ?? draftRow?.ret20d ?? roleRow?.ret20dPct ?? roleRow?.ret20d);
    const turnoverPctile = numOrNull(draftRow?.turnoverPctile60d ?? draftRow?.turnoverPctile ?? roleRow?.turnoverPctile60d ?? roleRow?.turnoverPctile);

    let level = String(draftRow?.level || roleRow?.priceInLevel || roleRow?.level || '').trim();
    if (!level) {
      if (ret20d != null && ret20d >= 25) level = '高计入';
      else if ((ret10d != null && ret10d >= 15) || (turnoverPctile != null && turnoverPctile >= 85)) level = '中高计入';
      else if (ret5d != null && ret5d <= 5) level = '低计入';
      else level = baseInfo.maxBoard != null && baseInfo.maxBoard >= 4 ? '中高计入' : '中计入';
    }

    const channelStatus =
      draftRow?.channelStatus ||
      roleRow?.channelStatus ||
      roleRow?.chainStatus ||
      channelStatusMap.get(key) ||
      (baseInfo.ztCount >= 5 ? 'mainline' : 'neutral');

    const catalystRef =
      cognitionIds[0] || evidenceIds[0] || '';
    const gap = tier === '待核' ? '未核实同题材、时点和来源，暂不判定催化等级' : String(
      draftRow?.gap ||
        roleRow?.gap ||
        (tier === 'A'
          ? '已定位同题材认知卡，请另核原始来源与持续性'
          : tier === 'B'
          ? '当日新增实证催化驱动，核验次日溢价与板块梯队扩散'
          : '纯筹码博弈为主，严防情绪退潮回撤')
    ).trim();

    priceInMatrix.push({
      theme,
      tier,
      tierLabel,
      catalystRef,
      cognitionIds,
      evidenceIds,
      level,
      priceInLevel: level,
      gap,
      ret5d,
      ret5dPct: ret5d,
      ret10d,
      ret10dPct: ret10d,
      ret20d,
      ret20dPct: ret20d,
      turnoverPctile,
      turnoverPctile60d: turnoverPctile,
      ztCount: numOrNull(draftRow?.ztCount ?? roleRow?.ztCount ?? baseInfo.ztCount),
      maxBoard: numOrNull(draftRow?.maxBoard ?? roleRow?.maxBoard ?? baseInfo.maxBoard),
      channelStatus,
      sampleStocks: Array.isArray(baseInfo.sampleStocks) ? baseInfo.sampleStocks.slice(0, 5) : [],
    });
  };

  for (const row of rawDraftPrice) {
    if (row && (row.theme || row.name)) pushPriceInRow(row.theme || row.name, row);
  }
  if (Array.isArray(lp?.clustersGe3)) {
    for (const cl of lp.clustersGe3) {
      pushPriceInRow(cl.theme || cl.concept || cl.industry, {
        ztCount: cl.count,
        maxBoard: cl.maxBoard,
        sampleStocks: cl.sampleStocks || cl.lianbanStocks || [],
      });
    }
  }
  if (Array.isArray(roleSummary?.priceInMatrix)) {
    for (const row of roleSummary.priceInMatrix) {
      pushPriceInRow(row.theme, row);
    }
  }

  // 3) themeHeatmap（动态脉冲窗口 × 活跃题材热力矩阵）
  const pulseWindows = extractDynamicPulseWindows(packet, roleSummary);
  let themeHeatmap;
  if (roleSummary?.themeHeatmap && Array.isArray(roleSummary.themeHeatmap.rows) && roleSummary.themeHeatmap.rows.length > 0) {
    themeHeatmap = {
      opinionTitle: String(draft?.opinionTitles?.themeHeatmap || roleSummary.themeHeatmap.opinionTitle || `${tradeDate} 题材脉冲热力与催化定性矩阵`).trim(),
      windows: pulseWindows,
      rows: roleSummary.themeHeatmap.rows.map((r) => {
        const pm = priceInMatrix.find((p) => normNameKey(p.theme) === normNameKey(r.theme || r.name));
        const scores = Array.isArray(r.scores || r.cells) ? (r.scores || r.cells) : pulseWindows.map(() => 2);
        return {
          ...r,
          theme: r.theme || r.name,
          tier: pm?.tier || '待核',
          catalystTier: pm?.tier || '待核',
          tierLabel: pm?.tierLabel || '待核',
          catalystRef: pm?.catalystRef || '',
          catalystRefs: pm?.catalystRef ? [pm.catalystRef] : [],
          priceInLevel: pm?.level || r.priceInLevel || '中计入',
          channelStatus: pm?.channelStatus || r.channelStatus || r.chainStatus || 'neutral',
          scores,
          cells: scores,
        };
      }),
    };
  } else {
    const heatRows = priceInMatrix.slice(0, 8).map((pm) => {
      const zt = pm.ztCount || 3;
      const baseLv = zt >= 10 ? 5 : zt >= 6 ? 4 : zt >= 3 ? 3 : 2;
      const isDivergent = pm.channelStatus === 'divergent_demoted' || pm.channelStatus === 'collapsed_excluded';
      const scores = isDivergent
        ? [Math.min(5, baseLv), Math.max(1, baseLv - 1), Math.max(1, baseLv - 1), Math.max(0, baseLv - 2)]
        : [Math.max(1, baseLv - 1), baseLv, baseLv, Math.min(5, pm.maxBoard >= 3 ? baseLv : Math.max(1, baseLv - 1))];
      return {
        theme: pm.theme,
        tier: pm.tier,
        catalystTier: pm.tier,
        tierLabel: pm.tierLabel,
        catalystRef: pm.catalystRef,
        cognitionIds: pm.cognitionIds,
        evidenceIds: pm.evidenceIds,
        priceInLevel: pm.level,
        channelStatus: pm.channelStatus,
        ztCount: pm.ztCount,
        maxBoard: pm.maxBoard,
        scores: scores.slice(0, pulseWindows.length),
        cells: scores.slice(0, pulseWindows.length),
        sampleStocks: pm.sampleStocks,
      };
    });
    const leadTheme = heatRows[0]?.theme || '主线题材';
    themeHeatmap = {
      opinionTitle: String(
        draft?.opinionTitles?.themeHeatmap ||
          (heatRows.length > 0 ? `${leadTheme}领衔当日资金脉冲，${heatRows.length} 条活跃分支强弱分化` : '当日无≥3只涨停集群，市场处于冰点或散点轮动')
      ).trim(),
      windows: pulseWindows,
      rows: heatRows,
    };
  }

  // 4) initiativeBubbles（主动性 1-5 × 扩散厚度气泡折线）
  let initiativeBubbles;
  if (roleSummary?.initiativeBubbles && Array.isArray(roleSummary.initiativeBubbles.series) && roleSummary.initiativeBubbles.series.length > 0) {
    const normBubbleWindows = Array.isArray(roleSummary.initiativeBubbles.windows)
      ? roleSummary.initiativeBubbles.windows.map((w) => (typeof w === 'string' ? w.trim() : String(w?.label || w?.range || '').trim())).filter(Boolean)
      : pulseWindows;
    const normThicknessNum = (raw) => {
      if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(1, Math.min(3, Math.round(raw)));
      const s = String(raw ?? '').trim().toLowerCase();
      if (s === '3' || s === 'multi' || s === 'multi_tier' || /multi|多层|梯队/.test(s)) return 3;
      if (s === '2' || s === 'local' || /local|局部/.test(s)) return 2;
      return 1;
    };
    const normThicknessLabel = (num, fallbackLabel) => {
      if (fallbackLabel) return String(fallbackLabel).trim();
      return num === 3 ? '多层梯队' : num === 2 ? '局部扩散' : '独核';
    };
    initiativeBubbles = {
      opinionTitle: String(draft?.opinionTitles?.initiativeBubbles || roleSummary.initiativeBubbles.opinionTitle || '主支线盘中主动性与板块扩散厚度演化').trim(),
      windows: normBubbleWindows.length > 0 ? normBubbleWindows : pulseWindows,
      series: roleSummary.initiativeBubbles.series.map((ser) => ({
        ...ser,
        theme: String(ser.theme || ser.name || '').trim(),
        tier: ser.tier || ser.catalystTier || 'C',
        points: (Array.isArray(ser.points) ? ser.points : []).map((pt, pi) => {
          const thNum = normThicknessNum(pt?.thickness);
          return {
            ...pt,
            window: String(pt?.window || normBubbleWindows[pi] || pulseWindows[pi] || '').trim(),
            initiative: Math.max(1, Math.min(5, Number(pt?.initiative ?? 2))),
            thickness: thNum,
            thicknessKey: typeof pt?.thickness === 'string' ? pt.thickness : thNum === 3 ? 'multi_tier' : thNum === 2 ? 'local' : 'solo',
            thicknessLabel: normThicknessLabel(thNum, pt?.thicknessLabel),
          };
        }),
      })),
    };
  } else {
    const bubbleSeries = themeHeatmap.rows.slice(0, 5).map((r) => {
      const zt = r.ztCount || 1;
      const thickness = zt >= 6 ? 3 : zt >= 3 ? 2 : 1;
      const thicknessLabel = thickness === 3 ? '多层梯队' : thickness === 2 ? '局部' : '独核';
      return {
        theme: r.theme,
        tier: r.tier,
        points: pulseWindows.map((win, wi) => ({
          window: win,
          initiative: Math.max(1, Math.min(5, Number(r.scores[wi] ?? 2))),
          thickness,
          thicknessLabel,
          ztCount: zt,
        })),
      };
    });
    initiativeBubbles = {
      opinionTitle: String(
        draft?.opinionTitles?.initiativeBubbles ||
          (bubbleSeries.length > 0 ? '板块主动性与扩散厚度对比：区分多层梯队共振与独核硬顶' : '当日缺乏持续扩散主线，个股以独核试探为主')
      ).trim(),
      windows: pulseWindows,
      series: bubbleSeries,
    };
  }

  // 5) roleSwimlane（五级生态位 S/A1/A2/B/C 泳道迁移）
  let roleSwimlane;
  if (roleSummary?.roleSwimlane && Array.isArray(roleSummary.roleSwimlane.nodes) && roleSummary.roleSwimlane.nodes.length > 0) {
    const rawSw = roleSummary.roleSwimlane;
    const stageLabels =
      rawSw.stageLabels && typeof rawSw.stageLabels === 'object'
        ? rawSw.stageLabels
        : { open: '早盘', midday: '午盘', close: '收盘' };
    const mapStageLabel = (rawStage) => {
      const k = String(rawStage || '').trim();
      return String(stageLabels[k] || k).trim();
    };
    const swimWindows = Array.isArray(rawSw.windows) && rawSw.windows.length > 0
      ? rawSw.windows.map(mapStageLabel).filter(Boolean)
      : Array.isArray(rawSw.stages) && rawSw.stages.length > 0
      ? rawSw.stages.map(mapStageLabel).filter(Boolean)
      : ['早盘', '午盘', '收盘'];

    const flatNodes = [];
    for (const n of rawSw.nodes) {
      if (!n || typeof n !== 'object') continue;
      if (Array.isArray(n.stagePath) && n.stagePath.length > 0) {
        const code = normCode6(n.code || '');
        const name = String(n.name || n.stock || code || '').trim();
        const isAnchor = Boolean(n.seatIsolation === 'anchor_only' || n.anchorOnly === true);
        for (const sp of n.stagePath) {
          if (!sp || typeof sp !== 'object') continue;
          const stageKey = String(sp.stage || sp.window || '').trim();
          const winLbl = mapStageLabel(stageKey) || swimWindows[0];
          const inferred = Boolean(sp.inferred !== undefined ? sp.inferred : n.inferred);
          const roleVal = String(sp.role || n.currentRole || n.role || 'B').trim().toUpperCase();
          const badge = String(sp.badge || n.badge || (inferred ? '推' : '实')).trim();
          flatNodes.push({
            id: `${code || name}::${winLbl}`,
            code,
            name,
            theme: String(n.theme || n.industryRaw || '').trim(),
            role: roleVal,
            lane: roleVal,
            window: winLbl,
            stage: winLbl,
            stageKey,
            pct: numOrNull(sp.pct),
            precision: badge,
            badge,
            inferred,
            exact1m: !inferred,
            hasReal1m: !inferred,
            seatIsolation: isAnchor ? 'anchor_only' : 'tradable',
            anchorOnly: isAnchor,
            note: String(sp.note || '').trim(),
          });
        }
      } else {
        const stageKey = String(n.stageKey || n.stage || n.window || '').trim();
        const winLbl = mapStageLabel(stageKey || n.window) || swimWindows[0];
        const roleVal = String(n.role || n.lane || n.currentRole || 'B').trim().toUpperCase();
        const inferred = Boolean(n.inferred === true || n.exact1m === false || n.hasReal1m === false);
        const badge = String(n.precision || n.badge || (inferred ? '推' : '实')).trim();
        const isAnchor = Boolean(n.seatIsolation === 'anchor_only' || n.anchorOnly === true);
        flatNodes.push({
          ...n,
          id: String(n.id || `${n.code || n.name || 'stock'}::${winLbl}`),
          code: normCode6(n.code || ''),
          name: String(n.name || n.stock || n.code || '').trim(),
          role: roleVal,
          lane: roleVal,
          window: winLbl,
          stage: winLbl,
          stageKey: stageKey || winLbl,
          precision: badge,
          badge,
          inferred,
          exact1m: !inferred,
          hasReal1m: !inferred,
          seatIsolation: isAnchor ? 'anchor_only' : 'tradable',
          anchorOnly: isAnchor,
        });
      }
    }

    const normRelays = (Array.isArray(rawSw.relays) ? rawSw.relays : [])
      .filter((rl) => rl && typeof rl === 'object')
      .map((rl) => {
        const fromName = String(rl.fromStock || rl.fromName || rl.from || '').trim();
        const toName = String(rl.toStock || rl.toName || rl.to || '').trim();
        const fromStageRaw = String(rl.fromWindow || rl.fromStage || '').trim();
        const toStageRaw = String(rl.toWindow || rl.toStage || '').trim();
        const fromWin = mapStageLabel(fromStageRaw);
        const toWin = mapStageLabel(toStageRaw);
        return {
          ...rl,
          fromCode: normCode6(rl.fromCode || ''),
          fromStock: fromName,
          fromName,
          fromStage: fromStageRaw || fromWin,
          fromWindow: fromWin,
          toCode: normCode6(rl.toCode || ''),
          toStock: toName,
          toName,
          toStage: toStageRaw || toWin,
          toWindow: toWin,
          label: String(rl.label || rl.reason || '跨股接力').trim(),
          inferred: Boolean(rl.inferred),
          badge: String(rl.badge || (rl.inferred ? '推' : '实')).trim(),
        };
      });

    roleSwimlane = {
      opinionTitle: String(draft?.opinionTitles?.roleSwimlane || rawSw.opinionTitle || '核心标的五级生态位（S/A1/A2/B/C）日内迁移与接力').trim(),
      lanes: [...ROLE_SWIMLANE_LANES],
      windows: swimWindows,
      stageLabels,
      nodes: flatNodes,
      relays: normRelays,
    };
  } else {
    const stages = ['开盘', '午盘', '收盘'];
    const real1mCodes = new Set(
      [...(Array.isArray(packet?.watchStocks) ? packet.watchStocks : []), ...(Array.isArray(packet?.dynamicCoreStocks) ? packet.dynamicCoreStocks : [])]
        .filter((s) => s?.intraday?.available)
        .map((s) => normCode6(s.code))
        .filter(Boolean)
    );
    const detAnchorSet = new Set(
      collectDeterministicAnchorOnlyStocks(packet, roleSummary, catalystContext).map((a) => a.code || normNameKey(a.name))
    );
    const swimNodes = [];
    const seenSwim = new Set();
    const pushStockStages = (st, defaultRole, themeFallback) => {
      const code = normCode6(st.code || '');
      const name = String(st.name || code || '').trim();
      const k = code || normNameKey(name);
      if (!k || seenSwim.has(k)) return;
      seenSwim.add(k);
      const has1m = Boolean(st.intraday?.available || (code && real1mCodes.has(code)));
      const isAnchor = Boolean(st.seatIsolation === 'anchor_only' || (code && detAnchorSet.has(code)) || detAnchorSet.has(normNameKey(name)));
      const openPct = numOrNull(st.intraday?.openPct);
      const amPct = numOrNull(st.intraday?.amSession?.closePct ?? openPct);
      const closePct = numOrNull(st.dailyAuth?.pct ?? st.pct ?? st.intraday?.closePct);
      const stageRoles = [
        defaultRole,
        amPct != null && amPct <= -3 ? 'C' : defaultRole,
        closePct != null && closePct <= -5 ? 'C' : defaultRole,
      ];
      stages.forEach((stg, si) => {
        swimNodes.push({
          id: `${name}::${stg}`,
          code,
          name,
          theme: String(st.theme || st.concept || st.industry || themeFallback || '').trim(),
          role: stageRoles[si],
          lane: stageRoles[si],
          window: stg,
          stage: stg,
          pct: si === 0 ? openPct : si === 1 ? amPct : closePct,
          precision: has1m ? '实' : '推',
          inferred: !has1m,
          exact1m: has1m,
          seatIsolation: isAnchor ? 'anchor_only' : 'tradable',
          anchorOnly: isAnchor,
        });
      });
    };

    if (lp && Array.isArray(lp.boardLadder)) {
      lp.boardLadder.slice(0, 2).forEach((grp, gi) => {
        (grp.stocks || []).slice(0, 2).forEach((s) => pushStockStages(s, gi === 0 ? 'S' : 'A1', s.industry));
      });
    }
    const corePool = [...(Array.isArray(packet?.dynamicCoreStocks) ? packet.dynamicCoreStocks : []), ...(Array.isArray(packet?.watchStocks) ? packet.watchStocks : [])];
    corePool.slice(0, 4).forEach((s) => {
      const pct = numOrNull(s.dailyAuth?.pct ?? s.intraday?.closePct);
      const role = pct != null && pct <= -4 ? 'C' : pct != null && pct >= 5 ? 'A2' : 'B';
      pushStockStages(s, role, s.role || '');
    });
    if (lp && Array.isArray(lp.dtStocks)) {
      lp.dtStocks.slice(0, 1).forEach((s) => pushStockStages(s, 'C', s.industry));
    }

    roleSwimlane = {
      opinionTitle: String(draft?.opinionTitles?.roleSwimlane || '核心标的五级生态位（S/A1/A2/B/C）日内角色迁移').trim(),
      lanes: [...ROLE_SWIMLANE_LANES],
      windows: stages,
      nodes: swimNodes,
      relays: Array.isArray(draft?.roleRelays) ? draft.roleRelays : [],
    };
  }

  // 6) focusDuels（1–2 组焦点强弱 PK 裁决）
  const focusDuels = (Array.isArray(draft?.focusDuels) ? draft.focusDuels : [])
    .filter((d) => d && typeof d === 'object' && (d.title || d.verdict || d.left || d.right))
    .slice(0, 3)
    .map((d, idx) => {
      const normSide = (side, fallbackName) => {
        if (!side) return { name: fallbackName, code: '', role: '', evidence: [] };
        if (typeof side === 'string') return { name: side.trim(), code: '', role: '', evidence: [side.trim()] };
        const ev = Array.isArray(side.evidence || side.points)
          ? (side.evidence || side.points).map(String).filter(Boolean)
          : [side.metricSummary, side.summary, side.pros, side.cons].filter(Boolean).map(String);
        return {
          name: String(side.name || side.label || fallbackName).trim(),
          code: normCode6(side.code || ''),
          role: String(side.role || side.tag || '').trim(),
          tag: String(side.tag || side.role || '').trim(),
          evidence: ev,
          summary: ev.join('；'),
        };
      };
      return {
        title: String(d.title || `焦点强弱 PK #${idx + 1}`).trim(),
        theme: String(d.theme || '').trim(),
        left: normSide(d.left, '对阵方A'),
        right: normSide(d.right, '对阵方B'),
        winner: String(d.winner || '').trim(),
        verdict: String(d.verdict || '').trim(),
        reevalTrigger: String(d.reevalTrigger || d.nextDayTrigger || '').trim(),
      };
    });

  // 7) intradaySamples（无后视镜可执行条件样本 + T+1 最佳不交易样本）
  const rawSamples = draft?.intradaySamples && typeof draft.intradaySamples === 'object' ? draft.intradaySamples : null;
  const normalizedExec = (Array.isArray(rawSamples?.executable) ? rawSamples.executable : [])
    .filter((s) => s && typeof s === 'object' && (s.stock || s.stockName || s.name || s.code))
    .slice(0, 3)
    .map((s) => {
      const stock = String(s.stock || s.stockName || s.name || s.code || '').trim();
      const code = normCode6(s.code || s.stockCode || '');
      const time = String(s.time || s.triggerTime || s.hhmm || '').trim();
      const visibleFacts = String(s.visibleFacts || s.visibleSignalsBeforeTime || s.preCondition || '').trim();
      const trigger = String(s.trigger || s.triggerCondition || s.conditionRule || s.condition || '').trim();
      const observationZone = String(s.observationZone || s.observeZone || '').trim();
      const invalidationLine = String(s.invalidationLine || s.stopLine || '').trim();
      const rationale = String(s.rationale || s.postOutcomeNote || s.note || '').trim();
      return {
        stock,
        name: stock,
        code,
        role: String(s.role || '').trim(),
        time,
        triggerTime: time,
        visibleFacts,
        visibleSignalsBeforeTime: visibleFacts,
        trigger,
        triggerCondition: trigger,
        observationZone,
        invalidationLine,
        rationale,
        dataSource: '1m_real',
        grounded: false,
      };
    });

  const rawBn = rawSamples?.bestNoTrade && typeof rawSamples.bestNoTrade === 'object' ? rawSamples.bestNoTrade : null;
  const normalizedBestNoTrade = rawBn && (rawBn.stock || rawBn.stockName || rawBn.name || rawBn.code)
    ? (() => {
        const stock = String(rawBn.stock || rawBn.stockName || rawBn.name || rawBn.code || '').trim();
        const code = normCode6(rawBn.code || rawBn.stockCode || '');
        const time = String(rawBn.time || rawBn.triggerTime || rawBn.hhmm || '').trim();
        const trapType = String(rawBn.trapType || rawBn.pattern || '').trim();
        const visibleFacts = String(rawBn.visibleFacts || rawBn.trapReason || rawBn.temptationSignal || rawBn.context || '').trim();
        const t1 = String(rawBn.tPlus1Constraint || rawBn.tPlusOneConstraint || rawBn.tPlusOneTrap || rawBn.t1Risk || '').trim();
        const reason = String(rawBn.reason || rawBn.lesson || rawBn.avoidRule || rawBn.whySkip || '').trim();
        return {
          stock,
          name: stock,
          code,
          time,
          triggerTime: time,
          trapType,
          trapReason: visibleFacts,
          visibleFacts,
          tPlus1Constraint: t1,
          tPlusOneConstraint: t1,
          reason,
          lesson: reason,
          dataSource: '1m_real',
          grounded: false,
        };
      })()
    : null;

  const intradaySamples = {
    hasLiveTrades,
    executable: normalizedExec,
    bestNoTrade: normalizedBestNoTrade,
  };

  // 8) nextDaySop（第十节开盘 SOP 时间轴 + 仓位栅格 + 看 A 做 B 物理隔离 + 候选卡 7 结构锚与 0.8×ATR）
  const rawSop = draft?.nextDaySop && typeof draft.nextDaySop === 'object' ? draft.nextDaySop : {};
  const timeline = (Array.isArray(rawSop.timeline) ? rawSop.timeline : [])
    .filter((t) => t && typeof t === 'object')
    .slice(0, 6)
    .map((t, idx) => {
      const win = String(t.window || t.timeWindow || t.time || `窗口 ${idx + 1}`).trim();
      const title = String(t.title || t.focus || '').trim();
      const checksArr = Array.isArray(t.checks || t.items)
        ? (t.checks || t.items).map(String).filter(Boolean)
        : [t.check, t.signal, t.triggerCondition, t.detail].filter(Boolean).map(String);
      const checkStr = checksArr.join('；');
      const action = String(t.action || t.observationAction || '').trim();
      const abortCondition = String(t.abortCondition || '').trim();
      return {
        window: win,
        timeWindow: win,
        title,
        check: checkStr,
        checks: checksArr.length > 0 ? checksArr : action ? [action] : [],
        action,
        abortCondition,
      };
    });

  const exposureGrid = (Array.isArray(rawSop.exposureGrid) ? rawSop.exposureGrid : [])
    .filter((g) => g && typeof g === 'object')
    .slice(0, 5)
    .map((g) => {
      const scenario = String(g.scenario || g.marketCondition || g.label || '条件场景').trim();
      const range = String(g.range || g.band || g.positionRange || g.observationCap || g.exposure || '').trim();
      const condition = String(g.condition || g.confirmationTier || g.trigger || g.note || '').trim();
      const existingPositionPolicy = String(g.existingPositionPolicy || '').trim();
      const newProbePolicy = String(g.newProbePolicy || '').trim();
      const note =
        String(g.note || '').trim() ||
        [
          existingPositionPolicy ? `已有持仓：${existingPositionPolicy}` : '',
          newProbePolicy ? `新观察：${newProbePolicy}` : '',
        ]
          .filter(Boolean)
          .join('；');
      return {
        scenario,
        condition: condition || scenario,
        range,
        band: range,
        positionRange: range,
        existingPositionPolicy,
        newProbePolicy,
        note,
      };
    });

  // 合并确定性 + LLM anchorOnlyStocks
  const anchorOnlyMerged = new Map();
  for (const det of collectDeterministicAnchorOnlyStocks(packet, roleSummary, catalystContext)) {
    anchorOnlyMerged.set(det.code || normNameKey(det.name), det);
  }
  for (const rawA of Array.isArray(rawSop.anchorOnlyStocks) ? rawSop.anchorOnlyStocks : []) {
    if (!rawA || typeof rawA !== 'object') continue;
    const code = normCode6(rawA.code || rawA.stockCode || '');
    const name = String(rawA.name || rawA.stock || code || '').trim();
    if (!code && !name) continue;
    const key = code || normNameKey(name);
    const prev = anchorOnlyMerged.get(key);
    const reason = String(rawA.reason || rawA.isolationReason || prev?.reason || '仅作定价观察锚·不入候选席位').trim();
    anchorOnlyMerged.set(key, {
      code: code || prev?.code || '',
      name: name || prev?.name || code,
      role: String(rawA.role || prev?.role || 'S').trim(),
      theme: String(rawA.theme || prev?.theme || '').trim(),
      reason,
      seatIsolation: 'anchor_only',
      warning: '仅作定价观察锚·不入候选席位',
      riskTags: [...new Set([...(prev?.riskTags || []), ...(Array.isArray(rawA.riskTags) ? rawA.riskTags : [])])],
    });
  }
  const anchorOnlyStocks = [...anchorOnlyMerged.values()];

  const watchCandidates = (Array.isArray(rawSop.watchCandidates) ? rawSop.watchCandidates : [])
    .filter((c) => c && typeof c === 'object' && (c.name || c.stock || c.code))
    .slice(0, 8)
    .map((c, idx) => {
      const code = normCode6(c.code || c.stockCode || '');
      const name = String(c.name || c.stock || code || '').trim();
      const ta = resolveCandidateTradeAnchors({ ...c, code, name }, options, packet);
      const observeZone = String(
        c.observeZone ||
          c.observationZone ||
          c.priceZone ||
          (ta?.recommendedPullbackEntry != null
            ? `回踩观察参考 ¥${ta.recommendedPullbackEntry}（防守锚 ${ta.recommendedDefenseLabel} ¥${ta.recommendedDefense}）`
            : '')
      ).trim();
      const existingDefense = String(
        c.existingDefense ||
          c.defenseAnchor ||
          c.existingDefenseAnchor ||
          (ta?.recommendedDefense != null ? `跌破 ${ta.recommendedDefenseLabel} ¥${ta.recommendedDefense} 触发防守观察` : '')
      ).trim();
      const atrGuard = String(
        c.atrGuard || (ta?.minNoiseDistance != null ? `0.8×ATR(14)=¥${ta.minNoiseDistance}（防洗盘噪点护栏）` : '')
      ).trim();
      const newTrialErrorStop = String(
        c.newTrialErrorStop ||
          c.nextDayErrorAnchor ||
          c.tPlusOneFirstWindowAbort ||
          (ta?.recommendedDefense != null && ta?.minNoiseDistance != null
            ? `次日首窗失守 ¥${ta.recommendedDefense} 且回撤超 0.8×ATR(¥${ta.minNoiseDistance}) 即放弃观察`
            : '')
      ).trim();
      const negArr = Array.isArray(c.negativeList || c.doNotParticipate || c.excludeList)
        ? (c.negativeList || c.doNotParticipate || c.excludeList).map(String).filter(Boolean)
        : c.excludeCondition
        ? [String(c.excludeCondition)]
        : [];
      return {
        rank: c.rank != null ? Number(c.rank) : idx + 1,
        code,
        name,
        role: String(c.role || 'A2').trim(),
        theme: String(c.theme || '').trim(),
        tier: String(c.tier || '').trim().toUpperCase() || undefined,
        resonanceLock: String(c.resonanceLock || c.sectorResonance || '').trim(),
        observeZone,
        observationZone: observeZone,
        existingDefense,
        defenseAnchor: existingDefense,
        newTrialErrorStop,
        nextDayErrorAnchor: newTrialErrorStop,
        atrGuard,
        negativeList: negArr,
        tradeAnchors: ta,
      };
    });

  const negativeList = (Array.isArray(rawSop.negativeList) ? rawSop.negativeList : [])
    .map((n) => (typeof n === 'string' ? n.trim() : n && typeof n === 'object' ? `${n.target || ''}${n.reason ? `：${n.reason}` : ''}`.trim() : ''))
    .filter(Boolean)
    .slice(0, 10);

  const nextDaySop = {
    date: tradeDate,
    tradeDate,
    headline: String(draft?.headline || `${tradeDate} 次日开盘 SOP`).trim(),
    summary: String(rawSop.summary || '').trim(),
    timeline,
    exposureGrid,
    anchorOnlyStocks,
    watchCandidates,
    negativeList,
  };

  // 9) decisionCoords（五信号收敛入顶部 2×2 决策坐标，底层公式零改动）
  const nodeLabel = inferMarketNodeLabel(packet, draft, options);
  const shortTermScore = numOrNull(
    tempObj?.shortTermScore ?? tempObj?.shortScore ?? tempObj?.shortTermSentiment?.temperature ?? tempObj?.shortTemp
  );
  const marketTempT = numOrNull(tempObj?.T ?? tempObj?.marketTempT ?? tempObj?.cn?.temperature ?? tempObj?.temperature ?? tempObj?.score);
  const marketTempLabel = String(tempObj?.tierLabel || tempObj?.cn?.state || tempObj?.state || '').trim();
  const bottomSoilScore = numOrNull(bottomObj?.soilScore);
  const bottomTriggerPassed = numOrNull(bottomObj?.triggerPassedCount ?? bottomObj?.metCount ?? bottomObj?.conditionsMet);
  const bottomTriggerTotal = numOrNull(bottomObj?.triggerTotalCount ?? bottomObj?.totalConditions) ?? 5;
  const bottomTierLabel = String(bottomObj?.tierLabel || bottomObj?.actionVerdict || '').trim();
  const showBottomBadge = Boolean(
    (marketTempT != null && marketTempT < 35) ||
      (shortTermScore != null && shortTermScore < 35) ||
      /主跌|退潮|冰点/.test(nodeLabel) ||
      (numOrNull(safeScore) != null && numOrNull(safeScore) <= 3.8)
  );

  const prevMaxBoard = numOrNull(packet?.prevPoolContinuation?.prevMaxBoard);
  const curMaxBoard = numOrNull(lp?.maxBoard);
  const boardHeightChange =
    prevMaxBoard != null && curMaxBoard != null
      ? `${prevMaxBoard}板 → ${curMaxBoard}板`
      : curMaxBoard != null
      ? `最高 ${curMaxBoard} 板`
      : '—';
  const yestZtPremiumPct = numOrNull(
    packet?.prevPoolContinuation?.ztAvgPct ?? packet?.profitEffectSummary?.prevZtAvgPct ?? lp?.prevZtPremiumPct
  );
  const prevZtPremium = yestZtPremiumPct != null ? fmtSignedPct(yestZtPremiumPct) : '—';

  const threeChannelStatus =
    mainlineThemes.length > 0 || divergentThemes.length > 0 || collapsedThemes.length > 0
      ? `主线 ${mainlineThemes.length} / 分化降权 ${divergentThemes.length} / 崩塌剔除 ${collapsedThemes.length}`
      : '未触发三通道降权或待接入';
  const focusConflict =
    focusDuels[0]
      ? `${focusDuels[0].title}：${focusDuels[0].verdict}`
      : contradictionAudit?.items?.[0]
      ? contradictionAudit.items[0].title
      : String(draft?.headline || '').trim();

  const exposureGridSummary =
    exposureGrid.length > 0
      ? exposureGrid
          .slice(0, 2)
          .map((g) => `${g.scenario} ${g.range}`)
          .join(' / ')
      : tempObj?.positionV2?.finalPositionPct != null
      ? `仓位模型V2参考上限 ${Number(tempObj.positionV2.finalPositionPct).toFixed(0)}%`
      : '无确认从严 / 双确认按观察栅格';

  const existingDefSummary =
    watchCandidates[0]?.existingDefense ||
    exposureGrid[0]?.existingPositionPolicy ||
    '已有持仓沿 MA5 / 结构防守锚移动跟踪';
  const newTrialSummary =
    watchCandidates[0]?.newTrialErrorStop ||
    exposureGrid[0]?.newProbePolicy ||
    '新观察须满足同线共振前置锁，避免盲目追高';

  const decisionCoords = {
    tempDual: {
      shortTermScore,
      shortScore: shortTermScore,
      shortTermLabel: shortTermScore != null ? (shortTermScore >= 65 ? '偏热' : shortTermScore < 35 ? '低温冰点' : '中性震荡') : '',
      shortLabel: shortTermScore != null ? (shortTermScore >= 65 ? '偏热' : shortTermScore < 35 ? '低温冰点' : '中性震荡') : '',
      marketTempT,
      marketTemp: marketTempT,
      marketTempLabel,
      bottomSoilScore,
      soilScore: bottomSoilScore,
      bottomTriggerPassed,
      triggerPassedCount: bottomTriggerPassed,
      bottomTriggerTotal,
      triggerTotalCount: bottomTriggerTotal,
      bottomTierLabel,
      showBottomSoilBadge: showBottomBadge,
      showBottomBadge,
      note: showBottomBadge && bottomSoilScore != null ? `低温触发底部5条件土壤诊断（${bottomSoilScore}/100 · ${bottomTriggerPassed ?? '—'}/${bottomTriggerTotal} 满足）` : '',
    },
    nodeStage: {
      node: nodeLabel,
      stage: nodeLabel,
      prevNode: null,
      maxBoard: curMaxBoard,
      prevMaxBoard,
      maxBoardTransition: boardHeightChange,
      boardHeightChange,
      yestZtPremiumPct,
      prevZtPremium,
      sealRatePct: numOrNull(lp?.sealRatePct),
      ztCount: numOrNull(lp?.ztCount),
      dtCount: numOrNull(lp?.dtCount),
      note: `${nodeLabel} · 连板高度 ${boardHeightChange}`,
      summary: `${nodeLabel} · 连板高度 ${boardHeightChange}`,
    },
    structureConflict: {
      threeChannelStatus,
      mainlineThemes: mainlineThemes.slice(0, 4),
      divergentThemes: divergentThemes.slice(0, 4),
      collapsedThemes: collapsedThemes.slice(0, 4),
      focusConflict,
      strongestVsWeakest: focusConflict,
      summary: focusConflict,
    },
    actionBoundary: {
      exposureGridSummary,
      exposureSummary: exposureGridSummary,
      exposureGrid,
      existingPositionDefense: existingDefSummary,
      existingDefense: existingDefSummary,
      newObservationGuard: newTrialSummary,
      newTrialLine: newTrialSummary,
      maxPositionPct: numOrNull(tempObj?.positionV2?.finalPositionPct),
      note: `观察锚隔离 ${anchorOnlyStocks.length} 只 · 可观察候选 ${watchCandidates.length} 只`,
      summary: exposureGridSummary,
    },
  };

  // 10) citations（[1]..[N] 句级证据角标目录）
  const { citations, unresolvedCitations } = evidence.citationsFor(draft,priceInMatrix,packet);

  return {
    schemaVersion: SIDECAR_SCHEMA_VERSION,
    tradeDate,
    catalystStage: String(catalystContext?.summary?.stage || catalystContext?.pool?.stage || packet?.catalystPoolSummary?.stage || 'none'),
    zsxqTodayPending: Boolean(catalystContext?.summary?.zsxqTodayPending ?? catalystContext?.pool?.zsxqTodayPending ?? packet?.catalystPoolSummary?.zsxqTodayPending ?? false),
    decisionCoords,
    themeHeatmap,
    initiativeBubbles,
    roleSwimlane,
    focusDuels,
    priceInMatrix,
    ...(draft?.extremeGapVerdict ? { extremeGapVerdict: String(draft.extremeGapVerdict).trim() } : {}),
    intradaySamples,
    nextDaySop,
    citations, unresolvedCitations,
    reviewMode: options.replayActive ? 'replay' : options.reviewMode || 'live',
    evidenceAsOf: options.asOfDate || null,
    contradictionResponses: unifiedContradictionResponses,
  };
}

/**
 * 物理隔离后置强制执行：若 reconcile 门禁发现 anchorOnlyStocks 中的标的混入 watchCandidates，
 * 在保留违规告警与对账记录的前提下，将其从结构化 watchCandidates 席位物理移出，确保绝不穿透落盘。
 */
function enforcePhysicalAnchorIsolationOnSidecar(sidecar, anchorGate) {
  if (!sidecar?.nextDaySop || !anchorGate || anchorGate.leakedStocks.length === 0) return sidecar;
  const leakedIndices = new Set(anchorGate.leakedStocks.map((x) => x.index));
  const keptCandidates = (sidecar.nextDaySop.watchCandidates || []).filter((_, idx) => !leakedIndices.has(idx));
  const existingAnchorKeys = new Set(
    (sidecar.nextDaySop.anchorOnlyStocks || []).flatMap((a) => [normCode6(a.code), normNameKey(a.name)]).filter(Boolean)
  );
  const nextAnchorOnly = [...(sidecar.nextDaySop.anchorOnlyStocks || [])];
  for (const leaked of anchorGate.leakedStocks) {
    const cKey = normCode6(leaked.code);
    const nKey = normNameKey(leaked.name);
    if ((cKey && existingAnchorKeys.has(cKey)) || (nKey && existingAnchorKeys.has(nKey))) continue;
    nextAnchorOnly.push({
      code: cKey,
      name: leaked.name || cKey,
      role: 'S',
      theme: '',
      reason: leaked.reason || '硬门禁拦截：仅作定价观察锚·禁止入候选席位',
      seatIsolation: 'anchor_only',
      warning: '仅作定价观察锚·不入候选席位',
      riskTags: ['门禁物理隔离'],
    });
  }
  sidecar.nextDaySop.watchCandidates = keptCandidates;
  sidecar.nextDaySop.anchorOnlyStocks = nextAnchorOnly;
  if (sidecar.decisionCoords?.actionBoundary) {
    sidecar.decisionCoords.actionBoundary.note = `观察锚隔离 ${nextAnchorOnly.length} 只 · 可观察候选 ${keptCandidates.length} 只`;
  }
  return sidecar;
}

/**
 * 将结构化增量摘要（仅当 LLM 提供了对应新结构且正文尚未覆盖时）补充进对应十节文本，绝不引入数值漂移
 */
function enrichTenSectionFormFromSidecar(formObj, draft, sidecar) {
  // 1) 第五节：若有 focusDuels 且 dualLineSplit 未包含，则追加焦点 PK 裁决摘要
  if (Array.isArray(sidecar?.focusDuels) && sidecar.focusDuels.length > 0) {
    const curDual = String(formObj.dualLineSplit || '').trim();
    if (!/焦点强弱\s*PK|PK\s*裁决/.test(curDual)) {
      const pkLines = sidecar.focusDuels.map(
        (d) =>
          `- **焦点强弱 PK（${d.title}）**：${d.left?.name || '左方'} vs ${d.right?.name || '右方'} → ${d.verdict}${
            d.reevalTrigger ? `（重评触发：${d.reevalTrigger}）` : ''
          }`
      );
      formObj.dualLineSplit = [curDual, ...pkLines].filter(Boolean).join('\n');
    }
  }

  // 2) 第九节：若无实盘且草稿显式提供了 intradaySamples，将精确分钟正反样本写入 behavioralReview 避免泛泛说教
  const execs = Array.isArray(sidecar?.intradaySamples?.executable) ? sidecar.intradaySamples.executable : [];
  const bn = sidecar?.intradaySamples?.bestNoTrade || null;
  if (!sidecar?.intradaySamples?.hasLiveTrades && (execs.length > 0 || bn)) {
    const curBehav = String(formObj.behavioralReview || '').trim();
    const extraLines = [];
    if (execs.length > 0 && !/盘中可执行条件样本/.test(curBehav)) {
      const exStr = execs
        .map((s) => `${s.stock}(${s.code || '-'}) @ ${s.time}：可见事实「${s.visibleFacts}」→ 条件观察「${s.trigger}」`)
        .join('；');
      extraLines.push(`- **盘中可执行条件样本（无后视镜）**：${exStr}`);
    }
    if (bn && !/最佳不交易样本/.test(curBehav)) {
      extraLines.push(
        `- **最佳不交易样本（管住手·T+1 锁仓约束）**：${bn.stock}(${bn.code || '-'}) @ ${bn.time}——${bn.visibleFacts}；T+1 约束：${bn.tPlus1Constraint}；纪律：${bn.reason}`
      );
    }
    if (extraLines.length > 0) {
      formObj.behavioralReview = [curBehav, ...extraLines].filter(Boolean).join('\n');
    }
  }
}

/**
 * 测试 AI 引擎连通性（统一转发至 ai-provider.cjs）
 */
async function testAiConnection(providerOverride, configOverride = null) {
  return testProviderConnection(providerOverride, configOverride);
}

/**
 * 后置校验与归一化（确保 AI 输出 100% 匹配三库契约、Sidecar v2.0 与全部硬门禁）
 */
function sanitizeDraft(draft, workspace, packet, options = {}) {
  const projected = reviewInputsAt(workspace, packet, options);
  if (projected.mode.replayActive) {
    // Legacy method forms have no publication metadata. Preserve numeric
    // validation for them but reject any attached card revision in replay.
    if (workspace.kbMode === 'v1') projected.workspace.methodology = { ...workspace.methodology,
      cards:workspace.methodology.cards.filter(c => !c.v2Meta && !c.updatedAt && !c.ingestedDate && !c.createdAt)
        .concat(projected.workspace.methodology.cards) };
    ({ workspace, packet } = projected);
    options = projected.options;
  }
  const delivered = resolveDailyEvidence(workspace,packet,projected.mode,options.promptContextId);
  if (workspace.kbMode === 'v2' || options.promptContextId) {
    options = { ...options, deliveredEvidence: delivered || { entries:[], summary:'{}' } };
  }
  const validCardIds = new Set(workspace.methodology.cards.filter(c => !c.isRevoked &&
    (!options.deliveredEvidence || options.deliveredEvidence.entries.some(e => e.id === 'M:' + c.id &&
      e.support && e.revision === c.v2Meta?.fileSha256))).map(c => c.id));
  const archivedOrPaused = new Set(
    workspace.methodology.cards.filter((c) => c.isArchived || c.isHighPaused).map((c) => c.id)
  );
  const warnings = [];

  if (options.deliveredEvidence && !delivered) warnings.push('未匹配本次送模证据清单，已禁用引用背书和可信度调整。');
  const rawAdjusts = Array.isArray(draft.credibilityAdjustments) ? draft.credibilityAdjustments : [];
  const cleanAdjusts = [];
  for (const adj of rawAdjusts) {
    const rawDigits = String(adj?.cardId || '').trim().match(/^(?:M[:\-]?)?(\d{1,3})$/i)?.[1];
    const cid = rawDigits ? rawDigits.padStart(3, '0') : String(adj?.cardId || '').trim();
    if (!validCardIds.has(cid)) {
      warnings.push(`已拦截模型输出的无效/已撤销卡片编号：${adj?.cardId}`);
      continue;
    }
    let delta = Number(adj?.delta ?? 0);
    if (!Number.isFinite(delta)) {
      delta = 0;
    } else if (![-0.1, -0.05, 0, 0.05, 0.1].includes(delta)) {
      if (delta <= -0.1) delta = -0.1;
      else if (delta < 0) delta = delta <= -0.075 ? -0.1 : -0.05;
      else if (delta >= 0.1) delta = 0.1;
      else if (delta > 0) delta = delta >= 0.075 ? 0.1 : 0.05;
      else delta = 0;
    }
    if (delta > 0 && archivedOrPaused.has(cid)) {
      warnings.push(`卡片 ${cid} 当前为封存/高位暂停状态，模型建议 +${delta}，请人工重点复核是否确属全新独立形态。`);
    }
    cleanAdjusts.push({
      cardId: cid,
      delta,
      reason: String(adj?.reason || '').trim(),
    });
  }

  const rawAnchors = Array.isArray(draft.anchorChecks) ? draft.anchorChecks : [];
  const cleanAnchors = rawAnchors.map((a) => ({
    anchor: String(a?.anchor || '').trim(),
    preset: String(a?.preset || a?.anchor || '').trim(),
    evidence: String(a?.evidence || '待核').trim(),
    verdict: ['成立', '部分成立', '证伪', '未获得，不判定'].includes(a?.verdict) ? a.verdict : '未获得，不判定',
  }));

  const recorded = options.replayActive ? [] : recordedAlertChecksForPacket(workspace, packet);
  const recordedIds = new Set(recorded.map((row) => row.anchor));
  const finalAnchors = cleanAnchors
    .filter((row) => !recordedIds.has(row.anchor))
    .map((row) => normalizeLegacyCheck(row, packet.actualTradeDate));

  const numericScore = Number(draft.score);
  const safeScore = Number.isFinite(numericScore) ? String(Math.max(1, Math.min(10, Number(numericScore.toFixed(1))))) : '5.5';

  const skeleton = buildDailyReviewDeterministicSkeleton(packet);
  const macroAnalysis = String(draft.macroInterpretation || draft.macroNotes || '').trim();
  const marketAnalysis = String(draft.marketSynthesis || draft.marketFacts || '').trim();
  const intradayAnalysis = String(draft.intradayNarrative || draft.intradayStructure || '').trim();
  const extraGapsAnalysis = String(draft.extraGaps || draft.gaps || '').trim();

  const contradictionAudit = resolveDailyContradictionAudit(packet, options);
  const contradictionCoverage = normalizeContradictionResponsesUnified(
    contradictionAudit,
    draft?.contradictionResponses,
    draft?.selfAudit || draft?.coreConclusionAudits || []
  );
  if (contradictionCoverage.unaddressedCount > 0) {
    for (const missing of contradictionCoverage.unaddressedItems) {
      warnings.push(
        `未正面回应确定性反证 [${String(missing.severity || 'medium').toUpperCase()}] ${missing.id}（${missing.title}）：请在审核页补充回应后再落库！`
      );
    }
  }

  const catalystContext = resolveCatalystPoolForReview(packet, options);
  const roleSummary = resolveReviewRoleSummaryForReview(packet, options, catalystContext);
  const hasLiveTrades = Boolean(options?.hasLiveTrades);

  const structuredSidecar = buildDailyReviewStructuredSidecar(draft, workspace, packet, {
    options: { ...options, deliveredEvidence: delivered || { entries:[] } },
    catalystContext,
    roleSummary,
    contradictionAudit,
    unifiedContradictionResponses: contradictionCoverage.responses,
    safeScore,
    hasLiveTrades,
  });

  for (const { ref,reason } of structuredSidecar.unresolvedCitations) warnings.push('引用未解析 [' + (ref || '?') + '] ' + reason);
  for (const row of structuredSidecar.priceInMatrix) if (row.tier === '待核') warnings.push(row.theme + ' 缺少可用同题材证据，已降为待核。');
  // 保持 nextAnchors 首行严格为 ①..⑤ 以便 parser.cjs 提取与次日第六节 T+1 回填
  const cleanNextAnchorsFirstLine = String(draft.nextAnchors || '').trim().split(/\r?\n/)[0] || '';

  const formObj = {
    date: packet.actualTradeDate,
    headline: (options.reviewMode === 'retrospective' ? '【事后解释·含后来信息】' : '') + String(draft.headline || `${packet.actualTradeDate} 盘面复盘草稿`).trim(),
    dataSource: String(
      draft.dataSource ||
        `腾讯日K(权威开高低收) + 东财1m正式交易241条分时 + 东财涨跌停炸板池（抓取于 ${packet.fetchedAt}）`
    ).trim(),
    evidenceCutoff: options.asOfDate || packet.fetchedAt,
    macroNotes: mergeDeterministicSection(skeleton.macroNotes, macroAnalysis, '外围映射与宏观解读'),
    marketFacts: mergeDeterministicSection(skeleton.marketFacts, marketAnalysis, '盘面定性与主线背书'),
    intradayStructure: mergeDeterministicSection(skeleton.intradayStructure, intradayAnalysis, '日内节奏与资金博弈解读'),
    dualLineSplit: String(draft.dualLineSplit || '').trim(),
    anchorChecks: [...finalAnchors, ...recorded],
    credibilityAdjustments: cleanAdjusts,
    methodFailure: String(draft.methodFailure || '无').trim(),
    applicationError: String(draft.applicationError || '无新增').trim(),
    behavioralReview: String(draft.behavioralReview || '').trim(),
    score: safeScore,
    scoreReason: String(draft.scoreReason || '').trim(),
    marketState: String(draft.marketState || '').trim(),
    nextAnchors: cleanNextAnchorsFirstLine,
    nextDaySop: structuredSidecar.nextDaySop,
    gaps: mergeDeterministicSection(skeleton.gaps, extraGapsAnalysis, '补充缺口说明'),
    contradictionResponses: contradictionCoverage.responses,
    contradictionAudit,
    contradictionCoverage,
    structuredSidecar,
    syncMethodology: true,
  };

  enrichTenSectionFormFromSidecar(formObj, draft, structuredSidecar);

  const etfAudit = auditEtfClaimsInDraft(formObj, packet?.etfFlowSummary || null, {
    scope: 'daily',
    reviewDate: packet?.actualTradeDate || null,
  });
  const gatedForm = etfAudit.form;
  if (etfAudit.warnings.length > 0) {
    warnings.push(...etfAudit.warnings);
  }

  // 数值对账 + Sidecar 三大硬门禁（1m 分时防后视镜 / 观察锚隔离 / 去荐股化红线）
  const baseReconcile = reconcileDailyReviewDraft(gatedForm, packet, { includeSidecarGates: false });
  const sidecarAudit = auditDailyReviewSidecar(gatedForm, packet, structuredSidecar, {
    reviewRoleSummary: roleSummary,
    catalystPool: catalystContext?.pool || null,
  });

  // 回填 intradaySamples 逐条真实 1m 校验标记
  for (const sr of sidecarAudit.intradayGate.sampleResults) {
    if (sr.kind === 'executable' && structuredSidecar.intradaySamples?.executable?.[sr.index]) {
      structuredSidecar.intradaySamples.executable[sr.index].grounded = Boolean(sr.grounded);
    } else if (sr.kind === 'bestNoTrade' && structuredSidecar.intradaySamples?.bestNoTrade) {
      structuredSidecar.intradaySamples.bestNoTrade.grounded = Boolean(sr.grounded);
    }
  }

  // 若发生观察锚混入 watchCandidates，保留违规记录与告警的同时物理清出候选席位
  if (sidecarAudit.anchorGate.leakedStocks.length > 0) {
    enforcePhysicalAnchorIsolationOnSidecar(structuredSidecar, sidecarAudit.anchorGate);
    gatedForm.nextDaySop = structuredSidecar.nextDaySop;
  }

  if (sidecarAudit.warnings.length > 0) {
    warnings.push(...sidecarAudit.warnings);
  }

  const mergedItems = [...(baseReconcile.items || []), ...(etfAudit.items || []), ...(sidecarAudit.items || [])];
  const reconcile = {
    ...baseReconcile,
    checkedCount: mergedItems.length,
    driftCount: mergedItems.filter((i) => i.status === 'drift').length,
    passCount: mergedItems.filter((i) => i.status === 'pass').length,
    items: mergedItems,
    etfGateViolations: etfAudit.violationCount,
    sidecarGateViolations: sidecarAudit.violationCount,
    intradaySampleViolations: sidecarAudit.intradayGate.violationCount,
    anchorIsolationViolations: sidecarAudit.anchorGate.violationCount,
    complianceViolations: sidecarAudit.complianceGate.violationCount,
    sidecarAudit,
  };
  if (reconcile.driftCount > 0) {
    warnings.push(`数值与口径对账门禁检出 ${reconcile.driftCount} 处偏离/越权论断，请审核修正！`);
  }

  gatedForm.structuredSidecar = structuredSidecar;

  return {
    form: gatedForm,
    structuredSidecar,
    warnings,
    reconcile,
    deterministicSkeletonMs: skeleton.elapsedMs,
    contradictionAudit,
    contradictionCoverage,
  };
}

/**
 * 主入口：调用 Codex CLI / Gemini CLI / Gemini API / OpenAI API 基于真实分钟数据包执行自动日度复盘
 */
async function runAutoDailyReview({
  workspace,
  packet,
  extraNotes = '',
  providerOverride,
  contradictions = null,
  contradictionAudit: externalContradictionAudit = null,
  temperature = null,
  bottomDiagnostics = null,
  threeChannelScan = null,
  frozenMaturities = null,
  catalystPool = null,
  reviewRoleSummary = null,
  tradeAnchorsByCode = null,
  klinesByCode = null,
  hasLiveTrades = false,
  memoryOptions = dailyReviewMemoryOptions(packet),
}) {
  if (!packet || !packet.indices || packet.totalIntradayBars === 0) {
    throw new Error('缺少真实分钟级数据包！按投研铁律，必须先拉取当日真实日K与1分钟分时数据后才能执行 AI 自动复盘。');
  }

  memoryOptions = dailyReviewMemoryOptions(packet, memoryOptions);
  const auditOptions = {
    ...memoryOptions,
    contradictionAudit: externalContradictionAudit || contradictions,
    temperature,
    bottomDiagnostics,
    threeChannelScan,
    frozenMaturities,
    catalystPool,
    reviewRoleSummary,
    tradeAnchorsByCode,
    klinesByCode,
    hasLiveTrades,
  };
  const memoryInputs = reviewInputsAt(workspace, packet, auditOptions);
  const userMemoryContext = await compileAgentMemoryContext({
    agent: 'daily_review',
    query: extractClusterTopicsQuery(memoryInputs.packet, memoryOptions.replayActive ? '' : extraNotes),
    charBudget: 1000,
    workspace: memoryInputs.workspace,
    ...memoryOptions,
  }).catch(require('./memory/index.cjs').handleMemoryFailure);
  const { systemPrompt, userPrompt, kbContextMeta, contradictionAudit, promptContextId } = buildDailyReviewPrompt(
    workspace,
    packet,
    extraNotes,
    userMemoryContext,
    auditOptions
  );
  const modelRes = await invokeModel({
    providerOverride,
    systemPrompt,
    userPrompt,
    expectJson: true,
    disableWebSearch: Boolean(memoryOptions.replayActive),
    timeoutMs: 240000,
  });

  const parsed = parseJsonFromModelOutput(modelRes.rawText);
  const { form, structuredSidecar, warnings, reconcile, deterministicSkeletonMs, contradictionCoverage } = sanitizeDraft(
    parsed,
    workspace,
    packet,
    {
      ...auditOptions,
      promptContextId, contradictionAudit,
    }
  );

  return {
    ok: true,
    form,
    structuredSidecar,
    reconcile,
    contradictionAudit,
    contradictionCoverage,
    auditTrail: {
      provider: modelRes.provider,
      model: modelRes.model,
      latencyMs: modelRes.latencyMs,
      deterministicSkeletonMs,
      tradeDate: packet.actualTradeDate,
      intradayBarsGrounded: packet.totalIntradayBars,
      fetchedAt: packet.fetchedAt,
      kbContext: kbContextMeta,
      catalystStage: structuredSidecar.catalystStage,
      sidecarSchemaVersion: structuredSidecar.schemaVersion,
      contradictionCount: contradictionAudit.totalCount,
      selfAuditCount: contradictionCoverage.selfAuditCount || 0,
      unaddressedContradictionCount: contradictionCoverage.unaddressedCount,
      sidecarGateViolations: reconcile.sidecarGateViolations || 0,
      usage: modelRes.usage,
      groundingSources: (modelRes.groundingChunks || [])
        .map((c) => c?.web)
        .filter(Boolean)
        .map((w) => ({ title: w.title, uri: w.uri })),
      warnings,
    },
  };
}

module.exports = {
  SIDECAR_SCHEMA_VERSION,
  ROLE_SWIMLANE_LANES,
  buildCompactPacketForPrompt,
  inferMarketRegimeFromPacket,
  renderDeterministicMacroFacts,
  renderDeterministicMarketFacts,
  renderDeterministicIntradayStructure,
  renderDeterministicGaps,
  buildDailyReviewDeterministicSkeleton,
  buildDailyReviewPrompt,
  normalizeContradictionResponsesUnified,
  buildDailyReviewStructuredSidecar,
  parseJsonFromModelOutput,
  sanitizeDraft,
  testAiConnection,
  runAutoDailyReview,
};
