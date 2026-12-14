'use strict';

/**
 * 工作模式二：标的研判 AI 联网一键深度分析与结构化起草引擎
 * - 只需输入标的名称或 6 位代码（如“强一股份”或“688809”），自动联网并发采集：
 *   权威前复权日K/MA5乖离/估值 + A级近5期财报 + A级主营拆解 + A级股东户数与限售解禁 + A级最新交易所公告 + B级券商研报与盈利预测 + 实时财经新闻；
 * - 同时也兼容叠加用户上传的 PDF/DOCX/MD 研报或粘贴的调研纪要；
 * - 全量对照现行《方法论卡片库》《行业前沿认知库》与最新大盘状态，输出严格契合《三库格式契约》的标的研判 JSON；
 * - 二次校验拦截一切无效/已撤销卡片编号（150/175），严禁编造任何未出现于联网资料或用户材料中的数据。
 */

const crypto = require('node:crypto');
const { PATHS, getActiveProjectRootReadOnly } = require('./app-paths.cjs');
const aiProvider = require('./ai-provider.cjs');
const { parseJsonFromModelOutput, compactJson } = aiProvider;
const { collectStockResearchPacket, filterResearchPacketAsOf, filterResearchPacketAsOfAsync, resolvePacketReplayCutoff } = require('./stock-researcher.cjs');
const { parseIntelCutoff, visibleByCutoff } = require('./phase3-intel-bridge.cjs');
const {
  buildFullTagCrossCheck,
  reconcileJudgmentDraft,
  auditEtfClaimsInDraft,
  resolveEvidencePacketStorePath,
  registerJudgmentEvidencePacket,
  computeEvidencePacketVersion,
} = require('./reconcile-service.cjs');
const { compileAgentMemoryContext } = require('./memory/index.cjs');
const {
  RESEARCH_DEPTH_TIERS,
  normalizeDepthTier,
  normalizeWorkspaceRootPath,
  validateJudgmentStructure,
  signKbEvidenceManifest,
} = require('./research-validator.cjs');
const {
  evaluatePacketQualityGate,
  parseStrictAllowDegradedDraft,
} = require('./packet-quality-gate.cjs');
const { extractStockVetoContradictions } = require('./contradiction-audit-engine.cjs');

function resolveStockContradictionsSafe(effectivePacket, meta = {}, replay = false, asOfDate = null) {
  if (replay) {
    const safeMeta = {
      ...(meta?.threeChannelCandidate && meta.threeChannelCandidate.asOfDate === asOfDate
        ? { threeChannelCandidate: meta.threeChannelCandidate }
        : {}),
    };
    return extractStockVetoContradictions(effectivePacket, safeMeta);
  }
  return extractStockVetoContradictions(effectivePacket, meta || {});
}

const ALLOWED_COMMITTEE_ROLES = Object.freeze(['bull', 'bear', 'chief']);

function parseRoleProviderEntry(roleName, entry, defaultProvider, defaultModel) {
  if (entry === undefined || entry === null || entry === '') {
    return {
      provider: String(defaultProvider || '').trim(),
      model: String(defaultModel || '').trim(),
      providerConfigOverride: null,
    };
  }
  if (typeof entry === 'string') {
    const trimmed = entry.trim();
    if (!trimmed) {
      return {
        provider: String(defaultProvider || '').trim(),
        model: String(defaultModel || '').trim(),
        providerConfigOverride: null,
      };
    }
    const colonIdx = trimmed.indexOf(':');
    if (colonIdx > 0 && !/\s/.test(trimmed.slice(0, colonIdx))) {
      return {
        provider: trimmed.slice(0, colonIdx).trim(),
        model: trimmed.slice(colonIdx + 1).trim() || String(defaultModel || '').trim(),
        providerConfigOverride: null,
      };
    }
    return {
      provider: trimmed,
      model: String(defaultModel || '').trim(),
      providerConfigOverride: null,
    };
  }
  if (typeof entry === 'object' && !Array.isArray(entry)) {
    const rawProvider = entry.provider === undefined || entry.provider === null ? '' : entry.provider;
    const rawModel = entry.model === undefined || entry.model === null ? '' : entry.model;
    if (typeof rawProvider !== 'string') {
      throw Object.assign(new Error(`投委会角色「${roleName}」的 provider 必须为字符串`), {
        code: 'INVALID_ROLE_PROVIDER',
        statusCode: 400,
        role: roleName,
      });
    }
    if (typeof rawModel !== 'string') {
      throw Object.assign(new Error(`投委会角色「${roleName}」的 model 必须为字符串`), {
        code: 'INVALID_ROLE_PROVIDER',
        statusCode: 400,
        role: roleName,
      });
    }
    const provider = rawProvider.trim() || String(defaultProvider || '').trim();
    const model = rawModel.trim() || String(defaultModel || '').trim();
    const providerConfigOverride =
      entry.providerConfigOverride && typeof entry.providerConfigOverride === 'object' && !Array.isArray(entry.providerConfigOverride)
        ? { ...entry.providerConfigOverride }
        : null;
    return { provider, model, providerConfigOverride };
  }
  throw Object.assign(new Error(`投委会角色「${roleName}」的模型配置格式非法，应为字符串或 { provider, model } 对象`), {
    code: 'INVALID_ROLE_PROVIDER',
    statusCode: 400,
    role: roleName,
  });
}

/**
 * 校验并解析投委会分角色异构路由配置（bull / bear / chief）
 * - 传入任何未知角色名立即抛 INVALID_ROLE_PROVIDER，绝不静默忽略；
 * - 相同 (provider, model) 复用同一配置实例引用，避免重复构造与漂移。
 */
function resolveCommitteeRoleProviders(roleProviders = null, defaultProviderOverride = '', defaultModelOverride = '') {
  if (roleProviders !== null && roleProviders !== undefined) {
    if (typeof roleProviders !== 'object' || Array.isArray(roleProviders)) {
      throw Object.assign(new Error('roleProviders 必须为包含 bull / bear / chief 键的对象'), {
        code: 'INVALID_ROLE_PROVIDER',
        statusCode: 400,
      });
    }
    const unknownRoles = Object.keys(roleProviders).filter((k) => !ALLOWED_COMMITTEE_ROLES.includes(k));
    if (unknownRoles.length > 0) {
      throw Object.assign(
        new Error(`无效的投委会角色名：${unknownRoles.join(', ')}（仅允许 ${ALLOWED_COMMITTEE_ROLES.join(' / ')}）`),
        {
          code: 'INVALID_ROLE_PROVIDER',
          statusCode: 400,
          invalidRoles: unknownRoles,
          allowedRoles: [...ALLOWED_COMMITTEE_ROLES],
        }
      );
    }
  }

  const defaultProvider = String(defaultProviderOverride || '').trim();
  const defaultModel = String(defaultModelOverride || '').trim();
  const sharedConfigPool = new Map();
  const roles = {};

  for (const role of ALLOWED_COMMITTEE_ROLES) {
    const rawEntry = roleProviders ? roleProviders[role] : undefined;
    const parsed = parseRoleProviderEntry(role, rawEntry, defaultProvider, defaultModel);
    const pairKey = `${parsed.provider || '<default>'}::${parsed.model || '<default>'}`;
    let sharedConfig = sharedConfigPool.get(pairKey);
    let reused = false;
    if (!sharedConfig) {
      sharedConfig = Object.freeze({
        key: pairKey,
        provider: parsed.provider || undefined,
        model: parsed.model || undefined,
        providerConfigOverride: parsed.providerConfigOverride,
      });
      sharedConfigPool.set(pairKey, sharedConfig);
    } else {
      reused = true;
    }
    roles[role] = {
      role,
      provider: sharedConfig.provider,
      model: sharedConfig.model,
      pairKey,
      reused,
      config: sharedConfig,
    };
  }

  const uniqueEndpoints = [...sharedConfigPool.values()];
  const reusedCount = ALLOWED_COMMITTEE_ROLES.length - uniqueEndpoints.length;
  return {
    roles,
    uniqueEndpoints,
    endpointCount: uniqueEndpoints.length,
    reusedCount,
    isHeterogeneous: uniqueEndpoints.length > 1,
    summary: {
      bull: { provider: roles.bull.provider || null, model: roles.bull.model || null, reused: roles.bull.reused },
      bear: { provider: roles.bear.provider || null, model: roles.bear.model || null, reused: roles.bear.reused },
      chief: { provider: roles.chief.provider || null, model: roles.chief.model || null, reused: roles.chief.reused },
      endpointCount: uniqueEndpoints.length,
      reusedCount,
      isHeterogeneous: uniqueEndpoints.length > 1,
    },
  };
}

let companyResearchService = null;
try {
  companyResearchService = require('./company-research.cjs');
} catch {
  companyResearchService = null;
}

const JUDGMENT_DIMENSIONS = {
  industry: {
    id: 'industry',
    label: '产业方向分析',
    shortLabel: '产业方向',
    poolTag: '产业基本面观察池',
    subsystems: 'S1 基本面与产业周期 / S2 宏观配置',
    focus:
      '聚焦行业供需格局、产业链卡位与议价权、最新年报/季报及单季度营收与毛利率拐点、经营现金流与资本开支（CapEx）、订单交付验证与估值合理区间。',
    antiMixRule:
      '严禁拿短线连板情绪、涨停封单或游资接力替代产业基本面验证；若财报毛利率或现金流尚未拐点，必须如实写明证伪风险。',
  },
  technical: {
    id: 'technical',
    label: '技术面方向分析',
    shortLabel: '技术面',
    poolTag: '技术面结构观察池',
    subsystems: 'S3 价格行为与微观结构',
    focus:
      '聚焦日K/周K趋势结构、均线排列与MA5/MA20乖离率、关键支撑/阻力位与筹码密集区、量价配合或顶底背离、形态突破确认与明确的失效止损位。',
    antiMixRule:
      '严禁在技术形态破位或高乖离背离时用“长期产业宏大叙事”替趋势走弱找借口；所有买卖点观察与证伪条件必须锚定客观价格与量能结构。',
  },
  theme: {
    id: 'theme',
    label: '题材方向分析',
    shortLabel: '题材方向',
    poolTag: '题材催化观察池',
    subsystems: 'S4 题材叙事与情绪周期 / 行业前沿认知库',
    focus:
      '聚焦催化事件源头与级别（政策/海外映射/技术突破/突发事件）、叙事发酵阶段（首日启动/扩散发酵/分歧换手/高潮/退潮）、板块容量与梯队共振度、以及是否有行业认知库产业背书或纯概念博弈。',
    antiMixRule:
      '严禁混淆“题材情绪估值扩张”与“当期业绩兑现逻辑”；无产业业绩支撑的纯题材必须明确标注“无根/纯情绪博弈”及催化证伪退潮窗口。',
  },
  leader: {
    id: 'leader',
    label: '短线龙头地位分析',
    shortLabel: '短线龙头地位',
    poolTag: '短线龙头博弈池（严守独立止损，不与趋势价值混管）',
    subsystems: 'S4 游资情绪与龙头战法',
    focus:
      '聚焦市场整体情绪周期节点、连板身位与空间高度、日内换手充分度与封单质量、分歧承接与弱转强辨识度、板块内中军/跟风联动及卡位淘汰关系、断板次日反馈。',
    antiMixRule:
      '严禁在龙头断板退潮或情绪冰点期拿“基本面估值便宜/长期成长”自我安慰锁仓；必须明确身位失效、破板放量或跟风掉队的硬离场观察条件。',
  },
};

function normalizeJudgmentDimension(raw) {
  const key = String(raw || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(JUDGMENT_DIMENSIONS, key)) return key;
  if (/产业|基本面|业绩|估值|industry|fundamental/.test(key)) return 'industry';
  if (/技术|形态|量价|均线|支撑|technical/.test(key)) return 'technical';
  if (/题材|概念|催化|叙事|theme|concept/.test(key)) return 'theme';
  if (/龙头|短线|连板|情绪|游资|leader|hotmoney/.test(key)) return 'leader';
  return '';
}

