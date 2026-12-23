'use strict';

if (process.argv.includes('--mcp')) {
  const { checkFeatureEntitlement } = require('./entitlement-guard.cjs');
  const denied = checkFeatureEntitlement('mcp_stdio');
  if (denied) {
    process.stderr.write(`${denied.message || 'Stdio MCP server is available in Commercial Edition only.'}\n`);
    process.exit(1);
  }
  require('./mcp-stdio-bridge.cjs').runCli(process.argv.slice(2));
  return;
}

/**
 * 二级投研 · 三库工作台本地服务端（零外部 npm 依赖）
 * - 提供三库解析、检索、质检、证据核验、预览 Diff、确认写盘与备份回滚 REST API
 * - 生产态直接托管 dist/ 前端静态资源，双击批处理即可 1 秒启动
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const { spawn } = require('node:child_process');
{
  const [nodeMajor, nodeMinor] = process.versions.node.split('.').map(Number);
  if (nodeMajor < 22 || (nodeMajor === 22 && nodeMinor < 13)) {
    console.warn(
      `[SRW startup] 检测到 Node.js v${process.versions.node}（推荐使用 >= 22.13.0 以获得原生 node:sqlite 支持）；当前将以降级模式启动。`
    );
  }
}
const { onlineEdition, bakedUrl, bakedProject, createOnlineApprovalGate } = require('./online-approval.cjs');
const { sessionMonitor } = require('./online-approval-page.cjs');

const {
  loadWorkspace,
  getWorkspaceCardDetail,
  searchWorkspaceFast,
  getWorkspaceEpoch,
  invalidateWorkspaceCache,
  getKbSearch,
  getKbTopics,
  getKbStale,
  getKbCardTimeline,
  migrateCurrentWorkspaceToV2,
  exportKbMonolithSnapshots,
  saveTopicConsensusSummary,
} = require('./knowledge-store.cjs');
const {
  publishEvent,
  attachSseClient,
  closeAllEventClients,
  getEventBusStats,
  emitJobUpdate,
  emitBotProgress,
  emitPipelineUpdate,
  emitBotAlert,
  emitTickerUpdate,
} = require('./event-bus.cjs');
const { PATHS, APP_ROOT, stateFile, workspaceStateFileReadOnly, registerWorkspaceChangeHook, getActiveProjectRootReadOnly, getStateDirReadOnly } = require('./app-paths.cjs');
const { LruTtlCache, atomicWriteFileSync } = require('./lru-cache.cjs');
const { DEFAULT_UPSTREAM_TIMEOUT_MS, withUpstreamTimeout } = require('./upstream-timeout.cjs');
const { computeDistDigest } = require('./dist-provenance.cjs');
const {
  isProbeMode,
  getProbeProfile,
  getProbeRunId,
  isEarlyBlockedFeedRequest,
  sendProbeBlocked,
  handleProbeModeGate,
} = require('./probe-mode-guard.cjs');
const { invokeModel } = require('./ai-provider.cjs');
const { buildInfo } = require('./build-info.cjs');
const { getEditionInfo, isResearchInstaller } = require('./edition.cjs');
const { getEulaStatus, acceptEula } = require('./eula-service.cjs');
const { buildDiagnosticZipBuffer, recordServerError } = require('./diagnostic-service.cjs');
const {
  exportFullBackupZip,
  importFullBackupZip,
  getRestoreRecoveryStateReadOnly,
  assertRestoreRecoveryClean,
  recoverIncompleteRestoreTransactions,
} = require('./backup-zip-service.cjs');
const {
  getMemoryOverview,
  getMemoryWorkspaceGuard,
  isMemoryGuardActive,
  searchMemories,
  compileAgentMemoryContext,
  rememberMemory,
  updateMemoryEntry,
  forgetMemoryEntry,
  readCoreMemoryMarkdown,
  rebuildMemoryIndex,
  getSafeMemoryConfig,
  saveMemoryConfig,
  testExternalMemoryProvider,
  consolidateConversationMemories,
  onMemoryWorkspaceRestored,
} = require('./memory/index.cjs');
const { dailyReviewMemoryOptions } = require('./memory/memory-context.cjs');
const { excludedLearningMessage } = require('./memory/memory-distiller.cjs');
const { getAnswerBasis, submitCorrection, changeLesson } = require('./memory/learning.cjs');
const { listQuickNotes, addQuickNote, deleteQuickNote, markQuickNoteConverted } = require('./quick-notes.cjs');
const {
  appendAuditLog,
  safeAppendAuditLog,
  queryAuditTrail,
  exportAuditTrailCsv,
  exportWorkspaceSummaryCsv,
} = require('./audit-trail.cjs');
const {
  checkStaticRouteFeature,
  checkFeatureEntitlement,
  isFeatureUnlocked,
  getEntitlementsSnapshot,
  isCustomDataSourcePayload,
} = require('./entitlement-guard.cjs');
const { runQualityAudit } = require('./auditor.cjs');
const { checkEvidenceRecord } = require('./evidence-checker.cjs');
const {
  buildMutationPlan,
  commitMutationPlan,
  listBackups,
  restoreBackup,
  readDailyReviewSidecar,
} = require('./writer.cjs');
const { fetchDailyMarketPacket, fetchStockSnapshotForJudgment } = require('./market-fetcher.cjs');
const { getSafeConfigForClient, refreshLocalClisAsync, saveConfig, testAndSaveConfig } = require('./ai-config.cjs');
const {
  buildDailyReviewPrompt,
  parseJsonFromModelOutput,
  sanitizeDraft,
  testAiConnection,
  runAutoDailyReview,
} = require('./ai-reviewer.cjs');
const { extractDocumentText } = require('./doc-extractor.cjs');
const {
  getVisionStatus,
  extractPdfVisualPagesWithVision,
} = require('./report-vision-extractor.cjs');
const { transcribeAudio } = require('./audio-transcriber.cjs');
const { buildIngestionPrompt, sanitizeIngestionResult, runAiIngestion } = require('./ai-ingestor.cjs');
const {
  buildJudgmentPrompt,
  registerJudgmentPromptContext,
  resolveJudgmentResearchPacket,
  sanitizeJudgmentDraft,
  parseManualJudgmentJsonDraft,
  runAiJudgmentDraft,
  resolveCommitteeRoleProviders,
} = require('./ai-judgment.cjs');
const { parseStrictAllowDegradedDraft } = require('./packet-quality-gate.cjs');
const { validateJudgmentStructure, runFourDimPrecheck } = require('./research-validator.cjs');
const { renderTearSheetHtml } = require('./research-tearsheet.cjs');
const { buildValuationModelXlsx, handleValuationXlsxHttpRequest } = require('./valuation-xlsx-exporter.cjs');
const { collectStockResearchPacket, filterResearchPacketAsOf, searchSecurities } = require('./stock-researcher.cjs');
const companyResearch = require('./company-research.cjs');
const { handleIndustryStudioRoute } = require('./industry-studio/router.cjs');
const { handleInvestSkillAddonRoute } = require('./invest-skill-addons/router.cjs');
const { resolveWorkspaceContext } = require('./session-tracker/engine.cjs');
const {
  loadWatchlistConfig,
  saveWatchlistConfig,
  addWatchlistItem,
  resetWatchlistConfig,
  fetchWatchlistLiveBoard,
  fetchSecurityDetailChart,
  fetchMultiTimeframeKlines,
} = require('./watchlist-service.cjs');
const {
  METRIC_CATALOG,
  loadAlertRules,
  saveAlertRules,
  resetAlertRules,
  auditRuleCardDrift,
  syncRuleCardHashes,
  loadSentimentChain,
  computeTrendlines,
  analyzeSecurityTechnicals,
  scanTechnicalRadar,
  clearTechnicalRadarCache,
  extractRulesFromMethodologyCards,
} = require('./technical-engine.cjs');
const {
  renderArchivedDailyReviewHtml,
  renderDraftDailyReviewHtml,
  saveReportHtmlToDisk,
} = require('./daily-html-renderer.cjs');
const { startJob, cancelJob, cancelAllRunningJobs, listJobs, getJob } = require('./job-runner.cjs');
const {
  loadRegulatoryWatchlist,
  saveRegulatoryWatchlist,
  reconcileDailyReviewDraft,
  reconcileJudgmentDraft,
  applyReconcileFixes,
  resolveEvidencePacketStorePath,
} = require('./reconcile-service.cjs');
const {
  loadVetoLedger,
  addVetoEntry,
  deleteVetoEntry,
  trackJudgmentsAndVetos,
  buildPreflightReport,
} = require('./judgment-tracker.cjs');
const {
  getWorkspaceGuard,
  fetchEtfFlowDashboard,
  fetchThemeEtfIntraday,
  fetchEtfDetail,
  importOfficialShares,
  clearEtfCaches,
} = require('./etf-flow-engine.cjs');
const {
  loadTrendHighBoardConfig,
  saveTrendHighBoardConfig,
  fetchTrendHighBoards,
  fetchProfitEffectMatrix,
  clearProfitEffectCaches,
} = require('./profit-effect-engine.cjs');
const {
  addTrades,
  updateTrade,
  deleteTrade,
  updateTradeSettings,
  parseBrokerCsvText,
  parseTradesWithAi,
  computeTradeLedgerAnalytics,
  getTradeMarkersForSymbol,
} = require('./trade-ledger.cjs');
const {
  getChartDrawings,
  saveChartDrawings,
  evaluateDrawingsOnKlines,
} = require('./chart-drawings.cjs');
const {
  saveSchedulerConfig,
  getSchedulerStatus,
  dispatchWebhookMessage,
  dispatchIntelWebhookSummary,
  runIntradayScan,
  runPostMarketCapture,
  runDelayedBackfill,
  runPostMarketAnchorScan,
  runGlobalMarketConstituentSync,
  startBackgroundScheduler,
} = require('./scheduler-service.cjs');
const {
  getDelayedBackfillOverview,
  resolveBackfillProposal,
} = require('./delayed-backfill-service.cjs');
const {
  getAnchorsOverview,
  runAnchorAiVerification,
  runBatchAnchorAiVerification,
  buildCommitBatchPayloadForProposal,
  markProposalCommitted,
  pinAnchorWorkspace,
  rejectOrDeferProposal,
  deferAnchor,
  reopenAnchor,
  importPeriodicProposalsToInbox,
} = require('./observation-anchor-service.cjs');
const intelHubMod = require('./intel-hub.cjs');
const {
  getIntelHubOverview,
  saveIntelConfig,
  probeZsxqGroups,
  getWechatBridgeStatus,
  launchWechatWebUi,
  triggerWechatIncrementalSync,
  fetchSinglePublicUrl,
  runIntelPipeline,
  updateCandidateStatus,
  resetWatermarks,
} = intelHubMod;
const {
  isPersonalXueqiuAllowed,
  getSafeConfig: getSafeXueqiuConfig,
  saveConfig: saveXueqiuConfig,
  testXueqiuConnection,
  fetchXueqiuHotStocks,
  fetchXueqiuStockDiscussions,
  fetchXueqiuFlashNews,
  fetchXueqiuCube,
  fetchXueqiuWatchlist,
  fetchXueqiuStockProfile,
  generateXueqiuBookmarklet,
  importXueqiuClipPayload,
  clearXueqiuClips,
} = require('./xueqiu-service.cjs');
const {
  startXueqiuLoginWindow,
  captureXueqiuLoginWindowNow,
  cancelXueqiuLoginWindow,
  getXueqiuLoginWindowStatus,
  shutdownXueqiuLoginWindow,
} = require('./xueqiu-login-window.cjs');
const { scanLocalVault, runVaultBatchImport } = require('./vault-importer.cjs');
const slimeBotMod = require('./slime-bot.cjs');
const {
  getBotState,
  updateBotConfig,
  appendProactiveBotMessage,
  clearBotHistory,
  markAlertFeedRead,
  clearAlertFeed,
  getMiniTickerSnapshot,
  runBotChat,
  approveBotAction,
  undoBotBackup,
  launchDesktopSlimePet,
  probeNativePetCapability,
  getDesktopPetStatus,
  recordDesktopPetStatus,
  recallDesktopSlimePet,
  clearBotRuntimeCaches,
} = slimeBotMod;
const {
  getCitationVerifications,
  setCitationVerification,
  batchMergeCitationVerifications,
} = require('./citation-verify-store.cjs');
const {
  getHlgBridgeStatus,
  runHlgIngestionJob,
  importHlgHandoff,
  markHlgStagingCommitted,
} = require('./hlg-bridge.cjs');
const { readHlgGraph } = require('./hlg-result-graph.cjs');
const { checkKbSsotParity, syncPrimaryKbToMirror } = require('./kb/kb-ssot-guard.cjs');
const { fetchGlobalMarketsOverview } = require('./global-markets.cjs');
const {
  fetchShortTermDashboard,
  fetchMarketTickerStrip,
  clearShortTermCaches,
  fetchBoardLadderAndCycle,
  generateShortTermCycleAiAnalysis,
  fetchAnomalyCenter,
  searchThemeCatalog,
  loadCustomThemesStore,
  saveCustomTheme,
  deleteCustomTheme,
  togglePinTheme,
  fetchThemeMatrixAndRangeStats,
  fetchStockFullscreenDossier,
} = require('./short-term-engine.cjs');
const { runChartVisionAnalysis } = require('./chart-vision-analyzer.cjs');
const {
  fetchShortTermSprite,
  fetchHotRankBoard,
  fetchShortTermNewsFeeds,
  fetchCloudTreemapData,
  fetchAuctionSealRadar,
  fetchDragonTigerList,
  fetchSectorRotationQuadrant,
  loadReviewTrainingStore,
  saveReviewTrainingEntry,
} = require('./short-term-extras.cjs');
const {
  updateWatchSettings,
  upsertWatchAlert,
  toggleWatchAlert,
  deleteWatchAlert,
  upsertBotSchedule,
  toggleBotSchedule,
  deleteBotSchedule,
  markNotificationsRead,
  evaluateWatchAlertsNow,
  evaluateNewsStreamPushNow,
  runBotScheduledTask,
  getBotWatchFullState,
  startBotWatchDaemon,
} = require('./bot-watch-service.cjs');
const {
  getBrandState,
  saveBrandProfile,
  resetBrandProfile,
  stylizeBrandIconWithAi,
} = require('./brand-service.cjs');
const { getUiLanguage, setUiLanguage } = require('./ui-language.cjs');
const {
  buildPeriodicSummary,
  runPeriodicAiSynthesis,
  renderPeriodicReviewHtml,
  savePeriodicHtmlToDisk,
} = require('./periodic-review.cjs');
const {
  getWorkspaceProfileInfo,
  switchActiveWorkspace,
  createSubWorkspace,
} = require('./app-paths.cjs');
const {
  calculateAShareTradePlan,
  runTradePlanBootstrapCheck,
  getSafeExecutionSlotState,
  saveExecutionSlotConfig,
  probeMiniQmtSlot,
} = require('./execution-slot.cjs');
const {
  getLicenseStatus,
  activateLicenseKey,
  deactivateLicenseKey,
} = require('./license-service.cjs');
const {
  getSafeDataSourceConfig,
  getWebhookTokenRaw,
  saveDataSourceConfig,
} = require('./data-source-config.cjs');
const {
  clearRouterCaches,
  verifyBearerWebhookToken,
  ingestWebhookFeeds,
  listIngestedFeeds,
  clearIngestedFeeds,
  fetchStockOrderBookAndTicks,
  fetchShortTermChips,
  testChannelConnection,
  getAdapterContracts,
} = require('./data-source-router.cjs');
const quantBridgeMod = require('./quant-bridge.cjs');
const {
  detectQuantEnv,
  saveQuantConfig,
  getQuantAccelStatus,
  clearQuantWorkerCache,
  runQuantHardwareBenchmark,
  startQuantEnvSetupJob,
  getDataSummary,
  getSymbolBars,
  startDataSyncJob,
  importCsvHistory,
  listStrategies,
  saveStrategy,
  deleteStrategy,
  generateStrategyFromCards,
  getQuantSkillManifest,
  startBacktestJob,
  listBacktestRuns,
  getBacktestRun,
  deleteBacktestRun,
  getRunCsvContent,
  getQuantTemplatesAndFactors,
  startUniverseSyncJob,
  startFundamentalsSyncJob,
  screenFullMarketStocks,
  runFactorIcAnalysis,
  startWalkForwardJob,
  getWalkForwardResult,
  assertNotReplayQuantWrite,
} = quantBridgeMod;
const {
  loadPublishedStrategiesStore,
  publishLiveStrategy,
  deletePublishedStrategy,
  findStrategyById,
  evaluateStrategyOnKlines,
  evaluateStrategyBatch,
} = require('./strategy-signal-engine.cjs');
const {
  getMarketTempOverview,
  getMarketTempIndexAnalysis,
  getMarketTempSummary,
  getMarketTempConfirmedCards,
  getMarketTempSectorHeat,
  getTemperatureCloseProgress,
  refreshMarketTemp,
  clearMarketTempCaches,
} = require('./market-temperature-engine.cjs');
const { getShadowObservation, hasShadowObservationStore } = require('./market-shadow-observation.cjs');
const { handleV4TerminalRoutes, extractMergedReplaySignals } = require('./routes-v4-terminal.cjs');
const { handleV4SignalRoutes } = require('./routes-v4-signals.cjs');
const { handleEvidenceRoutes } = require('./routes/evidence-routes.cjs');
const { handleBackupVolumeRoutes } = require('./routes/backup-volume-routes.cjs');
const { handleQuantV2Routes } = require('./routes/quant-v2-routes.cjs');
const { handleWatchlistCoverageRoutes } = require('./routes/watchlist-coverage-routes.cjs');
const { handleFrozenRankingRoutes } = require('./routes/frozen-ranking-routes.cjs');
const { handleOpenApiRoutes } = require('./routes/open-api-routes.cjs');
const { handleImStreamRoutes } = require('./routes/im-stream-routes.cjs');
const { startImStreamServiceIfEnabled, stopImStreamService, setImStreamRuntimeAuthorization } = require('./im-stream-bridge.cjs');
const { handlePhase3IntelRoutes, resolveIntelReplayOptions } = require('./routes/phase3-intel-routes.cjs');
const observabilityHub = require('./observability-hub.cjs');
const { resolveWorkspaceContextReadOnly, assertWorkspaceHeaderOrTargetMatches } = require('./open-api-auth.cjs');

function assertLedgerWorkspace(req) {
  const header = String(req.headers['x-srw-workspace'] || '').trim();
  if (!header) {
    if (req.method !== 'GET' && req.headers['sec-fetch-site']) {
      throw Object.assign(new Error('页面缺少工作空间标识，请刷新页面后重新打开表单。'), {
        statusCode: 409,
        code: 'WORKSPACE_REQUIRED',
      });
    }
    return;
  }
  let requested = header;
  try { requested = decodeURIComponent(header); } catch { /* legacy clients can send a raw path */ }
  try {
    assertWorkspaceHeaderOrTargetMatches(requested, resolveWorkspaceContextReadOnly());
  } catch (err) {
    if (err.code !== 'WORKSPACE_MISMATCH') throw err;
    throw Object.assign(new Error('此窗口所属工作空间已切换。请切回原工作空间，或刷新后重新打开表单。'), {
      statusCode: 409,
      code: 'WORKSPACE_MISMATCH',
    });
  }
}

const PORT = Number(process.env.PORT || 3721);
const HOST = '127.0.0.1';
const DIST_DIR = path.join(__dirname, '..', 'dist');
let onlineAccess = null;
function syncImStreamOnAccessGranted() {
  Promise.resolve()
    .then(async () => {
      if (getRestoreRecoveryStateReadOnly().degraded) return;
      if (!isFeatureUnlocked('im_stream_bot')) return;
      await startImStreamServiceIfEnabled({ autoReconnect: true });
    })
    .catch((err) => {
      console.warn('[im-stream] 在线授权获批后同步启动飞书 Stream 长连接失败（非致命）:', err?.message || err);
    });
}
if (onlineEdition) {
  let provider = null;
  try {
    const { createAppwriteApprovalProvider } = require('./appwrite-approval-provider.cjs');
    provider = createAppwriteApprovalProvider({ endpoint: bakedUrl, projectId: bakedProject,
      stateDir: getStateDirReadOnly(),
      updateBucket: typeof __SRW_BAKED_UPDATE_BUCKET__ === 'string' ? __SRW_BAKED_UPDATE_BUCKET__ : '' });
  } catch { /* Missing/invalid deployment configuration keeps this edition locked. */ }
  onlineAccess = createOnlineApprovalGate({
    provider,
    onAccessLost: () => {
      try { cancelAllRunningJobs('邮箱授权失效，工作台已锁定'); } catch { /* ignore */ }
      try { stopImStreamService(); } catch { /* ignore */ }
    },
    onAccessGranted: () => syncImStreamOnAccessGranted(),
  });
  setImStreamRuntimeAuthorization(() => onlineAccess.hasApprovedSession());
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

let activeListenPort = PORT;
let folderPickerInFlight = false;
let serverStartedAt = null;
let startupDistProvenance = null;
let backgroundDaemonsStarted = false;

function getActiveListenPort() {
  try {
    const addr = server && typeof server.address === 'function' ? server.address() : null;
    if (addr && typeof addr === 'object' && addr.port) return addr.port;
  } catch {
    // ignore
  }
  return activeListenPort || PORT;
}

function buildHandshakeMetadata() {
  const ed = getEditionInfo();
  const probeMode = isProbeMode();
  const probeProfile = getProbeProfile();
  const provenance = startupDistProvenance || computeDistDigest(DIST_DIR);
  return {
    runId: getProbeRunId(),
    pid: process.pid,
    port: getActiveListenPort(),
    edition: ed.edition,
    probeMode,
    probeProfile,
    projectRoot: PATHS.projectRoot,
    stateDir: getStateDirReadOnly(),
    revision: buildInfo.revision || null,
    distDigest: provenance.aggregateDigest || null,
    startedAt: serverStartedAt || new Date().toISOString(),
  };
}

function isExplicitDevOriginEnabled() {
  return process.env.SRW_DEV_ORIGIN === '1' || process.env.SRW_ALLOW_VITE_DEV === '1';
}

function getExplicitDevPorts() {
  const ports = new Set();
  const rawList = [process.env.SRW_DEV_PORT, process.env.SRW_DEV_PORTS]
    .filter((v) => v !== undefined && v !== null && String(v).trim() !== '')
    .join(',');
  if (rawList) {
    for (const token of rawList.split(/[,\s;]+/)) {
      const cleaned = token.trim();
      if (!/^\d{1,5}$/.test(cleaned)) continue;
      const num = Number(cleaned);
      if (Number.isInteger(num) && num >= 1 && num <= 65535) {
        ports.add(num);
      }
    }
  }
  if (isExplicitDevOriginEnabled()) {
    ports.add(5173);
  }
  return ports;
}

function getAllowedLocalHosts() {
  const p = getActiveListenPort();
  const hosts = new Set([
    `127.0.0.1:${p}`,
    `localhost:${p}`,
    `[::1]:${p}`,
  ]);
  for (const dp of getExplicitDevPorts()) {
    hosts.add(`127.0.0.1:${dp}`);
    hosts.add(`localhost:${dp}`);
    hosts.add(`[::1]:${dp}`);
  }
  return hosts;
}

function isAllowedLocalHostHeader(req) {
  const rawHost = String(req?.headers?.host || '').trim().toLowerCase();
  if (!rawHost) return false;
  return getAllowedLocalHosts().has(rawHost);
}

function getAllowedLocalOrigins() {
  const p = getActiveListenPort();
  const origins = new Set([
    `http://127.0.0.1:${p}`,
    `http://localhost:${p}`,
    `http://[::1]:${p}`,
  ]);
  for (const dp of getExplicitDevPorts()) {
    origins.add(`http://127.0.0.1:${dp}`);
    origins.add(`http://localhost:${dp}`);
    origins.add(`http://[::1]:${dp}`);
  }
  return origins;
}

function isAllowedLocalOrigin(origin) {
  if (!origin) return true;
  return getAllowedLocalOrigins().has(String(origin).trim().toLowerCase());
}

function isLoopbackRemote(req) {
  const ip = String(req?.socket?.remoteAddress || '');
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1' || ip === '';
}

function isTrustedLocalRequest(req) {
  if (!isAllowedLocalHostHeader(req)) return false;
  const origin = req?.headers?.origin || '';
  const referer = req?.headers?.referer || '';
  const secFetchSite = String(req?.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') return false;
  const refererOrigin = referer
    ? (() => {
        try {
          return new URL(referer).origin;
        } catch {
          return '';
        }
      })()
    : '';
  return (
    isLoopbackRemote(req) &&
    isAllowedLocalOrigin(origin) &&
    (!refererOrigin || isAllowedLocalOrigin(refererOrigin))
  );
}

function isValidExternalBearerFeedRequest(req, pathname) {
  if (pathname !== '/api/feeds/ingest' || req.method !== 'POST') return false;
  return verifyBearerWebhookToken(req?.headers).ok;
}

function pickFolderAsync(description, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const safeDesc =
      String(description || '请选择本地三库或 Obsidian / Git 文件夹')
        .replace(/[\0\r\n]+/g, ' ')
        .trim()
        .slice(0, 120) || '请选择本地三库或 Obsidian / Git 文件夹';
    const childEnv = { ...process.env, SRW_PICK_DESC: safeDesc };
    let cmd = '';
    let args = [];
    if (process.platform === 'win32') {
      const psScript = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form',
        '$owner.TopMost = $true',
        '$owner.StartPosition = "Manual"',
        '$owner.Location = New-Object System.Drawing.Point(-2000, -2000)',
        '$owner.Size = New-Object System.Drawing.Size(1, 1)',
        '$owner.ShowInTaskbar = $false',
        '$owner.Show()',
        '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
        '$dlg.Description = [string]$env:SRW_PICK_DESC',
        '$dlg.ShowNewFolderButton = $true',
        '$res = $dlg.ShowDialog($owner)',
        '$owner.Close()',
        'if ($res -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $dlg.SelectedPath }',
      ].join('; ');
      cmd = 'powershell.exe';
      args = ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript];
    } else if (process.platform === 'darwin') {
      cmd = 'osascript';
      args = ['-e', 'POSIX path of (choose folder with prompt (system attribute "SRW_PICK_DESC"))'];
    } else {
      resolve({
        status: 200,
        payload: {
          ok: false,
          cancelled: false,
          errorCode: 'UNSUPPORTED_OS',
          path: '',
          message: '当前操作系统暂不支持原生弹窗选目录，请直接粘贴本地绝对路径',
        },
      });
      return;
    }

    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    let child;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv });
    } catch (err) {
      resolve({
        status: 500,
        payload: {
          ok: false,
          cancelled: false,
          errorCode: 'LAUNCH_FAILED',
          path: '',
          error: `无法启动系统目录选择器：${err.message}`,
        },
      });
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      setTimeout(() => {
        try {
          if (child.exitCode === null) child.kill('SIGKILL');
        } catch {
          // ignore
        }
      }, 500);
    }, timeoutMs);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.stdout?.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (err) => {
      finish({
        status: 500,
        payload: {
          ok: false,
          cancelled: false,
          errorCode: 'LAUNCH_FAILED',
          path: '',
          error: `启动原生目录选择器失败：${err.message}`,
        },
      });
    });
    child.on('close', (code) => {
      if (timedOut) {
        finish({
          status: 504,
          payload: {
            ok: false,
            cancelled: false,
            errorCode: 'TIMEOUT',
            path: '',
            error: '目录选择器等待超时，请重试或直接粘贴本地路径',
          },
        });
        return;
      }
      const selected = String(stdout || '').trim();
      const errText = String(stderr || '').trim();
      if (process.platform === 'darwin' && code !== 0 && /User canceled|-128/i.test(errText)) {
        finish({ status: 200, payload: { ok: true, cancelled: true, path: '' } });
        return;
      }
      if (code !== 0) {
        finish({
          status: 500,
          payload: {
            ok: false,
            cancelled: false,
            errorCode: 'LAUNCH_FAILED',
            path: '',
            error: errText || `目录选择器异常退出 (code=${code})`,
          },
        });
        return;
      }
      finish({
        status: 200,
        payload: { ok: true, cancelled: !selected, path: selected },
      });
    });
  });
}

function readLightweightSidebarSummary() {
  let intelPendingCount = 0;
  try {
    const inboxPath = stateFile('intel-hub-inbox.local.json');
    if (fs.existsSync(inboxPath)) {
      const inbox = JSON.parse(fs.readFileSync(inboxPath, 'utf8'));
      const batches = Array.isArray(inbox?.batches) ? inbox.batches : [];
      for (const b of batches) {
        for (const c of b?.candidates || []) {
          if (!c?.status || c.status === 'pending') intelPendingCount += 1;
        }
      }
    }
  } catch {
    intelPendingCount = 0;
  }

  let techAlertCount = 0;
  let techHighSeverityCount = 0;
  let unreadBotAlerts = 0;
  let enabledTechRules = 0;
  try {
    const rules = loadAlertRules();
    enabledTechRules = (rules?.rules || []).filter((r) => r.enabled !== false).length;
  } catch {
    enabledTechRules = 0;
  }
  try {
    const notifsPath = workspaceStateFileReadOnly('bot-notifications.local.json');
    if (fs.existsSync(notifsPath)) {
      const raw = JSON.parse(fs.readFileSync(notifsPath, 'utf8'));
      const items = Array.isArray(raw?.items) ? raw.items : [];
      for (const n of items) {
        if (!n || n.read) continue;
        unreadBotAlerts += 1;
        if (n.kind === 'technical_rule' || n.kind === 'watch_alert') {
          techAlertCount += 1;
          if (n.severity === 'high') techHighSeverityCount += 1;
        }
      }
    }
  } catch {
    // ignore
  }
  return {
    ok: true,
    intelPendingCount,
    techAlertCount,
    techHighSeverityCount,
    enabledTechRules,
    unreadBotAlerts,
    updatedAt: new Date().toISOString(),
  };
}

function buildCorsHeaders(req) {
  const origin = String(req?.headers?.origin || '').trim();
  const headers = {
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers':
      'Content-Type, Authorization, If-None-Match, Last-Event-ID, X-SRW-Client, X-SRW-Local-Confirm, X-SRW-Workspace, X-SRW-Workspace-Id, X-SRW-Workspace-Root, X-SRW-File-Name, X-SRW-Api-Token, X-SRW-Open-Api-Token, X-SRW-As-Of, X-SRW-Replay-As-Of, X-SRW-AsOf, X-SRW-AsOf-Date, X-SRW-Replay, X-SRW-Replay-Active, X-SRW-Replaying',
    'Access-Control-Expose-Headers': 'ETag, X-SRW-Volume-Sha256, Content-Disposition, X-Valuation-Data-Cutoff, X-Valuation-Mode',
    Vary: 'Origin',
  };
  if (origin && isAllowedLocalOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }
  return headers;
}

const COMPRESS_MIN_BYTES = 1024;
const DYNAMIC_BROTLI_QUALITY = 4;
const COMPRESSIBLE_STATIC_EXTS = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg', '.xml', '.txt', '.map']);
const staticCompressCache = new Map(); // key -> Buffer
const STATIC_COMPRESS_CACHE_MAX = 64;
const epochEncodedCache = new Map(); // key -> { epoch, bodyBuf, etag, brBuf, gzipBuf }

function negotiateEncoding(req) {
  const ae = String(req?.headers?.['accept-encoding'] || '');
  if (!ae) return null;
  if (/\bbr\b/i.test(ae)) return 'br';
  if (/\bgzip\b/i.test(ae)) return 'gzip';
  return null;
}

