'use strict';

/**
 * 工作台探针模式请求级默认拒绝门控（严格 Opt-In：仅 SRW_PROBE_MODE === '1' 时激活）
 *
 * 设计红线：
 * 1. 未设置 SRW_PROBE_MODE=1 时所有函数均为无副作用直通，零影响正常生产/开发模式。
 * 2. 激活后默认拒绝一切非显式白名单路由，返回 HTTP 403 { ok: false, code: 'PROBE_MODE_BLOCKED', probeMode: true, method, pathname }。
 * 3. 在 server/index.cjs 读取持久化 Webhook Token 之前硬拒 /api/feeds/ingest*（仍保留 Host 与写校验头）。
 * 4. 离线模式（offline，默认）拦截 /api/market-temp/overview 返回确定性安全夹具响应，绝不触发外网或挂起。
 * 5. 离线允许 4 个纯本地 AI POST 契约：
 *    - /api/ai/daily-review/prompt
 *    - /api/ai/judgment/prompt（经共用单次 readJsonBody 强制校验 body.enableWebResearch === false，否则 403）
 *    - /api/ingest/prompt
 *    - /api/evidence/check
 * 6. intraday_live 仅在显式设置 SRW_PROBE_PROFILE=intraday_live 时追加盘中实时只读白名单。
 */

function isProbeMode() {
  return process.env.SRW_PROBE_MODE === '1';
}

function getProbeProfile() {
  if (!isProbeMode()) return null;
  const raw = String(process.env.SRW_PROBE_PROFILE || '').trim().toLowerCase();
  if (raw === 'intraday_live') return 'intraday_live';
  return 'offline';
}

function getProbeRunId() {
  const raw = String(process.env.SRW_PROBE_RUN_ID || process.env.SRW_RUN_ID || '').trim();
  return raw || null;
}

function isFeedIngestWritePath(pathname) {
  const p = String(pathname || '');
  return p === '/api/feeds/ingest' || p.startsWith('/api/feeds/ingest/') || p === '/api/feeds/ingest-test';
}

/**
 * 在 index.cjs 读取持久化 Webhook Token（isValidExternalBearerFeedRequest）之前提前拦截 /api/feeds/ingest*。
 */
function isEarlyBlockedFeedRequest(pathname) {
  if (!isProbeMode()) return false;
  return isFeedIngestWritePath(pathname);
}

function buildProbeBlockedPayload(req, pathname, reason = 'route_not_allowed_in_probe_mode') {
  const method = String(req?.method || 'GET').toUpperCase();
  const cleanPath = String(pathname || '');
  const probeProfile = getProbeProfile() || 'offline';
  return {
    ok: false,
    code: 'PROBE_MODE_BLOCKED',
    probeMode: true,
    probeProfile,
    method,
    pathname: cleanPath,
    reason,
    error: `探针模式（${probeProfile}）已阻断请求：${method} ${cleanPath}`,
  };
}

function sendProbeBlocked(res, req, pathname, reason, sendJson) {
  const payload = buildProbeBlockedPayload(req, pathname, reason);
  return sendJson(res, 403, payload, req);
}

// 首屏与壳层只读 11 项（完整覆盖 App.tsx 全部壳层只读接口 + /api/app/license + /api/app/eula）
const SHELL_READONLY_GET_ROUTES = Object.freeze([
  '/api/workspace',
  '/api/audit',
  '/api/ai/config',
  '/api/jobs',
  '/api/app/profile',
  '/api/app/license',
  '/api/app/eula',
  '/api/brand',
  '/api/data-sources',
  '/api/watchlist',
  '/api/workbench/sidebar-summary',
]);