function cachedRowDisclosure(row, reports) {
  const dates = {};
  for (const [key, alias] of [['filingDate','filing_date'], ['noticeDate','notice_date'],
    ['disclosedAt','disclosed_at'], ['announceDate','announce_date'], ['firstVisibleAt','first_visible_at']]) {
    const date = row[key] || row[alias];
    if (date) dates[key] = date;
  }
  if (!Object.keys(dates).length) {
    // Stored segments can cite a specific filing URL without copying its date.
    const versions = String(row.report_version || '').split('/');
    const refs = String(row.source_ref || '').split(/[\s#；;]+/);
    const matching = reports.filter(r => r.fiscal_year === row.fiscal_year && r.filing_date &&
      ((r.report_version && versions.includes(r.report_version)) || (r.source_url && refs.includes(r.source_url))));
    if (matching.length) dates.filingDate = matching.map(r => r.filing_date).sort().at(-1);
  }
  return dates;
}

async function fetchCachedCompanyAnnualForJudgment(queryStr, service = companyResearchService) {
  if (!service || !queryStr || typeof service.getCompanyAnnualResearch !== 'function') {
    return null;
  }
  let timeout;
  try {
    const res = await Promise.race([
      service.getCompanyAnnualResearch(queryStr, { refresh: false }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('timeout')), 9000); }),
    ]);
    const annualRows = Array.isArray(res?.annual) ? res.annual : [];
    const quarterlyRows = Array.isArray(res?.quarterly) ? res.quarterly : [];
    if (!annualRows.length && !quarterlyRows.length) return null;
    const reports = Array.isArray(res.reports) ? res.reports : [];
    const recentAnnual = annualRows.slice(-5).map((row) => ({
      fiscalYear: row.fiscal_year,
      ...((row.fiscalYearEnd || row.fiscal_year_end) && {fiscalYearEnd:row.fiscalYearEnd || row.fiscal_year_end}),
      currency: row.currency,
      unitScale: row.unitScale ?? row.unit_scale,
      revenue: row.revenue ?? null,
      netProfit: row.net_profit ?? row.netProfit ?? null,
      netProfitParent: row.net_profit_parent ?? row.netProfitParent ?? row.parentNetProfit ?? null,
      netProfitDeduct: row.net_profit_deduct ?? row.netProfitDeduct ?? row.deductNetProfit ?? null,
      ocf: row.ocf ?? null,
      fcf: row.fcf ?? null,
      grossMarginPct: row.gross_margin_pct ?? null,
      netMarginPct: row.net_margin_pct ?? null,
      roePct: row.roe_pct ?? null,
      rdExpense: row.rd_expense ?? null,
      rdIntensityPct: row.rd_intensity_pct ?? null,
      debtRatioPct: row.debt_ratio_pct ?? null,
      source: row.source_ref || row.source_name || null,
      sourceName: row.source_name || null,
      ...cachedRowDisclosure(row, reports),
    }));
    const latestAnnual = recentAnnual[recentAnnual.length - 1];
    const latestYear = latestAnnual?.fiscalYear;
    const latestSegments = (res.segments || [])
      .filter((s) => s.fiscal_year === latestYear)
      .slice(0, 8)
      .map((s) => ({
        ...cachedRowDisclosure(s, reports),
        fiscalYear: s.fiscal_year,
        ...((s.fiscalYearEnd || s.fiscal_year_end || latestAnnual?.fiscalYearEnd) && {
          fiscalYearEnd: s.fiscalYearEnd || s.fiscal_year_end || latestAnnual?.fiscalYearEnd,
        }),
        name: s.segment_name_zh || s.segment_name,
        revenue: s.revenue ?? null,
        unitScale: s.unitScale ?? s.unit_scale,
        sharePct: s.revenue_share_pct ?? null,
        grossMarginPct: s.gross_margin_pct ?? null,
        yoyPct: s.yoy_pct ?? null,
        currency: s.currency ?? null,
        changeEvent: s.change_event || null,
        changeNote: s.change_note || null,
      }));
    const recentQuarterly = quarterlyRows.slice(-10).map((q) => ({
      ...((q.reportDate || q.report_date) && {reportDate:q.reportDate || q.report_date}),
      ...cachedRowDisclosure(q, []),
      ...(q.period && {period:q.period}),
      ...((q.fiscalYear ?? q.fiscal_year) != null && {fiscalYear:q.fiscalYear ?? q.fiscal_year}),
      periodType: q.periodType ?? q.period_type,
      currency: q.currency,
      unitScale: q.unitScale ?? q.unit_scale,
      revenue: q.revenue ?? null,
      netProfit: q.net_profit ?? q.netProfit ?? null,
      revenueYoyPct: q.revenue_yoy_pct ?? null,
      netProfitParent: q.net_profit_parent ?? q.netProfitParent ?? q.parentNetProfit ?? null,
      netProfitYoyPct: q.net_profit_yoy_pct ?? null,
      netProfitDeduct: q.net_profit_deduct ?? q.netProfitDeduct ?? q.deductNetProfit ?? null,
      ocf: q.ocf ?? null,
      grossMarginPct: q.gross_margin_pct ?? null,
      netMarginPct: q.net_margin_pct ?? null,
      roePct: q.roe_pct ?? null,
      source: q.source_name || null,
    }));
    return {
      symbol: res.symbol,
      market: res.market,
      coverage: res.coverage || null,
      coverageNote: res.coverageNote || null,
      freshness: {
        stale: Boolean(res.stale || res.refreshFailed),
        cacheStatus: res.cacheStatus || null,
        dataUpdatedAt: res.dataUpdatedAt || res.updatedAt || null,
        refreshError: res.refreshError || null,
        refreshErrorAt: res.refreshErrorAt || null,
        staleObservedAt: res.staleObservedAt || null,
        latestFiscalPeriodEnd: recentAnnual.at(-1)?.fiscalYearEnd || null,
        latestKnownFilingDate: [...(res.reports || []).map((r) => r.filing_date),
          ...recentQuarterly.map((q) => q.noticeDate)].filter(Boolean).sort().at(-1) || null,
      },
      annual5Y: recentAnnual,
      quarterlyRecent: recentQuarterly,
      latestSegments,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function todayISO() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function tryCompileJudgmentV2Context(workspace, opts) {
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
    // Workspace projection already enforced the requested cutoff. Only an
    // unavailable index may degrade to its visible titles, never to citations.
    const unavailable = /^(?:SQLITE_(?:BUSY|LOCKED|CANTOPEN|IOERR)(?:_.*)?|ENOENT|EBUSY)$/.test(error?.code || '') ||
      (!error?.code && /\bindex (?:offline|unavailable)\b|索引不可用/i.test(error?.message || ''));
    if (!unavailable || error?.statusCode || workspace?.kbMode !== 'v2') throw error;
  }
  return null;
}

async function resolveJudgmentResearchPacket(packet, symbol, enableWebResearch, replayOptions = {}) {
  if (!packet) {
    return enableWebResearch && symbol ? collectStockResearchPacket(symbol, replayOptions) : null;
  }
  const {replay, cutoff, asOfDate} = resolvePacketReplayCutoff(replayOptions, packet);
  if (!replay) return packet;
  if (!cutoff) return null;
  return filterResearchPacketAsOfAsync(packet, asOfDate, {...replayOptions, symbol}).catch(() => null);
}

function isJudgmentCardVisibleAtCutoff(card, replay, cutoff) {
  if (!replay) return true;
  return visibleByCutoff(
    cutoff,
    card?.createdAt,
    card?.ingestedDate,
    card?.date,
    card?.updatedAt,
    card?.v2Meta?.updatedAt,
    card?.v2Meta?.lastUpdatedAt
  );
}

const { projectWorkspaceAt, isUsableCard } = require('./kb/kb-replay.cjs');

function deriveJudgmentEvidenceScope(workspace, meta = {}, researchPacket = null, replayOptions = {}, sourceText = '', opts = {}) {
  const { replay, asOfDate, cutoff } = resolvePacketReplayCutoff(replayOptions || {}, researchPacket);
  if (replay && cutoff) workspace = projectWorkspaceAt(workspace, asOfDate);
  const effectivePacket = replay
    ? (cutoff ? filterResearchPacketAsOf(researchPacket, asOfDate) : null)
    : researchPacket;
  const referenceDate = replay ? cutoff?.day : effectivePacket?.snapshot?.tradeDate || todayISO();
  const activeMethodCards = (workspace?.methodology?.cards || []).filter(
    (c) => !c.isRevoked && isJudgmentCardVisibleAtCutoff(c, replay, cutoff)
  );
  const cognitionCards = (workspace?.cognition?.cards || []).filter((c) =>
    isJudgmentCardVisibleAtCutoff(c, replay, cutoff)
  );

  // 检索同一标的历史研判与回填记录（支持 A股 6 位代码、美股 Ticker 如 NVDA/TSM 及中文简称）
  const rawHint = String(meta?.stockCode || meta?.targetHint || '');
  const matchCode =
    effectivePacket?.target?.code ||
    rawHint.match(/\b(\d{6})\b/)?.[1] ||
    rawHint.match(/\b([A-Za-z]{1,6})\.(?:US|O|N|NASDAQ|NYSE)\b/i)?.[1]?.toUpperCase() ||
    rawHint.match(/^([A-Za-z]{1,6})$/)?.[1]?.toUpperCase() ||
    '';
  const matchName =
    effectivePacket?.target?.name ||
    String(meta?.targetHint || '').replace(/[（(][^）)]*[）)]/g, '').trim();

  // KB v2 双模：v2 下优先使用 Layer 3 真相编译器注入实体命中 + 1-Hop 冲突矩阵 CF:NN + 反证卡 + 过期预警
  const conceptText = Array.isArray(effectivePacket?.concepts)
    ? effectivePacket.concepts
        .slice(0, 8)
        .map((c) => (typeof c === 'string' ? c : c?.name || c?.boardName || ''))
        .filter(Boolean)
        .join(' ')
    : '';
  const v2Query = [matchName, conceptText, String(sourceText || '').slice(0, 1200)].filter(Boolean).join(' ').trim();
  const shouldCompileV2 = Boolean(referenceDate && (opts.compileV2 || replay));
  const v2Context = shouldCompileV2
    ? tryCompileJudgmentV2Context(workspace, {
        mode: 'judgment',
        ticker: matchCode,
        query: v2Query,
        charBudget: 12000,
        asOfDate: referenceDate,
        ...(replay && { replayCutoff: asOfDate }),
      })
    : null;

  const isV2 = workspace.kbMode === 'v2' || Boolean(v2Context);
  const manifest = v2Context?.evidenceManifest || [];
  const idsFor = (cards, prefix) => {
    if (!isV2) return cards.map(c => c.id);
    const entries = new Map(manifest.filter(e => e.support).map(e => [e.id, e]));
    return cards.filter(c => {
      const entry = entries.get(prefix + ':' + c.id);
      return entry && isUsableCard(c, referenceDate) && c.v2Meta?.fileSha256 === entry.revision;
    }).map(c => c.id);
  };
  const visibleMethodIds = idsFor(activeMethodCards, 'M');
  const visibleCognitionIds = idsFor(cognitionCards, 'C');

  return {
    replay,
    asOfDate,
    cutoff,
    referenceDate,
    effectivePacket,
    matchCode,
    matchName,
    activeMethodCards,
    cognitionCards,
    v2Context,
    evidenceScope: {
      ...(isV2 && { manifest }),
      visibleMethodIds,
      visibleCognitionIds,
      replayActive: replay,
      asOfDate,
      referenceDate,
    },
  };
}

