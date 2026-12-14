'use strict';

/**
 * 分级 Open API HTTP 路由模块（server/routes/open-api-routes.cjs）
 *
 * 挂载路径：
 * - Token 管理端（本机工作台同源保护 + 恢复锁 + open_api 权益）：
 *   - POST   /api/open/v1/tokens                （别名 /api/open-api/tokens）签发跨进程审批令牌
 *   - GET    /api/open/v1/tokens                （别名 /api/open-api/tokens）只读查询当前工作空间令牌列表
 *   - POST   /api/open/v1/tokens/:id/revoke     （别名 /api/open-api/tokens/:id/revoke）实时撤销令牌
 *   - DELETE /api/open/v1/tokens/:id            实时撤销令牌
 *   - GET    /api/open/v1/tokens/verify         只读复核 Bearer 令牌实时状态
 * - 分级业务端（Bearer 令牌 + 跨进程实时审批/撤销复核 + 工作区隔离 + Scope + 权益）：
 *   - GET  /api/open/v1/meta                    任意有效令牌查看能力与配额元数据
 *   - GET  /api/open/v1/kb/search               [read:kb]
 *   - GET  /api/open/v1/kb/cards/:cardId        [read:kb]
 *   - GET  /api/open/v1/kb/anchors              [read:kb]
 *   - GET  /api/open/v1/kb/daily-review         [read:kb]
 *   - GET  /api/open/v1/market/quote-kline      [read:market]
 *   - GET  /api/open/v1/market/temperature      [read:market]
 *   - GET  /api/open/v1/research/company        [read:research]
 *   - GET  /api/open/v1/research/investor-qa    [read:research]
 *   - GET  /api/open/v1/backtests               [run:backtest + quant_backtest]
 *   - POST /api/open/v1/backtests/run           [run:backtest + quant_backtest + 配额守卫]
 *   - GET  /api/open/v1/backtests/:runId/evidence [run:backtest + quant_backtest + 归属隔离]
 *   - POST /api/open/v1/drafts/proposals        [propose:draft，默认关闭，只入待审草稿收件箱]
 *   - GET  /api/open/v1/drafts/proposals        [read:kb 或 propose:draft，只读]
 *
 * 所有只读接口严格零目录创建、零文件写入。
 */

const { onlineEdition } = require('../online-approval.cjs');
const { resolveIntelReplayOptions } = require('./phase3-intel-routes.cjs');
const { extractMergedReplaySignals } = require('../replay-signals.cjs');
const {
  OPEN_API_SCOPES,
  SCOPE_METADATA,
  openApiError,
  assertRestoreRecoveryCleanForStateDir,
  isDraftProposalEnabled,
  resolveWorkspaceContextReadOnly,
  assertWorkspaceHeaderOrTargetMatches,
  createBacktestQuotaGuard,
  checkScopedEntitlement,
  authorizeScopedAccess,
  listPendingDraftProposals,
  issueScopedToken,
  listScopedTokens,
  revokeScopedToken,
  extractBearerTokenFromReq,
} = require('../open-api-auth.cjs');
const {
  getExposedMcpTools,
  createWorkbenchToolExecutors,
} = require('../mcp-server.cjs');

const OPEN_API_PREFIX = '/api/open/v1';
const TOKEN_ALIAS_PREFIX = '/api/open-api';
const MAX_OPEN_API_BODY_BYTES = 512 * 1024;

const defaultQuotaGuard = createBacktestQuotaGuard();

function defaultBuildCorsHeaders() {
  return {};
}

function defaultSendJson(res, status, data, req = null, corsFn = defaultBuildCorsHeaders) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    ...corsFn(req),
  });
  res.end(body);
}

async function defaultReadJsonBody(req, maxBytes = MAX_OPEN_API_BODY_BYTES) {
  const limit = Math.max(1024, Number(maxBytes) || MAX_OPEN_API_BODY_BYTES);
  const declared = Number(req.headers?.['content-length']);
  let exceeded = Number.isFinite(declared) && declared > limit;
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > limit) {
      exceeded = true;
      chunks.length = 0;
      continue;
    }
    if (!exceeded) chunks.push(buf);
  }
  if (exceeded) {
    throw openApiError(413, 'PAYLOAD_TOO_LARGE', `请求体超过 ${limit} 字节限制`);
  }
  if (total === 0) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw openApiError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
    }
    return parsed;
  } catch (err) {
    if (err?.openApiError) throw err;
    throw openApiError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
  }
}