// 18 页离线业务只读白名单（逐页核对 src/App.tsx、src/contexts/*、src/pages/*.tsx、src/components/* 与后端实装 GET 路由）
// 注意：源码未注册 GET /api/intel/config、GET /api/trades、GET /api/signals，严禁加入；
//       /api/v4/events 为实装 SSE 路由，保留 /api/events 作为兼容只读别名（与 probe-mode.test.cjs 对齐）。
const PAGE_READONLY_GET_ROUTES = Object.freeze([
  // Dashboard & Market Temperature（/api/market-temp/overview 与 /api/market/bottom-diagnostics 在 offline 模式走安全夹具响应，不触发外网）
  '/api/preflight',
  '/api/market-temp/overview',
  '/api/market-temp/post-close-progress',
  '/api/market-temp/shadow-observation',
  '/api/market/bottom-diagnostics',
  // SSE Event Stream & Workspace On-Demand Search / Card Detail
  '/api/v4/events',
  '/api/events',
  '/api/workspace/search',
  // Industry Studio & Knowledge Base（Methodology / Cognition / Maintenance）
  '/api/industry-studio/list',
  '/api/kb/playbooks',
  '/api/kb/playbooks/read',
  '/api/kb/topics',
  '/api/kb/stale',
  '/api/kb/ssot/parity',
  '/api/kb/hlg-status',
  '/api/kb/citation-verifications',
  '/api/kb/search',
  '/api/kb/card/timeline',
  '/api/archive-doc',
  // Memory & Observability
  '/api/memory/overview',
  '/api/memory/markdown',
  '/api/observability/pipeline',
  '/api/observability/ai-usage',
  // Quant / Backtest Lab / Iteration & Frozen Veto Ledgers
  '/api/quant/env',
  '/api/quant/accel/status',
  '/api/quant/data/summary',
  '/api/quant/data/universe-coverage',
  '/api/quant/runs',
  '/api/quant/strategies',
  '/api/quant/templates',
  '/api/quant/published-strategies',
  '/api/quant/snapshots/stats',
  '/api/quant/iteration-ledger/families',
  '/api/quant/frozen-rankings',
  '/api/quant/frozen-rankings/three-channel-veto-audit',
  // Anchors / Judgments / Veto / Trades / Execution / Ledger / Evidence / Demo
  '/api/anchors/overview',
  '/api/judgments/tracker',
  '/api/veto-ledger',
  '/api/trades/analytics',
  '/api/execution/slot',
  '/api/daily-review/html',
  '/api/session-tracker/day',
  '/api/evidence-snapshots',
  '/api/demo/market-packet',
  // Watchlist / Charts / Technical / Signals / Hunter / Short-Term Local Configs（纯本地只读实装路由）
  '/api/watchlist/groups',
  '/api/watchlist/local-coverage',
  '/api/chart/drawings',
  '/api/technical/rules',
  '/api/technical/sentiment-chain',
  '/api/regulatory-watchlist',
  '/api/signals/catalog',
  '/api/signals/tasks',
  '/api/signals/stream',
  '/api/hunter/tasks',
  '/api/short-term/trend-highboards/config',
  '/api/short-term/themes/custom',
  // Intel / Ingest / Bot / Scheduler / Backfill / Quick Notes / Maintenance / Replay
  '/api/intel/overview',
  '/api/intel/catalyst-pool',
  '/api/intel/evening-board',
  '/api/feeds/ingested',
  '/api/ingest/vision-status',
  '/api/ingest/hlg/status',
  '/api/ingest/hlg/graph',
  '/api/bot/state',
  '/api/bot/watch/state',
  '/api/scheduler/status',
  '/api/delayed-backfill/proposals',
  '/api/quick-notes',
  '/api/backups',
  '/api/backups/volumes/recovery-status',
  '/api/backups/recovery/status',
  '/api/maintenance/audit-trail',
  '/api/v4/replay/dates',
]);

const WORKSPACE_CARD_DETAIL_GET_RE = /^\/api\/workspace\/card\/[a-zA-Z_]+\/[^/]+$/;
const QUANT_RUN_DETAIL_GET_RE = /^\/api\/quant\/runs\/[a-zA-Z0-9_-]+$/;
const QUANT_ITERATION_FAMILY_DETAIL_GET_RE = /^\/api\/quant\/iteration-ledger\/families\/[\w-]+$/;
const EVIDENCE_SNAPSHOT_READ_GET_RE = /^\/api\/evidence-snapshots\/(?:blobs\/[a-f0-9]{64}|[a-zA-Z0-9_-]+)$/;
const KB_CARD_TIMELINE_GET_RE = /^\/api\/kb\/card\/[^/]+\/timeline$/;

const OFFLINE_READONLY_GET_PATTERNS = Object.freeze([
  WORKSPACE_CARD_DETAIL_GET_RE,
  QUANT_RUN_DETAIL_GET_RE,
  QUANT_ITERATION_FAMILY_DETAIL_GET_RE,
  EVIDENCE_SNAPSHOT_READ_GET_RE,
  KB_CARD_TIMELINE_GET_RE,
]);

const OFFLINE_READONLY_GET_SET = new Set([
  ...SHELL_READONLY_GET_ROUTES,
  ...PAGE_READONLY_GET_ROUTES,
]);

// 4 个离线 AI 契约 POST 路由（均不触发模型推理与外网请求）
const OFFLINE_CONTRACT_POST_SET = new Set([
  '/api/ai/daily-review/prompt',
  '/api/ai/judgment/prompt',
  '/api/ingest/prompt',
  '/api/evidence/check',
]);