function buildJudgmentPrompt(workspace, sourceText, meta = {}, researchPacket = null, marketContext = null, userMemoryContext = null, replayOptions = {}) {
  const scope = deriveJudgmentEvidenceScope(workspace, meta, researchPacket, replayOptions, sourceText, { compileV2: true });
  const {
    replay,
    asOfDate,
    cutoff,
    referenceDate,
    matchCode,
    matchName,
    activeMethodCards,
    cognitionCards,
    v2Context,
    evidenceScope,
  } = scope;
  researchPacket = scope.effectivePacket;
  if (replay) {
    marketContext = null;
    if (!cutoff || userMemoryContext?.asOfDate !== asOfDate) userMemoryContext = null;
  }
  const visibleAtCutoff = record => !replay || (Boolean(record.createdAt || record.updatedAt ||
    record.recordedAt || record.recorded_at || record.asKnownAt || record.as_known_at || record.availableAt ||
    record.evidenceCutoff) && visibleByCutoff(cutoff, record.date, record.createdAt, record.updatedAt,
      record.recordedAt, record.recorded_at, record.asKnownAt, record.as_known_at, record.availableAt, record.evidenceCutoff));
  const latestDaily = workspace.ledger.dailyReviews.find(visibleAtCutoff);
  const judgments = workspace.ledger.judgments.filter(visibleAtCutoff);
  const recentJudgments = judgments.slice(-6).map((j) => ({
    key: j.recordKey,
    target: j.target,
    date: j.date,
    score: j.score,
    conclusion: j.conclusion.slice(0, 120),
  }));

  const titleOnly = !v2Context && workspace.kbMode === 'v2';
  const kbContextMeta = v2Context
    ? {
        kbMode: 'v2',
        recalledIds: v2Context.recalledIds, packedIds: v2Context.packedIds, sentIds: v2Context.sentIds,
        sentConflicts: v2Context.sentConflicts, sentRefuters: v2Context.sentRefuters, sentCompanions:v2Context.sentCompanions,
        sentSpans: (v2Context.evidenceManifest || []).map(({ id,role,revision,spanId,textHash,line }) =>
          ({ id,role,revision,spanId,textHash,line })),
        versionGapCount: v2Context.searchMeta?.versionGaps?.length || 0,
        elapsedMs: v2Context.elapsedMs ?? 0,
        methodCount: v2Context.methodCount ?? 0,
        cognitionCount: v2Context.cognitionCount ?? 0,
        conflictCount: v2Context.conflictCount ?? 0,
        refuterCount: v2Context.refuterCount ?? 0,
        topicCount: v2Context.topicCount ?? 0,
      }
    : { kbMode: 'v1', ...(titleOnly && { fallbackReason:'index_unavailable', sentSpans:[], citationAllowed:false }) };

  const methodIds = evidenceScope.visibleMethodIds;
  const cognitionIds = evidenceScope.visibleCognitionIds;
  const kbSectionsBlock = v2Context
    ? `=== 5. KB v2 图谱真相编译上下文（方法论 ${v2Context.methodCount} 张 / 认知 ${v2Context.cognitionCount} 张 / 冲突 ${v2Context.conflictCount} 项 / 反证 ${v2Context.refuterCount} 张） ===
${v2Context.promptText}

【KB v2 防幻觉与真相裁决纪律】
- 若上文出现「1-Hop 自动挂载反证卡」（如 C:096 压过 C:040），必须优先采信反证卡并明确指出旧卡已被部分证伪；
- 若上文出现「1-Hop 自动挂载冲突矩阵（CF:NN）」，必须在多空论断中用其判别变量做二选一裁决；
- 若卡片标注「⏰已过建议复核期」，禁止直接当成当前有效事实，须在 gaps 中标明待人工复核。

=== 6. 有效卡片编号白名单（零幻觉约束：methodIds / cognitionIds 仅允许输出以下真实存在的 3 位数字编号，仅可使用第 5 节实际送达且未失效的支持段） ===
有效方法论卡号（${methodIds.length}张）：${methodIds.join(',')}
有效产业认知卡号（${cognitionIds.length}张）：${cognitionIds.join(',')}`
    : titleOnly
      ? ['=== 5. 索引不可用，仅列出可见标题供重新检索。无可引用原句，禁止依据标题推断事实。 ===',
          ...[...activeMethodCards, ...cognitionCards].filter(c => isUsableCard(c,referenceDate))
            .map(c => '- ' + String(c.title || '').replace(/[\r\n]+/g,' ').slice(0,140)),
          '=== 6. 引用许可为空，methodIds 与 cognitionIds 均须留空。 ==='].join('\n')
    : `=== 5. 现行《方法论卡片库》有效卡片索引（共 ${activeMethodCards.length} 张，严禁引用未列出编号） ===
${activeMethodCards.map((c) => `${c.id}(${c.credibilityScore ?? '-'}) | ${c.system} | ${c.title}`).join('\n')}

=== 6. 现行《行业前沿认知库》全部认知卡索引（共 ${cognitionCards.length} 张） ===
${cognitionCards.map((c) => `${c.id}(${c.evidenceGrades.join('/')}) | ${c.ingestedDate || '-'} | ${c.title}`).join('\n')}`;
  const sameTargetHistory = judgments
    .filter(
      (j) =>
        (matchCode && j.stockCode && j.stockCode.toUpperCase() === matchCode.toUpperCase()) ||
        (matchName && matchName.length >= 2 && (j.stockName === matchName || j.target.includes(matchName)))
    )
    .map((j) => ({
      recordKey: j.recordKey,
      date: j.date,
      score: j.score,
      target: j.target,
      conclusion: j.conclusion,
      hypotheses: (j.hypotheses || []).slice(0, 4).map((h) => `${h.id}: ${h.content.slice(0, 100)}`),
    }));

  const isUS = researchPacket?.target?.marketKind === 'US';
  const isHK = researchPacket?.target?.marketKind === 'HK';

  const crossMarketRule = isUS
    ? `7. 【美股标的与跨市场联动专项要求】
   - 当前目标为美股标的（计价货币为美元 USD，营收/市值以十亿美元 $B 计量，严禁将美元财报误写为人民币亿元！）。
   - 必须单列「中美跨市场联动与 A 股映射观察」：结合 LIVE_WEB_RESEARCH_DOSSIER 中的 GAAP 季报增速/毛利率/美元估值 + 实时美股/SOX 与 A 股指数表现，说明该美股龙头的业绩、CapEx 或股价动量如何向 A 股产业链映射传导；务必对照方法论卡片 159（海外利好高开兑现与拥挤度）与 192（中美产业映射背离与打破信号）以及《行业前沿认知库》已有卡片！`
    : `7. 【跨市场联动观察】
   - 请结合 LIVE_WEB_RESEARCH_DOSSIER 中同步附带的跨市场基准指数（纳指100 / 标普500 / 费城半导体 SOX vs A 股上证/创业板/科创50）及认知库海外线索，在产业定位或交易结构中点明美股/海外产业链映射对本标的的共振或背离影响（如卡片 159 / 192）。`;

  const dimKey = normalizeJudgmentDimension(meta.analysisDimension);
  const dimSpec = dimKey ? JUDGMENT_DIMENSIONS[dimKey] : null;
  const depthTier = normalizeDepthTier(meta.depthTier);
  const depthSpec = RESEARCH_DEPTH_TIERS[depthTier];
  const depthRule =
    depthTier === 'quick'
      ? `\n0.5 【研究深度路由：快答速判 (quick)】\n   - 精简聚焦核心结论、1–2 条最关键多空矛盾、1–2 条可证伪假设与核心风险边界，禁止冗长铺陈，节省上下文。`
      : depthTier === 'deep_pack'
      ? `\n0.5 【研究深度路由：深度研究包 (deep_pack)】\n   - 在完整六节研判之外，必须填全 analysisBrief 中间契约：包含 companyStage（一句话公司阶段）、marketPricing（市场隐含预期）、excludedAlternatives（至少 1 条明确排除的替代解释）、catalysts（至少 2 条带明确日期/财报窗口的催化）、scenarios（bull/base/bear 三情景推演）以及 valuationDrivers（revenueGrowthY1Pct / grossMarginPct / ebitMarginPct / waccPct / terminalGrowthPct，无可靠依据时标 null，严禁编造），供后续投资速览与真公式 .xlsx 估值底稿直接消费。`
      : `\n0.5 【研究深度路由：投资速览 (tear_sheet)】\n   - 输出完整六节研判并附带 analysisBrief 结构化契约（companyStage / marketPricing / excludedAlternatives / catalysts / scenarios），确保分析层与呈现层契约解耦，供一键生成 3–5 页打印版投资速览。`;
  const dimensionRule = dimSpec
    ? `\n0. 【本次研判主攻视角：${dimSpec.label}（${dimSpec.subsystems}）】\n   - 主攻重点：${dimSpec.focus}\n   - 严格防串线红线：${dimSpec.antiMixRule}\n   - marketState 字段开头必须显式标明「[${dimSpec.shortLabel}] ${dimSpec.poolTag}」，并在 conclusion、bullArgs、bearArgs、tradingStructure 与 hypotheses 中全程以「${dimSpec.label}」为主轴组织证据与证伪条件。${depthRule}`
    : `\n0. 【分析视角区分要求】请在 conclusion 与 marketState 开头明确界定本次研判归属哪一主轴（[产业方向] / [技术面] / [题材方向] / [短线龙头地位]），严禁把短线情绪博弈与长期产业基本面逻辑混为一谈。${depthRule}`;

  const systemPrompt = `你是专业二级投研首席研究助理，正在执行《项目指令》的“工作模式二：标的深度研判”（全面支持 A 股、美股及港股，并兼顾中美跨市场联动观察）。

【严苛投研铁律——事实零编造、证据分级】${dimensionRule}
1. 事实严格溯源：所有营收、净利润、增速、毛利率、主营占比、股东户数变化、限售解禁、最新公告、券商一致预期、新闻催化和实时股价/估值/MA5乖离，必须 100% 来源于下方 LIVE_WEB_RESEARCH_DOSSIER（已标注 A/B/C 级实时联网资料）、USER_MATERIAL 或现行《行业前沿认知库》已有卡片。严禁编造未出现的财务数字、客户名单或订单金额；资料未披露的关键细节必须写明“待核”。
companyAnnualUnified 保留来源、报告期、公告日及缓存状态。交易所或原始申报与供应商整理分别注明来源；缓存过期或刷新失败时须注明已知日期，把最新披露列作待核，并对照当期公告。
2. 必须充分消化并引用 LIVE_WEB_RESEARCH_DOSSIER 中的硬数据：
   - 产业定位中写明公司所属行业、${isUS ? 'GAAP 核心营收/盈利规模与增速（注意美元单位 $B/$M）、全球产业链定价权及对 A 股相关环节的映射关系' : '主营收入构成及占比/毛利率、核心题材与A/H或中美产业链格局'}；
   - 多空论断中必须结合最新几期财报增速与毛利率趋势（A级）、${isUS ? '美股估值 PE/PB、CapEx 周期与竞争格局、实时财经新闻催化及跨市场情绪传导' : '最新交易所公告（如回购/减持/增发/问询函，A级）、筹码股东户数变动与限售解禁压力（A级）、券商盈利预测/PE（B级，须注明系卖方预测非事实）以及实时新闻催化'}；
   - 研究结构观察中必须结合公开股价（${isUS ? '美元 $' : isHK ? '港元 HK$' : '人民币 ¥'}）、MA5/MA20位置、MA5乖离率与近期20日高低点整理关键价量观察节点、逻辑假设证伪边界与风险暴露提示。
3. 卡片编号零幻觉：引用方法论卡片与产业认知卡时，**只能**引用下方索引中真实存在的 3 位编号（严禁引用缺号 150、已撤销 175 或不存在的编号），并结合该卡可信度与适用条件评估当下是否适用。
4. 多空对称与可证伪假设：正面论据与反面风险必须硬核对称（各 3-5 条，带具体公开数据或卡号）；关键假设清单（3-5 条）每条必须写清可执行的验证方式、明确验证时点、以及触发证伪的硬条件。
4.5 【确定性技术/催化硬反证强制回应】若下文 1.6 或 9.5 注入了系统纯规则检出的技术面一票否决（如跌破 MA60、MA20 乖离超限、严重异动红线）或催化未实证（rumor_pending / 负面监管公告），必须在 bearArgs、tradingStructure 与 conclusion 中逐条正面回应并给出证伪/防守边界，同时在输出 JSON 的 contradictionResponses 数组中按 id 逐条给出结构化回应与纪律约束，严禁静默绕过。
5. 【合规去荐股化红线】本软件为个人投研笔记、公开数据整理与逻辑假设核验工具，严禁输出“强烈推荐/买入/增持/卖出评级”、严禁给出“目标价预测”、严禁给出“建议抄底/跟买/满仓”等投资顾问式指令！所有结论仅陈述公开信息汇总、逻辑假设与证伪条件、风险暴露提示；评分范围 1.0–10.0 仅代表信息完整度与逻辑共振度笔记标尺（5.0 为中性），不构成任何投资建议。
5.5 【ETF 与短线模式背景证据门禁】若下文提供 MARKET_ETF_AND_MODE_CONTEXT，它仅属于全市场背景参考，严禁把全市场宽基 ETF 放量/二级净额直接外推为“本标的获得机构买入或一级净申购”；严禁混淆二级市场净额与盘后官方份额推导；缺失时标明待核，绝不编造。
5.6 【个人记忆与行为画像防污染边界】若下文提供 USER_TRADER_PROFILE_AND_HABITS，它仅代表用户个人风险红线、交易风格与历史错因画像，**只允许用于增强「行为检视（behavioralCheck）」「交易结构纪律边界」及投委会风控仲裁对照提醒**，严禁据此编造任何标的客观事实或输出具体买卖/仓位指令。
5.7 【主升顺趋势持股 vs 客观降温/破位才减仓（双轨视角）】在「tradingStructure（交易结构观察）」「conclusion」与「behavioralCheck」中必须严格区分「已有持仓观察视角」与「新开仓观察视角」：当标的处于主升趋势延续且未出现放量滞涨、顶背驰、关键趋势线/MA20 破位或市场客观降温信号（炸板扩散/跌停扩散/溢价转负/情绪大幅拐头）时，禁止仅因静态 RSI 超买、短期涨幅偏大或 MA5 正乖离偏高而机械推导“已有持仓立即减仓”的逆趋势结论；应采用客观条件句区分描述——已有持仓若未跌破 MA5/前低/海龟 2N 移动防守位则维持趋势延续观察，新开仓视角则提示高乖离下追高赔率受限、等待分歧回踩或核心换手确认，仅在客观破位/滞涨/降温条件触发时切入防守边界（严守去荐股化红线，禁止输出买卖评级或操作指令）。
6. 输出必须是严格合法的单个 JSON 对象，不含 JSON 之外的多余文字。
${crossMarketRule}`;

  const resolvedTargetLabel = researchPacket?.target?.resolved
    ? `${researchPacket.target.name}（${researchPacket.target.secuCode}）`
    : meta.targetHint || meta.stockCode || '';

  const fullTagCheck = buildFullTagCrossCheck(researchPacket, { replayActive: replay, asOfDate });
  const stockContradictions = resolveStockContradictionsSafe(researchPacket, meta, replay, asOfDate);

  const schemaExample = {
    summary: '一句话概括本次搜集的核心公开证据、跨市场联动观察、核心逻辑矛盾与待核缺口（不含买卖评级与目标价）',
    target: resolvedTargetLabel || '标的名称（代码，如 强一股份（688809.SH）或 英伟达（NVDA.US））',
    dataCutoff: referenceDate || null,
    score: '6.5',
    marketState: '趋势成长观察池 — 简述当前大盘环境与风险暴露特征',
    conclusion: '研究笔记摘要（先归纳公开证据、核心逻辑前提与主要证伪风险；严禁输出买卖评级、目标价或投资建议）',
    industryPosition: '产业链位置、主营构成与毛利率、核心壁垒、最新财报增速与供需格局（分点清晰，带真实公开数据）',
    bullArgs: '① 正面论据...（带A/B级财报/公告数据 + 方法论卡XXX / 认知卡XXX）\n② ...\n③ ...',
    bearArgs: '① 反面风险...（带估值/PE/筹码股东户数/限售解禁/毛利率或行业景气证伪风险）\n② ...\n③ ...',
    tradingStructure: '公开价量观察节点（结合现价/MA5/MA20/乖离率与量能事实，严格区分「已有持仓移动防守观察」与「新开仓控追高条件」）｜假设证伪边界（客观破位/滞涨/降温触发条件）｜风险暴露与纪律框架（仅笔记对照，非下单建议）',
    behavioralCheck: '市场认知偏差（叙事拥挤/线性外推/锚定效应等）＋自身最易犯错误与防错纪律',
    hypotheses: [
      {
        claim: '核心假设 H1 主张（具体可量化）',
        verifyMethod: '验证方式（季报毛利率/公告/出货量/客户认证等）',
        verifyDate: '验证时点（如 2027-04 年报季 / 未来10个交易日）',
        falsifyCond: '硬证伪条件（出现什么客观事实即判假设失效）',
      },
    ],
    methodIds: '引用的真实有效方法论3位卡号（斜杠分隔，如 163/190/212）',
    cognitionIds: '引用的真实有效认知库3位卡号（斜杠分隔，如 129/130/136，无则留空）',
    gaps: ['联网资料与材料中仍未披露、需进一步核查的关键缺口 1', '缺口 2'],
    ...(stockContradictions.count > 0
      ? {
          contradictionResponses: stockContradictions.items.map((it) => ({
            id: it.id,
            topic: it.title,
            response: '逐条正面回应该确定性硬反证的事实依据、对多头假设的冲击及失效边界（严禁忽略或敷衍）',
            actionImpact: '对应的观察档位、控追高或移动防守纪律约束',
          })),
        }
      : {}),
    analysisBrief: {
      companyStage: '一句话界定公司当前所处周期阶段及对研究框架的含义',
      marketPricing: '当前公开估值隐含的市场核心预期及其合理性/风险点',
      excludedAlternatives: ['已用硬数据排除的替代解释 1（附反驳依据）'],
      catalysts: [
        { date: '2027-04 年报季', event: '关键催化或业绩验证事件', watchPoint: '核心观测指标与边界' },
      ],
      scenarios: {
        bull: '乐观情景假设与关键验证指标（非目标价或收益承诺）',
        base: '中性基准情景假设与核心跟踪锚',
        bear: '悲观情景与硬证伪风险边界',
      },
      ...(depthTier === 'deep_pack'
        ? {
            valuationDrivers: {
              revenueGrowthY1Pct: 15,
              grossMarginPct: 35,
              ebitMarginPct: 18,
              waccPct: 9.5,
              terminalGrowthPct: 2.5,
            },
          }
        : {}),
    },
  };

  // 精简联网数据包，保留全部高价值事实字段
  const compactResearch = researchPacket
    ? {
        collectedAt: researchPacket.collectedAt,
        target: researchPacket.target,
        marketQuoteAndTechnicals: researchPacket.snapshot,
        companyProfile_GradeA: researchPacket.profile,
        investorQaVersions: researchPacket.investorQaVersions,
        tickSummary: researchPacket.tickSummary,
        ...(replay && {asOfDate, sectionStatus:researchPacket.sectionStatus, counts:researchPacket.counts}),
        concepts: researchPacket.concepts,
        coreHighlights_GradeA: researchPacket.coreHighlights,
        financialTrend_GradeA: researchPacket.financials,
        companyAnnualUnified: researchPacket.companyAnnualUnified || null,
        businessBreakdown_GradeA: researchPacket.businessBreakdown,
        shareholdersAndLockups_GradeA: researchPacket.shareholders,
        latestAnnouncements_GradeA: (researchPacket.announcements || []).map((a) => ({
          date: a.date,
          category: a.category,
          title: a.title,
        })),
        brokerReportsAndConsensus_GradeB: (researchPacket.brokerReports || []).map((r) => ({
          date: r.date,
          org: r.org,
          title: r.title,
          rating: r.rating,
          epsThisYear: r.epsThisYear,
          peThisYear: r.peThisYear,
          epsNextYear: r.epsNextYear,
          peNextYear: r.peNextYear,
          epsNextTwoYear: r.epsNextTwoYear,
        })),
        latestFinancialNews_GradeBC: (researchPacket.news || []).map((n) => ({
          date: n.date,
          media: n.media,
          title: n.title,
          summary: n.summary,
        })),
        crossMarketBenchmarks: researchPacket.crossMarketBenchmarks || [],
        fetchErrors: researchPacket.errors,
      }
    : null;

  const sharedEvidencePrefix = `请基于以下实时联网资料包（LIVE_WEB_RESEARCH_DOSSIER）、全标签风险拖累核查、用户补充研判材料（如有）及现行三库索引，为目标标的生成完整的「工作模式二：标的研判」结构化 JSON。

=== 1. 目标标的与元信息 ===
用户指定标的：${meta.targetHint || meta.stockCode || '（请从资料与文本中识别）'}
材料来源/文件名：${meta.sourceName || '联网实时采集 + 用户输入'}
额外分析指令：${meta.hint || '无'}
${replay ? `研判回放截点：${asOfDate || '待核'}` : `下一待分配研判编号：${workspace.ledger.stats.nextJudgmentKey}`}

${fullTagCheck.promptBlock ? `=== 1.5 全标签与监管红线核查（防片面叙事铁律） ===\n${fullTagCheck.promptBlock}\n` : ''}${stockContradictions.promptBlock ? `\n=== 1.6 DETERMINISTIC_TECH_AND_CATALYST_VETO_CONTRADICTIONS（确定性技术/催化硬反证，终审结论必须逐条正面回应） ===\n${stockContradictions.promptBlock}\n` : ''}
=== 2. LIVE_WEB_RESEARCH_DOSSIER（实时联网抓取的 A/B/C 级权威金融与公告资料包） ===
${compactResearch ? compactJson(compactResearch, { colonSpace: true }) : '（未启用联网采集或未查到对应证券资料，请严格依据下方 USER_MATERIAL 与三库索引，缺失信息标“待核”）'}

=== 3. 当前大盘背景（来自台账最新一日复盘） ===
${compactJson(
  latestDaily
    ? {
        date: latestDaily.date,
        title: latestDaily.title,
        score: latestDaily.score,
        marketState: latestDaily.marketState,
      }
    : null
)}
${
  marketContext
    ? `\n=== 3.5 MARKET_ETF_AND_MODE_CONTEXT（全市场 ETF 资金节奏与短线模式背景，非个股级证据，严禁外推为单票资金支持） ===\n${compactJson(marketContext)}\n`
    : ''
}${
  userMemoryContext && userMemoryContext.enabled && userMemoryContext.promptText
    ? `\n=== 3.6 USER_TRADER_PROFILE_AND_HABITS（个人风险红线、风格与行为错因画像·仅用于行为检视与纪律对照，严禁冒充标的客观事实或买卖建议） ===\n${userMemoryContext.promptText}\n`
    : ''
}

=== 4. 同标的历史研判与近期台账参考（若同标的过去有研判，请明确交代相对过往判断的变化与继承） ===
同标的历史研判：${sameTargetHistory.length > 0 ? compactJson(sameTargetHistory) : '（台账中暂无该标的过往研判）'}
近期全库研判参考：${compactJson(recentJudgments)}

${kbSectionsBlock}

=== 7. USER_MATERIAL（用户额外上传的研报/纪要或粘贴笔记，空则仅以联网资料+三库为准） ===
${sourceText && sourceText.trim() ? sourceText.trim() : '（用户未额外粘贴文档，请充分基于第 2 节 LIVE_WEB_RESEARCH_DOSSIER 实时联网资料与第 5-6 节三库上下文完成深度研判，未覆盖细节如实记入缺口）'}`;

  const schemaBlock = `=== 8. 输出 JSON Schema（严格仅输出单个 JSON 对象） ===
${compactJson(schemaExample)}`;

  const userPrompt = `${sharedEvidencePrefix}\n\n${schemaBlock}`;

  return { systemPrompt, userPrompt, sharedEvidencePrefix, schemaBlock, kbContextMeta, evidenceScope, stockContradictions };
}