function decodeHeaderWorkspace(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  try {
    return decodeURIComponent(raw.trim());
  } catch {
    return raw.trim();
  }
}

function assertLocalWorkbenchOrigin(req) {
  const origin = String(req?.headers?.origin || '').trim();
  if (!origin) return;
  const host = String(req?.headers?.host || '').trim();
  if (host && (origin === `http://${host}` || origin === `https://${host}`)) return;
  if (/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin)) return;
  throw openApiError(403, 'CROSS_ORIGIN_DENIED', '令牌管理操作仅允许在本机工作台同源上下文执行');
}

function sendOpenApiError(res, sendJson, req, err) {
  const status = Number.isInteger(err?.statusCode) ? err.statusCode : 500;
  const code = err?.code || (status === 413 ? 'PAYLOAD_TOO_LARGE' : 'INTERNAL_ERROR');
  const message =
    err?.publicError || err?.openApiError || err?.backupError || status < 500
      ? err.message
      : '处理 Open API 请求失败';
  sendJson(
    res,
    status,
    {
      ok: false,
      code,
      error: message,
      ...(err?.approvalState ? { approvalState: err.approvalState } : {}),
      ...(err?.feature ? { feature: err.feature, requiredTier: err.requiredTier } : {}),
      ...(err?.reason ? { reason: err.reason } : {}),
      ...(err?.blocked ? { blocked: true, replayMuted: Boolean(err.replayMuted) } : {}),
      ...(err?.recovery ? { recovery: err.recovery } : {}),
    },
    req
  );
}