// intraday_live 在 offline 只读白名单上额外仅放行的盘中实时只读接口
const INTRADAY_LIVE_EXTRA_GET_SET = new Set([
  '/api/watchlist/live',
  '/api/watchlist/detail',
  '/api/v4/security/chart',
  '/api/market/global-overview',
  '/api/market/ticker-strip',
  '/api/market/bottom-diagnostics',
  '/api/market-temp/intraday',
  '/api/market-temp/overview',
  '/api/market-temp/summary',
  '/api/market-temp/path-stats',
  '/api/etf/flow-dashboard',
  '/api/etf/theme-intraday',
  '/api/etf/detail',
  '/api/short-term/dashboard',
  '/api/short-term/ladder',
  '/api/short-term/clouds',
  '/api/short-term/profit-effect',
  '/api/short-term/anomaly',
  '/api/short-term/rotation',
  '/api/short-term/dragon-tiger',
  '/api/short-term/themes-range',
  '/api/short-term/auction',
  '/api/short-term/hot-rank',
  '/api/short-term/news-feeds',
  '/api/short-term/sprite',
  '/api/short-term/trend-highboards',
  '/api/hunter/cycle-matrix',
  '/api/technical/analyze',
  '/api/technical/radar',
  '/api/intel/catalyst-pool',
  '/api/intel/evening-board',
  '/api/v4/three-channel/scan',
  '/api/trade/anchors',
]);

/**
 * 无条件硬阻断判定（offline 与 intraday_live 均在任何派生进程、发网、读 Token 或落盘前硬拒）
 * @returns {string | null} 命中阻断原因，未命中返回 null
 */
function getUnconditionalBlockReason(method, pathname, parsedUrl) {
  // 启动器内部接口
  if (pathname.startsWith('/api/launcher/')) {
    return 'launcher_route_blocked';
  }

  // 原生桌宠启动/召回/状态写及带 probe=1 的能力探测
  if (pathname === '/api/bot/launch-desktop-pet' || pathname === '/api/bot/native-pet/recall') {
    return 'native_pet_action_blocked';
  }
  if (pathname === '/api/bot/native-pet/status') {
    const probeParam = String(parsedUrl?.searchParams?.get('probe') || '').trim().toLowerCase();
    if (method !== 'GET' || (probeParam && probeParam !== '0' && probeParam !== 'false')) {
      return 'native_pet_probe_or_write_blocked';
    }
    return 'native_pet_status_blocked';
  }
  if (pathname.startsWith('/api/bot/native-pet/')) {
    return 'native_pet_route_blocked';
  }

  // 工作空间切换 / 新建 / 原生弹窗选目录
  if (
    pathname === '/api/app/workspace/switch' ||
    pathname === '/api/app/workspace/create' ||
    pathname === '/api/app/pick-folder'
  ) {
    return 'workspace_mutation_or_dialog_blocked';
  }

  // 第三方社区 / 雪球 / 微信 / 知识星球 / 任意网页抓取 / 情报采集运行
  if (
    pathname.startsWith('/api/xueqiu/') ||
    pathname === '/api/v4/watchlist/xueqiu-import' ||
    pathname.startsWith('/api/intel/wechat/') ||
    pathname.startsWith('/api/intel/zsxq/') ||
    pathname === '/api/intel/url-fetch' ||
    pathname === '/api/intel/run' ||
    pathname === '/api/intel/config' ||
    pathname === '/api/intel/candidate/status' ||
    pathname === '/api/intel/watermarks/reset'
  ) {
    return 'external_scraper_or_intel_mutation_blocked';
  }

  // 定时调度写/推送/手工触发 & 补跑触发 & 任务重试/取消
  if (
    pathname === '/api/scheduler/test-webhook' ||
    pathname === '/api/scheduler/config' ||
    pathname.startsWith('/api/scheduler/run-') ||
    pathname === '/api/observability/backfill/trigger' ||
    /^\/api\/(?:observability\/)?jobs\/[^/]+\/(?:retry|cancel)$/.test(pathname)
  ) {
    return 'scheduler_backfill_or_job_mutation_blocked';
  }

  // 量化同步 / 实时全市场选股 / 环境安装
  if (
    pathname.startsWith('/api/quant/data/sync') ||
    pathname === '/api/quant/universe/sync' ||
    pathname === '/api/quant/screen-live' ||
    pathname === '/api/quant/env/setup'
  ) {
    return 'quant_sync_or_live_screen_blocked';
  }

  // 数据源外网连通测试 / Webhook Token 暴露 / 推流入库
  if (
    pathname === '/api/data-sources/test' ||
    pathname === '/api/data-sources/webhook-token' ||
    isFeedIngestWritePath(pathname)
  ) {
    return 'data_source_test_token_or_feed_ingest_blocked';
  }

  // 三库写盘 / 备份恢复与 ZIP 导入
  if (
    pathname.startsWith('/api/mutate/') ||
    pathname.startsWith('/api/mutations/') ||
    pathname === '/api/backups/restore' ||
    pathname === '/api/backups/import-zip'
  ) {
    return 'library_mutation_or_backup_restore_blocked';
  }

  // 团子对话 / 审批 / 撤销 / 清空
  if (
    pathname === '/api/bot/chat' ||
    pathname === '/api/bot/approve' ||
    pathname === '/api/v4/bot/approve' ||
    pathname === '/api/bot/undo' ||
    pathname === '/api/v4/bot/undo-backup' ||
    pathname === '/api/bot/clear' ||
    pathname === '/api/v4/bot/clear'
  ) {
    return 'bot_chat_or_approval_blocked';
  }

  // 实时 AI 推理 / 文献转化任务启动
  if (
    pathname === '/api/ai/test' ||
    /^\/api\/ai\/.+\/(?:run|start)$/.test(pathname) ||
    /^\/api\/ingest\/(?:.+\/)?(?:run|start)$/.test(pathname)
  ) {
    return 'ai_or_ingest_live_run_blocked';
  }

  // 合规执行槽探测/写入
  if (pathname === '/api/execution/slot/probe') {
    return 'execution_slot_probe_blocked';
  }

  return null;
}