function normalizeIdList(raw, validSet, label, warnings) {
  if (!raw) return '';
  const rawStr = Array.isArray(raw) ? raw.join('/') : String(raw);
  const prefix = label.startsWith('方法') ? 'M' : 'C';
  const tokens = rawStr.normalize('NFKC').split(/[,，、/\s;；|]+/).filter(Boolean);
  const seen = new Set();
  const valid = [];
  for (const rawId of tokens) {
    const match = rawId.toUpperCase().match(/^(?:([MC])[:-]?)?(\d{1,3})$/);
    if (!match || (match[1] && match[1] !== prefix)) {
      warnings.push('已拦截跨库或格式错误的' + label + '编号：' + rawId);
      continue;
    }
    const id = match[2].padStart(3, '0');
    if (seen.has(id)) continue;
    seen.add(id);
    if (validSet.has(id)) {
      valid.push(id);
    } else {
      warnings.push(`已拦截模型输出的不存在或已撤销${label}编号：${id}`);
    }
  }
  return valid.join('/');
}

function sanitizeJudgmentDraft(rawObj, workspace, meta = {}, researchPacket = null, evidenceScope = {}) {
  const warnings = [];
  const scopeInput = evidenceScope && typeof evidenceScope === 'object' ? evidenceScope : {};
  const needsDerivedScope =
    scopeInput.visibleMethodIds === undefined || scopeInput.visibleCognitionIds === undefined;
  const derivedScope = needsDerivedScope
    ? deriveJudgmentEvidenceScope(workspace, meta || {}, researchPacket || null, scopeInput, meta?.sourceText || '')
    : null;
  const effectiveScope = derivedScope
    ? {
        ...derivedScope.evidenceScope,
        ...scopeInput,
        visibleMethodIds: scopeInput.visibleMethodIds ?? derivedScope.evidenceScope.visibleMethodIds,
        visibleCognitionIds: scopeInput.visibleCognitionIds ?? derivedScope.evidenceScope.visibleCognitionIds,
      }
    : scopeInput;
  const { replay, cutoff } = resolvePacketReplayCutoff(effectiveScope, researchPacket);
  const effectivePacket = derivedScope ? derivedScope.effectivePacket : researchPacket;
  const validMethodIds = new Set(effectiveScope.visibleMethodIds ?? []);
  const validCogIds = new Set(effectiveScope.visibleCognitionIds ?? []);

  const useManifest = workspace.kbMode === 'v2' || Array.isArray(effectiveScope.manifest);
  const manifest = effectiveScope.manifest || [];
  if (useManifest) {
    const asKnown = replay && cutoff ? projectWorkspaceAt(workspace, effectiveScope.asOfDate) : workspace;
    const visible = new Map(manifest.filter(e => e.support && e.role === 'claim').map(e => [e.id,e]));
    for (const [prefix, valid, cards] of [['M',validMethodIds,asKnown.methodology.cards],
      ['C',validCogIds,asKnown.cognition.cards]]) {
      for (const id of valid) {
        const e = visible.get(prefix + ':' + id);
        const c = cards.find(card => card.id === id);
        if (!e || !isUsableCard(c, replay ? cutoff?.day : todayISO()) || c.v2Meta?.fileSha256 !== e.revision) valid.delete(id);
      }
    }
    if (!manifest.length && (rawObj.methodIds || rawObj.cognitionIds)) warnings.push('没有对应的已送模证据清单，请重新生成提示词。');
  }
  const methodIds = normalizeIdList(rawObj.methodIds, validMethodIds, '方法论卡片', warnings);
  const cognitionIds = normalizeIdList(rawObj.cognitionIds, validCogIds, '产业认知卡', warnings);

  const rawHyps = Array.isArray(rawObj.hypotheses) ? rawObj.hypotheses : [];
  const hypotheses = rawHyps
    .filter((h) => h && String(h.claim || '').trim())
    .slice(0, 6)
    .map((h) => ({
      claim: String(h.claim || '').trim(),
      verifyMethod: String(h.verifyMethod || '待补充验证方式').trim(),
      verifyDate: String(h.verifyDate || '待定').trim(),
      falsifyCond: String(h.falsifyCond || '待补充硬证伪条件').trim(),
    }));

  if (hypotheses.length === 0) {
    warnings.push('模型未输出可证伪假设，已保留空白假设行供人工补充。');
    hypotheses.push({ claim: '', verifyMethod: '', verifyDate: '', falsifyCond: '' });
  }

  const numScore = Number(rawObj.score);
  const safeScore = Number.isFinite(numScore) ? String(Math.max(1, Math.min(10, Number(numScore.toFixed(1))))) : '6.0';

  const snap = effectivePacket?.snapshot || null;
  let targetStr = String(rawObj.target || '').trim();
  if (!targetStr) {
    if (effectivePacket?.target?.resolved) {
      targetStr = `${effectivePacket.target.name}（${effectivePacket.target.secuCode}）`;
    } else if (snap?.ok) {
      targetStr = `${snap.name}（${snap.code}）`;
    } else if (meta.targetHint) {
      targetStr = String(meta.targetHint).trim();
    } else {
      targetStr = '待补充标的名称与代码';
    }
  }

  const gaps = Array.isArray(rawObj.gaps) ? rawObj.gaps.map((g) => String(g || '').trim()).filter(Boolean) : [];
  const freshness = effectivePacket?.companyAnnualUnified?.freshness;
  const staleNote = freshness?.stale ? `公司财报为缓存资料，已知最新财年截止 ${freshness.latestFiscalPeriodEnd || '待核'}，已知最新公告 ${freshness.latestKnownFilingDate || '待核'}；最新披露待核。${freshness.refreshError || ''}` : '';
  if (staleNote) gaps.push(staleNote);
  if (gaps.length > 0) {
    warnings.push(`待人工补核缺口：${gaps.join('；')}`);
  }

  const dimKey = normalizeJudgmentDimension(meta.analysisDimension || rawObj.analysisDimension);
  const dimSpec = dimKey ? JUDGMENT_DIMENSIONS[dimKey] : null;
  let marketStateStr = String(
    rawObj.marketState || (dimSpec ? `[${dimSpec.shortLabel}] ${dimSpec.poolTag}` : '趋势成长池（独立止损，不与短线池混管）')
  ).trim();
  if (dimSpec && !marketStateStr.includes(dimSpec.shortLabel)) {
    marketStateStr = `[${dimSpec.shortLabel}] ${marketStateStr}`;
  }

  const modelDay = parseIntelCutoff(rawObj.dataCutoff)?.day;
  const dataCutoff = replay ? (cutoff && modelDay && modelDay <= cutoff.day ? modelDay : cutoff?.day || '')
    : String(rawObj.dataCutoff || snap?.tradeDate || todayISO()).trim();
  const form = {
    recordKey: workspace.ledger.stats.nextJudgmentKey,
    target: targetStr,
    date: todayISO(),
    dataCutoff,
    score: safeScore,
    analysisDimension: dimKey || '',
    analysisDimensionLabel: dimSpec ? dimSpec.label : '',
    marketState: marketStateStr,
    conclusion: String(rawObj.conclusion || '').trim(),
    industryPosition: [String(rawObj.industryPosition || '').trim(), staleNote].filter(Boolean).join('\n'),
    bullArgs: String(rawObj.bullArgs || '').trim(),
    bearArgs: String(rawObj.bearArgs || '').trim(),
    tradingStructure: String(rawObj.tradingStructure || '').trim(),
    behavioralCheck: String(rawObj.behavioralCheck || '').trim(),
    methodIds,
    cognitionIds,
    ...(useManifest && { kbEvidenceManifest: signKbEvidenceManifest({
      target: targetStr, dataCutoff, workspaceRoot: workspace.paths?.projectRoot,
      replayCutoff: replay ? effectiveScope.asOfDate : null,
      entries: manifest.map(e => ({ ...e, support: e.support && (e.id.startsWith('M:') ?
        validMethodIds : validCogIds).has(e.id.split(':')[1]) })),
    }) }),
    hypotheses,
  };

  const targetCode = String(effectivePacket?.target?.code || meta?.stockCode || '').trim();
  const targetName = String(effectivePacket?.target?.name || form.target || '').trim();
  const isEtfTarget = Boolean(/ETF/i.test(targetName) || /^(?:51|56|58|159)\d{3,4}$/.test(targetCode));
  const reviewDate = effectivePacket?.snapshot?.tradeDate || meta?.marketContext?.etfFlow?.tradeDate || null;

  const etfAudit = auditEtfClaimsInDraft(
    { ...form, summary: String(rawObj.summary || '').trim(), gaps },
    meta?.marketContext?.etfFlow || effectivePacket?.etfFlow || null,
    { scope: 'judgment', reviewDate, isEtfTarget }
  );
  const { summary: gatedSummary, gaps: gatedGaps, ...gatedForm } = etfAudit.form;
  if (etfAudit.warnings.length > 0) {
    warnings.push(...etfAudit.warnings);
  }

  const baseReconcile = reconcileJudgmentDraft(gatedForm, effectivePacket, effectiveScope);
  const mergedItems = [...(baseReconcile.items || []), ...(etfAudit.items || [])];
  const reconcile = {
    ...baseReconcile,
    checkedCount: mergedItems.length,
    driftCount: mergedItems.filter((i) => i.status === 'drift').length,
    passCount: mergedItems.filter((i) => i.status === 'pass').length,
    items: mergedItems,
    etfGateViolations: etfAudit.violationCount,
  };
  if (reconcile.driftCount > 0) {
    warnings.push(`数值/红线与 ETF 口径门禁检出 ${reconcile.driftCount} 处偏离，请核查下方对账审核条！`);
  }

  const depthTier = normalizeDepthTier(meta.depthTier || rawObj.depthTier);
  const rawBrief = rawObj.analysisBrief && typeof rawObj.analysisBrief === 'object' ? rawObj.analysisBrief : null;
  const analysisBrief = rawBrief
    ? {
        companyStage: String(rawBrief.companyStage || '').trim(),
        marketPricing: String(rawBrief.marketPricing || '').trim(),
        excludedAlternatives: Array.isArray(rawBrief.excludedAlternatives)
          ? rawBrief.excludedAlternatives.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)
          : [],
        catalysts: Array.isArray(rawBrief.catalysts)
          ? rawBrief.catalysts
              .filter((c) => c && String(c.event || '').trim())
              .slice(0, 8)
              .map((c) => ({
                date: String(c.date || c.window || '待定').trim(),
                event: String(c.event || '').trim(),
                watchPoint: String(c.watchPoint || c.impact || '').trim(),
              }))
          : [],
        scenarios:
          rawBrief.scenarios && typeof rawBrief.scenarios === 'object'
            ? {
                bull: String(rawBrief.scenarios.bull || '').trim(),
                base: String(rawBrief.scenarios.base || '').trim(),
                bear: String(rawBrief.scenarios.bear || '').trim(),
              }
            : null,
        valuationDrivers:
          rawBrief.valuationDrivers && typeof rawBrief.valuationDrivers === 'object' ? rawBrief.valuationDrivers : null,
      }
    : null;

  const structureAudit = validateJudgmentStructure(gatedForm, {
    depthTier,
    analysisBrief,
    researchPacket: effectivePacket,
    reconcile,
  });
  if (structureAudit.blockingCount > 0) {
    warnings.push(`结构预检检出 ${structureAudit.blockingCount} 项阻断问题，请修正草稿后重新运行结构预检！`);
  }

  const stockContradictions = resolveStockContradictionsSafe(
    effectivePacket,
    meta,
    replay,
    effectiveScope?.asOfDate || null
  );
  const cleanContradictionResponses = Array.isArray(rawObj.contradictionResponses)
    ? rawObj.contradictionResponses
        .filter((r) => r && typeof r === 'object')
        .map((r) => ({
          id: String(r.id || '').trim(),
          topic: String(r.topic || r.title || '').trim(),
          response: String(r.response || '').trim(),
          actionImpact: String(r.actionImpact || '').trim(),
        }))
        .filter((r) => r.id || r.response)
    : [];
  if (stockContradictions.highCount > 0) {
    const combinedJudgmentText = [
      gatedForm.conclusion,
      gatedForm.bearArgs,
      gatedForm.tradingStructure,
      ...cleanContradictionResponses.map((r) => `${r.id} ${r.topic} ${r.response}`),
    ]
      .join('\n')
      .toLowerCase();
    const keywordById = {
      veto_below_ma60: ['ma60', '60日'],
      veto_ma20_overextended: ['ma20', '20日', '乖离'],
      veto_one_word_untradable: ['一字', '流动性'],
      veto_low_liquidity: ['流动性', '成交额', '换手'],
      veto_copycat_noise: ['跟风', '杂毛'],
      veto_anomaly_redline: ['异动', '监管', '红线'],
      catalyst_rumor_pending: ['公告', '传闻', '未实证', 'rumor_pending', '催化'],
      announcement_risk_redline: ['公告', '减持', '问询', '监管', '预亏', '警示'],
    };
    const missingHighVetos = stockContradictions.items
      .filter((it) => it.severity === 'high')
      .filter((it) => {
        const hasResp = cleanContradictionResponses.some(
          (r) => r.id && r.id.toLowerCase() === it.id.toLowerCase() && r.response.length >= 4
        );
        if (hasResp) return false;
        const kws = keywordById[it.id] || [it.id.toLowerCase(), it.title.slice(0, 4).toLowerCase()];
        return !kws.some((kw) => kw && combinedJudgmentText.includes(kw));
      });
    if (missingHighVetos.length > 0) {
      warnings.push(
        `确定性技术/催化硬反证未获充分回应（${missingHighVetos.map((x) => x.title).join('；')}），请人工核查后再定稿！`
      );
    }
  }

  const isDegradedDraft = Boolean(meta?.degradedDraft || rawObj?.degradedDraft);
  return {
    summary: gatedSummary,
    form: {
      ...gatedForm,
      depthTier,
      ...(cleanContradictionResponses.length ? { contradictionResponses: cleanContradictionResponses } : {}),
      ...(isDegradedDraft ? { degradedDraft: true } : {}),
    },
    degradedDraft: isDegradedDraft,
    depthTier,
    analysisBrief,
    structureAudit,
    stockContradictions,
    warnings,
    gaps: Array.isArray(gatedGaps) ? gatedGaps : gaps,
    reconcile,
  };
}

