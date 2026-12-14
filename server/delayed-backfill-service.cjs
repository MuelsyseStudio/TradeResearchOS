'use strict';

/**
 * 二级投研 · 盘后/次日白天滞后数据自动回填服务（server/delayed-backfill-service.cjs）
 *
 * 严格遵循方案 1 边界：
 * 1. 自动增量更新本地数据包（market_packets/YYYY-MM-DD_intraday_packet.json），保留原始 T 日 cutoff 不篡改；
 * 2. 若当日已导出复盘简报 HTML（复盘简报HTML/YYYY-MM-DD_A股复盘研报.html），自动重渲染更新；
 * 3. 对现行三库 Markdown 台账严禁静默改写，仅在 delayed-backfill-proposals.local.json 中生成「待确认补录提案」供人工审阅。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  APP_ROOT,
  PATHS,
  getStateDir,
  getActiveProjectRootReadOnly,
  hasThreeLibraries,
  detectKbMode,
  stateSubDir,
  workspaceStateFile,
  workspaceStateFileReadOnly,
} = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { registerRetryHandler } = require('./job-runner.cjs');
const {
  fetchDR001,
  fetchPbcOmo,
  fetchLhbSeatSummary,
  fetchMarketMargin,
  fetchStockMargins,
  fetchExchangeEtfOfficialShares,
} = require('./market-supplement-fetcher.cjs');

const PACKETS_DIR = stateSubDir('market_packets');
const datePacketLocks = new Map();

function getDualCommitJournalPath(sharePath) {
  return sharePath ? `${sharePath}.pending-commit.json` : null;
}

function safeUnlinkFile(targetPath) {
  if (!targetPath) return;
  try {
    if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
  } catch {
    // ignore cleanup error
  }
}

function decodeValidatedBackupBase64(rawBase64, sharePath) {
  if (typeof rawBase64 !== 'string') return null;
  const str = rawBase64.trim();
  if (!str || str !== rawBase64 || str.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(str)) {
    return null;
  }
  const buf = Buffer.from(str, 'base64');
  if (buf.length === 0 || buf.toString('base64') !== str) {
    return null;
  }
  if (String(sharePath || '').trim().toLowerCase().endsWith('.json')) {
    try {
      const text = buf.toString('utf8');
      if (text.includes('\uFFFD')) return null;
      const parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      if (
        !Object.prototype.hasOwnProperty.call(parsed, 'byCode') ||
        !parsed.byCode ||
        typeof parsed.byCode !== 'object' ||
        Array.isArray(parsed.byCode)
      ) {
        return null;
      }
      if (
        parsed.metaByCode !== undefined &&
        (!parsed.metaByCode || typeof parsed.metaByCode !== 'object' || Array.isArray(parsed.metaByCode))
      ) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return buf;
}

function validateAndInspectDualCommitJournal(expectedSharePath, options = {}) {
  const journalPath = getDualCommitJournalPath(expectedSharePath);
  if (!journalPath || !fs.existsSync(journalPath)) {
    return {
      exists: false,
      valid: false,
      recovered: false,
      pendingManualInspection: false,
      pendingRecovery: false,
      error: null,
    };
  }
  let journal;
  try {
    journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  } catch (err) {
    return {
      exists: true,
      valid: false,
      recovered: false,
      pendingManualInspection: true,
      pendingRecovery: false,
      error: err?.message || 'journal_unreadable',
    };
  }
  if (
    !journal ||
    typeof journal !== 'object' ||
    Array.isArray(journal) ||
    typeof journal.sharePath !== 'string' ||
    !journal.sharePath.trim() ||
    typeof journal.shareExistedBefore !== 'boolean' ||
    (journal.shareExistedBefore === true && typeof journal.shareBackupBase64 !== 'string')
  ) {
    return {
      exists: true,
      valid: false,
      recovered: false,
      pendingManualInspection: true,
      pendingRecovery: false,
      error: 'dual_commit_journal_invalid_fields',
    };
  }
  if (path.resolve(journal.sharePath) !== path.resolve(expectedSharePath)) {
    return {
      exists: true,
      valid: false,
      recovered: false,
      pendingManualInspection: true,
      pendingRecovery: false,
      error: 'dual_commit_journal_path_mismatch',
    };
  }
  const validatedBackupBuf =
    journal.shareExistedBefore === true
      ? decodeValidatedBackupBase64(journal.shareBackupBase64, journal.sharePath)
      : null;
  if (journal.shareExistedBefore === true && !validatedBackupBuf) {
    return {
      exists: true,
      valid: false,
      recovered: false,
      pendingManualInspection: true,
      pendingRecovery: false,
      error: 'dual_commit_journal_corrupt_backup',
    };
  }
  if (journal.rollbackFailed && !options.force) {
    return {
      exists: true,
      valid: false,
      recovered: false,
      pendingManualInspection: true,
      pendingRecovery: false,
      error: journal.rollbackError || 'rollback_failed_pending_inspection',
    };
  }
  let packetCommitted = false;
  if (journal.packetPath && fs.existsSync(journal.packetPath)) {
    try {
      const pkt = JSON.parse(fs.readFileSync(journal.packetPath, 'utf8'));
      const etfSlot = pkt?.lateBackfills?.items?.etfOfficialShares;
      if (etfSlot?.ok === true && (!journal.backfilledAt || etfSlot.backfilledAt === journal.backfilledAt)) {
        packetCommitted = true;
      }
    } catch {
      // treat unreadable packet as uncommitted
    }
  }
  return {
    exists: true,
    valid: true,
    recovered: false,
    pendingManualInspection: false,
    pendingRecovery: true,
    action: packetCommitted ? 'cleared_committed' : 'rolled_back',
    tradeDate: journal.tradeDate || null,
    error: null,
    _journalPath: journalPath,
    _journal: journal,
    _validatedBackupBuf: validatedBackupBuf,
    _packetCommitted: packetCommitted,
  };
}

function inspectPendingDualCommitJournal(expectedSharePath) {
  const inspected = validateAndInspectDualCommitJournal(expectedSharePath);
  return {
    exists: inspected.exists,
    valid: inspected.valid,
    pendingManualInspection: inspected.pendingManualInspection,
    pendingRecovery: inspected.pendingRecovery,
    ...(inspected.action ? { action: inspected.action } : {}),
    ...(inspected.tradeDate ? { tradeDate: inspected.tradeDate } : {}),
    error: inspected.error || null,
  };
}

function recoverPendingDualCommitJournal(expectedSharePath, options = {}) {
  const inspected = validateAndInspectDualCommitJournal(expectedSharePath, options);
  if (!inspected.exists) {
    return { recovered: false };
  }
  if (!inspected.valid) {
    return {
      recovered: false,
      pendingManualInspection: true,
      error: inspected.error || 'dual_commit_journal_invalid_fields',
    };
  }
  const { _journalPath: journalPath, _journal: journal, _validatedBackupBuf: validatedBackupBuf, _packetCommitted: packetCommitted } =
    inspected;
  if (packetCommitted) {
    safeUnlinkFile(journalPath);
    return { recovered: true, action: 'cleared_committed', tradeDate: journal.tradeDate || null };
  }
  try {
    if (journal.shareExistedBefore && validatedBackupBuf) {
      atomicWriteFileSync(journal.sharePath, validatedBackupBuf, null);
    } else if (!journal.shareExistedBefore && fs.existsSync(journal.sharePath)) {
      fs.unlinkSync(journal.sharePath);
    }
    try {
      const etfEngine = require('./etf-flow-engine.cjs');
      if (typeof etfEngine.clearEtfCaches === 'function') {
        etfEngine.clearEtfCaches();
      }
    } catch {
      // ignore cache clear error
    }
    safeUnlinkFile(journalPath);
    return { recovered: true, action: 'rolled_back', tradeDate: journal.tradeDate || null };
  } catch (err) {
    return {
      recovered: false,
      pendingManualInspection: true,
      error: err?.message || 'journal_recovery_failed',
    };
  }
}

async function withDatePacketLock(lockKeyOrDate, fn) {
  const key = String(lockKeyOrDate || '').trim();
  const prev = datePacketLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => gate);
  datePacketLocks.set(key, tail);
  try {
    await prev;
    return await fn();
  } finally {
    release();
    if (datePacketLocks.get(key) === tail) {
      datePacketLocks.delete(key);
    }
  }
}

const SLOT_LABELS = {
  dr001: 'DR001 银行间质押式回购加权利率',
  pbcOmo: '央行当日逆回购操作规模及净投放',
  lhb: '龙虎榜机构与游资席位净额明细',
  marginMarket: '全市场两融余额及融资净买入',
  marginStocks: '观察股个股融资盘明细',
  etfOfficialShares: '宽基与科技 ETF 沪深交易所官方份额',
};

const EVENING_SLOTS = ['dr001', 'pbcOmo', 'lhb', 'etfOfficialShares'];
const ALL_SLOTS = ['dr001', 'pbcOmo', 'lhb', 'marginMarket', 'marginStocks', 'etfOfficialShares'];

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function resolveWorkspaceStateFile(fileName, workspaceId = null, { readOnly = false } = {}) {
  const rawWs = workspaceId ? String(workspaceId).trim() : '';
  if (!rawWs) {
    return readOnly ? workspaceStateFileReadOnly(fileName) : workspaceStateFile(fileName);
  }
  const targetResolved = path.resolve(rawWs);
  const stateDir = getStateDir();
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return path.join(stateDir, fileName);
  }
  const subWsRoot = path.resolve(stateDir, 'workspaces');
  const relSub = path.relative(subWsRoot, targetResolved);
  if (relSub && !relSub.startsWith('..') && !path.isAbsolute(relSub) && !/[\\/]/.test(relSub)) {
    const portableHash = crypto.createHash('sha256').update(`sub:${relSub.toLowerCase()}`).digest('hex').slice(0, 12);
    const portablePath = path.join(stateDir, `ws-sub-${portableHash}-${fileName}`);
    if (fs.existsSync(portablePath)) return portablePath;
    const legacyHash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
    const legacyPath = path.join(stateDir, `ws-${legacyHash}-${fileName}`);
    if (fs.existsSync(legacyPath)) {
      if (readOnly) return legacyPath;
      try {
        fs.copyFileSync(legacyPath, portablePath);
      } catch {
        return legacyPath;
      }
    }
    return portablePath;
  }
  const hash = crypto.createHash('sha256').update(targetResolved.toLowerCase()).digest('hex').slice(0, 12);
  return path.join(stateDir, `ws-${hash}-${fileName}`);
}

function resolveWorkspacePacketsDir(workspaceId = null) {
  const rawWs = workspaceId ? String(workspaceId).trim() : '';
  if (!rawWs) return PACKETS_DIR;
  const targetResolved = path.resolve(rawWs);
  const stateDir = getStateDir();
  const envDataDir = process.env.SRW_DATA_DIR ? path.resolve(process.env.SRW_DATA_DIR) : null;
  const defParent = path.resolve(APP_ROOT, '..');
  const defRoot = envDataDir
    ? envDataDir
    : hasThreeLibraries(defParent)
    ? defParent
    : path.join(APP_ROOT, 'data');
  if (targetResolved.toLowerCase() === path.resolve(defRoot).toLowerCase()) {
    return PACKETS_DIR;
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

function getPinnedWorkspaceContext(options = {}) {
  const workspaceId = options?.workspaceId
    ? path.resolve(String(options.workspaceId).trim())
    : path.resolve(getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const currentDir = path.join(workspaceId, '现行三库');
  const reviewDir = path.join(workspaceId, '日度复盘工作台_2026-11-23');
  const paths = options?.paths || {
    projectRoot: workspaceId,
    currentDir,
    kbMode: detectKbMode(workspaceId),
    kbDir: path.join(workspaceId, 'kb'),
    methodology: path.join(currentDir, '方法论卡片库.md'),
    cognition: path.join(currentDir, '行业前沿认知库.md'),
    ledger: path.join(currentDir, '研判与复盘台账.md'),
    reviewWorkbenchDir: fs.existsSync(reviewDir) ? reviewDir : path.join(workspaceId, '复盘证据工作台'),
  };
  return {
    workspaceId,
    paths,
    packetsDir: options?.packetsDir ? path.resolve(String(options.packetsDir).trim()) : resolveWorkspacePacketsDir(workspaceId),
    exportHtmlDir: options?.exportHtmlDir || path.join(workspaceId, '复盘简报HTML'),
    proposalsWritePath:
      options?.proposalsWritePath ||
      resolveWorkspaceStateFile('delayed-backfill-proposals.local.json', workspaceId, { readOnly: false }),
    proposalsReadPath:
      options?.proposalsReadPath ||
      resolveWorkspaceStateFile('delayed-backfill-proposals.local.json', workspaceId, { readOnly: true }),
    etfShareHistoryWritePath:
      options?.etfShareHistoryWritePath ||
      resolveWorkspaceStateFile('etf-shares-history.local.json', workspaceId, { readOnly: false }),
    etfShareHistoryReadPath:
      options?.etfShareHistoryReadPath ||
      resolveWorkspaceStateFile('etf-shares-history.local.json', workspaceId, { readOnly: true }),
  };
}

function getProposalsPathWrite(options = {}) {
  if (options?.proposalsWritePath) return options.proposalsWritePath;
  if (options?.workspaceId) {
    return resolveWorkspaceStateFile('delayed-backfill-proposals.local.json', options.workspaceId, { readOnly: false });
  }
  return workspaceStateFile('delayed-backfill-proposals.local.json');
}

function getProposalsPathReadOnly(options = {}) {
  if (options?.proposalsReadPath) return options.proposalsReadPath;
  if (options?.workspaceId) {
    return resolveWorkspaceStateFile('delayed-backfill-proposals.local.json', options.workspaceId, { readOnly: true });
  }
  return workspaceStateFileReadOnly('delayed-backfill-proposals.local.json');
}

function loadBackfillProposals(options = {}) {
  try {
    const p = getProposalsPathReadOnly(options);
    if (p && fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (parsed && Array.isArray(parsed.proposals)) return parsed;
    }
  } catch {
    // ignore
  }
  return { version: 1, updatedAt: null, proposals: [] };
}

function saveBackfillProposals(store, options = {}) {
  const next = {
    version: 1,
    updatedAt: nowOffsetISO(),
    proposals: Array.isArray(store.proposals) ? store.proposals : [],
  };
  atomicWriteFileSync(getProposalsPathWrite(options), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

function listRecentPacketDates(maxCount = 5, packetsDirOverride = null) {
  const dir = packetsDirOverride || PACKETS_DIR;
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => /^\d{4}-\d{2}-\d{2}_intraday_packet\.json$/.test(f))
      .map((f) => f.slice(0, 10))
      .sort((a, b) => b.localeCompare(a))
      .slice(0, maxCount);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw err;
  }
}

function isSlotPermanentlyUnavailable(item) {
  if (!item || typeof item !== 'object') return false;
  return (
    item.terminalStatus === 'permanently_unavailable' ||
    item.status === 'permanently_unavailable' ||
    item.permanentlyUnavailable === true
  );
}

function classifyTerminalUnavailableSlot(slot, tradeDate, data) {
  if (!data || typeof data !== 'object' || data.ok) return null;
  if (data.pendingDisclosure && !data.hardError) return null;
  const reason = String(data.reason || data.error || '').trim();
  const errorCode = String(data.errorCode || '').trim();
  const latestDisclosedDate =
    typeof data.latestDisclosedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(data.latestDisclosedDate.trim())
      ? data.latestDisclosedDate.trim()
      : null;

  const isTerminalCode =
    errorCode === 'history_unavailable' ||
    errorCode === 'permanently_unavailable' ||
    data.permanentlyUnavailable === true ||
    data.terminalStatus === 'permanently_unavailable';
  const isRolledPastTarget = Boolean(
    latestDisclosedDate &&
      typeof tradeDate === 'string' &&
      /^\d{4}-\d{2}-\d{2}$/.test(tradeDate) &&
      latestDisclosedDate > tradeDate
  );
  const isDr001WindowExpired =
    slot === 'dr001' &&
    Boolean(reason) &&
    /(滚动窗口|超出历史窗口|已超过目标|latestDisclosedDate|history_unavailable|已跨过)/i.test(reason);

  if (isTerminalCode || isRolledPastTarget || isDr001WindowExpired) {
    return {
      slot,
      label: SLOT_LABELS[slot] || slot,
      status: 'permanently_unavailable',
      terminalStatus: 'permanently_unavailable',
      errorCode: errorCode || (isRolledPastTarget ? 'rolling_window_passed' : 'history_unavailable'),
      reason:
        reason ||
        (latestDisclosedDate
          ? `上游最新披露日（${latestDisclosedDate}）已跨过目标交易日（${tradeDate}），终止重试`
          : `历史目标日（${tradeDate}）已超出上游滚动披露窗口，标记为永久不可用`),
      ...(latestDisclosedDate ? { latestDisclosedDate } : {}),
    };
  }
  return null;
}

function detectPendingSlots(packet) {
  if (!packet || typeof packet !== 'object') return [];
  const items = packet.lateBackfills?.items || {};
  const pending = [];

  if (!packet.dr001Summary?.ok && !items.dr001?.ok && !isSlotPermanentlyUnavailable(items.dr001)) pending.push('dr001');
  if (!packet.pbcOmoSummary?.ok && !items.pbcOmo?.ok && !isSlotPermanentlyUnavailable(items.pbcOmo)) pending.push('pbcOmo');
  if (!packet.lhbSummary?.ok && !items.lhb?.ok && !isSlotPermanentlyUnavailable(items.lhb)) pending.push('lhb');
  if (!packet.marginSummary?.ok && !items.marginMarket?.ok && !isSlotPermanentlyUnavailable(items.marginMarket)) pending.push('marginMarket');
  const hasWatchStocks = Array.isArray(packet.watchStocks) && packet.watchStocks.length > 0;
  if (hasWatchStocks && !packet.stockMargins?.ok && !items.marginStocks?.ok && !isSlotPermanentlyUnavailable(items.marginStocks)) pending.push('marginStocks');
  const hasEtfOfficial =
    Boolean(packet.etfFlowSummary?.hasConfirmedPrimary) ||
    Boolean(packet.actualTradeDate && packet.etfFlowSummary?.officialLatestDate === packet.actualTradeDate) ||
    Boolean(items.etfOfficialShares?.ok) ||
    isSlotPermanentlyUnavailable(items.etfOfficialShares);
  if (!hasEtfOfficial) pending.push('etfOfficialShares');

  return pending;
}

function formatSlotSummaryText(slot, data) {
  if (!data || !data.ok) return '';
  switch (slot) {
    case 'dr001':
      return `DR001 加权利率 ${data.dr001?.weightedRatePct ?? '—'}%` +
        (data.observationType === 'historical' ? '（官方历史图表补录）' : data.dr001?.latestRatePct != null ? `（最新 ${data.dr001.latestRatePct}%）` : '') +
        (data.dr007?.weightedRatePct != null ? `，DR007 加权 ${data.dr007.weightedRatePct}%` : '');
    case 'pbcOmo':
      return `央行开展 ${data.reverseRepoYi ?? '—'} 亿元 ${data.tenorDays || 7} 天期逆回购` +
        (data.ratePct != null ? `（利率 ${data.ratePct}%）` : '') +
        (data.netInjectionYi != null
          ? `，净${data.netInjectionYi >= 0 ? '投放' : '回笼'} ${Math.abs(data.netInjectionYi)} 亿元`
          : '');
    case 'lhb':
      return `龙虎榜上榜 ${data.stockCount} 只（净额 ${data.totalBillboardNetYi ?? '—'} 亿）；机构席位覆盖 ${data.institution?.stockCount ?? 0} 只，净买入 ${data.institution?.netTotalYi ?? '—'} 亿；游资营业部净额 ${data.seats?.hotmoneyNetYi ?? '—'} 亿、北向席位净额 ${data.seats?.northboundNetYi ?? '—'} 亿`;
    case 'marginMarket':
      return `全市场两融余额 ${data.rzrqyeYi ?? '—'} 亿元` +
        (data.rzrqyeDeltaYi != null ? `（较前日 ${data.rzrqyeDeltaYi >= 0 ? '+' : ''}${data.rzrqyeDeltaYi} 亿）` : '') +
        `，融资余额 ${data.rzyeYi ?? '—'} 亿元，当日融资净买入 ${data.rzjmeYi != null ? (data.rzjmeYi >= 0 ? '+' : '') + data.rzjmeYi : '—'} 亿元`;
    case 'marginStocks': {
      const top = (data.items || [])
        .slice(0, 6)
        .map((x) => `${x.name}(融资净买${x.rzjmeYi >= 0 ? '+' : ''}${x.rzjmeYi}亿/余额${x.rzyeYi}亿)`)
        .join('、');
      return `观察股两融覆盖 ${data.coveredCount}/${data.totalRequested} 只：${top}`;
    }
    case 'etfOfficialShares': {
      const topTech = (data.techSample || [])
        .filter((x) => x.deltaSharesWan != null)
        .slice(0, 4)
        .map((x) => `${x.name}(${x.deltaSharesWan >= 0 ? '+' : ''}${x.deltaSharesWan}万份)`)
        .join('、');
      return `沪深交易所 ETF 官方份额已同步 ${data.totalCovered} 只（沪 ${data.sseCount} / 深 ${data.szseCount}）` +
        (topTech ? `；科技类代表变动：${topTech}` : '（已入本地份额历史库，连续两日后自动算单日申赎变动）');
    }
    default:
      return '';
  }
}

function buildSuggestedLedgerAppendix(tradeDate, backfilledItems, remainingPending) {
  const lines = [
    `#### 滞后披露数据自动回填附注（交易日 ${tradeDate} · 生成于 ${nowOffsetISO()}）`,
    '> 以下数据在原复盘冻结时点（cutoff）留有缺口，现按交易日补录。每项标明实际核对时间和来源，供审阅确认后附注于对应复盘末尾。',
    '',
  ];
  for (const item of backfilledItems) {
    lines.push(`- **${item.label}**（回填于 ${item.backfilledAt.slice(0, 16).replace('T', ' ')} · 来源：${item.source}）：${item.summaryText}`);
  }
  if (remainingPending.length) {
    lines.push(`- **仍待披露项**：${remainingPending.map((s) => SLOT_LABELS[s] || s).join('、')}`);
  }
  return lines.join('\n');
}

function upsertPendingProposal(tradeDate, packet, newlyFulfilledSlots, options = {}) {
  const store = loadBackfillProposals(options);
  const itemsObj = packet.lateBackfills?.items || {};
  const fulfilledList = Object.values(itemsObj).filter((x) => x && x.ok);
  if (!fulfilledList.length) return null;

  const remaining = packet.pendingBackfillSlots || [];
  const proposalId = `backfill-${tradeDate}`;
  const now = nowOffsetISO();
  const suggestedMarkdown = buildSuggestedLedgerAppendix(tradeDate, fulfilledList, remaining);

  const idx = store.proposals.findIndex((p) => p.proposalId === proposalId);
  const existing = idx >= 0 ? store.proposals[idx] : null;
  const nextProposal = {
    proposalId,
    tradeDate,
    status: newlyFulfilledSlots.length > 0 ? 'pending' : existing?.status || 'pending',
    createdAt: existing?.createdAt || now,
    updatedAt: now,
    originalPacketCutoff: packet.evidenceRecord?.cutoff || packet.fetchedAt || null,
    backfilledSlots: fulfilledList.map((x) => ({
      slot: x.slot,
      label: x.label,
      backfilledAt: x.backfilledAt,
      source: x.source,
      summaryText: x.summaryText,
    })),
    remainingPendingSlots: remaining.map((s) => ({ slot: s, label: SLOT_LABELS[s] || s })),
    suggestedLedgerAppendixMarkdown: suggestedMarkdown,
  };

  if (idx >= 0) store.proposals[idx] = nextProposal;
  else store.proposals.unshift(nextProposal);
  store.proposals = store.proposals.slice(0, 30);
  saveBackfillProposals(store, options);
  return nextProposal;
}

function resolveBackfillProposal(proposalId, action = 'acknowledged', note = '', options = {}) {
  const allowed = ['acknowledged', 'dismissed', 'pending'];
  if (!allowed.includes(action)) {
    throw Object.assign(new Error(`无效的提案处理动作：${action}`), { statusCode: 400 });
  }
  const store = loadBackfillProposals(options);
  const idx = store.proposals.findIndex((p) => p.proposalId === proposalId);
  if (idx < 0) throw Object.assign(new Error(`未找到补录提案：${proposalId}`), { statusCode: 404 });
  store.proposals[idx] = {
    ...store.proposals[idx],
    status: action,
    resolvedAt: action === 'pending' ? null : nowOffsetISO(),
    note: String(note || '').trim() || store.proposals[idx].note || '',
    updatedAt: nowOffsetISO(),
  };
  saveBackfillProposals(store, options);
  return store.proposals[idx];
}

function tryRerenderArchivedHtml(tradeDate, packet, pinnedCtx = null, opts = {}) {
  const requireOutput = Boolean(opts?.requireOutput);
  try {
    const { getExportHtmlDir, renderArchivedDailyReviewHtml } = require('./daily-html-renderer.cjs');
    const exportHtmlDir = pinnedCtx?.exportHtmlDir || getExportHtmlDir();
    const htmlPath = path.join(exportHtmlDir, `${tradeDate}_A股复盘研报.html`);
    if (!fs.existsSync(htmlPath) && !requireOutput) {
      return { rerendered: false, reason: 'no_existing_html' };
    }

    const { loadWorkspace } = require('./knowledge-store.cjs');
    let ws;
    if (pinnedCtx?.paths || pinnedCtx?.workspaceId) {
      const projectRoot = pinnedCtx.workspaceId || pinnedCtx.paths?.projectRoot;
      const currentDir = path.join(projectRoot, '现行三库');
      const reviewDir = path.join(projectRoot, '日度复盘工作台_2026-11-23');
      ws = loadWorkspace({
        readOnly: true,
        context: {
          paths: pinnedCtx.paths || {
            projectRoot,
            currentDir,
            kbMode: detectKbMode(projectRoot),
            kbDir: path.join(projectRoot, 'kb'),
            methodology: path.join(currentDir, '方法论卡片库.md'),
            cognition: path.join(currentDir, '行业前沿认知库.md'),
            ledger: path.join(currentDir, '研判与复盘台账.md'),
            reviewWorkbenchDir: fs.existsSync(reviewDir) ? reviewDir : path.join(projectRoot, '复盘证据工作台'),
          },
        },
      });
    } else {
      ws = loadWorkspace({ readOnly: true });
    }
    const entry = (ws?.ledger?.dailyReviews || []).find((d) => d.date === tradeDate);
    if (!entry) {
      return requireOutput
        ? { rerendered: false, error: true, reason: 'missing_archived_ledger_entry_for_pending_html' }
        : { rerendered: false, reason: 'no_archived_ledger_entry' };
    }

    const html = renderArchivedDailyReviewHtml(entry, ws, { packet, embedded: false, theme: 'dark' });
    fs.mkdirSync(exportHtmlDir, { recursive: true });
    atomicWriteFileSync(htmlPath, html, 'utf8');
    if (!fs.existsSync(htmlPath)) {
      return { rerendered: false, error: true, reason: 'html_file_missing_after_rerender' };
    }
    return { rerendered: true, filePath: htmlPath };
  } catch (err) {
    return { rerendered: false, error: true, reason: err.message };
  }
}

function resolveAllowedSlots(stage = 'all', options = {}) {
  const requestedSlotKey = options.slotKey ? String(options.slotKey).trim() : '';
  const requestedSlots = Array.isArray(options.slots)
    ? options.slots.map((s) => String(s || '').trim()).filter(Boolean)
    : null;

  if (requestedSlots && requestedSlots.length > 0 && !requestedSlots.includes('all')) {
    const invalid = requestedSlots.filter((s) => !ALL_SLOTS.includes(s));
    if (invalid.length > 0) {
      return {
        error: `无效的回填槽位: ${invalid.join(', ')}`,
        allowedSlots: [],
        explicitFilter: true,
      };
    }
    return {
      allowedSlots: ALL_SLOTS.filter((s) => requestedSlots.includes(s)),
      explicitFilter: true,
    };
  }

  if (requestedSlotKey && requestedSlotKey !== 'all') {
    if (!ALL_SLOTS.includes(requestedSlotKey)) {
      return {
        error: `无效的回填槽位: ${requestedSlotKey}`,
        allowedSlots: [],
        explicitFilter: true,
      };
    }
    return {
      allowedSlots: [requestedSlotKey],
      explicitFilter: true,
    };
  }

  return {
    allowedSlots: stage === 'evening' ? EVENING_SLOTS : ALL_SLOTS,
    explicitFilter: false,
  };
}

function applyFulfilledRecordsToPacket(targetPacket, newlyFulfilled, { tradeDate, stage, backfilledAt }) {
  if (!targetPacket.lateBackfills || typeof targetPacket.lateBackfills !== 'object') {
    targetPacket.lateBackfills = { updatedAt: null, items: {}, history: [] };
  }
  if (!targetPacket.lateBackfills.items || typeof targetPacket.lateBackfills.items !== 'object') {
    targetPacket.lateBackfills.items = {};
  }
  if (!Array.isArray(targetPacket.lateBackfills.history)) {
    targetPacket.lateBackfills.history = [];
  }

  for (const record of newlyFulfilled) {
    const slot = record.slot;
    const data = record.data;
    targetPacket.lateBackfills.items[slot] = record;
    targetPacket.lateBackfills.history.push({
      slot,
      label: record.label,
      stage,
      backfilledAt,
      source: record.source,
      summaryText: record.summaryText,
    });

    // 同步更新数据包顶层结构字段（不改动原 evidenceRecord.cutoff！）
    if (slot === 'dr001') targetPacket.dr001Summary = data;
    else if (slot === 'pbcOmo') targetPacket.pbcOmoSummary = data;
    else if (slot === 'lhb') targetPacket.lhbSummary = data;
    else if (slot === 'marginMarket') targetPacket.marginSummary = data;
    else if (slot === 'marginStocks') targetPacket.stockMargins = data;
    else if (slot === 'etfOfficialShares') {
      targetPacket.etfOfficialSharesBackfill = data;
      if (targetPacket.etfFlowSummary && typeof targetPacket.etfFlowSummary === 'object') {
        targetPacket.etfFlowSummary.officialLatestDate = tradeDate;
      }
    }
  }

  targetPacket.lateBackfills.updatedAt = backfilledAt;
  if (targetPacket.lateBackfills.history.length > 40) {
    targetPacket.lateBackfills.history = targetPacket.lateBackfills.history.slice(-40);
  }
  targetPacket.pendingBackfillSlots = detectPendingSlots(targetPacket);
  return targetPacket;
}

function isBackfillCancelled(options = {}) {
  return Boolean(options?.signal?.aborted || (typeof options?.isCancelled === 'function' && options.isCancelled()));
}

function makeCancelledBackfillResult(tradeDate, stage, options = {}, extra = {}) {
  return {
    ok: false,
    cancelled: true,
    statusCode: 499,
    tradeDate,
    stage,
    ...(options?.slotKey ? { slotKey: options.slotKey } : {}),
    error: '滞后回填任务已取消',
    newlyFulfilled: [],
    succeededSlots: [],
    failedSlots: [],
    pendingSlots: [],
    ...extra,
  };
}

function getWatchCodeSignature(packet) {
  return (packet?.watchStocks || [])
    .map((s) => {
      if (!s || typeof s !== 'object') return '';
      const code = String(s.code || '').trim();
      let secid = String(s.secid || '').trim();
      if (!secid && s.fullCode) {
        const rawFull = String(s.fullCode).trim().toLowerCase();
        const m = rawFull.match(/^(sh|sz|bj)(\d{6})$/i);
        secid = m ? `${m[1].toLowerCase() === 'sh' ? '1' : '0'}.${m[2]}` : rawFull;
      }
      if (!code && !secid) return '';
      return `${secid}|${code}`;
    })
    .filter(Boolean)
    .sort()
    .join(',');
}

function getMissingProposalSlotRecords(tradeDate, packet, pinnedCtx, allowedSlots) {
  const itemsObj = packet?.lateBackfills?.items || {};
  const fulfilledList = Object.values(itemsObj).filter((x) => x && x.ok);
  if (!fulfilledList.length) return [];
  const allowedSet = new Set(allowedSlots || ALL_SLOTS);
  if (!fulfilledList.some((x) => allowedSet.has(x.slot))) return [];
  const store = loadBackfillProposals(pinnedCtx);
  const existing = (store.proposals || []).find((p) => p.proposalId === `backfill-${tradeDate}`);
  if (!existing) return fulfilledList;
  const existingSlots = new Set((existing.backfilledSlots || []).map((x) => x.slot));
  return fulfilledList.filter((x) => !existingSlots.has(x.slot));
}

function setDerivedPendingFlag(packet, kind, wsFlagKey, pending) {
  if (!packet.lateBackfills || typeof packet.lateBackfills !== 'object') {
    packet.lateBackfills = { updatedAt: null, items: {}, history: [] };
  }
  const mapKey = kind === 'html' ? 'pendingHtmlRerender' : 'pendingProposalSync';
  if (!packet.lateBackfills[mapKey] || typeof packet.lateBackfills[mapKey] !== 'object') {
    packet.lateBackfills[mapKey] = {};
  }
  const prev = Boolean(packet.lateBackfills[mapKey][wsFlagKey]);
  if (pending) {
    packet.lateBackfills[mapKey][wsFlagKey] = true;
    return !prev;
  }
  if (Object.prototype.hasOwnProperty.call(packet.lateBackfills[mapKey], wsFlagKey)) {
    delete packet.lateBackfills[mapKey][wsFlagKey];
    return true;
  }
  return false;
}

/**
 * 对单个交易日的已落盘数据包执行滞后数据自动回填（按交易日加锁 + 写前重读合并）
 */
