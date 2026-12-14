'use strict';

/**
 * 统一双模知识库存储门面（server/knowledge-store.cjs）
 *
 * 自动根据当前激活工作空间模式路由：
 * - v1 模式：直接委派 server/parser.cjs，保持 100% 兼容并附加 kbMode: 'v1'；
 * - v2 模式：执行 15ms 增量 SQLite 对账，并从 kb/ 目录组装 100% WorkspaceData 兼容对象，
 *   增量附加 kbMode: 'v2'、kbSummary、topics、staleReport 及单卡 v2Meta。
 *
 * 同时对外暴露 v2 混合检索、活视图读写、时效巡检、单卡时间轴、只读无损迁移与逆向单文件编译导出能力。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  APP_ROOT,
  PATHS,
  detectKbMode,
  hasThreeLibraries,
  resolveStateDirNoCreate,
  getActiveProjectRootReadOnly,
  notifyWorkspaceChanged,
  registerWorkspaceChangeHook,
} = require('./app-paths.cjs');
const {
  pad3,
  sha256,
  extractReferences,
  parseLedger,
  loadWorkspace: loadLegacyV1Workspace,
} = require('./parser.cjs');
const kb = require('./kb/index.cjs');
const { emitWorkspaceEpoch } = require('./event-bus.cjs');
const { getLocalClockParts } = require('./equity-session-calendar.cjs');

function todayCnDate(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

function resolveAsOfCnDate(asOfDate, now = new Date()) {
  if (typeof asOfDate === 'string' && asOfDate.trim()) return asOfDate.trim();
  if (asOfDate instanceof Date || typeof asOfDate === 'number') return todayCnDate(asOfDate);
  return todayCnDate(now);
}

// ============================================================================
// Versioned In-Memory WorkspaceSnapshot Cache (zero-write GET, <1ms cache hit)
// ============================================================================
let workspaceEpoch = 1;
const workspaceSnapshotCache = new Map(); // cacheKey -> { epoch, fingerprint, workspace, liteWorkspace, indexWorkspace, detailLookup, createdAt }
const workspaceCacheStats = { hits: 0, misses: 0, invalidations: 0 };

const sidecarMemCache = new Map(); // filePath -> { sig, data }

function normalizePathKey(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function normalizeCacheRootKey(projectRoot, kbMode) {
  return `${normalizePathKey(projectRoot)}::${kbMode || 'v1'}`;
}

function statMtimeSize(p) {
  try {
    const st = fs.statSync(p);
    return [st.mtimeMs,st.ctimeMs,st.size].join(':');
  } catch {
    return '-';
  }
}

function scanDirEntriesSignature(dirPath, filterFn = null) {
  try {
    const names = fs.readdirSync(dirPath);
    let count = 0;
    let maxMtime = 0;
    let sumMtime = 0;
    let sumSize = 0;
    let nameHash = 0;
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (filterFn && !filterFn(name)) continue;
      let st;
      try {
        st = fs.statSync(path.join(dirPath, name));
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      count += 1;
      const mt = Math.floor(st.mtimeMs);
      if (mt > maxMtime) maxMtime = mt;
      sumMtime += mt;
      nameHash = ((nameHash << 5) - nameHash + Math.floor(st.ctimeMs * 1000)) | 0;
      sumSize += st.size;
      for (let c = 0; c < name.length; c++) {
        nameHash = ((nameHash << 5) - nameHash + name.charCodeAt(c)) | 0;
      }
    }
    return `${count}:${maxMtime}:${sumMtime}:${sumSize}:${nameHash >>> 0}`;
  } catch {
    return '-';
  }
}

function resolveWorkspacePacketsDirNoCreate(projectRoot) {
  const stateDir = resolveStateDirNoCreate();
  const defaultPacketsDir = path.join(stateDir, 'market_packets');
  if (!projectRoot) return defaultPacketsDir;
  const targetResolved = path.resolve(String(projectRoot));
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return defaultPacketsDir;
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    return path.join(stateDir, `ws-sub-${portableHash}-market_packets`);
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-market_packets`);
}

function resolveReviewWorkbenchDirNoCreate(root, explicitDir = null) {
  if (explicitDir) return explicitDir;
  const primary = path.join(root, '日度复盘工作台_2026-11-23');
  return fs.existsSync(primary) ? primary : path.join(root, '复盘证据工作台');
}

function computeKbCardsDirSignature(kbDir) {
  const mDir = path.join(kbDir, 'cards', 'methodology');
  const cDir = path.join(kbDir, 'cards', 'cognition');
  const cfDir = path.join(kbDir, 'cards', 'conflicts');
  const tDir = path.join(kbDir, 'topics');
  const isCardOrTopic = (n) => n.endsWith('.md') || n.endsWith('.yaml') || n.endsWith('.yml');
  return [
    scanDirEntriesSignature(mDir, isCardOrTopic),
    scanDirEntriesSignature(cDir, isCardOrTopic),
    scanDirEntriesSignature(cfDir, isCardOrTopic),
    scanDirEntriesSignature(tDir, isCardOrTopic),
    statMtimeSize(path.join(kbDir, 'kb.manifest.yaml')),
    statMtimeSize(path.join(kbDir, 'meta', 'registry.yaml')),
    statMtimeSize(path.join(kbDir, 'meta', 'identities.json')),
    statMtimeSize(path.join(kbDir, 'events', 'review-log.jsonl')),
    statMtimeSize(path.join(kbDir, 'events', 'ingestion-log.jsonl')),
    ...['versions','evidence','validations'].map(k=>statMtimeSize(path.join(kbDir,'events',k+'.jsonl'))),
  ].join('|');
}

function computeWorkspaceFsFingerprint(paths = getWorkspaceReadPaths()) {
  const root = path.resolve(String(paths.projectRoot || ''));
  const mode = paths.kbMode || 'v1';
  const reviewDir = resolveReviewWorkbenchDirNoCreate(root, paths.reviewWorkbenchDir);
  const packetsDir = paths.packetsDir || resolveWorkspacePacketsDirNoCreate(root);
  const reviewAndSidecarSig = `${scanDirEntriesSignature(reviewDir, (n) => n.endsWith('.json'))}|${scanDirEntriesSignature(
    packetsDir,
    (n) => n.endsWith('_review_structured.json')
  )}`;
  if (mode === 'v2') {
    const kbDir = kb.resolveAuthoritativeKbDir(paths.kbDir || path.join(root, 'kb'));
    const ledgerPath = paths.ledger || path.join(root, '现行三库', '研判与复盘台账.md');
    const sqlitePath = path.join(kbDir, '.index', 'knowledge.sqlite');
    const cardsSig = computeKbCardsDirSignature(kbDir);
    const probes = [
      path.join(kbDir, 'meta', 'legacy-headers.json'),
      path.join(kbDir, 'meta', 'research-archives.yaml'),
      sqlitePath,
      `${sqlitePath}-wal`,
      ledgerPath,
    ];
    return `v2|${kbDir}|${cardsSig}|${reviewAndSidecarSig}|${probes.map(statMtimeSize).join('|')}`;
  }
  const probes = [paths.methodology, paths.cognition, paths.ledger].filter(Boolean);
  return `v1|${root}|${probes.map(statMtimeSize).join('|')}|${reviewAndSidecarSig}`;
}

function readSidecarFileCached(filePath) {
  try {
    const st = fs.statSync(filePath);
    const sig = `${Math.floor(st.mtimeMs)}:${st.size}`;
    const cached = sidecarMemCache.get(filePath);
    if (cached && cached.sig === sig) return cached.data;
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (sidecarMemCache.size > 256) sidecarMemCache.clear();
    sidecarMemCache.set(filePath, { sig, data: parsed });
    return parsed;
  } catch {
    return null;
  }
}

function attachStructuredSidecarsToWorkspace(ws, paths) {
  const dailyReviews = ws?.ledger?.dailyReviews;
  if (!Array.isArray(dailyReviews) || dailyReviews.length === 0) return;
  const root = path.resolve(String(paths?.projectRoot || ws?.paths?.projectRoot || ''));
  const reviewDir = resolveReviewWorkbenchDirNoCreate(root, paths?.reviewWorkbenchDir);
  const packetsDir = paths?.packetsDir || resolveWorkspacePacketsDirNoCreate(root);

  const sidecarPathByDate = new Map();
  // Check both packetsDir (writer.cjs primary) and reviewWorkbenchDir (evidence workbench)
  for (const dir of [packetsDir, reviewDir]) {
    if (!dir) continue;
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (let i = 0; i < names.length; i++) {
      const name = names[i];
      if (!name.endsWith('_review_structured.json')) continue;
      const datePrefix = name.slice(0, -'_review_structured.json'.length);
      if (/^\d{4}-\d{2}-\d{2}$/.test(datePrefix) && !sidecarPathByDate.has(datePrefix)) {
        sidecarPathByDate.set(datePrefix, path.join(dir, name));
      }
    }
  }
  if (sidecarPathByDate.size === 0) return;

  for (const d of dailyReviews) {
    if (!d || !d.date) continue;
    const scPath = sidecarPathByDate.get(String(d.date));
    if (!scPath) continue;
    const sc = readSidecarFileCached(scPath);
    if (sc) {
      d.structuredSidecar = sc;
    }
  }
}

function getWorkspaceEpoch() {
  return workspaceEpoch;
}

function getWorkspaceCacheStats() {
  return {
    epoch: workspaceEpoch,
    entries: workspaceSnapshotCache.size,
    hits: workspaceCacheStats.hits,
    misses: workspaceCacheStats.misses,
    invalidations: workspaceCacheStats.invalidations,
  };
}

function invalidateWorkspaceCache(reason = 'mutation', targetKinds = null, { emit = true } = {}) {
  workspaceEpoch += 1;
  workspaceSnapshotCache.clear();
  workspaceCacheStats.invalidations += 1;
  if (emit) {
    try {
      emitWorkspaceEpoch(workspaceEpoch, reason, targetKinds);
    } catch {
      // non-fatal
    }
  }
  return workspaceEpoch;
}

registerWorkspaceChangeHook(() => {
  invalidateWorkspaceCache('workspace_changed');
});

function clipUtf8Preview(raw, maxBytes) {
  const str = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  if (!str || maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  let hi = Math.min(str.length, maxBytes);
  while (hi > 0 && Buffer.byteLength(str.slice(0, hi), 'utf8') > maxBytes - 3) {
    hi = Math.floor(hi * 0.85);
  }
  while (hi < str.length && Buffer.byteLength(str.slice(0, hi + 1), 'utf8') <= maxBytes - 3) {
    hi += 1;
  }
  return `${str.slice(0, hi)}…`;
}

function formatCompactBacklinkLabel(bl) {
  if (!bl || typeof bl !== 'object') return '';
  if (bl.type === 'daily') return String(bl.id || '').replace(/^daily-/, '');
  if (bl.type === 'methodology') return `M-${bl.id}`;
  if (bl.type === 'cognition') return `C-${bl.id}`;
  if (bl.type === 'conflict') return `CF-${bl.id}`;
  return clipUtf8Preview(bl.label, 18);
}

/**
 * 极速首屏索引投影（GET /api/workspace?mode=index）：
 * - 100% 保留结构统计、目录、分类维度、评分/等级/状态、v2Meta 过滤标签、引用图谱及列表短摘要；
 * - 剥离沉重长正文、全量历史复盘明细与重复关系边，将 16.07 MB 负载降至 ~750 KB（Brotli ~95 KB），
 *   单条目完整内容通过 GET /api/workspace/card/:kind/:id (<2ms) 无损按需水合。
 */