const MAX_JUDGMENT_PROMPT_CONTEXTS = 120;
const judgmentPromptContextStore = new Map();

function registerJudgmentPromptContext({
  workspaceRoot = null,
  evidenceScope = {},
  replayActive = false,
  asOfDate = null,
  researchPacket = null,
} = {}) {
  const normRoot = normalizeWorkspaceRootPath(workspaceRoot || '');
  const evidenceVersion = computeEvidencePacketVersion(researchPacket || null, null);
  const promptContextId = `jpc_${crypto.randomBytes(12).toString('hex')}`;
  const entry = {
    promptContextId,
    workspaceRoot: normRoot,
    evidenceScope: structuredClone(evidenceScope || {}),
    replayActive: Boolean(replayActive),
    asOfDate: asOfDate ?? null,
    evidenceVersion,
    createdAt: new Date().toISOString(),
  };
  judgmentPromptContextStore.set(promptContextId, entry);
  while (judgmentPromptContextStore.size > MAX_JUDGMENT_PROMPT_CONTEXTS) {
    const oldest = judgmentPromptContextStore.keys().next().value;
    if (!oldest) break;
    judgmentPromptContextStore.delete(oldest);
  }
  return {
    promptContextId,
    evidenceVersion,
    replayActive: entry.replayActive,
    asOfDate: entry.asOfDate,
    createdAt: entry.createdAt,
  };
}