async function backfillPacketForDate(tradeDate, options = {}) {
  const pinnedCtx = getPinnedWorkspaceContext(options);
  const stage = options.stage || 'all'; // 'evening' | 'next_morning' | 'all'
  const slotSpec = resolveAllowedSlots(stage, options);
  if (slotSpec.error) {
    return {
      ok: false,
      statusCode: 400,
      tradeDate,
      stage,
      error: slotSpec.error,
      newlyFulfilled: [],
      succeededSlots: [],
      failedSlots: [],
      pendingSlots: [],
    };
  }
  if (isBackfillCancelled(options)) {
    return makeCancelledBackfillResult(tradeDate, stage, options);
  }

  const packetsBaseDir = pinnedCtx.packetsDir;
  const lockKey = `${packetsBaseDir}::${tradeDate}`;
  const wsFlagKey = pinnedCtx.workspaceId.toLowerCase();
  return withDatePacketLock(lockKey, async () => {
    if (isBackfillCancelled(options)) {
      return makeCancelledBackfillResult(tradeDate, stage, options);
    }
    if (!options?.deps?.restoreShareFile && !options?.deps?.unlinkShareFile) {
      const journalRec = recoverPendingDualCommitJournal(pinnedCtx.etfShareHistoryWritePath);
      if (journalRec?.pendingManualInspection || journalRec?.error) {
        return {
          ok: false,
          statusCode: 409,
          code: 'PENDING_DUAL_COMMIT_INSPECTION',
          pendingManualInspection: true,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          error: `检测到未恢复的 ETF 份额双写事务日志（${journalRec.error || '需人工核查'}），已暂停写入以防覆盖`,
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots: [],
          pendingSlots: [],
        };
      }
    }
    const packetPath = path.join(packetsBaseDir, `${tradeDate}_intraday_packet.json`);
    if (!fs.existsSync(packetPath)) {
      return {
        ok: false,
        statusCode: 404,
        tradeDate,
        stage,
        skipped: 'packet_not_found',
        error: `未找到交易日 ${tradeDate} 的本地数据包`,
        newlyFulfilled: [],
        succeededSlots: [],
        failedSlots: [],
        pendingSlots: [],
      };
    }

    let packet;
    try {
      packet = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
    } catch (err) {
      return {
        ok: false,
        statusCode: 500,
        tradeDate,
        stage,
        error: `数据包读取失败：${err.message}`,
        newlyFulfilled: [],
        succeededSlots: [],
        failedSlots: [],
        pendingSlots: [],
      };
    }

    if (
      packet.workspaceId &&
      path.resolve(String(packet.workspaceId)).toLowerCase() !== pinnedCtx.workspaceId.toLowerCase()
    ) {
      return {
        ok: false,
        statusCode: 409,
        tradeDate,
        stage,
        ...(options.slotKey ? { slotKey: options.slotKey } : {}),
        error: '数据包所属工作区与当前回补上下文不一致，已阻止跨工作区写入',
        newlyFulfilled: [],
        succeededSlots: [],
        failedSlots: [],
        pendingSlots: [],
      };
    }

    const initialWorkspaceNorm = packet.workspaceId ? path.resolve(String(packet.workspaceId)).toLowerCase() : null;
    const initialFetchedAt = packet.fetchedAt ? String(packet.fetchedAt).trim() : null;
    const initialWatchSig = getWatchCodeSignature(packet);
    const pendingAll = detectPendingSlots(packet);
    const targetSlots = pendingAll.filter((s) => slotSpec.allowedSlots.includes(s));

    if (!targetSlots.length) {
      const missingPropRecords =
        options.skipProposal !== true ? getMissingProposalSlotRecords(tradeDate, packet, pinnedCtx, slotSpec.allowedSlots) : [];
      const pendingPropFlag =
        options.skipProposal !== true && Boolean(packet.lateBackfills?.pendingProposalSync?.[wsFlagKey]);
      const pendingHtmlFlag =
        options.skipHtmlRerender !== true && Boolean(packet.lateBackfills?.pendingHtmlRerender?.[wsFlagKey]);
      const hasCommittedForAllowed = Object.values(packet.lateBackfills?.items || {}).some(
        (x) => x && x.ok && slotSpec.allowedSlots.includes(x.slot)
      );

      if (missingPropRecords.length === 0 && !pendingPropFlag && !pendingHtmlFlag) {
        return {
          ok: true,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          skipped: 'no_pending_slots',
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots: [],
          pendingSlots: [],
          remainingPending: pendingAll,
        };
      }

      if (isBackfillCancelled(options)) {
        return makeCancelledBackfillResult(tradeDate, stage, options);
      }

      let htmlResult = { rerendered: false };
      let htmlError = null;
      let proposal = null;
      let proposalError = null;
      let flagDirty = false;

      if (options.skipHtmlRerender !== true && (pendingHtmlFlag || (hasCommittedForAllowed && missingPropRecords.length > 0))) {
        htmlResult = tryRerenderArchivedHtml(tradeDate, packet, pinnedCtx, { requireOutput: pendingHtmlFlag });
        if (htmlResult.error) {
          htmlError = htmlResult.reason || 'HTML 简报重渲染失败';
          flagDirty = setDerivedPendingFlag(packet, 'html', wsFlagKey, true) || flagDirty;
        } else {
          flagDirty = setDerivedPendingFlag(packet, 'html', wsFlagKey, false) || flagDirty;
        }
      }

      if (options.skipProposal !== true && (missingPropRecords.length > 0 || pendingPropFlag)) {
        try {
          proposal = upsertPendingProposal(tradeDate, packet, missingPropRecords, pinnedCtx);
          flagDirty = setDerivedPendingFlag(packet, 'proposal', wsFlagKey, false) || flagDirty;
        } catch (err) {
          proposalError = err?.message || '台账补录提案写入失败';
          flagDirty = setDerivedPendingFlag(packet, 'proposal', wsFlagKey, true) || flagDirty;
        }
      }

      if (flagDirty) {
        try {
          atomicWriteFileSync(packetPath, JSON.stringify(packet, null, 2), 'utf8');
        } catch {
          // non-fatal
        }
      }

      if (proposalError || htmlError) {
        return {
          ok: false,
          statusCode: 500,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          error: [htmlError, proposalError].filter(Boolean).join('; '),
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots: [],
          pendingSlots: [],
          remainingPending: pendingAll,
          htmlRerendered: Boolean(htmlResult.rerendered),
          htmlFilePath: htmlResult.filePath || null,
          proposalId: proposal?.proposalId || null,
        };
      }

      return {
        ok: true,
        tradeDate,
        stage,
        ...(options.slotKey ? { slotKey: options.slotKey } : {}),
        rebuiltDerivedArtifacts: true,
        newlyFulfilled: [],
        succeededSlots: [],
        failedSlots: [],
        pendingSlots: [],
        remainingPending: pendingAll,
        htmlRerendered: Boolean(htmlResult.rerendered),
        htmlFilePath: htmlResult.filePath || null,
        proposalId: proposal?.proposalId || null,
      };
    }

    const deps = options.deps || {};
    const fDr001 = deps.fetchDR001 || fetchDR001;
    const fOmo = deps.fetchPbcOmo || fetchPbcOmo;
    const fLhb = deps.fetchLhbSeatSummary || fetchLhbSeatSummary;
    const fMarginMkt = deps.fetchMarketMargin || fetchMarketMargin;
    const fMarginStk = deps.fetchStockMargins || fetchStockMargins;
    const fEtfShares = deps.fetchExchangeEtfOfficialShares || fetchExchangeEtfOfficialShares;

    const watchCodes = (packet.watchStocks || []).map((s) => s.code).filter(Boolean);
    const slotOptions = {
      signal: options.signal,
      isCancelled: () => isBackfillCancelled(options),
      workspaceId: pinnedCtx.workspaceId,
      packetsDir: pinnedCtx.packetsDir,
      etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath,
      etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath,
      deferPersist: true,
    };
    const fetchedEntries = await Promise.all(
      targetSlots.map(async (slot) => {
        try {
          let data = null;
          if (slot === 'dr001') data = await fDr001(tradeDate, slotOptions);
          else if (slot === 'pbcOmo') data = await fOmo(tradeDate, slotOptions);
          else if (slot === 'lhb') data = await fLhb(tradeDate, slotOptions);
          else if (slot === 'marginMarket') data = await fMarginMkt(tradeDate, slotOptions);
          else if (slot === 'marginStocks') data = await fMarginStk(tradeDate, watchCodes, slotOptions);
          else if (slot === 'etfOfficialShares') data = await fEtfShares(tradeDate, [], slotOptions);
          return { slot, data };
        } catch (err) {
          return { slot, data: { ok: false, reason: err.message } };
        }
      })
    );

    if (isBackfillCancelled(options) || fetchedEntries.some((e) => e?.data?.cancelled)) {
      return makeCancelledBackfillResult(tradeDate, stage, options);
    }

    const backfilledAt = nowOffsetISO();
    const newlyFulfilled = [];
    const succeededSlots = [];
    const failedSlots = [];
    const pendingSlots = [];
    const permanentlyUnavailableSlots = [];
    const stillPendingDetails = [];

    for (const { slot, data } of fetchedEntries) {
      if (data && data.ok) {
        const summaryText = formatSlotSummaryText(slot, data);
        const record = {
          ok: true,
          slot,
          label: SLOT_LABELS[slot] || slot,
          tradeDate,
          backfilledAt,
          disclosedAt: slot === 'dr001' ? data.publishedAt ?? null : data.observedAt || backfilledAt,
          observedAt: data.observedAt || backfilledAt,
          source: data.source || '',
          summaryText,
          data,
        };
        newlyFulfilled.push(record);
        succeededSlots.push(slot);
      } else if (data && data.pendingDisclosure && !data.hardError) {
        const reason = data.reason || '暂未披露';
        pendingSlots.push(slot);
        stillPendingDetails.push({
          slot,
          label: SLOT_LABELS[slot] || slot,
          pendingDisclosure: true,
          reason,
        });
      } else {
        const terminal = classifyTerminalUnavailableSlot(slot, tradeDate, data);
        if (terminal) {
          permanentlyUnavailableSlots.push(terminal);
          stillPendingDetails.push({
            slot,
            label: SLOT_LABELS[slot] || slot,
            pendingDisclosure: false,
            status: 'permanently_unavailable',
            terminalStatus: 'permanently_unavailable',
            errorCode: terminal.errorCode,
            reason: terminal.reason,
          });
        } else {
          const reason = data?.reason || data?.error || '上游接口未返回有效数据';
          failedSlots.push({
            slot,
            label: SLOT_LABELS[slot] || slot,
            reason,
            ...(data?.errorCode ? { errorCode: data.errorCode } : {}),
          });
          stillPendingDetails.push({
            slot,
            label: SLOT_LABELS[slot] || slot,
            pendingDisclosure: false,
            reason,
          });
        }
      }
    }

    let finalPacket = packet;
    let htmlResult = { rerendered: false };
    let htmlError = null;
    let proposal = null;
    let proposalError = null;

    if (newlyFulfilled.length > 0) {
      if (isBackfillCancelled(options)) {
        return makeCancelledBackfillResult(tradeDate, stage, options);
      }
      // 提交前重读最新落盘数据包并校验工作区/版本/观察股列表，防止并发跨工作区覆盖
      try {
        finalPacket = JSON.parse(fs.readFileSync(packetPath, 'utf8'));
      } catch (err) {
        return {
          ok: false,
          statusCode: 500,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          error: `写前数据包重读失败，已中止覆盖：${err.message}`,
          backfilledAt,
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots,
          pendingSlots,
          stillPending: stillPendingDetails,
          remainingPending: pendingAll,
        };
      }
      const latestWorkspaceNorm = finalPacket.workspaceId
        ? path.resolve(String(finalPacket.workspaceId)).toLowerCase()
        : null;
      if (
        (latestWorkspaceNorm && latestWorkspaceNorm !== pinnedCtx.workspaceId.toLowerCase()) ||
        initialWorkspaceNorm !== latestWorkspaceNorm
      ) {
        return {
          ok: false,
          statusCode: 409,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          error: '写前校验失败：数据包所属工作区已变更，已中止提交',
          backfilledAt,
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots,
          pendingSlots,
          stillPending: stillPendingDetails,
          remainingPending: pendingAll,
        };
      }
      const latestWatchSig = getWatchCodeSignature(finalPacket);
      const latestFetchedAt = finalPacket.fetchedAt ? String(finalPacket.fetchedAt).trim() : null;
      if (latestWatchSig !== initialWatchSig || latestFetchedAt !== initialFetchedAt) {
        return {
          ok: false,
          statusCode: 409,
          tradeDate,
          stage,
          ...(options.slotKey ? { slotKey: options.slotKey } : {}),
          error: '写前校验失败：数据包版本或观察股集合在回补期间已被并发替换，已中止提交以防跨工作区污染',
          backfilledAt,
          newlyFulfilled: [],
          succeededSlots: [],
          failedSlots,
          pendingSlots,
          stillPending: stillPendingDetails,
          remainingPending: pendingAll,
        };
      }
      if (!finalPacket.workspaceId) {
        finalPacket.workspaceId = pinnedCtx.workspaceId;
      }

      // 写前校验与取消门禁全部通过后，再提交延迟持久化的 ETF 官方份额入库（先快照现有份额文件以便后续写包失败时原子回滚）
      const etfEngine = require('./etf-flow-engine.cjs');
      let sharePath = null;
      let shareExistedBefore = false;
      let shareSnapshotBuf = null;
      let shareCommitted = false;
      let journalPath = null;
      let dualCommitJournalWriteFailed = false;

      const etfIdx = newlyFulfilled.findIndex((r) => r.slot === 'etfOfficialShares' && r.data?._deferredShareImport);
      if (etfIdx >= 0) {
        const etfRec = newlyFulfilled[etfIdx];
        const deferred = etfRec.data._deferredShareImport;
        const commitShareImport =
          typeof deps.importOfficialShares === 'function' ? deps.importOfficialShares : etfEngine.importOfficialShares;
        sharePath =
          deferred?.importOpts?.shareHistoryWritePath ||
          pinnedCtx.etfShareHistoryWritePath ||
          (typeof etfEngine.resolveWorkspaceShareHistoryFile === 'function'
            ? etfEngine.resolveWorkspaceShareHistoryFile(pinnedCtx.workspaceId, true)
            : null);
        let journalWritten = false;
        try {
          if (!sharePath) {
            throw new Error('无法解析 ETF 份额历史库写入路径，已中止双写提交');
          }
          shareExistedBefore = fs.existsSync(sharePath);
          if (shareExistedBefore) {
            shareSnapshotBuf = fs.readFileSync(sharePath);
          }
          journalPath = getDualCommitJournalPath(sharePath);
          if (!journalPath) {
            throw new Error('无法生成 ETF 双写事务日志路径，已中止双写提交');
          }
          const writeJournalFile =
            typeof deps.writeJournalFile === 'function'
              ? deps.writeJournalFile
              : (targetPath, content) => atomicWriteFileSync(targetPath, content, 'utf8');
          writeJournalFile(
            journalPath,
            JSON.stringify({
              version: 1,
              createdAt: nowOffsetISO(),
              workspaceId: pinnedCtx.workspaceId,
              tradeDate,
              backfilledAt,
              packetPath,
              sharePath,
              shareExistedBefore,
              shareBackupBase64: shareExistedBefore && shareSnapshotBuf ? shareSnapshotBuf.toString('base64') : null,
            })
          );
          journalWritten = true;
          const imp = commitShareImport(deferred.records, {
            ...deferred.importOpts,
            signal: options.signal,
            isCancelled: () => isBackfillCancelled(options),
          });
          if (!imp || imp.ok === false || !Number.isFinite(imp.imported) || imp.imported <= 0) {
            throw new Error(imp?.error || 'ETF 官方份额未能写入本地历史库');
          }
          shareCommitted = true;
          if (!sharePath && imp.writePath) {
            sharePath = imp.writePath;
          }
          etfRec.data.importedCount = imp.imported;
          etfRec.data.source = '上交所 + 深交所 ETF 官方份额公告（已入库 etf-shares-history）';
          etfRec.source = etfRec.data.source;
          delete etfRec.data.deferredPersist;
          etfRec.summaryText = formatSlotSummaryText('etfOfficialShares', etfRec.data);
        } catch (err) {
          if (journalWritten) {
            safeUnlinkFile(journalPath);
          } else {
            dualCommitJournalWriteFailed = true;
          }
          if (err?.cancelled || err?.statusCode === 499 || isBackfillCancelled(options)) {
            return makeCancelledBackfillResult(tradeDate, stage, options);
          }
          if (err?.statusCode === 409) {
            return {
              ok: false,
              statusCode: 409,
              tradeDate,
              stage,
              ...(options.slotKey ? { slotKey: options.slotKey } : {}),
              error: err?.message || '写前校验失败：工作空间已切换，ETF 官方份额写入已取消',
              backfilledAt,
              newlyFulfilled: [],
              succeededSlots: [],
              failedSlots,
              pendingSlots,
              stillPending: stillPendingDetails,
              remainingPending: pendingAll,
            };
          }
          const failReason = err?.message || 'ETF 官方份额写入本地历史库失败';
          newlyFulfilled.splice(etfIdx, 1);
          const succIdx = succeededSlots.indexOf('etfOfficialShares');
          if (succIdx >= 0) succeededSlots.splice(succIdx, 1);
          failedSlots.push({
            slot: 'etfOfficialShares',
            label: SLOT_LABELS.etfOfficialShares || 'etfOfficialShares',
            reason: failReason,
          });
          stillPendingDetails.push({
            slot: 'etfOfficialShares',
            label: SLOT_LABELS.etfOfficialShares || 'etfOfficialShares',
            pendingDisclosure: false,
            reason: failReason,
          });
          if (dualCommitJournalWriteFailed) {
            const abortedSlots = succeededSlots.map((slot) => ({
              slot,
              label: SLOT_LABELS[slot] || slot,
              reason: `ETF 双写事务日志写入失败，已整批中止数据包写入：${failReason}`,
            }));
            return {
              ok: false,
              statusCode: 502,
              dualCommitJournalWriteFailed: true,
              tradeDate,
              stage,
              ...(options.slotKey ? { slotKey: options.slotKey } : {}),
              error: `ETF 双写事务日志写入失败，已整批中止提交：${failReason}`,
              backfilledAt,
              newlyFulfilled: [],
              succeededSlots: [],
              failedSlots: [...failedSlots, ...abortedSlots],
              pendingSlots,
              stillPending: stillPendingDetails,
              remainingPending: pendingAll,
            };
          }
        }
      }

      if (newlyFulfilled.length > 0 && !dualCommitJournalWriteFailed) {
        const writePacketFile =
          typeof deps.writePacketFile === 'function'
            ? deps.writePacketFile
            : (targetPath, content) => atomicWriteFileSync(targetPath, content, 'utf8');
        applyFulfilledRecordsToPacket(finalPacket, newlyFulfilled, { tradeDate, stage, backfilledAt });
        try {
          writePacketFile(packetPath, JSON.stringify(finalPacket, null, 2));
          safeUnlinkFile(journalPath);
        } catch (err) {
          let rollbackAttempted = false;
          let rollbackSucceeded = true;
          let rollbackError = null;
          if (shareCommitted && sharePath) {
            rollbackAttempted = true;
            try {
              if (shareExistedBefore && shareSnapshotBuf !== null) {
                if (typeof deps.restoreShareFile === 'function') {
                  deps.restoreShareFile(sharePath, shareSnapshotBuf);
                } else {
                  atomicWriteFileSync(sharePath, shareSnapshotBuf, null);
                }
              } else if (!shareExistedBefore && fs.existsSync(sharePath)) {
                if (typeof deps.unlinkShareFile === 'function') {
                  deps.unlinkShareFile(sharePath);
                } else {
                  fs.unlinkSync(sharePath);
                }
              }
            } catch (rbErr) {
              rollbackSucceeded = false;
              const rawRb = String(rbErr?.message || rbErr?.code || 'rollback_failed').trim();
              rollbackError = rawRb
                .replace(/duckdb_all/gi, '本地行情仓全库')
                .replace(/duckdb/gi, '本地行情仓')
                .replace(/sqlite[0-9]*/gi, '本地索引库')
                .slice(0, 240);
            } finally {
              try {
                if (typeof etfEngine.clearEtfCaches === 'function') {
                  etfEngine.clearEtfCaches();
                }
              } catch {
                // ignore cache clear error
              }
            }
          }
          if (journalPath) {
            if (rollbackSucceeded) {
              safeUnlinkFile(journalPath);
            } else {
              try {
                atomicWriteFileSync(
                  journalPath,
                  JSON.stringify({
                    version: 1,
                    createdAt: nowOffsetISO(),
                    workspaceId: pinnedCtx.workspaceId,
                    tradeDate,
                    backfilledAt,
                    packetPath,
                    sharePath,
                    shareExistedBefore,
                    shareBackupBase64:
                      shareExistedBefore && shareSnapshotBuf ? shareSnapshotBuf.toString('base64') : null,
                    rollbackFailed: true,
                    rollbackError,
                  }),
                  'utf8'
                );
              } catch {
                // ignore journal update error
              }
            }
          }
          const writeErrMsg = String(err?.message || 'write_failed').trim();
          const rollbackErrMsg =
            rollbackAttempted && !rollbackSucceeded
              ? `数据包写入失败，且 ETF 份额补偿回滚失败（可能存在部分提交状态，请人工核查）：${writeErrMsg}；回滚错误：${rollbackError}`
              : `数据包写入失败，已回滚已提交变更：${writeErrMsg}`;
          const rollbackStatusCode = err?.code === 'EACCES' || err?.code === 'EPERM' ? 500 : 502;
          return {
            ok: false,
            statusCode: rollbackStatusCode,
            ...(rollbackAttempted
              ? {
                  rollbackOk: rollbackSucceeded,
                  ...(rollbackSucceeded
                    ? {}
                    : {
                        rollbackError,
                        partialCommitWarning: 'ETF 官方份额库与数据包状态可能不一致，请人工核查',
                      }),
                }
              : {}),
            tradeDate,
            stage,
            ...(options.slotKey ? { slotKey: options.slotKey } : {}),
            error: rollbackErrMsg,
            backfilledAt,
            newlyFulfilled: [],
            succeededSlots: [],
            failedSlots: [
              ...failedSlots,
              ...succeededSlots.map((slot) => ({
                slot,
                label: SLOT_LABELS[slot] || slot,
                reason: rollbackErrMsg,
              })),
            ],
            pendingSlots,
            stillPending: stillPendingDetails,
            remainingPending: pendingAll,
          };
        }

        // 自动重渲染已存在的 HTML 简报（使用入口固定工作区上下文）
        let flagDirty = false;
        if (options.skipHtmlRerender !== true) {
          htmlResult = tryRerenderArchivedHtml(tradeDate, finalPacket, pinnedCtx);
          if (htmlResult.error) {
            htmlError = htmlResult.reason || 'HTML 简报重渲染失败';
            flagDirty = setDerivedPendingFlag(finalPacket, 'html', wsFlagKey, true) || flagDirty;
          } else {
            flagDirty = setDerivedPendingFlag(finalPacket, 'html', wsFlagKey, false) || flagDirty;
          }
        }
        // 方案 1：仅生成/更新待确认台账补录提案，绝不静默改写三库 Markdown（使用入口固定工作区上下文）
        if (options.skipProposal !== true) {
          try {
            proposal = upsertPendingProposal(tradeDate, finalPacket, newlyFulfilled, pinnedCtx);
            flagDirty = setDerivedPendingFlag(finalPacket, 'proposal', wsFlagKey, false) || flagDirty;
          } catch (err) {
            proposalError = err?.message || '台账补录提案写入失败';
            flagDirty = setDerivedPendingFlag(finalPacket, 'proposal', wsFlagKey, true) || flagDirty;
          }
        }
        if (flagDirty) {
          try {
            atomicWriteFileSync(packetPath, JSON.stringify(finalPacket, null, 2), 'utf8');
          } catch {
            // non-fatal
          }
        }
      }
    }

    // 持久化终态 permanently_unavailable 标记，防止历史滚窗过期日期（如 DR001）陷入每分钟无限重试风暴
    if (permanentlyUnavailableSlots.length > 0 && !isBackfillCancelled(options)) {
      try {
        const diskPkt = newlyFulfilled.length > 0 ? finalPacket : JSON.parse(fs.readFileSync(packetPath, 'utf8'));
        if (!diskPkt.lateBackfills || typeof diskPkt.lateBackfills !== 'object') {
          diskPkt.lateBackfills = { items: {} };
        }
        if (!diskPkt.lateBackfills.items || typeof diskPkt.lateBackfills.items !== 'object') {
          diskPkt.lateBackfills.items = {};
        }
        for (const term of permanentlyUnavailableSlots) {
          if (!diskPkt.lateBackfills.items[term.slot]?.ok) {
            diskPkt.lateBackfills.items[term.slot] = {
              ok: false,
              slot: term.slot,
              label: term.label,
              tradeDate,
              status: 'permanently_unavailable',
              terminalStatus: 'permanently_unavailable',
              errorCode: term.errorCode,
              reason: term.reason,
              checkedAt: backfilledAt,
              ...(term.latestDisclosedDate ? { latestDisclosedDate: term.latestDisclosedDate } : {}),
            };
          }
        }
        diskPkt.pendingBackfillSlots = detectPendingSlots(diskPkt);
        diskPkt.lateBackfills.lastCheckedAt = backfilledAt;
        finalPacket = diskPkt;
        const writePacketFile =
          typeof deps.writePacketFile === 'function'
            ? deps.writePacketFile
            : (targetPath, content) => atomicWriteFileSync(targetPath, content, 'utf8');
        writePacketFile(packetPath, JSON.stringify(finalPacket, null, 2));
      } catch {
        // non-fatal
      }
    }

    const remainingPending = detectPendingSlots(finalPacket);
    if (failedSlots.length > 0 || proposalError || htmlError) {
      const hasSlotFailure = failedSlots.length > 0;
      const partialFailure = hasSlotFailure && succeededSlots.length > 0;
      const errMsgs = [
        ...failedSlots.map((d) => `${d.slot}: ${d.reason}`),
        htmlError,
        proposalError,
      ].filter(Boolean);
      return {
        ok: false,
        partialFailure,
        statusCode: hasSlotFailure ? 502 : 500,
        tradeDate,
        stage,
        ...(options.slotKey ? { slotKey: options.slotKey } : {}),
        error: errMsgs.join('; ') || '滞后槽位回填失败',
        backfilledAt,
        newlyFulfilled: newlyFulfilled.map((x) => ({ slot: x.slot, label: x.label, summaryText: x.summaryText })),
        succeededSlots,
        failedSlots,
        pendingSlots,
        permanentlyUnavailableSlots,
        stillPending: stillPendingDetails,
        remainingPending,
        htmlRerendered: Boolean(htmlResult.rerendered),
        htmlFilePath: htmlResult.filePath || null,
        proposalId: proposal?.proposalId || null,
      };
    }

    return {
      ok: true,
      tradeDate,
      stage,
      ...(options.slotKey ? { slotKey: options.slotKey } : {}),
      backfilledAt,
      newlyFulfilled: newlyFulfilled.map((x) => ({ slot: x.slot, label: x.label, summaryText: x.summaryText })),
      succeededSlots,
      failedSlots: [],
      pendingSlots,
      permanentlyUnavailableSlots,
      stillPending: stillPendingDetails,
      remainingPending,
      htmlRerendered: Boolean(htmlResult.rerendered),
      htmlFilePath: htmlResult.filePath || null,
      proposalId: proposal?.proposalId || null,
    };
  });
}