function projectIndexWorkspace(ws) {
  if (!ws || typeof ws !== 'object') return ws;

  const compactBacklinkMap = (mapObj, includeEntries = true) => {
    const out = {};
    if (!includeEntries || !mapObj || typeof mapObj !== 'object') return out;
    for (const [k, arr] of Object.entries(mapObj)) {
      if (!Array.isArray(arr) || arr.length === 0) continue;
      const ledgerLinks = arr.filter((x) => x && (x.type === 'judgment' || x.type === 'daily')).slice(0, 1);
      const picked = ledgerLinks.length > 0 ? ledgerLinks : arr.slice(0, 1);
      out[k] = picked.map((bl) => ({
        type: bl.type,
        id: bl.id,
        label: formatCompactBacklinkLabel(bl),
      }));
    }
    return out;
  };

  return {
    loadedAt: ws.loadedAt,
    workspaceEpoch: ws.workspaceEpoch,
    kbMode: ws.kbMode,
    mode: 'index',
    paths: ws.paths,
    kbSummary: ws.kbSummary,
    staleReport: ws.staleReport,
    evidenceFiles: ws.evidenceFiles,
    highFreqCards: Array.isArray(ws.highFreqCards)
      ? ws.highFreqCards.map((c) => ({
          id: c.id,
          title: c.title,
          system: c.system,
          credibilityScore: c.credibilityScore,
          credibilityRaw: c.credibilityScore != null ? String(c.credibilityScore) : '',
          reviewCount: c.reviewCount,
          latestReviewDate: c.latestReviewDate,
          latestReviewContent: clipUtf8Preview(c.latestReviewContent, 30),
          isArchived: c.isArchived,
          isHighPaused: c.isHighPaused,
          isPendingRetire: c.isPendingRetire,
        }))
      : [],
    topics: Array.isArray(ws.topics)
      ? ws.topics.map((tp) => ({
          id: tp.id,
          slug: tp.slug,
          title: tp.title,
          chainPrefix: tp.chainPrefix,
          status: tp.status,
          lastSynthesizedAt: tp.lastSynthesizedAt,
          lastCardEventAt: tp.lastCardEventAt,
          consensusSummary: clipUtf8Preview(tp.consensusSummary, 60),
          memberCount: tp.memberCount,
          activeCount: tp.activeCount,
          inactiveCount: tp.inactiveCount,
          detailOmitted: true,
        }))
      : ws.topics,
    backlinks: {
      methodBacklinks: compactBacklinkMap(ws.backlinks?.methodBacklinks, true),
      cognitionBacklinks: compactBacklinkMap(ws.backlinks?.cognitionBacklinks, false),
    },
    methodology: ws.methodology
      ? {
          meta: ws.methodology.meta,
          fileSize: ws.methodology.fileSize,
          lineCount: ws.methodology.lineCount,
          sha256: ws.methodology.sha256,
          stats: ws.methodology.stats,
          sections: ws.methodology.sections,
          ingestionLogs: Array.isArray(ws.methodology.ingestionLogs)
            ? ws.methodology.ingestionLogs.map((l) => ({
                title: l.title,
                anchor: l.anchor,
                startLine: l.startLine,
                content: clipUtf8Preview(l.content, 48),
              }))
            : [],
          cards: Array.isArray(ws.methodology.cards)
            ? ws.methodology.cards.map((c) => {
                const revLogs = Array.isArray(c.reviewLogs) ? c.reviewLogs : [];
                const amends = Array.isArray(c.amendments) ? c.amendments : [];
                const lastRev = revLogs.length > 0 ? revLogs[revLogs.length - 1] : null;
                return {
                  id: c.id,
                  num: c.num,
                  rawHeading: '',
                  title: c.title,
                  system: c.system,
                  topic: c.topic,
                  batchTag: '',
                  sectionTitle: c.sectionTitle,
                  sectionIndex: c.sectionIndex,
                  anchorId: c.anchorId,
                  startLine: c.startLine,
                  endLine: c.endLine,
                  coreThesis: clipUtf8Preview(c.coreThesis, 36),
                  logicChain: '',
                  applicableConditions: clipUtf8Preview(c.applicableConditions, 18),
                  invalidationSignals: clipUtf8Preview(c.invalidationSignals, 24),
                  historicalCases: '',
                  credibilityRaw: c.credibilityScore != null ? String(c.credibilityScore) : '',
                  credibilityScore: c.credibilityScore,
                  source: '',
                  otherFields: [],
                  isRevoked: c.isRevoked,
                  isArchived: c.isArchived,
                  isHighPaused: c.isHighPaused,
                  isPendingVerify: c.isPendingVerify,
                  isPendingRetire: c.isPendingRetire,
                  amendments: [],
                  amendmentCount: amends.length,
                  reviewLogs: lastRev ? [{ date: lastRev.date || '', label: '', content: '', line: 0 }] : [],
                  reviewCount: revLogs.length,
                  reviewHistoryTotal: revLogs.length,
                  references: c.references,
                  rawMarkdown: '',
                  detailOmitted: true,
                  v2Meta: c.v2Meta
                    ? {
                        kbId: c.v2Meta.kbId,
                        cardKind: c.v2Meta.cardKind,
                        status: c.v2Meta.status,
                        domains: c.v2Meta.domains,
                        regimes: c.v2Meta.regimes,
                        horizons: c.v2Meta.horizons,
                        ...(Array.isArray(c.v2Meta.tickers) && c.v2Meta.tickers.length > 0
                          ? { tickers: c.v2Meta.tickers.map((tk) => ({ code: tk.code, name: tk.name })) }
                          : { tickers: [] }),
                        verificationTier: c.v2Meta.verificationTier,
                        independentChains: c.v2Meta.independentChains,
                        reviewEventCount: c.v2Meta.reviewEventCount,
                        updatedAt: c.v2Meta.updatedAt,
                        relations: [],
                        subsystems: c.v2Meta.subsystems,
                        ...(c.v2Meta.researchOnly ? { researchOnly: true } : {}),
                      }
                    : undefined,
                };
              })
            : [],
          conflicts: Array.isArray(ws.methodology.conflicts)
            ? ws.methodology.conflicts.map((cf) => ({
                id: cf.id,
                anchorId: cf.anchorId,
                rawHeading: '',
                title: cf.title,
                versionTag: cf.versionTag,
                sides: clipUtf8Preview(cf.sides, 42),
                conflictPoint: clipUtf8Preview(cf.conflictPoint, 60),
                resolution: clipUtf8Preview(cf.resolution, 60),
                relatedMethodIds: cf.relatedMethodIds,
                relatedCognitionIds: cf.relatedCognitionIds,
                startLine: cf.startLine,
                endLine: cf.endLine,
                rawMarkdown: '',
                detailOmitted: true,
              }))
            : [],
        }
      : ws.methodology,
    cognition: ws.cognition
      ? {
          meta: ws.cognition.meta,
          fileSize: ws.cognition.fileSize,
          lineCount: ws.cognition.lineCount,
          sha256: ws.cognition.sha256,
          stats: ws.cognition.stats,
          researchArchives: ws.cognition.researchArchives,
          batches: ws.cognition.batches,
          updateLogs: Array.isArray(ws.cognition.updateLogs)
            ? ws.cognition.updateLogs.map((l) => ({
                title: l.title,
                startLine: l.startLine,
                content: clipUtf8Preview(l.content, 48),
              }))
            : [],
          cards: Array.isArray(ws.cognition.cards)
            ? ws.cognition.cards.map((c) => {
                const amends = Array.isArray(c.amendments) ? c.amendments : [];
                return {
                  id: c.id,
                  num: c.num,
                  rawHeading: '',
                  title: c.title,
                  ingestedDate: c.ingestedDate,
                  categoryTag: c.categoryTag,
                  batchTitle: c.batchTitle,
                  anchorId: c.anchorId,
                  startLine: c.startLine,
                  endLine: c.endLine,
                  facts: clipUtf8Preview(c.facts, 36),
                  source: '',
                  evidenceLevelRaw: c.primaryGrade || '',
                  evidenceGrades: c.evidenceGrades,
                  primaryGrade: c.primaryGrade,
                  industryImplications: clipUtf8Preview(c.industryImplications, 24),
                  aShareMapping: clipUtf8Preview(c.aShareMapping, 30),
                  confidence: c.confidence,
                  invalidationConditions: clipUtf8Preview(c.invalidationConditions, 24),
                  updateLog: '',
                  relatedRaw: '',
                  otherFields: [],
                  isArchived: c.isArchived,
                  isPartiallyFalsified: c.isPartiallyFalsified,
                  updatedToId: c.updatedToId,
                  amendments: [],
                  amendmentCount: amends.length,
                  references: c.references,
                  rawMarkdown: '',
                  detailOmitted: true,
                  v2Meta: c.v2Meta
                    ? {
                        kbId: c.v2Meta.kbId,
                        claimType: c.v2Meta.claimType,
                        status: c.v2Meta.status,
                        updatedAt: c.v2Meta.updatedAt,
                        validUntil: c.v2Meta.validUntil,
                        nextCheckDate: c.v2Meta.nextCheckDate,
                        isExpired: c.v2Meta.isExpired,
                        isCheckDue: c.v2Meta.isCheckDue,
                        topics: c.v2Meta.topics,
                        chainNodes: c.v2Meta.chainNodes,
                        ...(Array.isArray(c.v2Meta.tickers) && c.v2Meta.tickers.length > 0
                          ? { tickers: c.v2Meta.tickers.map((tk) => ({ code: tk.code, name: tk.name })) }
                          : { tickers: [] }),
                        relations: [],
                        refuters: c.v2Meta.refuters,
                        subsystems: c.v2Meta.subsystems,
                        ...(c.v2Meta.researchOnly ? { researchOnly: true } : {}),
                      }
                    : undefined,
                };
              })
            : [],
        }
      : ws.cognition,
    ledger: ws.ledger
      ? {
          meta: ws.ledger.meta ? { ...ws.ledger.meta, revisionSummaries: [], htmlComment: '' } : ws.ledger.meta,
          fileSize: ws.ledger.fileSize,
          lineCount: ws.ledger.lineCount,
          sha256: ws.ledger.sha256,
          frameworkAmendments: Array.isArray(ws.ledger.frameworkAmendments)
            ? ws.ledger.frameworkAmendments.map((fa) => ({ index: fa.index, text: clipUtf8Preview(fa.text, 48) }))
            : [],
          stats: ws.ledger.stats,
          targetGroups: Array.isArray(ws.ledger.targetGroups)
            ? ws.ledger.targetGroups.map((g) => ({
                ...g,
                dailyMentions: Array.isArray(g.dailyMentions)
                  ? g.dailyMentions.map((m) => ({
                      id: m.id,
                      date: m.date,
                      score: m.score,
                      title: clipUtf8Preview(m.title, 24),
                    }))
                  : [],
              }))
            : ws.ledger.targetGroups,
          scoreTimeline: Array.isArray(ws.ledger.scoreTimeline)
            ? ws.ledger.scoreTimeline.map((st) => ({
                date: st.date,
                score: st.score,
                title: clipUtf8Preview(st.title, 24),
              }))
            : [],
          pendingSuggestions: ws.ledger.pendingSuggestions,
          latestDailySummary: ws.ledger.latestDailySummary,
          judgments: Array.isArray(ws.ledger.judgments)
            ? ws.ledger.judgments.map((j) => ({
                ...j,
                conclusion: clipUtf8Preview(j.conclusion, 60),
                hypotheses: [],
                hypothesesCount: Array.isArray(j.hypotheses) ? j.hypotheses.length : 0,
                subsections: [],
                subsectionsCount: Array.isArray(j.subsections) ? j.subsections.length : 0,
                rawMarkdown: '',
                detailOmitted: true,
              }))
            : [],
          backfills: Array.isArray(ws.ledger.backfills)
            ? ws.ledger.backfills.map((b) => ({
                ...b,
                subsections: [],
                subsectionsCount: Array.isArray(b.subsections) ? b.subsections.length : 0,
                rawMarkdown: '',
                detailOmitted: true,
              }))
            : [],
          dailyReviews: Array.isArray(ws.ledger.dailyReviews)
            ? ws.ledger.dailyReviews.map((d, i) => {
                const shortTitle = clipUtf8Preview(d.title, 42);
                const subLen = Array.isArray(d.subsections) ? d.subsections.length : 0;
                const ancLen = Array.isArray(d.anchorChecks) ? d.anchorChecks.length : 0;
                const credLen = Array.isArray(d.credibilityEntries) ? d.credibilityEntries.length : 0;
                return {
                  id: d.id,
                  type: d.type,
                  date: d.date,
                  title: shortTitle,
                  fullTitle: i < 2 ? d.fullTitle : '',
                  anchor: d.anchor,
                  score: d.score,
                  marketState: clipUtf8Preview(d.marketState, 36),
                  nextAnchors: i < 2 && Array.isArray(d.nextAnchors) ? d.nextAnchors : [],
                  ...(i < 2 && d.nextAnchorDate ? { nextAnchorDate: d.nextAnchorDate } : {}),
                  ...(i < 2 && d.windowRules ? { windowRules: d.windowRules } : {}),
                  gaps: i < 2 && Array.isArray(d.gaps) ? d.gaps : [],
                  pendingOptNote: i < 2 ? clipUtf8Preview(d.pendingOptNote, 60) : '',
                  anchorChecks: [],
                  anchorChecksCount: ancLen,
                  credibilityEntries: [],
                  credibilityEntriesCount: credLen,
                  subsections: [],
                  subsectionsCount: subLen,
                  references: i < 2 ? d.references : { methodIds: [], cognitionIds: [], conflictIds: [] },
                  startLine: d.startLine,
                  endLine: d.endLine,
                  rawMarkdown: '',
                  detailOmitted: true,
                };
              })
            : [],
        }
      : ws.ledger,
  };
}

function projectLiteWorkspace(ws) {
  if (!ws || typeof ws !== 'object') return ws;
  const stripCard = (c) => {
    if (!c || typeof c !== 'object') return c;
    const rawLen = typeof c.rawMarkdown === 'string' ? c.rawMarkdown.length : 0;
    return {
      ...c,
      rawMarkdown: '',
      rawMarkdownOmitted: true,
      rawMarkdownLength: rawLen,
    };
  };
  const stripLedgerEntry = (e) => {
    if (!e || typeof e !== 'object') return e;
    const rawSource = typeof e.rawMarkdown === 'string' ? e.rawMarkdown : typeof e.rawContent === 'string' ? e.rawContent : '';
    const rawLen = rawSource.length;
    const nextSubsections = Array.isArray(e.subsections)
      ? e.subsections.map((s) =>
          s && typeof s === 'object'
            ? {
                ...s,
                content: '',
                contentOmitted: true,
                contentLength: typeof s.content === 'string' ? s.content.length : 0,
              }
            : s
        )
      : e.subsections;
    return {
      ...e,
      ...(Array.isArray(e.subsections) ? { subsections: nextSubsections, subsectionsCount: e.subsections.length } : {}),
      rawMarkdown: '',
      rawMarkdownOmitted: true,
      rawMarkdownLength: rawLen,
      rawContent: '',
      rawContentOmitted: true,
      rawContentLength: rawLen,
    };
  };
  return {
    ...ws,
    lite: true,
    methodology: ws.methodology
      ? {
          ...ws.methodology,
          cards: Array.isArray(ws.methodology.cards) ? ws.methodology.cards.map(stripCard) : [],
          conflicts: Array.isArray(ws.methodology.conflicts) ? ws.methodology.conflicts.map(stripCard) : [],
        }
      : ws.methodology,
    cognition: ws.cognition
      ? {
          ...ws.cognition,
          cards: Array.isArray(ws.cognition.cards) ? ws.cognition.cards.map(stripCard) : [],
        }
      : ws.cognition,
    ledger: ws.ledger
      ? {
          ...ws.ledger,
          judgments: Array.isArray(ws.ledger.judgments) ? ws.ledger.judgments.map(stripLedgerEntry) : [],
          dailyReviews: Array.isArray(ws.ledger.dailyReviews) ? ws.ledger.dailyReviews.map(stripLedgerEntry) : [],
          backfills: Array.isArray(ws.ledger.backfills) ? ws.ledger.backfills.map(stripLedgerEntry) : [],
        }
      : ws.ledger,
  };
}

function pad2(n) {
  return String(Number(n)).padStart(2, '0');
}