function compressBufferSync(buf, encoding, opts = {}) {
  if (encoding === 'br') {
    const quality = Number.isInteger(opts?.brQuality) ? opts.brQuality : DYNAMIC_BROTLI_QUALITY;
    return zlib.brotliCompressSync(buf, {
      params: {
        [zlib.constants.BROTLI_PARAM_QUALITY]: quality,
        [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
      },
    });
  }
  if (encoding === 'gzip') {
    return zlib.gzipSync(buf, { level: buf.length > 2 * 1024 * 1024 ? 4 : 6 });
  }
  return buf;
}

function formatBjtDate(ms = Date.now()) {
  const ts = Number.isFinite(ms) ? ms : Date.now();
  return new Date(ts + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function computeStrongEtag(buf) {
  return `"${crypto.createHash('sha256').update(buf).digest('hex').slice(0, 24)}"`;
}

function formatRepresentationEtag(baseEtag, encoding) {
  if (!baseEtag) return null;
  const enc = encoding && encoding !== 'identity' ? String(encoding).trim().toLowerCase() : '';
  if (!enc) return baseEtag;
  const isWeak = /^W\//i.test(baseEtag);
  const raw = baseEtag.replace(/^W\//i, '').trim().replace(/^"|"$/g, '');
  return `${isWeak ? 'W/' : ''}"${raw}-${enc}"`;
}

function isIfNoneMatchHit(ifNoneMatchHeader, etag, baseEtag = null) {
  if (!ifNoneMatchHeader || !etag) return false;
  const raw = String(ifNoneMatchHeader).trim();
  if (!raw) return false;
  if (raw === '*') return true;
  const cleanTarget = etag.replace(/^W\//i, '').trim();
  const cleanBase = baseEtag ? baseEtag.replace(/^W\//i, '').trim() : null;
  return raw
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)
    .some((part) => {
      const isWeakPart = /^W\//i.test(part);
      const cleanPart = part.replace(/^W\//i, '').trim();
      if (cleanPart === cleanTarget) return true;
      if (isWeakPart && cleanBase && cleanPart === cleanBase) return true;
      return false;
    });
}

function mergeVaryHeader(corsHeaders, extraToken) {
  const base = String(corsHeaders?.Vary || 'Origin');
  if (!extraToken) return base;
  const parts = base.split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === extraToken.toLowerCase())) {
    parts.push(extraToken);
  }
  return parts.join(', ');
}

function sendEncodedJsonBuffer(res, status, entry, req = null, opts = {}) {
  const effReq = req || res._srwReq || null;
  const method = String(effReq?.method || '').toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD';
  const cors = buildCorsHeaders(effReq);
  const existingCc = typeof res.getHeader === 'function' ? res.getHeader('Cache-Control') : null;
  const allowEtag = isReadMethod && status === 200 && opts.etag !== false && Boolean(entry.etag);
  const vary = mergeVaryHeader(cors, 'Accept-Encoding');

  let encoding = null;
  if (!opts.noCompress && entry.bodyBuf.length >= COMPRESS_MIN_BYTES) {
    encoding = negotiateEncoding(effReq);
  }
  const repEtag = allowEtag ? formatRepresentationEtag(entry.etag, encoding) : null;

  if (allowEtag && isIfNoneMatchHit(effReq?.headers?.['if-none-match'], repEtag, entry.etag)) {
    res.writeHead(304, {
      ...cors,
      Vary: vary,
      ETag: repEtag,
      'Cache-Control': existingCc || 'no-cache',
    });
    res.end();
    return;
  }

  let outBuf = entry.bodyBuf;
  if (encoding === 'br') {
    if (!entry.brBuf) entry.brBuf = compressBufferSync(entry.bodyBuf, 'br');
    outBuf = entry.brBuf;
  } else if (encoding === 'gzip') {
    if (!entry.gzipBuf) entry.gzipBuf = compressBufferSync(entry.bodyBuf, 'gzip');
    outBuf = entry.gzipBuf;
  }

  const headers = {
    'Content-Type': 'application/json; charset=utf-8',
    ...cors,
    Vary: vary,
    'Cache-Control': existingCc || (allowEtag ? 'no-cache' : 'no-store'),
    'Content-Length': outBuf.length,
  };
  if (allowEtag) headers.ETag = repEtag;
  if (encoding) headers['Content-Encoding'] = encoding;

  res.writeHead(status, headers);
  res.end(method === 'HEAD' ? undefined : outBuf);
}

function sendJson(res, status, data, req = null, opts = {}) {
  if (res._finishChat?.(status, data)) return;
  const bodyBuf = Buffer.from(JSON.stringify(data), 'utf8');
  const effReq = req || res._srwReq || null;
  const method = String(effReq?.method || '').toUpperCase();
  const isReadMethod = method === 'GET' || method === 'HEAD';
  const etag = isReadMethod && status === 200 && opts.etag !== false ? computeStrongEtag(bodyBuf) : null;
  sendEncodedJsonBuffer(res, status, { bodyBuf, etag, brBuf: null, gzipBuf: null }, effReq, opts);
}

function sendEpochCachedJson(res, cacheKey, epoch, producer, req = null) {
  let cached = epochEncodedCache.get(cacheKey);
  if (!cached || cached.epoch !== epoch) {
    const data = producer();
    const bodyBuf = Buffer.from(JSON.stringify(data), 'utf8');
    cached = {
      epoch,
      bodyBuf,
      etag: computeStrongEtag(bodyBuf),
      brBuf: null,
      gzipBuf: null,
    };
    if (epochEncodedCache.size > 16) epochEncodedCache.clear();
    epochEncodedCache.set(cacheKey, cached);
  }
  sendEncodedJsonBuffer(res, 200, cached, req);
}

// ============================================================================
// Active-client-only SSE Delta Pump (0 CPU when no SSE clients connected)
// ============================================================================
let sseDeltaPumpTimer = null;
const lastJobSigs = new Map();
let lastPipelineSig = '';
let lastBotAlertSig = '';
let sseTickCounter = 0;

function buildPipelineSummarySnapshot() {
  const sidebar = readLightweightSidebarSummary();
  const jobs = listJobs();
  const activeJobCount = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
  let unreadAlertCount = 0;
  try {
    const sigMod = require('./signal-matrix-engine.cjs');
    if (typeof sigMod.queryAlertStream === 'function') {
      unreadAlertCount = Number(sigMod.queryAlertStream({ limit: 1 }).unreadCount || 0);
    }
  } catch {
    // non-fatal
  }
  return {
    activeJobCount,
    unreadAlertCount,
    unreadBotAlerts: Number(sidebar.unreadBotAlerts || 0),
    intelPendingCount: Number(sidebar.intelPendingCount || 0),
    techAlertCount: Number(sidebar.techAlertCount || 0),
    techHighSeverityCount: Number(sidebar.techHighSeverityCount || 0),
    workspaceEpoch: getWorkspaceEpoch(),
  };
}

function stopSseDeltaPump() {
  if (sseDeltaPumpTimer) {
    clearInterval(sseDeltaPumpTimer);
    sseDeltaPumpTimer = null;
  }
}

function ensureSseDeltaPump() {
  if (sseDeltaPumpTimer) return;
  sseDeltaPumpTimer = setInterval(() => {
    if (getEventBusStats().clientCount <= 0) {
      stopSseDeltaPump();
      return;
    }
    sseTickCounter += 1;
    // 1. Diff jobs (fast in-memory Map scan)
    let jobChanged = false;
    try {
      const jobs = listJobs();
      const activeCount = jobs.filter((j) => j.status === 'running' || j.status === 'queued').length;
      const seen = new Set();
      for (const job of jobs.slice(0, 30)) {
        seen.add(job.id);
        const sig = `${job.status}|${job.pct ?? 0}|${job.stage || ''}|${job.finishedAt || ''}|${job.error || ''}`;
        if (lastJobSigs.get(job.id) !== sig) {
          const hadPrev = lastJobSigs.has(job.id);
          lastJobSigs.set(job.id, sig);
          if (hadPrev || job.status === 'running' || job.status === 'queued') {
            emitJobUpdate(job, activeCount);
            jobChanged = true;
          }
        }
      }
      for (const oldId of [...lastJobSigs.keys()]) {
        if (!seen.has(oldId)) lastJobSigs.delete(oldId);
      }
    } catch {
      // ignore
    }

    // 2. Pipeline & bot alert delta (on job change or every 10s)
    if (jobChanged || sseTickCounter % 10 === 0) {
      try {
        const summary = buildPipelineSummarySnapshot();
        const sig = JSON.stringify(summary);
        if (sig !== lastPipelineSig) {
          lastPipelineSig = sig;
          emitPipelineUpdate(summary);
        }
      } catch {
        // ignore
      }
      try {
        if (typeof slimeBotMod.getBotAlertFeedDelta === 'function') {
          const delta = slimeBotMod.getBotAlertFeedDelta({ limit: 15 });
          const botSig = `${delta.unreadCount || 0}|${delta.latestId || ''}|${delta.totalCount || 0}`;
          if (botSig !== lastBotAlertSig) {
            const hadPrev = Boolean(lastBotAlertSig);
            lastBotAlertSig = botSig;
            if (hadPrev) {
              emitBotAlert({
                unreadCount: Number(delta.unreadCount || 0),
                latestAlerts: Array.isArray(delta.alerts) ? delta.alerts : [],
              });
            }
          }
        }
      } catch {
        // ignore
      }
    }
  }, 1000);
  if (typeof sseDeltaPumpTimer.unref === 'function') {
    sseDeltaPumpTimer.unref();
  }
}

const PARSED_JSON_BODY_SYM = Symbol('srw.parsedJsonBody');
const PARSED_JSON_BODY_INFLIGHT_SYM = Symbol('srw.parsedJsonBodyInflight');

function readJsonBody(req, maxBytes = 35 * 1024 * 1024) {
  const limit = Math.max(1024, Number(maxBytes) || 35 * 1024 * 1024);
  const unwrap = (entry) => {
    if (!entry.ok) return Promise.reject(entry.error);
    if (entry.byteLength > limit) {
      return Promise.reject(
        Object.assign(new Error(`请求体超过 ${(limit / (1024 * 1024)).toFixed(1)}MB 限制`), { statusCode: 413 })
      );
    }
    return Promise.resolve(entry.value);
  };

  if (req && req[PARSED_JSON_BODY_SYM]) {
    return unwrap(req[PARSED_JSON_BODY_SYM]);
  }
  if (req && req[PARSED_JSON_BODY_INFLIGHT_SYM]) {
    return req[PARSED_JSON_BODY_INFLIGHT_SYM].then(unwrap);
  }

  const entryPromise = new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (entry) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (req) {
        req[PARSED_JSON_BODY_SYM] = entry;
        delete req[PARSED_JSON_BODY_INFLIGHT_SYM];
      }
      resolve(entry);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, byteLength: size, error: new Error('读取请求体超时') });
      try { req.destroy(); } catch { /* ignore */ }
    }, 30000);
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        try { req.resume(); } catch { /* ignore */ }
        finish({
          ok: false,
          byteLength: size,
          error: Object.assign(new Error(`请求体超过 ${(limit / (1024 * 1024)).toFixed(1)}MB 限制`), { statusCode: 413 }),
        });
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      try {
        const reqMethod = String(req.method || '').toUpperCase();
        const reqPath = String(req.url || '').split('?')[0];
        const isRecoveryBypassWrite =
          reqPath === '/api/shutdown' ||
          reqPath === '/api/backups/volumes/recovery-retry' ||
          reqPath === '/api/backups/recovery/retry' ||
          reqPath.startsWith('/api/access/');
        if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(reqMethod) && !isRecoveryBypassWrite) {
          assertRestoreRecoveryClean('http.body');
        }
      } catch (recoveryErr) {
        finish({ ok: false, byteLength: size, error: recoveryErr });
        return;
      }
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        finish({ ok: true, byteLength: size, value: raw ? JSON.parse(raw) : {} });
      } catch {
        finish({ ok: false, byteLength: size, error: new Error('无效的 JSON 请求体') });
      }
    });
    req.on('error', (err) => {
      finish({ ok: false, byteLength: size, error: err });
    });
  });

  if (req) {
    req[PARSED_JSON_BODY_INFLIGHT_SYM] = entryPromise;
  }
  return entryPromise.then(unwrap);
}

function resolveRealPathOrNearestAncestor(targetPath) {
  let cursor = path.resolve(targetPath);
  const tail = [];
  for (;;) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        throw err;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return tail.length ? path.join(cursor, ...tail.reverse()) : cursor;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function safeResolveInProject(relPath) {
  const resolved = path.resolve(PATHS.currentDir, relPath);
  const rootNorm = path.resolve(PATHS.projectRoot);
  const rel = path.relative(rootNorm, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw Object.assign(new Error('禁止访问项目目录之外的文件'), { statusCode: 403 });
  }
  const realRoot = resolveRealPathOrNearestAncestor(rootNorm);
  const realResolved = resolveRealPathOrNearestAncestor(resolved);
  const realRel = path.relative(realRoot, realResolved);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw Object.assign(new Error('禁止访问项目目录之外的文件（符号链接越界）'), { statusCode: 403 });
  }
  return realResolved;
}

function toShanghaiOffsetIso(input = Date.now()) {
  const ms = typeof input === 'number' ? input : Date.parse(String(input || ''));
  const safeMs = Number.isFinite(ms) ? ms : Date.now();
  return new Date(safeMs + 8 * 60 * 60 * 1000).toISOString().slice(0, 19) + '+08:00';
}

function isStrictCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const ms = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(value);
}

function toFiniteNumber(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function parseMarketAsOfIso(rawAsOf, expectedDate) {
  const s = String(rawAsOf || '').trim();
  if (!s) return null;
  const full = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::(\d{2}))?/.exec(s);
  if (full) {
    if (expectedDate && full[1] !== expectedDate) return null;
    if (!isStrictCalendarDate(full[1])) return null;
    return `${full[1]}T${full[2]}:${full[3] || '00'}+08:00`;
  }
  const hmOnly = /^(\d{2}:\d{2})(?::(\d{2}))?$/.exec(s);
  if (hmOnly && expectedDate && isStrictCalendarDate(expectedDate)) {
    return `${expectedDate}T${hmOnly[1]}:${hmOnly[2] || '00'}+08:00`;
  }
  return null;
}

function isWorkspaceStillActive(expectedWorkspaceId) {
  if (typeof expectedWorkspaceId !== 'string' || !expectedWorkspaceId.trim()) return true;
  try {
    return path.resolve(getActiveProjectRootReadOnly()).toLowerCase() === path.resolve(expectedWorkspaceId.trim()).toLowerCase();
  } catch {
    return false;
  }
}