function resolveJudgmentPromptContext(promptContextId, { workspaceRoot = null, researchPacket = null, replayOptions = {} } = {}) {
  const cleanId = String(promptContextId || '').trim();
  const entry = cleanId ? judgmentPromptContextStore.get(cleanId) : null;
  if (!entry) {
    return {
      ok: true,
      stale: true,
      entry: null,
      warning: '提示词复制上下文已过期或服务已重启，已按当前最新快照与工作区完成对账。',
    };
  }
  const reqRoot = normalizeWorkspaceRootPath(workspaceRoot || '');
  if (entry.workspaceRoot && reqRoot && entry.workspaceRoot !== reqRoot) {
    return {
      ok: true,
      stale: true,
      entry: null,
      warning: '当前工作区与复制提示词时不同，已按当前工作区与快照完成卡片与口径对账。',
    };
  }
  const actualEvidenceVersion = computeEvidencePacketVersion(researchPacket || null, null);
  const reqReplay = resolvePacketReplayCutoff(replayOptions || {}, researchPacket || null);
  const replayChanged =
    Boolean(reqReplay.replay) !== Boolean(entry.replayActive) ||
    (entry.replayActive && String(reqReplay.asOfDate || '') !== String(entry.asOfDate || ''));
  if (actualEvidenceVersion !== entry.evidenceVersion || replayChanged) {
    return {
      ok: true,
      stale: true,
      entry: null,
      warning: '提示词复制后资料包已有更新，已按当前最新快照完成对账。',
    };
  }
  return { ok: true, stale: false, entry };
}

function parseManualJudgmentJsonDraft(
  rawText,
  workspace,
  meta = {},
  researchPacket = null,
  replayOptions = {},
  sourceText = '',
  opts = {}
) {
  const parsed = parseJsonFromModelOutput(rawText || '');
  const promptContextId = opts && opts.promptContextId ? String(opts.promptContextId).trim() : '';
  let fallbackWarning = null;
  if (promptContextId) {
    const resolvedCtx = resolveJudgmentPromptContext(promptContextId, {
      workspaceRoot: opts.workspaceRoot || null,
      researchPacket: researchPacket || null,
      replayOptions: replayOptions || {},
    });
    if (resolvedCtx.entry && !resolvedCtx.stale) {
      const lockedScope = resolvedCtx.entry.evidenceScope || {};
      const lockedReplay = Boolean(lockedScope.replayActive);
      const lockedAsOf = lockedScope.asOfDate || null;
      const lockedCutoff = lockedAsOf ? parseIntelCutoff(lockedAsOf) : null;
      const effectivePacket = lockedReplay
        ? (lockedCutoff ? filterResearchPacketAsOf(researchPacket, lockedAsOf) : null)
        : researchPacket;
      return sanitizeJudgmentDraft(parsed, workspace, meta || {}, effectivePacket, lockedScope);
    }
    fallbackWarning = resolvedCtx.warning || null;
  }
  const derived = deriveJudgmentEvidenceScope(
    workspace,
    meta || {},
    researchPacket || null,
    replayOptions || {},
    sourceText || ''
  );
  const sanitized = sanitizeJudgmentDraft(
    parsed,
    workspace,
    meta || {},
    derived.effectivePacket,
    workspace.kbMode === 'v2' ? { ...derived.evidenceScope, manifest: [], visibleMethodIds: [], visibleCognitionIds: [] }
      : derived.evidenceScope
  );
  if (fallbackWarning) {
    const nextWarnings = Array.isArray(sanitized.warnings) ? [...sanitized.warnings] : [];
    if (!nextWarnings.includes(fallbackWarning)) nextWarnings.unshift(fallbackWarning);
    return { ...sanitized, warnings: nextWarnings, promptContextFallback: true };
  }
  return sanitized;
}

/**
 * P2-1：投委会多空对抗辩论模式（源自 TradingAgents / ai-hedge-fund）
 * 阶段 1：并发运行「多头研究员」与「空头质疑员」，强制极致立场交锋；
 * 阶段 2：「风控主理人」拿到双方论据与原始数据包，无谄媚终审定稿。
 */
async function collectPureReadMarketContext() {
  try {
    const { fetchEtfFlowDashboard } = require('./etf-flow-engine.cjs');
    const { fetchProfitEffectMatrix } = require('./profit-effect-engine.cjs');
    const [etfRes, peRes] = await Promise.allSettled([
      fetchEtfFlowDashboard({ forceRefresh: false }),
      fetchProfitEffectMatrix({ forceRefresh: false }),
    ]);
    // 严格在请求完成后记录接收时间 ingestedAt，并校验显式合法非未来交易日与 observedAt <= ingestedAt
    const ingestedAt = new Date().toISOString();
    const ingestedMs = Date.parse(ingestedAt);
    const todayDateStr = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date(ingestedMs));
    const isValidNonFutureTradeDate = (dStr) => {
      const m = String(dStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
      if (!m) return false;
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const day = Number(m[3]);
      const dt = new Date(Date.UTC(y, mo - 1, day));
      if (Number.isNaN(dt.getTime()) || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== day) return false;
      return `${m[1]}-${m[2]}-${m[3]}` <= todayDateStr;
    };
    const rawEtf = etfRes.status === 'fulfilled' && etfRes.value?.ok ? etfRes.value : null;
    const etfObservedMs = rawEtf?.fetchedAt ? Date.parse(rawEtf.fetchedAt) : Number.NaN;
    const etfValid = Boolean(
      rawEtf &&
        rawEtf.dataStatus !== 'degraded' &&
        (rawEtf.core20CoveredCount || 0) > 0 &&
        isValidNonFutureTradeDate(rawEtf.tradeDate) &&
        Number.isFinite(etfObservedMs) &&
        etfObservedMs <= ingestedMs
    );
    const peRaw = peRes.status === 'fulfilled' && peRes.value?.ok ? peRes.value : null;
    const peObservedMs = peRaw?.fetchedAt ? Date.parse(peRaw.fetchedAt) : Number.NaN;
    const pe = Boolean(peRaw && isValidNonFutureTradeDate(peRaw.tradeDate) && Number.isFinite(peObservedMs) && peObservedMs <= ingestedMs)
      ? peRaw
      : null;
    if (!etfValid && !pe) return null;
    const covered = rawEtf?.core20CoveredCount ?? 0;
    return {
      scope: 'market_wide_background_only',
      etfFlow: etfValid
        ? {
            tradeDate: rawEtf.tradeDate,
            observedAt: rawEtf.fetchedAt,
            ingestedAt,
            dataStatus: rawEtf.dataStatus,
            universeVersion: rawEtf.universeVersion || 'core20-v2+top160-active',
            coverage: `${covered}/20`,
            core20CoveredCount: covered,
            core20TotalAmtYi: rawEtf.core20TotalAmtYi,
            pacingRatioVs20d: rawEtf.intraday?.pacingRatioVs20d ?? null,
            broadSupportLabel: rawEtf.broadSupportSignal?.label || null,
            hasConfirmedPrimary: (rawEtf.categorySummary || []).some((c) => c && c.officialConfirmedYi != null),
            quality: {
              basis: 'secondary_market_estimate',
              freshness: rawEtf.dataStatus || 'delayed',
              completeness: covered >= 20 ? 'complete' : covered >= 8 ? 'partial' : 'insufficient',
            },
            disclosure: rawEtf.disclosureBanner,
          }
        : null,
      profitEffect: pe
        ? {
            observedAt: pe.fetchedAt,
            ingestedAt,
            dataStatus: pe.dataStatus,
            championLabel: pe.championLabel,
            verdictText: pe.verdictText,
          }
        : null,
    };
  } catch {
    return null;
  }
}