/**
 * 扫描最近若干个交易日数据包并执行自动回填
 */
async function runDelayedBackfillBatch(options = {}) {
  const pinnedCtx = getPinnedWorkspaceContext(options);
  const pinnedOpts = {
    ...options,
    workspaceId: pinnedCtx.workspaceId,
    paths: pinnedCtx.paths,
    packetsDir: pinnedCtx.packetsDir,
    exportHtmlDir: pinnedCtx.exportHtmlDir,
    proposalsWritePath: pinnedCtx.proposalsWritePath,
    proposalsReadPath: pinnedCtx.proposalsReadPath,
    etfShareHistoryWritePath: pinnedCtx.etfShareHistoryWritePath,
    etfShareHistoryReadPath: pinnedCtx.etfShareHistoryReadPath,
  };
  if (isBackfillCancelled(pinnedOpts)) {
    return {
      ok: false,
      cancelled: true,
      statusCode: 499,
      error: '滞后回填任务已取消',
      stage: options.stage || 'all',
      checkedDates: [],
      totalFulfilled: 0,
      rerenderedCount: 0,
      succeededSlots: [],
      failedSlots: [],
      pendingSlots: [],
      results: [],
    };
  }
  let targetDates;
  try {
    targetDates = options.date ? [options.date] : listRecentPacketDates(options.lookbackPackets || 3, pinnedCtx.packetsDir);
  } catch (err) {
    return {
      ok: false,
      statusCode: 500,
      error: `数据包目录扫描失败：${err?.message || err}`,
      stage: options.stage || 'all',
      checkedDates: [],
      totalFulfilled: 0,
      rerenderedCount: 0,
      succeededSlots: [],
      failedSlots: [],
      pendingSlots: [],
      results: [],
    };
  }
  const results = [];
  for (const dt of targetDates) {
    if (isBackfillCancelled(pinnedOpts)) {
      return {
        ok: false,
        cancelled: true,
        statusCode: 499,
        error: '滞后回填任务已取消',
        stage: options.stage || 'all',
        checkedDates: targetDates.slice(0, results.length),
        totalFulfilled: results.reduce((s, r) => s + (r.newlyFulfilled?.length || 0), 0),
        rerenderedCount: results.filter((r) => r.htmlRerendered).length,
        succeededSlots: [...new Set(results.flatMap((r) => (Array.isArray(r?.succeededSlots) ? r.succeededSlots : [])))],
        failedSlots: results.flatMap((r) => (Array.isArray(r?.failedSlots) ? r.failedSlots : [])),
        pendingSlots: [...new Set(results.flatMap((r) => (Array.isArray(r?.pendingSlots) ? r.pendingSlots : [])))],
        results,
      };
    }
    const res = await backfillPacketForDate(dt, pinnedOpts);
    results.push(res);
    if (res?.cancelled) {
      return {
        ok: false,
        cancelled: true,
        statusCode: 499,
        error: res.error || '滞后回填任务已取消',
        stage: options.stage || 'all',
        checkedDates: targetDates.slice(0, results.length),
        totalFulfilled: results.reduce((s, r) => s + (r.newlyFulfilled?.length || 0), 0),
        rerenderedCount: results.filter((r) => r.htmlRerendered).length,
        succeededSlots: [...new Set(results.flatMap((r) => (Array.isArray(r?.succeededSlots) ? r.succeededSlots : [])))],
        failedSlots: results.flatMap((r) => (Array.isArray(r?.failedSlots) ? r.failedSlots : [])),
        pendingSlots: [...new Set(results.flatMap((r) => (Array.isArray(r?.pendingSlots) ? r.pendingSlots : [])))],
        results,
      };
    }
  }
  const totalFulfilled = results.reduce((s, r) => s + (r.newlyFulfilled?.length || 0), 0);
  const rerenderedCount = results.filter((r) => r.htmlRerendered).length;
  const failedResults = results.filter((r) => !r || r.ok === false);
  const succeededSlots = [...new Set(results.flatMap((r) => (Array.isArray(r?.succeededSlots) ? r.succeededSlots : [])))];
  const failedSlots = results.flatMap((r) => (Array.isArray(r?.failedSlots) ? r.failedSlots : []));
  const pendingSlots = [...new Set(results.flatMap((r) => (Array.isArray(r?.pendingSlots) ? r.pendingSlots : [])))];
  const permanentlyUnavailableSlots = results.flatMap((r) =>
    Array.isArray(r?.permanentlyUnavailableSlots) ? r.permanentlyUnavailableSlots : []
  );
  const hasAnySuccess = results.some((r) => r && (r.ok === true || (r.succeededSlots && r.succeededSlots.length > 0)));
  const partialFailure = failedResults.length > 0 && hasAnySuccess;
  const ok = failedResults.length === 0;
  return {
    ok,
    ...(failedResults.length > 0
      ? {
          statusCode: failedResults.some((r) => r?.statusCode === 502) ? 502 : failedResults[0]?.statusCode || 502,
          partialFailure,
          error: failedResults.map((r) => r?.error || r?.skipped).filter(Boolean).join('; ') || '回填执行失败',
        }
      : {}),
    stage: options.stage || 'all',
    checkedDates: targetDates,
    totalFulfilled,
    rerenderedCount,
    succeededSlots,
    failedSlots,
    pendingSlots,
    permanentlyUnavailableSlots,
    results,
  };
}