function parseKindsQuery(raw) {
  if (!raw) return undefined;
  return String(raw)
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isValidCalendarYmd(raw) {
  if (typeof raw !== 'string') return false;
  const s = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function collectNonEmptyValues(raw) {
  if (Array.isArray(raw)) return raw.flatMap(collectNonEmptyValues);
  if (raw === undefined || raw === null) return [];
  const s = String(raw).trim();
  return s ? [s] : [];
}

function resolveMarketReplayOptions(req, parsedUrl) {
  const signals = extractMergedReplaySignals(req, parsedUrl);
  if (signals.replaySignalInvalid) {
    throw openApiError(400, 'INVALID_REPLAY_SIGNAL', '回放标记含有无法解析的取值');
  }
  if (signals.replaySignalConflict) {
    throw openApiError(
      400,
      'REPLAY_SIGNAL_CONFLICT',
      '回放标记冲突：请求中同时包含相反的 replayActive / isReplaying / X-SRW-Replaying 取值'
    );
  }
  const hdrs = req?.headers || {};
  const sp = parsedUrl?.searchParams;
  const headerDates = [
    ...collectNonEmptyValues(hdrs['x-srw-asof-date']),
    ...collectNonEmptyValues(hdrs['x-srw-asof']),
  ];
  const queryDates = [
    ...collectNonEmptyValues(sp ? sp.getAll('asOfDate') : []),
    ...collectNonEmptyValues(sp ? sp.getAll('replayAsOfDate') : []),
  ];
  const allDates = [...headerDates, ...queryDates];
  for (const val of allDates) {
    if (!isValidCalendarYmd(val)) {
      throw openApiError(
        400,
        'INVALID_ASOF_DATE',
        `无效的截面日期「${val}」，asOfDate / X-SRW-AsOf-Date 须为有效 YYYY-MM-DD 格式`
      );
    }
  }
  const uniqueDates = [...new Set(allDates)];
  if (uniqueDates.length > 1) {
    throw openApiError(
      400,
      'ASOF_DATE_CONFLICT',
      `回放截点冲突：请求头 X-SRW-AsOf-Date 与查询参数 asOfDate 日期不一致（${uniqueDates.join(' vs ')}）`
    );
  }
  const asOfDate = uniqueDates[0] || undefined;
  if (signals.replayActive && !asOfDate) {
    throw openApiError(
      400,
      'REPLAY_ASOF_REQUIRED',
      '历史回溯模式下必须提供有效截面日期 asOfDate 或请求头 X-SRW-AsOf-Date'
    );
  }
  return {
    ...(asOfDate ? { asOfDate } : {}),
    ...(signals.replayActive || asOfDate ? { replayActive: true } : {}),
  };
}

function decodeRouteParam(raw, code, label) {
  try {
    const val = decodeURIComponent(raw);
    if (!val.trim()) throw new Error('empty');
    return val.trim();
  } catch {
    throw openApiError(400, code, `无效的${label}`);
  }
}

function extractRequestApiToken(req) {
  const rawApi = Array.isArray(req?.headers?.['x-srw-api-token'])
    ? String(req.headers['x-srw-api-token'][0] || '').trim()
    : String(req?.headers?.['x-srw-api-token'] || '').trim();
  const rawOpenApi = Array.isArray(req?.headers?.['x-srw-open-api-token'])
    ? String(req.headers['x-srw-open-api-token'][0] || '').trim()
    : String(req?.headers?.['x-srw-open-api-token'] || '').trim();
  if (rawApi && rawOpenApi && rawApi !== rawOpenApi) {
    throw openApiError(
      400,
      'CONFLICTING_API_TOKEN_HEADERS',
      '请求同时提供了不一致的 X-SRW-Api-Token 与 X-SRW-Open-Api-Token 请求头'
    );
  }
  const token = extractBearerTokenFromReq(req);
  if (token) return token;
  return rawOpenApi || rawApi || '';
}

function buildAuthOptions(req, parsedUrl, ctx, requiredScope) {
  const allowDraft = isDraftProposalEnabled(ctx);
  const workspace = resolveWorkspaceContextReadOnly({
    workspaceId: ctx.workspaceId,
    workspaceRoot: ctx.workspaceRoot,
    stateDir: ctx.stateDir,
  });

  // 核对请求头 / 查询参数中的 workspace 期望归属，防工作区切换串扰
  const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
  const queryWs = parsedUrl.searchParams.get('workspaceId') || '';
  if (headerWs) assertWorkspaceHeaderOrTargetMatches(headerWs, workspace);
  if (queryWs) assertWorkspaceHeaderOrTargetMatches(queryWs, workspace);

  const token = extractRequestApiToken(req);
  const requireOnlineApproval =
    typeof ctx.requireOnlineApproval === 'boolean'
      ? ctx.requireOnlineApproval
      : Boolean(ctx.onlineAccess || onlineEdition);
  const verifyPrincipalLive =
    typeof ctx.verifyPrincipalLive === 'function'
      ? ctx.verifyPrincipalLive
      : typeof ctx.onlineAccess?.verifyPrincipalLiveForGrant === 'function'
      ? ctx.onlineAccess.verifyPrincipalLiveForGrant
      : undefined;
  return {
    req,
    verifiedGrant: req?.__srwVerifiedApprovalGrant || null,
    token,
    channel: 'open_api',
    requiredScope,
    workspaceId: workspace.workspaceId,
    workspaceRoot: workspace.workspaceRoot,
    stateDir: workspace.stateDir,
    storePath: ctx.storePath,
    allowDraft,
    requireOnlineApproval,
    verifyPrincipalLive,
    liveVerifyUrl: ctx.liveVerifyUrl,
    licenseStatus: ctx.licenseStatus,
    approvalCacheTtlMs: ctx.approvalCacheTtlMs,
    nowMs: ctx.nowMs,
  };
}

/**
 * 处理 /api/open/v1/* 与 /api/open-api/tokens* 路由
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {object} ctx
 * @returns {Promise<boolean>}
 */
async function handleOpenApiRoutes(req, res, ctx = {}) {
  const parsedUrl = ctx.parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
  const pathname = ctx.pathname || parsedUrl.pathname;

  const isV1 = pathname === OPEN_API_PREFIX || pathname.startsWith(OPEN_API_PREFIX + '/');
  const isTokenAlias =
    pathname === `${TOKEN_ALIAS_PREFIX}/tokens` ||
    pathname.startsWith(`${TOKEN_ALIAS_PREFIX}/tokens/`);
  if (!isV1 && !isTokenAlias) return false;

  const corsFn = typeof ctx.buildCorsHeaders === 'function' ? ctx.buildCorsHeaders : defaultBuildCorsHeaders;
  const sendJson =
    typeof ctx.sendJson === 'function'
      ? (r, status, payload, request) => ctx.sendJson(r, status, payload, request)
      : (r, status, payload, request) => defaultSendJson(r, status, payload, request, corsFn);
  const readBody =
    typeof ctx.readJsonBody === 'function'
      ? async (r, maxBytes) => {
          try {
            const parsed = await ctx.readJsonBody(r, maxBytes || MAX_OPEN_API_BODY_BYTES);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
              throw openApiError(400, 'INVALID_JSON', '请求体须为合法 JSON 对象');
            }
            return parsed;
          } catch (err) {
            if (err?.openApiError || err?.code === 'WORKSPACE_RECOVERY_REQUIRED' || err?.statusCode === 503) {
              throw err;
            }
            if (err?.statusCode === 413 || /超过.*限制|too large/i.test(String(err?.message || ''))) {
              throw openApiError(413, 'PAYLOAD_TOO_LARGE', err.message || '请求体超过大小限制');
            }
            throw openApiError(400, 'INVALID_JSON', err?.message || '无效的 JSON 请求体');
          }
        }
      : defaultReadJsonBody;

  const method = String(req.method || 'GET').toUpperCase();
  const subPath = isV1
    ? pathname.slice(OPEN_API_PREFIX.length)
    : pathname.slice(TOKEN_ALIAS_PREFIX.length);
  const allowDraft = isDraftProposalEnabled(ctx);
  const quotaGuard = ctx.quotaGuard || defaultQuotaGuard;
  const runner = createWorkbenchToolExecutors({
    services: ctx.services,
    quotaGuard,
    editionInfo: ctx.editionInfo,
    jobPollIntervalMs: ctx.jobPollIntervalMs,
  });

  try {
    // -----------------------------------------------------------------------
    // 1. Token 管理端：签发 / 列表 / 实时撤销 / 令牌自检
    // -----------------------------------------------------------------------
    if (subPath === '/tokens/verify' && method === 'GET') {
      const auth = await authorizeScopedAccess(buildAuthOptions(req, parsedUrl, ctx, null));
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          approvalState: auth.approvalState,
          workspaceId: auth.workspace.workspaceId,
          grant: auth.grant,
        },
        req
      );
      return true;
    }

    if ((subPath === '/tokens' || subPath === '/tokens/') && method === 'GET') {
      const workspace = resolveWorkspaceContextReadOnly({
        workspaceId: ctx.workspaceId,
        workspaceRoot: ctx.workspaceRoot,
        stateDir: ctx.stateDir,
      });
      assertRestoreRecoveryCleanForStateDir('open-api.tokens.list', workspace.stateDir);
      const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
      if (headerWs) assertWorkspaceHeaderOrTargetMatches(headerWs, workspace);
      const ent = checkScopedEntitlement({
        channel: 'open_api',
        licenseStatus: ctx.licenseStatus,
        stateDir: workspace.stateDir,
      });
      if (!ent.allowed) {
        sendJson(res, ent.statusCode || 402, ent, req);
        return true;
      }
      const listed = listScopedTokens({
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.workspaceRoot,
        stateDir: workspace.stateDir,
        storePath: ctx.storePath,
        includeRevoked: parsedUrl.searchParams.get('includeRevoked') !== 'false',
        nowMs: ctx.nowMs,
      });
      sendJson(res, 200, { ok: true, workspaceId: workspace.workspaceId, grants: listed.grants }, req);
      return true;
    }

    if ((subPath === '/tokens' || subPath === '/tokens/') && method === 'POST') {
      assertLocalWorkbenchOrigin(req);
      const workspace = resolveWorkspaceContextReadOnly({
        workspaceId: ctx.workspaceId,
        workspaceRoot: ctx.workspaceRoot,
        stateDir: ctx.stateDir,
      });
      assertRestoreRecoveryCleanForStateDir('open-api.tokens.issue', workspace.stateDir);
      const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
      if (headerWs) assertWorkspaceHeaderOrTargetMatches(headerWs, workspace);

      const body = await readBody(req, MAX_OPEN_API_BODY_BYTES);
      if (body.workspaceId) assertWorkspaceHeaderOrTargetMatches(body.workspaceId, workspace);

      const requireOnline =
        typeof ctx.requireOnlineApproval === 'boolean'
          ? ctx.requireOnlineApproval
          : Boolean(ctx.onlineAccess || onlineEdition);

      let emailPrincipal = body.emailPrincipal;
      let approvalState = body.approvalState;
      if (ctx.onlineAccess) {
        const verified = req.__srwApprovedPrincipal || (await ctx.onlineAccess.getSessionIdentity(req));
        if (!verified || verified.status !== 'approved') {
          const st = verified?.status || 'signed_out';
          const code = st === 'unavailable' ? 503 : st === 'pending' || st === 'revoked' ? 403 : 401;
          sendJson(
            res,
            code,
            {
              ok: false,
              code: 'ONLINE_APPROVAL_REQUIRED',
              approvalState: st === 'unavailable' ? 'service_unavailable' : st === 'signed_out' || st === 'expired' ? 'unauthenticated' : st,
              error: '在线审批模式下须由已批准账户签发 Open API 令牌',
            },
            req
          );
          return true;
        }
        emailPrincipal = verified.email;
        approvalState = 'approved';
      }

      const issued = issueScopedToken(
        {
          emailPrincipal,
          workspaceId: workspace.workspaceId,
          scopes: body.scopes,
          label: body.label,
          ttlSeconds: body.ttlSeconds,
          expiresAt: body.expiresAt,
          approvalState,
          requiresOnlineApproval: requireOnline,
          metadata: body.metadata,
        },
        {
          workspaceId: workspace.workspaceId,
          workspaceRoot: workspace.workspaceRoot,
          stateDir: workspace.stateDir,
          storePath: ctx.storePath,
          allowDraft,
          requireOnlineApproval: requireOnline,
          licenseStatus: ctx.licenseStatus,
          nowMs: ctx.nowMs,
        }
      );

      sendJson(res, 201, issued, req);
      return true;
    }

    const revokePostMatch = /^\/tokens\/([^/]+)\/revoke$/.exec(subPath);
    const revokeDeleteMatch = /^\/tokens\/([^/]+)$/.exec(subPath);
    if ((method === 'POST' && revokePostMatch) || (method === 'DELETE' && revokeDeleteMatch)) {
      assertLocalWorkbenchOrigin(req);
      const workspace = resolveWorkspaceContextReadOnly({
        workspaceId: ctx.workspaceId,
        workspaceRoot: ctx.workspaceRoot,
        stateDir: ctx.stateDir,
      });
      assertRestoreRecoveryCleanForStateDir('open-api.tokens.revoke', workspace.stateDir);
      const headerWs = decodeHeaderWorkspace(req?.headers?.['x-srw-workspace']);
      if (headerWs) assertWorkspaceHeaderOrTargetMatches(headerWs, workspace);
      const ent = checkScopedEntitlement({
        channel: 'open_api',
        licenseStatus: ctx.licenseStatus,
        stateDir: workspace.stateDir,
      });
      if (!ent.allowed) {
        sendJson(res, ent.statusCode || 402, ent, req);
        return true;
      }
      const tokenId = decodeRouteParam((revokePostMatch || revokeDeleteMatch)[1], 'INVALID_TOKEN_ID', '令牌 ID');
      const body = method === 'POST' ? await readBody(req, 16 * 1024) : {};
      const revoked = revokeScopedToken(tokenId, body.reason || 'revoked_via_open_api', {
        workspaceId: workspace.workspaceId,
        workspaceRoot: workspace.workspaceRoot,
        stateDir: workspace.stateDir,
        storePath: ctx.storePath,
        nowMs: ctx.nowMs,
      });
      sendJson(res, 200, revoked, req);
      return true;
    }

    // 以下端点仅属于 /api/open/v1/*
    if (!isV1) return false;

    // -----------------------------------------------------------------------
    // 2. 元数据接口：GET /api/open/v1/meta
    // -----------------------------------------------------------------------
    if (method === 'GET' && subPath === '/meta') {
      const auth = await authorizeScopedAccess(buildAuthOptions(req, parsedUrl, ctx, null));
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          workspaceId: auth.workspace.workspaceId,
          draftEnabled: allowDraft,
          scopes: OPEN_API_SCOPES,
          scopeMetadata: SCOPE_METADATA,
          grantedScopes: auth.grant.scopes,
          backtestQuota: quotaGuard.getStatus(auth.workspace),
          tools: getExposedMcpTools({ allowDraft }).map((t) => ({
            name: t.name,
            scope: t.annotations.requiredScope,
            readOnly: t.annotations.readOnlyHint,
          })),
        },
        req
      );
      return true;
    }

    // -----------------------------------------------------------------------
    // 3. 分级工具路由表辅助执行器
    // -----------------------------------------------------------------------
    async function dispatchTool(requiredScope, toolName, argsOrBuilder, successStatus = 200) {
      const auth = await authorizeScopedAccess(buildAuthOptions(req, parsedUrl, ctx, requiredScope));
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      const args = typeof argsOrBuilder === 'function' ? argsOrBuilder() : argsOrBuilder;
      const payload = await runner.execute(toolName, args, {
        workspace: auth.workspace,
        grant: auth.grant,
        license: auth.license,
        channel: 'open_api',
        dataDir: ctx.dataDir,
        runsDir: ctx.runsDir,
      });
      const status =
        payload && payload.ok === false && Number.isInteger(payload.statusCode)
          ? payload.statusCode
          : successStatus;
      sendJson(res, status, payload, req);
      return true;
    }

    // read:kb
    if (method === 'GET' && subPath === '/kb/search') {
      return await dispatchTool('read:kb', 'srw_search_kb', {
        query: parsedUrl.searchParams.get('query') ?? parsedUrl.searchParams.get('q') ?? '',
        kinds: parseKindsQuery(parsedUrl.searchParams.get('kinds')),
        ticker: parsedUrl.searchParams.get('ticker') || '',
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
      });
    }

    const cardMatch = /^\/kb\/cards\/([^/]+)$/.exec(subPath);
    if (method === 'GET' && cardMatch) {
      const cardId = decodeRouteParam(cardMatch[1], 'INVALID_CARD_ID', '卡片编号');
      return await dispatchTool('read:kb', 'srw_get_card', {
        cardId,
        kind: parsedUrl.searchParams.get('kind') || undefined,
      });
    }

    if (method === 'GET' && subPath === '/kb/anchors') {
      return await dispatchTool('read:kb', 'srw_list_anchors', {
        asOfDate: parsedUrl.searchParams.get('asOfDate') || undefined,
        status: parsedUrl.searchParams.get('status') || undefined,
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
      });
    }

    if (method === 'GET' && subPath === '/kb/daily-review') {
      return await dispatchTool('read:kb', 'srw_get_daily_review', {
        date: parsedUrl.searchParams.get('date') || undefined,
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
      });
    }

    // read:market
    if (method === 'GET' && subPath === '/market/quote-kline') {
      return await dispatchTool('read:market', 'srw_get_quote_kline', () => ({
        symbol: parsedUrl.searchParams.get('symbol') || '',
        timeframe: parsedUrl.searchParams.get('timeframe') || '1d',
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
        ...resolveMarketReplayOptions(req, parsedUrl),
      }));
    }

    if (method === 'GET' && subPath === '/market/temperature') {
      return await dispatchTool('read:market', 'srw_get_market_temperature', () => ({
        indexCode: parsedUrl.searchParams.get('indexCode') || undefined,
        ...resolveMarketReplayOptions(req, parsedUrl),
      }));
    }

    // read:research
    if (method === 'GET' && subPath === '/research/company') {
      return await dispatchTool('read:research', 'srw_get_company_research', {
        query: parsedUrl.searchParams.get('query') || parsedUrl.searchParams.get('symbol') || '',
        view: parsedUrl.searchParams.get('view') || 'summary',
        refresh: parsedUrl.searchParams.get('refresh') === 'true',
      });
    }

    if (method === 'GET' && ['/research/qa', '/research/investor-qa'].includes(subPath)) {
      return await dispatchTool('read:research', 'srw_query_investor_qa', {
        symbol: parsedUrl.searchParams.get('symbol') || undefined,
        ...resolveIntelReplayOptions(req, parsedUrl),
        cutoffIso: parsedUrl.searchParams.get('cutoffIso') || undefined,
        includeRebuilt: parsedUrl.searchParams.get('includeRebuilt') === 'true',
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
      });
    }

    // run:backtest
    if (method === 'GET' && (subPath === '/backtests' || subPath === '/backtests/')) {
      return await dispatchTool('run:backtest', 'srw_list_backtests', {
        asOfDate: parsedUrl.searchParams.get('asOfDate') || undefined,
        limit: parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : undefined,
      });
    }

    if (method === 'POST' && subPath === '/backtests/run') {
      const auth = await authorizeScopedAccess(buildAuthOptions(req, parsedUrl, ctx, 'run:backtest'));
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      const body = await readBody(req, MAX_OPEN_API_BODY_BYTES);
      const replaySignals = extractMergedReplaySignals(req, parsedUrl, body);
      if (replaySignals.replayActive) {
        throw openApiError(
          403,
          'REPLAY_ACTION_BLOCKED',
          '历史回溯模式下禁止通过 Open API 发起实时策略回测任务',
          { blocked: true, replayMuted: true, replaySignals }
        );
      }
      const payload = await runner.execute('srw_run_backtest', body, {
        workspace: auth.workspace,
        grant: auth.grant,
        license: auth.license,
        channel: 'open_api',
        dataDir: ctx.dataDir,
        runsDir: ctx.runsDir,
      });
      sendJson(res, 202, payload, req);
      return true;
    }

    const btEvidMatch = /^\/backtests\/([^/]+)\/evidence$/.exec(subPath);
    if (method === 'GET' && btEvidMatch) {
      const runId = decodeRouteParam(btEvidMatch[1], 'INVALID_RUN_ID', '回测归档 ID');
      return await dispatchTool('run:backtest', 'srw_get_backtest_evidence', { runId });
    }

    // propose:draft
    if (method === 'POST' && (subPath === '/drafts/proposals' || subPath === '/drafts/proposals/')) {
      const auth = await authorizeScopedAccess(buildAuthOptions(req, parsedUrl, ctx, 'propose:draft'));
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      const body = await readBody(req, MAX_OPEN_API_BODY_BYTES);
      const payload = await runner.execute('srw_submit_draft_proposal', body, {
        workspace: auth.workspace,
        grant: auth.grant,
        license: auth.license,
        channel: 'open_api',
        dataDir: ctx.dataDir,
        runsDir: ctx.runsDir,
      });
      sendJson(res, 201, payload, req);
      return true;
    }

    if (method === 'GET' && (subPath === '/drafts/proposals' || subPath === '/drafts/proposals/')) {
      // 允许 read:kb 或 propose:draft（若已开启）只读查看待审草稿收件箱
      const baseOpts = buildAuthOptions(req, parsedUrl, ctx, null);
      const auth = await authorizeScopedAccess(baseOpts);
      if (!auth.allowed) {
        sendJson(res, auth.statusCode || 403, auth, req);
        return true;
      }
      const granted = Array.isArray(auth.grant?.scopes) ? auth.grant.scopes : [];
      if (!granted.includes('read:kb') && !granted.includes('propose:draft')) {
        sendJson(
          res,
          403,
          {
            ok: false,
            code: 'INSUFFICIENT_SCOPE',
            error: '查看待审草稿列表需要 read:kb 或 propose:draft 权限范围',
          },
          req
        );
        return true;
      }
      const limit = parsedUrl.searchParams.get('limit') ? Number(parsedUrl.searchParams.get('limit')) : 50;
      const listed = listPendingDraftProposals({ workspace: auth.workspace, limit });
      sendJson(res, 200, listed, req);
      return true;
    }

    sendJson(res, 404, { ok: false, code: 'OPEN_API_ROUTE_NOT_FOUND', error: `未找到 Open API 路由: ${method} ${pathname}` }, req);
    return true;
  } catch (err) {
    sendOpenApiError(res, sendJson, req, err);
    return true;
  }
}

/**
 * 路由注册辅助（兼容数组注册表与工厂绑定两种调用方式）。
 */
function registerOpenApiRoutes(registryOrDefaults = {}, maybeDefaults = {}) {
  const isRegistry = Array.isArray(registryOrDefaults);
  const defaults = isRegistry ? (maybeDefaults || {}) : (registryOrDefaults || {});
  const quotaGuard = defaults.quotaGuard || createBacktestQuotaGuard(defaults.backtestQuota);
  const boundHandle = (req, res, reqCtx = {}) =>
    handleOpenApiRoutes(req, res, { ...defaults, quotaGuard, ...reqCtx });

  const descriptor = {
    name: 'open-api',
    prefix: OPEN_API_PREFIX,
    aliases: [`${TOKEN_ALIAS_PREFIX}/tokens`],
    handle: boundHandle,
  };

  if (isRegistry) {
    registryOrDefaults.push(descriptor);
  }
  return descriptor;
}

module.exports = {
  OPEN_API_PREFIX,
  TOKEN_ALIAS_PREFIX,
  handleOpenApiRoutes,
  registerOpenApiRoutes,
};