async function runInvestmentCommitteeDebate({
  workspace,
  sourceText,
  meta = {},
  effectivePacket = null,
  replayOptions = {},
  marketContext = null,
  userMemoryContext = null,
  enableWebResearch = false,
  providerOverride,
  modelOverride,
  roleProviders = null,
  allowDegradedDraft = false,
  today,
  precomputedQualityGate = null,
  invokeModelFn = null,
}) {
  const started = Date.now();
  const explicitAllow = parseStrictAllowDegradedDraft(allowDegradedDraft, { throwOnInvalid: true });
  const metaAllow = parseStrictAllowDegradedDraft(meta?.allowDegradedDraft, { throwOnInvalid: true });
  const effectiveAllowDegraded = explicitAllow || metaAllow;

  // 1. 强校验分角色异构路由配置（未知角色名立即抛错，同 provider+model 复用配置）
  const resolvedRoles = resolveCommitteeRoleProviders(roleProviders, providerOverride, modelOverride);

  const {replay, asOfDate, cutoff} = resolvePacketReplayCutoff(replayOptions, effectivePacket);
  if (replay) effectivePacket = cutoff ? filterResearchPacketAsOf(effectivePacket, asOfDate) : null;
  // 2. 投委会前置质量门控（D/F 默认硬阻断，实测 LLM 调用次数严格 === 0）
  const qualityGate =
    precomputedQualityGate ||
    evaluatePacketQualityGate(effectivePacket, {
      allowDegradedDraft: effectiveAllowDegraded,
      replayActive:replay, asOfDate, today,
    });

  if (qualityGate.blocked) {
    return {
      ok: false,
      blocked: true,
      code: 'PACKET_QUALITY_GATE_BLOCKED',
      error: qualityGate.warningBanner || `数据包质量评级为 ${qualityGate.grade}，已阻断投委会辩论（LLM 调用 0 次）`,
      qualityGate,
      degradedDraft: false,
      llmCallCount: 0,
      roleRouting: resolvedRoles.summary,
      modelRes: null,
      sanitized: null,
      kbContextMeta: null,
      debateTranscript: {
        enabled: true,
        blocked: true,
        totalLatencyMs: Date.now() - started,
        llmCallCount: 0,
        qualityGate,
        roleRouting: resolvedRoles.summary,
        bullBrief: null,
        bearBrief: null,
        chiefArbitration: null,
      },
    };
  }

  const invoke = typeof invokeModelFn === 'function' ? invokeModelFn : aiProvider.invokeModel;
  let llmCallCount = 0;
  const invokeRole = async (roleKey, params) => {
    const roleSpec = resolvedRoles.roles[roleKey];
    llmCallCount += 1;
    return invoke({
      ...params,
      disableWebSearch: replay,
      providerOverride: roleSpec.provider,
      modelOverride: roleSpec.model,
      providerConfigOverride: roleSpec.config.providerConfigOverride,
      role: roleKey,
      roleConfigRef: roleSpec.config,
    });
  };

  const basePrompts = buildJudgmentPrompt(workspace, sourceText, meta, effectivePacket, marketContext, userMemoryContext, {replayActive:replay, asOfDate});
  const stockContradictions =
    basePrompts.stockContradictions || resolveStockContradictionsSafe(effectivePacket, meta, replay, asOfDate);
  const qualityGateBannerPrompt =
    qualityGate.warningBanner
      ? `\n\n=== 0. 数据包前置质量门控提示（评级 ${qualityGate.grade} / ${qualityGate.score}分） ===\n${qualityGate.warningBanner}\n缺失域：${(qualityGate.missingDomains || []).join('、') || '无'}\n请在论断中如实标注所有缺失项为“待核”，严禁编造缺失数据！`
      : '';
  // 共享不可变前缀（三角色严格共用同一 systemPrompt 与同一 sharedDebatePrefix，仅尾部角色任务不同，最大化云端 KV 前缀缓存共享）
  const sharedSystemPrompt = basePrompts.systemPrompt;
  const sharedDebatePrefix = `${basePrompts.sharedEvidencePrefix || basePrompts.userPrompt}${qualityGateBannerPrompt}`;
  const bearVetoBlock =
    stockContradictions.count > 0
      ? `\n\n=== 确定性技术/催化硬反证（空头必攻清单，须逐条写入 killSwitches / crowdingRisks） ===\n${stockContradictions.promptBlock}\n请逐条质询多头叙事如何面对以上硬反证，不可遗漏！`
      : '';

  const complianceLine = '【合规去荐股化红线】仅做基于公开数据的客观多空逻辑推演与风险对照研究，严禁输出任何具体买入/卖出指令、具体目标价、仓位占比指令或收益承诺。';

  const bullTail = `\n\n=== 8. 当前角色任务：投委会【多头视角研究员】 ===
你的职责是：在严格尊重上方 A/B 级硬数据（禁止编造）的前提下，客观梳理该标的潜在的积极产业逻辑、景气边际变化、相对估值特征与催化观测点。${complianceLine}
请忽略标准研判 Schema，严格仅输出如下 JSON 对象：
${compactJson({
  thesis: '核心看多观察主线',
  catalysts: ['催化观测点1', '观测点2', '观测点3'],
  keyNumbers: ['硬数据支撑1', '硬数据支撑2'],
  cardRefs: ['方法论或认知卡3位编号'],
  upsideScenario: '乐观情景假设与关键验证指标（非目标价或收益承诺）',
})}`;

  const bearTail = `\n\n=== 8. 当前角色任务：投委会【空头风险质疑员 / 魔鬼代言人】 ===
你的职责是：专门梳理该标的潜在的证伪点、估值透支风险、毛利率/周期拐点、限售解禁/减持/监管关注红线、海外映射背离、拥挤交易风险以及系统检出的确定性技术/催化一票否决硬反证，拆穿单边乐观叙事漏洞。严禁编造数据。${complianceLine}${bearVetoBlock}
请忽略标准研判 Schema，严格仅输出如下 JSON 对象：
${compactJson({
  thesis: '核心质疑主线',
  killSwitches: ['关键证伪风险1', '风险2', '风险3'],
  crowdingRisks: ['估值/拥挤/监管/技术否决风险点1', '风险点2'],
  cardRefs: ['方法论3位卡号'],
  downsideScenario: '悲观情景假设与风险边界观察指标',
})}`;

  const [bullRes, bearRes] = await Promise.all([
    invokeRole('bull', {
      systemPrompt: sharedSystemPrompt,
      userPrompt: `${sharedDebatePrefix}${bullTail}`,
      expectJson: true,
      enableWebSearch: Boolean(enableWebResearch && !replay),
      timeoutMs: 180000,
    }),
    invokeRole('bear', {
      systemPrompt: sharedSystemPrompt,
      userPrompt: `${sharedDebatePrefix}${bearTail}`,
      expectJson: true,
      enableWebSearch: false,
      timeoutMs: 180000,
    }),
  ]);

  let bullBrief = {};
  let bearBrief = {};
  try {
    bullBrief = parseJsonFromModelOutput(bullRes.rawText);
  } catch (err) {
    if (err?.code === 'LLM_OUTPUT_TRUNCATED' || err?.code === 'CLI_AUTH_EXPIRED') throw err;
    bullBrief = { thesis: String(bullRes.rawText || '').slice(0, 600), catalysts: [] };
  }
  try {
    bearBrief = parseJsonFromModelOutput(bearRes.rawText);
  } catch (err) {
    if (err?.code === 'LLM_OUTPUT_TRUNCATED' || err?.code === 'CLI_AUTH_EXPIRED') throw err;
    bearBrief = { thesis: String(bearRes.rawText || '').slice(0, 600), killSwitches: [] };
  }

  const chiefVetoSection =
    stockContradictions.count > 0
      ? `\n\n=== 9.5 确定性技术/催化硬反证清单（终审官必须逐条正面回应，严禁静默绕过） ===\n${stockContradictions.promptBlock}`
      : '';

  const chiefTail = `\n\n${basePrompts.schemaBlock || ''}

=== 9. 当前角色任务：投委会【风控终审官】（多空对抗辩论实录，严禁和稀泥） ===
【多头研究员核心陈述】：
${compactJson(bullBrief)}

【空头质疑员核心反驳】：
${compactJson(bearBrief)}${chiefVetoSection}

【终审官要求】：
1. 逐条审视多空双方最尖锐的分歧，明确裁决「当下谁的证据链更硬」；
2. 严禁迎合多头给虚高评分，若空头指出的监管红线/业绩证伪/破位滞涨成立，必须在 tradingStructure 给出硬证伪边界与防守约束；若仅存在 MA5 正乖离偏高或短期超买但主升趋势与量价结构未破坏，须按双轨原则严格区分「已有持仓沿 MA5/前低/2N 移动防守观察」与「新开仓严控追高、等待回踩」，避免混淆持仓与追高；
3. ${stockContradictions.count > 0 ? '必须逐条正面回应第 9.5 节列出的全部确定性技术/催化硬反证（在 bearArgs / tradingStructure / conclusion 落地并附带 "contradictionResponses": [{"id":"...","topic":"...","response":"...","actionImpact":"..."}]），严禁忽略；' : '若发现额外数据矛盾或催化未实证点，须在 bearArgs 与 gaps 中如实点明；'}
4. 按第 8 节 Schema 输出完整 JSON，并可额外附带 "chiefArbitration": "一句话裁决多空胜负与关键胜负手"。`;

  const chiefRes = await invokeRole('chief', {
    systemPrompt: sharedSystemPrompt,
    userPrompt: `${sharedDebatePrefix}${chiefTail}`,
    expectJson: true,
    enableWebSearch: false,
    timeoutMs: 240000,
  });

  const parsed = parseJsonFromModelOutput(chiefRes.rawText);
  const sanitized = sanitizeJudgmentDraft(
    parsed,
    workspace,
    { ...meta, marketContext, degradedDraft: qualityGate.degradedDraft },
    effectivePacket,
    basePrompts.evidenceScope
  );
  if (qualityGate.warningBanner) {
    sanitized.warnings.unshift(qualityGate.warningBanner);
  }
  const rawArb = String(parsed.chiefArbitration || sanitized.summary || '').trim();
  const targetCodeD = String(effectivePacket?.target?.code || meta?.stockCode || '').trim();
  const targetNameD = String(effectivePacket?.target?.name || sanitized?.form?.target || '').trim();
  const isEtfTargetD = Boolean(/ETF/i.test(targetNameD) || /^(?:51|56|58|159)\d{3,4}$/.test(targetCodeD));
  const reviewDateD = effectivePacket?.snapshot?.tradeDate || marketContext?.etfFlow?.tradeDate || null;
  const debateAudit = auditEtfClaimsInDraft(
    {
      chiefArbitration: rawArb,
      bullThesis: String(bullBrief?.thesis || ''),
      bearThesis: String(bearBrief?.thesis || ''),
      bullUpsideScenario: String(bullBrief?.upsideScenario || ''),
      bearDownsideScenario: String(bearBrief?.downsideScenario || ''),
      bullCatalysts: Array.isArray(bullBrief?.catalysts) ? bullBrief.catalysts : [],
      bullKeyNumbers: Array.isArray(bullBrief?.keyNumbers) ? bullBrief.keyNumbers : [],
      bearKillSwitches: Array.isArray(bearBrief?.killSwitches) ? bearBrief.killSwitches : [],
      bearCrowdingRisks: Array.isArray(bearBrief?.crowdingRisks) ? bearBrief.crowdingRisks : [],
    },
    marketContext?.etfFlow || null,
    { scope: 'judgment', reviewDate: reviewDateD, isEtfTarget: isEtfTargetD }
  );
  if (debateAudit.warnings.length > 0) {
    sanitized.warnings.push(...debateAudit.warnings);
    if (sanitized.reconcile) {
      sanitized.reconcile.items.push(...debateAudit.items);
      sanitized.reconcile.checkedCount = sanitized.reconcile.items.length;
      sanitized.reconcile.driftCount = sanitized.reconcile.items.filter((i) => i.status === 'drift').length;
    }
  }
  const gatedBullBrief = bullBrief
    ? {
        ...bullBrief,
        thesis: debateAudit.form.bullThesis ?? bullBrief.thesis,
        upsideScenario: debateAudit.form.bullUpsideScenario ?? bullBrief.upsideScenario,
        catalysts: debateAudit.form.bullCatalysts ?? bullBrief.catalysts,
        keyNumbers: debateAudit.form.bullKeyNumbers ?? bullBrief.keyNumbers,
      }
    : bullBrief;
  const gatedBearBrief = bearBrief
    ? {
        ...bearBrief,
        thesis: debateAudit.form.bearThesis ?? bearBrief.thesis,
        downsideScenario: debateAudit.form.bearDownsideScenario ?? bearBrief.downsideScenario,
        killSwitches: debateAudit.form.bearKillSwitches ?? bearBrief.killSwitches,
        crowdingRisks: debateAudit.form.bearCrowdingRisks ?? bearBrief.crowdingRisks,
      }
    : bearBrief;

  const roleAudit = {
    bull: { provider: bullRes.provider, model: bullRes.model, reused: resolvedRoles.roles.bull.reused },
    bear: { provider: bearRes.provider, model: bearRes.model, reused: resolvedRoles.roles.bear.reused },
    chief: { provider: chiefRes.provider, model: chiefRes.model, reused: resolvedRoles.roles.chief.reused },
    endpointCount: resolvedRoles.endpointCount,
    reusedCount: resolvedRoles.reusedCount,
    isHeterogeneous: resolvedRoles.isHeterogeneous,
  };

  return {
    ok: true,
    blocked: false,
    qualityGate,
    degradedDraft: Boolean(qualityGate.degradedDraft),
    llmCallCount,
    roleRouting: roleAudit,
    modelRes: chiefRes,
    sanitized,
    kbContextMeta: basePrompts.kbContextMeta || null,
    debateTranscript: {
      enabled: true,
      blocked: false,
      totalLatencyMs: Date.now() - started,
      llmCallCount,
      qualityGate,
      degradedDraft: Boolean(qualityGate.degradedDraft),
      roleRouting: roleAudit,
      stockContradictions,
      bullBrief: gatedBullBrief,
      bearBrief: gatedBearBrief,
      chiefArbitration: debateAudit.form.chiefArbitration,
    },
  };
}