registerRetryHandler('delayed_backfill', async (payload = {}, ctx = null) => {
  const ac = new AbortController();
  const isCancelled = () => Boolean(ctx?.isCancelled?.() || ac.signal.aborted);
  ctx?.onCancel?.(() => ac.abort());
  const retryOpts = {
    stage: payload?.stage || 'all',
    slotKey: payload?.slotKey,
    slots: payload?.slots,
    lookbackPackets: payload?.lookbackPackets,
    workspaceId: payload?.workspaceId,
    packetsDir: payload?.packetsDir,
    exportHtmlDir: payload?.exportHtmlDir,
    proposalsWritePath: payload?.proposalsWritePath,
    proposalsReadPath: payload?.proposalsReadPath,
    etfShareHistoryWritePath: payload?.etfShareHistoryWritePath,
    etfShareHistoryReadPath: payload?.etfShareHistoryReadPath,
    paths: payload?.paths,
    isCancelled,
    signal: ac.signal,
  };
  const res = payload?.date
    ? await backfillPacketForDate(payload.date, retryOpts)
    : await runDelayedBackfillBatch(retryOpts);
  if (!res || res.ok === false) {
    throw Object.assign(new Error(res?.error || res?.skipped || '滞后回填重试失败'), {
      statusCode: Number.isInteger(res?.statusCode) ? res.statusCode : 502,
      result: res ?? null,
    });
  }
  return res;
});