/**
 * 离线探针模式专用的 /api/market-temp/overview 确定性合成夹具响应（零外网请求、零挂起）。
 */
function buildOfflineMarketTempOverviewFixture(parsedUrl) {
  const rawMarket = String(parsedUrl?.searchParams?.get('market') || 'CN').trim().toUpperCase();
  const market = rawMarket === 'US' || rawMarket === 'HK' ? rawMarket : 'CN';
  const requestedIndex = String(parsedUrl?.searchParams?.get('index') || '').trim().toLowerCase();
  const asOfDate = '2026-12-03';
  const fetchedAt = '2026-12-03T15:00:00+08:00';

  const baseDates = [
    '2026-11-20',
    '2026-11-23',
    '2026-11-24',
    '2026-11-25',
    '2026-11-26',
    '2026-11-27',
    '2026-11-30',
    '2026-12-01',
    '2026-12-02',
    '2026-12-03',
  ];

  const defsByMarket = {
    CN: [
      { id: 'cn_all', code: '000985', secid: '1.000985', name: '中证全指（离线夹具）', close: 4820.5, pct: 0.42, temperature: 52.4 },
      { id: 'hs300', code: '000300', secid: '1.000300', name: '沪深300（离线夹具）', close: 3965.2, pct: 0.31, temperature: 49.8 },
    ],
    US: [
      { id: 'spx', code: 'SPX', secid: '100.SPX', name: '标普500（离线夹具）', close: 5980.0, pct: 0.25, temperature: 55.0 },
      { id: 'ndx', code: 'NDX', secid: '100.NDX', name: '纳斯达克100（离线夹具）', close: 20940.0, pct: 0.38, temperature: 57.2 },
    ],
    HK: [
      { id: 'hsi', code: 'HSI', secid: '100.HSI', name: '恒生指数（离线夹具）', close: 19820.0, pct: 0.18, temperature: 47.6 },
      { id: 'hstech', code: 'HSTECH', secid: '124.HSTECH', name: '恒生科技（离线夹具）', close: 4410.0, pct: 0.45, temperature: 51.1 },
    ],
  };

  const marketDefs = defsByMarket[market] || defsByMarket.CN;
  const indices = marketDefs.map((def) => {
    const sparkline = baseDates.map((d, idx) => ({
      date: d,
      temp: Number((def.temperature - 2.7 + idx * 0.3).toFixed(2)),
      close: Number((def.close * (0.985 + idx * 0.0016)).toFixed(2)),
    }));
    return {
      date: asOfDate,
      closeConfirmed: true,
      id: def.id,
      code: def.code,
      secid: def.secid,
      name: def.name,
      market,
      close: def.close,
      pct: def.pct,
      temperature: def.temperature,
      tempDelta: 0.3,
      state: '温和均衡',
      basis: 'composite',
      basisLabel: '离线探针合成夹具',
      basisSwitched: false,
      pScore: 52.0,
      bScore: 51.5,
      fScore: 54.0,
      contribP: 23.4,
      contribB: 18.03,
      contribF: 10.8,
      tempZone: 'neutral',
      tempZoneLabel: '温和均衡',
      coverage: { covered: 300, expected: 300, ratio: 1 },
      syncPoolId: null,
      sparkline,
    };
  });

  const selectedIndex = indices.find((x) => x.id === requestedIndex) || indices[0];
  const series = baseDates.map((d, idx) => {
    const tVal = Number((selectedIndex.temperature - 2.7 + idx * 0.3).toFixed(2));
    return {
      date: d,
      close: Number((selectedIndex.close * (0.985 + idx * 0.0016)).toFixed(2)),
      pct: Number((0.1 + (idx % 3) * 0.12).toFixed(2)),
      temperature: tVal,
      ema5: Number((tVal - 0.4).toFixed(2)),
      shortTermTemp: null,
      marker: null,
      markerLabel: null,
      basis: 'composite',
      basisLabel: '离线探针合成夹具',
      basisSwitched: false,
      pScore: 52.0,
      bScore: 51.5,
      fScore: 54.0,
      contribP: 23.4,
      contribB: 18.03,
      contribF: 10.8,
      tempZone: 'neutral',
      tempZoneLabel: '温和均衡',
    };
  });

  return {
    ok: true,
    probeMode: true,
    probeFixture: true,
    market,
    asOfDate,
    fetchedAt,
    selectedIndexId: selectedIndex.id,
    closeArchived: false,
    archivedCnTemperature: null,
    indices,
    selectedIndex,
    series,
    shortTermSentiment:
      market === 'CN'
        ? {
            available: false,
            temperature: null,
            delta: null,
            state: '离线夹具（未连外网）',
            ztCount: null,
            dtCount: null,
            burstRatePct: null,
            maxBoard: null,
            yestZtMedianPct: null,
            yestLianbanMedianPct: null,
            dualDivergenceLabel: '离线探针夹具',
            dualDivergenceNote: '离线探针模式下禁用外部行情采集，返回确定性合成夹具响应。',
            numbExhaustion: false,
            series: [],
            relayGateOpen: false,
            relayBlockReason: 'offline_probe_fixture',
          }
        : null,
    sectorHeat: [],
    breadthDistribution: null,
    volumeTrend: null,
    styleSpread: null,
    todayPositionSummary: null,
  };
}