const V4_SUBSYSTEM_DEFINITIONS = {
  S1: { code: 'S1', label: '宏观与资产配置', labelEn: 'Macro & Allocation', domains: ['macro', 'asset_allocation', 'policy_event'] },
  S2: { code: 'S2', label: '产业与基本面穿透', labelEn: 'Industry & Forensics', domains: ['industry_research', 'valuation', 'financial_forensics'] },
  S3: { code: 'S3', label: '价格行为与微观结构', labelEn: 'Price Action & Microstructure', domains: ['technical', 'trend_trading', 'quant', 'derivatives'] },
  S4: { code: 'S4', label: '短线情绪与游资周期', labelEn: 'Sentiment & Tape Cycle', domains: ['short_term_sentiment'] },
  S5: { code: 'S5', label: '行为金融与风控工程', labelEn: 'Behavioral & Risk Eng', domains: ['behavioral', 'risk_position'] },
};

function deriveV4CardMeta(fm) {
  const rawSubs = [];
  const parseSubCode = (val) => {
    const s = String(val || '').trim().toUpperCase();
    // 严格词边界匹配 S1-S5，防止 S10/S12 等非法码被前缀误匹配为 S1
    const m = s.match(/^(S[1-5])(?:$|[\s:：._\-/])/);
    return m ? m[1] : null;
  };
  if (Array.isArray(fm?.subsystems)) {
    for (const s of fm.subsystems) {
      const code = parseSubCode(s);
      if (code) rawSubs.push(code);
    }
  } else if (typeof fm?.subsystem === 'string' && fm.subsystem.trim()) {
    const code = parseSubCode(fm.subsystem);
    if (code) rawSubs.push(code);
  }

  let subsystems = [...new Set(rawSubs)].sort();
  let subsystemSource = subsystems.length > 0 ? 'frontmatter' : 'unmapped';

  if (subsystems.length === 0) {
    const domains = Array.isArray(fm?.domains) ? fm.domains : [];
    const derived = new Set();
    for (const d of domains) {
      for (const [code, def] of Object.entries(V4_SUBSYSTEM_DEFINITIONS)) {
        if (def.domains.includes(d)) derived.add(code);
      }
    }
    if (derived.size > 0) {
      subsystems = [...derived].sort();
      subsystemSource = 'derived_domain';
    }
  }

  const rawRat = fm?.hlg_rationale && typeof fm.hlg_rationale === 'object' && !Array.isArray(fm.hlg_rationale) ? fm.hlg_rationale : null;
  const strictNonEmptyStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const hlgRationale = rawRat
    ? {
        mechanism: strictNonEmptyStr(rawRat.mechanism),
        preconditions: Array.isArray(rawRat.preconditions)
          ? rawRat.preconditions.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
          : typeof rawRat.preconditions === 'string' && rawRat.preconditions.trim()
          ? [rawRat.preconditions.trim()]
          : [],
        invalidationTrigger: strictNonEmptyStr(rawRat.invalidation_trigger) || strictNonEmptyStr(rawRat.invalidationTrigger),
        evidenceRefs: Array.isArray(rawRat.evidence_refs)
          ? rawRat.evidence_refs.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)
          : [],
        verifiedAt: strictNonEmptyStr(rawRat.verified_at),
      }
    : null;

  const hlgMissingFields = [];
  if (hlgRationale) {
    if (!hlgRationale.mechanism) hlgMissingFields.push('mechanism');
    if (hlgRationale.preconditions.length === 0) hlgMissingFields.push('preconditions');
    if (!hlgRationale.invalidationTrigger) hlgMissingFields.push('invalidationTrigger');
  }

  const playbookRefs = Array.isArray(fm?.playbook_refs)
    ? fm.playbook_refs.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  return {
    subsystems,
    subsystemSource,
    hlgRationale,
    hlgMissingFields,
    playbookRefs,
    researchOnly: Boolean(hlgRationale && hlgMissingFields.length > 0),
  };
}

function uniqueSorted(arr) {
  return [...new Set(arr)].sort();
}

function listMdFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .map((f) => path.join(dir, f));
}

function readJsonlSafe(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const out = [];
  for (const line of fs.readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t));
    } catch {
      // skip malformed line
    }
  }
  return out;
}

function parseBoldBulletLines(sectionText) {
  const out = [];
  if (!sectionText) return out;
  for (const line of String(sectionText).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^- \*\*(.+?)\*\*[：:]\s*([\s\S]*)$/);
    if (m) {
      out.push({ label: m[1].trim(), content: m[2].trim(), line: 0 });
    } else if (trimmed.startsWith('- ')) {
      const body = trimmed.slice(2);
      const colonIdx = body.search(/[：:]/);
      if (colonIdx !== -1 && colonIdx <= 48) {
        out.push({ label: body.slice(0, colonIdx).trim(), content: body.slice(colonIdx + 1).trim(), line: 0 });
      } else {
        out.push({ label: '记录', content: body.trim(), line: 0 });
      }
    } else if (out.length > 0) {
      out[out.length - 1].content += `\n${line}`;
    }
  }
  return out;
}

function buildBacklinks(methodology, cognition, ledger) {
  const methodBacklinks = {};
  const cognitionBacklinks = {};

  const pushMap = (map, key, item) => {
    if (!map[key]) map[key] = [];
    map[key].push(item);
  };

  for (const card of methodology.cards) {
    for (const target of card.references.methodIds) {
      pushMap(methodBacklinks, target, { type: 'methodology', id: card.id, label: `卡片 ${card.id} | ${card.title}` });
    }
    for (const target of card.references.cognitionIds) {
      pushMap(cognitionBacklinks, target, { type: 'methodology', id: card.id, label: `卡片 ${card.id} | ${card.title}` });
    }
  }

  for (const conf of methodology.conflicts) {
    for (const target of conf.relatedMethodIds) {
      pushMap(methodBacklinks, target, { type: 'conflict', id: String(conf.id), label: `冲突 ${conf.id}：${conf.title}` });
    }
    for (const target of conf.relatedCognitionIds) {
      pushMap(cognitionBacklinks, target, { type: 'conflict', id: String(conf.id), label: `冲突 ${conf.id}：${conf.title}` });
    }
  }

  for (const card of cognition.cards) {
    for (const target of card.references.methodIds) {
      pushMap(methodBacklinks, target, { type: 'cognition', id: card.id, label: `认知卡 ${card.id} | ${card.title}` });
    }
    for (const target of card.references.cognitionIds) {
      pushMap(cognitionBacklinks, target, { type: 'cognition', id: card.id, label: `认知卡 ${card.id} | ${card.title}` });
    }
  }

  for (const j of ledger.judgments) {
    for (const target of j.references.methodIds) {
      pushMap(methodBacklinks, target, { type: 'judgment', id: j.id, label: `研判 ${j.recordKey} · ${j.target}` });
    }
    for (const target of j.references.cognitionIds) {
      pushMap(cognitionBacklinks, target, { type: 'judgment', id: j.id, label: `研判 ${j.recordKey} · ${j.target}` });
    }
  }

  for (const d of ledger.dailyReviews) {
    for (const target of d.references.methodIds) {
      pushMap(methodBacklinks, target, { type: 'daily', id: d.id, label: `日度复盘 ${d.date} · ${d.title}` });
    }
    for (const target of d.references.cognitionIds) {
      pushMap(cognitionBacklinks, target, { type: 'daily', id: d.id, label: `日度复盘 ${d.date} · ${d.title}` });
    }
  }

  return { methodBacklinks, cognitionBacklinks };
}

function listEvidenceFilesForRoot(projectRoot) {
  const reviewCandidate = path.join(projectRoot, '日度复盘工作台_2026-11-23');
  const reviewDir = fs.existsSync(reviewCandidate)
    ? reviewCandidate
    : path.join(projectRoot, '复盘证据工作台');
  if (!fs.existsSync(reviewDir)) return [];
  return fs
    .readdirSync(reviewDir)
    .filter((f) => f.endsWith('.json'))
    .map((name) => {
      const fullPath = path.join(reviewDir, name);
      let summary = {};
      try {
        const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8').replace(/^\uFEFF/, ''));
        summary = {
          review_date: parsed.review_date || '',
          mode: parsed.mode || '',
          factCount: Array.isArray(parsed.facts) ? parsed.facts.length : 0,
        };
      } catch {
        summary = { parseError: true };
      }
      return { name, ...summary };
    });
}

function reconstructMethodRawMarkdown(fm, fields, reviewLogs) {
  const numStr = pad3(fm.num);
  const heading = fm.legacy_meta?.raw_heading || `## 卡片 ${numStr} | ${fm.title}`;
  const lines = [heading];
  if (fields.coreThesis) lines.push(`- 核心论断：${fields.coreThesis}`);
  if (fields.logicChain) lines.push(`- 逻辑链条：${fields.logicChain}`);
  if (fields.applicableConditions) lines.push(`- 适用条件：${fields.applicableConditions}`);
  if (fields.invalidationSignals) lines.push(`- 失效信号：${fields.invalidationSignals}`);
  if (fields.historicalCases) lines.push(`- 历史案例：${fields.historicalCases}`);
  if (fields.credibilityRaw) lines.push(`- 可信度：${fields.credibilityRaw}`);
  if (fields.source) lines.push(`- 来源：${fields.source}`);
  for (const am of fields.amendments) {
    lines.push(`- ${am.label}：${am.content}`);
  }
  for (const ex of fields.otherFields) {
    lines.push(`- ${ex.label}：${ex.content}`);
  }
  for (const rl of reviewLogs) {
    lines.push(rl.rawLine || `- ${rl.label}：${rl.content}`);
  }
  return lines.join('\n');
}

function reconstructCognitionRawMarkdown(fm, fields) {
  const numStr = pad3(fm.num);
  const heading = fm.legacy_meta?.raw_heading || `## 认知卡 ${numStr} | ${fm.title}`;
  const lines = [heading];
  if (fields.facts) lines.push(`- 事实/要点：${fields.facts}`);
  if (fields.source) lines.push(`- 来源：${fields.source}`);
  if (fields.evidenceLevelRaw) lines.push(`- 证据等级：${fields.evidenceLevelRaw}`);
  if (fields.industryImplications) lines.push(`- 产业含义（分析）：${fields.industryImplications}`);
  if (fields.aShareMapping) lines.push(`- A股映射（分析）：${fields.aShareMapping}`);
  if (fields.confidence) lines.push(`- 置信度：${fields.confidence}`);
  if (fields.invalidationConditions) lines.push(`- 失效/更新条件：${fields.invalidationConditions}`);
  if (fields.relatedRaw) lines.push(`- ${fields.relatedRaw}`);
  for (const am of fields.amendments) {
    lines.push(`- ${am.label}：${am.content}`);
  }
  if (fields.updateLog) lines.push(`- 更新日志：${fields.updateLog}`);
  for (const ex of fields.otherFields) {
    lines.push(`- ${ex.label}：${ex.content}`);
  }
  return lines.join('\n');
}

/**
 * 加载 KB v2 工作空间，组装 100% WorkspaceData 兼容结构 + 增量 v2 字段
 */
function syncPrimaryKnowledgeIndex(kbDir, options) {
  const resolvedKbDir = kb.resolveAuthoritativeKbDir(kbDir);
  const result = kb.syncKbToSqlite(resolvedKbDir, options);
  if (result.wroteDb) {
    invalidateWorkspaceCache('kb_sync', null, { emit: false });
  }
  return result;
}