function getDelayedBackfillOverview(options = {}) {
  const pinnedCtx = getPinnedWorkspaceContext(options);
  const journalInfo = inspectPendingDualCommitJournal(pinnedCtx.etfShareHistoryWritePath);
  const pendingManualInspection = Boolean(journalInfo?.pendingManualInspection);
  const dualCommitJournalError = pendingManualInspection
    ? journalInfo?.error || 'rollback_failed_pending_inspection'
    : null;
  const pendingDualCommitRecovery = Boolean(journalInfo?.exists && journalInfo?.valid && journalInfo?.pendingRecovery);
  const proposalsStore = loadBackfillProposals(pinnedCtx);
  let recentDates = [];
  try {
    recentDates = listRecentPacketDates(5, pinnedCtx.packetsDir);
  } catch (err) {
    const scanError = err?.message || 'backfill_dir_unreadable';
    return {
      ok: false,
      status: 'error',
      scanError,
      error: scanError,
      ...(pendingManualInspection ? { pendingManualInspection: true, dualCommitJournalError } : {}),
      ...(pendingDualCommitRecovery
        ? {
            pendingDualCommitRecovery: true,
            pendingDualCommitAction: journalInfo.action || null,
            pendingDualCommitTradeDate: journalInfo.tradeDate || null,
          }
        : {}),
      updatedAt: proposalsStore.updatedAt,
      pendingProposalCount: proposalsStore.proposals.filter((p) => p.status === 'pending').length,
      proposals: proposalsStore.proposals,
      packetStatuses: [],
    };
  }
  const packetStatuses = recentDates.map((dt) => {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(pinnedCtx.packetsDir, `${dt}_intraday_packet.json`), 'utf8'));
      const pending = detectPendingSlots(p);
      const fulfilled = Object.values(p.lateBackfills?.items || {})
        .filter((x) => x && x.ok)
        .map((x) => ({ slot: x.slot, label: x.label, backfilledAt: x.backfilledAt, summaryText: x.summaryText }));
      return {
        tradeDate: dt,
        originalCutoff: p.evidenceRecord?.cutoff || p.fetchedAt || null,
        backfillUpdatedAt: p.lateBackfills?.updatedAt || null,
        fulfilledCount: fulfilled.length,
        pendingCount: pending.length,
        fulfilled,
        pending: pending.map((s) => ({ slot: s, label: SLOT_LABELS[s] || s })),
      };
    } catch {
      return { tradeDate: dt, error: 'read_failed' };
    }
  });
  const readFailedDates = packetStatuses.filter((p) => p.error).map((p) => p.tradeDate).filter(Boolean);
  return {
    ok: true,
    updatedAt: proposalsStore.updatedAt,
    pendingProposalCount: proposalsStore.proposals.filter((p) => p.status === 'pending').length,
    readFailedCount: readFailedDates.length,
    readFailedDates,
    hasReadErrors: readFailedDates.length > 0,
    ...(pendingManualInspection ? { pendingManualInspection: true, dualCommitJournalError } : {}),
    ...(pendingDualCommitRecovery
      ? {
          pendingDualCommitRecovery: true,
          pendingDualCommitAction: journalInfo.action || null,
          pendingDualCommitTradeDate: journalInfo.tradeDate || null,
        }
      : {}),
    proposals: proposalsStore.proposals,
    packetStatuses,
  };
}

module.exports = {
  SLOT_LABELS,
  detectPendingSlots,
  formatSlotSummaryText,
  withDatePacketLock,
  listRecentPacketDates,
  resolveWorkspaceStateFile,
  resolveWorkspacePacketsDir,
  getPinnedWorkspaceContext,
  getDualCommitJournalPath,
  inspectPendingDualCommitJournal,
  recoverPendingDualCommitJournal,
  backfillPacketForDate,
  runDelayedBackfillBatch,
  loadBackfillProposals,
  resolveBackfillProposal,
  getDelayedBackfillOverview,
};