/**
 * 离线探针模式专用的 /api/market/bottom-diagnostics 确定性合成夹具响应（零外网请求、零 Python 派生、零写盘）。
 */
function buildOfflineBottomDiagnosticsFixture(parsedUrl) {
  const rawMarket = String(parsedUrl?.searchParams?.get('market') || 'CN').trim().toUpperCase() || 'CN';
  const reqDate = String(parsedUrl?.searchParams?.get('asOfDate') || '').trim();
  const asOfDate = /^\d{4}-\d{2}-\d{2}$/.test(reqDate) ? reqDate : '2026-12-03';
  const computedAt = '2026-12-03T15:00:00+08:00';
  const pitDisclaimer =
    '历史回溯仅用于观察信号演化路径，按各维度真实披露时滞（两融T-1、ETF官方份额盘后、250日新低盘后）逐日重算，非实盘当时提示。';

  if (rawMarket !== 'CN') {
    return {
      ok: true,
      probeMode: true,
      probeFixture: true,
      market: rawMarket,
      supported: false,
      asOfDate,
      requestedAsOfDate: asOfDate,
      computedAt,
      reason: '低温底部诊断与左侧抄底五条件核对卡当前仅面向 A 股全市场 (CN)',
      soilScore: null,
      soilScoreMa5: null,
      tier: 'unavailable',
      tierLabel: '仅支持 A 股 (CN)',
      breadthDemoted: false,
      sensitivityBand: null,
      dimensions: [],
      triggerChecklist: [],
      triggerPassedCount: 0,
      triggerTotalCount: 5,
      triggerReady: false,
      history20d: [],
      pitDisclaimer,
      limitations: ['当前市场非 CN，暂不运行 A 股两融与全 A 250 日新低底部诊断。'],
    };
  }

  const baseDates = [
    '2026-11-20',
    '2026-11-23',
    '2026-11-24',
    '2026-11-25',
    '2026-11-26',
    '2026-11-27',
    '2026-11-30',
    '2026-12-01',
    '2026-12-02',
    asOfDate,
  ];
  const history20d = baseDates.map((d, idx) => {
    const score = Number((43.8 + idx * 0.3).toFixed(2));
    return {
      date: d,
      soilScore: score,
      ma5: Number((score - 0.3).toFixed(2)),
      minScore: score,
      maxScore: score,
      d1: 48.0,
      d2: 44.5,
      d3: 47.0,
      d4: 47.0,
      tier: 'watch_weak',
      tierLabel: '弱观察·宽度未确认',
      breadthDemoted: true,
      triggerPassedCount: 1,
      triggerReady: false,
      hl: -0.12,
      hl5: -0.15,
    };
  });

  const checklist = [
    {
      id: 'panic_extreme_20d',
      index: 1,
      name: '前置恐慌极值',
      rule: '近20个交易日内曾出现单日 hl ≤ -0.80 或 hl5 ≤ -0.60 或 Q_prior(hl) ≤ 5%',
      passed: false,
      status: 'failed',
      actualText: '未触发（离线探针合成夹具）',
      valueText: '未触发（离线探针合成夹具）',
      value: -0.12,
    },
    {
      id: 'flow_stabilization',
      index: 2,
      name: '客观资金止血',
      rule: '当日全A上攻成交额占比 F_day ≥ 55% 或 F_5d 斜率由负转正',
      passed: false,
      status: 'failed',
      actualText: '未止血（F_day=51.0%，离线探针合成夹具）',
      valueText: '未止血（F_day=51.0%，离线探针合成夹具）',
      value: 51.0,
    },
    {
      id: 'bottom_resonance',
      index: 3,
      name: '底部共振项 ≥ 1',
      rule: '5日均新低较60日峰值回落 ≥ 60%（新低衰竭），或 创/上比价5日变化率 > 0',
      passed: true,
      status: 'passed',
      actualText: '命中 1 项：创/上比价5日 +0.45% > 0（离线夹具）',
      valueText: '命中 1 项：创/上比价5日 +0.45% > 0（离线夹具）',
      value: 1,
    },
    {
      id: 'leverage_cleared',
      index: 4,
      name: '杠杆出清充分',
      rule: 'D1 杠杆出清度 ≥ 55（严格按 T-1 两融披露计算）',
      passed: false,
      status: 'failed',
      actualText: 'D1 = 48 分（< 55 未达标，离线夹具）',
      valueText: 'D1 = 48 分（< 55 未达标，离线夹具）',
      value: 48,
    },
    {
      id: 'panic_aftermath_still_present',
      index: 5,
      name: '恐慌余波仍在（防追高）',
      rule: '当日 250 日新低 ≥ 30 家 或 hl ≤ 0（防止反弹走远后追高误判）',
      passed: true,
      status: 'passed',
      actualText: '满足（hl=-0.12 ≤ 0，离线夹具）',
      valueText: '满足（hl=-0.12 ≤ 0，离线夹具）',
      value: 18,
    },
  ];

  return {
    ok: true,
    probeMode: true,
    probeFixture: true,
    market: 'CN',
    supported: true,
    asOfDate,
    effectiveTradeDate: asOfDate,
    requestedAsOfDate: asOfDate,
    snappedFromNonTradingDate: false,
    computedAt,
    soilScore: 46.5,
    soilScoreMa5: 46.2,
    rawTier: 'watch',
    rawTierLabel: '观察（土壤形成中）',
    tier: 'watch_weak',
    tierLabel: '弱观察·宽度未确认',
    breadthDemoted: true,
    breadthDemoteReason: '离线探针合成夹具：D2 < 50 降半级示例',
    sensitivityBand: {
      baseScore: 46.5,
      minScore: 46.5,
      maxScore: 46.5,
      missingDims: [],
      tierAtMin: 'watch_weak',
      tierAtMax: 'watch_weak',
      tierAtMinLabel: '弱观察·宽度未确认',
      tierAtMaxLabel: '弱观察·宽度未确认',
      crossesTier: false,
      conclusionInvariant: true,
      summary: '综合分 46.5（离线探针合成夹具，未连外网）',
    },
    dimensions: [
      {
        id: 'D1',
        key: 'leverage_clearing',
        name: '杠杆出清度',
        weight: 0.25,
        score: 48.0,
        available: true,
        status: 'ok',
        lagRule: 'T-1 盘前披露',
        effectiveDate: '2026-12-02',
        pendingDisclosure: false,
        metrics: { rzyeYi: 18200, dd60Pct: -2.4, g20Pct: -1.1 },
        detail: '离线探针合成夹具（T-1 两融示例）',
      },
      {
        id: 'D2',
        key: 'breadth_reversal',
        name: '市场宽度扭转（核心门）',
        weight: 0.3,
        score: 44.5,
        available: true,
        status: 'ok',
        lagRule: '当日盘后全A 250日口径',
        effectiveDate: asOfDate,
        pendingDisclosure: false,
        metrics: { nh: 28, nl: 18, hl: -0.12, hl5: -0.15, nlExhaustion: 0.42, panicIn20d: false },
        detail: '离线探针合成夹具（全A 250日高低宽度示例）',
      },
      {
        id: 'D3',
        key: 'growth_value_ratio',
        name: '成长/价值弹性拐点',
        weight: 0.25,
        score: 47.0,
        available: true,
        status: 'ok',
        lagRule: '当日收盘指数日K',
        effectiveDate: asOfDate,
        pendingDisclosure: false,
        metrics: { cybClose: 2210, shClose: 3360, ratio: 0.6577, pct60: 42, chg5Pct: 0.45 },
        detail: '离线探针合成夹具（创/上比价示例）',
      },
      {
        id: 'D4',
        key: 'etf_and_objective_flow',
        name: '宽基ETF份额与客观上攻量能',
        weight: 0.2,
        score: 47.0,
        available: true,
        status: 'ok',
        lagRule: '盘后官方ETF份额 + 当日收盘客观量能',
        effectiveDate: asOfDate,
        pendingDisclosure: false,
        metrics: { etfOfficialAvailable: true, etfCoveredCount: 20, etfTotalBroad: 20, fRaw: 51.0, f5d: 50.2 },
        detail: '离线探针合成夹具（官方ETF份额与F量能示例）',
      },
    ],
    triggerChecklist: checklist,
    triggerPassedCount: 2,
    triggerTotalCount: 5,
    triggerReady: false,
    actionVerdict: '暂不触发买点（2/5 条件满足，离线探针合成夹具）',
    history20d,
    pitDisclaimer,
    limitations: ['离线探针模式下禁用外部行情采集，返回确定性合成夹具响应。'],
    dataSources: {
      margin: { ok: true, effectiveDate: '2026-12-02', lagRule: 'T-1', pendingDisclosure: false, source: 'offline_probe_fixture' },
      breadth: { ok: true, basis: 'offline_probe_fixture', effectiveDate: asOfDate, coverageRatio: 1, isPit: true },
      ratio: { ok: true, effectiveDate: asOfDate, cybClose: 2210, shClose: 3360, ratio: 0.6577 },
      etfOfficial: { ok: true, effectiveDate: asOfDate, coveredEtfCount: 20, totalBroadEtfs: 20, basis: 'official_post_close_only' },
      flowF: { ok: true, effectiveDate: asOfDate, fRaw: 51.0, f5d: 50.2 },
    },
  };
}