function loadKbV2Workspace(kbDir, projectRoot, { skipSqliteSync = false, readOnly = false, syncIfNeeded = false, now = new Date() } = {}) {
  const today = todayCnDate(now);
  const resolvedKbDir = kb.resolveAuthoritativeKbDir(kbDir);
  const resolvedRoot = path.resolve(projectRoot || path.dirname(resolvedKbDir));
  const currentDir = path.join(resolvedRoot, '现行三库');

  // 1. 纯读零写路径：
  // - readOnly / skipSqliteSync 路径（如 GET /api/workspace 与 GET /api/audit）：严格以 readOnly 打开现有 SQLite，零写事务零 WAL checkpoint；
  // - 常规 loadWorkspace() 在缓存未命中（例如外部直接落盘新 .md 卡片）时，调用 syncPrimaryKnowledgeIndex：
  //   其内置零写只读短路（无文件变更时 0 次 SQLite 写事务），仅在磁盘确实有新增/修改卡片时做增量对账以保持 FTS5 同步。
  let syncRes = {};
  let roHandle = kb.openReadyKbDatabaseReadOnly(resolvedKbDir);
  if (!readOnly && !skipSqliteSync && kb.isNativeSqliteAvailable() && fs.existsSync(path.join(resolvedKbDir, 'kb.manifest.yaml'))) {
    if (roHandle.db) {
      try { roHandle.db.close(); } catch { /* ignore */ }
    }
    syncRes = syncPrimaryKnowledgeIndex(resolvedKbDir, { forceRebuild: false, refreshTopics: false });
    roHandle = kb.openReadyKbDatabaseReadOnly(resolvedKbDir);
  }
  const sqliteAvailable = Boolean(roHandle.db);

  // 2. 读取元数据（manifest / registry / legacy-headers / research-archives）
  const manifestPath = path.join(resolvedKbDir, 'kb.manifest.yaml');
  const manifest = fs.existsSync(manifestPath)
    ? kb.parseYamlLines(fs.readFileSync(manifestPath, 'utf8'))
    : {};

  const registryPath = path.join(resolvedKbDir, 'meta', 'registry.yaml');
  const registry = fs.existsSync(registryPath)
    ? kb.parseYamlLines(fs.readFileSync(registryPath, 'utf8'))
    : {};

  const legacyHeadersPath = path.join(resolvedKbDir, 'meta', 'legacy-headers.json');
  const legacyHeaders = fs.existsSync(legacyHeadersPath)
    ? JSON.parse(fs.readFileSync(legacyHeadersPath, 'utf8'))
    : {};

  const archivesPath = path.join(resolvedKbDir, 'meta', 'research-archives.yaml');
  let researchArchives = [];
  if (fs.existsSync(archivesPath)) {
    const parsedArch = kb.parseYamlLines(fs.readFileSync(archivesPath, 'utf8'));
    if (Array.isArray(parsedArch.archives)) {
      researchArchives = parsedArch.archives.map((a) => ({
        date: a.date || '',
        title: a.title || '',
        relativePath: a.relativePath || '',
        exists: a.relativePath ? fs.existsSync(path.resolve(currentDir, a.relativePath)) : false,
        summary: a.summary || '',
      }));
    }
  }

  // 3. 读取独立事件流（review-log.jsonl & ingestion-log.jsonl）
  const allReviewEvents = readJsonlSafe(path.join(resolvedKbDir, 'events', 'review-log.jsonl')).map(require('./kb/kb-review.cjs').projectReviewEvent);
  const reviewsByCard = new Map();
  for (const ev of allReviewEvents) {
    if (!ev || !ev.card_id) continue;
    if (!reviewsByCard.has(ev.card_id)) reviewsByCard.set(ev.card_id, []);
    reviewsByCard.get(ev.card_id).push(ev);
  }

  for (const list of reviewsByCard.values()) {
    list.sort((a,b) => String(a.date || '').localeCompare(String(b.date || '')) ||
      (Number(a.revision || 0) - Number(b.revision || 0)) ||
      String(a.event_id || '').localeCompare(String(b.event_id || ''), 'en', { numeric: true }));
  }
  const allIngestionLogs = readJsonlSafe(path.join(resolvedKbDir, 'events', 'ingestion-log.jsonl'));
  const methodIngestionLogs = allIngestionLogs
    .filter((l) => l.library === 'methodology')
    .map((l) => ({
      title: l.title || '',
      anchor: l.anchor || '',
      startLine: Number(l.startLine || 1),
      content: l.content || '',
    }));
  const cogUpdateLogs = allIngestionLogs
    .filter((l) => l.library === 'cognition')
    .map((l) => ({
      title: l.title || '',
      content: l.content || '',
      startLine: Number(l.startLine || 1),
    }));

  // 4. 从 SQLite 读取图谱边与索引统计（或在无 SQLite 时由内存文件推导）
  const outEdgesByCard = new Map();
  const inEdgesByCard = new Map();
  const cardMetaById = new Map();
  let dbEdgeCount = 0;
  let dbTagCount = 0;
  let dbEntityCount = 0;

  if (roHandle.db) {
    const db = roHandle.db;
    try {
      for (const row of db.prepare('SELECT id, kind, num, title, status, independent_chains, verification_tier FROM cards').all()) {
        cardMetaById.set(row.id, row);
      }
      const edges = db.prepare('SELECT source_id, edge_type, target_id, note FROM edges').all();
      dbEdgeCount = edges.length;
      for (const e of edges) {
        if (!outEdgesByCard.has(e.source_id)) outEdgesByCard.set(e.source_id, []);
        outEdgesByCard.get(e.source_id).push(e);
        if (!inEdgesByCard.has(e.target_id)) inEdgesByCard.set(e.target_id, []);
        inEdgesByCard.get(e.target_id).push(e);
      }
      dbTagCount = db.prepare('SELECT COUNT(*) AS cnt FROM card_tags').get().cnt;
      dbEntityCount = db.prepare('SELECT COUNT(*) AS cnt FROM card_entities').get().cnt;
    } finally {
      try { db.close(); } catch { /* ignore */ }
    }
  }

  // 5. 先读取全部原始卡片文件（供构建 cardMetaById 兜底与组装 WorkspaceData）
  const methodFilePaths = listMdFiles(path.join(resolvedKbDir, 'cards', 'methodology'));
  const conflictFilePaths = listMdFiles(path.join(resolvedKbDir, 'cards', 'conflicts'));
  const cogFilePaths = listMdFiles(path.join(resolvedKbDir, 'cards', 'cognition'));

  const rawMethodDocs = methodFilePaths.map((f) => {
    const raw = fs.readFileSync(f, 'utf8');
    return { absPath: f, relPath: path.relative(resolvedKbDir, f).replace(/\\/g, '/'), raw, ...kb.parseFrontmatter(raw) };
  });
  const rawConflictDocs = conflictFilePaths.map((f) => {
    const raw = fs.readFileSync(f, 'utf8');
    return { absPath: f, relPath: path.relative(resolvedKbDir, f).replace(/\\/g, '/'), raw, ...kb.parseFrontmatter(raw) };
  });
  const rawCogDocs = cogFilePaths.map((f) => {
    const raw = fs.readFileSync(f, 'utf8');
    return { absPath: f, relPath: path.relative(resolvedKbDir, f).replace(/\\/g, '/'), raw, ...kb.parseFrontmatter(raw) };
  });

  if (!sqliteAvailable) {
    for (const [kind, docs] of [
      ['methodology', rawMethodDocs],
      ['conflict', rawConflictDocs],
      ['cognition', rawCogDocs],
    ]) {
      for (const doc of docs) {
        const fm = doc.frontmatter;
        const id = String(fm.id || '');
        if (!id) continue;
        cardMetaById.set(id, {
          id,
          kind,
          num: Number(fm.num || 0),
          title: String(fm.title || ''),
          status: String(fm.status || 'active'),
          independent_chains: Number(fm.epistemic?.independent_chains || 0),
          verification_tier: fm.epistemic?.verification_tier || null,
        });
        for (const rel of fm.relations || []) {
          if (!rel || !rel.type || !rel.target) continue;
          const e = { source_id: id, edge_type: rel.type, target_id: rel.target, note: rel.note || '' };
          dbEdgeCount++;
          if (!outEdgesByCard.has(id)) outEdgesByCard.set(id, []);
          outEdgesByCard.get(id).push(e);
          if (!inEdgesByCard.has(rel.target)) inEdgesByCard.set(rel.target, []);
          inEdgesByCard.get(rel.target).push(e);
        }
        dbTagCount +=
          (fm.domains?.length || 0) +
          (fm.regimes?.length || 0) +
          (fm.horizons?.length || 0) +
          (fm.asset_classes?.length || 0) +
          (fm.chain_nodes?.length || 0);
        dbEntityCount += fm.tickers?.length || 0;
      }
    }
  }

  const buildEnrichedEdges = (kbId) => {
    const out = (outEdgesByCard.get(kbId) || []).map((e) => {
      const targetMeta = cardMetaById.get(e.target_id);
      return {
        direction: 'out',
        type: e.edge_type,
        target: e.target_id,
        targetLegacyId: kb.toLegacyId(e.target_id, targetMeta?.num),
        targetTitle: targetMeta?.title || '',
        note: e.note || '',
      };
    });
    const inc = (inEdgesByCard.get(kbId) || []).map((e) => {
      const srcMeta = cardMetaById.get(e.source_id);
      return {
        direction: 'in',
        type: e.edge_type,
        target: e.source_id,
        targetLegacyId: kb.toLegacyId(e.source_id, srcMeta?.num),
        targetTitle: srcMeta?.title || '',
        note: e.note || '',
      };
    });
    return [...out, ...inc];
  };

  // 6. 解析台账（仍由 parseLedger 从 现行三库/研判与复盘台账.md 解析；不存在时返回标准空台账）
  const ledgerPath = path.join(currentDir, '研判与复盘台账.md');
  const ledgerRaw = fs.existsSync(ledgerPath)
    ? fs.readFileSync(ledgerPath, 'utf8')
    : '# 研判与复盘台账\n\n> 版本：v1.0。\n';
  const ledger = parseLedger(ledgerRaw);

  // 7. 组装方法论库（MethodologyData）
  rawMethodDocs.sort(
    (a, b) =>
      (a.frontmatter.legacy_meta?.order_in_source || a.frontmatter.num || 0) -
      (b.frontmatter.legacy_meta?.order_in_source || b.frontmatter.num || 0)
  );

  const methodSectionsMap = new Map();
  for (const s of legacyHeaders.methodologySections || []) {
    if (s && s.title && !methodSectionsMap.has(s.title)) {
      methodSectionsMap.set(s.title, {
        title: s.title,
        anchor: s.anchor || `sec-${methodSectionsMap.size + 1}`,
        index: methodSectionsMap.size + 1,
        startLine: Number(s.startLine || 1),
      });
    }
  }

  let methodTotalBytes = 0;
  let methodTotalLines = 0;
  const methodHashAcc = crypto.createHash('sha256');
  const methodCards = [];
  let methodLatestDate = manifest.created_at || '';

  for (const doc of rawMethodDocs) {
    const fm = doc.frontmatter;
    const body = doc.body;
    methodTotalBytes += Buffer.byteLength(doc.raw, 'utf8');
    methodTotalLines += doc.raw.split(/\r?\n/).length;
    methodHashAcc.update(doc.relPath + '\n' + doc.raw + '\n');

    const num = Number(fm.num || 0);
    const id = pad3(num);
    const kbId = String(fm.id || `M:${id}`);
    const sectionTitle = fm.legacy_meta?.original_section || '第一编 未分编';
    if (!methodSectionsMap.has(sectionTitle)) {
      methodSectionsMap.set(sectionTitle, {
        title: sectionTitle,
        anchor: `m-sec-${methodSectionsMap.size + 1}`,
        index: methodSectionsMap.size + 1,
        startLine: 1,
      });
    }
    const secInfo = methodSectionsMap.get(sectionTitle);

    const coreThesis = kb.extractBodySection(body, /^## 核心论断/);
    const logicChain = kb.extractBodySection(body, /^## 逻辑链条/);
    const applicableConditions = kb.extractBodySection(body, /^## 适用条件/);
    const invalidationSignals = kb.extractBodySection(body, /^## 失效信号/);
    const historicalCases = kb.extractBodySection(body, /^## 历史案例/);
    const source = kb.extractBodySection(body, /^## 来源/) || fm.sources_raw || '';
    const amendments = parseBoldBulletLines(kb.extractBodySection(body, /^## 增订记录/));
    const otherFields = parseBoldBulletLines(kb.extractBodySection(body, /^## 附注与补充字段/)).map(({ label, content }) => ({
      label,
      content,
    }));

    const cardReviewsRaw = reviewsByCard.get(kbId) || [];
    const reviewLogs = cardReviewsRaw.map((ev) => ({
      label: ev.raw_label || `复盘记录 ${ev.date || ''}`.trim(),
      date: ev.date || '',
      content: ev.note || '',
      line: Number(ev.source_line || 0),
      rawLine: ev.raw_line || '',
      recordedAt: ev.recorded_at || ev.recordedAt || null,
      asKnownAt: ev.as_known_at || ev.asKnownAt || null,
      eventId: ev.event_id || null,
      purpose: ev.purpose || ev.event_type || null,
    }));

    const credibilityScore =
      fm.legacy_credibility && typeof fm.legacy_credibility.score === 'number'
        ? fm.legacy_credibility.score
        : null;
    const credibilityRaw =
      fm.legacy_credibility?.raw || (credibilityScore !== null ? String(credibilityScore) : '');

    const rawMarkdown = reconstructMethodRawMarkdown(
      fm,
      {
        coreThesis,
        logicChain,
        applicableConditions,
        invalidationSignals,
        historicalCases,
        credibilityRaw,
        source,
        amendments,
        otherFields,
      },
      reviewLogs
    );

    const refs = extractReferences(rawMarkdown);
    const mRefSet = new Set(refs.methodIds.filter((x) => x !== id));
    const cRefSet = new Set(refs.cognitionIds);
    const cfRefSet = new Set(refs.conflictIds);
    for (const rel of fm.relations || []) {
      if (!rel || !rel.target) continue;
      if (rel.target.startsWith('M:') && rel.target !== kbId) mRefSet.add(pad3(rel.target.slice(2)));
      else if (rel.target.startsWith('C:')) cRefSet.add(pad3(rel.target.slice(2)));
      else if (rel.target.startsWith('CF:')) cfRefSet.add(String(Number(rel.target.slice(3))));
    }

    const title = String(fm.title || '');
    const sysMatch = title.match(/^([^（(：:]+?)(?:[（(](.+)[）)]|[：:](.+))$/);
    const system = fm.legacy_meta?.system || (sysMatch ? sysMatch[1].trim() : sectionTitle.replace(/^第.+?编\s*/, '').split('（')[0].trim());
    const topic = sysMatch ? (sysMatch[2] || sysMatch[3] || title).trim() : title;

    const status = String(fm.status || 'active');
    const isRevoked = status === 'revoked' || fm.card_kind === 'tombstone';
    const isArchived = status === 'dormant_archived' || Boolean(fm.legacy_credibility?.archived_flag);
    const isHighPaused = Boolean(fm.legacy_credibility?.high_paused);
    const isPendingVerify = Boolean(fm.epistemic?.pending_verify);
    const isPendingRetire = !isArchived && (status === 'pending_retire' || (credibilityScore !== null && credibilityScore < 0.3));

    const chainSet = new Set(cardReviewsRaw.filter((event) => event.evidence_verified !== false && event.verdict !== 'note_only' && event.ledger_ref)
      .map((event) => event.evidence_chain_id).filter(Boolean));
    const independentChains = fm.epistemic?.independent_chains ?? chainSet.size;

    if (fm.updated_at && fm.updated_at > methodLatestDate) methodLatestDate = fm.updated_at;

    methodCards.push({
      id,
      num,
      rawHeading: fm.legacy_meta?.raw_heading || `## 卡片 ${id} | ${title}`,
      title,
      system,
      topic,
      batchTag: fm.legacy_meta?.batch_tag || '',
      sectionTitle,
      sectionIndex: secInfo.index,
      anchorId: fm.legacy_meta?.anchor_id || `method-${id}`,
      startLine: Number(fm.legacy_meta?.source_start_line || 1),
      endLine: Number(fm.legacy_meta?.source_end_line || 1),
      coreThesis,
      logicChain,
      applicableConditions,
      invalidationSignals,
      historicalCases,
      credibilityRaw,
      credibilityScore,
      source,
      otherFields,
      isRevoked,
      isArchived,
      isHighPaused,
      isPendingVerify,
      isPendingRetire,
      amendments,
      reviewLogs: reviewLogs.map(({ rawLine, ...rest }) => rest),
      references: {
        methodIds: uniqueSorted([...mRefSet]),
        cognitionIds: uniqueSorted([...cRefSet]),
        conflictIds: [...cfRefSet].sort((a, b) => Number(a) - Number(b)),
      },
      rawMarkdown,
      v2Meta: {
        kbId,
        filePath: doc.relPath,
        fileSha256: sha256(doc.raw),
        cardKind: fm.card_kind || 'framework',
        ingestedDate: fm.ingested_at || fm.created_at || null,
        publishDate: fm.publish_date || null,
        publishedAt: fm.published_at || null,
        acquiredAt: fm.acquired_at || null,
        status,
        domains: Array.isArray(fm.domains) ? fm.domains : [],
        regimes: Array.isArray(fm.regimes) ? fm.regimes : [],
        horizons: Array.isArray(fm.horizons) ? fm.horizons : [],
        assetClasses: Array.isArray(fm.asset_classes) ? fm.asset_classes : [],
        tickers: Array.isArray(fm.tickers) ? fm.tickers : [],
        verificationTier: fm.epistemic?.verification_tier || 'unverified',
        independentChains,
        reviewEventCount: cardReviewsRaw.length,
        enrichmentStatus: fm.legacy_meta?.enrichment_status || 'raw_migrated',
        updatedAt: fm.updated_at || fm.created_at || null,
        relations: buildEnrichedEdges(kbId),
        ...deriveV4CardMeta(fm),
      },
    });
  }

  rawConflictDocs.sort((a, b) => Number(a.frontmatter.num || 0) - Number(b.frontmatter.num || 0));
  const conflicts = rawConflictDocs.map((doc) => {
    const fm = doc.frontmatter;
    const body = doc.body;
    methodTotalBytes += Buffer.byteLength(doc.raw, 'utf8');
    methodTotalLines += doc.raw.split(/\r?\n/).length;
    methodHashAcc.update(doc.relPath + '\n' + doc.raw + '\n');

    const num = Number(fm.num || 0);
    const sides = kb.extractBodySection(body, /^## 冲突双方/);
    const conflictPoint = kb.extractBodySection(body, /^## 冲突点/);
    const resolution = kb.conflictDecision(body);
    const rawHeading = fm.legacy_meta?.raw_heading || `## 冲突 ${num}：${fm.title || ''}`;
    const rawMarkdown = [
      rawHeading,
      sides ? `- 双方：${sides}` : null,
      conflictPoint ? `- 冲突点：${conflictPoint}` : null,
      resolution ? `- 折中思路：${resolution}` : null,
    ]
      .filter(Boolean)
      .join('\n');

    const refs = extractReferences(rawMarkdown);
    const mSet = new Set(refs.methodIds);
    const cSet = new Set(refs.cognitionIds);
    for (const rel of fm.relations || []) {
      if (rel?.target?.startsWith('M:')) mSet.add(pad3(rel.target.slice(2)));
      if (rel?.target?.startsWith('C:')) cSet.add(pad3(rel.target.slice(2)));
    }

    return {
      id: num,
      anchorId: fm.legacy_meta?.anchor_id || `conflict-${num}`,
      rawHeading,
      title: String(fm.title || ''),
      versionTag: fm.version_tag || '',
      sides,
      conflictPoint,
      resolution,
      relatedMethodIds: uniqueSorted([...mSet]),
      relatedCognitionIds: uniqueSorted([...cSet]),
      startLine: Number(fm.legacy_meta?.source_start_line || 1),
      endLine: Number(fm.legacy_meta?.source_end_line || 1),
      rawMarkdown,
      v2Meta: {
        kbId: String(fm.id || `CF:${pad2(num)}`),
        filePath: doc.relPath,
        fileSha256: sha256(doc.raw),
        status: fm.status || 'open',
        relations: buildEnrichedEdges(String(fm.id || `CF:${pad2(num)}`)),
      },
    };
  });

  const reservedMissing = Array.isArray(registry?.methodology?.reserved_missing)
    ? uniqueSorted(registry.methodology.reserved_missing.map((x) => pad3(x)))
    : [];
  const activeMethodCards = methodCards.filter((c) => !c.isRevoked);
  const maxMethodNum = methodCards.reduce((acc, c) => Math.max(acc, c.num), 0);
  const maxConflictNum = conflicts.reduce((acc, c) => Math.max(acc, c.id), 0);
  const presentMNums = new Set(methodCards.map((c) => c.num).filter((n) => n > 0));
  const reservedMNums = new Set(reservedMissing.map((x) => Number(x)).filter((n) => n > 0));
  const numberGaps = [];
  if (methodCards.length > 0 && maxMethodNum > 0) {
    for (let n = 1; n <= maxMethodNum; n++) {
      if (!presentMNums.has(n)) numberGaps.push(pad3(n));
    }
  }
  const declaredMissing = uniqueSorted([...reservedMissing, ...numberGaps]);
  const allocation = require('./kb/kb-identities.cjs').readWater(resolvedKbDir);
  let nextMethodNum = Math.max(maxMethodNum, allocation.highWater.M) + 1;
  while (presentMNums.has(nextMethodNum) || reservedMNums.has(nextMethodNum)) nextMethodNum++;

  const methodVersion =
    legacyHeaders.sourceBaseline?.methodology?.version ||
    manifest.source_baseline?.methodology_version ||
    'v2.0';
  const cogVersion =
    legacyHeaders.sourceBaseline?.cognition?.version ||
    manifest.source_baseline?.cognition_version ||
    'v2.0';
  const ledgerVersion = ledger.meta?.version || 'v1.0';

  const methodSections = [...methodSectionsMap.values()];
  const methodTocEntries = [
    ...methodSections.map((s) => ({ level: 1, title: s.title, anchor: s.anchor, status: '编目', sourceLine: '—', line: s.startLine })),
    ...methodCards.map((c) => ({ level: 2, title: c.rawHeading.replace(/^## /, ''), anchor: c.anchorId, status: c.v2Meta.status, sourceLine: '—', line: c.startLine })),
    ...conflicts.map((cf) => ({ level: 2, title: cf.rawHeading.replace(/^## /, ''), anchor: cf.anchorId, status: '冲突', sourceLine: '—', line: cf.startLine })),
  ];

  const methodology = {
    meta: {
      version: methodVersion,
      syncDate: legacyHeaders.sourceBaseline?.methodology?.syncDate || methodLatestDate || today,
      latestReviewDate: ledger.stats?.latestDailyDate || '',
      companionLine: `配套现行文件：行业前沿认知库 ${cogVersion}；研判与复盘台账 ${ledgerVersion}（新版多文件卡片库单卡托管）`,
      revisionSummaries: [],
      htmlComment: '',
    },
    fileSize: methodTotalBytes,
    lineCount: methodTotalLines,
    sha256: methodHashAcc.digest('hex'),
    stats: {
      totalTitles: methodCards.length,
      activeCount: activeMethodCards.length,
      revokedCount: methodCards.filter((c) => c.isRevoked).length,
      reservedMissing,
      numberGaps,
      declaredMissing,
      conflictCount: conflicts.length,
      sectionCount: methodSections.length,
      nextCardId: pad3(nextMethodNum),
      nextConflictId: Math.max(maxConflictNum, allocation.highWater.CF) + 1,
      highCredCount: activeMethodCards.filter((c) => (c.credibilityScore ?? 0) >= 0.7).length,
      withReviewsCount: activeMethodCards.filter((c) => c.reviewLogs.length > 0).length,
      pendingVerifyCount: activeMethodCards.filter((c) => c.isPendingVerify).length,
      pendingRetireCount: activeMethodCards.filter((c) => c.isPendingRetire).length,
    },
    sections: methodSections,
    cards: methodCards,
    conflicts,
    ingestionLogs: methodIngestionLogs,
    tocEntries: methodTocEntries,
  };

  // 8. 组装行业前沿认知库（CognitionData）
  rawCogDocs.sort(
    (a, b) =>
      (a.frontmatter.legacy_meta?.order_in_source || a.frontmatter.num || 0) -
      (b.frontmatter.legacy_meta?.order_in_source || b.frontmatter.num || 0)
  );

  const cogBatchesMap = new Map();
  for (const b of legacyHeaders.cognitionBatches || []) {
    if (b && b.title && !cogBatchesMap.has(b.title)) {
      cogBatchesMap.set(b.title, {
        title: b.title,
        anchor: b.anchor || `c-batch-${cogBatchesMap.size + 1}`,
        startLine: Number(b.startLine || 1),
      });
    }
  }

  let cogTotalBytes = 0;
  let cogTotalLines = 0;
  const cogHashAcc = crypto.createHash('sha256');
  const cognitionCards = [];
  let cogLatestDate = manifest.created_at || '';

  for (const doc of rawCogDocs) {
    const fm = doc.frontmatter;
    const body = doc.body;
    cogTotalBytes += Buffer.byteLength(doc.raw, 'utf8');
    cogTotalLines += doc.raw.split(/\r?\n/).length;
    cogHashAcc.update(doc.relPath + '\n' + doc.raw + '\n');

    const num = Number(fm.num || 0);
    const id = pad3(num);
    const kbId = String(fm.id || `C:${id}`);
    const batchTitle = fm.legacy_meta?.original_batch || '第一编 初始认知批次';
    if (!cogBatchesMap.has(batchTitle)) {
      cogBatchesMap.set(batchTitle, {
        title: batchTitle,
        anchor: `c-batch-${cogBatchesMap.size + 1}`,
        startLine: 1,
      });
    }

    const facts = kb.extractBodySection(body, /^## (?:事实与要点|客观事实)/);
    const source = kb.extractBodySection(body, /^## 来源/) || fm.sources_raw || '';
    const industryImplications = kb.extractBodySection(body, /^## 产业含义/);
    const aShareMapping = kb.extractBodySection(body, /^## A股映射/);
    const invalidationConditions = kb.extractBodySection(body, /^## 失效与更新条件/);
    const updateLog = kb.extractBodySection(body, /^## 原卡更新日志/);
    const relatedLines = parseBoldBulletLines(kb.extractBodySection(body, /^## 原文关联说明/));
    const relatedRaw = relatedLines.map((r) => `${r.label}：${r.content}`).join('；');
    const amendments = parseBoldBulletLines(kb.extractBodySection(body, /^## 增订与校准记录/));
    const otherFields = parseBoldBulletLines(kb.extractBodySection(body, /^## 附注与补充字段/)).map(({ label, content }) => ({
      label,
      content,
    }));

    const evidenceLevelRaw = fm.legacy_grade || '';
    const evidenceGrades = Array.isArray(fm.evidence_grades) && fm.evidence_grades.length > 0 ? fm.evidence_grades : [];
    const primaryGrade = fm.primary_grade || evidenceGrades[0] || 'U';
    const confidence = fm.confidence_raw || '';
    const status = String(fm.status || 'active');
    const isArchived = status === 'archived' || status === 'revoked';
    const isPartiallyFalsified = status === 'partially_falsified';

    const outEdges = outEdgesByCard.get(kbId) || [];
    const inEdges = inEdgesByCard.get(kbId) || [];
    const supersededEdge = outEdges.find((e) => e.edge_type === 'superseded_by');
    const updatedToId = supersededEdge ? kb.toLegacyId(supersededEdge.target_id) : null;

    // 收集所有反证卡（入边 partially_falsifies 或出边 partially_falsified_by）
    const refuterMap = new Map();
    for (const e of inEdges) {
      if (e.edge_type === 'partially_falsifies') {
        const meta = cardMetaById.get(e.source_id);
        refuterMap.set(e.source_id, {
          id: e.source_id,
          legacyId: kb.toLegacyId(e.source_id, meta?.num),
          title: meta?.title || '',
          note: e.note || '',
        });
      }
    }
    for (const e of outEdges) {
      if (e.edge_type === 'partially_falsified_by') {
        const meta = cardMetaById.get(e.target_id);
        if (!refuterMap.has(e.target_id)) {
          refuterMap.set(e.target_id, {
            id: e.target_id,
            legacyId: kb.toLegacyId(e.target_id, meta?.num),
            title: meta?.title || '',
            note: e.note || '',
          });
        }
      }
    }

    const validUntil = fm.valid_until || null;
    const nextCheckDate = fm.next_check_date || null;
    const isExpired = Boolean(status === 'active' && validUntil && validUntil < today);
    const isCheckDue = Boolean(status === 'active' && !isExpired && nextCheckDate && nextCheckDate <= today);

    const rawMarkdown = reconstructCognitionRawMarkdown(fm, {
      facts,
      source,
      evidenceLevelRaw,
      industryImplications,
      aShareMapping,
      confidence,
      invalidationConditions,
      relatedRaw,
      amendments,
      updateLog,
      otherFields,
    });

    const refs = extractReferences(rawMarkdown);
    const mRefSet = new Set(refs.methodIds);
    const cRefSet = new Set(refs.cognitionIds.filter((x) => x !== id));
    const cfRefSet = new Set(refs.conflictIds);
    for (const rel of fm.relations || []) {
      if (!rel || !rel.target) continue;
      if (rel.target.startsWith('M:')) mRefSet.add(pad3(rel.target.slice(2)));
      else if (rel.target.startsWith('C:') && rel.target !== kbId) cRefSet.add(pad3(rel.target.slice(2)));
      else if (rel.target.startsWith('CF:')) cfRefSet.add(String(Number(rel.target.slice(3))));
    }

    if (fm.updated_at && fm.updated_at > cogLatestDate) cogLatestDate = fm.updated_at;

    cognitionCards.push({
      id,
      num,
      rawHeading: fm.legacy_meta?.raw_heading || `## 认知卡 ${id} | ${fm.title || ''}`,
      title: String(fm.title || ''),
      ingestedDate: fm.ingested_at || '',
      categoryTag: fm.legacy_meta?.original_category_tag || '',
      batchTitle,
      anchorId: fm.legacy_meta?.anchor_id || `cognition-${id}`,
      startLine: Number(fm.legacy_meta?.source_start_line || 1),
      endLine: Number(fm.legacy_meta?.source_end_line || 1),
      facts,
      source,
      evidenceLevelRaw,
      evidenceGrades,
      primaryGrade,
      industryImplications,
      aShareMapping,
      confidence,
      invalidationConditions,
      updateLog,
      relatedRaw,
      otherFields,
      isArchived,
      isPartiallyFalsified,
      updatedToId,
      amendments,
      references: {
        methodIds: uniqueSorted([...mRefSet]),
        cognitionIds: uniqueSorted([...cRefSet]),
        conflictIds: [...cfRefSet].sort((a, b) => Number(a) - Number(b)),
      },
      rawMarkdown,
      v2Meta: {
        kbId,
        filePath: doc.relPath,
        fileSha256: sha256(doc.raw),
        claimType: fm.claim_type || 'mixed_fact_forecast',
        status,
        eventDate: fm.event_date || null,
        publishDate: fm.publish_date || null,
        publishedAt: fm.published_at || null,
        acquiredAt: fm.acquired_at || null,
        updatedAt: fm.updated_at || fm.ingested_at || null,
        validUntil,
        nextCheckDate,
        isExpired,
        isCheckDue,
        topics: Array.isArray(fm.topics) ? fm.topics : [],
        chainNodes: Array.isArray(fm.chain_nodes) ? fm.chain_nodes : [],
        tickers: Array.isArray(fm.tickers) ? fm.tickers : [],
        relations: buildEnrichedEdges(kbId),
        refuters: [...refuterMap.values()],
        ...deriveV4CardMeta(fm),
      },
    });
  }

  const maxCogNum = cognitionCards.reduce((acc, c) => Math.max(acc, c.num), 0);
  const cogBatches = [...cogBatchesMap.values()];
  const cogTocEntries = [
    ...cogBatches.map((b) => ({ level: 1, title: b.title, anchor: b.anchor, status: '批次', sourceLine: '—', line: b.startLine })),
    ...cognitionCards.map((c) => ({ level: 2, title: c.rawHeading.replace(/^## /, ''), anchor: c.anchorId, status: c.v2Meta.status, sourceLine: '—', line: c.startLine })),
  ];

  const cognition = {
    meta: {
      version: cogVersion,
      syncDate: legacyHeaders.sourceBaseline?.cognition?.syncDate || cogLatestDate || today,
      latestReviewDate: ledger.stats?.latestDailyDate || '',
      companionLine: `配套现行文件：方法论卡片库 ${methodVersion}；研判与复盘台账 ${ledgerVersion}（新版多文件卡片库单卡托管）`,
      revisionSummaries: [],
      htmlComment: '',
    },
    fileSize: cogTotalBytes,
    lineCount: cogTotalLines,
    sha256: cogHashAcc.digest('hex'),
    stats: {
      totalCount: cognitionCards.length,
      nextCardId: pad3(Math.max(maxCogNum, allocation.highWater.C) + 1),
      gradeACount: cognitionCards.filter((c) => c.evidenceGrades.includes('A')).length,
      gradeBCount: cognitionCards.filter((c) => c.evidenceGrades.includes('B')).length,
      gradeCCount: cognitionCards.filter((c) => c.evidenceGrades.includes('C')).length,
      archivedCount: cognitionCards.filter((c) => c.isArchived).length,
      falsifiedCount: cognitionCards.filter((c) => c.isPartiallyFalsified).length,
      withAmendmentsCount: cognitionCards.filter((c) => c.amendments.length > 0).length,
      batchCount: cogBatches.length,
    },
    researchArchives,
    batches: cogBatches,
    cards: cognitionCards,
    updateLogs: cogUpdateLogs,
    tocEntries: cogTocEntries,
  };

  // 9. Backlinks、高频核心卡、活视图 Topics、时效巡检报告、图谱摘要
  const backlinks = buildBacklinks(methodology, cognition, ledger);
  const evidenceFiles = listEvidenceFilesForRoot(resolvedRoot);
  const highFreqCards = methodology.cards
    .filter((c) => !c.isRevoked && c.reviewLogs.length > 0)
    .sort((a, b) => b.reviewLogs.length - a.reviewLogs.length || (b.credibilityScore ?? 0) - (a.credibilityScore ?? 0))
    .map((c) => ({
      id: c.id,
      title: c.title,
      system: c.system,
      credibilityScore: c.credibilityScore,
      credibilityRaw: c.credibilityRaw,
      reviewCount: c.reviewLogs.length,
      latestReviewDate: c.reviewLogs[c.reviewLogs.length - 1]?.date || '',
      latestReviewContent: c.reviewLogs[c.reviewLogs.length - 1]?.content || '',
      isArchived: c.isArchived,
      isHighPaused: c.isHighPaused,
      isPendingRetire: c.isPendingRetire,
    }));

  const topics = skipSqliteSync && !sqliteAvailable ? [] : kb.listTopics(resolvedKbDir);
  const staleReport = skipSqliteSync && !sqliteAvailable ? null : kb.checkStaleCognition(resolvedKbDir, today);
  const kbSummary = {
    nodeCount: methodCards.length + cognitionCards.length + conflicts.length,
    methodCount: methodCards.length,
    cognitionCount: cognitionCards.length,
    conflictCount: conflicts.length,
    byKind: {
      methodology: methodCards.length,
      cognition: cognitionCards.length,
      conflict: conflicts.length,
    },
    edgeCount: dbEdgeCount,
    tagCount: dbTagCount,
    entityCount: dbEntityCount,
    reviewEventCount: allReviewEvents.length,
    topicCount: topics.length,
    sqliteAvailable,
    lastSyncMs: syncRes.elapsedMs || 0,
    lastSyncAt: new Date().toISOString(),
  };

  const subsystemCounts = { S1: 0, S2: 0, S3: 0, S4: 0, S5: 0, unmapped: 0 };
  let withRationaleCount = 0;
  let withPlaybookRefCount = 0;
  for (const c of [...methodCards, ...cognitionCards]) {
    const subs = c.v2Meta?.subsystems || [];
    if (subs.length === 0) subsystemCounts.unmapped += 1;
    else for (const s of subs) if (Object.prototype.hasOwnProperty.call(subsystemCounts, s)) subsystemCounts[s] += 1;
    if (c.v2Meta?.hlgRationale) withRationaleCount += 1;
    if ((c.v2Meta?.playbookRefs || []).length > 0) withPlaybookRefCount += 1;
  }

  return {
    loadedAt: new Date().toISOString(),
    kbMode: 'v2',
    paths: {
      projectRoot: resolvedRoot,
      methodology: path.join(currentDir, '方法论卡片库.md'),
      cognition: path.join(currentDir, '行业前沿认知库.md'),
      ledger: ledgerPath,
      kbDir: resolvedKbDir,
      kbSqlitePath: path.join(resolvedKbDir, '.index', 'knowledge.sqlite'),
    },
    methodology,
    cognition,
    ledger,
    backlinks,
    highFreqCards,
    evidenceFiles,
    kbSummary: {
      ...kbSummary,
      subsystemCounts,
      withRationaleCount,
      withPlaybookRefCount,
    },
    topics,
    staleReport,
  };
}

/**
 * 统一双模工作空间加载入口
 */
function getWorkspaceReadPaths() {
  const projectRoot = getActiveProjectRootReadOnly();
  const currentDir = path.join(projectRoot, '现行三库');
  const reviewDir = path.join(projectRoot, '日度复盘工作台_2026-11-23');
  return {
    projectRoot, currentDir, kbMode: detectKbMode(projectRoot), kbDir: path.join(projectRoot, 'kb'),
    methodology: path.join(currentDir, '方法论卡片库.md'),
    cognition: path.join(currentDir, '行业前沿认知库.md'),
    ledger: path.join(currentDir, '研判与复盘台账.md'),
    reviewWorkbenchDir: fs.existsSync(reviewDir) ? reviewDir : path.join(projectRoot, '复盘证据工作台'),
  };
}

function buildWorkspaceDetailLookup(ws) {
  const methodology = new Map();
  const cognition = new Map();
  const conflict = new Map();
  const judgment = new Map();
  const dailyReview = new Map();
  const backfill = new Map();

  for (const c of ws?.methodology?.cards || []) {
    if (c.id) methodology.set(String(c.id), c);
    if (c.v2Meta?.kbId) methodology.set(String(c.v2Meta.kbId), c);
    if (c.anchorId) methodology.set(String(c.anchorId), c);
  }
  for (const c of ws?.cognition?.cards || []) {
    if (c.id) cognition.set(String(c.id), c);
    if (c.v2Meta?.kbId) cognition.set(String(c.v2Meta.kbId), c);
    if (c.anchorId) cognition.set(String(c.anchorId), c);
  }
  for (const cf of ws?.methodology?.conflicts || []) {
    if (cf.id != null) conflict.set(String(cf.id), cf);
    if (cf.v2Meta?.kbId) conflict.set(String(cf.v2Meta.kbId), cf);
    if (cf.anchorId) conflict.set(String(cf.anchorId), cf);
  }
  for (const j of ws?.ledger?.judgments || []) {
    if (j.id) judgment.set(String(j.id), j);
    if (j.recordKey) {
      judgment.set(String(j.recordKey), j);
      judgment.set(String(j.recordKey).replace(/^#/, ''), j);
    }
    if (j.anchor) judgment.set(String(j.anchor), j);
    if (j.title) judgment.set(String(j.title), j);
  }
  for (const r of ws?.ledger?.dailyReviews || []) {
    if (r.id) dailyReview.set(String(r.id), r);
    if (r.date) {
      dailyReview.set(String(r.date), r);
      dailyReview.set(`daily-${r.date}`, r);
    }
    if (r.anchor) dailyReview.set(String(r.anchor), r);
    if (r.title) dailyReview.set(String(r.title), r);
  }
  for (const b of ws?.ledger?.backfills || []) {
    if (b.id) backfill.set(String(b.id), b);
    if (b.recordKey) {
      backfill.set(String(b.recordKey), b);
      backfill.set(String(b.recordKey).replace(/^#/, ''), b);
    }
    if (b.anchor) backfill.set(String(b.anchor), b);
    if (b.date) backfill.set(String(b.date), b);
    if (b.title) backfill.set(String(b.title), b);
  }
  return { methodology, cognition, conflict, judgment, dailyReview, backfill };
}

function loadWorkspace({
  skipSqliteSync = false,
  readOnly = false,
  context = null,
  lite = false,
  mode = null,
  forceRefresh = false,
  syncIfNeeded = false,
} = {}) {
  const forceProbeReadOnly = process.env.SRW_PROBE_MODE === '1';
  const effectiveReadOnly = Boolean(readOnly || forceProbeReadOnly);
  const effectiveSkipSqliteSync = Boolean(skipSqliteSync || effectiveReadOnly);
  const effectiveSyncIfNeeded = forceProbeReadOnly ? false : Boolean(syncIfNeeded);
  const normalizedMode =
    typeof mode === 'string' && mode.trim().toLowerCase() === 'index'
      ? 'index'
      : lite || (typeof mode === 'string' && mode.trim().toLowerCase() === 'lite')
      ? 'lite'
      : 'full';
  const paths = context?.paths || (effectiveSkipSqliteSync ? getWorkspaceReadPaths() : PATHS);
  const effectiveKbMode = paths.kbMode || detectKbMode(paths.projectRoot);
  const cacheKey = normalizeCacheRootKey(paths.projectRoot, effectiveKbMode);
  const fingerprint = computeWorkspaceFsFingerprint({ ...paths, kbMode: effectiveKbMode });

  if (!forceRefresh && !effectiveSyncIfNeeded) {
    const cached = workspaceSnapshotCache.get(cacheKey);
    if (cached && cached.fingerprint === fingerprint && cached.epoch === workspaceEpoch &&
        (effectiveKbMode !== 'v2' || effectiveSkipSqliteSync || cached.syncChecked)) {
      workspaceCacheStats.hits += 1;
      if (normalizedMode === 'index') {
        if (!cached.indexWorkspace) {
          cached.indexWorkspace = projectIndexWorkspace(cached.workspace);
        }
        return cached.indexWorkspace;
      }
      if (normalizedMode === 'lite') {
        if (!cached.liteWorkspace) {
          cached.liteWorkspace = projectLiteWorkspace(cached.workspace);
        }
        return cached.liteWorkspace;
      }
      return cached.workspace;
    }
    if (cached && cached.fingerprint !== fingerprint) {
      workspaceEpoch += 1;
      try {
        emitWorkspaceEpoch(workspaceEpoch, 'external_fs_change', null);
      } catch {
        // non-fatal
      }
    }
  }

  workspaceCacheStats.misses += 1;
  let ws;
  if (effectiveKbMode === 'v2') {
    ws = loadKbV2Workspace(paths.kbDir, paths.projectRoot, {
      skipSqliteSync: effectiveSkipSqliteSync,
      readOnly: effectiveReadOnly,
      syncIfNeeded: effectiveSyncIfNeeded,
    });
  } else {
    const legacy = loadLegacyV1Workspace(paths);
    ws = {
      ...legacy,
      kbMode: 'v1',
    };
  }
  attachStructuredSidecarsToWorkspace(ws, paths);
  ws.workspaceEpoch = workspaceEpoch;

  const entry = {
    epoch: workspaceEpoch,
    syncChecked: !effectiveSkipSqliteSync,
    fingerprint: computeWorkspaceFsFingerprint({ ...paths, kbMode: effectiveKbMode }),
    workspace: ws,
    liteWorkspace: null,
    indexWorkspace: projectIndexWorkspace(ws),
    detailLookup: buildWorkspaceDetailLookup(ws),
    createdAt: Date.now(),
  };
  workspaceSnapshotCache.set(cacheKey, entry);

  if (normalizedMode === 'index') {
    return entry.indexWorkspace;
  }
  if (normalizedMode === 'lite') {
    entry.liteWorkspace = projectLiteWorkspace(ws);
    return entry.liteWorkspace;
  }
  return ws;
}

/**
 * 按需获取单张卡片/冲突/台账条目的完整对象与 rawMarkdown / rawContent（配合 ?mode=index / ?lite=1 极速水合）
 */
function getWorkspaceCardDetail(kindInput, idInput, opts = {}) {
  const ws = loadWorkspace({ readOnly: true, ...opts, lite: false, mode: 'full' });
  const kind = String(kindInput || '').trim().toLowerCase();
  const rawId = String(idInput || '').trim();
  if (!kind || !rawId) return null;

  const cacheKey = normalizeCacheRootKey(ws.paths?.projectRoot || '', ws.kbMode || 'v1');
  const cached = workspaceSnapshotCache.get(cacheKey);
  const lookup = cached && cached.workspace === ws && cached.detailLookup ? cached.detailLookup : buildWorkspaceDetailLookup(ws);

  const matchCardMap = (map, cards, prefix) => {
    const typed = kb.parseKbLookupId(rawId);
    if (typed && !typed.startsWith(prefix + ':')) return null;
    const direct = map.get(rawId);
    if (direct) return direct;
    const digitsOnly = rawId.replace(/^[A-Z]+[-:]/i, '');
    const padded = /^\d+$/.test(digitsOnly) ? pad3(digitsOnly) : digitsOnly;
    return map.get(padded) || map.get(`${prefix}:${padded}`) || cards.find((c) => c.id === padded || c.anchorId === rawId) || null;
  };

  let item = null;
  let canonicalKind = kind;
  let backlinks = undefined;
  if (kind === 'methodology' || kind === 'method' || kind === 'm') {
    canonicalKind = 'methodology';
    item = matchCardMap(lookup.methodology, ws.methodology?.cards || [], 'M');
    if (item) backlinks = ws.backlinks?.methodBacklinks?.[item.id] || [];
  } else if (kind === 'cognition' || kind === 'cog' || kind === 'c') {
    canonicalKind = 'cognition';
    item = matchCardMap(lookup.cognition, ws.cognition?.cards || [], 'C');
    if (item) backlinks = ws.backlinks?.cognitionBacklinks?.[item.id] || [];
  } else if (kind === 'conflict' || kind === 'cf') {
    canonicalKind = 'conflict';
    const numStr = String(Number(rawId.replace(/^CF[-:]/i, '')) || rawId);
    item = lookup.conflict.get(rawId) || lookup.conflict.get(numStr) || null;
  } else if (kind === 'judgment') {
    canonicalKind = 'judgment';
    item = lookup.judgment.get(rawId) || lookup.judgment.get(`#${rawId}`) || null;
  } else if (kind === 'dailyreview' || kind === 'daily_review' || kind === 'daily') {
    canonicalKind = 'dailyReview';
    const cleanDate = rawId.replace(/^daily-/, '');
    item = lookup.dailyReview.get(rawId) || lookup.dailyReview.get(cleanDate) || null;
  } else if (kind === 'backfill') {
    canonicalKind = 'backfill';
    item = lookup.backfill.get(rawId) || lookup.backfill.get(`#${rawId}`) || null;
  }

  if (!item) return null;
  let editSource;
  if (ws.kbMode === 'v2' && ['methodology', 'cognition'].includes(canonicalKind) && /^\d{3,}$/.test(item.id)) {
    const filename = (canonicalKind === 'methodology' ? 'M-' : 'C-') + item.id + '.md';
    const raw = fs.readFileSync(path.join(ws.paths.kbDir, 'cards', canonicalKind, filename), 'utf8');
    if (sha256(raw) !== item.v2Meta.fileSha256) throw require('./kb/kb-edits.cjs').conflict('卡片已更新，请重新载入。');
    editSource = { rawMarkdown: raw, sha256: item.v2Meta.fileSha256 };
  }
  const rawMarkdown = typeof item.rawMarkdown === 'string' ? item.rawMarkdown : typeof item.rawContent === 'string' ? item.rawContent : '';
  const rawContent = typeof item.rawContent === 'string' ? item.rawContent : rawMarkdown;
  return {
    ok: true,
    kind: canonicalKind,
    id: item.id || item.date || rawId,
    workspaceEpoch: ws.workspaceEpoch || workspaceEpoch,
    rawMarkdown,
    rawContent,
    editSource,
    item,
    ...(backlinks !== undefined ? { backlinks } : {}),
  };
}

/**
 * 极速服务端全文 + 实体检索（<2ms SQLite FTS5 只读直查，v1 自动降级缓存内存检索）
 */
function searchWorkspaceFast(queryOrOpts = {}, maybeOpts = {}) {
  const opts =
    typeof queryOrOpts === 'string'
      ? { ...(maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}), q: queryOrOpts }
      : queryOrOpts && typeof queryOrOpts === 'object'
      ? queryOrOpts
      : {};
  const { q = '', query = '', limit = 20, kinds = null } = opts;
  const t0 = performance.now ? performance.now() : Date.now();
  const rawQuery = String(q || query || '').trim();
  const maxLimit = Math.max(1, Math.min(80, Number(limit) || 20));
  const kindSet = Array.isArray(kinds) && kinds.length > 0 ? new Set(kinds.map((k) => String(k).toLowerCase())) : null;
  const paths = getWorkspaceReadPaths();
  const kbMode = paths.kbMode || detectKbMode(paths.projectRoot);

  if (!rawQuery) {
    return {
      ok: true,
      query: '',
      elapsedMs: 0,
      workspaceEpoch,
      kbMode,
      results: [],
    };
  }

  const results = [];
  const seenKeys = new Set();

  if (kbMode === 'v2') {
    const resolvedKbDir = kb.resolveAuthoritativeKbDir(paths.kbDir);
    const exact = kb.parseKbLookupId(rawQuery);
    if (exact) {
      const [prefix,legacyId] = exact.split(':');
      const kind = {M:'methodology',C:'cognition',CF:'conflict'}[prefix];
      const item = (!kindSet || kindSet.has(kind)) && getWorkspaceCardDetail(kind, legacyId)?.item;
      if (item) results.push({
        id:exact,legacyId,kind,title:item.title || item.conflictPoint || exact,
        snippet:String(item.coreThesis || item.facts || item.compromise || item.rawMarkdown || '').slice(0,180),
        status:item.status,score:100,matchSource:'exact_id',credibilityScore:item.credibilityScore ?? null,
        evidenceGrades:item.evidenceGrades || [],anchorId:item.anchorId,
      });
      return {ok:true,query:rawQuery,elapsedMs:performance.now()-t0,workspaceEpoch,kbMode,results};
    }
    const ro = kb.openReadyKbDatabaseReadOnly(resolvedKbDir);
    if (ro.db) {
      try {
        const db = ro.db;
        const rawUpper = rawQuery.toUpperCase();
        const requested = kindSet ? [...kindSet].filter(k => ['methodology','cognition','conflict'].includes(k)) : [];
        const filter = kindSet ? ' AND c.kind IN (' + (requested.map(()=>'?').join(',') || 'NULL') + ')' : '';
        // 1. Exact ID / Entity / Ticker match (highest priority)
        const entityRows = db
          .prepare(
            `SELECT DISTINCT c.id, c.kind, c.num, c.title, c.status, c.legacy_score, c.primary_grade, c.core_summary, e.entity_key, e.entity_name
             FROM card_entities e
             JOIN cards c ON c.id = e.card_id
             WHERE (UPPER(e.entity_key) = ? OR UPPER(e.entity_name) LIKE ?)${filter}
             LIMIT ?`
          )
          .all(rawUpper, `%${rawUpper}%`, ...requested, maxLimit);
        for (const r of entityRows) {
          if (kindSet && !kindSet.has(r.kind)) continue;
          if (seenKeys.has(r.id)) continue;
          seenKeys.add(r.id);
          const legacyId = kb.toLegacyId(r.id, r.num);
          results.push({
            id: r.id,
            legacyId,
            kind: r.kind,
            title: r.title,
            snippet: String(r.core_summary || '').slice(0, 180),
            score: 100,
            matchSource: 'entity',
            status: r.status,
            credibilityScore: r.legacy_score ?? null,
            evidenceGrades: r.primary_grade ? [r.primary_grade] : [],
            tickers: [r.entity_key],
            anchorId: r.kind === 'methodology' ? `method-${legacyId}` : r.kind === 'cognition' ? `cognition-${legacyId}` : `conflict-${legacyId}`,
          });
        }

        // 2. FTS5 BM25 search
        const tokenized = kb.tokenizeForFts(rawQuery);
        const ftsTerms = tokenized
          .split(/\s+/)
          .map((t) => t.replace(/["'*():^]/g, '').trim())
          .filter(Boolean)
          .slice(0, 10);
        if (ftsTerms.length > 0 && results.length < maxLimit) {
          const matchExpr = ftsTerms.map((t) => `"${t}"`).join(' OR ');
          try {
            const ftsRows = db
              .prepare(
                `SELECT c.id, c.kind, c.num, c.title, c.status, c.legacy_score, c.primary_grade, c.core_summary,
                        bm25(cards_fts, ${kb.ftsWeights(db)}) AS rank_score
                 FROM cards_fts
                 JOIN cards c ON c.id = cards_fts.card_id
                 WHERE cards_fts MATCH ?${filter}
                 ORDER BY rank_score ASC
                 LIMIT ?`
              )
              .all(matchExpr, ...requested, maxLimit * 2);
            for (const r of ftsRows) {
              if (kindSet && !kindSet.has(r.kind)) continue;
              if (seenKeys.has(r.id)) continue;
              seenKeys.add(r.id);
              const legacyId = kb.toLegacyId(r.id, r.num);
              results.push({
                id: r.id,
                legacyId,
                kind: r.kind,
                title: r.title,
                snippet: String(r.core_summary || '').slice(0, 180),
                score: Number((50 - Number(r.rank_score || 0)).toFixed(3)),
                matchSource: 'fts5',
                status: r.status,
                credibilityScore: r.legacy_score ?? null,
                evidenceGrades: r.primary_grade ? [r.primary_grade] : [],
                anchorId: r.kind === 'methodology' ? `method-${legacyId}` : r.kind === 'cognition' ? `cognition-${legacyId}` : `conflict-${legacyId}`,
              });
              if (results.length >= maxLimit) break;
            }
          } catch {
            // fallback to LIKE below if FTS syntax rejected
          }
        }

        // 3. Direct substring LIKE fallback if FTS returned fewer than limit
        if (results.length < maxLimit) {
          const likePattern = `%${rawQuery}%`;
          const likeRows = db
            .prepare(
              `SELECT id, kind, num, title, status, legacy_score, primary_grade, core_summary
               FROM cards c
               WHERE (id LIKE ? OR title LIKE ? OR core_summary LIKE ?)${filter}
               LIMIT ?`
            )
            .all(likePattern, likePattern, likePattern, ...requested, maxLimit);
          for (const r of likeRows) {
            if (kindSet && !kindSet.has(r.kind)) continue;
            if (seenKeys.has(r.id)) continue;
            seenKeys.add(r.id);
            const legacyId = kb.toLegacyId(r.id, r.num);
            results.push({
              id: r.id,
              legacyId,
              kind: r.kind,
              title: r.title,
              snippet: String(r.core_summary || '').slice(0, 180),
              score: 20,
              matchSource: 'like',
              status: r.status,
              credibilityScore: r.legacy_score ?? null,
              evidenceGrades: r.primary_grade ? [r.primary_grade] : [],
              anchorId: r.kind === 'methodology' ? `method-${legacyId}` : r.kind === 'cognition' ? `cognition-${legacyId}` : `conflict-${legacyId}`,
            });
            if (results.length >= maxLimit) break;
          }
        }

        // 4. Also scan cached ledger entries (dailyReviews / judgments / backfills, which live in 研判与复盘台账.md rather than SQLite cards)
        const wantsLedger =
          !kindSet ||
          kindSet.has('dailyreview') ||
          kindSet.has('daily_review') ||
          kindSet.has('judgment') ||
          kindSet.has('backfill');
        if (wantsLedger && results.length < maxLimit) {
          const wsLedger = loadWorkspace({ readOnly: true });
          const qLower = rawQuery.toLowerCase();
          const extractLedgerSnippet = (primaryText, fullText) => {
            const pStr = String(primaryText || '').trim();
            if (pStr && pStr.toLowerCase().includes(qLower)) return pStr.slice(0, 180);
            const fStr = String(fullText || '').trim();
            const idx = fStr.toLowerCase().indexOf(qLower);
            if (idx >= 0) {
              const start = Math.max(0, idx - 40);
              return fStr.slice(start, start + 180);
            }
            return (pStr || fStr).slice(0, 180);
          };
          const pushLedgerMatch = (kind, id, legacyId, title, primaryText, anchorId, fullSearchText) => {
            if (results.length >= maxLimit) return;
            if (kindSet && !kindSet.has(String(kind).toLowerCase())) return;
            const key = `${kind}:${id}`;
            if (seenKeys.has(key)) return;
            const titleLow = String(title || '').toLowerCase();
            const bodyStr = fullSearchText || primaryText || '';
            const bodyLow = String(bodyStr).toLowerCase();
            const idLow = String(id || '').toLowerCase();
            if (!titleLow.includes(qLower) && !bodyLow.includes(qLower) && !idLow.includes(qLower)) return;
            seenKeys.add(key);
            results.push({
              id,
              legacyId,
              kind,
              title: String(title || ''),
              snippet: extractLedgerSnippet(primaryText, bodyStr),
              score: titleLow.includes(qLower) ? 75 : 25,
              matchSource: 'ledger',
              anchorId,
            });
          };
          for (const r of wsLedger.ledger?.dailyReviews || []) {
            const rPrimary = r.summary || r.rawMarkdown || r.rawContent || '';
            const rFull = [r.summary, r.marketState, r.rawMarkdown, r.rawContent].filter(Boolean).join('\n');
            pushLedgerMatch('dailyReview', r.id || r.date, r.date, r.title, rPrimary, r.anchor, rFull);
          }
          for (const j of wsLedger.ledger?.judgments || []) {
            const jPrimary = j.conclusion || j.rawMarkdown || j.rawContent || '';
            const jFull = [j.conclusion, j.rawMarkdown, j.rawContent].filter(Boolean).join('\n');
            pushLedgerMatch('judgment', j.id || j.anchor, j.id || j.date, j.title, jPrimary, j.anchor, jFull);
          }
          for (const b of wsLedger.ledger?.backfills || []) {
            const bPrimary = b.summary || b.rawMarkdown || b.rawContent || '';
            const bFull = [b.summary, b.rawMarkdown, b.rawContent].filter(Boolean).join('\n');
            pushLedgerMatch('backfill', b.id || b.anchor, b.id || b.date, b.title, bPrimary, b.anchor, bFull);
          }
        }

        const elapsedMs = Number(((performance.now ? performance.now() : Date.now()) - t0).toFixed(2));
        return {
          ok: true,
          query: rawQuery,
          elapsedMs,
          workspaceEpoch,
          kbMode,
          results: results.slice(0, maxLimit),
        };
      } finally {
        try { ro.db.close(); } catch { /* ignore */ }
      }
    }
  }

  // In-memory cached workspace fallback (v1 mode or unindexed v2)
  const ws = loadWorkspace({ readOnly: true });
  const qLower = rawQuery.toLowerCase();
  const extractSnippet = (primaryText, fullText) => {
    const pStr = String(primaryText || '').trim();
    if (pStr && pStr.toLowerCase().includes(qLower)) return pStr.slice(0, 180);
    const fStr = String(fullText || '').trim();
    const idx = fStr.toLowerCase().indexOf(qLower);
    if (idx >= 0) {
      const start = Math.max(0, idx - 40);
      return fStr.slice(start, start + 180);
    }
    return (pStr || fStr).slice(0, 180);
  };
  const pushIfMatch = (kind, id, legacyId, title, text, extra = {}, fullSearchText = '') => {
    if (results.length >= maxLimit) return;
    if (kindSet && !kindSet.has(String(kind).toLowerCase())) return;
    const key = `${kind}:${id}`;
    if (seenKeys.has(key)) return;
    const titleLow = String(title || '').toLowerCase();
    const searchBody = fullSearchText || text;
    const textLow = String(searchBody || '').toLowerCase();
    const idLow = String(id || '').toLowerCase();
    if (!titleLow.includes(qLower) && !textLow.includes(qLower) && !idLow.includes(qLower)) return;
    seenKeys.add(key);
    results.push({
      id,
      legacyId,
      kind,
      title: String(title || ''),
      snippet: extractSnippet(text, searchBody),
      score: titleLow.includes(qLower) ? 80 : 30,
      matchSource: 'memory',
      ...extra,
    });
  };

  for (const c of ws.methodology?.cards || []) {
    pushIfMatch(
      'methodology',
      c.v2Meta?.kbId || `M:${c.id}`,
      c.id,
      c.title,
      c.coreThesis || c.rawMarkdown,
      {
        status: c.isRevoked ? 'revoked' : 'active',
        credibilityScore: c.credibilityScore ?? null,
        anchorId: c.anchorId,
      },
      [c.coreThesis, c.rawMarkdown].filter(Boolean).join('\n')
    );
  }
  for (const c of ws.cognition?.cards || []) {
    pushIfMatch(
      'cognition',
      c.v2Meta?.kbId || `C:${c.id}`,
      c.id,
      c.title,
      c.facts || c.rawMarkdown,
      {
        evidenceGrades: c.evidenceGrades || [],
        anchorId: c.anchorId,
      },
      [c.facts, c.rawMarkdown].filter(Boolean).join('\n')
    );
  }
  for (const c of ws.methodology?.conflicts || []) {
    pushIfMatch(
      'conflict',
      c.v2Meta?.kbId || `CF:${c.id}`,
      String(c.id),
      c.title,
      c.conflictPoint || c.rawMarkdown,
      {
        anchorId: c.anchorId,
      },
      [c.conflictPoint, c.rawMarkdown].filter(Boolean).join('\n')
    );
  }
  for (const r of ws.ledger?.dailyReviews || []) {
    const rPrimary = r.summary || r.rawMarkdown || r.rawContent || '';
    const rFull = [r.summary, r.marketState, r.rawMarkdown, r.rawContent].filter(Boolean).join('\n');
    pushIfMatch('dailyReview', r.id || r.date, r.date, r.title, rPrimary, { anchorId: r.anchor }, rFull);
  }
  for (const j of ws.ledger?.judgments || []) {
    const jPrimary = j.conclusion || j.rawMarkdown || j.rawContent || '';
    const jFull = [j.conclusion, j.rawMarkdown, j.rawContent].filter(Boolean).join('\n');
    pushIfMatch('judgment', j.id || j.anchor, j.id || j.date, j.title, jPrimary, { anchorId: j.anchor }, jFull);
  }
  for (const b of ws.ledger?.backfills || []) {
    const bPrimary = b.summary || b.rawMarkdown || b.rawContent || '';
    const bFull = [b.summary, b.rawMarkdown, b.rawContent].filter(Boolean).join('\n');
    pushIfMatch('backfill', b.id || b.anchor, b.id || b.date, b.title, bPrimary, { anchorId: b.anchor }, bFull);
  }

  const elapsedMs = Number(((performance.now ? performance.now() : Date.now()) - t0).toFixed(2));
  return {
    ok: true,
    query: rawQuery,
    elapsedMs,
    workspaceEpoch: ws.workspaceEpoch || workspaceEpoch,
    kbMode,
    results: results.slice(0, maxLimit),
  };
}

/**
 * 三路混合检索（针对当前激活工作空间）
 */
function getKbSearch(opts = {}) {
  if (PATHS.kbMode !== 'v2') {
    return {
      ok: false,
      kbMode: 'v1',
      error: '当前工作空间处于 v1 单文件模式，请先无损升级至新版多文件卡片库后使用混合图谱检索。',
      query: opts.query ?? opts.q ?? '',
      detectedEntities: [],
      matchedSynonyms: [],
      vectorUsed: false,
      redirectNotes: [],
      results: [],
      attachedConflicts: [],
      attachedTopics: [],
      attachedRefuters: [],
    };
  }
  const normalized = {
    query: String(opts.query ?? opts.q ?? '').trim(),
    ticker: String(opts.ticker ?? '').trim(),
    regime: String(opts.regime ?? '').trim(),
    domain: String(opts.domain ?? '').trim(),
    chainNode: String(opts.chainNode ?? opts.chain ?? '').trim(),
    kinds: Array.isArray(opts.kinds) && opts.kinds.length > 0 ? opts.kinds :
      kb.parseKbLookupId(opts.query ?? opts.q ?? '')?.startsWith('CF:') ? ['conflict'] : ['methodology', 'cognition'],
    limit: Math.max(1, Math.min(50, Number(opts.limit || 15))),
    includeInactive: Boolean(opts.includeInactive),
    queryVector: opts.queryVector || null,
    asOfDate: opts.asOfDate || opts.date || undefined,
    replayCutoff: opts.replayCutoff,
    queryModelId: opts.queryModelId,
    includeReviewedMethods: opts.includeReviewedMethods === true,
  };
  const res = kb.hybridSearch(PATHS.kbDir, normalized);
  return { ok: true, kbMode: 'v2', ...res };
}

/**
 * 获取当前激活工作空间的产业链活视图列表
 */
function getKbTopics() {
  if (PATHS.kbMode !== 'v2') {
    return { ok: true, kbMode: 'v1', topics: [] };
  }
  return { ok: true, kbMode: 'v2', topics: kb.listTopics(PATHS.kbDir) };
}

/**
 * 获取当前激活工作空间的时效巡检报告
 */
function getKbStale(asOfDate = null, options = {}) {
  const today = resolveAsOfCnDate(asOfDate, options?.now);
  if (PATHS.kbMode !== 'v2') {
    return {
      ok: true,
      kbMode: 'v1',
      asOfDate: today,
      activeTotal: 0,
      expiredCount: 0,
      checkDueCount: 0,
      expired: [],
      checkDue: [],
    };
  }
  return { ok: true, kbMode: 'v2', ...kb.checkStaleCognition(PATHS.kbDir, today) };
}

/**
 * 获取单卡复盘实证时间轴与图谱入/出边
 */
function getKbCardTimeline(cardId) {
  if (PATHS.kbMode !== 'v2') {
    return {
      ok: false,
      kbMode: 'v1',
      error: '当前工作空间处于经典单文件模式，升级至新版多文件卡片库后可查看结构化复盘时间轴与图谱边。',
      cardId: String(cardId || ''),
      card: null,
      events: [],
      edges: { out: [], in: [] },
      summary: { eventCount: 0, independentChains: 0, confirmedCount: 0, falsifiedCount: 0, holdCount: 0 },
    };
  }
  const kbDir = PATHS.kbDir;
  const timeline = kb.getCardTimeline(kbDir, cardId);
  const methodId = /^M:(\d{3})$/.exec(timeline.card?.id || '')?.[1];
  const cardFile = methodId && path.join(kbDir, 'cards', 'methodology', `M-${methodId}.md`);
  if (cardFile && fs.existsSync(cardFile)) {
    const { frontmatter } = kb.parseFrontmatter(fs.readFileSync(cardFile, 'utf8'));
    const count = frontmatter.epistemic?.independent_chains;
    if (typeof count === 'number') {
      timeline.card.independentChains = count;
      timeline.summary.independentChains = count;
    }
  }
  return { kbMode: 'v2', ...timeline };
}

/**
 * 保存活视图共识摘要（支持 2 参数 (topicId, summaryMarkdown) 与 3 参数 (kbDir, topicId, summaryMarkdown)）
 */
function saveTopicConsensusSummary(arg1, arg2, arg3, arg4) {
  let out;
  if (typeof arg3 === "string") {
    out = kb.saveTopicConsensusSummary(arg1, arg2, arg3, arg4);
  } else {
    if (PATHS.kbMode !== 'v2') {
      throw new Error('当前工作空间未启用新版多文件卡片库模式，无法保存活视图共识摘要。');
    }
    out = kb.saveTopicConsensusSummary(PATHS.kbDir, arg1, arg2, arg3);
  }
  invalidateWorkspaceCache('topic_consensus', ['topics']);
  return out;
}

/**
 * 为当前激活工作空间编译 AI 真相上下文包（供四大 AI 引擎统一调用）
 */
function compileAiContextForActiveWorkspace(opts = {}) {
  if (PATHS.kbMode !== 'v2') {
    return null;
  }
  return kb.compileAiContext(PATHS.kbDir, opts);
}

/**
 * 严格只读原件将当前工作空间从 v1 无损迁移至 v2（<projectRoot>/kb/）
 */
function migrateCurrentWorkspaceToV2(opts = {}) {
  const projectRoot = opts.projectRoot ? path.resolve(opts.projectRoot) : PATHS.projectRoot;
  const currentDir = path.join(projectRoot, '现行三库');
  const methodPath = path.join(currentDir, '方法论卡片库.md');
  const cognitionPath = path.join(currentDir, '行业前沿认知库.md');
  const ledgerPath = path.join(currentDir, '研判与复盘台账.md');
  const targetKbDir = path.join(projectRoot, 'kb');

  if (!fs.existsSync(methodPath) || !fs.existsSync(cognitionPath)) {
    throw new Error(`未在 "${currentDir}" 找到《方法论卡片库.md》与《行业前沿认知库.md》，无法执行 v1→v2 迁移。`);
  }

  const manifestPath = path.join(targetKbDir, 'kb.manifest.yaml');
  if (fs.existsSync(manifestPath) && !opts.force) {
    return {
      ok: false,
      alreadyExists: true,
      kbMode: 'v2',
      kbDir: targetKbDir,
      error: '当前工作空间已存在知识库配置清单；如需重新无损生成，请开启强制覆盖选项。',
    };
  }

  // 迁移前计算原件 SHA-256 基线（严格只读证明）
  const beforeHashes = {
    methodology: sha256(fs.readFileSync(methodPath, 'utf8')),
    cognition: sha256(fs.readFileSync(cognitionPath, 'utf8')),
    ledger: fs.existsSync(ledgerPath) ? sha256(fs.readFileSync(ledgerPath, 'utf8')) : null,
  };

  if (opts.force && fs.existsSync(targetKbDir)) {
    fs.rmSync(targetKbDir, { recursive: true, force: true });
  }

  const migration = kb.runMigration({ methodPath, cognitionPath, targetKbDir });
  const sync = kb.syncKbToSqlite(targetKbDir, { forceRebuild: true, refreshTopics: true });
  const lossless = kb.verifyLosslessMigration({ kbDir: targetKbDir, methodPath, cognitionPath });

  // 迁移后复核原件 SHA-256 100% 零改动
  const afterHashes = {
    methodology: sha256(fs.readFileSync(methodPath, 'utf8')),
    cognition: sha256(fs.readFileSync(cognitionPath, 'utf8')),
    ledger: fs.existsSync(ledgerPath) ? sha256(fs.readFileSync(ledgerPath, 'utf8')) : null,
  };
  const originalsUnchanged =
    beforeHashes.methodology === afterHashes.methodology &&
    beforeHashes.cognition === afterHashes.cognition &&
    beforeHashes.ledger === afterHashes.ledger;

  if (!lossless.ok) {
    throw new Error(
      `无损核验未通过：methodDiffs=${lossless.methodContentDiffs.length}, cognitionDiffs=${lossless.cognitionContentDiffs.length}, conflictDiffs=${lossless.conflictDiffs.length}`
    );
  }
  if (!originalsUnchanged) {
    throw new Error('安全校验失败：检测到现行三库原件哈希变化！');
  }

  if (!opts.projectRoot) {
    notifyWorkspaceChanged();
  }

  return {
    ok: true,
    kbMode: detectKbMode(projectRoot),
    kbDir: targetKbDir,
    counts: migration.counts,
    sync,
    lossless,
    originalsUnchanged,
    sourceHashes: migration.sourceHashes,
  };
}

/**
 * 逆向编译导出经典单文件兼容快照（kb/exports/*.compiled.md）
 */
function exportKbMonolithSnapshots(kbDirOverride = null) {
  const targetKbDir = kbDirOverride ? path.resolve(kbDirOverride) : PATHS.kbDir;
  if (!fs.existsSync(path.join(targetKbDir, 'kb.manifest.yaml'))) {
    throw new Error('当前工作空间尚未启用新版多文件卡片库模式，无法导出单文件编译快照。');
  }
  return kb.compileMonolithSnapshots(targetKbDir);
}

module.exports = {
  getWorkspaceReadPaths,
  computeWorkspaceFsFingerprint,
  syncPrimaryKnowledgeIndex,
  PATHS,
  detectKbMode,
  isNativeSqliteAvailable: kb.isNativeSqliteAvailable,
  getSqliteProbeInfo: kb.getSqliteProbeInfo,
  loadWorkspace,
  loadKbV2Workspace,
  projectLiteWorkspace,
  projectIndexWorkspace,
  getWorkspaceCardDetail,
  searchWorkspaceFast,
  getWorkspaceEpoch,
  getWorkspaceCacheStats,
  invalidateWorkspaceCache,
  getKbSearch,
  getKbTopics,
  getKbStale,
  getKbCardTimeline,
  saveTopicConsensusSummary,
  compileAiContextForActiveWorkspace,
  migrateCurrentWorkspaceToV2,
  exportKbMonolithSnapshots,
  deriveV4CardMeta,
};