async function runAiJudgmentDraft({
  workspace,
  sourceText,
  meta = {},
  researchPacket = null,
  replayOptions = {},
  enableWebResearch = true,
  debateMode = false,
  providerOverride,
  modelOverride,
  roleProviders = null,
  allowDegradedDraft = false,
  workspaceRoot = null,
  evidenceStorePath = null,
  today,
  invokeModelFn = null,
}) {
  // 任务启动瞬间同步锁定工作区归属与证据持久化路径，贯穿整个异步链路（绝不在 await 后重读动态 PATHS.projectRoot）
  const pinnedWorkspaceRoot = String(
    workspaceRoot || meta?.workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot || ''
  ).trim();
  const pinnedEvidenceStorePath =
    evidenceStorePath || (pinnedWorkspaceRoot ? resolveEvidencePacketStorePath(pinnedWorkspaceRoot) : null);

  const text = String(sourceText || '').trim();
  const queryStr = String(meta.stockCode || meta.targetHint || '').trim();
  const explicitAllow = parseStrictAllowDegradedDraft(allowDegradedDraft, { throwOnInvalid: true });
  const metaAllow = parseStrictAllowDegradedDraft(meta?.allowDegradedDraft, { throwOnInvalid: true });
  const effectiveAllowDegraded = explicitAllow || metaAllow;

  if (text.length < 15 && !queryStr) {
    throw new Error('请输入标的名称/6位代码（支持自动联网搜集资料），或上传/粘贴至少 15 字的研判材料。');
  }

  // 若传入 roleProviders，先校验角色名合法性（杜绝静默忽略非法角色）
  if (roleProviders !== null && roleProviders !== undefined) {
    resolveCommitteeRoleProviders(roleProviders, providerOverride, modelOverride);
  }

  // 严格遵守 enableWebResearch 开关：关闭联网研究时绝不私自发起 ETF/全市场网络请求
  const {replay, asOfDate} = resolvePacketReplayCutoff(replayOptions, researchPacket);
  const observation = {replayActive:replay, asOfDate};
  const collectLive = enableWebResearch && !replay;
  const [packetOut, marketContext, userMemoryContext, companyAnnualUnified] = await Promise.all([
    resolveJudgmentResearchPacket(researchPacket, queryStr, enableWebResearch, replayOptions),
    collectLive ? collectPureReadMarketContext() : null,
    compileAgentMemoryContext({
      agent: 'judgment',
      query: [queryStr, text.slice(0, 300)].filter(Boolean).join(' '),
      charBudget: 1000,
      workspace,
      ...observation,
    }).catch(require('./memory/index.cjs').handleMemoryFailure),
    collectLive && queryStr ? fetchCachedCompanyAnnualForJudgment(queryStr) : null,
  ]);
  const effectivePacket = packetOut && companyAnnualUnified && !packetOut.companyAnnualUnified
    ? {...packetOut, companyAnnualUnified} : packetOut;

  // 研判主入口前置质量门控（D/F 默认硬阻断且实测 LLM 调用数 === 0）
  const qualityGate = evaluatePacketQualityGate(effectivePacket, {
    allowDegradedDraft: effectiveAllowDegraded,
    ...observation, today,
  });
  if (qualityGate.blocked) {
    return {
      ok: false,
      blocked: true,
      code: 'PACKET_QUALITY_GATE_BLOCKED',
      error: qualityGate.warningBanner || `数据包质量评级为 ${qualityGate.grade}，已触发前置质量门控硬阻断（LLM 调用 0 次）`,
      qualityGate,
      degradedDraft: false,
      llmCallCount: 0,
      summary: '',
      form: null,
      depthTier: normalizeDepthTier(meta.depthTier),
      analysisBrief: null,
      structureAudit: null,
      warnings: [qualityGate.warningBanner, ...qualityGate.reasons].filter(Boolean),
      gaps: qualityGate.missingDomains,
      reconcile: null,
      debateTranscript: debateMode
        ? {
            enabled: true,
            blocked: true,
            totalLatencyMs: 0,
            llmCallCount: 0,
            qualityGate,
            bullBrief: null,
            bearBrief: null,
            chiefArbitration: null,
          }
        : null,
      stockSnapshot: effectivePacket?.snapshot || null,
      researchPacket: effectivePacket || null,
      auditTrail: {
        provider: providerOverride || null,
        model: modelOverride || null,
        latencyMs: 0,
        llmCallCount: 0,
        blocked: true,
        qualityGateGrade: qualityGate.grade,
        qualityGateScore: qualityGate.score,
        degradedDraft: false,
        depthTier: normalizeDepthTier(meta.depthTier),
        debateMode: Boolean(debateMode),
        kbContext: null,
        sourceChars: text.length,
        webGrounded: Boolean(effectivePacket?.ok),
        webCounts: effectivePacket?.counts || null,
        groundedStock: effectivePacket?.target?.resolved
          ? `${effectivePacket.target.name} (${effectivePacket.target.secuCode}) @ ${effectivePacket.snapshot?.tradeDate || todayISO()}`
          : null,
        groundingSources: [],
        warnings: [qualityGate.warningBanner, ...qualityGate.reasons].filter(Boolean),
      },
    };
  }

  let modelRes;
  let sanitized;
  let debateTranscript = null;
  let kbContextMeta = null;
  let llmCallCount = 0;
  let roleRouting = null;

  if (debateMode) {
    const ic = await runInvestmentCommitteeDebate({
      workspace,
      sourceText: text,
      meta,
      effectivePacket,
      marketContext,
      userMemoryContext,
      replayOptions: observation,
      enableWebResearch,
      providerOverride,
      modelOverride,
      roleProviders,
      allowDegradedDraft: effectiveAllowDegraded,
      today,
      precomputedQualityGate: qualityGate,
      invokeModelFn,
    });
    if (ic.blocked) {
      return {
        ok: false,
        blocked: true,
        code: ic.code || 'PACKET_QUALITY_GATE_BLOCKED',
        error: ic.error,
        qualityGate: ic.qualityGate,
        degradedDraft: false,
        llmCallCount: 0,
        summary: '',
        form: null,
        depthTier: normalizeDepthTier(meta.depthTier),
        analysisBrief: null,
        structureAudit: null,
        warnings: [ic.qualityGate?.warningBanner, ...(ic.qualityGate?.reasons || [])].filter(Boolean),
        gaps: ic.qualityGate?.missingDomains || [],
        reconcile: null,
        debateTranscript: ic.debateTranscript,
        stockSnapshot: effectivePacket?.snapshot || null,
        researchPacket: effectivePacket || null,
        auditTrail: {
          provider: providerOverride || null,
          model: modelOverride || null,
          latencyMs: 0,
          llmCallCount: 0,
          blocked: true,
          qualityGateGrade: ic.qualityGate?.grade || null,
          qualityGateScore: ic.qualityGate?.score ?? null,
          degradedDraft: false,
          depthTier: normalizeDepthTier(meta.depthTier),
          debateMode: true,
        },
      };
    }
    modelRes = ic.modelRes;
    sanitized = ic.sanitized;
    debateTranscript = ic.debateTranscript;
    kbContextMeta = ic.kbContextMeta || null;
    llmCallCount = ic.llmCallCount;
    roleRouting = ic.roleRouting || null;
  } else {
    const invoke = typeof invokeModelFn === 'function' ? invokeModelFn : aiProvider.invokeModel;
    const built = buildJudgmentPrompt(workspace, text, meta, effectivePacket, marketContext, userMemoryContext, observation);
    kbContextMeta = built.kbContextMeta || null;
    const userPromptWithGate = qualityGate.warningBanner
      ? `${built.userPrompt}\n\n=== 0. 数据包前置质量门控提示（评级 ${qualityGate.grade} / ${qualityGate.score}分） ===\n${qualityGate.warningBanner}\n缺失域：${(qualityGate.missingDomains || []).join('、') || '无'}`
      : built.userPrompt;
    llmCallCount += 1;
    modelRes = await invoke({
      providerOverride,
      modelOverride,
      systemPrompt: built.systemPrompt,
      userPrompt: userPromptWithGate,
      expectJson: true,
      enableWebSearch: Boolean(collectLive),
      disableWebSearch: replay,
      timeoutMs: 240000,
    });
    const parsed = parseJsonFromModelOutput(modelRes.rawText);
    sanitized = sanitizeJudgmentDraft(
      parsed,
      workspace,
      { ...meta, marketContext, degradedDraft: qualityGate.degradedDraft },
      effectivePacket,
      built.evidenceScope
    );
    if (qualityGate.warningBanner) {
      sanitized.warnings.unshift(qualityGate.warningBanner);
    }
  }

  const registeredEvidence = registerJudgmentEvidencePacket(effectivePacket, {
    workspaceRoot: pinnedWorkspaceRoot,
    evidenceStorePath: pinnedEvidenceStorePath,
  });
  const researchPacketRef = registeredEvidence
    ? {
        evidencePacketId: registeredEvidence.evidencePacketId,
        evidenceVersion: registeredEvidence.evidenceVersion,
        workspaceRoot: registeredEvidence.workspaceRoot,
      }
    : null;
  const enrichedForm =
    sanitized?.form && typeof sanitized.form === 'object'
      ? {
          ...sanitized.form,
          ...(registeredEvidence
            ? {
                evidencePacketId: registeredEvidence.evidencePacketId,
                evidenceVersion: registeredEvidence.evidenceVersion,
                researchPacketRef,
              }
            : {}),
        }
      : sanitized?.form;

  return {
    ok: true,
    blocked: false,
    qualityGate,
    degradedDraft: Boolean(qualityGate.degradedDraft),
    llmCallCount,
    ...(roleRouting ? { roleRouting } : {}),
    ...(registeredEvidence
      ? {
          evidencePacketId: registeredEvidence.evidencePacketId,
          evidenceVersion: registeredEvidence.evidenceVersion,
          researchPacketRef,
        }
      : {}),
    summary: sanitized.summary,
    form: enrichedForm,
    depthTier: sanitized.depthTier,
    analysisBrief: sanitized.analysisBrief,
    structureAudit: sanitized.structureAudit,
    warnings: sanitized.warnings,
    gaps: sanitized.gaps,
    reconcile: sanitized.reconcile,
    debateTranscript,
    stockSnapshot: effectivePacket?.snapshot || null,
    researchPacket: effectivePacket || null,
    auditTrail: {
      provider: modelRes.provider,
      model: modelRes.model,
      latencyMs: modelRes.latencyMs,
      llmCallCount,
      blocked: false,
      qualityGateGrade: qualityGate.grade,
      qualityGateScore: qualityGate.score,
      degradedDraft: Boolean(qualityGate.degradedDraft),
      ...(roleRouting ? { roleRouting } : {}),
      depthTier: sanitized.depthTier,
      debateMode: Boolean(debateMode),
      kbContext: kbContextMeta,
      sourceChars: text.length,
      webGrounded: Boolean(effectivePacket?.ok),
      webCounts: effectivePacket?.counts || null,
      groundedStock: effectivePacket?.target?.resolved
        ? `${effectivePacket.target.name} (${effectivePacket.target.secuCode}) @ ${effectivePacket.snapshot?.tradeDate || todayISO()}`
        : null,
      groundingSources: (modelRes.groundingChunks || [])
        .map((c) => c?.web)
        .filter(Boolean)
        .map((w) => ({ title: w.title, uri: w.uri })),
      warnings: sanitized.warnings,
    },
  };
}

module.exports = {
  JUDGMENT_DIMENSIONS,
  ALLOWED_COMMITTEE_ROLES,
  normalizeJudgmentDimension,
  resolveCommitteeRoleProviders,
  fetchCachedCompanyAnnualForJudgment,
  deriveJudgmentEvidenceScope,
  registerJudgmentPromptContext,
  resolveJudgmentPromptContext,
  buildJudgmentPrompt,
  resolveJudgmentResearchPacket,
  sanitizeJudgmentDraft,
  parseManualJudgmentJsonDraft,
  runInvestmentCommitteeDebate,
  runAiJudgmentDraft,
};