/**
 * 离线探针模式专用的 /api/intel/catalyst-pool 确定性合成夹具响应（零外网抓取、零本地嵌入推理、零写盘）。
 */
function buildOfflineCatalystPoolFixture(parsedUrl) {
  const reqDate = String(parsedUrl?.searchParams?.get('date') || parsedUrl?.searchParams?.get('tradeDate') || '').trim();
  const tradeDate = /^\d{4}-\d{2}-\d{2}$/.test(reqDate) ? reqDate : '2026-12-03';
  const prevDate = '2026-12-02';
  const generatedAt = `${tradeDate}T15:00:00+08:00`;
  const windowObj = {
    start: `${prevDate}T19:30:00+08:00`,
    intradayStart: `${tradeDate}T09:15:00+08:00`,
    intradayEnd: `${tradeDate}T15:00:00+08:00`,
    end: `${tradeDate}T19:30:00+08:00`,
  };
  const pitAudit = {
    pitCutoff: generatedAt,
    explicitCutoff: null,
    windowStart: windowObj.start,
    windowEnd: windowObj.end,
    totalCandidateCount: 0,
    visibleCount: 0,
    filteredFutureCount: 0,
    overflowNextDayCount: 0,
    filteredPriorCount: 0,
    filteredNoTimestampCount: 0,
    zeroFutureLeakage: true,
  };
  return {
    ok: true,
    probeMode: true,
    probeFixture: true,
    schemaVersion: '1.0',
    tradeDate,
    prevDate,
    generatedAt,
    elapsedMs: 0,
    stage: 'post_close_preliminary',
    stageLabel: '离线探针合成夹具（未连外网）',
    zsxqTodayAvailable: false,
    zsxqTodayPending: false,
    privateArchiveIsolated: true,
    archiveSourceExposed: false,
    archiveBaseDir: null,
    window: windowObj,
    pitAudit,
    periodCounts: { pre_market: 0, intraday: 0, post_market: 0 },
    summaryContext: null,
    clusteringMeta: { backend: 'offline_probe_fixture', dims: 0, clusterCount: 0 },
    items: [],
    clusters: [],
    riskNoticeCount: 0,
    tierCounts: { A: 0, B: 0, C: 0 },
    errors: [],
    summary: {
      schemaVersion: '1.0',
      tradeDate,
      stage: 'post_close_preliminary',
      stageLabel: '离线探针合成夹具（未连外网）',
      zsxqTodayAvailable: false,
      zsxqTodayPending: false,
      privateArchiveIsolated: true,
      pitCutoff: generatedAt,
      filteredFutureCount: 0,
      totalVisibleItems: 0,
      evidenceCount: 0,
      clusterCount: 0,
      riskNoticeCount: 0,
      tierCounts: { A: 0, B: 0, C: 0 },
      periodCounts: { pre_market: 0, intraday: 0, post_market: 0 },
      topThemes: [],
      generatedAt,
    },
  };
}