function withReadonlyTimeout(promise, ms = 4000) {
  let timer;
  return Promise.race([
    Promise.resolve()
      .then(() => promise)
      .catch(() => null),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function extractCutoffHHMM(cutoff, fallbackHHMM) {
  const s = String(cutoff || '').trim();
  const isoMatch = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2})/.exec(s);
  if (isoMatch) return isoMatch[1];
  const hmMatch = /^(\d{2}:\d{2})$/.exec(s);
  if (hmMatch) return hmMatch[1];
  return fallbackHHMM;
}

async function collectSessionLiveEvidence(sessionId, date, cutoff, ctx = {}) {
  try {
    const todayCn = toShanghaiOffsetIso().slice(0, 10);
    if (date !== todayCn) return [];

    // 收盘时段若当前工作区已有本地行情包，优先交由 engine 读取本地权威行情包
    if (sessionId === 'close' && ctx?.packetsDir) {
      const localPacketPath = path.join(ctx.packetsDir, `${date}_intraday_packet.json`);
      if (fs.existsSync(localPacketPath)) return [];
    }

    const facts = [];
    const pushFact = (item) => {
      const numVal = toFiniteNumber(item?.value);
      if (numVal === null) return false;
      if (!isStrictCalendarDate(item?.date)) return false;
      if (!item?.available_at || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/.test(item.available_at)) return false;
      facts.push({
        id: item.id,
        stepId: item.stepId,
        metric: item.metric,
        date: item.date,
        kind: item.kind || 'same_day',
        state: 'observed',
        value: Number(numVal.toFixed(2)),
        unit: item.unit,
        scope: item.scope,
        source: item.source,
        chain: item.chain,
        available_at: item.available_at,
      });
      return true;
    };

    const pushMissing = ({ id, stepId, metric, reason }) => {
      facts.push({
        id,
        stepId,
        metric,
        date,
        kind: 'same_day',
        state: 'missing',
        value: null,
        reason,
      });
    };

    const finalizeFacts = () => (facts.some((f) => f.state === 'observed') ? facts : []);

    if (sessionId === 'pre_market') {
      const [globalRes, tempRes] = await Promise.all([
        withReadonlyTimeout(fetchGlobalMarketsOverview(), 4000),
        withReadonlyTimeout(getMarketTempOverview({ market: 'CN', days: 60 }), 4000),
      ]);
      let overnightCount = 0;
      if (globalRes?.ok && globalRes.fetchedAt) {
        const avail = toShanghaiOffsetIso(globalRes.fetchedAt);
        const candidates = [...(globalRes.futures || []), ...(globalRes.globalStocks || [])]
          .filter((item) => item && toFiniteNumber(item.pct) !== null)
          .slice(0, 3);
        candidates.forEach((item, idx) => {
          if (
            pushFact({
              id: `LIVE_OVN_${idx + 1}`,
              stepId: 'overnight_global',
              metric: `隔夜外围 ${item.name || item.code || `#${idx + 1}`}`,
              date,
              kind: 'same_day',
              value: toFiniteNumber(item.pct),
              unit: '%',
              scope: '全球外盘实时只读快照',
              source: '全球市场行情快照',
              chain: `LIVE-OVN-${date.replaceAll('-', '')}`,
              available_at: avail,
            })
          ) {
            overnightCount += 1;
          }
        });
      }
      if (overnightCount === 0) {
        pushMissing({
          id: 'GAP_OVN_GLOBAL',
          stepId: 'overnight_global',
          metric: '隔夜外围行情与宏观锚点',
          reason: '未拉取到有效的隔夜外盘涨跌幅快照。',
        });
      }

      // 盘前温度：从真实 indices / selectedIndex / series 读取严格早于今日的前日收盘记录，
      // 严禁对当日新读硬填前日 16:00，保留真实可核验采集时间戳由门禁校验。
      let premarketTempAdded = false;
      if (tempRes?.ok && tempRes.fetchedAt) {
        const avail = toShanghaiOffsetIso(tempRes.fetchedAt);
        const seriesArr = Array.isArray(tempRes.series) ? tempRes.series : [];
        const prevSeriesPt = [...seriesArr]
          .reverse()
          .find((pt) => pt && isStrictCalendarDate(pt.date) && pt.date < date && toFiniteNumber(pt.temperature) !== null);
        const primaryIdx =
          tempRes.selectedIndex ||
          (Array.isArray(tempRes.indices)
            ? tempRes.indices.find((idxItem) => idxItem && toFiniteNumber(idxItem.temperature) !== null)
            : null);
        if (prevSeriesPt) {
          premarketTempAdded = pushFact({
            id: 'LIVE_PRE_TEMP',
            stepId: 'premarket_risk',
            metric: `前日温度（${primaryIdx?.name || tempRes.selectedIndexId || 'A股主指数'}）`,
            date: prevSeriesPt.date,
            kind: 'prior',
            value: toFiniteNumber(prevSeriesPt.temperature),
            unit: '分',
            scope: `${primaryIdx?.name || 'A股指数'} 前一交易日收盘`,
            source: '行情温度日线只读快照',
            chain: `LIVE-TEMP-${prevSeriesPt.date.replaceAll('-', '')}`,
            available_at: avail,
          });
        } else if (primaryIdx && isStrictCalendarDate(tempRes.asOfDate) && tempRes.asOfDate < date) {
          premarketTempAdded = pushFact({
            id: 'LIVE_PRE_TEMP',
            stepId: 'premarket_risk',
            metric: `前日温度（${primaryIdx.name || primaryIdx.id || 'A股主指数'}）`,
            date: tempRes.asOfDate,
            kind: 'prior',
            value: toFiniteNumber(primaryIdx.temperature),
            unit: '分',
            scope: `${primaryIdx.name || 'A股指数'} 前一交易日收盘`,
            source: '行情温度日线只读快照',
            chain: `LIVE-TEMP-${tempRes.asOfDate.replaceAll('-', '')}`,
            available_at: avail,
          });
        }
      }
      if (!premarketTempAdded) {
        pushMissing({
          id: 'GAP_PRE_TEMP',
          stepId: 'premarket_risk',
          metric: '异动红线与前日温度',
          reason: '未获取到早于追踪日的前日收盘温度档案。',
        });
      }

      try {
        if (isWorkspaceStillActive(ctx?.workspaceId)) {
          const intel = getIntelHubOverview();
          const batches = Array.isArray(intel?.batches) ? intel.batches : [];
          const totalItems = batches.reduce(
            (acc, b) => acc + (Array.isArray(b?.items) ? b.items.length : toFiniteNumber(b?.count) || 0),
            0
          );
          if (totalItems > 0 && intel?.updatedAt) {
            pushFact({
              id: 'LIVE_INTEL_CNT',
              stepId: 'intel_overnight',
              metric: '隔夜情报归档条目',
              date,
              kind: 'same_day',
              value: totalItems,
              unit: '条',
              scope: '本地情报站只读汇总',
              source: '本地情报站',
              chain: `LIVE-INTEL-${date.replaceAll('-', '')}`,
              available_at: toShanghaiOffsetIso(intel.updatedAt),
            });
          }
        }
      } catch {
        // non-fatal
      }
      return finalizeFacts();
    }

    if (sessionId === 'auction') {
      const st = await withReadonlyTimeout(fetchShortTermDashboard(false), 4000);
      let auctionCount = 0;
      if (st?.ok && st.tradeDate === date && st.fetchedAt) {
        // 独立聚合字段（红盘率/情绪分）严禁借用指数分时点位时间，必须使用各自看板真实采集时间
        const avail = toShanghaiOffsetIso(st.fetchedAt);
        const temp = st.temperature || {};
        if (toFiniteNumber(temp.redRatePct) !== null) {
          if (
            pushFact({
              id: 'LIVE_AUC_RED',
              stepId: 'auction_pulse',
              metric: '竞价红盘率',
              date,
              kind: 'same_day',
              value: toFiniteNumber(temp.redRatePct),
              unit: '%',
              scope: '沪深全市场竞价快照',
              source: '短线情绪实时快照',
              chain: `LIVE-AUC-${date.replaceAll('-', '')}`,
              available_at: avail,
            })
          ) {
            auctionCount += 1;
          }
        }
        if (toFiniteNumber(temp.sentimentScore) !== null) {
          if (
            pushFact({
              id: 'LIVE_AUC_SENT',
              stepId: 'auction_pulse',
              metric: '竞价短线情绪温度',
              date,
              kind: 'same_day',
              value: toFiniteNumber(temp.sentimentScore),
              unit: '分',
              scope: '沪深全市场竞价快照',
              source: '短线情绪实时快照',
              chain: `LIVE-AUC-${date.replaceAll('-', '')}`,
              available_at: avail,
            })
          ) {
            auctionCount += 1;
          }
        }
      }
      if (auctionCount === 0) {
        pushMissing({
          id: 'GAP_AUC_PULSE',
          stepId: 'auction_pulse',
          metric: '竞价强弱与对比篮子',
          reason: '未获取到当日有效竞价快照数据。',
        });
      }
      return finalizeFacts();
    }

    if (sessionId === 'midday') {
      const canFetchEtf = isWorkspaceStillActive(ctx?.workspaceId);
      const [st, etf] = await Promise.all([
        withReadonlyTimeout(fetchShortTermDashboard(false), 4000),
        canFetchEtf ? withReadonlyTimeout(fetchEtfFlowDashboard({ forceRefresh: false }), 4000) : Promise.resolve(null),
      ]);
      const cutoffHHMM = extractCutoffHHMM(cutoff, '11:30');
      const cutoffIsoEff = /^\d{4}-\d{2}-\d{2}T/.test(String(cutoff || '')) ? String(cutoff) : `${date}T${cutoffHHMM}:00+08:00`;
      const cutoffMs = Date.parse(cutoffIsoEff);
      let amtAdded = false;
      let redAdded = false;
      let tempAdded = false;

      if (st?.ok && st.tradeDate === date && st.fetchedAt) {
        const fetchedIso = toShanghaiOffsetIso(st.fetchedAt);
        const fetchedMs = Date.parse(fetchedIso);
        const fetchedHHMM = fetchedIso.slice(11, 16);
        const sseObj = st.indexIntraday?.sse;
        const sseDate = String(sseObj?.tradeDate || sseObj?.date || '').trim();
        const sseLastTime = typeof sseObj?.lastTime === 'string' ? sseObj.lastTime.trim() : '';

        // 独立聚合字段（成交额、红盘率、温度、行业大单代理）严格区分交易阶段：
        // - 抓取时间 <= 实际 cutoff：使用真实抓取时间 fetchedIso
        // - 午间休市窗口内抓取（11:30 <= fetched < 13:00）且 cutoff >= 11:30 且当日上证分时确实走到上午收盘终值（same date 且 11:25 <= lastTime <= 11:30）：上午盘真实定格在 11:30:00
        // - 下午盘/盘后或分时为前一日/早盘停顿点：绝不补盖当日 11:30，按真实 fetchedIso 交由门禁拦截
        const isMiddayBreakFrozen =
          fetchedIso.slice(0, 10) === date &&
          fetchedHHMM >= '11:30' &&
          fetchedHHMM < '13:00' &&
          cutoffHHMM >= '11:30' &&
          Boolean(sseObj?.available) &&
          sseDate === date &&
          Boolean(sseLastTime && /^\d{2}:\d{2}$/.test(sseLastTime) && sseLastTime >= '11:25' && sseLastTime <= '11:30');
        const aggAvail =
          Number.isFinite(fetchedMs) && Number.isFinite(cutoffMs) && fetchedMs <= cutoffMs
            ? fetchedIso
            : isMiddayBreakFrozen
            ? `${date}T11:30:00+08:00`
            : fetchedIso;

        const temp = st.temperature || {};
        if (toFiniteNumber(temp.twoMarketAmtYi) !== null) {
          amtAdded = pushFact({
            id: 'LIVE_MID_AMT',
            stepId: 'midday_breadth_vol',
            metric: '半日两市成交额',
            date,
            kind: 'same_day',
            value: toFiniteNumber(temp.twoMarketAmtYi),
            unit: '亿元',
            scope: '沪深两市半日盘面快照',
            source: '短线情绪实时快照',
            chain: `LIVE-MID-${date.replaceAll('-', '')}`,
            available_at: aggAvail,
          });
        }
        if (toFiniteNumber(temp.redRatePct) !== null) {
          redAdded = pushFact({
            id: 'LIVE_MID_RED',
            stepId: 'midday_breadth_vol',
            metric: '半日红盘率',
            date,
            kind: 'same_day',
            value: toFiniteNumber(temp.redRatePct),
            unit: '%',
            scope: '沪深全市场半日盘面快照',
            source: '短线情绪实时快照',
            chain: `LIVE-MID-${date.replaceAll('-', '')}`,
            available_at: aggAvail,
          });
        }
        if (toFiniteNumber(temp.sentimentScore) !== null) {
          tempAdded = pushFact({
            id: 'LIVE_MID_TEMP',
            stepId: 'midday_breadth_vol',
            metric: '半日盘面温度',
            date,
            kind: 'same_day',
            value: toFiniteNumber(temp.sentimentScore),
            unit: '分',
            scope: '沪深全市场半日盘面快照',
            source: '短线情绪实时快照',
            chain: `LIVE-MID-${date.replaceAll('-', '')}`,
            available_at: aggAvail,
          });
        }
        if (toFiniteNumber(temp.mainNetSumYi) !== null) {
          pushFact({
            id: 'LIVE_MID_MAIN_PROXY',
            stepId: 'midday_fund_proxy',
            metric: '半日行业大单净流（二级市场代理观察）',
            date,
            kind: 'same_day',
            value: toFiniteNumber(temp.mainNetSumYi),
            unit: '亿元',
            scope: 'A股行业板块（二级市场代理观察）',
            source: '东方财富行业大单二级代理快照',
            chain: `LIVE-MID-PROXY-${date.replaceAll('-', '')}`,
            available_at: aggAvail,
          });
        }

        // 上证指数分钟截面严格按实际 cutoffHHMM 选最新 <= cutoffHHMM 点位，且仅记为辅助指数参考（不归入 midday_breadth_vol 掩盖成交额/广度/温度缺失）
        const sse = st.indexIntraday?.sse;
        if (sse?.available && sse.tradeDate === date && Array.isArray(sse.points)) {
          const amPts = sse.points.filter((pt) => typeof pt?.t === 'string' && /^\d{2}:\d{2}$/.test(pt.t) && pt.t <= cutoffHHMM);
          const amLast = amPts[amPts.length - 1] || null;
          const preClose = toFiniteNumber(sse.preClose);
          const amPrice = toFiniteNumber(amLast?.p);
          if (amLast && preClose !== null && preClose > 0 && amPrice !== null) {
            const amPct = ((amPrice - preClose) / preClose) * 100;
            pushFact({
              id: 'LIVE_MID_SSE_REF_PCT',
              stepId: null,
              metric: `截至 ${amLast.t} 上证指数涨跌幅`,
              date,
              kind: 'same_day',
              value: amPct,
              unit: '%',
              scope: `上证指数 ${amLast.t} 分钟截面参考`,
              source: '指数分钟分时快照',
              chain: `LIVE-MID-SSE-${date.replaceAll('-', '')}`,
              available_at: `${date}T${amLast.t}:00+08:00`,
            });
          }
        }
      }

      if (!amtAdded) {
        pushMissing({
          id: 'GAP_MID_AMT',
          stepId: 'midday_breadth_vol',
          metric: '半日两市成交额',
          reason: `未获取到截至 ${cutoffHHMM} 可核对的半日成交额。`,
        });
      }
      if (!redAdded) {
        pushMissing({
          id: 'GAP_MID_RED',
          stepId: 'midday_breadth_vol',
          metric: '半日红盘广度',
          reason: `未获取到截至 ${cutoffHHMM} 可核对的半日红盘广度。`,
        });
      }
      if (!tempAdded) {
        pushMissing({
          id: 'GAP_MID_TEMP',
          stepId: 'midday_breadth_vol',
          metric: '半日盘面温度',
          reason: `未获取到截至 ${cutoffHHMM} 可核对的半日盘面温度。`,
        });
      }

      // 核心宽基 ETF 上午二级成交估算：严格按实际 cutoffHHMM 选点，文案严避引擎排除词
      if (etf?.ok && isWorkspaceStillActive(ctx?.workspaceId) && etf.intraday?.available && etf.intraday.tradeDate === date && Array.isArray(etf.intraday.minuteSeries)) {
        const amEtfPts = etf.intraday.minuteSeries.filter(
          (pt) => typeof pt?.time === 'string' && /^\d{2}:\d{2}$/.test(pt.time) && pt.time <= cutoffHHMM && toFiniteNumber(pt.cumAmtYi) !== null
        );
        const amEtfLast = amEtfPts[amEtfPts.length - 1] || null;
        if (amEtfLast && toFiniteNumber(amEtfLast.cumAmtYi) > 0) {
          pushFact({
            id: 'LIVE_MID_ETF_PROXY',
            stepId: 'midday_fund_proxy',
            metric: '半日核心宽基 ETF 二级市场成交估算',
            date,
            kind: 'same_day',
            value: toFiniteNumber(amEtfLast.cumAmtYi),
            unit: '亿元',
            scope: `核心20宽基 ETF 截至 ${amEtfLast.time}（二级成交估算）`,
            source: 'ETF 盘中二级成交分钟序列',
            chain: `LIVE-MID-ETF-${date.replaceAll('-', '')}`,
            available_at: `${date}T${amEtfLast.time}:00+08:00`,
          });
        }
      }
      return finalizeFacts();
    }

    if (sessionId === 'close') {
      const canFetchEtf = isWorkspaceStillActive(ctx?.workspaceId);
      const [st, etf] = await Promise.all([
        withReadonlyTimeout(fetchShortTermDashboard(false), 4000),
        canFetchEtf ? withReadonlyTimeout(fetchEtfFlowDashboard({ forceRefresh: false }), 4000) : Promise.resolve(null),
      ]);
      let closeCount = 0;
      if (st?.ok && st.tradeDate === date && st.fetchedAt) {
        const fetchedIso = toShanghaiOffsetIso(st.fetchedAt);
        const fetchedHHMM = fetchedIso.slice(11, 16);
        const sseLastTime = typeof st.indexIntraday?.sse?.lastTime === 'string' ? st.indexIntraday.sse.lastTime.trim() : '';
        // 收盘交易阶段硬校验：A 股 15:00 方才收盘，盘中抓取（< 15:00）严禁标为收盘 observed
        const marketClosed = fetchedIso.slice(0, 10) > date || (fetchedIso.slice(0, 10) === date && fetchedHHMM >= '15:00' && (!sseLastTime || sseLastTime >= '15:00'));
        if (marketClosed) {
          const temp = st.temperature || {};
          if (toFiniteNumber(temp.twoMarketAmtYi) !== null) {
            if (
              pushFact({
                id: 'LIVE_CLS_AMT',
                stepId: 'close_market_summary',
                metric: '收盘两市成交额',
                date,
                kind: 'same_day',
                value: toFiniteNumber(temp.twoMarketAmtYi),
                unit: '亿元',
                scope: '沪深两市全天收盘',
                source: '短线情绪收盘快照',
                chain: `LIVE-CLS-${date.replaceAll('-', '')}`,
                available_at: fetchedIso,
              })
            ) {
              closeCount += 1;
            }
          }
          if (toFiniteNumber(temp.ztCount) !== null) {
            if (
              pushFact({
                id: 'LIVE_CLS_ZT',
                stepId: 'close_market_summary',
                metric: '收盘涨停家数',
                date,
                kind: 'same_day',
                value: toFiniteNumber(temp.ztCount),
                unit: '家',
                scope: '沪深全市场收盘',
                source: '短线情绪收盘快照',
                chain: `LIVE-CLS-${date.replaceAll('-', '')}`,
                available_at: fetchedIso,
              })
            ) {
              closeCount += 1;
            }
          }
          if (toFiniteNumber(temp.dtCount) !== null) {
            if (
              pushFact({
                id: 'LIVE_CLS_DT',
                stepId: 'close_market_summary',
                metric: '收盘跌停家数',
                date,
                kind: 'same_day',
                value: toFiniteNumber(temp.dtCount),
                unit: '家',
                scope: '沪深全市场收盘',
                source: '短线情绪收盘快照',
                chain: `LIVE-CLS-${date.replaceAll('-', '')}`,
                available_at: fetchedIso,
              })
            ) {
              closeCount += 1;
            }
          }
        }
      }
      if (closeCount === 0) {
        pushMissing({
          id: 'GAP_CLS_SUMMARY',
          stepId: 'close_market_summary',
          metric: '收盘行情与梯队',
          reason: '当日尚未收盘或未获取到 15:00 后的有效收盘快照数据。',
        });
      }

      // ETF 盘后官方份额：从 allItems 顶层字段 officialAsOfDate / officialStatus / officialNetFlowYi 读取，严验工作区与日期
      if (etf?.ok && isWorkspaceStillActive(ctx?.workspaceId) && etf.fetchedAt && Array.isArray(etf.allItems)) {
        const officialToday = etf.allItems.filter(
          (item) =>
            item &&
            item.officialAsOfDate === date &&
            toFiniteNumber(item.officialNetFlowYi) !== null &&
            typeof item.officialStatus === 'string' &&
            item.officialStatus.trim() !== '' &&
            !/待披露|不可比|区间变化/.test(item.officialStatus)
        );
        if (officialToday.length > 0) {
          const officialSum = officialToday.reduce((acc, item) => acc + toFiniteNumber(item.officialNetFlowYi), 0);
          pushFact({
            id: 'LIVE_CLS_ETF_OFFICIAL',
            stepId: 'etf_official_note',
            metric: '盘后官方 ETF 份额变动估算汇总',
            date,
            kind: 'same_day',
            value: officialSum,
            unit: '亿元',
            scope: `已披露当日官方份额的 ${officialToday.length} 只 ETF（盘后清算披露）`,
            source: '交易所盘后官方份额披露记录',
            chain: `LIVE-CLS-ETF-${date.replaceAll('-', '')}`,
            available_at: toShanghaiOffsetIso(etf.fetchedAt),
          });
        }
      }
      return finalizeFacts();
    }

    return finalizeFacts();
  } catch {
    return [];
  }
}

async function summarizeSessionFactsWithAi({ sessionId, date, cutoff, facts, hypothesisIds, hypotheses } = {}) {
  const reqWorkspaceId = getActiveProjectRootReadOnly();
  try {
    if (!Array.isArray(facts) || facts.length < 2) return {};
    const cfg = getSafeConfigForClient(false);
    const activeProvider = cfg?.provider;
    // CLI provider 无法从接口层硬关联网搜索工具，直接优雅降级返回空对象，仅允许受控 API provider 执行门禁内纯文本排序
    if (!activeProvider || activeProvider === 'codex_cli' || activeProvider === 'agy_cli' || activeProvider === 'gemini_cli') return {};
    if (!cfg?.[activeProvider]?.hasApiKey) return {};

    const allowedIds = new Set(facts.map((f) => String(f?.id || '').trim()).filter(Boolean));
    const hypBriefs = Array.isArray(hypotheses)
      ? hypotheses.map((h) => ({
          id: h.hypothesisId,
          fact: h.fact,
          falsifyCondition: h.falsifyCondition,
        }))
      : [];
    const modelRes = await invokeModel({
      systemPrompt:
        '你是客观盘面事实排序助手。仅根据传入的已过截止点门禁的事实与已确认假设，给出按相关性由高到低的事实 ID 排序，严禁联网搜索或编造任何未传入的数字或 ID。仅输出合法 JSON：{"factIds":["..."]}。',
      userPrompt: JSON.stringify({
        sessionId,
        date,
        cutoff,
        hypothesisIds: Array.isArray(hypothesisIds) ? hypothesisIds : [],
        hypotheses: hypBriefs,
        facts,
      }),
      expectJson: true,
      disableWebSearch: true,
      timeoutMs: 2200,
      workspaceId: reqWorkspaceId,
    });
    const parsed = parseJsonFromModelOutput(modelRes?.rawText || '');
    if (!Array.isArray(parsed?.factIds)) return {};
    const factIds = [...new Set(parsed.factIds.map((id) => String(id || '').trim()).filter((id) => allowedIds.has(id)))];
    return factIds.length ? { factIds } : {};
  } catch {
    return {};
  }
}

const server = http.createServer(async (req, res) => {
  res._srwReq = req;
  const parsedUrl = new URL(req.url, `http://${HOST}:${getActiveListenPort()}`);
  const pathname = parsedUrl.pathname;

  // 防 DNS Rebinding：在分发任何请求前先校验 HTTP Host 与实际监听端口（合法外部推送入口仅限本机监听地址）
  if (!isAllowedLocalHostHeader(req)) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' });
    res.end(JSON.stringify({ ok: false, error: '非法 Host 请求头：仅允许访问本机实际监听端口' }));
    return;
  }

  if (req.method === 'OPTIONS') {
    const origin = String(req.headers?.origin || '').trim();
    if (origin && !isAllowedLocalOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', Vary: 'Origin' });
      res.end(JSON.stringify({ ok: false, error: '禁止跨源预检访问本地三库工作台 API' }));
      return;
    }
    res.writeHead(204, buildCorsHeaders(req));
    res.end();
    return;
  }

  // 探针模式前置拦截：在读取任何持久化 Webhook Token 之前硬拒 /api/feeds/ingest*（保留 Host 校验与非 Bearer 的本机/写头校验）
  const earlyBlockedFeed = isEarlyBlockedFeedRequest(pathname);
  const hasBearerAuth = /^Bearer\s+\S+/i.test(String(req.headers?.authorization || '').trim());
  if (earlyBlockedFeed && hasBearerAuth) {
    return sendProbeBlocked(res, req, pathname, 'probe_mode_feed_ingest_blocked', sendJson);
  }

  // 全局本地防跨源与写操作 CSRF 门禁（统一强制要求 X-SRW-Client: workbench，仅对通过有效 Bearer Token 校验的 /api/feeds/ingest 保留外部推送例外）
  const isValidBearerFeed = earlyBlockedFeed ? false : isValidExternalBearerFeedRequest(req, pathname);
  if (pathname.startsWith('/api/') && !isValidBearerFeed) {
    if (!isTrustedLocalRequest(req)) {
      return sendJson(res, 403, { ok: false, error: '禁止跨源访问本地三库工作台 API（仅允许本机受信任端口）' }, req);
    }
    const isWriteMethod = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase());
    if (isWriteMethod) {
      const isOpenApiBearerWrite =
        pathname.startsWith('/api/open/v1/') &&
        !pathname.startsWith('/api/open/v1/tokens') &&
        Boolean(
          String(
            req.headers?.authorization ||
              req.headers?.['x-srw-open-api-token'] ||
              req.headers?.['x-srw-api-token'] ||
              ''
          ).trim()
        );
      const clientHdr = String(req.headers?.['x-srw-client'] || '').trim().toLowerCase();
      if (!isOpenApiBearerWrite && clientHdr !== 'workbench') {
        return sendJson(res, 403, { ok: false, error: '写操作缺少本机客户端校验头 X-SRW-Client: workbench' }, req);
      }
    }
  }
  if (earlyBlockedFeed) {
    return sendProbeBlocked(res, req, pathname, 'probe_mode_feed_ingest_blocked', sendJson);
  }

  try {
    // -----------------------------------------------------------------------
    // 探针模式统一路由级默认拒绝门控（严格 Opt-In：仅 SRW_PROBE_MODE=1 生效，早于 onlineAccess.handle 与全部业务路由）
    // -----------------------------------------------------------------------
    if (await handleProbeModeGate(req, res, pathname, parsedUrl, readJsonBody, sendJson)) return;

    // -----------------------------------------------------------------------
    // 邮箱分发版统一在业务路由、授权码、诊断和静态文件之前检查在线批准状态。
    const fromLauncher = process.env.SRW_LAUNCHER_CONTROL && req.headers['x-srw-launcher-control'] === process.env.SRW_LAUNCHER_CONTROL;
    if (pathname.startsWith('/api/launcher/update-file/')) {
      if (!fromLauncher || !onlineAccess) return sendJson(res, 403, {error: '仅限本机启动器。'}, req);
      const fileId = pathname.slice('/api/launcher/update-file/'.length);
      const productFile = isResearchInstaller ? /^msi-r-[a-z0-9-]{1,30}$/ : /^msi-[a-z0-9-]{1,32}$/;
      if (req.method !== 'GET' || !productFile.test(fileId)) return sendJson(res, 404, {error: '找不到更新文件。'}, req);
      await onlineAccess.streamUpdate(res, fileId);
      return;
    }
    const launcherShutdown = fromLauncher && pathname === '/api/shutdown' && req.method === 'POST';
    if (onlineAccess && !launcherShutdown && await onlineAccess.handle(req, res, pathname, readJsonBody)) return;
    // -----------------------------------------------------------------------
    // 备份恢复事务失败 / 进行中时的受限恢复保护锁：放行静态前端、健康探活与恢复自救路由，仅拦截受影响工作区的业务写操作
    // -----------------------------------------------------------------------
    const isWriteMethodForRecovery = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase());
    const isRecoveryAllowedApi =
      pathname === '/api/shutdown' ||
      pathname === '/api/backups/volumes/recovery-status' ||
      pathname === '/api/backups/volumes/recovery-retry' ||
      pathname === '/api/backups/recovery/status' ||
      pathname === '/api/backups/recovery/retry';
    if (pathname.startsWith('/api/') && isWriteMethodForRecovery && !isRecoveryAllowedApi) {
      const recoveryState = getRestoreRecoveryStateReadOnly();
      if (recoveryState.degraded) {
        return sendJson(
          res,
          503,
          {
            ok: false,
            code: 'WORKSPACE_RECOVERY_REQUIRED',
            rollbackStatus: recoveryState.rollbackStatus || (recoveryState.state === 'committing' ? 'in_progress' : 'failed'),
            txId: recoveryState.txId || null,
            preRestoreBackupId: recoveryState.preRestoreBackupId || null,
            error:
              recoveryState.error ||
              '工作区恢复回滚失败或存在未完成恢复事务，当前已进入只读保护与界面自救模式，禁止业务写操作',
            recovery: recoveryState,
          },
          req
        );
      }
    }
    // -----------------------------------------------------------------------
    // 商业版 EULA 未签署后端硬拦截（仅放行健康检查、版本档案、EULA/授权、诊断导出与关机，阻断所有业务写操作）
    // -----------------------------------------------------------------------
    const edCur = getEditionInfo();
    const isWriteReq = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(String(req.method || '').toUpperCase());
    if (
      edCur.isCommercial &&
      isWriteReq &&
      pathname.startsWith('/api/') &&
      !pathname.startsWith('/api/app/eula') &&
      !pathname.startsWith('/api/app/license') &&
      pathname !== '/api/shutdown'
    ) {
      const eulaCur = getEulaStatus();
      if (eulaCur.required && !eulaCur.accepted) {
        return sendJson(
          res,
          451,
          {
            ok: false,
            code: 'EULA_REQUIRED',
            error: '商业版首次使用前必须先阅读并同意《软件许可与合规免责声明 (EULA)》',
          },
          req
        );
      }
    }

    // -----------------------------------------------------------------------
    // 商业版物理阻断社区/公众号/知识星球抓取接口与国内实时选股接口
    // -----------------------------------------------------------------------
    if (
      !edCur.features.allowCommunityScrapers &&
      (pathname.startsWith('/api/intel/wechat/') ||
        pathname.startsWith('/api/intel/zsxq/') ||
        pathname.startsWith('/api/xueqiu/') ||
        pathname === '/api/intel/url-fetch')
    ) {
        return sendJson(
          res,
          403,
          {
            ok: false,
            code: 'EDITION_FEATURE_DISABLED',
            error: edCur.isOpenSource
              ? '开源版默认关闭第三方社区/公众号/任意网页抓取接口，请使用本地研报目录或合规 RSS/Webhook'
              : '商业版已按合规要求关闭第三方社区/公众号/任意网页抓取接口，请使用本地研报目录或合规 RSS/Webhook',
          },
          req
        );
    }

    if (edCur.edition === 'cn_commercial' && pathname === '/api/quant/screen-live') {
      return sendJson(
        res,
        403,
        {
          ok: false,
          code: 'EDITION_FEATURE_DISABLED',
          errorCode: 'EDITION_FEATURE_DISABLED',
          error: '国内商业版不提供全市场实时选股功能，请使用本地历史数据回测实验室进行策略研究验证',
        },
        req
      );
    }

    if (!edCur.features.shortTermMode && pathname.startsWith('/api/short-term/')) {
      return sendJson(
        res,
        403,
        {
          ok: false,
          code: 'SHORT_TERM_MODULE_DISABLED',
          errorCode: 'SHORT_TERM_MODULE_DISABLED',
          error: '当前投研精简版已关闭短线作战模块接口；个股全屏档案请使用 /api/stock/dossier',
        },
        req
      );
    }

    // -----------------------------------------------------------------------
    // 商业化路由级权益门控（personal / permissive 自动放行；enforced 按 Free/Pro/Max 拦截并返回 HTTP 402）
    // -----------------------------------------------------------------------
    if (require('./replay-signals.cjs').isLiveWorkspaceMutation(req.method, pathname)) {
      let replay = extractMergedReplaySignals(req, parsedUrl, null);
      if (!replay.replayActive && /application\/json/i.test(req.headers['content-type'] || '')) {
        replay = extractMergedReplaySignals(req, parsedUrl, await readJsonBody(req));
      }
      if (replay.replayActive) return sendJson(res, 403, {
        ok: false, code: 'REPLAY_ACTION_BLOCKED', error: '历史回溯模式下此操作不能写入或推送实时工作空间。'
      }, req);
    }
    const staticFeature = checkStaticRouteFeature(req.method, pathname);
    if (staticFeature) {
      const denied = checkFeatureEntitlement(staticFeature);
      if (denied) return sendJson(res, 402, denied, req);
    }

    // -----------------------------------------------------------------------
    // API Routes
    // -----------------------------------------------------------------------
    if (
      await handleOpenApiRoutes(req, res, {
        pathname,
        parsedUrl,
        sendJson,
        readJsonBody,
        buildCorsHeaders,
        onlineAccess,
      })
    ) {
      return;
    }

    if (pathname === '/api/v4/events' && req.method === 'GET') {
      const topics = parsedUrl.searchParams.get('topics') || null;
      const lastEventId = parsedUrl.searchParams.get('lastEventId') || req.headers['last-event-id'] || null;
      const client = attachSseClient(req, res, {
        corsHeaders: buildCorsHeaders(req),
        topics,
        workspaceEpoch: getWorkspaceEpoch(),
        lastEventId,
      });
      if (client) {
        ensureSseDeltaPump();
      }
      return;
    }

    if (await handleV4TerminalRoutes(req, res, pathname, parsedUrl, { sendJson, readJsonBody })) return;
    if (await handleV4SignalRoutes(req, res, pathname, parsedUrl, { sendJson, readJsonBody })) return;

    if (pathname === '/api/observability/ai-usage' && req.method === 'GET') {
      const ws = resolveWorkspaceContextReadOnly();
      const rawHdrWs = String(req.headers?.['x-srw-workspace'] || '').trim();
      const hdrWs = rawHdrWs ? (() => { try { return decodeURIComponent(rawHdrWs); } catch { return rawHdrWs; } })() : '';
      const qWs = String(
        parsedUrl.searchParams.get('workspaceId') ||
          parsedUrl.searchParams.get('workspace') ||
          parsedUrl.searchParams.get('workspaceRoot') ||
          ''
      ).trim();
      if (hdrWs) assertWorkspaceHeaderOrTargetMatches(hdrWs, ws);
      if (qWs) assertWorkspaceHeaderOrTargetMatches(qWs, ws);
      const rawLimit = parsedUrl.searchParams.get('recentLimit');
      const recentLimit = rawLimit != null && rawLimit !== '' ? Number(rawLimit) : undefined;
      const summary = observabilityHub.getAiUsageLedgerSummary({
        workspaceId: ws.workspaceRoot,
        sinceIso: parsedUrl.searchParams.get('sinceIso') || parsedUrl.searchParams.get('since') || undefined,
        untilIso: parsedUrl.searchParams.get('untilIso') || parsedUrl.searchParams.get('until') || undefined,
        provider: parsedUrl.searchParams.get('provider') || undefined,
        nodeName: parsedUrl.searchParams.get('nodeName') || undefined,
        ...(Number.isFinite(recentLimit) ? { recentLimit } : {}),
      });
      return sendJson(res, 200, summary, req);
    }

    const aiUsageTraceMatch = pathname.match(/^\/api\/observability\/ai-usage\/traces\/([^/]+)$/);
    if (aiUsageTraceMatch && req.method === 'GET') {
      let traceId = '';
      try {
        traceId = decodeURIComponent(aiUsageTraceMatch[1]).trim();
      } catch {
        return sendJson(res, 400, { ok: false, error: '无效的 traceId 编码' }, req);
      }
      if (!traceId) {
        return sendJson(res, 400, { ok: false, error: '缺少 traceId' }, req);
      }
      const ws = resolveWorkspaceContextReadOnly();
      const rawHdrWs = String(req.headers?.['x-srw-workspace'] || '').trim();
      const hdrWs = rawHdrWs ? (() => { try { return decodeURIComponent(rawHdrWs); } catch { return rawHdrWs; } })() : '';
      const qWs = String(
        parsedUrl.searchParams.get('workspaceId') ||
          parsedUrl.searchParams.get('workspace') ||
          parsedUrl.searchParams.get('workspaceRoot') ||
          ''
      ).trim();
      if (hdrWs) assertWorkspaceHeaderOrTargetMatches(hdrWs, ws);
      if (qWs) assertWorkspaceHeaderOrTargetMatches(qWs, ws);
      const timeline = observabilityHub.getTraceTimeline(traceId, { workspaceId: ws.workspaceRoot });
      return sendJson(res, 200, timeline, req);
    }

    if (pathname === '/api/health' && req.method === 'GET') {
      const recoveryState = getRestoreRecoveryStateReadOnly();
      if (recoveryState.degraded) {
        const degradedHealth = {
          ok: true,
          degraded: true,
          code: 'WORKSPACE_RECOVERY_REQUIRED',
          rollbackStatus:
            recoveryState.rollbackStatus || (recoveryState.state === 'committing' ? 'in_progress' : 'failed'),
          txId: recoveryState.txId || null,
          preRestoreBackupId: recoveryState.preRestoreBackupId || null,
          recovery: recoveryState,
          time: new Date().toISOString(),
          projectRoot: PATHS.projectRoot,
          buildInfo,
          isPortable: PATHS.isPortableMode,
          kbMode: PATHS.kbMode || 'v1',
        };
        if (isProbeMode()) {
          return sendJson(res, 200, {
            ...degradedHealth,
            ...buildHandshakeMetadata(),
            backgroundDaemonsStarted,
          });
        }
        return sendJson(res, 200, degradedHealth);
      }
      const baseHealth = {
        ok: true,
        degraded: false,
        time: new Date().toISOString(),
        projectRoot: PATHS.projectRoot,
        buildInfo,
        isPortable: PATHS.isPortableMode,
        kbMode: PATHS.kbMode || 'v1',
      };
      if (isProbeMode()) {
        return sendJson(res, 200, {
          ...baseHealth,
          ...buildHandshakeMetadata(),
          backgroundDaemonsStarted,
        });
      }
      return sendJson(res, 200, baseHealth);
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'shutdown') {
        return sendJson(res, 403, { ok: false, error: '缺少本机安全关机确认头' }, req);
      }
      sendJson(res, 200, { ok: true, shuttingDown: true }, req);
      setTimeout(() => {
        try { stopSseDeltaPump(); } catch { /* ignore */ }
        try { closeAllEventClients(); } catch { /* ignore */ }
        try { stopImStreamService(); } catch { /* ignore */ }
        try { cancelAllRunningJobs(); } catch { /* ignore */ }
        try { server.closeAllConnections?.(); } catch { /* ignore */ }
        try { server.close(() => process.exit(0)); } catch { process.exit(0); }
        setTimeout(() => process.exit(0), 1200).unref();
      }, 60);
      return;
    }

    if (pathname === '/api/market/ticker-strip' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('force') === '1';
      const tickerData = await fetchMarketTickerStrip(force);
      if (getEventBusStats().clientCount > 0 && tickerData && tickerData.ok !== false) {
        emitTickerUpdate({ data: tickerData, updatedAt: tickerData.updatedAt || new Date().toISOString() });
      }
      return sendJson(res, 200, tickerData, req);
    }

    // 轻量侧栏徽标摘要（零外部网络请求，保障懒挂载下首屏即可显示已有高危预警与情报待办）
    if (pathname === '/api/workbench/sidebar-summary' && req.method === 'GET') {
      return sendJson(res, 200, readLightweightSidebarSummary(), req);
    }

    // 方案 A：工作空间切换、新建本地三库空间 & 离线 Ed25519 授权管理 + 版本特性真源 + EULA 签署门
    if (pathname === '/api/app/profile' && req.method === 'GET') {
      const ed = getEditionInfo();
      const lic = getLicenseStatus();
      return sendJson(res, 200, {
        ok: true,
        edition: ed.edition,
        editionLabel: ed.editionLabel,
        buildDate: ed.buildDate,
        features: ed.features,
        disclaimerText: ed.disclaimerText,
        executionBoundaryText: ed.executionBoundaryText,
        eula: getEulaStatus(),
        workspaceProfile: getWorkspaceProfileInfo(),
        license: lic,
        entitlements: getEntitlementsSnapshot(lic),
      });
    }

    if (pathname === '/api/app/eula' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, eula: getEulaStatus() });
    }

    if (pathname === '/api/app/eula/accept' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const eula = acceptEula(body || {});
      return sendJson(res, 200, { ok: true, eula });
    }

    if (pathname === '/api/demo/market-packet' && req.method === 'GET') {
      const demoPath = path.join(APP_ROOT, 'templates', 'demo-market-packet', 'demo-daily-packet.json');
      if (!fs.existsSync(demoPath)) {
        return sendJson(res, 404, { error: '未找到内置离线演示数据包' });
      }
      const packet = JSON.parse(fs.readFileSync(demoPath, 'utf8'));
      return sendJson(res, 200, { ok: true, packet });
    }

    if (pathname === '/api/app/workspace/switch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const profile = switchActiveWorkspace({
        targetDir: body.targetDir,
        label: body.label,
        initIfMissing: Boolean(body.initIfMissing),
        template: body.template || 'starter',
      });
      const aud = safeAppendAuditLog({
        category: 'workspace_switch',
        action: 'workspace.switch',
        summary: `切换工作空间至 ${body.label || body.targetDir || ''}`,
        targetIds: [body.label || body.targetDir || 'workspace'],
      });
      return sendJson(res, 200, { ok: true, workspaceProfile: profile, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    if (pathname === '/api/app/workspace/create' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const profile = createSubWorkspace({
        name: body.name,
        template: body.template || 'starter',
      });
      const aud = safeAppendAuditLog({
        category: 'workspace_switch',
        action: 'workspace.create',
        summary: `新建工作空间「${body.name || ''}」（模板：${body.template || 'starter'}）`,
        targetIds: [body.name || 'new-workspace'],
      });
      return sendJson(res, 200, { ok: true, workspaceProfile: profile, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    if (pathname === '/api/app/pick-folder' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (folderPickerInFlight) {
        return sendJson(res, 409, {
          ok: false,
          inProgress: true,
          cancelled: false,
          errorCode: 'IN_PROGRESS',
          path: '',
          error: '系统目录选择器已打开，请先完成当前选择或关闭后再试',
        }, req);
      }
      folderPickerInFlight = true;
      try {
        const picked = await pickFolderAsync(body.title, Number(body.timeoutMs) || 120000);
        return sendJson(res, picked.status, picked.payload, req);
      } finally {
        folderPickerInFlight = false;
      }
    }

    // 盘中闪念速记框（Ctrl+Shift+N）
    if (pathname === '/api/quick-notes' && req.method === 'GET') {
      assertLedgerWorkspace(req);
      return sendJson(res, 200, listQuickNotes());
    }
    if (pathname === '/api/quick-notes' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assertLedgerWorkspace(req);
      return sendJson(res, 200, addQuickNote(body || {}));
    }
    if (pathname === '/api/quick-notes/convert' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assertLedgerWorkspace(req);
      return sendJson(res, 200, markQuickNoteConverted(body.id, body.target));
    }
    if (pathname.startsWith('/api/quick-notes/') && req.method === 'DELETE') {
      assertLedgerWorkspace(req);
      const id = decodeURIComponent(pathname.slice('/api/quick-notes/'.length));
      return sendJson(res, 200, deleteQuickNote(id));
    }

    if ((pathname === '/api/app/license' || pathname === '/api/license/status') && req.method === 'GET') {
      const license = getLicenseStatus();
      return sendJson(res, 200, { ok: true, license, entitlements: getEntitlementsSnapshot(license) });
    }

    if (pathname === '/api/app/license/activate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const license = activateLicenseKey(body.licenseKey || '');
      const aud = safeAppendAuditLog({
        category: 'license_change',
        action: 'license.activate',
        summary: `激活授权档位 ${license.tierLabel || license.tier}（编号 ${license.licenseId || '-'}）`,
        targetIds: [license.licenseId || license.tier],
      });
      return sendJson(res, 200, { ok: true, license, entitlements: getEntitlementsSnapshot(license), auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    if (pathname === '/api/app/license/deactivate' && req.method === 'POST') {
      const license = deactivateLicenseKey();
      const aud = safeAppendAuditLog({
        category: 'license_change',
        action: 'license.deactivate',
        summary: '移除本机离线授权码',
      });
      return sendJson(res, 200, { ok: true, license, entitlements: getEntitlementsSnapshot(license), auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    // -----------------------------------------------------------------------
    // 情报信源与定时进化中心（Intel Hub：知识星球 + 公众号双向桥接 + 本地目录 + 公开电报/RSS）
    // -----------------------------------------------------------------------
    if (pathname === '/api/intel/overview' && req.method === 'GET') {
      const overview = getIntelHubOverview();
      const wechatBridge = await getWechatBridgeStatus(overview.config);
      const xueqiu = getSafeXueqiuConfig();
      return sendJson(res, 200, { ...overview, wechatBridge, xueqiu });
    }

    if (pathname === '/api/intel/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const config = saveIntelConfig(body);
      const wechatBridge = await getWechatBridgeStatus(config);
      return sendJson(res, 200, { ok: true, config, wechatBridge });
    }

    if (pathname === '/api/intel/zsxq/probe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const probe = await probeZsxqGroups({ testAccess: body.testAccess !== false });
      return sendJson(res, 200, { ...probe, config: getIntelHubOverview().config });
    }

    if (pathname === '/api/intel/wechat/status' && req.method === 'GET') {
      const status = await getWechatBridgeStatus();
      return sendJson(res, 200, status);
    }

    if (pathname === '/api/intel/wechat/sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await triggerWechatIncrementalSync(null, body.bookId || '');
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/intel/wechat/launch-ui' && req.method === 'POST') {
      const result = await launchWechatWebUi();
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/intel/url-fetch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const item = await fetchSinglePublicUrl(body.url, body.route || 'cognition');
      return sendJson(res, 200, { ok: true, item });
    }

    if (pathname === '/api/intel/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const runAi = body.runAi !== false;
      const lookbackDays = Number(body.lookbackDays || 1);
      const job = startJob({
        kind: 'intel_digest',
        title: runAi ? `多信源情报采集与 AI 双轨提纯（近 ${lookbackDays} 天）` : `多信源情报原文拉取（近 ${lookbackDays} 天）`,
        meta: { lookbackDays, runAi, provider: body.provider || '' },
        runner: async (ctx) => {
          const resData = await runIntelPipeline({
            trigger: 'manual',
            runAi,
            lookbackDays,
            sinceDate: body.sinceDate,
            ignoreWatermarks: Boolean(body.ignoreWatermarks),
            syncWechatFirst: Boolean(body.syncWechatFirst),
            channels: body.channels,
            provider: body.provider,
            extractMode: body.extractMode || 'fast_ai',
            extraItems: body.extraItems,
            onProgress: (p) => ctx.update({ stage: p.stage, pct: p.pct }),
            isCancelled: () => Boolean(ctx.isCancelled?.()),
          });
          if (body.pushSummary && resData.batch) {
            await dispatchIntelWebhookSummary(resData.batch).catch(() => {});
          }
          return resData;
        },
      });
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/intel/candidate/status' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = updateCandidateStatus(body.batchId, body.cid, body.status);
      if (getEventBusStats().clientCount > 0) {
        emitPipelineUpdate(buildPipelineSummarySnapshot());
      }
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/intel/candidates/batch-status' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let result;
      if (typeof intelHubMod.batchUpdateCandidateStatuses === 'function') {
        result = intelHubMod.batchUpdateCandidateStatuses(body);
      } else {
        const updates = Array.isArray(body?.updates)
          ? body.updates
          : Array.isArray(body?.cids)
          ? body.cids.map((cid) => ({ batchId: body.batchId, cid, status: body.status }))
          : [];
        const candidates = [];
        const errors = [];
        for (const item of updates) {
          try {
            const single = updateCandidateStatus(item.batchId, item.cid, item.status);
            if (single?.candidate) candidates.push(single.candidate);
          } catch (err) {
            errors.push({ batchId: item.batchId, cid: item.cid, error: err?.message || String(err) });
          }
        }
        result = {
          ok: errors.length === 0,
          updatedCount: candidates.length,
          failedCount: errors.length,
          candidates,
          ...(errors.length > 0 ? { errors } : {}),
        };
      }
      if (getEventBusStats().clientCount > 0) {
        emitPipelineUpdate(buildPipelineSummarySnapshot());
      }
      return sendJson(res, 200, result, req);
    }

    if (pathname === '/api/intel/watermarks/reset' && req.method === 'POST') {
      return sendJson(res, 200, resetWatermarks());
    }

    // -----------------------------------------------------------------------
    // Wave 1 (P0-1 + P0-2)：全天候催化池 & 黑底晚间调研纪要定价看板 API
    // -----------------------------------------------------------------------
    const checkResearchInstallerMode = () => {
      if (typeof intelHubMod.isResearchInstallerMode === 'function' && intelHubMod.isResearchInstallerMode()) {
        return true;
      }
      const baked = typeof isResearchInstaller === 'function' ? Boolean(isResearchInstaller()) : Boolean(isResearchInstaller);
      if (baked) return true;
      const envFlag = String(process.env.SRW_RESEARCH_DISTRIBUTION || process.env.SRW_RESEARCH_INSTALLER || '')
        .trim()
        .toLowerCase();
      return envFlag === '1' || envFlag === 'true';
    };

    const sanitizeArchiveDirForEdition = (rawDir, researchMode) => {
      if (researchMode) return undefined;
      const clean = String(rawDir || '').trim();
      if (!clean) return undefined;
      if (clean.includes('\0') || /([\\/]|^)(\.ssh|\.aws|\.gnupg|windows|system32|syswow64|program files|program files \(x86\)|appdata[\\/]roaming|etc|proc|sys)([\\/]|$)/i.test(clean)) {
        throw Object.assign(new Error('拒绝访问系统或凭证目录：非法的 archiveBaseDir 路径'), {
          statusCode: 403,
          code: 'ARCHIVE_DIR_FORBIDDEN',
        });
      }
      const osMod = require('node:os');
      const normKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
      const isBroadUnsafeRoot = (dirPath) => {
        if (!dirPath) return true;
        const r = path.resolve(dirPath);
        if (path.dirname(r) === r) return true; // drive root C:\ or /
        const home = path.resolve(osMod.homedir());
        const desk = path.join(home, 'Desktop');
        const usersParent = path.dirname(home);
        const rk = normKey(r);
        return rk === normKey(home) || rk === normKey(desk) || rk === normKey(usersParent);
      };
      const allowedRoots = [];
      const addAllowedRoot = (candidateRoot) => {
        if (!candidateRoot) return;
        const resolved = path.resolve(String(candidateRoot));
        if (isBroadUnsafeRoot(resolved)) return;
        allowedRoots.push(resolved);
        try {
          if (fs.existsSync(resolved)) allowedRoots.push(fs.realpathSync(resolved));
        } catch {
          // ignore
        }
      };
      const addSiblingArchiveDirs = (baseDir) => {
        if (!baseDir) return;
        const parentDir = path.dirname(path.resolve(String(baseDir)));
        if (!parentDir || isBroadUnsafeRoot(parentDir)) return;
        const isTrueResearchParent =
          fs.existsSync(path.join(parentDir, '现行三库')) || fs.existsSync(path.join(parentDir, '知识星球投研归档'));
        if (!isTrueResearchParent) return;
        for (const sub of ['知识星球投研归档', '信息搜集']) {
          const candidate = path.join(parentDir, sub);
          if (fs.existsSync(candidate)) addAllowedRoot(candidate);
        }
      };

      const activeProj = PATHS.projectRoot ? path.resolve(PATHS.projectRoot) : '';
      addAllowedRoot(activeProj);
      addSiblingArchiveDirs(activeProj);
      addAllowedRoot(APP_ROOT);
      addSiblingArchiveDirs(APP_ROOT);
      addAllowedRoot(getStateDirReadOnly());
      addAllowedRoot(process.env.SRW_RESEARCH_ROOT);
      addAllowedRoot(process.env.SRW_TEST_RESEARCH_ROOT);
      addAllowedRoot(process.env.SRW_TEST_ZSXQ_ARCHIVE_DIR);

      try {
        const cfg = intelHubMod.loadIntelConfig({ isResearchInstaller: false });
        for (const f of cfg?.localFolders || []) {
          if (f?.dirPath) addAllowedRoot(f.dirPath);
        }
      } catch {
        // ignore
      }
      try {
        const detected = intelHubMod.detectLocalZsxqArchiveDir({
          isResearchInstaller: false,
          projectRoot: activeProj || APP_ROOT,
        });
        if (detected) {
          addAllowedRoot(detected);
        }
      } catch {
        // ignore
      }

      const resolvedCand = path.resolve(clean);
      let realCand = resolvedCand;
      if (fs.existsSync(resolvedCand)) {
        const lstat = fs.lstatSync(resolvedCand);
        if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
          throw Object.assign(new Error('拒绝读取符号链接或非目录的 archiveBaseDir 路径'), {
            statusCode: 403,
            code: 'ARCHIVE_DIR_FORBIDDEN',
          });
        }
        realCand = fs.realpathSync(resolvedCand);
      }
      const isInsideAny = allowedRoots.some((root) => {
        const relA = path.relative(root, resolvedCand);
        const relB = path.relative(root, realCand);
        const okA = relA === '' || (!relA.startsWith('..') && !path.isAbsolute(relA));
        const okB = relB === '' || (!relB.startsWith('..') && !path.isAbsolute(relB));
        return okA && okB;
      });
      if (!isInsideAny) {
        throw Object.assign(
          new Error('拒绝读取受限路径：archiveBaseDir 仅允许位于当前投研工作区、已配置情报归档目录或投研主目录内'),
          { statusCode: 403, code: 'ARCHIVE_DIR_FORBIDDEN' }
        );
      }
      return realCand;
    };

    if (pathname === '/api/intel/catalyst-pool' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const tradeDate = String(sp.get('date') || sp.get('tradeDate') || '').trim() || undefined;
      const cutoff = String(sp.get('cutoff') || sp.get('pitCutoff') || '').trim() || undefined;
      const forceRefresh = sp.get('forceRefresh') === '1' || sp.get('force') === '1';
      const researchMode = checkResearchInstallerMode();
      const archiveBaseDir = sanitizeArchiveDirForEdition(sp.get('archiveBaseDir'), researchMode);
      const fetchLiveFeedsParam = sp.get('fetchLiveFeeds');
      const fetchLiveFeeds =
        fetchLiveFeedsParam === '0' || fetchLiveFeedsParam === 'false'
          ? false
          : fetchLiveFeedsParam === '1' || fetchLiveFeedsParam === 'true'
          ? true
          : undefined;
      let catalystMod;
      try {
        catalystMod = require('./daily-catalyst-pool.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `催化池引擎未就绪：${err?.message || err}` }, req);
      }
      const ws = loadWorkspace({ readOnly: true });
      const pool = await catalystMod.getDailyCatalystPool(tradeDate, {
        cutoff,
        forceRefresh,
        isResearchInstaller: researchMode,
        packetsDir: PATHS.packetsDir,
        workspace: ws,
        ...(archiveBaseDir ? { archiveBaseDir } : {}),
        ...(fetchLiveFeeds !== undefined ? { fetchLiveFeeds } : {}),
      });
      const summary = typeof catalystMod.buildCatalystPoolSummary === 'function'
        ? catalystMod.buildCatalystPoolSummary(pool)
        : undefined;
      return sendJson(res, 200, { ok: true, ...pool, ...(summary ? { summary } : {}) }, req);
    }

    if (pathname === '/api/intel/catalyst-pool/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const tradeDate = String(body?.date || body?.tradeDate || '').trim() || undefined;
      const cutoff = String(body?.cutoff || body?.pitCutoff || '').trim() || undefined;
      const researchMode = checkResearchInstallerMode();
      const archiveBaseDir = sanitizeArchiveDirForEdition(body?.archiveBaseDir, researchMode);
      let catalystMod;
      try {
        catalystMod = require('./daily-catalyst-pool.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `催化池引擎未就绪：${err?.message || err}` }, req);
      }
      const ws = loadWorkspace({ readOnly: true });
      const pool = await catalystMod.refreshCatalystPool(tradeDate, {
        cutoff,
        forceRefresh: body?.force !== false,
        isResearchInstaller: researchMode,
        packetsDir: PATHS.packetsDir,
        workspace: ws,
        ...(archiveBaseDir ? { archiveBaseDir } : {}),
        ...(body?.fetchLiveFeeds !== undefined ? { fetchLiveFeeds: Boolean(body.fetchLiveFeeds) } : {}),
        ...(body?.disableEmbeddings !== undefined ? { disableEmbeddings: Boolean(body.disableEmbeddings) } : {}),
      });
      if (getEventBusStats().clientCount > 0) {
        emitPipelineUpdate({
          ...buildPipelineSummarySnapshot(),
          catalystPoolReady: {
            date: pool.tradeDate,
            stage: pool.stage,
            boardReady: false,
            ts: pool.generatedAt || new Date().toISOString(),
          },
        });
      }
      const summary = typeof catalystMod.buildCatalystPoolSummary === 'function'
        ? catalystMod.buildCatalystPoolSummary(pool)
        : undefined;
      return sendJson(res, 200, { ok: true, ...pool, ...(summary ? { summary } : {}) }, req);
    }

    if (pathname === '/api/intel/evening-board' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const tradeDate = String(sp.get('date') || sp.get('tradeDate') || '').trim() || undefined;
      const cutoff = String(sp.get('cutoff') || sp.get('pitCutoff') || '').trim() || undefined;
      const ignoreCache = sp.get('ignoreCache') === '1' || sp.get('force') === '1';
      const researchMode = checkResearchInstallerMode();
      const archiveBaseDir = sanitizeArchiveDirForEdition(sp.get('archiveBaseDir'), researchMode);
      const fetchLiveFeedsParam = sp.get('fetchLiveFeeds');
      const fetchLiveFeeds =
        fetchLiveFeedsParam === '0' || fetchLiveFeedsParam === 'false'
          ? false
          : fetchLiveFeedsParam === '1' || fetchLiveFeedsParam === 'true'
          ? true
          : undefined;
      let boardMod;
      try {
        boardMod = require('./evening-sentiment-board.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `晚间看板引擎未就绪：${err?.message || err}` }, req);
      }
      const ws = loadWorkspace({ readOnly: true });
      const board = await boardMod.getEveningSentimentBoard(tradeDate, {
        cutoff,
        ignoreCache,
        isResearchInstaller: researchMode,
        packetsDir: PATHS.packetsDir,
        workspace: ws,
        ...(archiveBaseDir ? { archiveBaseDir } : {}),
        ...(fetchLiveFeeds !== undefined ? { fetchLiveFeeds } : {}),
      });
      return sendJson(res, 200, board, req);
    }

    if (pathname === '/api/intel/evening-board/generate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const tradeDate = String(body?.date || body?.tradeDate || '').trim() || undefined;
      const cutoff = String(body?.cutoff || body?.pitCutoff || '').trim() || undefined;
      const researchMode = checkResearchInstallerMode();
      const archiveBaseDir = sanitizeArchiveDirForEdition(body?.archiveBaseDir, researchMode);
      let boardMod;
      try {
        boardMod = require('./evening-sentiment-board.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `晚间看板引擎未就绪：${err?.message || err}` }, req);
      }
      const ws = loadWorkspace({ readOnly: true });
      if (body?.forceRefreshCatalyst) {
        try {
          const catalystMod = require('./daily-catalyst-pool.cjs');
          await catalystMod.refreshCatalystPool(tradeDate, {
            cutoff,
            isResearchInstaller: researchMode,
            packetsDir: PATHS.packetsDir,
            workspace: ws,
            ...(archiveBaseDir ? { archiveBaseDir } : {}),
            ...(body?.fetchLiveFeeds !== undefined ? { fetchLiveFeeds: Boolean(body.fetchLiveFeeds) } : {}),
            emitEvent: false,
          });
        } catch {
          // non-fatal pre-refresh
        }
      }
      const board = await boardMod.generateEveningSentimentBoard(tradeDate, {
        provider: body?.provider || undefined,
        cutoff,
        deterministicOnly: Boolean(body?.deterministicOnly),
        isResearchInstaller: researchMode,
        packetsDir: PATHS.packetsDir,
        workspace: ws,
        ...(archiveBaseDir ? { archiveBaseDir } : {}),
        ...(body?.fetchLiveFeeds !== undefined ? { fetchLiveFeeds: Boolean(body.fetchLiveFeeds) } : {}),
        ...(body?.packet && typeof body.packet === 'object' ? { packet: body.packet } : {}),
        ...(Array.isArray(body?.announcements) ? { announcements: body.announcements } : {}),
      });
      if (getEventBusStats().clientCount > 0) {
        emitPipelineUpdate({
          ...buildPipelineSummarySnapshot(),
          catalystPoolReady: {
            date: board.tradeDate,
            stage: board.stage,
            boardReady: true,
            llmDistilled: Boolean(board.llmDistilled),
            ts: board.generatedAt || new Date().toISOString(),
          },
        });
      }
      return sendJson(res, 200, board, req);
    }

    if (pathname === '/api/intel/evening-board/estimate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let boardMod;
      try {
        boardMod = require('./evening-sentiment-board.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `估值算账引擎未就绪：${err?.message || err}` }, req);
      }
      try {
        const result = boardMod.recalculateValuationEstimate(body || {});
        return sendJson(res, 200, result, req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) }, req);
      }
    }

    if (pathname === '/api/intel/evening-board/stage-cognition' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const researchMode = checkResearchInstallerMode();
      let boardMod;
      try {
        boardMod = require('./evening-sentiment-board.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `晚间看板引擎未就绪：${err?.message || err}` }, req);
      }
      try {
        const result = boardMod.stageEveningCardToCognition(body || {}, {
          isResearchInstaller: researchMode,
          packetsDir: PATHS.packetsDir,
        });
        if (getEventBusStats().clientCount > 0) {
          emitPipelineUpdate(buildPipelineSummarySnapshot());
        }
        return sendJson(res, 200, result, req);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) }, req);
      }
    }

    // -----------------------------------------------------------------------
    // 雪球个人数据源连接器（仅限 personal 个人版；商业/开源版已在上游 403 硬拦截）
    // -----------------------------------------------------------------------
    if (pathname === '/api/xueqiu/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        config: getSafeXueqiuConfig(),
        bookmarklet: generateXueqiuBookmarklet(getActiveListenPort()),
      });
    }

    if (pathname === '/api/xueqiu/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const config = saveXueqiuConfig(body || {});
      return sendJson(res, 200, {
        ok: true,
        config,
        bookmarklet: generateXueqiuBookmarklet(getActiveListenPort()),
      });
    }

    if (pathname === '/api/xueqiu/test' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await testXueqiuConnection(body?.cookie || null);
      return sendJson(res, 200, { ...result, config: getSafeXueqiuConfig() });
    }

    if (pathname === '/api/xueqiu/hot' && req.method === 'GET') {
      const market = (parsedUrl.searchParams.get('market') || 'all').trim();
      const size = Number(parsedUrl.searchParams.get('size') || 20);
      return sendJson(res, 200, await fetchXueqiuHotStocks(market, size));
    }

    if (pathname === '/api/xueqiu/flash' && req.method === 'GET') {
      const count = Number(parsedUrl.searchParams.get('count') || 20);
      return sendJson(res, 200, await fetchXueqiuFlashNews(count));
    }

    if (pathname === '/api/xueqiu/discussions' && req.method === 'GET') {
      const secid = (parsedUrl.searchParams.get('secid') || parsedUrl.searchParams.get('symbol') || '').trim();
      if (!secid) return sendJson(res, 400, { ok: false, error: '请提供 secid 或雪球代码参数' });
      const sort = (parsedUrl.searchParams.get('sort') || 'alpha').trim();
      const count = Number(parsedUrl.searchParams.get('count') || 12);
      const force = parsedUrl.searchParams.get('force') === '1';
      return sendJson(res, 200, await fetchXueqiuStockDiscussions(secid, { sort, count, force }));
    }

    if (pathname === '/api/xueqiu/profile' && req.method === 'GET') {
      const secid = (parsedUrl.searchParams.get('secid') || parsedUrl.searchParams.get('symbol') || '').trim();
      if (!secid) return sendJson(res, 400, { ok: false, error: '请提供 secid 或雪球代码参数' });
      const force = parsedUrl.searchParams.get('force') === '1';
      return sendJson(res, 200, await fetchXueqiuStockProfile(secid, { force }));
    }

    if (pathname === '/api/xueqiu/cube' && req.method === 'GET') {
      const symbol = (parsedUrl.searchParams.get('symbol') || '').trim();
      if (!symbol) return sendJson(res, 400, { ok: false, error: '请提供雪球组合代码，例如 ZH123456' });
      const force = parsedUrl.searchParams.get('force') === '1';
      return sendJson(res, 200, await fetchXueqiuCube(symbol, { force }));
    }

    if (pathname === '/api/xueqiu/watchlist' && req.method === 'GET') {
      return sendJson(res, 200, await fetchXueqiuWatchlist());
    }

    if (pathname === '/api/xueqiu/watchlist/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let sourceItems = Array.isArray(body?.items) ? body.items : null;
      if (!sourceItems) {
        const fetched = await fetchXueqiuWatchlist();
        sourceItems = fetched.items || [];
      }
      const current = loadWatchlistConfig();
      const existingSet = new Set((current.items || []).map((x) => x.secid));
      const toAdd = [];
      let skippedCount = 0;
      for (const raw of sourceItems) {
        if (!raw?.secid || existingSet.has(raw.secid)) {
          skippedCount += 1;
          continue;
        }
        existingSet.add(raw.secid);
        toAdd.push({
          ...raw,
          group: body?.groupOverride || raw.group || '雪球自选',
        });
      }
      const merged = [...toAdd, ...(current.items || [])];
      const saved = saveWatchlistConfig({ items: merged, isDemo: false });
      return sendJson(res, 200, {
        ok: true,
        addedCount: toAdd.length,
        skippedCount,
        totalAfter: saved.items.length,
      });
    }

    if (pathname === '/api/xueqiu/clip/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const resClip = importXueqiuClipPayload(body?.payload !== undefined ? body.payload : body, {
        route: body?.route || 'cognition',
        url: body?.url || '',
      });
      let watchlistAdded = 0;
      if (body?.autoImportWatchlist && resClip.importedWatchlist > 0) {
        try {
          const fetched = await fetchXueqiuWatchlist();
          const current = loadWatchlistConfig();
          const existingSet = new Set((current.items || []).map((x) => x.secid));
          const toAdd = (fetched.items || []).filter((x) => x.secid && !existingSet.has(x.secid));
          if (toAdd.length > 0) {
            saveWatchlistConfig({ items: [...toAdd, ...(current.items || [])], isDemo: false });
            watchlistAdded = toAdd.length;
          }
        } catch {
          // ignore optional watchlist auto-merge failure
        }
      }
      return sendJson(res, 200, { ...resClip, watchlistAdded, config: getSafeXueqiuConfig() });
    }

    if (pathname === '/api/xueqiu/clip/clear' && req.method === 'POST') {
      clearXueqiuClips();
      return sendJson(res, 200, { ok: true, config: getSafeXueqiuConfig() });
    }

    if (pathname === '/api/xueqiu/login-window/status' && req.method === 'GET') {
      return sendJson(res, 200, {
        ...getXueqiuLoginWindowStatus(),
        config: getSafeXueqiuConfig(),
      });
    }

    if (pathname === '/api/xueqiu/login-window/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const st = await startXueqiuLoginWindow({ fresh: Boolean(body?.fresh) });
      return sendJson(res, 200, { ...st, config: getSafeXueqiuConfig() });
    }

    if (pathname === '/api/xueqiu/login-window/capture' && req.method === 'POST') {
      const st = await captureXueqiuLoginWindowNow();
      return sendJson(res, 200, { ...st, config: getSafeXueqiuConfig() });
    }

    if (pathname === '/api/xueqiu/login-window/cancel' && req.method === 'POST') {
      const st = await cancelXueqiuLoginWindow();
      return sendJson(res, 200, { ...st, config: getSafeXueqiuConfig() });
    }

    // -----------------------------------------------------------------------
    // 本地存量知识库一键扫描与批量导入（Vault Batch Importer）
    // -----------------------------------------------------------------------
    if (pathname === '/api/vault/scan' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, scanLocalVault(body.dirPath, Number(body.maxFiles || 300)));
    }

    if (pathname === '/api/vault/import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const count = Array.isArray(body.selectedRelPaths) ? body.selectedRelPaths.length : 0;
      const job = startJob({
        kind: 'intel_digest',
        title: `存量本地知识库一键批量导入（${count || '自动'} 份文档）`,
        meta: { dirPath: body.dirPath, mode: body.mode || 'auto' },
        runner: async (ctx) =>
          runVaultBatchImport({
            dirPath: body.dirPath,
            selectedRelPaths: body.selectedRelPaths,
            mode: body.mode || 'auto',
            extractMode: body.extractMode || 'fast_ai',
            providerOverride: body.provider,
            onProgress: (p) => ctx.update({ stage: p.stage, pct: p.pct }),
            isCancelled: () => Boolean(ctx.isCancelled?.()),
          }),
      });
      return sendJson(res, 200, { ok: true, job });
    }

    // -----------------------------------------------------------------------
    // 蓝色史莱姆团子 · 高权限可调桌面悬浮 Bot API
    // -----------------------------------------------------------------------
    if (pathname === '/api/bot/state' && req.method === 'GET') {
      return sendJson(res, 200, getBotState());
    }

    if (pathname === '/api/bot/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && Number(body.permissionLevel) >= 2) {
        const denied = checkFeatureEntitlement('slime_bot_autonomous');
        if (denied) return sendJson(res, 402, denied, req);
      }
      return sendJson(res, 200, updateBotConfig(body));
    }

    if (pathname === '/api/bot/ticker' && req.method === 'GET') {
      const refresh = parsedUrl.searchParams.get('refresh') === '1';
      return sendJson(res, 200, await getMiniTickerSnapshot(refresh));
    }

    if (pathname === '/api/bot/chat' && req.method === 'POST') {
      const guard = getMemoryWorkspaceGuard();
      const body = await readJsonBody(req);
      if (!isMemoryGuardActive(guard)) return sendJson(res, 409, { error: '工作空间已切换，请重新发送' });
      const replay = extractMergedReplaySignals(req, parsedUrl, body);
      const page = body.pageContext || {};
      const dates = [body.historicalStudyDate, body.asOfDate, body.replayAsOfDate,
        page.historicalStudyDate, page.asOfDate, page.replayAsOfDate, replay.asOfDate, replay.replayAsOfDate,
        ...parsedUrl.searchParams.getAll('asOfDate'), ...parsedUrl.searchParams.getAll('replayAsOfDate'),
        ...['x-srw-as-of', 'x-srw-asof-date', 'x-srw-asof', 'x-srw-replay-as-of'].map(k=>req.headers[k])]
        .filter(x=>x!=null && x!=='');
      if (replay.replaySignalInvalid || replay.replaySignalConflict || new Set(dates).size > 1 ||
          dates.some(v=>!isStrictCalendarDate(v) || v > formatBjtDate())) {
        return sendJson(res, 400, { error:'回放标志或日期无效、冲突或晚于当日，请核对后重试。' });
      }
      if (body.transport === 'json-heartbeat-v1') {
        res._finishChat = require('./bot-chat-transport.cjs').beginChatReply(res, buildCorsHeaders(req));
      }
      const result = await runBotChat({
        message: body.message,
        providerOverride: body.provider,
        pageContext: body.pageContext,
        isReplaying: replay.isReplaying,
        asOfDate: dates[0],
        onPhase: phase => {
          if (!replay.isReplaying && !dates.length && !res.destroyed && isMemoryGuardActive(guard)) {
            emitBotProgress(body.requestId,phase);
          }
        },
      });
      return sendJson(res, 200, result);
    }

    const learningRoute = /^\/api\/bot\/answers\/([\w-]{6,100})\/(basis|corrections|lesson)$/.exec(pathname);
    if (learningRoute) {
      const [, answerId, action] = learningRoute;
      if (req.method === 'GET' && action === 'basis') {
        return sendJson(res, 200, getAnswerBasis(answerId, slimeBotMod.findLearningAnswer));
      }
      if (req.method === 'POST' && action !== 'basis') {
        const guard = getMemoryWorkspaceGuard();
        const body = await readJsonBody(req, 16 * 1024);
        if (!isMemoryGuardActive(guard)) return sendJson(res, 409, { error: '工作空间已切换，请重新打开回答' });
        if (action === 'lesson') {
          return sendJson(res, 200, changeLesson({ ...body, answerId }, slimeBotMod.findLearningAnswer));
        }
        const result = submitCorrection({ ...body, answerId }, slimeBotMod.findLearningAnswer);
        if (body.kind === 'preference') {
          const preference = await consolidateConversationMemories({
            messages: [{ role: 'user', id: body.operationId, content: body.detail }],
            skipLlm: true,
            workspaceGuard: guard,
          });
          result.savedMemories = preference.committed?.length || 0;
        }
        return sendJson(res, 200, result);
      }
    }

    if (pathname === '/api/bot/alert-feed/read' && req.method === 'POST') {
      return sendJson(res, 200, markAlertFeedRead());
    }

    if (pathname === '/api/bot/alert-feed/clear' && req.method === 'POST') {
      return sendJson(res, 200, clearAlertFeed());
    }

    if (pathname === '/api/bot/approve' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      if (replayOpts.replayActive) {
        return sendJson(res, 403, {
          ok: false,
          code: 'REPLAY_ACTION_BLOCKED',
          blocked: true,
          replayMuted: true,
          error: '历史回溯模式下禁止确认执行 AI 动作',
        });
      }
      return sendJson(res, 200, await approveBotAction({ messageId: body.messageId, actionId: body.actionId }));
    }

    if (pathname === '/api/bot/undo' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      if (replayOpts.replayActive) {
        return sendJson(res, 403, {
          ok: false,
          code: 'REPLAY_ACTION_BLOCKED',
          blocked: true,
          replayMuted: true,
          error: '历史回溯模式下禁止撤销 AI 写入备份',
        });
      }
      try {
        return sendJson(res, 200, await undoBotBackup(body.backupId, { confirm: body?.confirm === true }));
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/bot/clear' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      if (replayOpts.replayActive) {
        return sendJson(res, 403, {
          ok: false,
          code: 'REPLAY_ACTION_BLOCKED',
          blocked: true,
          replayMuted: true,
          error: '历史回溯模式下禁止清空 AI 对话历史',
        });
      }
      return sendJson(res, 200, clearBotHistory());
    }

    if (pathname === '/api/bot/launch-desktop-pet' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      return sendJson(res, 200, await launchDesktopSlimePet(getActiveListenPort(), { webTabId: body?.tabId || null }));
    }

    if (pathname === '/api/bot/native-pet/status' && req.method === 'GET') {
      if (parsedUrl.searchParams.get('probe') === '1') {
        await probeNativePetCapability(parsedUrl.searchParams.get('force') === '1');
      }
      return sendJson(res, 200, getDesktopPetStatus());
    }

    if (pathname === '/api/bot/native-pet/status' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, recordDesktopPetStatus(body));
    }

    if (pathname === '/api/bot/native-pet/recall' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      return sendJson(res, 200, recallDesktopSlimePet({ targetWindowId: body?.targetWindowId || null }));
    }

    // -----------------------------------------------------------------------
    // 左上角工作台品牌图标、标题自定义 & AI 风格一致性图标重绘
    // -----------------------------------------------------------------------
    // 界面语言（zh / en）：AI 回答随界面语言输出（English UI → English AI answers）
    if (pathname === '/api/ui-language' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, lang: getUiLanguage() });
    }

    if (pathname === '/api/ui-language' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      try {
        return sendJson(res, 200, setUiLanguage(body && body.lang));
      } catch (err) {
        return sendJson(res, err && err.statusCode ? err.statusCode : 500, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/brand' && req.method === 'GET') {
      return sendJson(res, 200, getBrandState());
    }

    if (pathname === '/api/brand' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.reset) return sendJson(res, 200, resetBrandProfile());
      return sendJson(res, 200, saveBrandProfile(body));
    }

    if (pathname === '/api/brand/ai-stylize' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const resData = await stylizeBrandIconWithAi({
        imageBase64: body.imageBase64,
        imageMimeType: body.imageMimeType,
        promptHint: body.promptHint,
        title: body.title,
        stylePreset: body.stylePreset,
        providerOverride: body.provider,
      });
      return sendJson(res, 200, resData);
    }

    if (pathname === '/api/workspace' && req.method === 'GET') {
      const modeParam = String(parsedUrl.searchParams.get('mode') || '').trim().toLowerCase();
      const liteParam = parsedUrl.searchParams.get('lite');
      const lite = liteParam === '1' || liteParam === 'true';
      const effectiveMode = modeParam === 'index' ? 'index' : lite || modeParam === 'lite' ? 'lite' : 'full';
      const ws = loadWorkspace({
        readOnly: true,
        lite: effectiveMode === 'lite',
        mode: effectiveMode,
      });
      const cacheKey = `workspace:${ws.paths?.projectRoot || ''}:${ws.kbMode || 'v1'}:${effectiveMode}`;
      return sendEpochCachedJson(res, cacheKey, ws.workspaceEpoch || getWorkspaceEpoch(), () => ws, req);
    }

    if (pathname === '/api/workspace/search' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || parsedUrl.searchParams.get('query') || '';
      const limitRaw = Number(parsedUrl.searchParams.get('limit') || 20);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(80, Math.floor(limitRaw)) : 20;
      const kindsRaw = parsedUrl.searchParams.get('kinds') || '';
      const kinds = kindsRaw
        ? kindsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const result = searchWorkspaceFast({ q, limit, kinds });
      return sendJson(res, 200, result, req);
    }

    const wsCardMatch = pathname.match(/^\/api\/workspace\/card\/([^/]+)\/(.+)$/);
    if (wsCardMatch && req.method === 'GET') {
      let kind = '';
      let cardId = '';
      try {
        kind = decodeURIComponent(wsCardMatch[1]).trim();
        cardId = decodeURIComponent(wsCardMatch[2]).trim();
      } catch {
        return sendJson(res, 400, { ok: false, error: '无效的卡片路径编码' }, req);
      }
      const detail = getWorkspaceCardDetail(kind, cardId);
      if (!detail) {
        return sendJson(res, 404, { ok: false, error: `未找到指定条目：${kind}/${cardId}` }, req);
      }
      const normKind = kind.toLowerCase();
      if ((normKind === 'dailyreview' || normKind === 'daily_review' || normKind === 'daily') && detail?.item?.date) {
        try {
          let sidecar =
            detail.item.structuredSidecar ||
            readDailyReviewSidecar(detail.item.date, { packetsDir: PATHS.packetsDir });
          if (!sidecar && PATHS.reviewWorkbenchDir) {
            const fallbackScPath = path.join(PATHS.reviewWorkbenchDir, `${detail.item.date}_review_structured.json`);
            if (fs.existsSync(fallbackScPath)) {
              const parsedFallback = JSON.parse(fs.readFileSync(fallbackScPath, 'utf8'));
              if (parsedFallback && typeof parsedFallback === 'object' && !Array.isArray(parsedFallback)) {
                sidecar = parsedFallback;
              }
            }
          }
          if (sidecar) {
            detail.item = { ...detail.item, structuredSidecar: sidecar };
            detail.structuredSidecar = sidecar;
          }
        } catch {
          // non-fatal sidecar attach
        }
      }
      return sendJson(res, 200, detail, req);
    }

    if (pathname === '/api/audit' && req.method === 'GET') {
      const ws = loadWorkspace({ readOnly: true });
      const cacheKey = `audit:${ws.paths?.projectRoot || ''}:${ws.kbMode || 'v1'}`;
      return sendEpochCachedJson(res, cacheKey, ws.workspaceEpoch || getWorkspaceEpoch(), () => runQualityAudit(ws), req);
    }

    // -----------------------------------------------------------------------
    // Three Libraries v2 (kb-v2)：混合图谱检索 / 活视图 Topics / 时效巡检 / 单卡时间轴 / 无损迁移与单文件快照导出
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/kb/governance/') && req.method === 'GET') {
      assertLedgerWorkspace(req);
      const view = pathname.slice('/api/kb/governance/'.length);
      const qs = parsedUrl.searchParams;
      if (PATHS.kbMode !== 'v2') {
        return sendJson(res, 200, { ok: true, mode: 'v1', unavailable: '当前为单文件工作区，证据追踪需 V2 工作区。' });
      }
      if (extractMergedReplaySignals(req, parsedUrl, null)?.replayActive) {
        return sendJson(res, 409, { ok: false, error: '历史回放中不能读取当前的治理台账。' });
      }
      const report = require('./kb/kb-governance.cjs').inspect(PATHS.kbDir, view, qs.get('id'), qs.get('from'), qs.get('to'));
      return sendJson(res, 200, { ok: true, ...report });
    }

    if (pathname === '/api/kb/search' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || parsedUrl.searchParams.get('query') || '';
      const ticker = parsedUrl.searchParams.get('ticker') || '';
      const regime = parsedUrl.searchParams.get('regime') || '';
      const domain = parsedUrl.searchParams.get('domain') || '';
      const chain = parsedUrl.searchParams.get('chain') || parsedUrl.searchParams.get('chainNode') || '';
      const kindsRaw = parsedUrl.searchParams.get('kinds') || '';
      const kinds = kindsRaw
        ? kindsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const limitRaw = Number(parsedUrl.searchParams.get('limit') || 15);
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(60, Math.floor(limitRaw)) : 15;
      const includeInactive = parsedUrl.searchParams.get('includeInactive') === '1';
      const asOfDate = parsedUrl.searchParams.get('date') || undefined;
      const result = getKbSearch({
        q,
        query: q,
        ticker,
        regime,
        domain,
        chain,
        chainNode: chain,
        ...(kinds && kinds.length ? { kinds } : {}),
        limit,
        includeInactive,
        ...(asOfDate ? { asOfDate } : {}),
      });
      return sendJson(res, 200, { ok: true, kbMode: PATHS.kbMode || 'v1', ...result });
    }

    if (pathname === '/api/kb/topics' && req.method === 'GET') {
      const resTopics = getKbTopics();
      const topics = Array.isArray(resTopics) ? resTopics : Array.isArray(resTopics?.topics) ? resTopics.topics : [];
      return sendJson(res, 200, {
        ok: true,
        kbMode: PATHS.kbMode || 'v1',
        ...(resTopics && !Array.isArray(resTopics) ? resTopics : {}),
        topics,
      });
    }

    // KB v4.0 只读 Playbook 战术子库列表与安全读取（以真实工作空间根为锚，拒绝符号链接/junction 越界目录与越界文件）
    const resolveSafePlaybooksRoot = () => {
      if (!PATHS.projectRoot || !fs.existsSync(PATHS.projectRoot)) return { ok: false, reason: 'missing_workspace_root' };
      const realWorkspaceRoot = fs.realpathSync(PATHS.projectRoot);
      const candidateDir = path.join(realWorkspaceRoot, '专题战术子库_Playbooks_v4');
      if (!fs.existsSync(candidateDir)) return { ok: false, reason: 'missing_playbooks_dir' };
      const lstat = fs.lstatSync(candidateDir);
      // 严禁跟随符号链接或 Windows Junction 越出工作空间根
      if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
        return { ok: false, reason: 'symlink_or_non_dir_blocked', statusCode: 403 };
      }
      const realPlaybooksDir = fs.realpathSync(candidateDir);
      const rel = path.relative(realWorkspaceRoot, realPlaybooksDir);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
        return { ok: false, reason: 'outside_workspace_root', statusCode: 403 };
      }
      return { ok: true, realPlaybooksDir, realWorkspaceRoot };
    };

    if (pathname === '/api/kb/playbooks' && req.method === 'GET') {
      const rootCheck = resolveSafePlaybooksRoot();
      if (!rootCheck.ok) {
        if (rootCheck.statusCode === 403) {
          return sendJson(res, 403, { ok: false, available: false, items: [], error: 'Playbook 根目录路径越界或为非法链接，已拦截' });
        }
        return sendJson(res, 200, { ok: true, available: false, items: [] });
      }
      const realBase = rootCheck.realPlaybooksDir;
      const items = [];
      for (const ent of fs.readdirSync(realBase, { withFileTypes: true })) {
        if (!ent.name.endsWith('.md') || ent.isSymbolicLink() || !ent.isFile()) continue;
        const full = path.join(realBase, ent.name);
        const fLstat = fs.lstatSync(full);
        if (fLstat.isSymbolicLink() || !fLstat.isFile()) continue;
        const realTarget = fs.realpathSync(full);
        if (path.dirname(realTarget) !== realBase) continue;
        const head = fs.readFileSync(realTarget, 'utf8').slice(0, 600);
        const titleMatch = head.match(/^#\s+(.+)$/m);
        items.push({
          file: ent.name,
          title: titleMatch ? titleMatch[1].trim() : ent.name.replace(/\.md$/, ''),
          bytes: fLstat.size,
          updatedAt: fLstat.mtime.toISOString(),
        });
      }
      items.sort((a, b) => a.file.localeCompare(b.file));
      return sendJson(res, 200, { ok: true, available: items.length > 0, items });
    }

    if (pathname === '/api/kb/playbooks/read' && req.method === 'GET') {
      const reqFile = String(parsedUrl.searchParams.get('file') || '').trim();
      if (!reqFile || reqFile.includes('..') || reqFile.includes('/') || reqFile.includes('\\') || !reqFile.endsWith('.md')) {
        return sendJson(res, 400, { ok: false, error: '非法 Playbook 文件名' });
      }
      const rootCheck = resolveSafePlaybooksRoot();
      if (!rootCheck.ok) {
        return sendJson(res, rootCheck.statusCode || 404, {
          ok: false,
          error: rootCheck.statusCode === 403 ? 'Playbook 根目录越界或为符号链接，已拦截' : '当前工作空间未配置 专题战术子库_Playbooks_v4 目录',
        });
      }
      const realBase = rootCheck.realPlaybooksDir;
      const candidate = path.resolve(realBase, path.basename(reqFile));
      if (!fs.existsSync(candidate)) {
        return sendJson(res, 404, { ok: false, error: `未找到指定 Playbook：${reqFile}` });
      }
      const candLstat = fs.lstatSync(candidate);
      if (candLstat.isSymbolicLink() || !candLstat.isFile()) {
        return sendJson(res, 403, { ok: false, error: '禁止读取符号链接或非常规文件' });
      }
      const realTarget = fs.realpathSync(candidate);
      if (path.dirname(realTarget) !== realBase) {
        return sendJson(res, 403, { ok: false, error: '路径越界拦截' });
      }
      const content = fs.readFileSync(realTarget, 'utf8');
      const stat = fs.statSync(realTarget);
      return sendJson(res, 200, {
        ok: true,
        file: path.basename(realTarget),
        bytes: stat.size,
        updatedAt: stat.mtime.toISOString(),
        content,
      });
    }

    if (pathname === '/api/kb/citation-verifications' && req.method === 'GET') {
      try {
        return sendJson(res, 200, getCitationVerifications());
      } catch (err) {
        return sendJson(res, err?.statusCode || 500, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/kb/citation-verifications' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        return sendJson(
          res,
          200,
          setCitationVerification({
            key: body?.key,
            status: body?.status,
            note: body?.note,
            updatedBy: 'api',
          })
        );
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/kb/citation-verifications/merge' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const records = body?.records && typeof body.records === 'object' ? body.records : body || {};
        return sendJson(res, 200, batchMergeCitationVerifications(records));
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/kb/ssot/parity' && req.method === 'GET') {
      return sendJson(res, 200, checkKbSsotParity());
    }

    if (pathname === '/api/kb/ssot/sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, syncPrimaryKbToMirror({ rebuildMirrorSqlite: body?.rebuildMirrorSqlite !== false }));
    }

    // 只读探测本机 HLG 工作台（127.0.0.1:4721）存活状态：禁用重定向，仅 2xx 成功响应记为在线
    if (pathname === '/api/kb/hlg-status' && req.method === 'GET') {
      const hlgUrl = 'http://127.0.0.1:4721/';
      const started = Date.now();
      try {
        const probe = await fetch(hlgUrl, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(650) });
        const isSuccess2xx = probe.status >= 200 && probe.status < 300;
        return sendJson(res, 200, {
          ok: true,
          online: isSuccess2xx,
          portResponded: probe.status >= 200 && probe.status < 500,
          status: probe.status,
          url: hlgUrl,
          latencyMs: Date.now() - started,
        });
      } catch {
        return sendJson(res, 200, {
          ok: true,
          online: false,
          portResponded: false,
          status: null,
          url: hlgUrl,
          latencyMs: Date.now() - started,
        });
      }
    }

    if (pathname === '/api/kb/topics/synthesize' && req.method === 'POST') {
      const reqWorkspaceId = getActiveProjectRootReadOnly();
      const body = await readJsonBody(req);
      const topicId = String(body?.topicId || '').trim();
      if (!topicId) {
        return sendJson(res, 400, { ok: false, error: '请提供有效的 topicId（如 T-ai-optical）' });
      }
      const resTopics = getKbTopics();
      const topics = Array.isArray(resTopics) ? resTopics : Array.isArray(resTopics?.topics) ? resTopics.topics : [];
      const topic = topics.find((t) => t && t.id === topicId);
      if (!topic) {
        return sendJson(res, 404, { ok: false, error: `未找到指定产业链活视图专题：${topicId}` });
      }

      const ws = loadWorkspace();
      const memberEntries = Array.isArray(topic.members)
        ? topic.members
        : [...(Array.isArray(topic.activeMembers) ? topic.activeMembers : []), ...(Array.isArray(topic.inactiveMembers) ? topic.inactiveMembers : [])];
      const memberIdSet = new Set(
        memberEntries.map((m) => String(typeof m === 'string' ? m : m?.id || m?.cardId || m?.kbId || '').replace(/[^\d]/g, '').padStart(3, '0')).filter(Boolean)
      );
      const memberCards = ws.cognition.cards
        .filter((c) => memberIdSet.has(c.id) || (Array.isArray(c.v2Meta?.topics) && c.v2Meta.topics.includes(topicId)))
        .map((c) => ({
          id: c.v2Meta?.kbId || `C:${c.id}`,
          title: c.title,
          date: c.ingestedDate || '',
          grade: c.evidenceGrades.join('/'),
          status: c.v2Meta?.status || 'active',
          refuters: c.v2Meta?.refuters || [],
          isExpired: Boolean(c.v2Meta?.isExpired),
          validUntil: c.v2Meta?.validUntil || null,
          facts: String(c.facts || '').slice(0, 420),
          industryImplications: String(c.industryImplications || '').slice(0, 260),
          aShareMapping: String(c.aShareMapping || '').slice(0, 200),
          invalidationConditions: String(c.invalidationConditions || '').slice(0, 200),
        }));

      if (memberCards.length === 0) {
        return sendJson(res, 400, { ok: false, error: `专题「${topic.title || topicId}」暂无成员认知卡可供起草共识摘要` });
      }

      const systemPrompt = `你是专业二级投研产业链首席研究员，正在为知识库 v2 活视图专题起草「人工审核前共识摘要草稿」。

【铁律】
1. 事实零编造：只能基于下方提供的成员认知卡提炼，每个核心论断后必须标注来源卡号（如 [C:096]）。
2. 防幻觉与真相裁决：若某张成员卡 status 为 partially_falsified（存在 refuters）或 isExpired=true，必须明确降权并在「多空分歧与已证伪边界」中交代最新反证卡如何修正旧结论。
3. 合规红线：本软件为个人投研笔记工具，严禁输出买卖评级、目标价预测或投资建议。
4. 输出严格合法的单个 JSON 对象：{"draftSummary": "结构化中文 Markdown 共识摘要（含：### 一、当前核心共识 / ### 二、分歧与已部分证伪边界 / ### 三、关键观测指标与失效触发点 / ### 四、产业链映射要点）"}。`;

      const userPrompt = `请为专题 **${topic.id}｜${topic.title || topicId}** 基于以下 ${memberCards.length} 张成员认知卡起草新版共识摘要。

=== 既有共识摘要（如有，供对比演进） ===
${String(topic.consensusSummary || topic.summaryMarkdown || '').trim() || '（暂无既有共识摘要）'}

=== 专题成员认知卡清单 ===
${JSON.stringify(memberCards, null, 2)}

请严格仅输出单个 JSON 对象：{"draftSummary": "..."}`;

      const modelRes = await invokeModel({
        providerOverride: body?.provider,
        systemPrompt,
        userPrompt,
        expectJson: true,
        timeoutMs: 180000,
        workspaceId: reqWorkspaceId,
      });

      let draftSummary = '';
      try {
        const parsed = parseJsonFromModelOutput(modelRes.rawText);
        draftSummary = String(parsed?.draftSummary || parsed?.summaryMarkdown || parsed?.summary || '').trim();
      } catch {
        draftSummary = String(modelRes.rawText || '').trim();
      }
      if (!draftSummary) {
        draftSummary = String(modelRes.rawText || '').trim();
      }

      return sendJson(res, 200, {
        ok: true,
        topicId,
        topicTitle: topic.title || topicId,
        memberCount: memberCards.length,
        draftSummary,
        provider: modelRes.provider,
        model: modelRes.model,
        latencyMs: modelRes.latencyMs,
      });
    }

    if (pathname === '/api/kb/topics/save-summary' && req.method === 'POST') {
      assertLedgerWorkspace(req);
      const body = await readJsonBody(req);
      const topicId = String(body?.topicId || '').trim();
      if (!topicId) {
        return sendJson(res, 400, { ok: false, error: '请提供有效的 topicId' });
      }
      if (typeof body?.summaryMarkdown !== 'string') {
        return sendJson(res, 400, { ok: false, error: '请提供 summaryMarkdown 字符串内容' });
      }
      const saved = saveTopicConsensusSummary(topicId, body.summaryMarkdown, {
        expectedTargetSha256: body.expectedTargetSha256,
      });
      return sendJson(res, 200, { ok: true, ...saved });
    }

    if (pathname === '/api/industry-studio' || pathname.startsWith('/api/industry-studio/')) {
      if (await handleIndustryStudioRoute(req, res, { pathname, parsedUrl, sendJson, readJsonBody, loadWorkspace })) return;
    }

    if (pathname === '/api/kb/stale' && req.method === 'GET') {
      const dateParam = parsedUrl.searchParams.get('date') || undefined;
      const report = getKbStale(dateParam);
      return sendJson(res, 200, { ok: true, kbMode: PATHS.kbMode || 'v1', ...report });
    }

    if (
      req.method === 'GET' &&
      (pathname === '/api/kb/card/timeline' || /^\/api\/kb\/card\/[^/]+\/timeline$/.test(pathname))
    ) {
      const id =
        pathname === '/api/kb/card/timeline'
          ? String(parsedUrl.searchParams.get('id') || '').trim()
          : decodeURIComponent(pathname.slice('/api/kb/card/'.length, -'/timeline'.length)).trim();
      if (!id) {
        return sendJson(res, 400, { ok: false, error: '请提供卡片 id 参数（如 M:067 或 067）' });
      }
      const timeline = getKbCardTimeline(id);
      return sendJson(res, 200, { ok: true, kbMode: PATHS.kbMode || 'v1', ...timeline });
    }

    if (pathname === '/api/kb/migrate-from-v1' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = migrateCurrentWorkspaceToV2({ force: Boolean(body?.force) });
      if (result && result.ok === false) {
        return sendJson(res, result.alreadyExists ? 409 : 400, result);
      }
      const aud = safeAppendAuditLog({
        category: 'library_mutation',
        action: 'kb.migrateFromV1',
        summary: `只读迁移现行三库至新版多文件卡片库（原件严格只读留存）`,
        targetIds: [result?.kbDir || PATHS.kbDir || 'kb'],
      });
      return sendJson(res, 200, {
        ok: true,
        ...(result && typeof result === 'object' ? result : {}),
        verified: Boolean(result?.lossless?.ok),
        stats: result?.counts || null,
        auditRecorded: aud.ok,
        ...(aud.error ? { auditError: aud.error } : {}),
      });
    }

    if (pathname === '/api/kb/export-monolith' && req.method === 'POST') {
      const result = exportKbMonolithSnapshots();
      const files = [
        result?.methodologySnapshot?.path,
        result?.cognitionSnapshot?.path,
      ].filter(Boolean);
      const aud = safeAppendAuditLog({
        category: 'library_mutation',
        action: 'kb.exportMonolith',
        summary: `导出新版卡片库经典单文件兼容快照（exports/*.compiled.md）`,
        targetIds: files.length > 0 ? files : ['exports'],
      });
      return sendJson(res, 200, {
        ok: true,
        ...(result && typeof result === 'object' ? result : {}),
        files,
        auditRecorded: aud.ok,
        ...(aud.error ? { auditError: aud.error } : {}),
      });
    }

    if (pathname === '/api/archive-doc' && req.method === 'GET') {
      const rel = parsedUrl.searchParams.get('path') || '';
      const resolved = safeResolveInProject(rel);
      if (!fs.existsSync(resolved) || !resolved.endsWith('.md')) {
        return sendJson(res, 404, { error: '未找到对应归档 Markdown 文件' });
      }
      const content = fs.readFileSync(resolved, 'utf8');
      return sendJson(res, 200, { path: resolved, name: path.basename(resolved), content });
    }

    if (pathname === '/api/evidence/file' && req.method === 'GET') {
      const name = parsedUrl.searchParams.get('name') || '';
      if (!name || /[\\/]/.test(name) || !name.endsWith('.json')) {
        return sendJson(res, 400, { error: '非法文件名' });
      }
      const target = path.join(PATHS.reviewWorkbenchDir, name);
      if (!fs.existsSync(target)) return sendJson(res, 404, { error: '文件不存在' });
      const data = JSON.parse(fs.readFileSync(target, 'utf8').replace(/^\uFEFF/, ''));
      const check = checkEvidenceRecord(data);
      return sendJson(res, 200, { name, data, check });
    }

    if (pathname === '/api/evidence/check' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const check = checkEvidenceRecord(body);
      return sendJson(res, 200, check);
    }

    if (pathname === '/api/evidence/save' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const { fileName, record } = body;
      const check = checkEvidenceRecord(record);
      if (!check.ok) {
        return sendJson(res, 400, { error: '证据核验未通过，拒绝保存', check });
      }
      const safeName = (fileName || `${record.review_date}_复盘证据.json`).replace(/[^a-zA-Z0-9_\-\u4e00-\u9fa5.]/g, '_');
      const finalName = safeName.endsWith('.json') ? safeName : `${safeName}.json`;
      fs.mkdirSync(PATHS.reviewWorkbenchDir, { recursive: true });
      const target = path.join(PATHS.reviewWorkbenchDir, finalName);
      fs.writeFileSync(target, JSON.stringify(record, null, 2) + '\n', 'utf8');
      const workspaceEpoch = invalidateWorkspaceCache('evidence_save', ['evidence']);
      return sendJson(res, 200, { ok: true, fileName: finalName, path: target, check, workspaceEpoch });
    }

    if (['/api/mutate/preview', '/api/mutations/preview'].includes(pathname) && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.action === 'kb.reviewClaims' || req.headers['x-srw-workspace']) assertLedgerWorkspace(req);
      if (body.action === 'ledger.createDailyReview' || body.action === 'batch.commitOperations') {
        try {
          const { prefetchDailyWindowsEvidence } = require('./daily-review-window-service.cjs');
          const wsPre = loadWorkspace({ readOnly: true });
          const targetPayload =
            body.action === 'ledger.createDailyReview'
              ? body.payload
              : (body.payload?.operations || []).find((op) => op?.action === 'ledger.createDailyReview')?.payload;
          if (targetPayload) {
            await prefetchDailyWindowsEvidence(targetPayload, wsPre.ledger?.dailyReviews || []);
          }
        } catch {
          // non-fatal prefetch
        }
      }
      const plan = buildMutationPlan(body.action, body.payload || {});
      const baseHashes = require('./writer.cjs').bindAnchorMutationPreview(plan);
      const targetKeys = Object.keys(baseHashes).sort();
      let fourDimPrecheck = null;
      let precheckTicket = null;
      let evidenceConflictCode = null;
      const fourDimPrecheckByOpIndex = {};
      const precheckTicketsByOpIndex = {};
      const precheckTickets = [];
      if (plan.fourDimPrecheckRequired) {
        if (body.action === 'batch.commitOperations' && Array.isArray(body.payload?.operations)) {
          body.payload.operations.forEach((op, opIndex) => {
            if (!op || op.action !== 'ledger.createJudgment') return;
            const opPayload = op.payload || {};
            const perOpPrecheck = runFourDimPrecheck(opPayload, {
              depthTier: op.depthTier || opPayload.depthTier || body.depthTier,
              analysisBrief: op.analysisBrief ?? opPayload.analysisBrief ?? body.analysisBrief ?? null,
              researchPacket: op.researchPacket ?? opPayload.researchPacket ?? body.researchPacket ?? null,
              evidenceVersion: op.evidenceVersion ?? opPayload.evidenceVersion ?? body.evidenceVersion ?? null,
              evidencePacketId: op.evidencePacketId ?? opPayload.evidencePacketId ?? body.evidencePacketId ?? null,
              evidenceRef: op.evidenceRef ?? opPayload.evidenceRef ?? body.evidenceRef ?? null,
              researchPacketRef: op.researchPacketRef ?? opPayload.researchPacketRef ?? body.researchPacketRef ?? null,
              sourceJobId: op.sourceJobId ?? opPayload.sourceJobId ?? body.sourceJobId ?? null,
              workspaceRoot: PATHS.projectRoot,
              today: op.today || opPayload.today || body.today,
              marketContext: op.marketContext || opPayload.marketContext || body.marketContext || null,
              etfContext: op.etfContext || opPayload.etfContext || body.etfContext || null,
              reviewDate: op.reviewDate || opPayload.reviewDate || body.reviewDate,
              isEtfTarget: op.isEtfTarget ?? opPayload.isEtfTarget ?? body.isEtfTarget,
            });
            const perOpConflict = Boolean(
              perOpPrecheck?.reconcile?.evidenceWorkspaceMismatch || perOpPrecheck?.reconcile?.evidenceRefConflict
            );
            if (perOpConflict && !evidenceConflictCode) {
              evidenceConflictCode =
                perOpPrecheck?.reconcile?.evidenceErrorCode ||
                (perOpPrecheck?.reconcile?.evidenceWorkspaceMismatch ? 'WORKSPACE_MISMATCH' : 'EVIDENCE_REF_MISMATCH');
            }
            const perOpTicket = perOpPrecheck?.ticket?.ok ? perOpPrecheck.ticket : null;
            fourDimPrecheckByOpIndex[opIndex] = perOpPrecheck;
            precheckTicketsByOpIndex[opIndex] = perOpTicket;
            precheckTickets.push(perOpTicket);
            if (!fourDimPrecheck) {
              fourDimPrecheck = perOpPrecheck;
              precheckTicket = perOpTicket;
            }
          });
        } else {
          const gatedPayload = body.payload || {};
          fourDimPrecheck = runFourDimPrecheck(gatedPayload, {
            depthTier: body.depthTier || gatedPayload.depthTier,
            analysisBrief: body.analysisBrief ?? gatedPayload.analysisBrief ?? null,
            researchPacket: body.researchPacket ?? gatedPayload.researchPacket ?? null,
            evidenceVersion: body.evidenceVersion ?? gatedPayload.evidenceVersion ?? null,
            evidencePacketId: body.evidencePacketId ?? gatedPayload.evidencePacketId ?? null,
            evidenceRef: body.evidenceRef ?? gatedPayload.evidenceRef ?? null,
            researchPacketRef: body.researchPacketRef ?? gatedPayload.researchPacketRef ?? null,
            sourceJobId: body.sourceJobId ?? gatedPayload.sourceJobId ?? null,
            workspaceRoot: PATHS.projectRoot,
            today: body.today || gatedPayload.today,
            marketContext: body.marketContext || gatedPayload.marketContext || null,
            etfContext: body.etfContext || gatedPayload.etfContext || null,
            reviewDate: body.reviewDate || gatedPayload.reviewDate,
            isEtfTarget: body.isEtfTarget ?? gatedPayload.isEtfTarget,
          });
          if (fourDimPrecheck?.reconcile?.evidenceWorkspaceMismatch || fourDimPrecheck?.reconcile?.evidenceRefConflict) {
            evidenceConflictCode =
              fourDimPrecheck?.reconcile?.evidenceErrorCode ||
              (fourDimPrecheck?.reconcile?.evidenceWorkspaceMismatch ? 'WORKSPACE_MISMATCH' : 'EVIDENCE_REF_MISMATCH');
          }
          precheckTicket = fourDimPrecheck?.ticket?.ok ? fourDimPrecheck.ticket : null;
          fourDimPrecheckByOpIndex[0] = fourDimPrecheck;
          precheckTicketsByOpIndex[0] = precheckTicket;
          precheckTickets.push(precheckTicket);
        }
      }
      return sendJson(res, 200, {
        ok: plan.ok,
        action: plan.action,
        date: plan.date,
        workspaceRoot: PATHS.projectRoot,
        targetKeys,
        baseHashes,
        ...(plan.ok && PATHS.kbMode==='v2' ? {previewToken:require('./kb/kb-preview.cjs').preview(PATHS.projectRoot,body,plan)}:{}),
        validationErrors: plan.validationErrors,
        summaryBullets: plan.summaryBullets,
        diffs: plan.diffs,
        ...(plan.fourDimPrecheckRequired
          ? {
              fourDimPrecheckRequired: true,
              fourDimGatedOpIndices: Array.isArray(plan.fourDimGatedOpIndices) ? plan.fourDimGatedOpIndices : [0],
              fourDimPrecheck,
              precheckTicket,
              fourDimPrecheckByOpIndex,
              precheckTicketsByOpIndex,
              precheckTickets,
              ...(evidenceConflictCode
                ? {
                    code: evidenceConflictCode,
                    evidenceConflict: true,
                    evidenceErrorCode: evidenceConflictCode,
                  }
                : {}),
            }
          : {}),
      });
    }

    if (['/api/mutate/commit', '/api/mutations/commit'].includes(pathname) && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.action === 'kb.reviewClaims' || req.headers['x-srw-workspace']) assertLedgerWorkspace(req);
      if (body.expectedWorkspaceRoot && path.resolve(String(body.expectedWorkspaceRoot)) !== path.resolve(PATHS.projectRoot)) {
        return sendJson(res, 409, {
          ok: false,
          code: 'CONFLICT_MODIFIED',
          error: '写入冲突：当前工作区已在预览后切换，请重新预览确认后再提交。',
        });
      }
      if (body.action === 'ledger.createDailyReview' || body.action === 'batch.commitOperations') {
        try {
          const { prefetchDailyWindowsEvidence } = require('./daily-review-window-service.cjs');
          const wsPre = loadWorkspace({ readOnly: true });
          const targetPayload =
            body.action === 'ledger.createDailyReview'
              ? body.payload
              : (body.payload?.operations || []).find((op) => op?.action === 'ledger.createDailyReview')?.payload;
          if (targetPayload) {
            await prefetchDailyWindowsEvidence(targetPayload, wsPre.ledger?.dailyReviews || []);
          }
        } catch {
          // non-fatal prefetch
        }
      }
      const plan = buildMutationPlan(body.action, body.payload || {});
      if (!plan.ok) {
        return sendJson(res, 400, { error: plan.validationErrors.join('；'), validationErrors: plan.validationErrors });
      }
      const finishPreview=PATHS.kbMode==='v2'||body.previewToken!=null
        ?require('./kb/kb-preview.cjs').check(PATHS.projectRoot,body,plan):null;
      const currentTargetKeys = Object.keys(plan.files || {}).sort();
      if (Array.isArray(body.expectedTargetKeys)) {
        const expectedSorted = [...body.expectedTargetKeys].map(String).sort();
        if (expectedSorted.length !== currentTargetKeys.length || expectedSorted.some((k, i) => k !== currentTargetKeys[i])) {
          return sendJson(res, 409, {
            ok: false,
            code: 'CONFLICT_MODIFIED',
            error: '写入冲突：目标文件集合或新卡编号在预览后已变化（可能存在并行写入），请刷新后重新预览确认。',
          });
        }
      }
      if (body.expectedBaseHashes && typeof body.expectedBaseHashes === 'object') {
        const { sha256: calcHash } = require('./parser.cjs');
        const expectedEntries = Object.entries(body.expectedBaseHashes);
        const expectedKeySet = new Set(expectedEntries.map(([k]) => k));
        for (const [k, targetFile] of Object.entries(plan.files || {})) {
          if (typeof targetFile?.before === 'string' && !expectedKeySet.has(k)) {
            return sendJson(res, 409, {
              ok: false,
              code: 'CONFLICT_MODIFIED',
              error: `写入冲突：预览哈希清单缺失目标文件「${targetFile.label || k}」，请刷新后重新预览确认。`,
            });
          }
        }
        for (const [k, expected] of expectedEntries) {
          const targetFile = plan.files?.[k];
          if (!targetFile) {
            return sendJson(res, 409, {
              ok: false,
              code: 'CONFLICT_MODIFIED',
              error: `写入冲突：预览目标「${k}」已不存在于本次计划中，请刷新后重新预览确认。`,
            });
          }
          if (expected && typeof targetFile.before === 'string' && calcHash(targetFile.before) !== expected) {
            return sendJson(res, 409, {
              ok: false,
              code: 'CONFLICT_MODIFIED',
              error: `写入冲突：文件「${targetFile.label}」在预览后已被其他操作修改，请刷新后重新预览确认。`,
            });
          }
        }
      }
      const result = commitMutationPlan(plan, {
        actor: 'local_user',
        expectedWorkspaceRoot: body.expectedWorkspaceRoot,
        expectedBaseHashes: body.expectedBaseHashes,
        precheckTicket: body.precheckTicket ?? body.fourDimPrecheckTicket ?? null,
        precheckTicketsByOpIndex: body.precheckTicketsByOpIndex ?? body.fourDimPrecheckTicketsByOpIndex ?? null,
        precheckTickets: body.precheckTickets ?? body.fourDimPrecheckTickets ?? null,
        researchPacketsByOpIndex: body.researchPacketsByOpIndex,
        evidenceVersionsByOpIndex: body.evidenceVersionsByOpIndex,
        evidenceVersion: body.evidenceVersion,
        researchPacket: body.researchPacket,
        evidencePacketId: body.evidencePacketId,
        evidenceRef: body.evidenceRef,
        researchPacketRef: body.researchPacketRef,
        sourceJobId: body.sourceJobId,
        analysisBrief: body.analysisBrief,
        depthTier: body.depthTier,
        today: body.today,
        marketContext: body.marketContext,
        etfContext: body.etfContext,
        reviewDate: body.reviewDate,
        isEtfTarget: body.isEtfTarget,
      });
      finishPreview?.();
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/mutate/retry' && req.method === 'POST') {
      assertLedgerWorkspace(req);
      const body = await readJsonBody(req);
      if (!body.operationId || path.resolve(String(body.expectedWorkspaceRoot || '')) !== path.resolve(PATHS.projectRoot)) {
        return sendJson(res, 409, { ok: false, error: '缺少操作编号或工作区已切换' });
      }
      return sendJson(res, 200, { ok: true, ...require('./writer.cjs').retryMutationProjections(body.operationId) });
    }

    if (
      await handleEvidenceRoutes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody,
        sendJson,
        buildCorsHeaders,
      })
    ) {
      return;
    }

    if (
      await handleBackupVolumeRoutes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody,
        sendJson,
        buildCorsHeaders,
        safeAppendAuditLog,
        onWorkspaceRestored: () => {
          try { clearEtfCaches(); } catch {}
          try { onMemoryWorkspaceRestored(); } catch {}
        },
      })
    ) {
      return;
    }

    if (pathname === '/api/backups' && req.method === 'GET') {
      return sendJson(res, 200, { backups: listBackups() });
    }

    if (pathname === '/api/backups/restore' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = restoreBackup(body.backupId, { actor: 'local_user' });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (pathname === '/api/backups/export-zip' && req.method === 'GET') {
      const pack = exportFullBackupZip();
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${pack.fileName}"`,
        'Content-Length': String(pack.buffer.length),
        ...buildCorsHeaders(req),
        'Cache-Control': 'no-store',
      });
      res.end(pack.buffer);
      return;
    }

    if (pathname === '/api/backups/preview-zip' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, importFullBackupZip(body.zipBase64, { preview: true }), req);
    }
    if (pathname === '/api/backups/import-zip' && req.method === 'POST') {
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'backup-zip-restore') {
        return sendJson(res, 403, { error: '缺少本机备份还原确认头 X-SRW-Local-Confirm: backup-zip-restore' }, req);
      }
      const body = await readJsonBody(req);
      if (!body.zipBase64) return sendJson(res, 400, { error: '请提供 zipBase64 备份包内容' }, req);
      const out = importFullBackupZip(body.zipBase64, { expectedToken: body.expectedToken });
      // 还原后立即失效 ETF/短线/智能体记忆等内存缓存并重建派生 FTS5 索引
      try { clearEtfCaches(); } catch {}
      try { onMemoryWorkspaceRestored(); } catch {}
      const aud = safeAppendAuditLog({
        category: 'backup_restore',
        action: 'backups.importZip',
        summary: `从全量备份 ZIP 还原 ${out.restoredMarkdown.length} 份三库与 ${out.restoredState.length} 份状态文件（现行审计历史已保留）`,
        targetIds: [...out.restoredMarkdown, ...out.restoredState],
        backupId: out.preRestoreBackupId,
      });
      return sendJson(res, 200, { ...out, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) }, req);
    }

    // 机构级操作审计日志与三库/交割单 Excel(CSV) 汇总导出
    if (pathname === '/api/maintenance/audit-trail' && req.method === 'GET') {
      const category = parsedUrl.searchParams.get('category') || '';
      const q = parsedUrl.searchParams.get('q') || '';
      const limit = Number(parsedUrl.searchParams.get('limit') || 200);
      return sendJson(res, 200, queryAuditTrail({ category, q, limit }), req);
    }

    if (pathname === '/api/maintenance/audit-trail/csv' && req.method === 'GET') {
      const category = parsedUrl.searchParams.get('category') || '';
      const q = parsedUrl.searchParams.get('q') || '';
      const csv = exportAuditTrailCsv({ category, q });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${csv.fileName}"`,
        ...buildCorsHeaders(req),
        'Cache-Control': 'no-store',
      });
      res.end(csv.content);
      return;
    }

    if (pathname === '/api/maintenance/export-summary-csv' && req.method === 'GET') {
      const scope = parsedUrl.searchParams.get('scope') || 'all';
      const csv = exportWorkspaceSummaryCsv(scope);
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${csv.fileName}"`,
        ...buildCorsHeaders(req),
        'Cache-Control': 'no-store',
      });
      res.end(csv.content);
      return;
    }

    if (pathname === '/api/maintenance/diagnostic-zip' && req.method === 'GET') {
      if (!isTrustedLocalRequest(req)) {
        return sendJson(res, 403, { error: '诊断包导出接口仅允许本机受信任前端访问' }, req);
      }
      const diag = buildDiagnosticZipBuffer(getActiveListenPort());
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename="${diag.fileName}"`,
        'Content-Length': String(diag.buffer.length),
        ...buildCorsHeaders(req),
        'Cache-Control': 'no-store',
      });
      res.end(diag.buffer);
      return;
    }

    // -----------------------------------------------------------------------
    // 真实分钟级行情采集 & GPT/Gemini 自动复盘 API
    // -----------------------------------------------------------------------
    if (pathname === '/api/market/fetch-daily' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let resolvedWatchStocks;
      if (Array.isArray(body.watchStocks)) {
        // 显式传入数组（包含显式空数组 []）：严格按调用方意图执行，绝不回退固定示例股
        resolvedWatchStocks = body.watchStocks;
      } else {
        // 未指定观察池时，仅读取当前工作空间真实非演示 A 股自选；空工作空间则跳过个股采集
        const wl = loadWatchlistConfig();
        resolvedWatchStocks =
          !wl.isDemo && Array.isArray(wl.items)
            ? wl.items
                .filter((x) => x && x.marketKind === 'CN' && /^\d{6}$/.test(String(x.code || '')))
                .map((x) => String(x.code))
                .slice(0, 10)
            : [];
      }
      const packet = await fetchDailyMarketPacket({
        date: body.date,
        watchStocks: resolvedWatchStocks,
      });
      return sendJson(res, 200, { ok: true, packet });
    }

    if (pathname === '/api/ai/config' && req.method === 'GET') {
      const refresh = parsedUrl.searchParams.get('refresh') === '1';
      if (refresh) await refreshLocalClisAsync();
      return sendJson(res, 200, { ok: true, config: getSafeConfigForClient(false) });
    }

    if (pathname === '/api/ai/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const saved = saveConfig(body || {});
        return sendJson(res, 200, { ok: true, config: saved });
      } catch (err) {
        if (err && err.statusCode === 409) {
          return sendJson(res, 409, {
            ok: false,
            code: err.code || 'CONFLICT',
            error: err.message,
            config: getSafeConfigForClient(false),
          });
        }
        throw err;
      }
    }

    if (pathname === '/api/ai/test-and-save' && req.method === 'POST') {
      const patch = await readJsonBody(req);
      const result = await testAndSaveConfig(patch || {}, async (provider, candidate) => {
        try { return await testAiConnection(provider, candidate); }
        catch (err) {
          if (provider === 'codex_cli' && err?.code === 'CLI_MODEL_UNSUPPORTED') {
            throw Object.assign(new Error(err.message + '原配置已保留。'), { statusCode: 400, code: err.code });
          }
          throw Object.assign(new Error('连通测试失败，请核对提供方、模型及凭据。原配置已保留。'), { statusCode: 502 });
        }
      });
      return sendJson(res, 200, result, req);
    }

    if (pathname === '/api/ai/test' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await testAiConnection(body.provider);
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/ai/chart-vision-analyze' && req.method === 'POST') {
      const body = await readJsonBody(req, 12 * 1024 * 1024);
      const result = await runChartVisionAnalysis(body || {});
      return sendJson(res, 200, result);
    }

    const resolveDailyReviewContradictionAudit = (bodyObj) => {
      if (bodyObj?.contradictionAudit && Array.isArray(bodyObj.contradictionAudit.items)) {
        return bodyObj.contradictionAudit;
      }
      if (bodyObj?.contradictions && Array.isArray(bodyObj.contradictions.items)) {
        return bodyObj.contradictions;
      }
      try {
        const { runContradictionAudit } = require('./contradiction-audit-engine.cjs');
        if (typeof runContradictionAudit === 'function') {
          return runContradictionAudit({
            packet: bodyObj?.packet || null,
            temperature: bodyObj?.temperature || null,
            bottomDiagnostics: bodyObj?.bottomDiagnostics || null,
            threeChannelScan: bodyObj?.threeChannelScan || null,
            frozenMaturities: bodyObj?.frozenMaturities || null,
            asOfDate: bodyObj?.packet?.actualTradeDate || bodyObj?.asOfDate || undefined,
          });
        }
      } catch {
        // Non-fatal if contradiction engine unavailable
      }
      return null;
    };

    if (pathname === '/api/ai/daily-review/prompt' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.packet || !body.packet.indices) {
        return sendJson(res, 400, { error: '请先拉取真实分钟级行情数据包再生成 Prompt。' });
      }
      const ws = loadWorkspace();
      const memCtx = await compileAgentMemoryContext({
        agent: 'daily_review',
        query: dailyReviewMemoryOptions(body.packet, body).replayActive ? '' : body.extraNotes || '',
        charBudget: 1000,
        workspace: ws,
        ...dailyReviewMemoryOptions(body.packet, body),
      }).catch(require('./memory/index.cjs').handleMemoryFailure);
      const contradictionAudit = resolveDailyReviewContradictionAudit(body);
      const { systemPrompt, userPrompt, inferredRegime, kbContextMeta, promptContextId } = buildDailyReviewPrompt(
        ws,
        body.packet,
        body.extraNotes || '',
        memCtx,
        {
          ...dailyReviewMemoryOptions(body.packet, body), reviewMode: body.reviewMode,
          contradictionAudit,
          temperature: body.temperature || null,
          bottomDiagnostics: body.bottomDiagnostics || null,
          threeChannelScan: body.threeChannelScan || null,
          frozenMaturities: body.frozenMaturities || null,
        }
      );
      return sendJson(res, 200, {
        ok: true,
        promptContextId, systemPrompt,
        userPrompt,
        combinedPrompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        ...(contradictionAudit ? { contradictionAudit, deterministicContradictions: contradictionAudit.items || [] } : {}),
        ...(inferredRegime ? { inferredRegime } : {}),
        ...(kbContextMeta ? { kbContext: kbContextMeta } : {}),
      });
    }

    if (pathname === '/api/ai/daily-review/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const contradictionAudit = resolveDailyReviewContradictionAudit(body);
      const result = await runAutoDailyReview({
        workspace: ws,
        packet: body.packet,
        extraNotes: body.extraNotes || '',
        memoryOptions: { ...dailyReviewMemoryOptions(body.packet, body), reviewMode: body.reviewMode },
        providerOverride: body.provider,
        contradictionAudit,
        temperature: body.temperature || null,
        bottomDiagnostics: body.bottomDiagnostics || null,
        threeChannelScan: body.threeChannelScan || null,
        frozenMaturities: body.frozenMaturities || null,
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/ai/daily-review/parse-json' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.packet) return sendJson(res, 400, { error: '请先拉取真实分钟级数据包。' });
      const ws = loadWorkspace();
      const parsed = parseJsonFromModelOutput(body.rawText || '');
      const contradictionAudit = resolveDailyReviewContradictionAudit(body);
      const { form, structuredSidecar, warnings, reconcile, contradictionCoverage } = sanitizeDraft(parsed, ws, body.packet, {
        promptContextId: body.promptContextId,
        ...dailyReviewMemoryOptions(body.packet, body), reviewMode: body.reviewMode,
        contradictionAudit,
        temperature: body.temperature || null,
        bottomDiagnostics: body.bottomDiagnostics || null,
        threeChannelScan: body.threeChannelScan || null,
        frozenMaturities: body.frozenMaturities || null,
      });
      return sendJson(res, 200, {
        ok: true,
        form,
        ...(structuredSidecar ? { structuredSidecar } : {}),
        warnings,
        reconcile,
        ...(contradictionAudit ? { contradictionAudit, deterministicContradictions: contradictionAudit.items || [] } : {}),
        ...(contradictionCoverage ? { contradictionCoverage } : {}),
      });
    }

    if (pathname === '/api/ai/reconcile/apply' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const intelReplay = resolveIntelReplayOptions(req, parsedUrl, body, {strictRequest:true});
      if (body.kind !== 'daily' && body.kind !== 'judgment') {
        return sendJson(res, 400, {ok:false, code:'INVALID_RECONCILE_KIND', error:'kind 须为 judgment 或 daily'});
      }
      const fixOpts = {packet:body.packet, researchPacket:body.researchPacket, replayOptions:intelReplay};
      const { form, applied, blockedByTargetMismatch } = applyReconcileFixes(body.form || {}, body.items || [], body.kind, fixOpts);
      if (blockedByTargetMismatch) {
        return sendJson(res, 409, {ok:false, code:'EVIDENCE_TARGET_MISMATCH',
          error:'证据包与草稿的标的身份不一致，无法应用修正。', form, applied, blockedByTargetMismatch, reconcile:null});
      }
      let nextReconcile = null;
      if (body.kind === 'daily' && body.packet) {
        nextReconcile = reconcileDailyReviewDraft(form, body.packet);
      } else if (body.kind === 'judgment' && body.researchPacket) {
        nextReconcile = reconcileJudgmentDraft(form, body.researchPacket, intelReplay);
      }
      return sendJson(res, 200, { ok: true, form, applied, reconcile: nextReconcile });
    }

    // -----------------------------------------------------------------------
    // 工作模式一：方法论卡片库 & 行业前沿认知库 AI 文献/文档转化 API
    // -----------------------------------------------------------------------
    if (pathname === '/api/ingest/extract' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const extracted = await extractDocumentText({
        fileName: body.fileName,
        base64: body.base64,
        provider: body.provider || '',
        hint: body.hint || '',
        scanPdfVisuals: body.scanPdfVisuals !== false,
        maxScanPages: body.maxScanPages || 120,
        autoVisionPdf: Boolean(body.autoVisionPdf),
        maxVisionPages: body.maxVisionPages || 5,
      });
      return sendJson(res, 200, { ok: true, extracted });
    }

    if (pathname === '/api/ingest/vision-status' && req.method === 'GET') {
      const preferred = parsedUrl.searchParams.get('provider') || '';
      return sendJson(res, 200, { ok: true, ...getVisionStatus(preferred) });
    }

    if (pathname === '/api/ingest/pdf-vision/analyze' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('ai_batch_ingest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req);
      const result = await extractPdfVisualPagesWithVision({
        pdfToken: body.pdfToken || '',
        base64: body.base64 || '',
        fileName: body.fileName || 'report.pdf',
        pages: Array.isArray(body.pages) ? body.pages : null,
        maxVisionPages: body.maxVisionPages || 5,
        maxScanPages: body.maxScanPages || 120,
        hint: body.hint || '',
        providerOverride: body.provider || '',
        concurrency: body.concurrency || 2,
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/audio/transcribe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await transcribeAudio({
        fileName: body.fileName || 'voice.webm',
        mimeType: body.mimeType || '',
        base64: body.base64 || '',
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/ingest/prompt' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const { systemPrompt, userPrompt } = buildIngestionPrompt(
        body.targetLibrary,
        ws,
        body.sourceText || '',
        body.meta || {}
      );
      return sendJson(res, 200, {
        ok: true,
        systemPrompt,
        userPrompt,
        combinedPrompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
      });
    }

    if (pathname === '/api/ingest/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const resData = await runAiIngestion({
        targetLibrary: body.targetLibrary,
        workspace: ws,
        sourceText: body.sourceText || '',
        meta: body.meta || {},
        providerOverride: body.provider,
      });
      return sendJson(res, 200, resData);
    }

    if (pathname === '/api/ingest/parse-json' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const parsed = parseJsonFromModelOutput(body.rawText || '');
      const result = sanitizeIngestionResult(body.targetLibrary, parsed, ws, body.meta || {});
      return sendJson(res, 200, { ok: true, targetLibrary: body.targetLibrary, result });
    }

    // -----------------------------------------------------------------------
    // 后台持久 AI 任务队列（切换页面、刷新浏览器任务继续运行不中断）
    // -----------------------------------------------------------------------
    if (pathname === '/api/jobs' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, jobs: listJobs() });
    }

    if (pathname.startsWith('/api/jobs/') && pathname.endsWith('/cancel') && req.method === 'POST') {
      const jobId = pathname.slice('/api/jobs/'.length, -'/cancel'.length);
      const body = await readJsonBody(req).catch(() => ({}));
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止取消实时后台任务');
      const out = cancelJob(jobId, undefined, { replaySignals: replayOpts });
      if (!out.ok) return sendJson(res, out.statusCode || 404, out);
      if (out.job) {
        const activeCount = listJobs().filter((j) => j.status === 'running' || j.status === 'queued').length;
        emitJobUpdate(out.job, activeCount);
      }
      return sendJson(res, 200, out);
    }

    if (pathname.startsWith('/api/jobs/') && req.method === 'GET') {
      const jobId = pathname.slice('/api/jobs/'.length);
      const job = getJob(jobId);
      if (!job) return sendJson(res, 404, { error: '未找到指定后台任务' });
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/ai/daily-review/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.packet || !body.packet.indices || body.packet.totalIntradayBars === 0) {
        return sendJson(res, 400, { error: '缺少真实分钟级数据包！请先拉取当日真实 1 分钟数据。' });
      }
      const tradeDate = body.packet.actualTradeDate || '当日';
      const job = startJob({
        kind: 'daily_review',
        title: `${tradeDate} 每日复盘自动撰写 (${body.provider || '默认引擎'})`,
        meta: {
          tradeDate,
          provider: body.provider || '',
          intradayBars: body.packet.totalIntradayBars,
        },
        runner: async () => {
          const ws = loadWorkspace();
          const contradictionAudit = resolveDailyReviewContradictionAudit(body);
          return runAutoDailyReview({
            workspace: ws,
            packet: body.packet,
            extraNotes: body.extraNotes || '',
            memoryOptions: { ...dailyReviewMemoryOptions(body.packet, body), reviewMode: body.reviewMode },
            providerOverride: body.provider,
            contradictionAudit,
            temperature: body.temperature || null,
            bottomDiagnostics: body.bottomDiagnostics || null,
            threeChannelScan: body.threeChannelScan || null,
            frozenMaturities: body.frozenMaturities || null,
          });
        },
      });
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/ingest/hlg/status' && req.method === 'GET') {
      return sendJson(res, 200, getHlgBridgeStatus());
    }

    if (pathname === '/api/ingest/hlg/graph' && req.method === 'GET') {
      const sourceId = parsedUrl.searchParams.get('sourceId');
      const edgeId = parsedUrl.searchParams.get('edgeId');
      return sendJson(res, 200, readHlgGraph(sourceId, edgeId, { graphHash: parsedUrl.searchParams.get('graphHash') }));
    }

    if (pathname === '/api/ingest/hlg/start' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('ai_batch_ingest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req);
      const mode = body.mode === 'handoff' ? 'handoff' : 'api';
      if (mode === 'handoff') {
        const handoff = await runHlgIngestionJob({
          targetLibrary: body.targetLibrary || 'cognition',
          fileName: body.fileName,
          base64: body.base64,
          sourceText: body.sourceText || '',
          meta: body.meta || {},
          maxPages: body.maxPages,
          visionPageSupplements: body.visionPageSupplements || null,
          enablePdfVision: Boolean(body.enablePdfVision),
          visionPages: Array.isArray(body.visionPages) ? body.visionPages : null,
          maxVisionPages: body.maxVisionPages || 5,
          providerOverride: body.provider,
          mode: 'handoff',
        });
        return sendJson(res, 200, { ok: true, mode: 'handoff', handoff });
      }
      const isMethod = body.targetLibrary === 'methodology';
      const job = startJob({
        kind: isMethod ? 'ingest_methodology' : 'ingest_cognition',
        title: `深度解析转化(${isMethod ? '方法论' : '认知库'})：${body.fileName || body.meta?.sourceName || '文献'}`,
        meta: {
          targetLibrary: body.targetLibrary || 'cognition',
          extractMode: 'hlg_deep',
          provider: body.provider || '',
        },
        runner: async (ctx) =>
          runHlgIngestionJob({
            targetLibrary: body.targetLibrary || 'cognition',
            fileName: body.fileName,
            base64: body.base64,
            sourceText: body.sourceText || '',
            meta: body.meta || {},
            maxPages: body.maxPages,
            visionPageSupplements: body.visionPageSupplements || null,
            enablePdfVision: Boolean(body.enablePdfVision),
            visionPages: Array.isArray(body.visionPages) ? body.visionPages : null,
            maxVisionPages: body.maxVisionPages || 5,
            mode: 'api',
            providerOverride: body.provider,
            onProgress: (p) => ctx.update({ stage: p.detail || p.stage, pct: p.pct }),
            isCancelled: () => Boolean(ctx.isCancelled?.()),
          }),
      });
      return sendJson(res, 200, { ok: true, mode: 'api', job });
    }

    if (pathname === '/api/ingest/hlg/handoff-import' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawInput = body.rawJson !== undefined ? body.rawJson : body.payload;
      if (rawInput === undefined || rawInput === null || (typeof rawInput === 'string' && !rawInput.trim())) {
        return sendJson(res, 400, { ok: false, error: 'HTTP 导入仅接受 JSON 内容（rawJson），不支持读取任意本机文件路径。' });
      }
      const data = await importHlgHandoff({
        sourceId: body.sourceId,
        stage: body.stage,
        rawJsonOrPath: rawInput,
        allowFilePath: false,
        targetLibrary: body.targetLibrary || 'cognition',
        meta: body.meta || {},
        batchId: body.batchId || '',
        graphHash: body.graphHash || '',
      });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/ingest/hlg/mark-committed' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        return sendJson(
          res,
          200,
          markHlgStagingCommitted(body.stagingIds, body.committedKbIds, {
            backupId: body.backupId,
            receipt: body.receipt,
          })
        );
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    }

    if (pathname === '/api/ingest/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!body.sourceText || String(body.sourceText).trim().length < 20) {
        return sendJson(res, 400, { error: '待转化文本过短（至少 20 字）。' });
      }
      const isMethod = body.targetLibrary === 'methodology';
      const job = startJob({
        kind: isMethod ? 'ingest_methodology' : 'ingest_cognition',
        title: `${isMethod ? '方法论' : '认知库'}文献转化：${body.meta?.sourceName || '粘贴文本'}`,
        meta: {
          targetLibrary: body.targetLibrary,
          sourceName: body.meta?.sourceName || '粘贴文本',
          provider: body.provider || '',
        },
        runner: async () => {
          const ws = loadWorkspace();
          return runAiIngestion({
            targetLibrary: body.targetLibrary,
            workspace: ws,
            sourceText: body.sourceText || '',
            meta: body.meta || {},
            providerOverride: body.provider,
          });
        },
      });
      return sendJson(res, 200, { ok: true, job });
    }

    // -----------------------------------------------------------------------
    // 工作模式二：标的研判 AI 联网一键分析 + 实时资料搜集
    // -----------------------------------------------------------------------
    if (pathname === '/api/market/stock-snapshot' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const snap = await fetchStockSnapshotForJudgment(body.code || '');
      if (!snap) return sendJson(res, 400, { error: '请输入有效的 6 位 A 股代码（如 688809 / 300308 / 002384）。' });
      return sendJson(res, 200, { ok: snap.ok, snapshot: snap });
    }

    if (pathname === '/api/market/stock-research' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const query = String(body.query || body.code || body.targetHint || '').trim();
      if (!query) return sendJson(res, 400, { error: '请输入标的名称或代码（支持 A股如 688809/中际旭创、美股如 NVDA/英伟达/TSM、港股如 00700）。' });
      const intelReplay = resolveIntelReplayOptions(req, parsedUrl, body);
      const packet = await collectStockResearchPacket(query, intelReplay);
      return sendJson(res, 200, { ok: packet.ok, packet });
    }

    // -----------------------------------------------------------------------
    // 跨市场证券搜索 & 实时自选盯盘看板（A股 + 美股 + 港股）
    // -----------------------------------------------------------------------
    if (pathname === '/api/market/search' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || '';
      const items = await searchSecurities(q, 16);
      return sendJson(res, 200, { ok: true, items, unresolved: Boolean(q.trim() && !items.length) });
    }

    if (pathname === '/api/market/global-overview' && req.method === 'GET') {
      const replay = extractMergedReplaySignals(req, parsedUrl, null);
      const data = await fetchGlobalMarketsOverview({
        replayActive: Boolean(replay.replayActive),
        asOfDate: replay.asOfDate || null,
        replayAsOfDate: replay.replayAsOfDate || null,
      });
      return sendJson(res, 200, data);
    }

    // -----------------------------------------------------------------------
    // 短线模式引擎 API（全景看盘 / 连板天梯与情绪周期 / 异动中心 / 题材与区间 / 双云图 / 竞价 / 龙虎榜 / 复盘训练营 / 个股全屏工作台）
    // -----------------------------------------------------------------------
    if (pathname === '/api/short-term/dashboard' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('force') === '1';
      return sendJson(res, 200, await fetchShortTermDashboard(force));
    }

    if (pathname === '/api/short-term/ladder' && req.method === 'GET') {
      const dateParam = parsedUrl.searchParams.get('date') || '';
      return sendJson(res, 200, await fetchBoardLadderAndCycle(dateParam));
    }

    if (pathname === '/api/short-term/cycle-ai-analysis' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await generateShortTermCycleAiAnalysis(body || {}));
    }

    if (pathname === '/api/short-term/anomaly' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || '';
      return sendJson(res, 200, await fetchAnomalyCenter(q || null));
    }

    if (pathname === '/api/short-term/themes-range' && req.method === 'GET') {
      const params = {
        indexSecid: parsedUrl.searchParams.get('indexSecid') || '1.000001',
        themeCode: parsedUrl.searchParams.get('themeCode') || '',
        startDate: parsedUrl.searchParams.get('startDate') || '',
        endDate: parsedUrl.searchParams.get('endDate') || '',
      };
      return sendJson(res, 200, await fetchThemeMatrixAndRangeStats(params));
    }

    if (pathname === '/api/short-term/themes/search' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || '';
      const kind = parsedUrl.searchParams.get('kind') || 'all';
      const limit = Number(parsedUrl.searchParams.get('limit') || 80);
      return sendJson(res, 200, await searchThemeCatalog({ q, kind, limit }));
    }

    if (pathname === '/api/short-term/themes/custom' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadCustomThemesStore() });
    }

    if (pathname === '/api/short-term/themes/custom' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveCustomTheme(body || {}));
    }

    if (pathname === '/api/short-term/themes/custom/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, deleteCustomTheme(body?.id || body?.code || ''));
    }

    if (pathname === '/api/short-term/themes/pin' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, togglePinTheme(body?.code || ''));
    }

    if ((pathname === '/api/stock/dossier' || pathname === '/api/short-term/stock-dossier') && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || parsedUrl.searchParams.get('secid') || '';
      const tf = parsedUrl.searchParams.get('tf') || 'day';
      const accountType = parsedUrl.searchParams.get('accountType') || 'real';
      const data = await fetchStockFullscreenDossier(q, tf);
      if (data.technical?.target?.secid) {
        const drw = getChartDrawings(data.technical.target.secid, tf);
        data.technical.drawings = drw.drawings;
        data.technical.drawingAlerts = evaluateDrawingsOnKlines(
          data.technical.target.secid,
          data.technical.target.name,
          drw.drawings,
          data.technical.klines || []
        );
        const dossierReplay = extractMergedReplaySignals(req, parsedUrl, null);
        data.technical.tradeMarkers = getTradeMarkersForSymbol(
          data.technical.target.secid || data.technical.target.code,
          accountType,
          {
            replayActive: Boolean(dossierReplay.replayActive),
            asOfDate: dossierReplay.asOfDate || dossierReplay.replayAsOfDate || null,
          }
        );
      }
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/short-term/sprite' && req.method === 'GET') {
      const side = parsedUrl.searchParams.get('side') || 'all';
      const limit = Number(parsedUrl.searchParams.get('limit') || 40);
      return sendJson(res, 200, await fetchShortTermSprite(limit, side));
    }

    if (pathname === '/api/short-term/hot-rank' && req.method === 'GET') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 25);
      return sendJson(res, 200, await fetchHotRankBoard(limit));
    }

    if (pathname === '/api/short-term/news-feeds' && req.method === 'GET') {
      return sendJson(res, 200, await fetchShortTermNewsFeeds());
    }

    if (pathname === '/api/short-term/clouds' && req.method === 'GET') {
      return sendJson(res, 200, await fetchCloudTreemapData());
    }

    if (pathname === '/api/short-term/auction' && req.method === 'GET') {
      return sendJson(res, 200, await fetchAuctionSealRadar());
    }

    if (pathname === '/api/short-term/dragon-tiger' && req.method === 'GET') {
      return sendJson(res, 200, await fetchDragonTigerList(14));
    }

    if (pathname === '/api/short-term/rotation' && req.method === 'GET') {
      return sendJson(res, 200, await fetchSectorRotationQuadrant());
    }

    if (pathname === '/api/short-term/review-training' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadReviewTrainingStore() });
    }

    if (pathname === '/api/short-term/review-training' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveReviewTrainingEntry(body || {}));
    }

    // -----------------------------------------------------------------------
    // 机构级 ETF 资金流向与官方申购申赎监控 API
    // -----------------------------------------------------------------------
    if (pathname === '/api/etf/flow-dashboard' && req.method === 'GET') {
      const category = parsedUrl.searchParams.get('category') || 'all';
      const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
      try {
        return sendJson(
          res,
          200,
          await withUpstreamTimeout('ETF 资金看板', (signal) =>
            fetchEtfFlowDashboard({ category, forceRefresh, signal })
          )
        );
      } catch (err) {
        const status =
          Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
            ? err.statusCode
            : 500;
        return sendJson(res, status, {
          ok: false,
          ...(err?.code ? { code: err.code } : {}),
          error: err?.message || 'ETF 看板加载失败',
        });
      }
    }

    if (pathname === '/api/etf/theme-intraday' && req.method === 'GET') {
      const themeId = parsedUrl.searchParams.get('themeId') || 'chip';
      try {
        return sendJson(res, 200, await fetchThemeEtfIntraday(themeId));
      } catch (err) {
        return sendJson(res, err?.statusCode === 409 ? 409 : 500, { ok: false, error: err?.message || '主题 ETF 分时加载失败' });
      }
    }

    if (pathname === '/api/etf/detail' && req.method === 'GET') {
      const code = parsedUrl.searchParams.get('code') || '';
      try {
        return sendJson(res, 200, await fetchEtfDetail(code));
      } catch (err) {
        return sendJson(res, err?.statusCode === 409 ? 409 : 400, { ok: false, error: err?.message || 'ETF 详情加载失败' });
      }
    }

    if (pathname === '/api/etf/import-shares' && req.method === 'POST') {
      const guard = getWorkspaceGuard();
      const body = await readJsonBody(req);
      try {
        const result = importOfficialShares(body?.records || [], {
          expectedWorkspaceKey: guard.workspaceKey,
          expectedGeneration: guard.generation,
        });
        const auditRecorded = safeAppendAuditLog({
          action: 'etf.import_official_shares',
          target: 'etf-shares-history.local.json',
          summary: `导入 ${result.imported} 条 ETF 官方份额记录（覆盖 ${result.overwritten || 0} / 跳过 ${result.skipped || 0}）`,
          count: result.imported,
        });
        return sendJson(res, 200, { ...result, auditRecorded });
      } catch (err) {
        const code = err?.statusCode === 409 ? 409 : 400;
        return sendJson(res, code, { ok: false, error: err?.message || 'ETF 份额导入失败' });
      }
    }

    // -----------------------------------------------------------------------
    // 短线高标龙头核心引擎 API（非连板趋势高标三桶 + 四模式×题材赚钱效应归因）
    // -----------------------------------------------------------------------
    if (pathname === '/api/short-term/trend-highboards' && req.method === 'GET') {
      const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
      return sendJson(res, 200, await fetchTrendHighBoards(null, { forceRefresh }));
    }

    if (pathname === '/api/short-term/trend-highboards/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, config: loadTrendHighBoardConfig() });
    }

    if (pathname === '/api/short-term/trend-highboards/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const nextCfg = saveTrendHighBoardConfig(body || {});
      const auditRecorded = safeAppendAuditLog({
        action: 'short_term.save_trend_highboard_config',
        target: 'trend-highboard-config.local.json',
        summary: `更新非连板趋势高标筛选参数（20日≥${nextCfg.minGain20dPct}%、MA5乖离≤${nextCfg.maxMa5BiasPct}%）`,
      });
      return sendJson(res, 200, { ok: true, config: nextCfg, auditRecorded });
    }

    if (pathname === '/api/short-term/profit-effect' && req.method === 'GET') {
      const forceRefresh = parsedUrl.searchParams.get('refresh') === '1';
      return sendJson(res, 200, await fetchProfitEffectMatrix({ forceRefresh }));
    }

    // -----------------------------------------------------------------------
    // Bot 自主定时任务 & 盯盘主动预警中心 API
    // -----------------------------------------------------------------------
    if (pathname === '/api/bot/watch/state' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...getBotWatchFullState() });
    }

    if (pathname === '/api/bot/watch/settings' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const alertsStore = updateWatchSettings(body || {});
      return sendJson(res, 200, { ok: true, alertsStore, ...getBotWatchFullState() });
    }

    if (pathname === '/api/bot/watch/alerts' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.action === 'toggle') {
        toggleWatchAlert(body.id, body.enabled);
      } else if (body.action === 'delete') {
        deleteWatchAlert(body.id);
      } else {
        await upsertWatchAlert(body || {});
      }
      return sendJson(res, 200, { ok: true, ...getBotWatchFullState() });
    }

    if (pathname === '/api/bot/watch/alerts/evaluate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const resEval = await evaluateWatchAlertsNow({
        ignoreCooldown: Boolean(body?.ignoreCooldown),
        appendBotMessage: appendProactiveBotMessage,
        scanTechnicalRadar,
      });
      let newsEval = null;
      if (body?.includeNews === true) {
        newsEval = await evaluateNewsStreamPushNow({
          force: true,
          ignoreSeen: Boolean(body?.ignoreSeen),
          appendBotMessage: appendProactiveBotMessage,
        });
      }
      return sendJson(res, 200, {
        ...resEval,
        ...(newsEval ? { newsPushed: newsEval.pushed || [], newsFetchedCount: newsEval.fetchedCount || 0 } : {}),
        watchState: getBotWatchFullState(),
      });
    }

    if (pathname === '/api/bot/watch/news/poll' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const resNews = await evaluateNewsStreamPushNow({
        force: body?.force !== false,
        ignoreSeen: Boolean(body?.ignoreSeen),
        appendBotMessage: appendProactiveBotMessage,
      });
      return sendJson(res, 200, { ...resNews, watchState: getBotWatchFullState() });
    }

    if (pathname === '/api/bot/watch/schedules' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.action === 'toggle') {
        toggleBotSchedule(body.id, body.enabled);
      } else if (body.action === 'delete') {
        deleteBotSchedule(body.id);
      } else {
        upsertBotSchedule(body || {});
      }
      return sendJson(res, 200, { ok: true, ...getBotWatchFullState() });
    }

    if (pathname === '/api/bot/watch/schedules/run' && req.method === 'POST') {
      // 在读取请求体之前即冻结工作区上下文，杜绝异步读体期间切换工作区导致串写新空间
      const frozenSessionCtx = resolveWorkspaceContext();
      const body = await readJsonBody(req);
      const out = await runBotScheduledTask(body.id, {
        runBotChat: (msg, providerOverride, chatOpts = {}) =>
          runBotChat({
            message: msg,
            providerOverride,
            targetStream: 'alert',
            storagePath: chatOpts.storagePath,
            expectedWorkspaceId: chatOpts.expectedWorkspaceId,
            sessionCutoffMode: chatOpts.sessionCutoffMode,
            taskType: chatOpts.taskType,
            cutoff: chatOpts.cutoff,
            sessionSnapshotSummary: chatOpts.sessionSnapshotSummary,
            cutoffHypotheses: chatOpts.cutoffHypotheses,
          }),
        appendBotMessage: appendProactiveBotMessage,
        getMiniTickerSnapshot,
        workspaceId: frozenSessionCtx.workspaceId,
        marketPacketsDir: frozenSessionCtx.packetsDir,
        collectLiveEvidence: collectSessionLiveEvidence,
        summarizeWithAi: summarizeSessionFactsWithAi,
      });
      return sendJson(res, 200, { ...out, watchState: getBotWatchFullState(frozenSessionCtx.workspaceId) });
    }

    if (pathname === '/api/bot/watch/notifications/read' && req.method === 'POST') {
      const body = await readJsonBody(req);
      markNotificationsRead(body?.ids || null);
      return sendJson(res, 200, { ok: true, ...getBotWatchFullState() });
    }

    if (
      await handleWatchlistCoverageRoutes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody,
        sendJson,
        extractMergedReplaySignals,
        checkFeatureEntitlement,
      })
    ) {
      return;
    }

    if (pathname === '/api/watchlist' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        workspaceRoot: path.resolve(PATHS.projectRoot),
        ...loadWatchlistConfig(),
      });
    }

    if (pathname === '/api/watchlist' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const requestedWs = String(body?.workspaceRoot || req.headers?.['x-srw-workspace'] || '').trim();
      const activeWs = path.resolve(PATHS.projectRoot);
      if (requestedWs && path.resolve(requestedWs).toLowerCase() !== activeWs.toLowerCase()) {
        return sendJson(res, 409, {
          ok: false,
          code: 'WORKSPACE_MISMATCH',
          error: '当前窗口所属工作空间已切换，已阻止过期自选写入，请刷新页面后重试',
          activeWorkspaceRoot: activeWs,
          requestedWorkspaceRoot: requestedWs,
        });
      }
      const saved = body.reset ? resetWatchlistConfig({ empty: Boolean(body.empty) }) : saveWatchlistConfig(body || {});
      return sendJson(res, 200, { ok: true, workspaceRoot: activeWs, ...saved });
    }

    if (pathname === '/api/watchlist/add' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const requestedWs = String(body?.workspaceRoot || req.headers?.['x-srw-workspace'] || '').trim();
      const activeWs = path.resolve(PATHS.projectRoot);
      if (requestedWs && path.resolve(requestedWs).toLowerCase() !== activeWs.toLowerCase()) {
        return sendJson(res, 409, {
          ok: false,
          code: 'WORKSPACE_MISMATCH',
          error: '当前窗口所属工作空间已切换，已阻止过期自选写入，请刷新页面后重试',
          activeWorkspaceRoot: activeWs,
          requestedWorkspaceRoot: requestedWs,
        });
      }
      const saved = addWatchlistItem(body?.item || body, { prepend: body?.prepend !== false });
      return sendJson(res, 200, { ok: true, workspaceRoot: activeWs, ...saved });
    }

    if (pathname === '/api/watchlist/live' && req.method === 'GET') {
      const includeIntraday = parsedUrl.searchParams.get('intraday') !== '0';
      const replay = extractMergedReplaySignals(req, parsedUrl, null);
      const data = await fetchWatchlistLiveBoard({
        includeIntraday,
        replayActive: Boolean(replay.replayActive),
        asOfDate: replay.asOfDate || null,
        replayAsOfDate: replay.replayAsOfDate || null,
      });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/watchlist/detail' && req.method === 'GET') {
      const secid = parsedUrl.searchParams.get('secid') || '';
      const tf = parsedUrl.searchParams.get('tf') || 'day';
      const accountType = parsedUrl.searchParams.get('accountType') || 'real';
      const replay = extractMergedReplaySignals(req, parsedUrl, null);
      const detail = await fetchSecurityDetailChart(secid, tf, {
        replayActive: Boolean(replay.replayActive),
        asOfDate: replay.asOfDate || null,
        replayAsOfDate: replay.replayAsOfDate || null,
      });
      detail.trendlines = computeTrendlines(detail.klines || [], tf === 'week' ? 80 : 90);
      const tradeReplayActive = Boolean(
        replay.replayActive || detail.replayMode === true || detail.asOfDate || replay.asOfDate || replay.replayAsOfDate
      );
      const tradeCutoffDate = detail.asOfDate || replay.asOfDate || replay.replayAsOfDate || null;
      detail.tradeMarkers = getTradeMarkersForSymbol(detail.secid || secid || detail.code, accountType, {
        replayActive: tradeReplayActive,
        asOfDate: tradeCutoffDate,
      });
      const drw = getChartDrawings(detail.secid || secid, tf);
      detail.drawings = drw.drawings;
      detail.drawingAlerts = evaluateDrawingsOnKlines(detail.secid || secid, detail.name, drw.drawings, detail.klines || []);
      return sendJson(res, 200, detail);
    }

    // -----------------------------------------------------------------------
    // 技术流派引擎：阶段性情绪/股价高点预警 + 多流派一键支撑压力位 + 趋势线流派 + 10态情绪链 + 漂移审计
    // -----------------------------------------------------------------------
    if (pathname === '/api/technical/rules' && req.method === 'GET') {
      const ws = loadWorkspace();
      return sendJson(res, 200, {
        ok: true,
        metricCatalog: METRIC_CATALOG,
        ...loadAlertRules(),
        driftAudit: auditRuleCardDrift(ws),
      });
    }

    if (pathname === '/api/technical/rules' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const saved = body.reset
        ? resetAlertRules()
        : body.syncHashes
        ? syncRuleCardHashes(ws)
        : saveAlertRules(body.rules || []);
      const aud = safeAppendAuditLog({
        category: 'rule_change',
        action: body.reset ? 'technical.rules.reset' : body.syncHashes ? 'technical.rules.syncHashes' : 'technical.rules.save',
        summary: body.reset
          ? '重置技术预警规则为默认集'
          : body.syncHashes
          ? '同步规则库与方法论卡片哈希基线'
          : `更新技术预警规则库（共 ${(saved.rules || []).length} 条）`,
        targetIds: (saved.rules || []).map((r) => r.id || r.name).filter(Boolean),
      });
      return sendJson(res, 200, {
        ok: true,
        metricCatalog: METRIC_CATALOG,
        ...saved,
        driftAudit: auditRuleCardDrift(ws),
        auditRecorded: aud.ok,
        ...(aud.error ? { auditError: aud.error } : {}),
      });
    }

    if (pathname === '/api/technical/rules/batch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true });
      const current = loadAlertRules();
      const currentRules = Array.isArray(current.rules) ? current.rules : [];
      let nextRules = currentRules;
      let updatedCount = 0;

      if (Array.isArray(body?.rules)) {
        nextRules = body.rules;
        updatedCount = nextRules.length;
      } else if (Array.isArray(body?.patches)) {
        const patchById = new Map();
        for (const p of body.patches) {
          if (p && p.id) patchById.set(String(p.id), p);
        }
        nextRules = currentRules.map((rule) => {
          const patch = patchById.get(String(rule.id));
          if (!patch) return rule;
          updatedCount += 1;
          return {
            ...rule,
            ...(patch.enabled !== undefined ? { enabled: Boolean(patch.enabled) } : {}),
            ...(patch.threshold !== undefined ? { threshold: Number(patch.threshold) } : {}),
            ...(patch.operator !== undefined ? { operator: String(patch.operator) } : {}),
            ...(patch.severity !== undefined ? { severity: String(patch.severity) } : {}),
            ...(patch.signalRole !== undefined ? { signalRole: String(patch.signalRole) } : {}),
            ...(patch.name !== undefined ? { name: String(patch.name) } : {}),
            ...(patch.actionAdvice !== undefined ? { actionAdvice: String(patch.actionAdvice) } : {}),
          };
        });
      }

      const saved = saveAlertRules(nextRules);
      clearTechnicalRadarCache?.();
      const aud = safeAppendAuditLog({
        category: 'rule_change',
        action: 'technical.rules.batch',
        summary: `批量更新技术预警规则（变更 ${updatedCount} 条，共 ${(saved.rules || []).length} 条）`,
        targetIds: Array.isArray(body?.patches)
          ? body.patches.map((p) => p?.id).filter(Boolean)
          : (saved.rules || []).map((r) => r.id || r.name).filter(Boolean),
      });
      const driftAudit = auditRuleCardDrift(ws);
      let radar = null;
      if (body?.rescan !== false) {
        try {
          radar = await scanTechnicalRadar();
          if (radar && typeof radar === 'object') radar.driftAudit = driftAudit;
        } catch {
          radar = null;
        }
      }
      if (getEventBusStats().clientCount > 0) {
        emitPipelineUpdate(buildPipelineSummarySnapshot());
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          metricCatalog: METRIC_CATALOG,
          ...saved,
          driftAudit,
          ...(radar ? { radar } : {}),
          updatedCount,
          auditRecorded: aud.ok,
          ...(aud.error ? { auditError: aud.error } : {}),
        },
        req
      );
    }

    if (pathname === '/api/technical/sentiment-chain' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadSentimentChain() });
    }

    if (pathname === '/api/technical/radar' && req.method === 'GET') {
      const data = await scanTechnicalRadar();
      const ws = loadWorkspace();
      data.driftAudit = auditRuleCardDrift(ws);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/technical/analyze' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || parsedUrl.searchParams.get('secid') || '';
      const tf = parsedUrl.searchParams.get('tf') || 'day';
      const accountType = parsedUrl.searchParams.get('accountType') || 'real';
      const data = await analyzeSecurityTechnicals(q, tf);
      const techReplay = extractMergedReplaySignals(req, parsedUrl, null);
      data.tradeMarkers = getTradeMarkersForSymbol(data.target?.secid || data.target?.code || q, accountType, {
        replayActive: Boolean(techReplay.replayActive),
        asOfDate: techReplay.asOfDate || techReplay.replayAsOfDate || null,
      });
      const drw = getChartDrawings(data.target?.secid || q, tf);
      data.drawings = drw.drawings;
      data.drawingAlerts = evaluateDrawingsOnKlines(data.target?.secid || q, data.target?.name || q, drw.drawings, data.klines || []);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/technical/extract-from-cards' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const result = await extractRulesFromMethodologyCards({
        workspace: ws,
        cardIds: body.cardIds || [],
        useAi: Boolean(body.useAi),
        providerOverride: body.provider,
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/ai/judgment/prompt' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const capturedWorkspaceRoot = PATHS.projectRoot;
      const workspaceGuard = getMemoryWorkspaceGuard();
      const assertPromptWorkspace = () => {
        if (PATHS.projectRoot !== capturedWorkspaceRoot || !isMemoryGuardActive(workspaceGuard)) {
          throw Object.assign(new Error('生成提示词期间工作区已切换'), {statusCode:409, code:'WORKSPACE_CHANGED'});
        }
      };
      const intelReplay = {...resolveIntelReplayOptions(req, parsedUrl, body), workspaceRoot:capturedWorkspaceRoot};
      const queryStr = String(body.meta?.stockCode || body.meta?.targetHint || '').trim();
      const researchPacket = await resolveJudgmentResearchPacket(body.researchPacket, queryStr, body.enableWebResearch !== false, intelReplay);
      assertPromptWorkspace();
      const memCtx = await compileAgentMemoryContext({
        agent: 'judgment',
        query: [queryStr, String(body.sourceText || '').slice(0, 300)].filter(Boolean).join(' '),
        charBudget: 1000,
        workspace: ws,
        workspaceGuard,
        ...intelReplay,
      }).catch(require('./memory/index.cjs').handleMemoryFailure);
      assertPromptWorkspace();
      const { systemPrompt, userPrompt, kbContextMeta, evidenceScope } = buildJudgmentPrompt(ws, body.sourceText || '', body.meta || {}, researchPacket, null, memCtx, intelReplay);
      const effectivePromptPacket = evidenceScope?.replayActive
        ? (evidenceScope?.asOfDate ? filterResearchPacketAsOf(researchPacket, evidenceScope.asOfDate) : null)
        : researchPacket;
      const promptCtx = registerJudgmentPromptContext({
        workspaceRoot: capturedWorkspaceRoot,
        evidenceScope,
        replayActive: evidenceScope?.replayActive,
        asOfDate: evidenceScope?.asOfDate,
        researchPacket: effectivePromptPacket,
      });
      return sendJson(res, 200, {
        ok: true,
        systemPrompt,
        userPrompt,
        combinedPrompt: `${systemPrompt}\n\n---\n\n${userPrompt}`,
        researchPacket: effectivePromptPacket,
        promptContextId: promptCtx.promptContextId,
        promptEvidenceVersion: promptCtx.evidenceVersion,
        ...(kbContextMeta ? { kbContext: kbContextMeta } : {}),
      });
    }

    if (pathname === '/api/ai/judgment/parse-json' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace();
      const intelReplay = resolveIntelReplayOptions(req, parsedUrl, body);
      const sanitized = parseManualJudgmentJsonDraft(
        body.rawText || '',
        ws,
        body.meta || {},
        body.researchPacket || null,
        intelReplay,
        body.sourceText || '',
        {
          promptContextId: body.promptContextId || null,
          workspaceRoot: PATHS.projectRoot,
        }
      );
      return sendJson(res, 200, { ok: true, ...sanitized });
    }

    if (pathname === '/api/ai/judgment/validate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const intelReplay = resolveIntelReplayOptions(req, parsedUrl, body, {strictRequest:true});
      const precheck = runFourDimPrecheck(body.form || {}, {
        ...intelReplay,
        depthTier: body.depthTier || body.form?.depthTier,
        analysisBrief: body.analysisBrief || null,
        researchPacket: body.researchPacket ?? body.form?.researchPacket ?? null,
        evidenceVersion: body.evidenceVersion ?? body.form?.evidenceVersion ?? null,
        evidencePacketId: body.evidencePacketId ?? body.form?.evidencePacketId ?? null,
        evidenceRef: body.evidenceRef ?? body.form?.evidenceRef ?? null,
        researchPacketRef: body.researchPacketRef ?? body.form?.researchPacketRef ?? null,
        sourceJobId: body.sourceJobId ?? body.form?.sourceJobId ?? null,
        workspaceRoot: PATHS.projectRoot,
        today: body.today || body.form?.today,
        marketContext: body.marketContext || body.form?.marketContext || null,
        etfContext: body.etfContext || body.form?.etfContext || null,
        reviewDate: body.reviewDate || body.form?.reviewDate,
        isEtfTarget: body.isEtfTarget ?? body.form?.isEtfTarget,
      });
      const hasEvidenceConflict = Boolean(
        precheck.reconcile?.evidenceWorkspaceMismatch || precheck.reconcile?.evidenceRefConflict
      );
      const evidenceErrorCode =
        precheck.reconcile?.evidenceErrorCode ||
        (precheck.reconcile?.evidenceWorkspaceMismatch
          ? 'WORKSPACE_MISMATCH'
          : precheck.reconcile?.evidenceRefConflict
          ? 'EVIDENCE_REF_MISMATCH'
          : null);
      return sendJson(res, 200, {
        ok: true,
        structureAudit: precheck,
        fourDimPrecheck: precheck,
        precheckTicket: precheck.ticket?.ok ? precheck.ticket : null,
        ...(hasEvidenceConflict
          ? {
              code: evidenceErrorCode,
              evidenceConflict: true,
              evidenceErrorCode,
            }
          : {}),
      });
    }

    if (pathname === '/api/ai/judgment/tearsheet' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const out = renderTearSheetHtml({
        form: body.form || {},
        analysisBrief: body.analysisBrief || null,
        researchPacket: body.researchPacket || null,
        depthTier: body.depthTier || body.form?.depthTier || 'tear_sheet',
      });
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/ai/judgment/start' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOptions = resolveIntelReplayOptions(req, parsedUrl, body);
      const text = String(body.sourceText || '').trim();
      const targetHint = String(body.meta?.targetHint || '').trim();
      const stockCode = String(body.meta?.stockCode || '').trim();
      if (text.length < 15 && !targetHint && !stockCode) {
        return sendJson(res, 400, { error: '请输入标的名称或代码（支持 A股/美股/港股）以联网搜集资料，或上传/粘贴至少 15 字材料。' });
      }
      const roleProviders = body.roleProviders ?? null;
      let allowDegradedDraft = false;
      try {
        allowDegradedDraft = parseStrictAllowDegradedDraft(body.allowDegradedDraft, { throwOnInvalid: true });
      } catch (err) {
        return sendJson(res, Number.isInteger(err?.statusCode) ? err.statusCode : 400, {
          ok: false,
          code: err?.code || 'INVALID_ALLOW_DEGRADED_DRAFT',
          error: err?.message || 'allowDegradedDraft 必须为布尔值 true 或 false（INVALID_ALLOW_DEGRADED_DRAFT）',
        });
      }
      if (roleProviders !== null) {
        try {
          resolveCommitteeRoleProviders(roleProviders, body.provider);
        } catch (err) {
          return sendJson(res, Number.isInteger(err?.statusCode) ? err.statusCode : 400, {
            ok: false,
            code: err?.code || 'INVALID_ROLE_PROVIDER',
            error: err?.message || '投委会角色模型配置非法（仅支持 bull / bear / chief）',
            ...(err?.invalidRoles ? { invalidRoles: err.invalidRoles } : {}),
            ...(err?.allowedRoles ? { allowedRoles: err.allowedRoles } : {}),
          });
        }
      }
      const label = targetHint || stockCode || body.meta?.sourceName || '目标标的';
      const enableWebResearch = body.enableWebResearch !== false;
      const debateMode = Boolean(body.debateMode);
      const collectLive = enableWebResearch && !replayOptions.replayActive;
      const modeLabel = debateMode ? '投委会对抗' : collectLive ? '联网' : '';
      const pinnedWorkspaceRoot = PATHS.projectRoot;
      const pinnedEvidenceStorePath = resolveEvidencePacketStorePath(pinnedWorkspaceRoot);
      const pinnedWs = loadWorkspace();
      const job = startJob({
        kind: 'judgment_draft',
        title: `标的研判${replayOptions.replayActive ? '回放' : ''}${modeLabel}分析：${label}`,
        meta: {
          workspaceRoot: pinnedWorkspaceRoot,
          evidenceStorePath: pinnedEvidenceStorePath,
          targetHint: label,
          stockCode,
          enableWebResearch: collectLive,
          ...(replayOptions.replayActive && replayOptions),
          debateMode,
          provider: body.provider || '',
          ...(roleProviders ? { roleProviders } : {}),
          ...(allowDegradedDraft ? { allowDegradedDraft: true } : {}),
        },
        runner: async () => {
          return runAiJudgmentDraft({
            workspace: pinnedWs,
            workspaceRoot: pinnedWorkspaceRoot,
            evidenceStorePath: pinnedEvidenceStorePath,
            sourceText: text,
            meta: body.meta || {},
            researchPacket: body.researchPacket || null,
            replayOptions,
            enableWebResearch,
            debateMode,
            providerOverride: body.provider,
            roleProviders,
            allowDegradedDraft,
          });
        },
      });
      return sendJson(res, 200, { ok: true, job });
    }

    // -----------------------------------------------------------------------
    // P0-1 / P0-2：盘前预检收件箱 + 研判 T+N 自动追踪 + 否决观察池 + 交易所重点监管名单
    // -----------------------------------------------------------------------
    if (pathname === '/api/preflight' && req.method === 'GET') {
      const context = pinAnchorWorkspace();
      const ws = loadWorkspace({ readOnly: true, context });
      const drift = auditRuleCardDrift(ws);
      let tradeQuick = null;
      try {
        tradeQuick = await computeTradeLedgerAnalytics(ws, { withMarketData: true });
      } catch (err) {
        const msg = err?.message || '持仓实时行情核验失败';
        tradeQuick = {
          holdingStopAlerts: [],
          holdingStopUnverified: [
            {
              code: 'ALL',
              name: '全部持仓止损',
              detail: `持仓止损校验异常（${msg}），请进入交易账本手动核验现价与止损位。`,
            },
          ],
          stopLossCoverage: {
            withMarketData: true,
            openHoldingsCount: 0,
            trackedStopCount: 0,
            verifiedCount: 0,
            unverifiedCount: 1,
            triggeredCount: 0,
            quoteAsOf: null,
            status: 'unverified',
            error: msg,
          },
        };
      }
      const report = buildPreflightReport(ws, {
        context,
        driftedRules: drift.driftedRules,
        holdingStopAlerts: tradeQuick.holdingStopAlerts || [],
        holdingStopUnverified: tradeQuick.holdingStopUnverified || [],
        stopLossCoverage: tradeQuick.stopLossCoverage || null,
      });
      const chain = loadSentimentChain();
      report.latestSentimentNode = chain.history.length ? chain.history[chain.history.length - 1] : null;
      try {
        const latestSummary = ws.ledger?.latestDailySummary || null;
        const latestReview =
          (ws.ledger?.dailyReviews || []).find((d) => d.date === latestSummary?.date) ||
          ws.ledger?.dailyReviews?.[0] ||
          null;
        const latestDate = latestSummary?.date || latestReview?.date || '';
        if (latestDate) {
          const latestSidecar = readDailyReviewSidecar(latestDate, { packetsDir: PATHS.packetsDir });
          if (latestSidecar?.nextDaySop) {
            report.latestNextDaySop = {
              date: latestDate,
              headline: latestReview?.title || latestSummary?.title || '',
              ...latestSidecar.nextDaySop,
            };
          } else if (latestSummary?.nextAnchors?.length) {
            report.latestNextDaySop = {
              date: latestDate,
              headline: latestSummary.title || '',
              timeline: latestSummary.nextAnchors.slice(0, 4).map((anc, i) => ({
                window: `锚点 ${i + 1}`,
                check: anc,
              })),
              summary: '当前最新复盘尚无结构化 Sidecar，已自动提取第十节次日跟踪锚。',
            };
          }
        }
      } catch {
        // non-fatal SOP attach
      }
      return sendJson(res, 200, report);
    }

    if (pathname === '/api/judgments/tracker' && req.method === 'GET') {
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const ws = loadWorkspace();
      const data = await trackJudgmentsAndVetos(ws, force);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/veto-ledger' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadVetoLedger() });
    }

    if (pathname === '/api/veto-ledger' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body.action === 'delete' && body.id) {
        return sendJson(res, 200, { ok: true, ...deleteVetoEntry(body.id) });
      }
      const item = addVetoEntry(body || {});
      return sendJson(res, 200, { ok: true, item });
    }

    if (pathname === '/api/regulatory-watchlist' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadRegulatoryWatchlist() });
    }

    if (pathname === '/api/regulatory-watchlist' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const saved = saveRegulatoryWatchlist(body.items || []);
      const aud = safeAppendAuditLog({
        category: 'rule_change',
        action: 'regulatory.watchlist.save',
        summary: `更新卡片174监管红线监控名单（共 ${(saved.items || []).length} 只）`,
        targetIds: (saved.items || []).map((x) => x.code || x.name).filter(Boolean),
      });
      return sendJson(res, 200, { ok: true, ...saved, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    // -----------------------------------------------------------------------
    // P1-1：实盘 / 模拟交易账本与交割单归因中心（含 CSV/AI截图导入 & B/S点位）
    // -----------------------------------------------------------------------
    if (pathname === '/api/trades/analytics' && req.method === 'GET') {
      assertLedgerWorkspace(req);
      const force = parsedUrl.searchParams.get('refresh') === '1';
      const accountFilter = parsedUrl.searchParams.get('accountType') || 'all';
      const ws = loadWorkspace();
      const data = await computeTradeLedgerAnalytics(ws, { withMarketData: true, forceRefresh: force, accountFilter,
        excursionTradeId: parsedUrl.searchParams.get('excursionTradeId') || null });
      assertLedgerWorkspace(req);
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/trades/markers' && req.method === 'GET') {
      assertLedgerWorkspace(req);
      const q = parsedUrl.searchParams.get('secid') || parsedUrl.searchParams.get('code') || '';
      const accountType = parsedUrl.searchParams.get('accountType') || 'real';
      const replay = extractMergedReplaySignals(req, parsedUrl, null);
      return sendJson(res, 200, {
        ok: true,
        ...getTradeMarkersForSymbol(q, accountType, {
          replayActive: Boolean(replay.replayActive),
          asOfDate: replay.asOfDate || replay.replayAsOfDate || null,
        }),
      });
    }

    if (pathname === '/api/trades' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assertLedgerWorkspace(req);
      if (body.action === 'delete' && body.id) {
        const delRes = deleteTrade(body.id);
        const aud = safeAppendAuditLog({
          category: 'trade_import',
          action: 'trades.delete',
          summary: `删除交易记录 ${body.id}`,
          targetIds: [body.id],
        });
        return sendJson(res, 200, { ok: true, ...delRes, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
      }
      if (body.action === 'update' && body.id) {
        const updated = updateTrade(body.id, body.patch || {});
        const aud = safeAppendAuditLog({
          category: 'trade_import',
          action: 'trades.update',
          summary: `更新交易记录 ${body.id}`,
          targetIds: [body.id],
        });
        return sendJson(res, 200, { ok: true, trade: updated, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
      }
      if (body.action === 'settings') {
        const saved = updateTradeSettings(body.settings || {});
        const aud = safeAppendAuditLog({
          category: 'trade_import',
          action: 'trades.settings',
          summary: '更新交易账本风控资金配置',
        });
        return sendJson(res, 200, { ok: true, settings: saved, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
      }
      const entries = Array.isArray(body.trades) ? body.trades : [body.trade || body];
      const resAdd = addTrades(entries);
      const allTradeIds = (resAdd.added || []).map((tr) => `${tr.id}${tr.code ? `:${tr.code}` : ''}`).filter(Boolean);
      const aud = safeAppendAuditLog({
        category: 'trade_import',
        action: 'trades.add',
        summary: `新增/导入 ${resAdd.added.length} 笔，跳过重复 ${resAdd.duplicates} 笔，待确认 ${resAdd.unconfirmed} 笔（总计 ${resAdd.total} 笔）`,
        targetIds: allTradeIds,
        meta: { addedCount: (resAdd.added || []).length, totalCount: resAdd.total },
      });
      return sendJson(res, 200, { ok: true, ...resAdd, auditRecorded: aud.ok, ...(aud.error ? { auditError: aud.error } : {}) });
    }

    if (pathname === '/api/trades/parse-csv' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assertLedgerWorkspace(req);
      const parsed = parseBrokerCsvText(body.csvText || '', { accountType: body.accountType === 'sim' ? 'sim' : 'real', brokerAccount: String(body.brokerAccount || '').trim() });
      return sendJson(res, 200, { ok: true, ...parsed });
    }

    if (pathname === '/api/trades/parse-ai' && req.method === 'POST') {
      const body = await readJsonBody(req);
      assertLedgerWorkspace(req);
      const parsed = await parseTradesWithAi({
        text: body.text || '',
        imageBase64: body.imageBase64 || '',
        imageMimeType: body.imageMimeType || 'image/png',
        providerOverride: body.provider,
      });
      assertLedgerWorkspace(req);
      return sendJson(res, 200, parsed);
    }

    // -----------------------------------------------------------------------
    // 模块一：可插拔数据源架构（4 通道适配 + Webhook 被动推流 + 五档/L2 盘口）
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/data-sources')) {
      if (!isTrustedLocalRequest(req)) {
        return sendJson(res, 403, { error: '数据源配置接口仅允许本机受信任前端访问' }, req);
      }
    }

    if (pathname === '/api/data-sources' && req.method === 'GET') {
      const listenPort = getActiveListenPort();
      const safe = getSafeDataSourceConfig(listenPort);
      return sendJson(
        res,
        200,
        {
          ok: true,
          ...safe,
          ingestedCount: listIngestedFeeds(200).length,
          contracts: getAdapterContracts(listenPort),
        },
        req
      );
    }

    if (pathname === '/api/data-sources' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (isCustomDataSourcePayload(body)) {
        const denied = checkFeatureEntitlement('scheduler_webhooks');
        if (denied) return sendJson(res, 402, denied, req);
      }
      const listenPort = getActiveListenPort();
      const saved = saveDataSourceConfig(body || {}, listenPort);
      clearRouterCaches();
      return sendJson(
        res,
        200,
        {
          ok: true,
          ...saved,
          ingestedCount: listIngestedFeeds(200).length,
          contracts: getAdapterContracts(listenPort),
        },
        req
      );
    }

    if (pathname === '/api/data-sources/test' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await testChannelConnection(body.channel, body.draft || null);
      return sendJson(res, 200, result, req);
    }

    if (pathname === '/api/data-sources/webhook-token') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: '禁止通过 GET 读取完整 Token，请在本机配置弹窗通过受信任 POST 确认操作获取' }, req);
      }
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'reveal-token') {
        return sendJson(res, 403, { error: '缺少本机配置确认头 X-SRW-Local-Confirm: reveal-token' }, req);
      }
      return sendJson(
        res,
        200,
        {
          ok: true,
          webhookUrl: `http://127.0.0.1:${getActiveListenPort()}/api/feeds/ingest`,
          token: getWebhookTokenRaw(),
        },
        req
      );
    }

    if (pathname === '/api/short-term/chips' && req.method === 'GET') {
      const secid = (parsedUrl.searchParams.get('secid') || '').trim();
      if (!secid) return sendJson(res, 400, { error: '请提供 secid 参数' });
      return sendJson(res, 200, await fetchShortTermChips(secid));
    }

    if (pathname === '/api/feeds/ingest' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (body && body.format === 'srw_xueqiu_clip_v1' && isPersonalXueqiuAllowed()) {
        const clipRes = importXueqiuClipPayload(body, { route: body.route || 'cognition' });
        return sendJson(res, 200, { ok: true, accepted: clipRes.importedPosts + clipRes.importedQuotes + clipRes.importedCubes + clipRes.importedWatchlist, xueqiu: clipRes });
      }
      const result = ingestWebhookFeeds(body, {
        reqHeaders: req.headers,
        allowLegacyHeader: !isValidBearerFeed,
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/feeds/ingest-test' && req.method === 'POST') {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const result = ingestWebhookFeeds(
        {
          title: '【Webhook 联通自测】短线自定义电报推流已打通',
          content: `来自本地测试按钮的实时推送（${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}）。外部付费电报或自建脚本按标准契约 POST /api/feeds/ingest 即可毫秒级直达短线信息流。`,
          source: 'Webhook自测电报',
          channel: 'webhook',
          important: true,
        },
        { bypassAuth: true }
      );
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/feeds/ingested' && req.method === 'GET') {
      const limit = Number(parsedUrl.searchParams.get('limit') || 50);
      return sendJson(res, 200, { ok: true, items: listIngestedFeeds(limit) });
    }

    if (pathname === '/api/feeds/ingested/clear' && req.method === 'POST') {
      return sendJson(res, 200, clearIngestedFeeds());
    }

    if (pathname === '/api/market/orderbook' && req.method === 'GET') {
      const secid = (parsedUrl.searchParams.get('secid') || '').trim();
      if (!secid) return sendJson(res, 400, { error: '请提供 secid 参数，例如 0.300308' });
      const ob = await fetchStockOrderBookAndTicks(secid);
      return sendJson(res, 200, ob);
    }

    // -----------------------------------------------------------------------
    // P2-3：K 线自定义交互画线持久化与预警
    // -----------------------------------------------------------------------
    if (pathname === '/api/chart/drawings' && req.method === 'GET') {
      const secid = parsedUrl.searchParams.get('secid') || '';
      const tf = parsedUrl.searchParams.get('tf') || 'day';
      return sendJson(res, 200, getChartDrawings(secid, tf));
    }

    if (pathname === '/api/chart/drawings' && req.method === 'POST') {
      const body = await readJsonBody(req);
      try {
        const saved = saveChartDrawings(
          body.secid,
          body.timeframe || 'day',
          body.drawings || [],
          body.baseVersion !== undefined ? Number(body.baseVersion) : undefined
        );
        return sendJson(res, 200, saved);
      } catch (err) {
        return sendJson(res, err?.statusCode || 400, { ok: false, error: err?.message || String(err) });
      }
    }

    // -----------------------------------------------------------------------
    // P1-3：盘中定时巡检 + 离屏多通道告警推送（飞书/企微/钉钉/Bark）+ 盘后自动快照
    // -----------------------------------------------------------------------
    if (pathname === '/api/scheduler/status' && req.method === 'GET') {
      return sendJson(res, 200, getSchedulerStatus());
    }

    if (pathname === '/api/scheduler/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const saved = saveSchedulerConfig(body || {});
      return sendJson(res, 200, { ok: true, config: saved });
    }

    if (pathname === '/api/scheduler/test-webhook' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const channel = body.channel || null;
      const results = await dispatchWebhookMessage(
        '【二级投研·三库工作台】告警推送连通性测试',
        `测试时间：${new Date().toLocaleString('zh-CN')}\n若你收到此消息，说明工作台盘中技术高点/趋势线破位/盘后快照推送已成功打通！`,
        channel,
        { allowDisabled: Boolean(channel) }
      );
      return sendJson(res, 200, { ok: results.some((r) => r.ok), results });
    }

    if (pathname === '/api/scheduler/run-scan' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('scheduler_webhooks');
      if (denied) return sendJson(res, 402, denied, req);
      const result = await runIntradayScan('manual');
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/scheduler/run-postmarket' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('scheduler_webhooks');
      if (denied) return sendJson(res, 402, denied, req);
      const result = await runPostMarketCapture('manual');
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/scheduler/run-global-sync' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req);
      const market = String(body?.market || 'ALL').trim().toUpperCase();
      const lookbackDays = body?.lookbackDays ? Number(body.lookbackDays) : 14;
      const job = startJob({
        kind: 'global_market_sync',
        title: `港美成分股增量同步 (${market})`,
        meta: { market, lookbackDays },
        runner: async (ctx) => {
          ctx?.setProgress?.(10, `正在执行 ${market} 成分股近 ${lookbackDays} 日增量同步...`);
          const result = await runGlobalMarketConstituentSync(market, 'manual', { lookbackDays });
          ctx?.setProgress?.(100, result?.ok ? '港美成分股增量同步完成' : '港美成分股增量同步部分完成');
          return result;
        },
      });
      return sendJson(res, 202, { ok: true, job, market, lookbackDays });
    }

    if (pathname === '/api/scheduler/run-delayed-backfill' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('scheduler_webhooks');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req);
      const result = await runDelayedBackfill('manual', {
        date: body?.date || null,
        stage: body?.stage || 'all',
        lookbackPackets: body?.lookbackPackets || 3,
      });
      return sendJson(res, 200, result);
    }

    if (pathname === '/api/delayed-backfill/proposals' && req.method === 'GET') {
      return sendJson(res, 200, getDelayedBackfillOverview());
    }

    if (pathname === '/api/delayed-backfill/proposals/resolve' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const updated = resolveBackfillProposal(body?.proposalId, body?.action || 'acknowledged', body?.note || '');
      return sendJson(res, 200, { ok: true, proposal: updated });
    }

    if (pathname === '/api/scheduler/run-anchor-scan' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('scheduler_webhooks');
      if (denied) return sendJson(res, 402, denied, req);
      const context = pinAnchorWorkspace();
      const body = await readJsonBody(req);
      const result = await runPostMarketAnchorScan('manual', {
        context,
        maxPerDay: body?.maxPerDay,
        providerOverride: body?.provider,
      });
      return sendJson(res, 200, result);
    }

    // -----------------------------------------------------------------------
    // 模块 E：统一四类观察锚到期核验与人工拍板审批闭环（绝不静默写盘）
    // -----------------------------------------------------------------------
    if ((pathname === '/api/anchors/overview' || pathname === '/api/anchors/scan') && req.method === 'GET') {
      const asOfDate = parsedUrl.searchParams.get('asOfDate') || null;
      return sendJson(res, 200, getAnchorsOverview(null, { asOfDate }), req);
    }

    if (pathname === '/api/anchors/verify' && req.method === 'POST') {
      const context = pinAnchorWorkspace();
      const body = await readJsonBody(req);
      const out = await runAnchorAiVerification(body.anchorId, {
        context,
        providerOverride: body.provider,
        asOfDate: body.asOfDate,
        publicQuery: body.publicQuery,
        sourceUrl: body.sourceUrl,
      });
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/anchors/verify-batch' && req.method === 'POST') {
      const context = pinAnchorWorkspace();
      const body = await readJsonBody(req);
      const out = await runBatchAnchorAiVerification({
        context,
        anchorIds: body.anchorIds || null,
        maxCount: body.maxCount || 5,
        providerOverride: body.provider,
        asOfDate: body.asOfDate,
      });
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/anchors/defer' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, deferAnchor(body.anchorId, { deferredUntil: body.deferredUntil, note: body.note }), req);
    }

    if (pathname === '/api/anchors/reopen' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, reopenAnchor(body.anchorId), req);
    }

    if (pathname === '/api/anchors/proposals/build-batch' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        buildCommitBatchPayloadForProposal(body.proposalId, {
          operations: body.operations,
          verdict: body.verdict,
          date: body.date,
          manualEvidence: body.manualEvidence,
        }),
        req
      );
    }

    if (pathname === '/api/anchors/proposals/commit' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        markProposalCommitted(body.proposalId, {
          backupId: body.backupId,
        }),
        req
      );
    }

    if (pathname === '/api/anchors/proposals/resolve' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        rejectOrDeferProposal(body.proposalId, {
          action: body.action,
          deferredUntil: body.deferredUntil,
          note: body.note,
          humanConfirmed: body.humanConfirmed,
          verdict: body.verdict,
          manualEvidence: body.manualEvidence,
        }),
        req
      );
    }

    if (
      (pathname === '/api/anchors/proposals/import-periodic' || pathname === '/api/periodic-review/push-proposals') &&
      req.method === 'POST'
    ) {
      const context = pinAnchorWorkspace();
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        importPeriodicProposalsToInbox(body.proposals || [], {
          context,
          periodLabel: body.periodLabel,
          startDate: body.startDate,
          endDate: body.endDate,
        }),
        req
      );
    }

    // -----------------------------------------------------------------------
    // P2-2：周度 / 月度聚合复盘 + AI 深度反思 + 独立 HTML 导出
    // -----------------------------------------------------------------------
    if (pathname === '/api/periodic-review/summary' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true });
      const summary = await buildPeriodicSummary(ws, body || {});
      return sendJson(res, 200, summary);
    }

    if (pathname === '/api/periodic-review/ai' && req.method === 'POST') {
      const context = pinAnchorWorkspace();
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true, context });
      const summary = body.summary || (await buildPeriodicSummary(ws, body || {}));
      const aiRes = await runPeriodicAiSynthesis(ws, summary, body.provider, { context, pushToAnchorInbox: body.pushToAnchorInbox === true });
      return sendJson(res, 200, { ...aiRes, summary });
    }

    if (pathname === '/api/periodic-review/html' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true });
      const summary = body.summary || (await buildPeriodicSummary(ws, body || {}));
      const html = renderPeriodicReviewHtml(summary, body.aiReport || null, { theme: body.theme || 'light' });
      const saved = body.saveToDisk ? savePeriodicHtmlToDisk(summary, html) : null;
      return sendJson(res, 200, {
        ok: true,
        html,
        fileName: `${summary.startDate}_至_${summary.endDate}_${summary.periodLabel}.html`,
        saved,
      });
    }

    // -----------------------------------------------------------------------
    // 每日复盘可视化研报 HTML 生成、下载与本地保存（支持已入库复盘 & 未落库草稿）
    // -----------------------------------------------------------------------
    const resolveDailyReviewRenderExtras = (tradeDate, explicit = {}) => {
      const safeDate = String(tradeDate || '').trim();
      let structuredSidecar = explicit.structuredSidecar;
      if (structuredSidecar === undefined && safeDate) {
        try {
          structuredSidecar = readDailyReviewSidecar(safeDate, { packetsDir: PATHS.packetsDir }) || undefined;
        } catch {
          structuredSidecar = undefined;
        }
      }
      const cachedBottom =
        (safeDate && global.__srwRecentBottomDiagByDate?.get(safeDate)) ||
        global.__srwRecentBottomDiagByDate?.get('latest') ||
        null;
      const bottomDiagnostics =
        explicit.bottomDiagnostics ||
        structuredSidecar?.bottomDiagnostics ||
        (cachedBottom && (!safeDate || !cachedBottom.asOfDate || cachedBottom.asOfDate === safeDate) ? cachedBottom : null) ||
        null;
      const threeChannelScan =
        explicit.threeChannelScan ||
        structuredSidecar?.threeChannelScan ||
        explicit.packet?.reviewRoleSummary?.chainDivergence ||
        null;
      return {
        ...(structuredSidecar !== undefined ? { structuredSidecar } : {}),
        bottomDiagnostics,
        threeChannelScan,
        packetsDir: PATHS.packetsDir,
      };
    };

    const resolveRequestedDailyHtmlThemes = (rawTheme, rawUiTheme) => {
      const uiTheme = String(rawUiTheme || '').trim().toLowerCase();
      const validUiTheme = ['paper_light', 'tv_light', 'tv_dark', 'midnight_dark'].includes(uiTheme)
        ? uiTheme
        : undefined;
      const theme =
        rawTheme === 'dark' || validUiTheme === 'tv_dark' || validUiTheme === 'midnight_dark'
          ? 'dark'
          : 'light';
      return { theme, ...(validUiTheme ? { uiTheme: validUiTheme } : {}) };
    };

    if (pathname === '/api/daily-review/html' && req.method === 'GET') {
      const id = parsedUrl.searchParams.get('id') || '';
      const dateParam = parsedUrl.searchParams.get('date') || '';
      const embedded = parsedUrl.searchParams.get('embedded') === '1';
      const download = parsedUrl.searchParams.get('download') === '1';
      const themeOpts = resolveRequestedDailyHtmlThemes(
        parsedUrl.searchParams.get('theme'),
        parsedUrl.searchParams.get('uiTheme')
      );
      const ws = loadWorkspace({ readOnly: true });
      const entry =
        ws.ledger.dailyReviews.find((d) => d.id === id) ||
        ws.ledger.dailyReviews.find((d) => d.date === dateParam) ||
        ws.ledger.dailyReviews[0];
      if (!entry) return sendJson(res, 404, { error: '未找到对应的每日复盘记录' });

      const extras = resolveDailyReviewRenderExtras(entry.date, {
        structuredSidecar: entry.structuredSidecar !== undefined ? entry.structuredSidecar : undefined,
      });
      const html = renderArchivedDailyReviewHtml(entry, ws, {
        embedded,
        ...themeOpts,
        ...extras,
      });
      const headers = {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      };
      if (download) {
        const fname = `${entry.date}_A股复盘研报.html`;
        headers['Content-Disposition'] = `attachment; filename="${entry.date}_daily_review.html"; filename*=UTF-8''${encodeURIComponent(fname)}`;
      }
      res.writeHead(200, headers);
      res.end(html);
      return;
    }

    if (pathname === '/api/daily-review/html-draft' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true });
      const d = body.form?.date || body.packet?.actualTradeDate || 'draft';
      const extras = resolveDailyReviewRenderExtras(d, {
        structuredSidecar:
          body.structuredSidecar !== undefined
            ? body.structuredSidecar
            : body.form?.structuredSidecar !== undefined
            ? body.form.structuredSidecar
            : undefined,
        bottomDiagnostics: body.bottomDiagnostics || body.form?.bottomDiagnostics || null,
        threeChannelScan: body.threeChannelScan || body.form?.threeChannelScan || null,
        packet: body.packet || null,
      });
      const draftThemeOpts = resolveRequestedDailyHtmlThemes(
        body.theme || parsedUrl.searchParams.get('theme'),
        body.uiTheme || parsedUrl.searchParams.get('uiTheme')
      );
      const html = renderDraftDailyReviewHtml(body.form || {}, body.packet || null, ws, {
        embedded: Boolean(body.embedded),
        ...draftThemeOpts,
        ...extras,
      });
      return sendJson(res, 200, {
        ok: true,
        html,
        fileName: `${d}_A股复盘研报_草稿.html`,
      });
    }

    if (pathname === '/api/daily-review/save-html' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const ws = loadWorkspace({ readOnly: true });
      let html = '';
      let dateStr = '';
      let suffix = '';

      const saveThemeOpts = resolveRequestedDailyHtmlThemes(
        body.theme || parsedUrl.searchParams.get('theme'),
        body.uiTheme || parsedUrl.searchParams.get('uiTheme')
      );

      if (body.id || body.date) {
        const entry =
          ws.ledger.dailyReviews.find((d) => d.id === body.id) ||
          ws.ledger.dailyReviews.find((d) => d.date === body.date);
        if (!entry) return sendJson(res, 404, { error: '未找到指定交易日的复盘记录' });
        dateStr = entry.date;
        const extras = resolveDailyReviewRenderExtras(dateStr, {
          structuredSidecar:
            body.structuredSidecar !== undefined
              ? body.structuredSidecar
              : entry.structuredSidecar !== undefined
              ? entry.structuredSidecar
              : undefined,
          bottomDiagnostics: body.bottomDiagnostics || null,
          threeChannelScan: body.threeChannelScan || null,
        });
        html = renderArchivedDailyReviewHtml(entry, ws, {
          embedded: false,
          ...saveThemeOpts,
          ...extras,
        });
      } else if (body.form) {
        dateStr = body.form.date || body.packet?.actualTradeDate || 'draft';
        suffix = '草稿';
        const extras = resolveDailyReviewRenderExtras(dateStr, {
          structuredSidecar:
            body.structuredSidecar !== undefined
              ? body.structuredSidecar
              : body.form?.structuredSidecar !== undefined
              ? body.form.structuredSidecar
              : undefined,
          bottomDiagnostics: body.bottomDiagnostics || body.form?.bottomDiagnostics || null,
          threeChannelScan: body.threeChannelScan || body.form?.threeChannelScan || null,
          packet: body.packet || null,
        });
        html = renderDraftDailyReviewHtml(body.form, body.packet || null, ws, {
          embedded: false,
          ...saveThemeOpts,
          ...extras,
        });
      } else {
        return sendJson(res, 400, { error: '请提供复盘记录 id 或草稿表单 form。' });
      }

      const saved = saveReportHtmlToDisk(dateStr, html, suffix);
      return sendJson(res, 200, { ok: true, ...saved });
    }

    // -----------------------------------------------------------------------
    // Stage 4：Python + DuckDB 多市场策略回测实验室 API
    // -----------------------------------------------------------------------
    const quantV2ReadJsonBody = pathname.startsWith('/api/quant/kronos/')
      ? async (r, maxBytes) => {
          const parsed = await readJsonBody(r, maxBytes);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'dataDir')) {
            const sanitized = { ...parsed };
            delete sanitized.dataDir;
            return sanitized;
          }
          return parsed;
        }
      : readJsonBody;

    if (
      await handleQuantV2Routes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody: quantV2ReadJsonBody,
        sendJson,
        extractMergedReplaySignals,
        checkFeatureEntitlement,
      })
    ) {
      return;
    }

    if (
      await handleFrozenRankingRoutes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody,
        sendJson,
        extractMergedReplaySignals,
        checkFeatureEntitlement,
      })
    ) {
      return;
    }

    if (
      await handleImStreamRoutes(req, res, {
        pathname,
        parsedUrl,
        readJsonBody,
        sendJson,
        buildCorsHeaders,
        checkFeatureEntitlement,
        assertRestoreRecoveryClean,
      })
    ) {
      return;
    }

    if (pathname === '/api/quant/env' && req.method === 'GET') {
      // 安全加固：禁止通过无确认头的 GET 查询参数执行任意外部可执行路径，仅允许读取已保存配置
      const envInfo =
        typeof quantBridgeMod.detectQuantEnvAsync === 'function'
          ? await quantBridgeMod.detectQuantEnvAsync()
          : detectQuantEnv();
      return sendJson(res, 200, envInfo, req);
    }

    if (pathname === '/api/quant/env/config' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      const clientHdr = String(req.headers?.['x-srw-client'] || '').trim().toLowerCase();
      const originHdr = String(req.headers?.origin || '').trim();
      const secFetchSite = String(req.headers?.['sec-fetch-site'] || '').trim().toLowerCase();
      const hasExplicitConfirm = confirmHdr === 'quant-env-write';
      const hasTrustedWorkbenchOrigin =
        !confirmHdr &&
        clientHdr === 'workbench' &&
        Boolean(originHdr) &&
        getAllowedLocalOrigins().has(originHdr.toLowerCase()) &&
        (!secFetchSite || secFetchSite === 'same-origin' || secFetchSite === 'same-site');
      if (!isTrustedLocalRequest(req) || (!hasExplicitConfirm && !hasTrustedWorkbenchOrigin)) {
        return sendJson(
          res,
          403,
          {
            ok: false,
            code: 'CONFIRM_HEADER_REQUIRED',
            error: '缺少本机量化环境配置确认头 X-SRW-Local-Confirm: quant-env-write',
          },
          req
        );
      }
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const patch = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      saveQuantConfig(patch);
      const envInfo =
        typeof quantBridgeMod.detectQuantEnvAsync === 'function'
          ? await quantBridgeMod.detectQuantEnvAsync()
          : detectQuantEnv();
      return sendJson(res, 200, envInfo, req);
    }

    if (pathname === '/api/quant/accel/status' && req.method === 'GET') {
      return sendJson(res, 200, getQuantAccelStatus());
    }

    if (pathname === '/api/quant/accel/benchmark' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req).catch(() => ({}));
      const out = await runQuantHardwareBenchmark(body || {});
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/accel/cache/clear' && req.method === 'POST') {
      const out = await clearQuantWorkerCache();
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/fabric/release' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const out =
        typeof quantBridgeMod.releaseQuantFabric === 'function'
          ? await quantBridgeMod.releaseQuantFabric(body || {})
          : await clearQuantWorkerCache();
      return sendJson(res, 200, { ok: true, ...out }, req);
    }

    if (pathname === '/api/quant/param-sweep' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const rawBody = await readJsonBody(req);
      const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? { ...rawBody } : {};
      delete body.dataDir;
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.once('close', onClose);
      try {
        const params = {
          ...body,
          ...(replayOpts.replayActive ? replayOpts : {}),
          signal: abort.signal,
        };
        delete params.dataDir;
        const result = await quantBridgeMod.runQuantParamSweep(params);
        const httpStatus =
          Number.isInteger(result?.statusCode) && result.statusCode >= 400 && result.statusCode < 600
            ? result.statusCode
            : 200;
        if (!abort.signal.aborted) return sendJson(res, httpStatus, result, req);
        return;
      } catch (err) {
        if (!abort.signal.aborted) throw err;
        return;
      } finally {
        res.removeListener('close', onClose);
      }
    }

    if (pathname === '/api/quant/env/setup' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const job = startQuantEnvSetupJob(replayOpts);
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/quant/data/summary' && req.method === 'GET') {
      const summary =
        typeof quantBridgeMod.getQuantDataSummaryAsync === 'function'
          ? await quantBridgeMod.getQuantDataSummaryAsync()
          : getDataSummary();
      return sendJson(res, 200, summary, req);
    }

    if (pathname === '/api/quant/data/universe-coverage' && req.method === 'GET') {
      const day = parsedUrl.searchParams.get('date') || '';
      if (day && !isStrictCalendarDate(day)) return sendJson(res, 400, { ok: false, error: '请选择有效交易日' }, req);
      return sendJson(res, 200, await quantBridgeMod.getUniverseDayCoverage(day), req);
    }

    if (pathname === '/api/quant/data/bars' && req.method === 'GET') {
      const symbol = parsedUrl.searchParams.get('symbol') || '';
      if (!symbol) return sendJson(res, 400, { error: '请提供 symbol 参数' }, req);
      const barParams = {
        symbol,
        market: parsedUrl.searchParams.get('market') || '',
        start: parsedUrl.searchParams.get('start') || '',
        end: parsedUrl.searchParams.get('end') || '',
        freq: parsedUrl.searchParams.get('freq') || '1d',
      };
      const data =
        typeof quantBridgeMod.getQuantDataBarsAsync === 'function'
          ? await quantBridgeMod.getQuantDataBarsAsync(barParams)
          : getSymbolBars(barParams);
      return sendJson(res, 200, data, req);
    }

    if (pathname === '/api/quant/data/sync' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const payload = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      const job = startDataSyncJob(payload);
      return sendJson(res, 200, { ok: true, job });
    }

    if (
      (pathname === '/api/quant/data/sync-universe' || pathname === '/api/quant/universe/sync') &&
      req.method === 'POST'
    ) {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const payload = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      const job = startUniverseSyncJob(payload);
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/quant/data/sync-fundamentals' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const payload = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      const job = startFundamentalsSyncJob(payload);
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname === '/api/quant/templates' && req.method === 'GET') {
      return sendJson(res, 200, getQuantTemplatesAndFactors());
    }

    if (req.method === 'POST' && [
      '/api/quant/screen', '/api/quant/screen-full-market', '/api/quant/screen-live', '/api/quant/factor-ic',
    ].includes(pathname)) {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const abort = new AbortController();
      const onClose = () => abort.abort();
      res.once('close', onClose);
      try {
        const params = {
          ...(body || {}),
          ...(replayOpts.replayActive ? replayOpts : {}),
          signal: abort.signal,
        };
        if (pathname === '/api/quant/screen-live') params.mode = 'live';
        const result = pathname === '/api/quant/factor-ic'
          ? await runFactorIcAnalysis(params)
          : await screenFullMarketStocks(params);
        const httpStatus =
          Number.isInteger(result?.statusCode) && result.statusCode >= 400 && result.statusCode < 600
            ? result.statusCode
            : 200;
        if (!abort.signal.aborted) return sendJson(res, httpStatus, result);
        return;
      } catch (err) {
        if (!abort.signal.aborted) throw err;
        return;
      } finally {
        res.removeListener('close', onClose);
      }
    }

    if (pathname === '/api/quant/walk-forward' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const payload = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      const job = startWalkForwardJob(payload);
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname.startsWith('/api/quant/walk-forward/') && req.method === 'GET') {
      const wfId = decodeURIComponent(pathname.slice('/api/quant/walk-forward/'.length));
      const data = getWalkForwardResult(wfId);
      if (!data) return sendJson(res, 404, { error: '未找到 Walk-Forward 验证结果' });
      return sendJson(res, 200, data);
    }

    if (pathname === '/api/quant/data/import-csv' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const out = await importCsvHistory(body || {}, replayOpts);
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/strategies' && req.method === 'GET') {
      return sendJson(res, 200, listStrategies());
    }

    if (pathname === '/api/quant/strategies' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const payload = replayOpts.replayActive ? { ...(body || {}), ...replayOpts } : (body || {});
      return sendJson(res, 200, saveStrategy(payload));
    }

    if (pathname.startsWith('/api/quant/strategies/') && req.method === 'DELETE') {
      const sid = decodeURIComponent(pathname.slice('/api/quant/strategies/'.length));
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      return sendJson(res, 200, deleteStrategy(sid, replayOpts));
    }

    if (pathname === '/api/quant/skill' && req.method === 'GET') {
      return sendJson(res, 200, getQuantSkillManifest());
    }

    if (pathname === '/api/quant/strategies/from-cards' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止从卡片生成或保存实时量化策略');
      const out = await generateStrategyFromCards({
        cardIds: body.cardIds || [],
        market: body.market || 'CN',
        strategyStyle: body.strategyStyle || 'auto',
        extraRequirements: body.extraRequirements || '',
        providerOverride: body.provider || null,
      });
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/backtest/run' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      const activeWs = resolveWorkspaceContextReadOnly();
      const hdrWsId = String(req.headers['x-srw-workspace-id'] || '').trim();
      const hdrWsRoot = String(req.headers['x-srw-workspace-root'] || '').trim();
      if (hdrWsId) assertWorkspaceHeaderOrTargetMatches(hdrWsId, activeWs);
      if (hdrWsRoot) assertWorkspaceHeaderOrTargetMatches(hdrWsRoot, activeWs);
      const payload = {
        ...(body || {}),
        ...(replayOpts.replayActive ? replayOpts : {}),
      };
      const job = startBacktestJob(payload, { workspaceContext: activeWs });
      return sendJson(res, 200, { ok: true, job });
    }

    if (pathname.startsWith('/api/quant/backtest/') && pathname.endsWith('/cancel') && req.method === 'POST') {
      const jobId = decodeURIComponent(pathname.slice('/api/quant/backtest/'.length, -'/cancel'.length));
      const body = await readJsonBody(req).catch(() => ({}));
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止取消实时回测任务');
      const out = cancelJob(jobId, undefined, { replaySignals: replayOpts });
      if (!out.ok) return sendJson(res, out.statusCode || 404, out);
      if (out.job) {
        const activeCount = listJobs().filter((j) => j.status === 'running' || j.status === 'queued').length;
        emitJobUpdate(out.job, activeCount);
      }
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/runs' && req.method === 'GET') {
      const rawAsOf = String(parsedUrl.searchParams.get('asOfDate') || '').trim();
      if (rawAsOf) {
        const denied = checkFeatureEntitlement('global_time_replay');
        if (denied) return sendJson(res, 402, denied, req);
      }
      const out = listBacktestRuns({
        asOfDate: rawAsOf || undefined,
        limit: parsedUrl.searchParams.get('limit') || undefined,
      });
      return sendJson(res, out?.ok === false ? 400 : 200, out, req);
    }

    if (pathname === '/api/quant/published-strategies' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, ...loadPublishedStrategiesStore() });
    }

    if (pathname === '/api/quant/published-strategies' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止发布或修改实时盯盘策略');
      try {
        return sendJson(res, 200, publishLiveStrategy(body || {}, replayOpts));
      } catch (err) {
        if (err.statusCode === 400) return sendJson(res, 400, { ok: false, error: err.message });
        throw err;
      }
    }

    // -----------------------------------------------------------------------
    // SRW Agent Memory System：本地优先个人记忆引擎（MEMORY.md + node:sqlite FTS5 + MemoryProvider）
    // -----------------------------------------------------------------------
    if (pathname === '/api/memory/overview' && req.method === 'GET') {
      const forceProfile = parsedUrl.searchParams.get('refreshProfile') === '1';
      const ws = loadWorkspace();
      const out = await getMemoryOverview({ workspace: ws, forceRefreshProfile: forceProfile });
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/memory/search' && req.method === 'GET') {
      const q = parsedUrl.searchParams.get('q') || '';
      const category = parsedUrl.searchParams.get('category') || 'all';
      const includeSuperseded = parsedUrl.searchParams.get('includeSuperseded') === '1';
      const includePending = parsedUrl.searchParams.get('includePending') === '1';
      const limit = Number(parsedUrl.searchParams.get('limit') || 30);
      const out = await searchMemories({ query: q, category, includeSuperseded, includePending, limit });
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/memory/markdown' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, markdown: readCoreMemoryMarkdown() });
    }

    if (pathname === '/api/memory/entries' && req.method === 'POST') {
      const guard = getMemoryWorkspaceGuard();
      const body = await readJsonBody(req);
      if (!isMemoryGuardActive(guard)) return sendJson(res, 409, { error: '工作空间已切换，请重新录入' });
      const saved = await rememberMemory({
        category: body.category || 'trading_style',
        content: body.content || '',
        pinned: Boolean(body.pinned),
        tags: Array.isArray(body.tags) ? body.tags : [],
        source: 'manual_ui',
        taskScope: body.taskScope,
        operationId: typeof body.operationId === 'string' ? body.operationId.slice(0, 128) : undefined,
        supersedeTargetId: body.supersedeTargetId || null,
        supersedeReason: body.supersedeReason || null,
      });
      return sendJson(res, 200, saved);
    }

    if (pathname.startsWith('/api/memory/entries/') && req.method === 'PATCH') {
      const guard = getMemoryWorkspaceGuard();
      const id = decodeURIComponent(pathname.slice('/api/memory/entries/'.length));
      const body = await readJsonBody(req);
      if (!isMemoryGuardActive(guard)) return sendJson(res, 409, { error: '工作空间已切换，请重新打开记忆条目' });
      const updated = updateMemoryEntry(id, body || {});
      return sendJson(res, 200, updated);
    }

    if (pathname.startsWith('/api/memory/entries/') && req.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/memory/entries/'.length));
      const hardDelete = parsedUrl.searchParams.get('hard') === '1';
      const removed = forgetMemoryEntry({ id, hardDelete });
      if (!removed.ok) return sendJson(res, 404, removed);
      return sendJson(res, 200, removed);
    }

    if (pathname === '/api/memory/consolidate' && req.method === 'POST') {
      const guard = getMemoryWorkspaceGuard();
      const body = await readJsonBody(req);
      if (!isMemoryGuardActive(guard)) return sendJson(res, 409, { error: '工作空间已切换，请重新整理' });
      const botState = getBotState();
      const selectedIds = Array.isArray(body.messages) && body.messages.length
        ? new Set(body.messages.map(message => message?.id).filter(Boolean)) : null;
      const messages = (botState.messages || []).filter(message =>
        !excludedLearningMessage(message) && (!selectedIds || selectedIds.has(message.id)));
      const out = await consolidateConversationMemories({
        messages,
        source: 'pre_compaction_flush',
        providerOverride: body.provider || undefined,
        forceLlm: body.forceLlm !== false,
        skipLlm: Boolean(body.skipLlm),
        workspaceGuard: guard,
      });
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/memory/rebuild-index' && req.method === 'POST') {
      const out = rebuildMemoryIndex();
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/memory/config' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, config: getSafeMemoryConfig() });
    }

    if (pathname === '/api/memory/config' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const config = saveMemoryConfig(body || {});
      return sendJson(res, 200, { ok: true, config });
    }

    if (pathname === '/api/memory/provider/test' && req.method === 'POST') {
      const out = await testExternalMemoryProvider();
      return sendJson(res, 200, out);
    }

    if (pathname === '/api/quant/published-strategies/delete' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止删除已发布盯盘策略');
      return sendJson(res, 200, deletePublishedStrategy(body?.id || '', replayOpts));
    }

    if (pathname === '/api/quant/strategy-signals/evaluate' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req, 4 * 1024 * 1024);
      const strategy = findStrategyById(body?.strategyId || '');
      if (!strategy) return sendJson(res, 404, { ok: false, error: '未找到指定策略指标' });
      let klines = Array.isArray(body?.klines) ? body.klines : null;
      if (!klines && body?.secid) {
        const secid = String(body.secid);
        const mk = secid.startsWith('105.') || secid.startsWith('106.') || secid.startsWith('107.')
          ? 'US'
          : secid.startsWith('116.')
          ? 'HK'
          : 'CN';
        klines = await fetchMultiTimeframeKlines(secid, mk, body?.timeframe || 'day', 200);
      }
      const ev = evaluateStrategyOnKlines(strategy, klines || []);
      return sendJson(res, 200, {
        ok: true,
        strategy: { id: strategy.id, name: strategy.name, engineKind: strategy.engineKind },
        ...ev,
      });
    }

    if (pathname === '/api/quant/strategy-signals/batch' && req.method === 'POST') {
      const denied = checkFeatureEntitlement('quant_backtest');
      if (denied) return sendJson(res, 402, denied, req);
      const body = await readJsonBody(req);
      const out = await evaluateStrategyBatch({
        strategyId: body?.strategyId || '',
        secids: Array.isArray(body?.secids) ? body.secids : [],
        timeframe: body?.timeframe || 'day',
      });
      return sendJson(res, 200, out);
    }

    if (pathname.startsWith('/api/quant/runs/') && pathname.endsWith('/csv') && req.method === 'GET') {
      const runId = decodeURIComponent(pathname.slice('/api/quant/runs/'.length, -'/csv'.length));
      const kind = parsedUrl.searchParams.get('kind') === 'equity' ? 'equity' : 'trades';
      const csvObj = getRunCsvContent(runId, kind);
      if (!csvObj) return sendJson(res, 404, { error: '未找到指定回测 CSV 导出文件' });
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${csvObj.fileName}"`,
        'Cache-Control': 'no-store',
      });
      res.end(csvObj.content);
      return;
    }

    if (pathname.startsWith('/api/quant/runs/') && req.method === 'GET') {
      const runId = decodeURIComponent(pathname.slice('/api/quant/runs/'.length));
      const run = getBacktestRun(runId);
      if (!run) return sendJson(res, 404, { error: '未找到指定回测归档' });
      return sendJson(res, 200, run);
    }

    if (pathname.startsWith('/api/quant/runs/') && req.method === 'DELETE') {
      const runId = decodeURIComponent(pathname.slice('/api/quant/runs/'.length));
      const body = await readJsonBody(req);
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      return sendJson(res, 200, deleteBacktestRun(runId, replayOpts));
    }

    // -----------------------------------------------------------------------
    // A 股半自动交易计划卡 & 可选券商官方 MiniQMT 本地合规插件槽位 API
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/execution/slot')) {
      if (!isTrustedLocalRequest(req)) {
        return sendJson(res, 403, { error: 'MiniQMT 合规槽位配置接口仅允许本机受信任前端访问' }, req);
      }
    }

    if (pathname === '/api/execution/slot' && req.method === 'GET') {
      return sendJson(res, 200, getSafeExecutionSlotState(), req);
    }

    if (pathname === '/api/execution/slot' && req.method === 'POST') {
      const confirmHdr = String(req.headers?.['x-srw-local-confirm'] || '').trim();
      if (confirmHdr !== 'execution-slot-write') {
        return sendJson(res, 403, { error: '缺少本机写入确认头 X-SRW-Local-Confirm: execution-slot-write' }, req);
      }
      const body = await readJsonBody(req);
      return sendJson(res, 200, saveExecutionSlotConfig(body || {}), req);
    }

    if (pathname === '/api/execution/slot/probe' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await probeMiniQmtSlot(body || {}), req);
    }

    if (pathname === '/api/execution/plan-card/calc' && req.method === 'POST') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, calculateAShareTradePlan(body || {}));
    }

    if (pathname === '/api/execution/plan-card/bootstrap' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const result = await runTradePlanBootstrapCheck(body || {});
      return sendJson(res, 200, result);
    }

    const sessionCtx = pathname.startsWith('/api/session-tracker/') ? resolveWorkspaceContext() : null;
    if (
      await handleInvestSkillAddonRoute(req, res, parsedUrl, {
        sendJson,
        readJsonBody,
        companyResearch,
        ...(sessionCtx
          ? {
              workspaceId: sessionCtx.workspaceId,
              marketPacketsDir: sessionCtx.packetsDir,
              sessionTrackerOptions: { _frozenWorkspaceContext: sessionCtx },
              collectLiveEvidence: collectSessionLiveEvidence,
              summarizeWithAi: summarizeSessionFactsWithAi,
            }
          : {}),
      })
    ) {
      return;
    }

    // -----------------------------------------------------------------------
    // 模块 D：统一公司投研底座（A 股 / 港股 / 美股十年年报、业务分部、MD&A 词频与本地 PDF）
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/company/')) {
      if (await handlePhase3IntelRoutes(req, res, { parsedUrl, pathname, sendJson })) return;
      const sp = parsedUrl.searchParams;
      const queryParam = sp.get('query') || sp.get('q') || '';
      const refreshFlag = sp.get('refresh') === 'true' || sp.get('refresh') === '1';
      const yearParam = sp.get('year');
      try {
        if (pathname === '/api/company/annual' && req.method === 'GET') {
          const out = await companyResearch.getCompanyAnnualResearch(queryParam, { refresh: refreshFlag });
          return sendJson(res, 200, out, req);
        }
        if (pathname === '/api/company/valuation-model.xlsx' && req.method === 'POST') {
          const body = await readJsonBody(req);
          const out = await handleValuationXlsxHttpRequest(body, { companyResearch });
          if (!out.ok) {
            return sendJson(
              res,
              out.httpStatus || 422,
              {
                ok: false,
                error: out.message,
                errorCode: out.errorCode,
                message: out.message,
                details: out.details || {},
              },
              req
            );
          }
          res.writeHead(out.httpStatus || 200, out.headers);
          res.end(out.buffer);
          return;
        }
        if (pathname === '/api/company/valuation' && req.method === 'GET') {
          const out = await companyResearch.getCompanyValuation(queryParam, { refresh: refreshFlag });
          return sendJson(res, 200, out, req);
        }
        if (pathname === '/api/company/keywords' && req.method === 'GET') {
          const out = await companyResearch.getCompanyKeywordsResearch(queryParam, {
            year: yearParam,
            compareYear: sp.get('compareYear') || undefined,
            refresh: refreshFlag,
          });
          return sendJson(res, 200, out, req);
        }
        if (pathname === '/api/company/compare' && (req.method === 'GET' || req.method === 'POST')) {
          let queries = [];
          if (req.method === 'GET') {
            const rawSyms = sp.get('symbols') || sp.get('queries') || '';
            queries = rawSyms.split(/[\s,，;；]+/).map((s) => s.trim()).filter(Boolean);
          } else {
            const body = await readJsonBody(req);
            queries = Array.isArray(body?.queries)
              ? body.queries
              : Array.isArray(body?.symbols)
              ? body.symbols
              : [];
          }
          const out = await companyResearch.compareCompaniesResearch(queries);
          return sendJson(res, 200, out, req);
        }
        if (pathname === '/api/company/import-report' && req.method === 'POST') {
          const body = await readJsonBody(req, 36 * 1024 * 1024);
          const out = await companyResearch.importCompanyAnnualReport(body || {});
          return sendJson(res, 200, out, req);
        }
        if (pathname === '/api/company/report-pdf' && req.method === 'GET') {
          const local = await companyResearch.getCompanyAnnualReportPdf(queryParam, {
            year: yearParam,
            version: sp.get('version'),
          });
          const companyDataDir =
            (process.env.SRW_COMPANY_DATA_DIR && process.env.SRW_COMPANY_DATA_DIR.trim()) ||
            quantBridgeMod.getDataDirReadOnly();
          const importedRoot = path.resolve(
            companyDataDir,
            'company_reports',
            'imported'
          );
          const realRoot = fs.existsSync(importedRoot) ? fs.realpathSync(importedRoot) : importedRoot;
          const rawPdfPath = String(local?.path || '').trim();
          if (!rawPdfPath || !fs.existsSync(rawPdfPath)) {
            return sendJson(res, 404, { ok: false, error: '未找到本地年报 PDF 文件' }, req);
          }
          const realPdfPath = fs.realpathSync(path.resolve(rawPdfPath));
          const relPdf = path.relative(realRoot, realPdfPath);
          if (!relPdf || relPdf.startsWith('..') || path.isAbsolute(relPdf) || !realPdfPath.toLowerCase().endsWith('.pdf')) {
            return sendJson(res, 403, { ok: false, error: '非法本地年报路径' }, req);
          }
          const pdf = await fs.promises.readFile(realPdfPath);
          res.writeHead(200, {
            'Content-Type': 'application/pdf',
            'Content-Length': pdf.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(pdf);
          return;
        }
      } catch (companyErr) {
        const status = Number.isInteger(companyErr?.statusCode) ? companyErr.statusCode : 500;
        return sendJson(
          res,
          status,
          {
            ok: false,
            error: companyErr?.statusCode ? companyErr.message : '公司投研请求失败',
          },
          req
        );
      }
    }

    // -----------------------------------------------------------------------
    // 市场温度与大盘仓位中心 API（双温度计 × 跨市场 × 三层仓位模型）
    // -----------------------------------------------------------------------
    if (pathname === '/api/market-temp/post-close-progress' && req.method === 'GET') {
      const workspaceId = getActiveProjectRootReadOnly();
      const { getPostCloseProgress } = require('./post-close-progress.cjs');
      const progress = getPostCloseProgress(workspaceId);
      return sendJson(res, 200, { workspaceId, ...progress, temperatureClose: getTemperatureCloseProgress(progress.today) }, req);
    }
    if (pathname === '/api/market-temp/shadow-observation' && req.method === 'GET') {
      const day = parsedUrl.searchParams.get('asOfDate');
      if (day !== null) {
        const denied = checkFeatureEntitlement('global_time_replay');
        if (denied) return sendJson(res, 402, denied, req);
      }
      try {
        const activeRoot = getActiveProjectRootReadOnly();
        const distKind = getEditionInfo()?.releaseConfig?.distribution;
        const isDistributedResearch =
          onlineEdition ||
          distKind === 'research_portable' ||
          distKind === 'research_lite' ||
          distKind === 'oss_research_lite';
        if (isDistributedResearch && !hasShadowObservationStore(activeRoot)) {
          return sendJson(res, 200, { ok: true, source: 'empty', message: '暂无影子盘记录' }, req);
        }
        return sendJson(res, 200, getShadowObservation(activeRoot, day), req);
      } catch (err) {
        return sendJson(res, err.statusCode || 500, { ok: false, error: err.statusCode ? err.message : '影子盘登记读取失败。' }, req);
      }
    }
    if (pathname === '/api/market-temp/intraday' && req.method === 'GET') {
      const replayOpts = extractMergedReplaySignals(req, parsedUrl);
      if (replayOpts.replayActive || replayOpts.asOfDate || replayOpts.replayAsOfDate) {
        return sendJson(res, 409, { ok: false, error: '历史回放不读取盘中快照。' }, req);
      }
      res.setHeader('Cache-Control', 'no-store');
      const { getIntradayTemperature } = require('./intraday-temperature.cjs');
      return sendJson(res, 200, await getIntradayTemperature(), req);
    }

    if (req.method === 'GET' && ['/api/market-temp/confirmed-cards', '/api/market-temp/sector-heat'].includes(pathname)) {
      const replayOpts = extractMergedReplaySignals(req, parsedUrl);
      if (replayOpts.replayActive || replayOpts.asOfDate || replayOpts.replayAsOfDate) {
        return sendJson(res, 409, { ok: false, error: '历史回放不读取最新快照。' }, req);
      }
      const market = String(parsedUrl.searchParams.get('market') || 'CN').toUpperCase();
      if (pathname === '/api/market-temp/confirmed-cards') {
        return sendJson(res, 200, { ok: true, market, cards: getMarketTempConfirmedCards(market) }, req);
      }
      return sendJson(res, 200, { ok: true, market, rows: market === 'CN' ? await getMarketTempSectorHeat() : [] }, req);
    }

    if (pathname === '/api/market-temp/overview' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const out = await withUpstreamTimeout('市场温度总览', (signal) =>
        getMarketTempOverview(
          {
            market: sp.get('market') || 'CN',
            index: sp.get('index') || '',
            days: sp.get('days') || '120',
            deferSector: sp.get('deferSector') === '1',
          },
          { signal }
        )
      );
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/market-temp/index-analysis' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const out = await withUpstreamTimeout('指数温度分析', (signal) =>
        getMarketTempIndexAnalysis(
          {
            market: sp.get('market') || 'CN',
            index: sp.get('index') || '',
            tf: sp.get('tf') || 'day',
            drawdownPct: sp.get('drawdownPct') || '0',
            targetVolPct: sp.get('targetVolPct') || '10',
            regime: sp.get('regime') || 'auto',
          },
          { signal }
        )
      );
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/market-temp/refresh' && req.method === 'POST') {
      const body = await readJsonBody(req).catch(() => ({}));
      const replayOpts = extractMergedReplaySignals(req, parsedUrl, body);
      assertNotReplayQuantWrite(replayOpts, '历史回溯模式下禁止刷新实时市场温度缓存');
      const out = await refreshMarketTemp({ market: body?.market || 'CN' });
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/market-temp/summary' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const replayOpts = extractMergedReplaySignals(req, parsedUrl);
      const rawAsOf = String(replayOpts.asOfDate || replayOpts.replayAsOfDate || '').trim();
      const force = sp.get('force') === '1' || sp.get('force') === 'true';
      if (replayOpts.replayActive || rawAsOf) {
        const denied = checkFeatureEntitlement('global_time_replay');
        if (denied) return sendJson(res, 402, denied, req);
      }
      if (replayOpts.replayActive && !rawAsOf) {
        return sendJson(res, 400, {
          ok: false,
          errorCode: 'REPLAY_ASOF_REQUIRED',
          error: '历史回溯模式下必须提供有效截面日期 asOfDate',
        }, req);
      }
      const result = await withUpstreamTimeout('市场温度汇总', (signal) =>
        getMarketTempSummary(
          {
            asOfDate: rawAsOf || undefined,
            force,
          },
          replayOpts.replayActive ? { isReplaying: true, signal } : { signal }
        )
      );
      return sendJson(res, result?.ok === false ? 400 : 200, result, req);
    }

    // -----------------------------------------------------------------------
    // 六向优化大版本（2026-12-08）核心接口：
    // - GET  /api/market/bottom-diagnostics   (方向 2: 低温底部诊断 / 五条件核对卡)
    // - GET  /api/trade/anchors               (方向 5: 7 个结构关键位 + ATR(14) 双校验)
    // - POST /api/contradictions/audit        (方向 4: 纯确定性 6 类矛盾反证与敏感区间)
    // - POST /api/briefs/export-html          (方向 6: 零 CDN 离线单页简报导出)
    // -----------------------------------------------------------------------
    if (pathname === '/api/market/bottom-diagnostics' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const replayOpts = extractMergedReplaySignals(req, parsedUrl);
      const asOfDate = String(sp.get('asOfDate') || replayOpts.asOfDate || replayOpts.replayAsOfDate || '').trim() || undefined;
      const forceRefresh = sp.get('forceRefresh') === '1' || sp.get('forceRefresh') === 'true' || sp.get('force') === '1';
      const market = String(sp.get('market') || 'CN').trim().toUpperCase() || 'CN';
      let engine;
      try {
        engine = require('./bottom-diagnostics-engine.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `底部诊断引擎未就绪：${err?.message || err}` }, req);
      }
      const out = await engine.getBottomDiagnostics({ asOfDate, forceRefresh, market });
      if (out?.ok !== false) {
        if (!global.__srwRecentBottomDiagByDate || typeof global.__srwRecentBottomDiagByDate.get !== 'function' || !(global.__srwRecentBottomDiagByDate instanceof LruTtlCache)) {
          global.__srwRecentBottomDiagByDate = new LruTtlCache({ maxEntries: 32, defaultTtlMs: 24 * 60 * 60 * 1000 });
        }
        const keyDate = out?.asOfDate || asOfDate || 'latest';
        global.__srwRecentBottomDiagByDate.set(keyDate, out);
        if (!asOfDate) global.__srwRecentBottomDiagByDate.set('latest', out);
      }
      return sendJson(res, out?.ok === false && out?.statusCode ? out.statusCode : 200, out, req);
    }

    if (pathname === '/api/trade/anchors' && req.method === 'GET') {
      const sp = parsedUrl.searchParams;
      const secidOrQuery = String(sp.get('secid') || sp.get('code') || sp.get('query') || '').trim();
      if (!secidOrQuery) {
        return sendJson(res, 400, { ok: false, error: '请提供有效的证券代码或 secid 参数' }, req);
      }
      let anchorEngine;
      try {
        anchorEngine = require('./trade-anchor-engine.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `结构关键位引擎未就绪：${err?.message || err}` }, req);
      }
      const out = await anchorEngine.getTradeAnchorsForSecurity(secidOrQuery);
      return sendJson(res, 200, out, req);
    }

    if (pathname === '/api/contradictions/audit' && req.method === 'POST') {
      const body = await readJsonBody(req);
      let auditEngine;
      try {
        auditEngine = require('./contradiction-audit-engine.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `矛盾反证引擎未就绪：${err?.message || err}` }, req);
      }
      const out = await auditEngine.runContradictionAudit({
        packet: body?.packet || null,
        temperature: body?.temperature || null,
        bottomDiagnostics: body?.bottomDiagnostics || null,
        threeChannelScan: body?.threeChannelScan || null,
        frozenMaturities: body?.frozenMaturities || null,
        asOfDate: body?.asOfDate || body?.packet?.actualTradeDate || undefined,
      });
      return sendJson(res, 200, out && typeof out === 'object' ? { ok: true, ...out } : { ok: true, items: [] }, req);
    }

    if (pathname === '/api/briefs/export-html' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const rawKind = String(body?.kind || '').trim().toLowerCase();
      const kind =
        rawKind === 'three_channel' || rawKind === 'three-channel'
          ? 'three_channel'
          : rawKind === 'bottom_diagnostics' || rawKind === 'bottom-diagnostics'
          ? 'bottom_diagnostics'
          : rawKind === 'evening_sentiment' || rawKind === 'evening-sentiment' || rawKind === 'evening_board' || rawKind === 'evening-board'
          ? 'evening_sentiment'
          : '';
      if (!kind) {
        return sendJson(res, 400, { ok: false, error: 'kind 须为 three_channel、bottom_diagnostics 或 evening_sentiment' }, req);
      }
      let renderer;
      try {
        renderer = require('./brief-html-renderer.cjs');
      } catch (err) {
        return sendJson(res, 503, { ok: false, error: `离线简报渲染器未就绪：${err?.message || err}` }, req);
      }
      const payload = body?.payload && typeof body.payload === 'object' ? body.payload : {};
      const saveToDisk = Boolean(body?.saveToDisk);
      const resolvedTheme = kind === 'evening_sentiment' ? 'dark' : body?.theme === 'dark' ? 'dark' : 'light';
      if (saveToDisk && typeof renderer.exportBriefHtmlToDisk === 'function') {
        const exported = await renderer.exportBriefHtmlToDisk(kind, payload, {
          exportDir: PATHS.exportHtmlDir,
          fileName: body?.fileName || undefined,
          theme: resolvedTheme,
        });
        const saved = exported?.fullPath || exported?.savedPath || exported?.filePath || null;
        return sendJson(res, 200, { ok: true, kind, ...exported, ...(saved ? { savedPath: saved, filePath: saved } : {}) }, req);
      }
      const html =
        kind === 'three_channel'
          ? renderer.renderThreeChannelBriefHtml(payload, { theme: resolvedTheme })
          : kind === 'bottom_diagnostics'
          ? renderer.renderBottomDiagnosticsBriefHtml(payload, { theme: resolvedTheme })
          : renderer.renderEveningSentimentBriefHtml(payload, { theme: 'dark' });
      const dateTag =
        String(
          payload?.asOfDate ||
            payload?.tradeDate ||
            payload?.eveningBoard?.tradeDate ||
            formatBjtDate()
        ).replace(/[^\d-]/g, '') || 'brief';
      const fileName =
        body?.fileName ||
        (kind === 'three_channel'
          ? `${dateTag}_三通道盘后决策简报.html`
          : kind === 'bottom_diagnostics'
          ? `${dateTag}_低温底部诊断简报.html`
          : `${dateTag}_晚间调研纪要定价看板.html`);
      return sendJson(res, 200, { ok: true, kind, html, fileName }, req);
    }

    // -----------------------------------------------------------------------
    // Unmatched /api/* JSON 404 Fallback (never fall through to SPA index.html)
    // -----------------------------------------------------------------------
    if (pathname === '/api' || pathname.startsWith('/api/')) {
      return sendJson(
        res,
        404,
        {
          ok: false,
          code: 'API_ROUTE_NOT_FOUND',
          error: `未找到 API 路由：${req.method || 'GET'} ${pathname}`,
        },
        req
      );
    }

    // -----------------------------------------------------------------------
    // Static Frontend Hosting (dist/)
    // -----------------------------------------------------------------------
    if (fs.existsSync(DIST_DIR)) {
      const realDistDir = fs.realpathSync(DIST_DIR);
      const isWithinRealDist = (candidatePath) => {
        try {
          const realCandidate = fs.realpathSync(candidatePath);
          const relReal = path.relative(realDistDir, realCandidate);
          if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
            return { ok: false, reason: 'escape', realPath: null };
          }
          return { ok: true, reason: null, realPath: realCandidate };
        } catch (err) {
          if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
            return { ok: false, reason: 'not_found', realPath: null };
          }
          return { ok: false, reason: 'escape', realPath: null };
        }
      };

      let decodedPathname = pathname === '/' ? '/index.html' : pathname;
      try {
        decodedPathname = decodeURIComponent(decodedPathname);
      } catch {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Bad Request');
        return;
      }
      if (decodedPathname.includes('\0') || decodedPathname.split(/[/\\]/).includes('..')) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Forbidden');
        return;
      }
      const safeRel = path.normalize(decodedPathname).replace(/^(\.\.[/\\])+/, '');
      let filePath = path.resolve(DIST_DIR, safeRel.replace(/^[/\\]+/, ''));
      const lexRel = path.relative(path.resolve(DIST_DIR), filePath);
      if (lexRel.startsWith('..') || path.isAbsolute(lexRel)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end('Forbidden');
        return;
      }
      const isStaticAssetReq = /^[/\\]?(assets|mascots)[/\\]/i.test(safeRel);
      let fileStat = null;
      let lstatEntry = null;
      try {
        lstatEntry = fs.lstatSync(filePath);
      } catch {
        lstatEntry = null;
      }
      if (lstatEntry) {
        const realCheck = isWithinRealDist(filePath);
        if (!realCheck.ok) {
          if (realCheck.reason === 'escape' || lstatEntry.isSymbolicLink()) {
            res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
            res.end('Forbidden');
            return;
          }
        } else {
          filePath = realCheck.realPath;
          try {
            fileStat = fs.statSync(filePath);
          } catch {
            fileStat = null;
          }
        }
      }
      if (!fileStat || fileStat.isDirectory()) {
        if (isStaticAssetReq) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end('Not Found');
          return;
        }
        const indexCandidate = path.join(DIST_DIR, 'index.html');
        const indexCheck = isWithinRealDist(indexCandidate);
        if (!indexCheck.ok) {
          const code = indexCheck.reason === 'not_found' ? 404 : 403;
          res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(code === 404 ? 'Not Found' : 'Forbidden');
          return;
        }
        filePath = indexCheck.realPath;
        fileStat = fs.statSync(filePath);
      }
      const ext = path.extname(filePath).toLowerCase();
      const isHashedAsset = /[\\/]assets[\\/]/.test(safeRel);
      const cacheControl =
        ext === '.html'
          ? 'no-cache, must-revalidate'
          : isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : 'no-cache';
      const effCacheControl = onlineAccess ? 'private, no-store' : cacheControl;
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      const isHead = String(req.method || '').toUpperCase() === 'HEAD';

      const encoding =
        COMPRESSIBLE_STATIC_EXTS.has(ext) && fileStat.size >= COMPRESS_MIN_BYTES && fileStat.size <= 25 * 1024 * 1024
          ? negotiateEncoding(req)
          : null;
      const isInjectedIndex = Boolean(onlineAccess && path.resolve(filePath) === path.resolve(realDistDir, 'index.html'));
      const baseEtag = isInjectedIndex
        ? null
        : `"${fileStat.size.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`;
      const etag = formatRepresentationEtag(baseEtag, encoding);

      if (etag && !onlineAccess && isIfNoneMatchHit(req.headers['if-none-match'], etag, baseEtag)) {
        res.writeHead(304, {
          ETag: etag,
          'Cache-Control': effCacheControl,
          Vary: 'Accept-Encoding',
        });
        res.end();
        return;
      }

      if (isInjectedIndex) {
        const html = fs.readFileSync(filePath, 'utf8').replace('</head>', () => '<script>' + sessionMonitor + '</script></head>');
        const rawBuf = Buffer.from(html, 'utf8');
        const outBuf = encoding ? compressBufferSync(rawBuf, encoding) : rawBuf;
        const headers = {
          'Content-Type': contentType,
          'Cache-Control': effCacheControl,
          Vary: 'Accept-Encoding',
          'Content-Length': outBuf.length,
        };
        if (encoding) headers['Content-Encoding'] = encoding;
        res.writeHead(200, headers);
        res.end(isHead ? undefined : outBuf);
        return;
      }

      if (encoding) {
        const compKey = `${filePath}|${Math.floor(fileStat.mtimeMs)}|${fileStat.size}|${encoding}`;
        let outBuf = staticCompressCache.get(compKey);
        if (!outBuf) {
          outBuf = compressBufferSync(fs.readFileSync(filePath), encoding);
          if (staticCompressCache.size >= STATIC_COMPRESS_CACHE_MAX) {
            const firstKey = staticCompressCache.keys().next().value;
            if (firstKey) staticCompressCache.delete(firstKey);
          }
          staticCompressCache.set(compKey, outBuf);
        }
        res.writeHead(200, {
          'Content-Type': contentType,
          'Cache-Control': effCacheControl,
          ETag: etag,
          Vary: 'Accept-Encoding',
          'Content-Encoding': encoding,
          'Content-Length': outBuf.length,
        });
        res.end(isHead ? undefined : outBuf);
        return;
      }

      res.writeHead(200, {
        'Content-Type': contentType,
        'Cache-Control': effCacheControl,
        ETag: etag,
        Vary: 'Accept-Encoding',
        'Content-Length': fileStat.size,
      });
      if (isHead) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      stream.on('error', (streamErr) => {
        recordServerError(streamErr, `STATIC ${safeRel}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
        }
        if (!res.writableEnded) res.end('Static asset read error');
      });
      stream.pipe(res);
      return;
    }

    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('三库工作台 API 服务已就绪（前端 dist/ 尚未构建，请运行 npm run build 或 npm run dev）。');
  } catch (err) {
    recordServerError(err, `${req.method || 'GET'} ${pathname}`);
    if (!res.headersSent || res._finishChat) {
      const status =
        Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
          ? err.statusCode
          : 500;
      sendJson(res, status, {
        ok: false,
        error: err.message || '服务端内部错误',
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.details ? { details: err.details } : {}),
        ...(err?.rollbackStatus ? { rollbackStatus: err.rollbackStatus } : {}),
        ...(err?.txId ? { txId: err.txId } : {}),
        ...(err?.preRestoreBackupId ? { preRestoreBackupId: err.preRestoreBackupId } : {}),
        ...(err?.recovery ? { recovery: err.recovery } : {}),
        ...(err?.sessionExpired !== undefined ? { sessionExpired: Boolean(err.sessionExpired) } : {}),
      });
    }
  }
});

process.on('unhandledRejection', (reason) => {
  const err = reason instanceof Error ? reason : new Error(String(reason));
  recordServerError(err, 'unhandledRejection');
  console.error('[SRW unhandledRejection]', err.message);
});

process.on('uncaughtException', (err) => {
  recordServerError(err, 'uncaughtException');
  console.error('[SRW uncaughtException]', err?.stack || err?.message || err);
});

registerWorkspaceChangeHook(() => {
  try { clearShortTermCaches(); } catch { /* ignore */ }
  try { clearTechnicalRadarCache(); } catch { /* ignore */ }
  try { clearBotRuntimeCaches(); } catch { /* ignore */ }
  try { clearEtfCaches(); } catch { /* ignore */ }
  try { clearProfitEffectCaches(); } catch { /* ignore */ }
  try { clearMarketTempCaches(); } catch { /* ignore */ }
  try { global.__srwRecentBottomDiagByDate?.clear?.(); } catch { /* ignore */ }
});

const handleGracefulSignal = (sig) => {
  console.log(`[SRW] 收到 ${sig} 信号，正在优雅中止后台任务并关闭服务...`);
  try { stopImStreamService(); } catch { /* ignore */ }
  try { cancelAllRunningJobs(`服务端收到 ${sig} 优雅退出`); } catch { /* ignore */ }
  try { shutdownXueqiuLoginWindow(); } catch { /* ignore */ }
  try {
    server.close(() => process.exit(0));
  } catch {
    process.exit(0);
  }
  setTimeout(() => process.exit(0), 2000).unref();
};
process.on('SIGTERM', () => handleGracefulSignal('SIGTERM'));
process.on('SIGINT', () => handleGracefulSignal('SIGINT'));

if (!process.argv.includes('--mcp')) {
  try {
    const txRec = recoverIncompleteRestoreTransactions();
    if (txRec?.recovered) {
      console.warn(`[backup-recovery] 已自动回滚未完成的分卷恢复事务 ${txRec.txId} (快照 ${txRec.preRestoreBackupId})`);
    }
  } catch (err) {
    console.warn('[backup-recovery] 启动期自动回滚未完成，已进入工作区只读保护与界面自救模式:', err?.message || err);
  }
}

server.listen(PORT, HOST, () => {
  const addr = server.address();
  if (addr && typeof addr === 'object' && addr.port) activeListenPort = addr.port;
  serverStartedAt = new Date().toISOString();
  const probeActive = isProbeMode();
  if (probeActive) {
    backgroundDaemonsStarted = false;
    startupDistProvenance = computeDistDigest(DIST_DIR);
    const handshakePath = String(process.env.SRW_HANDSHAKE_FILE || '').trim();
    if (handshakePath) {
      const hsPayload = buildHandshakeMetadata();
      try {
        atomicWriteFileSync(path.resolve(handshakePath), `${JSON.stringify(hsPayload, null, 2)}\n`, 'utf8');
      } catch (err) {
        console.error('[SRW probe-mode] 写入握手文件失败:', err?.message || err);
        process.exit(1);
      }
    }
  } else {
    backgroundDaemonsStarted = true;
    const canRunApprovedBackground = onlineAccess ? onlineAccess.hasApprovedSession : undefined;
    if (onlineAccess) {
      // Continue checking long-running jobs even when the workbench window is in the background.
      setInterval(canRunApprovedBackground, 10000).unref();
    }
    const canRunBackground = async () => {
      if (getRestoreRecoveryStateReadOnly().degraded) return false;
      if (canRunApprovedBackground && !(await canRunApprovedBackground())) return false;
      return true;
    };
    startBackgroundScheduler(canRunBackground, () => isFeatureUnlocked('scheduler_webhooks'));
    startBotWatchDaemon({
      canRunBackground,
      runBotChat: (msg, providerOverride, chatOpts = {}) =>
        runBotChat({
          message: msg,
          providerOverride,
          targetStream: 'alert',
          storagePath: chatOpts.storagePath,
          expectedWorkspaceId: chatOpts.expectedWorkspaceId,
          sessionCutoffMode: chatOpts.sessionCutoffMode,
          taskType: chatOpts.taskType,
          cutoff: chatOpts.cutoff,
          sessionSnapshotSummary: chatOpts.sessionSnapshotSummary,
          cutoffHypotheses: chatOpts.cutoffHypotheses,
        }),
      appendBotMessage: appendProactiveBotMessage,
      getMiniTickerSnapshot,
      scanTechnicalRadar,
      collectLiveEvidence: collectSessionLiveEvidence,
      summarizeWithAi: summarizeSessionFactsWithAi,
    });
    Promise.resolve()
      .then(async () => {
        if (!(await canRunBackground())) return;
        if (!isFeatureUnlocked('im_stream_bot')) return;
        await startImStreamServiceIfEnabled({ autoReconnect: true });
      })
      .catch((err) => {
        console.warn('[im-stream] 启动期自启飞书 Stream 长连接失败（非致命）:', err?.message || err);
      });
  }
  const boundPort = getActiveListenPort();
  console.log(`\n  [二级投研 · 三库工作台] 服务已启动${probeActive ? ` (probe:${getProbeProfile()})` : ''}`);
  console.log(`  访问地址: http://${HOST}:${boundPort}`);
  console.log(`  三库目录: ${PATHS.currentDir}\n`);
});
