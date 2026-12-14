'use strict';

/**
 * 三库投研工作台 · 协议洁净 MCP 服务端内核（JSON-RPC 2.0）
 *
 * 精确暴露 11 个基础工具 + 1 个可选草稿工具（默认关闭）：
 * - read:kb       : srw_search_kb, srw_get_card, srw_list_anchors, srw_get_daily_review
 * - read:market   : srw_get_quote_kline, srw_get_market_temperature
 * - read:research : srw_get_company_research, srw_query_investor_qa
 * - run:backtest  : srw_list_backtests, srw_run_backtest, srw_get_backtest_evidence
 * - propose:draft : srw_submit_draft_proposal（默认关闭，仅显式开启后暴露，且只入待审草稿收件箱）
 *
 * 硬红线：
 * - 不启 HTTP 服务、不启盯盘/定时任务、不向 stdout 输出任何诊断日志；
 * - 逐次 tools/call 实时复核审批状态、实时撤销、权益、工作空间隔离与 Scope（零正向缓存）；
 * - 所有只读工具零建目录、零建文件。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const {
  detectKbMode,
  hasThreeLibraries,
  resolveStateSubDirNoCreate,
  encodePortableWorkspacePath,
} = require('./app-paths.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { extractMergedReplaySignals } = require('./replay-signals.cjs');
const {
  loadSavedQuantConfigReadOnly,
  resolveIntelDataDirReadOnly,
} = require('./phase3-intel-bridge.cjs');
const {
  openApiError,
  assertRestoreRecoveryCleanForStateDir,
  isDraftProposalEnabled,
  resolveWorkspaceContextReadOnly,
  assertWorkspaceHeaderOrTargetMatches,
  extractBacktestArchiveOwnership,
  isBacktestArchiveOwnedByWorkspace,
  assertBacktestArchiveWorkspaceOwnership,
  bindBacktestSpecWorkspace,
  writeBacktestWorkspaceOwnerMarker,
  createBacktestQuotaGuard,
  authorizeScopedAccess,
  submitPendingDraftProposal,
} = require('./open-api-auth.cjs');

const execFileAsync = promisify(execFile);

const MCP_PROTOCOL_VERSION = '2025-03-26';
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const SAFE_RUN_ID_RE = /^[a-zA-Z0-9_-]+$/;
const VALID_YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function isValidCalendarYmd(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!VALID_YMD_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function validatedToolReplaySignals(args) {
  const signals = extractMergedReplaySignals(null, null, args);
  if (signals.replaySignalInvalid) throw openApiError(400, 'INVALID_REPLAY_SIGNAL', '回放标记无效');
  if (signals.replaySignalConflict) throw openApiError(400, 'REPLAY_SIGNAL_CONFLICT', '回放标记相互冲突');
  return signals;
}

function resolveMarketToolReplayArgs(args = {}) {
  const {replayActive} = validatedToolReplaySignals(args);
  const candidates = [args.asOfDate, args.replayAsOfDate]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .map((v) => String(v).trim());
  for (const val of candidates) {
    if (!isValidCalendarYmd(val)) {
      throw openApiError(400, 'INVALID_ASOF_DATE', 'asOfDate 须为有效 YYYY-MM-DD 格式');
    }
  }
  const uniqueDates = [...new Set(candidates)];
  if (uniqueDates.length > 1) {
    throw openApiError(
      400,
      'ASOF_DATE_CONFLICT',
      `回放截点冲突：asOfDate 与 replayAsOfDate 不一致（${uniqueDates.join(' vs ')}）`
    );
  }
  const asOfDate = uniqueDates[0] || null;
  if (replayActive && !asOfDate) {
    throw openApiError(400, 'REPLAY_ASOF_REQUIRED', '历史回溯模式下必须提供有效截面日期 asOfDate');
  }
  return { asOfDate, replayActive };
}

// ============================================================================
// 精确 11 + 1 工具目录（与契约 6 逐名对齐）
// ============================================================================

const BASE_TOOL_DEFINITIONS = Object.freeze([
  {
    name: 'srw_search_kb',
    scope: 'read:kb',
    readOnly: true,
    description: '只读检索当前工作空间三库（方法论卡片、行业前沿认知卡与冲突矩阵）。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或短语' },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['methodology', 'cognition', 'conflict'] },
          description: '限定卡片类型，默认 ["methodology", "cognition"]',
        },
        ticker: { type: 'string', description: '可选标的过滤词' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: '返回条数上限（默认 15）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_get_card',
    scope: 'read:kb',
    readOnly: true,
    description: '按编号只读获取单张方法论卡片或认知卡详情（如 M:001 / C:001 / 001）。',
    inputSchema: {
      type: 'object',
      required: ['cardId'],
      properties: {
        cardId: { type: 'string', description: '卡片编号（如 M:001、C:001、method-001、001）' },
        kind: { type: 'string', enum: ['methodology', 'cognition'], description: '可选卡片类型消歧' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_list_anchors',
    scope: 'read:kb',
    readOnly: true,
    description: '只读列出当前工作空间观察锚及核验状态汇总。',
    inputSchema: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', description: '可选评估日期 YYYY-MM-DD' },
        status: { type: 'string', description: '可选状态过滤（如 open / due / deferred / verified_pass）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数上限（默认 50）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_get_daily_review',
    scope: 'read:kb',
    readOnly: true,
    description: '只读获取指定日期或最新的每日复盘台账正文。',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: '可选复盘日期 YYYY-MM-DD；留空返回最新复盘' },
        limit: { type: 'integer', minimum: 1, maximum: 30, description: '近期复盘目录条数（默认 5）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_get_quote_kline',
    scope: 'read:market',
    readOnly: true,
    description: '只读获取单标的 K 线行情（按标准手 volumeUnit="lot" 输出，支持 asOfDate 截断防穿越）。',
    inputSchema: {
      type: 'object',
      required: ['symbol'],
      properties: {
        symbol: { type: 'string', description: '标的代码（如 600519.SH / 00700.HK / NVDA.US）' },
        timeframe: {
          type: 'string',
          enum: ['1d', '1w', '1m', '5m', '15m', '30m', '60m'],
          description: 'K 线周期（默认 1d）',
        },
        limit: { type: 'integer', minimum: 1, maximum: 500, description: '返回根数（默认 60）' },
        asOfDate: { type: 'string', description: '可选截面日期 YYYY-MM-DD（不返回该日之后数据）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_get_market_temperature',
    scope: 'read:market',
    readOnly: true,
    description: '只读获取多指数市场温度与仓位诊断概览。',
    inputSchema: {
      type: 'object',
      properties: {
        indexCode: { type: 'string', description: '可选指数代码过滤' },
        asOfDate: { type: 'string', description: '可选历史截面日期 YYYY-MM-DD' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_get_company_research',
    scope: 'read:research',
    readOnly: true,
    description: '只读获取标的公司本地已缓存的年度财务研究摘要、完整年报或估值面板（严格只读，禁止联网刷新或写库）。',
    inputSchema: {
      type: 'object',
      required: ['query'],
      properties: {
        query: { type: 'string', description: '股票代码或公司名称（如 688981.SH / 中芯国际 / NVDA.US）' },
        view: {
          type: 'string',
          enum: ['summary', 'annual', 'valuation'],
          description: '视图类型（默认 summary）',
        },
        refresh: { type: 'boolean', description: '只读工具禁用刷新（传 true 将返回 403 READ_ONLY_REFRESH_FORBIDDEN）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_query_investor_qa',
    scope: 'read:research',
    readOnly: true,
    description: '按双时点可见时刻（first_visible_at <= cutoff）只读查询版本化互动问答，防止次日修订穿越。',
    inputSchema: {
      type: 'object',
      properties: {
        symbol: { type: 'string', description: '可选 A 股标的代码（如 600519.SH）' },
        asOfDate: { type: 'string', description: '可见截止日期或 ISO 时间戳（默认当前时刻）' },
        cutoffIso: { type: 'string', description: '可选完整 ISO 截止时间戳，多截点取最早' },
        replayActive: { type: 'boolean' },
        includeRebuilt: { type: 'boolean', description: '是否包含事后重建记录（默认 false）' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数上限（默认 50）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_list_backtests',
    scope: 'run:backtest',
    readOnly: true,
    description: '只读列出当前工作空间名下的回测归档（严格工作区隔离，屏蔽其他工作空间与未归属旧共享归档）。',
    inputSchema: {
      type: 'object',
      properties: {
        asOfDate: { type: 'string', description: '可选截面日期 YYYY-MM-DD' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数上限（默认 50）' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'srw_run_backtest',
    scope: 'run:backtest',
    readOnly: false,
    description: '在当前工作空间与配额内运行声明式规则、多因子规格，或仅按 ID 运行随应用发布的内置策略。禁止提交源码或指定 Python 模式。',
    inputSchema: {
      type: 'object',
      required: ['startDate', 'endDate'],
      anyOf: [{ required: ['strategyMode'] }, { required: ['strategyId'] }],
      properties: {
        strategyName: { type: 'string', description: '策略名称' },
        strategyMode: { type: 'string', enum: ['visual', 'quant_multi_factor'] },
        market: { type: 'string', enum: ['CN', 'HK', 'US'] },
        universeMode: { type: 'string' },
        universeId: { type: 'string' },
        symbols: { type: 'array', items: { type: 'string' } },
        startDate: { type: 'string', description: '回测起日 YYYY-MM-DD' },
        endDate: { type: 'string', description: '回测止日 YYYY-MM-DD' },
        freq: { type: 'string' },
        initialCash: { type: 'number' },
        strategyId: { type: 'string', description: '未指定策略模式时须为已审核的内置模板 ID' },
        ruleConfig: { type: 'object' },
        quantConfig: { type: 'object' },
        code: false, customCode: false, script: false, pythonCode: false,
        params: { type: 'object' },
      },
      additionalProperties: true,
    },
  },
  {
    name: 'srw_get_backtest_evidence',
    scope: 'run:backtest',
    readOnly: true,
    description: '按 runId 只读获取当前工作空间名下回测归档的指标与快照证据（跨工作区归档严格拒绝）。',
    inputSchema: {
      type: 'object',
      required: ['runId'],
      properties: {
        runId: { type: 'string', description: '回测归档 ID' },
      },
      additionalProperties: false,
    },
  },
]);

const DRAFT_TOOL_DEFINITION = Object.freeze({
  name: 'srw_submit_draft_proposal',
  scope: 'propose:draft',
  readOnly: false,
  description: '提交待审投研草稿提案至工作空间隔离收件箱（默认关闭；绝不直接修改正式三库）。',
  inputSchema: {
    type: 'object',
    required: ['title', 'content'],
    properties: {
      proposalType: {
        type: 'string',
        enum: ['methodology_card', 'cognition_card', 'judgment_note', 'daily_review_note', 'anchor_proposal'],
        description: '提案类型（默认 cognition_card）',
      },
      title: { type: 'string', description: '草稿标题' },
      content: { type: 'string', description: '草稿正文（严禁内联 base64 图片）' },
      symbol: { type: 'string', description: '可选关联标的' },
      rationale: { type: 'string', description: '可选提交理由' },
      cardRefs: { type: 'array', items: { type: 'string' } },
      evidenceRefs: { type: 'array', items: { type: 'string' } },
    },
    additionalProperties: false,
  },
});

const BASE_TOOL_NAMES = Object.freeze(BASE_TOOL_DEFINITIONS.map((t) => t.name));
const DRAFT_TOOL_NAMES = Object.freeze([DRAFT_TOOL_DEFINITION.name]);
const ALL_TOOL_NAMES = Object.freeze([...BASE_TOOL_NAMES, ...DRAFT_TOOL_NAMES]);

function getToolDefinitions({ allowDraft = false } = {}) {
  return allowDraft ? [...BASE_TOOL_DEFINITIONS, DRAFT_TOOL_DEFINITION] : [...BASE_TOOL_DEFINITIONS];
}

function getExposedMcpTools({ allowDraft = false } = {}) {
  return getToolDefinitions({ allowDraft }).map((t) => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: {
      requiredScope: t.scope,
      readOnlyHint: t.readOnly,
      destructiveHint: false,
      idempotentHint: t.readOnly,
    },
  }));
}

// ============================================================================
// 100% 纯读工作空间与数据路径辅助（绝不触发目录/文件创建）
// ============================================================================

function buildWorkspaceReadPathsForRoot(workspaceRoot) {
  const projectRoot = path.resolve(workspaceRoot);
  const currentDir = path.join(projectRoot, '现行三库');
  const reviewCandidate = path.join(projectRoot, '日度复盘工作台_2026-11-23');
  return {
    projectRoot,
    currentDir,
    kbMode: detectKbMode(projectRoot),
    kbDir: path.join(projectRoot, 'kb'),
    methodology: path.join(currentDir, '方法论卡片库.md'),
    cognition: path.join(currentDir, '行业前沿认知库.md'),
    ledger: path.join(currentDir, '研判与复盘台账.md'),
    reviewWorkbenchDir: fs.existsSync(reviewCandidate)
      ? reviewCandidate
      : path.join(projectRoot, '复盘证据工作台'),
  };
}

function loadWorkspaceReadOnlyForRoot(workspaceRoot) {
  const paths = buildWorkspaceReadPathsForRoot(workspaceRoot);
  if (!hasThreeLibraries(paths.projectRoot)) {
    return null;
  }
  const { loadWorkspace } = require('./knowledge-store.cjs');
  return loadWorkspace({
    readOnly: true,
    skipSqliteSync: true,
    context: { paths },
  });
}

function resolveQuantDataDirReadOnly(callCtx = {}) {
  return resolveIntelDataDirReadOnly({
    dataDir: callCtx?.dataDir,
    stateDir: callCtx?.stateDir || callCtx?.workspace?.stateDir,
  });
}

function resolveQuantRunsDirReadOnly(callCtx = {}) {
  if (callCtx.runsDir && String(callCtx.runsDir).trim()) {
    return path.resolve(String(callCtx.runsDir).trim());
  }
  return path.join(resolveQuantDataDirReadOnly(callCtx), 'runs');
}

function readJsonReadOnly(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath) || !fs.lstatSync(filePath).isFile()) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function toShanghaiNowIso() {
  return new Date(Date.now() + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00';
}

function resolveWorkspaceStateFileReadOnlyForTarget(fileName, workspaceRoot, stateDir) {
  const activeResolved = path.resolve(workspaceRoot);
  const activeLower = activeResolved.toLowerCase();
  const baseDir = path.resolve(stateDir);
  const subWsRoot = path.resolve(baseDir, 'workspaces');
  const relSub = path.relative(subWsRoot, activeResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(baseDir, `ws-sub-${portableHash}-${fileName}`);
    if (fs.existsSync(portablePath)) return portablePath;
    const legacyHash = crypto.createHash('sha256').update(activeLower).digest('hex').slice(0, 12);
    const legacyPath = path.join(baseDir, `ws-${legacyHash}-${fileName}`);
    if (fs.existsSync(legacyPath)) return legacyPath;
    return portablePath;
  }
  if (encodePortableWorkspacePath(activeResolved) === '__PORTABLE_DATA__') {
    return path.join(baseDir, fileName);
  }
  const hash = crypto.createHash('sha256').update(activeLower).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-${hash}-${fileName}`);
}

function isNonEquityDigitalAssetSymbol(sym) {
  const s = String(sym || '').trim().toUpperCase();
  if (!s) return false;
  if (s.endsWith('.CRYPTO') || s.startsWith('CRYPTO.')) return true;
  return /^[A-Z0-9]{2,12}_[A-Z]{3,5}(?:\.[A-Z]+)?$/.test(s);
}

function isBacktestRecordBlockedByEdition(record, editionInfo = null) {
  const ed = editionInfo || getEditionInfo();
  if (ed?.features?.crypto) return false;
  if (!record || typeof record !== 'object') return false;
  const meta = record.meta && typeof record.meta === 'object' ? record.meta : record;
  if (String(meta.market || record.market || '').trim().toUpperCase() === 'CRYPTO') return true;
  const syms = [
    ...(Array.isArray(meta.symbols) ? meta.symbols : []),
    ...(Array.isArray(record.symbols) ? record.symbols : []),
  ];
  if (syms.some((s) => isNonEquityDigitalAssetSymbol(s))) return true;
  const trades = Array.isArray(record.trades) ? record.trades : [];
  if (trades.some((t) => isNonEquityDigitalAssetSymbol(t?.symbol))) return true;
  return false;
}

const QUOTE_TIMEFRAME_TO_FETCHER = Object.freeze({
  '1d': 'day',
  day: 'day',
  '1w': 'week',
  week: 'week',
  '1mo': 'month',
  month: 'month',
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '30m': '30m',
  '60m': '60m',
});

const KNOWN_COMPANY_ALIASES = new Map([
  ['中芯国际', '688981.SH'],
  ['中芯', '688981.SH'],
  ['腾讯控股', '00700.HK'],
  ['腾讯', '00700.HK'],
  ['英伟达', 'NVDA.US'],
  ['英偉達', 'NVDA.US'],
  ['NVIDIA', 'NVDA.US'],
  ['苹果', 'AAPL.US'],
  ['APPLE', 'AAPL.US'],
  ['微软', 'MSFT.US'],
  ['MICROSOFT', 'MSFT.US'],
  ['谷歌', 'GOOGL.US'],
  ['GOOGLE', 'GOOGL.US'],
  ['ALPHABET', 'GOOGL.US'],
  ['亚马逊', 'AMZN.US'],
  ['AMAZON', 'AMZN.US'],
  ['特斯拉', 'TSLA.US'],
  ['TESLA', 'TSLA.US'],
]);

function resolveExplicitCompanySymbolReadOnly(query, { allowBareUsTicker = true } = {}) {
  const label = String(query || '').trim();
  if (!label) return null;
  const upper = label.toUpperCase();
  if (KNOWN_COMPANY_ALIASES.has(label)) return KNOWN_COMPANY_ALIASES.get(label);
  if (KNOWN_COMPANY_ALIASES.has(upper)) return KNOWN_COMPANY_ALIASES.get(upper);
  const cn = upper.match(/^(\d{6})(?:\.(SH|SZ|BJ))?$/);
  if (cn) {
    const [, code, ex] = cn;
    return `${code}.${ex || (/^(4|8|92)/.test(code) ? 'BJ' : /^[69]/.test(code) ? 'SH' : 'SZ')}`;
  }
  const hk = upper.match(/^(\d{1,5})\.HK$|^(\d{5})$/);
  if (hk) return `${(hk[1] || hk[2]).padStart(5, '0')}.HK`;
  const us = upper.match(/^([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?)\.(?:US|O|N|A|NASDAQ|NYSE)$/);
  if (us) return `${us[1].replace('.', '-')}.US`;
  if (allowBareUsTicker && /^[A-Z][A-Z0-9]{0,6}(?:[.-][A-Z])?$/.test(upper)) {
    return `${upper.replace('.', '-')}.US`;
  }
  return null;
}

function isDbBusyReasonOrError(val) {
  if (!val) return false;
  if (typeof val === 'string') {
    return /^(db_busy|busy|locked|lock_timeout|database_busy|unavailable_locked)$/i.test(val.trim()) ||
      /\b(db_busy|database is locked|conflicting lock|lock timeout|could not set lock|being used by another process)\b/i.test(val);
  }
  if (typeof val === 'object') {
    const reason = String(val.reason || '').trim();
    const code = String(val.code || val.errorCode || '').trim();
    const msg = String(val.error || val.message || '').trim();
    if (['DB_BUSY', 'DB_LOCK_TIMEOUT', 'DUCKDB_LOCK_TIMEOUT', 'EBUSY'].includes(code.toUpperCase())) return true;
    return isDbBusyReasonOrError(reason) || isDbBusyReasonOrError(msg);
  }
  return false;
}

function buildCompanySummaryFromAnnual(raw, symbol, name = null) {
  const fields = [
    'fiscal_year', 'fiscal_year_end', 'currency', 'unit_scale', 'revenue', 'net_profit_parent',
    'ocf', 'fcf', 'gross_margin_pct', 'roe_pct', 'rd_intensity_pct', 'source_name', 'source_ref',
  ];
  const annual = (Array.isArray(raw?.annual) ? raw.annual : []).slice(-3).map((row) =>
    Object.fromEntries(fields.map((field) => [field, row?.[field] ?? null]))
  );
  const latest = annual.at(-1)?.fiscal_year;
  const segments = (Array.isArray(raw?.segments) ? raw.segments : [])
    .filter((row) => row && row.fiscal_year === latest)
    .slice(0, 6)
    .map((row) => ({
      name: row.segment_name_zh || row.segment_name,
      revenue: row.revenue ?? null,
      sharePct: row.revenue_share_pct ?? null,
      currency: row.currency ?? null,
      source: row.source_ref || row.source_name || null,
    }));
  return {
    symbol: raw?.symbol || symbol,
    market: raw?.market || (symbol.endsWith('.US') ? 'US' : symbol.endsWith('.HK') ? 'HK' : 'CN'),
    name: name || raw?.name || symbol,
    readOnly: true,
    annual,
    segments,
    coverage: raw?.coverage || null,
    coverageNote: raw?.coverageNote || null,
    updatedAt: raw?.updatedAt || null,
    unavailableReason: annual.length ? null : raw?.unavailableReason || raw?.warnings?.[0] || '本地暂无已缓存的年度财务数据',
  };
}

function normalizeCutoffIso(rawAsOf) {
  const chosen = rawAsOf?.trim();
  if (!chosen) return toShanghaiNowIso();
  if (VALID_YMD_RE.test(chosen)) {
    return `${chosen}T23:59:59.999999+08:00`;
  }
  if (!Number.isFinite(Date.parse(chosen))) {
    throw openApiError(400, 'INVALID_ASOF_DATE', '无效的截止时间 asOfDate/cutoffIso');
  }
  return chosen;
}

// ============================================================================
// 共享业务工具执行器（供 Stdio MCP 与 HTTP Open API 统一调用）
// ============================================================================

function resolveExternalBacktestCode(spec) {
  const forbidden = () => { throw openApiError(403, 'UNSANDBOXED_CODE_EXECUTION_FORBIDDEN',
    '外部回测仅接受声明式规则、多因子规格或已审核的内置策略 ID'); };
  const objects = [spec];
  while (objects.length) {
    for (const [key, value] of Object.entries(objects.pop())) {
      if (['code', 'customCode', 'script', 'pythonCode'].includes(key)) forbidden();
      if (value && typeof value === 'object') objects.push(value);
    }
  }
  if (spec.strategyMode === 'visual' || spec.strategyMode === 'quant_multi_factor') return null;
  if (!Object.hasOwn(spec, 'strategyMode') && typeof spec.strategyId === 'string') {
    const code = require('./quant-bridge.cjs').readBuiltinBacktestCode(spec.strategyId);
    if (code) return code;
  }
  forbidden();
}

function createWorkbenchToolExecutors(options = {}) {
  const services = options.services && typeof options.services === 'object' ? options.services : {};
  const quotaGuard = options.quotaGuard || createBacktestQuotaGuard(options.backtestQuota);

  function extractSearchableText(card) {
    const parts = [card.id, card.title, card.section, card.system, card.rawText];
    if (Array.isArray(card.fields)) {
      for (const f of card.fields) {
        if (f) parts.push(f.label, f.content);
      }
    }
    return parts.filter(Boolean).join('\n');
  }

  function scoreTextMatch(haystack, tokens, fullQuery) {
    const lower = haystack.toLowerCase();
    if (!tokens.length) return 1;
    let score = 0;
    if (fullQuery && lower.includes(fullQuery)) score += 5;
    for (const tok of tokens) {
      if (lower.includes(tok)) score += 2;
    }
    return score;
  }

  async function execSearchKb(args = {}, callCtx = {}) {
    if (typeof services.searchKb === 'function') {
      return services.searchKb(args, callCtx);
    }
    const ws = loadWorkspaceReadOnlyForRoot(callCtx.workspace.workspaceRoot);
    const query = String(args.query ?? args.q ?? '').trim();
    const ticker = String(args.ticker || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(50, Number(args.limit) || 15));
    const kinds = Array.isArray(args.kinds) && args.kinds.length > 0
      ? args.kinds.map((k) => String(k).trim().toLowerCase())
      : ['methodology', 'cognition'];

    if (!ws) {
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        kbMode: 'empty',
        query,
        total: 0,
        results: [],
      };
    }

    const qLower = query.toLowerCase();
    const tokens = qLower
      .split(/[\s,，、;；/|]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const pool = [];
    if (kinds.includes('methodology')) {
      for (const card of ws.methodology?.cards || []) {
        pool.push({
          kind: 'methodology',
          cardId: `M:${card.id}`,
          legacyId: card.id,
          title: card.title || '',
          section: card.section || '',
          credibility: card.credibilityScore ?? card.credibilityRaw ?? null,
          text: extractSearchableText(card),
        });
      }
    }
    if (kinds.includes('cognition')) {
      for (const card of ws.cognition?.cards || []) {
        pool.push({
          kind: 'cognition',
          cardId: `C:${card.id}`,
          legacyId: card.id,
          title: card.title || '',
          section: card.section || '',
          evidenceLevel: card.evidenceLevel || null,
          text: extractSearchableText(card),
        });
      }
    }
    if (kinds.includes('conflict')) {
      for (const conf of ws.methodology?.conflicts || []) {
        pool.push({
          kind: 'conflict',
          cardId: `CF:${conf.id}`,
          legacyId: String(conf.id),
          title: conf.title || '',
          section: '冲突解决矩阵',
          text: [conf.title, conf.sides, conf.conflictPoint, conf.compromise, conf.rawText].filter(Boolean).join('\n'),
        });
      }
    }

    const matched = [];
    for (const item of pool) {
      if (ticker && !item.text.toLowerCase().includes(ticker)) continue;
      const score = scoreTextMatch(item.text, tokens, qLower);
      if (tokens.length > 0 && score <= 0) continue;
      matched.push({
        kind: item.kind,
        cardId: item.cardId,
        legacyId: item.legacyId,
        title: item.title,
        section: item.section,
        ...(item.credibility !== undefined ? { credibility: item.credibility } : {}),
        ...(item.evidenceLevel !== undefined ? { evidenceLevel: item.evidenceLevel } : {}),
        score,
        snippet: item.text.slice(0, 360),
      });
    }
    matched.sort((a, b) => b.score - a.score || a.cardId.localeCompare(b.cardId));

    return {
      ok: true,
      workspaceId: callCtx.workspace.workspaceId,
      kbMode: ws.kbMode || 'v1',
      query,
      total: matched.length,
      results: matched.slice(0, limit),
    };
  }

  async function execGetCard(args = {}, callCtx = {}) {
    if (typeof services.getCard === 'function') {
      return services.getCard(args, callCtx);
    }
    const rawId = String(args.cardId || args.id || '').trim();
    if (!rawId) {
      throw openApiError(400, 'INVALID_CARD_ID', '必须提供卡片编号 (cardId)');
    }
    const ws = loadWorkspaceReadOnlyForRoot(callCtx.workspace.workspaceRoot);
    if (!ws) {
      return {
        ok: false,
        code: 'CARD_NOT_FOUND',
        statusCode: 404,
        cardId: rawId,
        error: '当前工作空间尚未初始化三库内容',
      };
    }

    let kindHint = String(args.kind || '').trim().toLowerCase();
    let digits = rawId;
    const mMatch = /^(?:M[:\-]|method-?)(\d{1,4})$/i.exec(rawId);
    const cMatch = /^(?:C[:\-]|cognition-?)(\d{1,4})$/i.exec(rawId);
    if (mMatch) {
      kindHint = 'methodology';
      digits = mMatch[1].padStart(3, '0');
    } else if (cMatch) {
      kindHint = 'cognition';
      digits = cMatch[1].padStart(3, '0');
    } else if (/^\d{1,4}$/.test(rawId)) {
      digits = rawId.padStart(3, '0');
    }

    const findMethod = () =>
      (ws.methodology?.cards || []).find(
        (c) => c.id === digits || c.id === rawId || c.anchor === rawId
      );
    const findCog = () =>
      (ws.cognition?.cards || []).find(
        (c) => c.id === digits || c.id === rawId || c.anchor === rawId
      );

    let card = null;
    let resolvedKind = kindHint;
    if (kindHint === 'methodology') {
      card = findMethod();
    } else if (kindHint === 'cognition') {
      card = findCog();
    } else {
      card = findMethod();
      if (card) resolvedKind = 'methodology';
      else {
        card = findCog();
        if (card) resolvedKind = 'cognition';
      }
    }

    if (!card) {
      return {
        ok: false,
        code: 'CARD_NOT_FOUND',
        statusCode: 404,
        cardId: rawId,
        error: `当前工作空间未找到卡片: ${rawId}`,
      };
    }

    return {
      ok: true,
      workspaceId: callCtx.workspace.workspaceId,
      kbMode: ws.kbMode || 'v1',
      kind: resolvedKind,
      cardId: `${resolvedKind === 'cognition' ? 'C' : 'M'}:${card.id}`,
      card: {
        id: card.id,
        title: card.title,
        section: card.section || '',
        anchor: card.anchor || null,
        credibilityScore: card.credibilityScore ?? null,
        credibilityRaw: card.credibilityRaw ?? null,
        evidenceLevel: card.evidenceLevel ?? null,
        fields: Array.isArray(card.fields) ? card.fields : [],
        references: card.references || null,
        rawText: card.rawText || '',
      },
    };
  }

  async function execListAnchors(args = {}, callCtx = {}) {
    if (typeof services.listAnchors === 'function') {
      return services.listAnchors(args, callCtx);
    }
    const asOfDate = args.asOfDate ? String(args.asOfDate).trim() : null;
    if (asOfDate && !VALID_YMD_RE.test(asOfDate)) {
      throw openApiError(400, 'INVALID_ASOF_DATE', 'asOfDate 须为 YYYY-MM-DD 格式');
    }
    const ws = loadWorkspaceReadOnlyForRoot(callCtx.workspace.workspaceRoot);
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));
    if (!ws) {
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        asOfDate: asOfDate || new Date().toISOString().slice(0, 10),
        stats: { total: 0, pendingProposalCount: 0 },
        anchors: [],
      };
    }
    const statusFilter = String(args.status || '').trim().toLowerCase();
    const paths = buildWorkspaceReadPathsForRoot(callCtx.workspace.workspaceRoot);
    const {
      ANCHORS_STATE_FILE,
      PROPOSALS_STATE_FILE,
      scanAllObservationAnchors,
      loadAnchorProposals,
    } = require('./observation-anchor-service.cjs');
    const stateDir = callCtx.workspace.stateDir;
    const anchorContext = Object.freeze({
      paths,
      workspaceRoot: paths.projectRoot,
      kbDir: paths.kbDir,
      currentDir: paths.currentDir,
      stateDir,
      anchorsStatePath: resolveWorkspaceStateFileReadOnlyForTarget(ANCHORS_STATE_FILE, paths.projectRoot, stateDir),
      proposalsStatePath: resolveWorkspaceStateFileReadOnlyForTarget(PROPOSALS_STATE_FILE, paths.projectRoot, stateDir),
      approvalsStatePath: resolveWorkspaceStateFileReadOnlyForTarget('anchor-approvals.local.json', paths.projectRoot, stateDir),
    });
    const dateStr = asOfDate || new Date().toISOString().slice(0, 10);
    const scan = scanAllObservationAnchors(ws, { asOfDate: dateStr, context: anchorContext });
    const { proposals } = loadAnchorProposals(anchorContext);
    let anchors = Array.isArray(scan?.anchors) ? scan.anchors : [];
    if (statusFilter) {
      anchors = anchors.filter((a) => String(a?.status || a?.dueStatus || '').toLowerCase() === statusFilter);
    }
    return {
      ok: true,
      workspaceId: callCtx.workspace.workspaceId,
      asOfDate: dateStr,
      stats: {
        ...(scan?.stats || {}),
        pendingProposalCount: (proposals || []).filter((p) => p && p.status === 'pending').length,
      },
      total: anchors.length,
      anchors: anchors.slice(0, limit),
    };
  }

  async function execGetDailyReview(args = {}, callCtx = {}) {
    if (typeof services.getDailyReview === 'function') {
      return services.getDailyReview(args, callCtx);
    }
    const targetDate = args.date ? String(args.date).trim() : '';
    if (targetDate && !VALID_YMD_RE.test(targetDate)) {
      throw openApiError(400, 'INVALID_DATE', 'date 须为 YYYY-MM-DD 格式');
    }
    const limit = Math.max(1, Math.min(30, Number(args.limit) || 5));
    const ws = loadWorkspaceReadOnlyForRoot(callCtx.workspace.workspaceRoot);
    const reviews = Array.isArray(ws?.ledger?.dailyReviews) ? ws.ledger.dailyReviews : [];
    const sorted = [...reviews].sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
    const availableDates = sorted.map((r) => r.date).filter(Boolean).slice(0, limit);

    if (targetDate) {
      const found = sorted.find((r) => r.date === targetDate);
      if (!found) {
        return {
          ok: false,
          code: 'DAILY_REVIEW_NOT_FOUND',
          statusCode: 404,
          date: targetDate,
          availableDates,
          error: `未找到 ${targetDate} 的日度复盘记录`,
        };
      }
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        date: found.date,
        review: found,
        availableDates,
      };
    }

    return {
      ok: true,
      workspaceId: callCtx.workspace.workspaceId,
      date: sorted[0]?.date || null,
      review: sorted[0] || null,
      totalReviews: sorted.length,
      availableDates,
    };
  }

  async function execGetQuoteKline(args = {}, callCtx = {}) {
    const symbol = String(args.symbol || '').trim();
    if (!symbol || symbol.length > 40) {
      throw openApiError(400, 'INVALID_SYMBOL', '请提供有效的标的代码 (symbol)');
    }
    const timeframe = String(args.timeframe || '1d').trim().toLowerCase();
    const fetcherTimeframe = QUOTE_TIMEFRAME_TO_FETCHER[timeframe];
    if (!fetcherTimeframe) {
      throw openApiError(400, 'INVALID_TIMEFRAME', `不支持的 K 线周期: ${timeframe}`);
    }
    const limit = Math.max(1, Math.min(500, Number(args.limit) || 60));
    const { asOfDate } = resolveMarketToolReplayArgs(args);

    if (typeof services.getQuoteKline === 'function') {
      return services.getQuoteKline({ symbol, timeframe, fetcherTimeframe, limit, asOfDate }, callCtx);
    }

    const { fetchKlinesByTimeframe } = require('./market-fetcher.cjs');
    const fetchOpts = {
      ...(asOfDate ? { asOfDate, replayOnly: true } : {}),
      ...(typeof services.marketJsonFetcher === 'function' ? { fetcher: services.marketJsonFetcher } : {}),
    };
    const raw = await fetchKlinesByTimeframe(symbol, fetcherTimeframe, limit, fetchOpts);
    let bars = Array.isArray(raw?.klines)
      ? raw.klines
      : Array.isArray(raw?.bars)
      ? raw.bars
      : Array.isArray(raw)
      ? raw
      : [];
    if (asOfDate) {
      bars = bars.filter((b) => {
        const dt = String(b?.date || b?.time || '').slice(0, 10);
        return Boolean(dt) && dt <= asOfDate;
      });
    }
    const sliced = bars.slice(-limit);
    return {
      ok: true,
      symbol,
      timeframe,
      fetcherTimeframe,
      volumeUnit: raw?.volumeUnit || 'lot',
      ...(raw?.source ? { source: raw.source } : {}),
      ...(asOfDate ? { asOfDate } : {}),
      count: sliced.length,
      bars: sliced,
      klines: sliced,
    };
  }

function normalizeIndexLookupKey(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\.(SH|SZ|BJ|HK|US)$/i, '');
}

function matchesMarketTempIndex(item, targetRaw) {
  if (!item || typeof item !== 'object') return false;
  const target = String(targetRaw || '').trim().toUpperCase();
  const targetBase = normalizeIndexLookupKey(target);
  const candidates = [
    item.id,
    item.code,
    item.secid,
    item.name,
    typeof item.secid === 'string' && item.secid.includes('.') ? item.secid.split('.').slice(1).join('.') : '',
  ]
    .map((v) => String(v || '').trim().toUpperCase())
    .filter(Boolean);
  for (const c of candidates) {
    if (c === target || normalizeIndexLookupKey(c) === targetBase) return true;
  }
  return false;
}

function filterMarketTempSummaryByIndexCode(summary, indexCode) {
  if (!indexCode) return { matched: true, data: summary };
  if (!summary || typeof summary !== 'object') return { matched: false, data: null, availableIndexCodes: [] };
  const allIndices = Array.isArray(summary.indices)
    ? summary.indices
    : Array.isArray(summary.groups)
    ? summary.groups.flatMap((g) => (Array.isArray(g?.items) ? g.items : []))
    : [];
  const filteredIndices = allIndices.filter((item) => matchesMarketTempIndex(item, indexCode));
  if (filteredIndices.length === 0) {
    return {
      matched: false,
      data: null,
      availableIndexCodes: allIndices.map((x) => x?.code || x?.id).filter(Boolean),
    };
  }
  const filteredGroups = Array.isArray(summary.groups)
    ? summary.groups
        .map((g) => {
          const items = (Array.isArray(g?.items) ? g.items : []).filter((item) =>
            matchesMarketTempIndex(item, indexCode)
          );
          return items.length > 0 ? { ...g, count: items.length, items } : null;
        })
        .filter(Boolean)
    : undefined;
  return {
    matched: true,
    data: {
      ...summary,
      filteredIndexCode: indexCode,
      matchedCount: filteredIndices.length,
      index: filteredIndices[0],
      indices: filteredIndices,
      ...(filteredGroups ? { groups: filteredGroups } : {}),
    },
  };
}

async function resolveCompanySymbolLocallyReadOnly(query, resolvedDataDir, services = {}) {
  const trimmed = String(query || '').trim();
  const qLower = trimmed.toLowerCase();

  // 0) 优先匹配显式带后缀/数字代码与内置精确别名（先不猜测无后缀英文词为美股代码，防 Apple 误判为 APPLE.US）
  const strictExplicit = resolveExplicitCompanySymbolReadOnly(trimmed, { allowBareUsTicker: false });
  if (strictExplicit) return { symbol: strictExplicit, name: null, source: 'explicit' };

  // 1) 内存本地精选证券目录（零网络；先精确匹配名称/英文名/代码，再做包含匹配）
  try {
    const { searchCuratedGlobalCatalog } = require('./global-markets.cjs');
    const hits = (searchCuratedGlobalCatalog(trimmed) || []).filter(
      (hit) => hit && ['CN', 'HK', 'US'].includes(hit.marketKind)
    );
    const exactHit = hits.find((hit) =>
      [hit.code, hit.secuCode, hit.secid, hit.name, hit.nameEn].some(
        (v) => typeof v === 'string' && v.trim().toLowerCase() === qLower
      )
    );
    for (const hit of exactHit ? [exactHit, ...hits] : hits) {
      const cand =
        resolveExplicitCompanySymbolReadOnly(hit.secuCode || '') ||
        resolveExplicitCompanySymbolReadOnly(
          hit.marketKind === 'US' ? `${hit.code}.US` : hit.marketKind === 'HK' ? `${hit.code}.HK` : hit.code
        );
      if (cand) return { symbol: cand, name: hit.name || null, source: 'curated_local' };
    }
  } catch {
    // ignore
  }

  // 2) 可注入本地证券索引解析器（测试或自定义索引；区分 DB_BUSY 与未命中）
  if (typeof services.resolveLocalSecurityName === 'function') {
    let found;
    try {
      found = await services.resolveLocalSecurityName(trimmed, { dataDir: resolvedDataDir });
    } catch (err) {
      if (isDbBusyReasonOrError(err)) {
        throw openApiError(503, 'DB_BUSY', '本地证券索引数据库正被写入进程占用，请稍后重试只读查询', {
          reason: err?.reason || 'db_busy',
          retryable: true,
        });
      }
      throw err;
    }
    if (isDbBusyReasonOrError(found)) {
      throw openApiError(503, 'DB_BUSY', '本地证券索引数据库正被写入进程占用，请稍后重试只读查询', {
        reason: found?.reason || 'db_busy',
        retryable: true,
      });
    }
    if (found?.symbol) {
      return { symbol: found.symbol, name: found.name || null, source: found.source || 'local_service' };
    }
  }

  // 3) 优先读取轻量证券索引快照缓存（security_lookup.json / 内存索引），完全脱离 withDbHandoffLock，确保后台写库期间毫秒级返回不报 503
  let snapshotAuthoritative = false;
  try {
    const { hasSecurityLookupSnapshotReadOnly, lookupSecurityInSnapshotReadOnly } = require('./duckdb-lock-manager.cjs');
    snapshotAuthoritative = hasSecurityLookupSnapshotReadOnly(resolvedDataDir);
    const snapHit = lookupSecurityInSnapshotReadOnly(trimmed, { dataDir: resolvedDataDir });
    if (snapHit?.found && snapHit.symbol) {
      const cand = resolveExplicitCompanySymbolReadOnly(snapHit.symbol) || snapHit.symbol;
      if (cand) return { symbol: cand, name: snapHit.name || null, source: 'security_lookup_snapshot' };
    }
  } catch {
    // ignore snapshot lookup errors
  }

  // 4) 仅当尚未生成 security_lookup.json 快照时回退离线本地只读解析器（脱离 withDbHandoffLock，零网络、零建目录）
  let usedLocalIndexBridge = snapshotAuthoritative;
  if (!snapshotAuthoritative) {
    try {
      const stockResearcher = require('./stock-researcher.cjs');
      if (typeof stockResearcher.resolveStockQueryLocalOnly === 'function') {
        usedLocalIndexBridge = true;
        const localRes = await stockResearcher.resolveStockQueryLocalOnly(trimmed, {
          dataDir: resolvedDataDir,
        });
        if (localRes?.resolved && (localRes.symbol || localRes.secuCode || localRes.code)) {
          const cand = resolveExplicitCompanySymbolReadOnly(
            localRes.symbol || localRes.secuCode || (localRes.marketKind === 'US' ? `${localRes.code}.US` : localRes.code)
          );
          if (cand) return { symbol: cand, name: localRes.name || null, source: 'local_index' };
        }
      }
    } catch (err) {
      if (err?.openApiError) throw err;
    }
  }

  // 5) 兜底直调 phase3-intel-bridge 只读符号解析（脱离 withDbHandoffLock，零网络、零建目录/建库）
  if (!usedLocalIndexBridge) {
    try {
      const { resolveLocalSymbolReadOnly } = require('./phase3-intel-bridge.cjs');
      const res = await resolveLocalSymbolReadOnly(trimmed, { dataDir: resolvedDataDir });
      if (res?.found && res.symbol) {
        return { symbol: String(res.symbol).trim(), name: res.name || null, source: res.source || 'local_index' };
      }
    } catch (err) {
      if (err?.openApiError) throw err;
    }
  }

  // 5) 最后才兜底将无后缀纯英文代码解释为美股代码（如 NVDA / AVGO / BRK.B）
  const bareUs = resolveExplicitCompanySymbolReadOnly(trimmed, { allowBareUsTicker: true });
  if (bareUs) return { symbol: bareUs, name: null, source: 'bare_us_ticker' };

  return null;
}

  async function execGetMarketTemperature(args = {}, callCtx = {}) {
    const { asOfDate } = resolveMarketToolReplayArgs(args);
    const indexCode = args.indexCode ? String(args.indexCode).trim() : null;
    const tempOpts = {
      ...(asOfDate ? { asOfDate, isReplaying: true } : {}),
      ...(indexCode ? { indexCode } : {}),
      readOnly: true,
      skipPersist: true,
    };
    if (typeof services.getMarketTemperature === 'function') {
      const rawRes = await services.getMarketTemperature(tempOpts, callCtx);
      if (indexCode && rawRes && rawRes.ok !== false && rawRes.data && Array.isArray(rawRes.data.indices)) {
        const filtered = filterMarketTempSummaryByIndexCode(rawRes.data, indexCode);
        if (!filtered.matched) {
          return {
            ok: false,
            code: 'INDEX_NOT_FOUND',
            statusCode: 404,
            indexCode,
            availableIndexCodes: filtered.availableIndexCodes,
            error: `未找到指定指数温度数据: ${indexCode}`,
          };
        }
        return { ...rawRes, indexCode, data: filtered.data };
      }
      return rawRes;
    }
    const tempEngine = require('./market-temperature-engine.cjs');
    const summary = await tempEngine.getMarketTempSummary(tempOpts);
    const filtered = filterMarketTempSummaryByIndexCode(summary, indexCode);
    if (!filtered.matched) {
      return {
        ok: false,
        code: 'INDEX_NOT_FOUND',
        statusCode: 404,
        ...(asOfDate ? { asOfDate } : {}),
        indexCode,
        availableIndexCodes: filtered.availableIndexCodes,
        error: `未找到指定指数温度数据: ${indexCode}`,
      };
    }
    return {
      ok: true,
      ...(asOfDate ? { asOfDate } : {}),
      ...(indexCode ? { indexCode } : {}),
      data: filtered.data,
    };
  }

  async function execGetCompanyResearch(args = {}, callCtx = {}) {
    const query = String(args.query || args.symbol || '').trim();
    if (!query || query.length > 120) {
      throw openApiError(400, 'INVALID_COMPANY_QUERY', '请提供有效的股票代码或公司名称 (query)');
    }
    const view = String(args.view || 'summary').trim().toLowerCase();
    if (!['summary', 'annual', 'valuation'].includes(view)) {
      throw openApiError(400, 'INVALID_RESEARCH_VIEW', `不支持的公司研究视图: ${view}`);
    }
    if (args.refresh === true) {
      throw openApiError(
        403,
        'READ_ONLY_REFRESH_FORBIDDEN',
        '只读公司研究工具 (read:research) 禁止触发联网刷新或写库，请通过工作台另行授权刷新'
      );
    }
    if (typeof services.getCompanyResearch === 'function') {
      return services.getCompanyResearch({ query, view, refresh: false, readOnly: true }, callCtx);
    }

    const dataDir =
      (callCtx.dataDir && String(callCtx.dataDir).trim()) ||
      (process.env.SRW_COMPANY_DATA_DIR && process.env.SRW_COMPANY_DATA_DIR.trim()) ||
      resolveQuantDataDirReadOnly(callCtx);
    const resolvedDataDir = path.resolve(dataDir);
    const dbPath = path.join(resolvedDataDir, 'duckdb', 'fundamentals.duckdb');
    if (!fs.existsSync(dbPath)) {
      return {
        ok: true,
        available: false,
        readOnly: true,
        reason: 'fundamentals_db_missing',
        query,
        view,
        data: null,
      };
    }

    // 严格离线只读解析：仅查代码/本地精选目录/本地 DuckDB security_meta，绝不请求东方财富联网 Suggest
    const resolved = await resolveCompanySymbolLocallyReadOnly(query, resolvedDataDir, services);
    if (!resolved || !resolved.symbol) {
      return {
        ok: false,
        code: 'COMPANY_SYMBOL_NOT_FOUND_LOCALLY',
        statusCode: 404,
        readOnly: true,
        query,
        view,
        error: '只读模式未在本地证券索引中找到该名称对应标的，请改用标准代码（如 600519.SH / 00700.HK / NVDA.US）',
      };
    }
    const symbol = resolved.symbol;
    const displayName = resolved.name || null;

    const cliCommand = view === 'valuation' ? 'valuation' : 'annual';
    const cliArgs = [cliCommand, '--symbol', symbol, '--read-only'];

    let rawResult;
    if (typeof services.runCompanyCli === 'function') {
      rawResult = await services.runCompanyCli(cliArgs, {
        dataDir: resolvedDataDir,
        dbPath,
        symbol,
        view,
        readOnly: true,
      });
    } else {
      const { resolvePythonExecutable } = require('./quant-bridge.cjs');
      const py = resolvePythonExecutable(process.env.SRW_COMPANY_PYTHON || process.env.SRW_PYTHON_BIN || null);
      if (!py.found) {
        return {
          ok: true,
          available: false,
          readOnly: true,
          reason: 'python_runtime_unavailable',
          query,
          view,
          data: null,
        };
      }
      const { stdout } = await execFileAsync(
        py.executable,
        ['-B', '-m', 'quant_engine.company_cli', ...cliArgs],
        {
          cwd: path.resolve(__dirname, '..', 'quant_engine'),
          windowsHide: true,
          timeout: 30_000,
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
          env: {
            ...process.env,
            SRW_COMPANY_DATA_DIR: resolvedDataDir,
            PYTHONUTF8: '1',
            PYTHONIOENCODING: 'utf-8',
            PYTHONDONTWRITEBYTECODE: '1',
          },
        }
      );
      rawResult = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1) || '{}');
    }

    if (!rawResult || rawResult.ok !== true) {
      if (isDbBusyReasonOrError(rawResult)) {
        throw openApiError(503, 'DB_BUSY', rawResult?.error || '基本面数据库正被写入进程占用，请稍后重试', {
          reason: rawResult?.reason || 'db_busy',
          retryable: true,
        });
      }
      throw openApiError(503, 'COMPANY_RESEARCH_READ_FAILED', rawResult?.error || '只读查询公司基本面库失败');
    }

    const data = view === 'summary' ? buildCompanySummaryFromAnnual(rawResult, symbol, displayName) : rawResult;
    const available =
      rawResult.available !== false &&
      (view === 'valuation'
        ? Boolean(rawResult.bands)
        : Array.isArray(rawResult.annual) && rawResult.annual.length > 0);
    return {
      ok: true,
      available,
      readOnly: true,
      query,
      symbol,
      view,
      data,
    };
  }

  async function execQueryInvestorQa(args = {}, callCtx = {}) {
    const {normalizeCnIntelSymbol, resolveReplayDates} = require('./phase3-intel-bridge.cjs');
    const symbol = normalizeCnIntelSymbol(args.symbol) || (args.symbol ? String(args.symbol).trim().toUpperCase() : null);
    const signals = validatedToolReplaySignals(args);
    const {replay, asOfDate, cutoff} = resolveReplayDates([args.asOfDate, args.replayAsOfDate, args.cutoffIso], signals.replayActive);
    if (replay && !cutoff) throw openApiError(400, 'INVALID_ASOF_DATE', '历史问答需要有效截点');
    const cutoffIso = normalizeCutoffIso(asOfDate);
    const includeRebuilt = !replay && args.includeRebuilt === true;
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));

    if (typeof services.queryInvestorQa === 'function') {
      return services.queryInvestorQa({ symbol, cutoffIso, includeRebuilt, limit }, callCtx);
    }

    const dataDir = resolveQuantDataDirReadOnly(callCtx);
    const dbPath = path.join(dataDir, 'duckdb', 'corporate_intel.duckdb');
    if (!fs.existsSync(dbPath)) {
      return {
        ok: true,
        available: false,
        reason: 'corporate_intel_db_missing',
        cutoffIso,
        symbol,
        includeRebuilt,
        items: [],
      };
    }

    const { resolvePythonExecutable } = require('./quant-bridge.cjs');
    const savedQuantCfg = loadSavedQuantConfigReadOnly({
      stateDir: callCtx?.stateDir || callCtx?.workspace?.stateDir,
    });
    const pyOverride =
      savedQuantCfg.pythonPath ||
      String(process.env.SRW_TEST_QUANT_PYTHON || '').trim() ||
      String(process.env.SRW_PYTHON_BIN || '').trim() ||
      null;
    const py = resolvePythonExecutable(pyOverride);
    if (!py.found) {
      return {
        ok: true,
        available: false,
        reason: 'python_runtime_unavailable',
        cutoffIso,
        symbol,
        includeRebuilt,
        items: [],
      };
    }

    const pyCode = [
      'import json, sys',
      'from quant_engine.storage.corporate_intel_store import CorporateIntelStore',
      'data_dir, cutoff, symbol, inc, lim = sys.argv[1], sys.argv[2], (sys.argv[3] or None), (sys.argv[4] == "1"), int(sys.argv[5])',
      'with CorporateIntelStore(data_dir, read_only=True) as store:',
      '    rows = store.query_investor_qa_as_of(cutoff, symbol=symbol, include_rebuilt=inc, limit=lim, replay_active=sys.argv[6] == "1")',
      'print(json.dumps({"ok": True, "items": rows}, default=str, ensure_ascii=False))',
    ].join('\n');

    const { stdout } = await execFileAsync(
      py.executable,
      ['-B', '-c', pyCode, dataDir, cutoffIso, symbol || '', includeRebuilt ? '1' : '0', String(limit), replay ? '1' : '0'],
      {
        cwd: path.resolve(__dirname, '..', 'quant_engine'),
        windowsHide: true,
        timeout: 30_000,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
      }
    );
    const parsed = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1) || '{}');
    const items = Array.isArray(parsed.items) ? parsed.items : [];
    return {
      ok: true,
      available: true,
      cutoffIso,
      symbol,
      includeRebuilt,
      total: items.length,
      items,
    };
  }

  async function execListBacktests(args = {}, callCtx = {}) {
    const asOfDate = args.asOfDate ? String(args.asOfDate).trim() : null;
    if (asOfDate && !VALID_YMD_RE.test(asOfDate)) {
      throw openApiError(400, 'INVALID_ASOF_DATE', 'asOfDate 须为 YYYY-MM-DD 格式');
    }
    const limit = Math.max(1, Math.min(200, Number(args.limit) || 50));

    if (typeof services.listBacktests === 'function') {
      const res = await services.listBacktests({ asOfDate, limit }, callCtx);
      const rawRuns = Array.isArray(res?.runs) ? res.runs : [];
      const filtered = rawRuns.filter(
        (r) =>
          isBacktestArchiveOwnedByWorkspace(r, callCtx.workspace) &&
          !isBacktestRecordBlockedByEdition(r, callCtx.editionInfo || options.editionInfo)
      );
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        ...(asOfDate ? { asOfDate } : {}),
        runs: filtered.slice(0, limit),
      };
    }

    const runsDir = resolveQuantRunsDirReadOnly(callCtx);
    if (!fs.existsSync(runsDir)) {
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        ...(asOfDate ? { asOfDate } : {}),
        runs: [],
      };
    }

    const editionInfo = callCtx.editionInfo || options.editionInfo || null;
    const runs = [];
    for (const entry of fs.readdirSync(runsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SAFE_RUN_ID_RE.test(entry.name)) continue;
      const runDir = path.join(runsDir, entry.name);
      // 严格按 workspaceId 归属隔离：跳过跨工作区与未归属旧共享归档
      if (!isBacktestArchiveOwnedByWorkspace(runDir, callCtx.workspace)) continue;
      const result = readJsonReadOnly(path.join(runDir, 'result.json'));
      const spec = readJsonReadOnly(path.join(runDir, 'spec.json'));
      if (!result && !spec) continue;
      // 严格复用版本合规过滤：CN/Partner 商业版禁止暴露加密资产归档
      if (
        (result && isBacktestRecordBlockedByEdition(result, editionInfo)) ||
        (spec && isBacktestRecordBlockedByEdition(spec, editionInfo))
      ) {
        continue;
      }
      const createdAt = result?.createdAt || spec?.createdAt || null;
      const endDate = String(result?.meta?.endDate || spec?.endDate || '').slice(0, 10);
      if (asOfDate) {
        const refDate = String(result?.asOfDate || createdAt || '').slice(0, 10);
        if ((refDate && refDate > asOfDate) || (endDate && endDate > asOfDate)) continue;
      }
      runs.push({
        runId: result?.runId || spec?.runId || entry.name,
        workspaceId: callCtx.workspace.workspaceId,
        createdAt,
        meta: result?.meta || {
          market: spec?.market,
          strategyName: spec?.strategyName,
          strategyMode: spec?.strategyMode,
          startDate: spec?.startDate,
          endDate: spec?.endDate,
        },
        metrics: result?.metrics || {},
        tradeCount: Array.isArray(result?.trades) ? result.trades.length : 0,
        rejectCount: Array.isArray(result?.rejects) ? result.rejects.length : 0,
      });
    }
    runs.sort((a, b) => String(b.createdAt || b.runId).localeCompare(String(a.createdAt || a.runId)));

    return {
      ok: true,
      workspaceId: callCtx.workspace.workspaceId,
      ...(asOfDate ? { asOfDate } : {}),
      runs: runs.slice(0, limit),
    };
  }

  async function resolveDynamicUniverseSymbolCountReadOnly(boundSpec, dataDir, scopeSpec) {
    const syms = Array.isArray(boundSpec.symbols)
      ? boundSpec.symbols.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
    if (syms.length > 0) return null;
    const universeId = String(boundSpec.universeId || '').trim().toLowerCase();
    const universeMode = String(boundSpec.universeMode || '').trim().toLowerCase();
    const strategyMode = String(boundSpec.strategyMode || '').trim().toLowerCase();
    const isPanel = strategyMode === 'quant_multi_factor' || universeMode === 'panel_quant';
    const engineType = isPanel ? 'panel_quant' : 'event_driven';
    const freq = isPanel ? '1d' : String(boundSpec.freq || '1d').trim() || '1d';
    const benchmark = String(boundSpec.benchmark || '').trim() || null;
    const defensive = String(boundSpec.defensiveSymbol || boundSpec.defensive || '').trim() || null;
    const needsDynamicResolve =
      Boolean(universeId && universeId !== 'explicit' && universeId !== 'custom') ||
      universeMode === 'screener' ||
      isPanel;
    if (!needsDynamicResolve) return null;

    if (typeof services.resolveUniverseSymbolCount === 'function') {
      const n = await services.resolveUniverseSymbolCount(boundSpec, {
        dataDir,
        engineType,
        freq,
        benchmark,
        defensive,
        universeId: universeId || (isPanel ? 'duckdb_all' : universeMode || 'duckdb_all'),
        universeMode: universeMode || (isPanel ? 'panel_quant' : 'screener'),
      });
      return n !== null && n !== undefined && n !== '' && Number.isFinite(Number(n)) ? Math.trunc(Number(n)) : null;
    }

    const marketDbPath = path.join(path.resolve(dataDir), 'duckdb', 'market.duckdb');
    if (!fs.existsSync(marketDbPath)) return null;
    try {
      const { resolvePythonExecutable } = require('./quant-bridge.cjs');
      const py = resolvePythonExecutable(process.env.SRW_PYTHON_BIN || null);
      if (!py.found) return null;
      const pyCode = [
        'import json, sys',
        'from quant_engine.storage.duckdb_store import DuckDBStore',
        'from quant_engine.core.factor_engine import resolve_spec_universe_scope',
        'data_dir = sys.argv[1]',
        'spec = json.loads(sys.argv[2])',
        'with DuckDBStore(data_dir, read_only=True) as store:',
        '    info = resolve_spec_universe_scope(store, spec)',
        '    print(json.dumps({"count": int(info.get("count", len(info.get("actualSymbols") or []))), "engineType": info.get("engineType")}))',
      ].join('\n');
      const { withDbHandoffLock } = require('./duckdb-lock-manager.cjs');
      const { stdout } = await withDbHandoffLock(
        marketDbPath,
        { mode: 'read', owner: 'mcp:resolve-universe-count' },
        async ({ handoffEnv }) =>
          execFileAsync(
            py.executable,
            ['-B', '-c', pyCode, path.resolve(dataDir), JSON.stringify(scopeSpec)],
            {
              cwd: path.resolve(__dirname, '..', 'quant_engine'),
              windowsHide: true,
              timeout: 15_000,
              encoding: 'utf8',
              maxBuffer: 2 * 1024 * 1024,
              env: { ...process.env, ...handoffEnv, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' },
            }
          )
      );
      const parsed = JSON.parse(String(stdout || '').trim().split(/\r?\n/).at(-1) || '{}');
      return parsed.count !== null && parsed.count !== undefined && Number.isFinite(Number(parsed.count))
        ? Math.trunc(Number(parsed.count))
        : null;
    } catch {
      return null;
    }
  }

  async function execRunBacktest(args = {}, callCtx = {}) {
    assertRestoreRecoveryCleanForStateDir('open-api.run_backtest', callCtx.workspace?.stateDir);
    const replaySignals = extractMergedReplaySignals(null, null, args);
    if (replaySignals.replayActive) {
      throw openApiError(
        403,
        'REPLAY_ACTION_BLOCKED',
        '历史回溯模式下禁止发起实时策略回测任务',
        { blocked: true, replayMuted: true, replaySignals }
      );
    }
    const editionInfo = callCtx.editionInfo || options.editionInfo || null;
    const dataDir = resolveQuantDataDirReadOnly(callCtx);
    const runsDir = resolveQuantRunsDirReadOnly(callCtx);
    const rawInput = args && typeof args === 'object' && !Array.isArray(args) ? { ...args } : {};
    const cleanInput = { ...rawInput };
    const builtinCode = resolveExternalBacktestCode(cleanInput);
    delete cleanInput.dataDir;
    delete cleanInput.runsDir;
    const {normalizeBacktestScopeSpec} = require('./quant-bridge.cjs');
    const scopeSpec = normalizeBacktestScopeSpec(cleanInput);
    const requestSpec = {
      ...bindBacktestSpecWorkspace(cleanInput, callCtx.workspace),
      dataDir,
      runsDir,
      maxSymbolsQuota: quotaGuard.quota.maxSymbols,
    };
    const boundSpec = {...requestSpec, ...scopeSpec, ...(builtinCode && {code:builtinCode})};
    if (isBacktestRecordBlockedByEdition(boundSpec, editionInfo)) {
      throw openApiError(403, 'EDITION_FEATURE_DISABLED', '当前版本不支持该市场的策略回测');
    }
    const resolvedSymbolCount = await resolveDynamicUniverseSymbolCountReadOnly(boundSpec, dataDir, scopeSpec);
    const lease = quotaGuard.acquire(requestSpec, {
      payloadSpec: rawInput,
      scopeSpec,
      workspace: callCtx.workspace,
      runsDir,
      resolvedSymbolCount,
    });

    const isPendingStatus = (st) => st === 'queued' || st === 'running';
    const resolveJobStatus = (jobId) => {
      if (typeof services.getJobStatus === 'function') {
        return services.getJobStatus(jobId);
      }
      const { getJob } = require('./job-runner.cjs');
      return getJob(jobId)?.status || null;
    };

    try {
      if (typeof services.runBacktest === 'function') {
        const res = await services.runBacktest(boundSpec, {
          ...callCtx,
          dataDir,
          runsDir,
          workspaceContext: callCtx.workspace,
          quota: lease.quota,
        });
        const bgStatus = String(res?.status || '').toLowerCase();
        const bgJobId = res?.jobId || res?.id || null;
        const hasDonePromise = Boolean(res?.done && typeof res.done.finally === 'function');
        if (isPendingStatus(bgStatus) && (bgJobId || hasDonePromise)) {
          lease.attachJobMonitor({
            jobId: bgJobId,
            checkStatus: bgJobId ? () => resolveJobStatus(bgJobId) : null,
            donePromise: hasDonePromise ? res.done : null,
            pollIntervalMs: options.jobPollIntervalMs,
          });
        } else {
          lease.release();
        }
        return {
          ok: true,
          workspaceId: callCtx.workspace.workspaceId,
          runsDir,
          quota: quotaGuard.getStatus(callCtx.workspace),
          result: res,
        };
      }

      const { startBacktestJob } = require('./quant-bridge.cjs');
      const job = startBacktestJob(boundSpec, {
        runsDir,
        dataDir,
        workspaceContext: callCtx.workspace,
      });
      if (job?.meta?.outDir) {
        try {
          writeBacktestWorkspaceOwnerMarker(job.meta.outDir, callCtx.workspace);
        } catch {
          // best-effort marker when outDir exists
        }
      }
      const jobStatus = String(job?.status || '').toLowerCase();
      if (job?.id && isPendingStatus(jobStatus)) {
        lease.attachJobMonitor({
          jobId: job.id,
          checkStatus: () => resolveJobStatus(job.id),
          donePromise: job?.done && typeof job.done.finally === 'function' ? job.done : null,
          pollIntervalMs: options.jobPollIntervalMs,
        });
      } else {
        lease.release();
      }
      return {
        ok: true,
        workspaceId: callCtx.workspace.workspaceId,
        runsDir,
        runId: job?.meta?.runId || null,
        jobId: job?.id || null,
        status: job?.status || 'queued',
        quota: quotaGuard.getStatus(callCtx.workspace),
      };
    } catch (err) {
      lease.release();
      throw err;
    }
  }

  async function execGetBacktestEvidence(args = {}, callCtx = {}) {
    const runId = String(args.runId || args.id || '').trim();
    if (!runId || !SAFE_RUN_ID_RE.test(runId)) {
      throw openApiError(400, 'INVALID_RUN_ID', '非法的回测归档 ID (runId)');
    }
    const editionInfo = callCtx.editionInfo || options.editionInfo || null;

    if (typeof services.getBacktestEvidence === 'function') {
      const res = await services.getBacktestEvidence(runId, callCtx);
      if (!res || isBacktestRecordBlockedByEdition(res, editionInfo)) {
        return { ok: false, code: 'ARCHIVE_NOT_FOUND', statusCode: 404, runId, error: '未找到指定回测归档' };
      }
      assertBacktestArchiveWorkspaceOwnership(res, callCtx.workspace);
      return { ok: true, workspaceId: callCtx.workspace.workspaceId, runId, evidence: res };
    }

    const runsDir = resolveQuantRunsDirReadOnly(callCtx);
    if (!fs.existsSync(runsDir)) {
      return { ok: false, code: 'ARCHIVE_NOT_FOUND', statusCode: 404, runId, error: '未找到指定回测归档' };
    }
    const realRunsBase = fs.realpathSync(runsDir);
    const candidate = path.join(realRunsBase, runId);
    if (!fs.existsSync(candidate) || !fs.lstatSync(candidate).isDirectory()) {
      return { ok: false, code: 'ARCHIVE_NOT_FOUND', statusCode: 404, runId, error: '未找到指定回测归档' };
    }
    const realRunDir = fs.realpathSync(candidate);
    if (path.dirname(realRunDir) !== realRunsBase) {
      throw openApiError(400, 'INVALID_RUN_ID', '回测归档路径越界');
    }

    const result = readJsonReadOnly(path.join(realRunDir, 'result.json'));
    const spec = readJsonReadOnly(path.join(realRunDir, 'spec.json'));
    const manifest = readJsonReadOnly(path.join(realRunDir, 'data_manifest.json'));
    // P2-2: 先检版本加密屏蔽（统一返 404，避免对 CN/Partner 商业版泄露跨区或无归属加密归档存在性），再检工作空间归属（403）
    if (
      (!result && !spec) ||
      (result && isBacktestRecordBlockedByEdition(result, editionInfo)) ||
      (spec && isBacktestRecordBlockedByEdition(spec, editionInfo))
    ) {
      return { ok: false, code: 'ARCHIVE_NOT_FOUND', statusCode: 404, runId, error: '未找到指定回测归档' };
    }

    // 严格校验工作空间归属：跨工作区或未归属旧共享归档一律 403 WORKSPACE_ISOLATION_DENIED！
    const ownership = assertBacktestArchiveWorkspaceOwnership(realRunDir, callCtx.workspace);

    return {
      ok: true,
      runId,
      workspaceId: callCtx.workspace.workspaceId,
      ownership,
      meta: result?.meta || null,
      metrics: result?.metrics || null,
      tradeCount: Array.isArray(result?.trades) ? result.trades.length : 0,
      rejectCount: Array.isArray(result?.rejects) ? result.rejects.length : 0,
      manifest: manifest || null,
      specSummary: spec
        ? {
            market: spec.market,
            strategyName: spec.strategyName,
            strategyMode: spec.strategyMode,
            universeMode: spec.universeMode,
            universeId: spec.universeId,
            startDate: spec.startDate,
            endDate: spec.endDate,
            symbols: spec.symbols,
            workspaceId: spec.workspaceId || ownership.workspaceId,
          }
        : null,
    };
  }

  async function execSubmitDraftProposal(args = {}, callCtx = {}) {
    if (typeof services.submitDraftProposal === 'function') {
      return services.submitDraftProposal(args, callCtx);
    }
    return submitPendingDraftProposal(args, {
      workspace: callCtx.workspace,
      grant: callCtx.grant,
      channel: callCtx.channel,
    });
  }

  const map = {
    srw_search_kb: execSearchKb,
    srw_get_card: execGetCard,
    srw_list_anchors: execListAnchors,
    srw_get_daily_review: execGetDailyReview,
    srw_get_quote_kline: execGetQuoteKline,
    srw_get_market_temperature: execGetMarketTemperature,
    srw_get_company_research: execGetCompanyResearch,
    srw_query_investor_qa: execQueryInvestorQa,
    srw_list_backtests: execListBacktests,
    srw_run_backtest: execRunBacktest,
    srw_get_backtest_evidence: execGetBacktestEvidence,
    srw_submit_draft_proposal: execSubmitDraftProposal,
  };

  return {
    quotaGuard,
    executors: map,
    execute(toolName, args, callCtx) {
      const fn = map[toolName];
      if (!fn) {
        throw openApiError(404, 'UNKNOWN_TOOL', `未知工具: ${toolName}`);
      }
      return fn(args, callCtx);
    },
  };
}

// ============================================================================
// JSON-RPC 2.0 MCP 服务端实例
// ============================================================================

function mapStatusToJsonRpcErrorCode(statusCode, code) {
  if (code === 'APPROVAL_UNAUTHENTICATED' || code === 'APPROVAL_TOKEN_EXPIRED' || statusCode === 401) return -32001;
  if (code === 'UPGRADE_REQUIRED' || statusCode === 402) return -32002;
  if (
    code === 'APPROVAL_REVOKED' ||
    code === 'APPROVAL_PENDING' ||
    code === 'INSUFFICIENT_SCOPE' ||
    code === 'WORKSPACE_MISMATCH' ||
    code === 'WORKSPACE_ISOLATION_DENIED' ||
    code === 'DRAFT_PROPOSALS_DISABLED' ||
    statusCode === 403
  ) {
    return -32003;
  }
  if (statusCode === 413) return -32013;
  if (statusCode === 422) return -32022;
  if (statusCode === 429) return -32029;
  if (statusCode === 507) return -32057;
  if (
    code === 'APPROVAL_SERVICE_UNAVAILABLE' ||
    code === 'WORKSPACE_RECOVERY_REQUIRED' ||
    statusCode === 503
  ) {
    return -32005;
  }
  if (statusCode === 400) return -32602;
  return -32000;
}

function jsonRpcError(id, code, message, data = undefined) {
  return {
    jsonrpc: '2.0',
    id: id !== undefined ? id : null,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  };
}

function jsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function extractMcpCallToken(params, sessionToken, defaultToken) {
  const meta = params && typeof params._meta === 'object' ? params._meta : null;
  if (meta) {
    if (typeof meta.token === 'string' && meta.token.trim()) return meta.token.trim();
    if (typeof meta.authorization === 'string' && meta.authorization.trim()) {
      return meta.authorization.trim().replace(/^bearer\s+/i, '').trim();
    }
  }
  const rawArgs = params && typeof params.arguments === 'object' ? params.arguments : null;
  if (rawArgs && typeof rawArgs._token === 'string' && rawArgs._token.trim()) {
    return rawArgs._token.trim();
  }
  if (sessionToken) return sessionToken;
  if (defaultToken) return defaultToken;
  return String(process.env.SRW_MCP_TOKEN || process.env.SRW_OPEN_API_TOKEN || '').trim();
}

function stripAuthArgs(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return {};
  const copy = { ...rawArgs };
  delete copy._token;
  delete copy._authorization;
  return copy;
}

function createMcpServer(options = {}) {
  const allowDraft = isDraftProposalEnabled(options);
  const exposedDefs = getToolDefinitions({ allowDraft });
  const toolDefByName = new Map(exposedDefs.map((t) => [t.name, t]));
  const runner = createWorkbenchToolExecutors({
    services: options.services,
    backtestQuota: options.backtestQuota,
    quotaGuard: options.quotaGuard,
    editionInfo: options.editionInfo,
    jobPollIntervalMs: options.jobPollIntervalMs,
  });

  const defaultToken = typeof options.token === 'string' ? options.token.trim() : '';
  let sessionToken = '';
  let initialized = false;

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }
    const { jsonrpc, id, method, params } = msg;
    const isNotification = id === undefined;

    if (jsonrpc !== '2.0' || typeof method !== 'string' || !method) {
      return isNotification ? null : jsonRpcError(id ?? null, -32600, 'Invalid Request: requires jsonrpc="2.0" and method');
    }

    if (method === 'notifications/initialized' || method === 'initialized') {
      initialized = true;
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'notifications/cancelled' || method.startsWith('notifications/')) {
      return null;
    }

    if (method === 'ping') {
      return isNotification ? null : jsonRpcResult(id, {});
    }

    if (method === 'initialize') {
      const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : MCP_PROTOCOL_VERSION;
      // 仅记录不透明令牌句柄，绝不缓存任何审批正向状态！每次 tools/call 均强制实时复核磁盘存储。
      if (typeof params?._meta?.token === 'string' && params._meta.token.trim()) {
        sessionToken = params._meta.token.trim();
      } else if (typeof params?._meta?.authorization === 'string' && params._meta.authorization.trim()) {
        sessionToken = params._meta.authorization.trim().replace(/^bearer\s+/i, '').trim();
      }
      initialized = true;
      return jsonRpcResult(id, {
        protocolVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'srw-workbench-mcp',
          version: '1.0.0',
          draftEnabled: allowDraft,
          toolCount: exposedDefs.length,
        },
        instructions:
          '三库投研工作台 Stdio MCP 服务：所有工具均受分级 Scope、工作空间强隔离与实时审批撤销复核约束。',
      });
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, {
        tools: getExposedMcpTools({ allowDraft }),
      });
    }

    if (method === 'tools/call') {
      if (!params || typeof params !== 'object' || typeof params.name !== 'string' || !params.name.trim()) {
        return jsonRpcError(id, -32602, 'Invalid params: tools/call requires tool name');
      }
      const toolName = params.name.trim();
      if (toolName === DRAFT_TOOL_DEFINITION.name && !allowDraft) {
        return jsonRpcError(
          id,
          -32003,
          'DRAFT_PROPOSALS_DISABLED: 草稿提案工具默认关闭，需显式开启 (--enable-draft 或 SRW_MCP_ENABLE_DRAFT=1)',
          {
            ok: false,
            code: 'DRAFT_PROPOSALS_DISABLED',
            statusCode: 403,
            tool: toolName,
          }
        );
      }
      const toolDef = toolDefByName.get(toolName);
      if (!toolDef) {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`, {
          ok: false,
          code: 'UNKNOWN_TOOL',
          statusCode: 404,
          tool: toolName,
        });
      }

      const token = extractMcpCallToken(params, sessionToken, defaultToken);
      let activeWorkspace;
      try {
        activeWorkspace = resolveWorkspaceContextReadOnly({
          workspaceId: options.workspaceId,
          workspaceRoot: options.workspaceRoot,
          stateDir: options.stateDir,
        });
        if (typeof params?._meta?.workspaceId === 'string' && params._meta.workspaceId.trim()) {
          assertWorkspaceHeaderOrTargetMatches(params._meta.workspaceId, activeWorkspace);
        }
        if (typeof params?._meta?.workspaceRoot === 'string' && params._meta.workspaceRoot.trim()) {
          assertWorkspaceHeaderOrTargetMatches(params._meta.workspaceRoot, activeWorkspace);
        }
      } catch (err) {
        const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 403;
        const code = err?.code || 'WORKSPACE_MISMATCH';
        return jsonRpcError(id, mapStatusToJsonRpcErrorCode(statusCode, code), `${code}: ${err.message}`, {
          ok: false,
          code,
          statusCode,
          tool: toolName,
          error: err.message,
        });
      }

      // 逐次调用强复核：恢复锁 + 权益 + 审批状态 + 实时撤销 + 工作空间 + Scope（零正向缓存！）
      const auth = await authorizeScopedAccess({
        token,
        channel: 'mcp_stdio',
        requiredScope: toolDef.scope,
        workspaceId: activeWorkspace.workspaceId,
        workspaceRoot: activeWorkspace.workspaceRoot,
        stateDir: activeWorkspace.stateDir,
        storePath: options.storePath,
        allowDraft,
        requireOnlineApproval: options.requireOnlineApproval,
        verifyPrincipalLive: options.verifyPrincipalLive,
        liveVerifyUrl: options.liveVerifyUrl,
        verifySecret: options.verifySecret,
        verifySecretPath: options.verifySecretPath,
        fetchImpl: options.fetchImpl,
        licenseStatus: options.licenseStatus,
      });

      if (!auth.allowed) {
        const rpcCode = mapStatusToJsonRpcErrorCode(auth.statusCode, auth.code);
        return jsonRpcError(id, rpcCode, `${auth.code}: ${auth.error}`, {
          ok: false,
          code: auth.code,
          statusCode: auth.statusCode,
          approvalState: auth.approvalState || null,
          tool: toolName,
          requiredScope: toolDef.scope,
          error: auth.error,
          ...(auth.feature ? { feature: auth.feature, requiredTier: auth.requiredTier } : {}),
        });
      }

      const cleanArgs = stripAuthArgs(params.arguments);
      try {
        const payload = await runner.execute(toolName, cleanArgs, {
          workspace: auth.workspace,
          grant: auth.grant,
          license: auth.license,
          channel: 'mcp_stdio',
          dataDir: options.dataDir,
          runsDir: options.runsDir,
        });
        const isErr = payload && payload.ok === false;
        return jsonRpcResult(id, {
          isError: Boolean(isErr),
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        });
      } catch (err) {
        const statusCode = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
        const code = err?.code || 'TOOL_EXECUTION_ERROR';
        const message = err?.publicError || err?.openApiError || err?.backupError
          ? err.message
          : err?.message || '工具执行失败';
        if ([400, 401, 402, 403, 413, 422, 429, 503, 507].includes(statusCode)) {
          return jsonRpcError(id, mapStatusToJsonRpcErrorCode(statusCode, code), `${code}: ${message}`, {
            ok: false,
            code,
            statusCode,
            tool: toolName,
            error: message,
            ...(err?.reason ? { reason: err.reason } : {}),
          });
        }
        const failPayload = { ok: false, code, error: message };
        return jsonRpcResult(id, {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(failPayload) }],
          structuredContent: failPayload,
        });
      }
    }

    return isNotification ? null : jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return {
    allowDraft,
    get initialized() {
      return initialized;
    },
    getExposedTools: () => getExposedMcpTools({ allowDraft }),
    quotaGuard: runner.quotaGuard,
    handleMessage,
    resolveWorkspace: () =>
      resolveWorkspaceContextReadOnly({
        workspaceId: options.workspaceId,
        workspaceRoot: options.workspaceRoot,
        stateDir: options.stateDir,
      }),
  };
}

module.exports = {
  MCP_PROTOCOL_VERSION,
  BASE_TOOL_DEFINITIONS,
  DRAFT_TOOL_DEFINITION,
  BASE_TOOL_NAMES,
  DRAFT_TOOL_NAMES,
  ALL_TOOL_NAMES,
  getToolDefinitions,
  getExposedMcpTools,
  buildWorkspaceReadPathsForRoot,
  loadWorkspaceReadOnlyForRoot,
  resolveQuantDataDirReadOnly,
  resolveQuantRunsDirReadOnly,
  resolveWorkspaceStateFileReadOnlyForTarget,
  isBacktestRecordBlockedByEdition,
  createWorkbenchToolExecutors,
  createMcpServer,
};