/**
 * 离线探针模式专用的 /api/intel/evening-board 确定性合成夹具响应（零外网抓取、零 LLM、零写盘）。
 */
function buildOfflineEveningBoardFixture(parsedUrl) {
  const pool = buildOfflineCatalystPoolFixture(parsedUrl);
  return {
    ok: true,
    probeMode: true,
    probeFixture: true,
    schemaVersion: '1.0',
    tradeDate: pool.tradeDate,
    generatedAt: pool.generatedAt,
    llmDistilled: false,
    llmMeta: null,
    boardHeadline: `${pool.tradeDate} 离线探针合成夹具（未连外网）`,
    stage: pool.stage,
    stageLabel: pool.stageLabel,
    zsxqTodayAvailable: false,
    zsxqTodayPending: false,
    privateArchiveIsolated: true,
    window: pool.window,
    pitAudit: pool.pitAudit,
    periodCounts: pool.periodCounts,
    poolMeta: {
      totalVisibleItems: 0,
      evidenceCount: 0,
      clusterCount: 0,
      tierCounts: { A: 0, B: 0, C: 0 },
      clusteringBackend: 'offline_probe_fixture',
      privateArchiveIsolated: true,
      archiveBaseDir: null,
    },
    heatDivergenceRadar: [],
    divergenceAlertCount: 0,
    riskHedgeFeed: [],
    riskHedgeSummary: {
      hasRisk: false,
      hardVetoTriggered: false,
      totalRiskCount: 0,
      hardVetoCount: 0,
      matchedKeywords: [],
    },
    limitTelemetrySummary: {
      available: false,
      ztCount: null,
      zbCount: null,
      dtCount: null,
      sealRatePct: null,
      burstRatePct: null,
      maxBoard: null,
      highlightedCapsules: [],
    },
    eventCards: [],
    modelCatalog: [],
  };
}

/**
 * 统一路由级探针门控（放在 index.cjs:1451 onlineAccess.handle 之前）。
 * @returns {Promise<boolean>} true 表示门控已直接完成响应（阻断或返回夹具），false 表示放行至后续路由。
 */
async function handleProbeModeGate(req, res, pathname, parsedUrl, readJsonBody, sendJson) {
  if (!isProbeMode()) return false;

  const method = String(req?.method || 'GET').toUpperCase();
  const cleanPath = String(pathname || '');
  const profile = getProbeProfile();

  // 1. 静态前端资源（非 /api/ 路径）仅放行 GET / HEAD
  if (!cleanPath.startsWith('/api/')) {
    if (method === 'GET' || method === 'HEAD') return false;
    sendProbeBlocked(res, req, cleanPath, 'non_readonly_static_method_blocked', sendJson);
    return true;
  }

  // 2. 控制面：/api/health（GET）与 /api/shutdown（POST，下游仍强验 X-SRW-Client + X-SRW-Local-Confirm）
  if (cleanPath === '/api/health' && method === 'GET') return false;
  if (cleanPath === '/api/shutdown' && method === 'POST') return false;

  // 3. 无条件硬阻断（在所有白名单判定之前执行）
  const hardReason = getUnconditionalBlockReason(method, cleanPath, parsedUrl);
  if (hardReason) {
    sendProbeBlocked(res, req, cleanPath, hardReason, sendJson);
    return true;
  }

  // 4. 离线模式安全夹具拦截：阻断外网/Python/写盘副作用，返回确定性夹具响应
  if (profile === 'offline' && method === 'GET') {
    if (cleanPath === '/api/market-temp/overview') {
      sendJson(res, 200, buildOfflineMarketTempOverviewFixture(parsedUrl), req);
      return true;
    }
    if (cleanPath === '/api/market/bottom-diagnostics') {
      sendJson(res, 200, buildOfflineBottomDiagnosticsFixture(parsedUrl), req);
      return true;
    }
    if (cleanPath === '/api/intel/catalyst-pool') {
      sendJson(res, 200, buildOfflineCatalystPoolFixture(parsedUrl), req);
      return true;
    }
    if (cleanPath === '/api/intel/evening-board') {
      sendJson(res, 200, buildOfflineEveningBoardFixture(parsedUrl), req);
      return true;
    }
  }

  // 5. 允许的 4 个离线 AI 契约 POST 路由
  if (method === 'POST' && OFFLINE_CONTRACT_POST_SET.has(cleanPath)) {
    if (cleanPath === '/api/ai/judgment/prompt') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        const status = err && Number.isInteger(err.statusCode) ? err.statusCode : 400;
        sendJson(res, status, { ok: false, error: err?.message || '无效的 JSON 请求体' }, req);
        return true;
      }
      if (!body || body.enableWebResearch !== false) {
        sendProbeBlocked(res, req, cleanPath, 'judgment_prompt_requires_enableWebResearch_false', sendJson);
        return true;
      }
    }
    return false;
  }

  // 6. 显式只读 GET 白名单
  if (method === 'GET') {
    if (
      OFFLINE_READONLY_GET_SET.has(cleanPath) ||
      OFFLINE_READONLY_GET_PATTERNS.some((re) => re.test(cleanPath))
    ) {
      return false;
    }
    if (profile === 'intraday_live' && INTRADAY_LIVE_EXTRA_GET_SET.has(cleanPath)) {
      return false;
    }
  }

  // 7. 默认拒绝一切未在白名单内的 API 路由与方法
  sendProbeBlocked(res, req, cleanPath, 'default_deny_non_allowlisted_route', sendJson);
  return true;
}

module.exports = {
  isProbeMode,
  getProbeProfile,
  getProbeRunId,
  isEarlyBlockedFeedRequest,
  buildProbeBlockedPayload,
  sendProbeBlocked,
  buildOfflineMarketTempOverviewFixture,
  buildOfflineBottomDiagnosticsFixture,
  buildOfflineCatalystPoolFixture,
  buildOfflineEveningBoardFixture,
  handleProbeModeGate,
  WORKSPACE_CARD_DETAIL_GET_RE,
  QUANT_RUN_DETAIL_GET_RE,
  QUANT_ITERATION_FAMILY_DETAIL_GET_RE,
  EVIDENCE_SNAPSHOT_READ_GET_RE,
  KB_CARD_TIMELINE_GET_RE,
  OFFLINE_READONLY_GET_PATTERNS,
  SHELL_READONLY_GET_ROUTES,
  PAGE_READONLY_GET_ROUTES,
  OFFLINE_READONLY_GET_SET,
  OFFLINE_CONTRACT_POST_SET,
  INTRADAY_LIVE_EXTRA_GET_SET,
};
