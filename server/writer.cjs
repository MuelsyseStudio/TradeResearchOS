'use strict';

const { checkJudgmentChartEvidence } = require('./judgment-chart-evidence.cjs');

const { formatAnchorTable } = require('./daily-review-anchors.cjs');
const { prepareDailyWindows, formatRules } = require('./daily-review-window-service.cjs');

const writerTransaction = require('./kb/kb-transaction.cjs');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { PATHS, pad3, sha256, loadWorkspace, parseMethodology, parseCognition, parseLedger } = require('./parser.cjs');
const {
  APP_ROOT,
  resolveStateDirNoCreate,
  hasThreeLibraries,
  getActiveProjectRootReadOnly,
} = require('./app-paths.cjs');
const { safeAppendAuditLog } = require('./audit-trail.cjs');
const { buildKbV2MutationPlan, credibilityValidation, isRevokedCard } = require('./kb/kb-writer.cjs');
const { candidateScore, parseTargetId, validateCandidate } = require('./kb/kb-candidate.cjs');
const { syncPrimaryKnowledgeIndex, invalidateWorkspaceCache } = require('./knowledge-store.cjs');
const { isValidCalendarDate } = require('./judgment-tracker.cjs');
const {
  FOUR_DIM_RULE_VERSION,
  normalizeWorkspaceRootPath,
  validateJudgmentStructure,
} = require('./research-validator.cjs');
const { resolveJudgmentEvidencePacket } = require('./reconcile-service.cjs');
const {
  getWorkspaceHashReadOnly,
  getEvidenceRootDirReadOnly,
  getEvidenceRootDirForWrite,
  listWorkspaceEvidenceFilesReadOnly,
  isValidEvidenceRelativePath,
} = require('./evidence-snapshot-store.cjs');

function pruneEmptyEvidenceDirs(startDir, stopRoot) {
  const stopResolved = path.resolve(stopRoot);
  let cur = path.resolve(startDir);
  while (cur.startsWith(stopResolved + path.sep)) {
    try {
      if (fs.readdirSync(cur).length > 0) break;
      fs.rmdirSync(cur);
      cur = path.dirname(cur);
    } catch {
      break;
    }
  }
}

function isPathInsideDir(baseDir, targetPath) {
  if (!baseDir || !targetPath) return false;
  const rel = path.relative(path.resolve(baseDir), path.resolve(targetPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ============================================================================
// 日度复盘结构化 Sidecar JSON（Schema v2.0）原子读写辅助（零破坏十节台账 SSOT）
// ============================================================================

const DAILY_REVIEW_SIDECAR_SCHEMA_VERSION = '2.0';

function escapeRegExp(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function detectLineEnding(text) {
  if (typeof text !== 'string' || !text) return '\n';
  const crlfMatches = text.match(/\r\n/g);
  const crlfCount = crlfMatches ? crlfMatches.length : 0;
  if (crlfCount === 0) return '\n';
  const lfOnlyMatches = text.match(/(?<!\r)\n/g);
  const lfOnlyCount = lfOnlyMatches ? lfOnlyMatches.length : 0;
  return crlfCount >= lfOnlyCount ? '\r\n' : '\n';
}

function normalizeLineEndings(text, eol) {
  if (typeof text !== 'string') return text;
  const lf = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === '\r\n' ? lf.replace(/\n/g, '\r\n') : lf;
}

function extractMaxCognitionCardNum(content) {
  let maxNum = null;
  for (const m of String(content || '').matchAll(/^##\s+认知卡\s*(\d{1,4})\b/gm)) {
    const n = Number(m[1]);
    if (Number.isFinite(n)) {
      maxNum = maxNum === null ? n : Math.max(maxNum, n);
    }
  }
  return maxNum;
}

const { renameSyncWithRetry: renameFileSyncWithRetry } = require('./atomic-rename.cjs');

function atomicWriteTextStaged(destination, content) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, content, {encoding:'utf8',flush:true});
    renameFileSyncWithRetry(temp, destination);
  } finally {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // preserve original error
    }
  }
}

function atomicWriteBufferStaged(destination, buf) {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temp = `${destination}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.restore.tmp`;
  try {
    fs.writeFileSync(temp, buf);
    renameFileSyncWithRetry(temp, destination);
  } finally {
    try {
      if (fs.existsSync(temp)) fs.unlinkSync(temp);
    } catch {
      // preserve original error
    }
  }
}

function resolveSidecarPacketsDirReadOnly(opts = {}) {
  if (opts?.packetsDir && String(opts.packetsDir).trim()) {
    return path.resolve(String(opts.packetsDir).trim());
  }
  const stateDir = resolveStateDirNoCreate();
  const defaultPacketsDir = path.join(stateDir, 'market_packets');
  const rawWs = opts?.workspaceId
    ? String(opts.workspaceId).trim()
    : String(getActiveProjectRootReadOnly() || '').trim();
  if (!rawWs) return defaultPacketsDir;

  const targetResolved = path.resolve(rawWs);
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

function resolveDailyReviewSidecarPath(tradeDate, opts = {}) {
  const cleanDate = String(tradeDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanDate) || !isValidCalendarDate(cleanDate)) {
    return null;
  }
  return path.join(resolveSidecarPacketsDirReadOnly(opts), `${cleanDate}_review_structured.json`);
}

/**
 * 纯只读加载同日结构化 Sidecar（历史 120+ 期无 Sidecar 时返回 null，绝不创建目录或抛错）
 */
function readDailyReviewSidecar(tradeDate, opts = {}) {
  const filePath = resolveDailyReviewSidecarPath(tradeDate, opts);
  if (!filePath || !fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * 原子写入同日结构化 Sidecar（market_packets/YYYY-MM-DD_review_structured.json）
 */
function prepareDailyReviewSidecar(tradeDate, sidecar, opts = {}) {
  const cleanDate = String(tradeDate || sidecar?.tradeDate || '').trim();
  const filePath = resolveDailyReviewSidecarPath(cleanDate, opts);
  if (!filePath) {
    throw new Error(`无效的 Sidecar 交易日期：${tradeDate}`);
  }
  if (!sidecar || typeof sidecar !== 'object' || Array.isArray(sidecar)) {
    throw new Error('structuredSidecar 必须为合法 JSON 对象。');
  }
  const payload = {
    ...sidecar,
    schemaVersion: String(sidecar.schemaVersion || DAILY_REVIEW_SIDECAR_SCHEMA_VERSION),
    tradeDate: cleanDate,
    savedAt: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload, null, 2) + '\n';
  return {
    serialized,
    ok: true,
    tradeDate: cleanDate,
    path: filePath,
    schemaVersion: payload.schemaVersion,
    bytes: Buffer.byteLength(serialized, 'utf8'),
    sidecar: payload,
  };
}

function writeDailyReviewSidecar(tradeDate, sidecar, opts = {}) {
  const {serialized,...res} = prepareDailyReviewSidecar(tradeDate,sidecar,opts);
  atomicWriteTextStaged(res.path,serialized);
  return res;
}

/**
 * 将第十节结构化 SOP 浓缩为紧凑 Markdown 子行（保持 `- **次日跟踪锚**：①..⑤` 单行契约零破坏）
 */
function formatNextDaySopMarkdownLines(nextDaySop) {
  if (!nextDaySop || typeof nextDaySop !== 'object') return [];
  const lines = [];
  const oneLine = (s) => String(s || '').replace(/[\r\n]+/g, ' ').trim();

  const timeline = Array.isArray(nextDaySop.timeline)
    ? nextDaySop.timeline.filter((x) => x && (x.window || x.timeWindow || x.title || x.focus))
    : [];
  if (timeline.length > 0) {
    const desc = timeline
      .slice(0, 6)
      .map((t) => {
        const win = oneLine(t.window || t.timeWindow || t.title);
        const title = t.title && t.title !== win ? `(${oneLine(t.title)})` : t.focus ? `(${oneLine(t.focus)})` : '';
        const checksStr = Array.isArray(t.checks) ? t.checks.map(oneLine).filter(Boolean).join('、') : '';
        const body = oneLine(t.check || checksStr || t.signal || t.triggerCondition || t.detail || t.action || t.observationAction);
        const act = t.action && oneLine(t.action) !== body ? `→${oneLine(t.action)}` : '';
        const abort = t.abortCondition ? `｜放弃：${oneLine(t.abortCondition)}` : '';
        return `${win}${title}：${body}${act}${abort}`;
      })
      .join('；');
    lines.push(`- **开盘观察时间轴 SOP（09:25–11:00）**：${desc}`);
  }

  const grid = Array.isArray(nextDaySop.exposureGrid)
    ? nextDaySop.exposureGrid.filter((x) => x && (x.condition || x.scenario || x.marketCondition || x.band || x.range || x.positionRange || x.observationCap))
    : [];
  if (grid.length > 0) {
    const desc = grid
      .slice(0, 5)
      .map((g) => {
        const cond = oneLine(g.condition || g.scenario || g.marketCondition);
        const cap = oneLine(g.band || g.range || g.positionRange || g.observationCap || '从严');
        const note = oneLine(g.note || (g.existingPositionPolicy || g.newProbePolicy ? `持仓：${oneLine(g.existingPositionPolicy || '沿防守锚跟踪')}；新观察：${oneLine(g.newProbePolicy || '等共振确认')}` : ''));
        return `${cond}→${cap}${note ? `（${note}）` : ''}`;
      })
      .join('；');
    lines.push(`- **二维条件仓位观察栅格**：${desc}`);
  }

  const anchorOnly = Array.isArray(nextDaySop.anchorOnlyStocks) ? nextDaySop.anchorOnlyStocks.filter((x) => x && (x.name || x.code)) : [];
  if (anchorOnly.length > 0) {
    const desc = anchorOnly
      .slice(0, 8)
      .map((a) => `${oneLine(a.name || a.code)}${a.code ? `(${oneLine(a.code)})` : ''}[${oneLine(a.reason || '仅作定价观察锚')}]`)
      .join('、');
    lines.push(`- **定价观察锚隔离（仅作定价观察锚·不入可交易候选席位）**：${desc}`);
  }

  const candidates = Array.isArray(nextDaySop.watchCandidates) ? nextDaySop.watchCandidates.filter((x) => x && (x.name || x.code)) : [];
  if (candidates.length > 0) {
    const desc = candidates
      .slice(0, 6)
      .map((c) => {
        const parts = [
          c.role ? `角色:${oneLine(c.role)}` : '',
          c.theme ? `线:${oneLine(c.theme)}` : '',
          c.resonanceLock ? `共振锁:${oneLine(c.resonanceLock)}` : '',
          c.observationZone || c.observeZone ? `观察区:${oneLine(c.observationZone || c.observeZone)}` : '',
          c.defenseAnchor || c.existingDefense || c.existingDefenseAnchor ? `持仓防守:${oneLine(c.defenseAnchor || c.existingDefense || c.existingDefenseAnchor)}` : '',
          c.nextDayErrorAnchor || c.newTrialErrorStop || c.tPlusOneFirstWindowAbort ? `T+1首窗纠错:${oneLine(c.nextDayErrorAnchor || c.newTrialErrorStop || c.tPlusOneFirstWindowAbort)}` : '',
          c.atrGuard ? `ATR护栏:${oneLine(c.atrGuard)}` : '',
        ].filter(Boolean);
        return `${oneLine(c.name || c.code)}${c.code ? `(${oneLine(c.code)})` : ''}${parts.length ? `〔${parts.join('｜')}〕` : ''}`;
      })
      .join('；');
    lines.push(`- **重点观察候选（客观观察区与失效边界·非投资建议）**：${desc}`);
  }

  const negatives = Array.isArray(nextDaySop.negativeList)
    ? nextDaySop.negativeList.filter((x) => (typeof x === 'string' && x.trim()) || (x && (x.target || x.reason)))
    : [];
  if (negatives.length > 0) {
    const desc = negatives
      .slice(0, 6)
      .map((n) => (typeof n === 'string' ? oneLine(n) : `${oneLine(n.target || '排除项')}（${oneLine(n.reason || '不参与')}）`))
      .join('；');
    lines.push(`- **「不参与」负面清单**：${desc}`);
  }

  return lines;
}

function collectDailyReviewSidecarWrites(action, payload = {}) {
  const writes = [];
  const pushOne = (p, fallbackDate) => {
    if (!p || typeof p !== 'object') return;
    const tradeDate = String(p.date || p.structuredSidecar?.tradeDate || fallbackDate || todayISO()).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate) || !isValidCalendarDate(tradeDate)) return;
    const sc =
      p.structuredSidecar && typeof p.structuredSidecar === 'object' && !Array.isArray(p.structuredSidecar)
        ? p.structuredSidecar
        : p.nextDaySop && typeof p.nextDaySop === 'object' && !Array.isArray(p.nextDaySop)
        ? {
            schemaVersion: DAILY_REVIEW_SIDECAR_SCHEMA_VERSION,
            tradeDate,
            nextDaySop: p.nextDaySop,
          }
        : null;
    if (!sc) return;
    writes.push({
      tradeDate,
      sidecar: cloneForPrecheck(sc),
      packetsDir: p.packetsDir ? String(p.packetsDir).trim() : null,
    });
  };
  if (action === 'ledger.createDailyReview') {
    pushOne(payload, payload?.date);
  } else if (action === 'batch.commitOperations' && Array.isArray(payload?.operations)) {
    for (const op of payload.operations) {
      if (op && op.action === 'ledger.createDailyReview') {
        pushOne(op.payload, payload?.date);
      }
    }
  }
  return writes;
}

/**
 * 版本号递增（如 v3.14 -> v3.15, v1.3 -> v1.4）
 */
// V1 stores the score on the parsed card. Adapt it to the shared V2 validation contract.
function legacyScoreCard(card) {
  return card && { ...card, legacy_credibility: { score: candidateScore(card.credibilityScore) } };
}

function adjustedScore(score, delta) {
  return score == null ? null : Math.max(0, Math.min(1, Number((score + delta).toFixed(2))));
}

function reviewTrace(payload, delta) {
  const chain = String(payload.evidenceChainId || '').trim();
  const trace = chain ? ` <!-- evidence-chain: ${encodeURIComponent(chain)} delta: ${delta} -->` : '';
  const override = payload.humanOverrideConfirmed === true && typeof payload.overrideReason === 'string' && payload.overrideReason.trim();
  return (override ? `（人工保护覆盖：${override.replace(/[\r\n]+/g, ' ')}）` : '') + trace;
}

function bumpMinorVersion(ver) {
  const m = String(ver || '').match(/^v(\d+)\.(\d+)$/);
  if (!m) return 'v1.0';
  return `v${m[1]}.${Number(m[2]) + 1}`;
}

function todayISO() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function escapeTocTitle(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '\\|')
    .replaceAll('[', '\\[')
    .replaceAll(']', '\\]');
}

/**
 * 轻量行级 Diff 生成器（展示变更上下 3 行语境，简洁清晰不卡浏览器）
 */
function buildUnifiedDiff(oldText, newText, fileName) {
  const a = oldText.split(/\r?\n/);
  const b = newText.split(/\r?\n/);
  const hunks = [];

  // 找出所有不同区间（按行对齐的实用快速算法，适配 3000-5000 行长文档）
  // 先求公共前缀与后缀
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  if (prefix === a.length && prefix === b.length) {
    return { fileName, added: 0, removed: 0, hunks: [] };
  }

  // 在变动区间内部，再做一次基于锚点行的细粒度分段，避免头部+尾部同时改动导致中间全输出
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);

  // 对常见“头改动+中/尾改动”做精确锚点切分
  const ops = computeLineOps(midA, midB, prefix);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === 'add') added++;
    if (op.type === 'del') removed++;
  }

  // 聚合成带 2 行上下文的 Hunks
  const CTX = 2;
  const changeIndices = [];
  ops.forEach((op, idx) => {
    if (op.type !== 'eq') changeIndices.push(idx);
  });

  if (changeIndices.length === 0) {
    return { fileName, added: 0, removed: 0, hunks: [] };
  }

  let rangeStart = Math.max(0, changeIndices[0] - CTX);
  let rangeEnd = Math.min(ops.length - 1, changeIndices[0] + CTX);

  const flush = (s, e) => {
    const slice = ops.slice(s, e + 1);
    const first = slice[0];
    hunks.push({
      oldStart: first.oldLine,
      newStart: first.newLine,
      lines: slice.slice(0, 120), // 单 hunk 上限防超大渲染
      truncated: slice.length > 120 ? slice.length - 120 : 0,
    });
  };

  for (let i = 1; i < changeIndices.length; i++) {
    const nextStart = Math.max(0, changeIndices[i] - CTX);
    const nextEnd = Math.min(ops.length - 1, changeIndices[i] + CTX);
    if (nextStart <= rangeEnd + 1) {
      rangeEnd = Math.max(rangeEnd, nextEnd);
    } else {
      flush(rangeStart, rangeEnd);
      rangeStart = nextStart;
      rangeEnd = nextEnd;
    }
  }
  flush(rangeStart, rangeEnd);

  return { fileName, added, removed, hunks };
}

const { computeLineOps } = require('./line-diff.cjs');

/**
 * 更新方法论卡片库头部元数据（版本、同步日期、修订摘要、总数）
 */
function updateMethodologyHeader(content, { oldVersion, newVersion, date, summaryLine, totalTitles, activeCount, conflictCount, maxId, cogVersion, ledgerVersion }) {
  const newline = detectLineEnding(content);
  let out = content;
  // 1. HTML 注释首行
  out = out.replace(
    /^<!-- 项目现行文档 \|[^\r\n]+-->/,
    `<!-- 项目现行文档 | 同步日期: ${date} | 版本: ${newVersion} | 基线: ${oldVersion} | ${summaryLine.slice(0, 80)} -->`
  );
  // 2. 版本前缀行
  out = out.replace(
    new RegExp(`^> 版本：${escapeRegExp(oldVersion)}（`, 'm'),
    `> 版本：${newVersion}（${date} ${newVersion}：${summaryLine}；`
  );
  // 3. 同步日期行 + 插入最新修订摘要（仅更新日期与基线，保留原行末尾的保留号/缺号声明等用户注记）
  out = out.replace(/^> 同步日期：([^\r\n]*)$/m, (_full, rest) => {
    let lineBody = String(rest || '').trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(lineBody)) {
      lineBody = lineBody.replace(/^\d{4}-\d{2}-\d{2}/, date);
    } else if (lineBody) {
      lineBody = `${date}；${lineBody}`;
    } else {
      lineBody = date;
    }
    if (/基线[：:]\s*v\d+(?:\.\d+)*/.test(lineBody)) {
      lineBody = lineBody.replace(/(基线[：:]\s*)v\d+(?:\.\d+)*/, `$1${oldVersion}`);
    } else if (!/基线/.test(lineBody)) {
      lineBody = `${lineBody.replace(/[。.]\s*$/, '')}；基线：${oldVersion}。`;
    }
    return `> 同步日期：${lineBody}${newline}> ${newVersion} 修订摘要（${date}，通过三库工作台确认落库）：${summaryLine}`;
  });
  // 4. 配套现行文件
  if (cogVersion && ledgerVersion) {
    const curDirSlash = PATHS.currentDir.replace(/\\/g, '/');
    out = out.replace(
      /^> 配套现行文件：[^\r\n]+/m,
      `> 配套现行文件：[行业前沿认知库 ${cogVersion}](<${curDirSlash}/行业前沿认知库.md>)；[研判与复盘台账 ${ledgerVersion}](<${curDirSlash}/研判与复盘台账.md>)。历史记录中的版本、旧库映射和“已核验”字样按当时记录解释，不自动等于本轮重验通过。`
    );
  }
  // 5. 索引行和目录统计行（仅更新计算数值，完整保留原文声明的保留号、撤销号与历史说明，绝不注入固定私库文本）
  if (totalTitles != null && activeCount != null && conflictCount != null && maxId) {
    out = out.replace(/^(> 编号\d{3}—)\d{3}([^\r\n]*)$/m, (_full, prefix, rest) => {
      let updated = `${prefix}${maxId}${rest}`;
      updated = updated.replace(/\d+个保留标题/, `${totalTitles}个保留标题`);
      updated = updated.replace(/未撤销条目\d+个/, `未撤销条目${activeCount}个`);
      updated = updated.replace(/冲突矩阵\d+项/, `冲突矩阵${conflictCount}项`);
      updated = updated.replace(/(205—)\d{3}(全部列入目录)/, `$1${maxId}$2`);
      return updated;
    });
    out = out.replace(
      /^\d+个卡片标题、\d+项冲突均可定位；/m,
      `${totalTitles}个卡片标题、${conflictCount}项冲突均可定位；`
    );
  }
  return out;
}

/**
 * 更新认知库头部元数据
 */
function updateCognitionHeader(content, { oldVersion, newVersion, date, summaryLine, totalCount, maxCardNum, methodVersion, ledgerVersion }) {
  const newline = detectLineEnding(content);
  let out = content;
  out = out.replace(
    /^> 版本：v\d+(?:\.\d+)*（[^）]+）。/m,
    `> 版本：${newVersion}（${date}）。`
  );
  out = out.replace(
    /^> 同步日期：[^\r\n]+/m,
    `> 同步日期：${date}；全库共${totalCount}张。${newline}> ${newVersion} 修订摘要（${date}，通过三库工作台确认落库）：${summaryLine}`
  );
  if (methodVersion && ledgerVersion) {
    const curDirSlash = PATHS.currentDir.replace(/\\/g, '/');
    out = out.replace(
      /^> 配套现行文件：[^\r\n]+/m,
      `> 配套现行文件：[方法论卡片库 ${methodVersion}](<${curDirSlash}/方法论卡片库.md>)；[研判与复盘台账 ${ledgerVersion}](<${curDirSlash}/研判与复盘台账.md>)。文件版本不代表所有事实截至同步日仍然有效。`
    );
  }
  out = out.replace(
    /^## 完整目录（更新至\d{4}-\d{2}-\d{2}）/m,
    `## 完整目录（更新至${date}）`
  );
  const resolvedMaxNum =
    Number.isFinite(Number(maxCardNum)) && Number(maxCardNum) >= 0
      ? Number(maxCardNum)
      : (extractMaxCognitionCardNum(out) ?? totalCount ?? 0);
  out = out.replace(
    /^认知卡001—\d{3,4}均可定位。/m,
    `认知卡001—${pad3(resolvedMaxNum)}均可定位。`
  );
  return out;
}

/**
 * 更新台账头部元数据
 */
function updateLedgerHeader(content, { oldVersion, newVersion, date, summaryLine, latestDailyDate, methodVersion, cogVersion }) {
  const newline = detectLineEnding(content);
  let out = content;
  const oldVerStr = String(oldVersion || '');
  const oldVerParenRe =
    oldVerStr && oldVerStr !== 'unknown'
      ? new RegExp(`^>\\s*版本[：:]\\s*${escapeRegExp(oldVerStr)}（`, 'm')
      : null;

  if (oldVerParenRe && oldVerParenRe.test(out)) {
    out = out.replace(oldVerParenRe, `> 版本：${newVersion}（${date} ${newVersion}：${summaryLine}；`);
  } else if (/^>\s*版本[：:][^\r\n]*/m.test(out)) {
    out = out.replace(
      /^>\s*版本[：:][^\r\n]*/m,
      `> 版本：${newVersion}（${date} ${newVersion}：${summaryLine}）。`
    );
  } else {
    const firstBreak = out.indexOf(newline);
    const insertAt = firstBreak >= 0 ? firstBreak + newline.length : 0;
    const headerBlock = [
      `> 版本：${newVersion}（${date} ${newVersion}：${summaryLine}）。`,
      `> 同步日期：${date}；基线：${oldVerStr || 'v1.0'}，最新日度正文为${latestDailyDate || date}。`,
      `> ${newVersion} 修订摘要（${date}，通过三库工作台确认落库）：${summaryLine}`,
    ].join(newline) + newline;
    out = out.slice(0, insertAt) + headerBlock + out.slice(insertAt);
    return out;
  }

  if (/^>\s*同步日期[：:][^\r\n]*/m.test(out)) {
    out = out.replace(
      /^>\s*同步日期[：:][^\r\n]*/m,
      `> 同步日期：${date}；基线：${oldVerStr || 'v1.0'}，最新日度正文为${latestDailyDate || date}。${newline}> ${newVersion} 修订摘要（${date}，通过三库工作台确认落库）：${summaryLine}`
    );
  }
  if (methodVersion && cogVersion) {
    const curDirSlash = PATHS.currentDir.replace(/\\/g, '/');
    out = out.replace(
      /^>\s*关联文件[：:][^\r\n]+/m,
      `> 关联文件：[方法论卡片库.md](<${curDirSlash}/方法论卡片库.md>) ${methodVersion}；[行业前沿认知库.md](<${curDirSlash}/行业前沿认知库.md>) ${cogVersion}（文档同步日期${date}；“卡片XXX”与“认知卡XXX”分别指对应库，局部明确标记的旧库引用除外）。历史正文的版本标记保留当时含义。`
    );
  }
  return out;
}

/**
 * 在完整目录表的末尾插入新的 TOC 行
 */
function appendTocRows(content, newRows) {
  const lines = [...content.matchAll(/[^\n]*\n|[^\n]+$/g)];
  const tocStart = lines.findIndex((line) => /^## 完整目录/.test(line[0]));
  if (tocStart === -1) return content;

  let lastTableRow = -1;
  for (let i = tocStart + 1; i < lines.length; i++) {
    if (/^\s*\|/.test(lines[i][0])) lastTableRow = i;
    else if (lastTableRow !== -1 && !lines[i][0].startsWith('|')) break;
  }
  if (lastTableRow === -1) return content;
  const row = lines[lastTableRow];
  const offset = row.index + row[0].length;
  const newline = content.match(/\r?\n/)?.[0] || '\n';
  const insert = (row[0].endsWith('\n') ? '' : newline) + newRows.join(newline) + newline;
  return content.slice(0, offset) + insert + content.slice(offset);
}

/**
 * 生成写盘变更计划（不触碰磁盘，用于确认门预览）
 */
const BACKFILL_VERDICTS = Object.freeze({
  confirmed: 'verified_pass', verified_pass: 'verified_pass',
  falsified: 'verified_fail', verified_fail: 'verified_fail',
  partial: 'partial', inconclusive: 'inconclusive',
});

function buildJudgmentBackfill(content, payload, date) {
  const rawKey = String(payload.recordKey || '').trim();
  const recordKey = rawKey.startsWith('#') ? rawKey : '#' + rawKey;
  const targetAnchorId = String(payload.targetAnchorId || payload.anchorId || '').trim();
  const verdict = BACKFILL_VERDICTS[payload.verdict || 'inconclusive'];
  const evidence = String(payload.evidenceSummary || '').trim();
  const errors = [];
  if (!isValidCalendarDate(date)) errors.push('回填日期必须为有效的 YYYY-MM-DD。');
  if (!/^#(?:\d+[a-zA-Z]*|S01-F)$/.test(recordKey)) errors.push('请填写有效研判或前瞻编号。');
  const prefix = recordKey === '#S01-F' ? 'forward:' : 'judgment:';
  if (targetAnchorId && (!targetAnchorId.startsWith(prefix + recordKey + ':') || !/^[\w:#-]+$/.test(targetAnchorId))) {
    errors.push('回填目标观察锚与记录编号不一致。');
  }
  if (!Object.values(BACKFILL_VERDICTS).includes(verdict)) errors.push('核验裁定无效。');
  if (!evidence) errors.push('客观证据摘要不能为空。');
  if (errors.length) return { errors };

  const newline = content.match(/\r?\n/)?.[0] || '\n';
  const heading = `复盘回填 ${recordKey}（${date}）`;
  const slug = (targetAnchorId || recordKey).replace(/[^\w-]+/g, '-').slice(0, 52).toLowerCase();
  const base = `l-backfill-${slug}-${date.replaceAll('-', '')}`;
  let anchor = base;
  for (let suffix = 2; content.includes(`id="${anchor}"`); suffix++) anchor = `${base}-${suffix}`;
  const verdictLabel = { verified_pass: '成立', verified_fail: '证伪', partial: '部分成立', inconclusive: '待核/样本不足' }[verdict];
  const singleLine = (value) => String(value).replace(/[\r\n]+/g, ' ').trim();
  const block = [
    '', '---', '', `<a id="${anchor}"></a>`, '', `## ${heading}`, '',
    targetAnchorId && `<!-- anchor-id: ${targetAnchorId} verdict: ${verdict} -->`,
    `- 回填日期：${date}`,
    `- 关联记录：${recordKey}`,
    `- 核验裁定：**${verdictLabel}**（\`${verdict}\`）`,
    `- 客观证据摘要：${singleLine(evidence)}`,
    `- 知识库联动影响：${singleLine(payload.impactNote || '无新增方法论或认知库联动变动')}`,
    payload.dataSource && `- 证据来源口径：${singleLine(payload.dataSource)}`,
  ].filter((line) => typeof line === 'string').join(newline);

  const tocRow = `| H2 | [${escapeTocTitle(heading)}](#${anchor}) | ${date} 复盘回填（${verdictLabel}） | — |`;
  const withSection = content + (content.endsWith('\n') ? '' : newline) + block + newline;
  let after = appendTocRows(content, [tocRow]);
  after = after + withSection.slice(content.length);
  if (after === withSection) {
    const toc = /^## 完整目录[^\r\n]*\r?\n/m.exec(content);
    let offset;
    if (toc) {
      offset = toc.index + toc[0].length;
    } else {
      const headerMatch = /^(?:(?:<!--[\s\S]*?-->\r?\n)?(?:#[^\r\n]*\r?\n)?(?:(?:>[^\r\n]*|<!--[^\r\n]*-->|[ \t]*)\r?\n)*)/.exec(content);
      offset = headerMatch ? headerMatch[0].length : Math.max(0, content.indexOf(newline) + newline.length);
    }
    const table = [toc ? '' : '## 完整目录', '', '| 级别 | 条目 | 状态 | 源文行号 |', '|---|---|---|---|',
      tocRow, '', ''].join(newline);
    after = after.slice(0, offset) + table + after.slice(offset);
  }

  const { stats } = parseLedger(after);
  const oldVersion = parseLedger(content).meta.version;
  const newVersion = bumpMinorVersion(oldVersion);
  const summaryLine = `${heading}（研判 ${stats.judgmentCount} 条，复盘回填 ${stats.backfillCount} 条，日度复盘 ${stats.dailyReviewCount} 条）`;
  after = updateLedgerHeader(after, {
    oldVersion,
    newVersion,
    date,
    summaryLine,
    latestDailyDate: stats.latestDailyDate || undefined,
  });
  after = normalizeLineEndings(after, newline);
  return { errors, after, oldVersion, newVersion, heading };
}

const anchorPlanBindings = new WeakMap();
const TRUSTED_RESTORE_PLANS = new WeakSet();
const FOUR_DIM_GATED_ACTIONS = Object.freeze(new Set(['ledger.createJudgment']));

function cloneForPrecheck(value) {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value ?? {}));
  }
}

function collectFourDimGatedEntries(action, payload) {
  if (FOUR_DIM_GATED_ACTIONS.has(action)) {
    return [{ opIndex: 0, gatedIndex: 0, action, payload: cloneForPrecheck(payload || {}) }];
  }
  if (action === 'batch.commitOperations' && Array.isArray(payload?.operations)) {
    const gated = [];
    payload.operations.forEach((op, opIndex) => {
      if (op && FOUR_DIM_GATED_ACTIONS.has(op.action)) {
        gated.push({
          opIndex,
          gatedIndex: gated.length,
          action: op.action,
          payload: cloneForPrecheck(op.payload || {}),
          opTicket: op.fourDimPrecheckTicket ?? op.precheckTicket ?? null,
          opResearchPacket: op.researchPacket,
          opEvidenceVersion: op.evidenceVersion,
          opEvidencePacketId: op.evidencePacketId,
          opEvidenceRef: op.evidenceRef,
          opResearchPacketRef: op.researchPacketRef,
          opSourceJobId: op.sourceJobId,
          opAnalysisBrief: op.analysisBrief,
          opDepthTier: op.depthTier,
          opToday: op.today,
          opConfirmKeepDrift: op.confirmKeepDrift,
        });
      }
    });
    return gated;
  }
  return [];
}

function planBaseHashes(plan) {
  return Object.fromEntries(Object.entries(plan.files || {}).map(([key, file]) => [key, sha256(file.before)]));
}

function anchorPlanFingerprint(plan) {
  return sha256(JSON.stringify([plan.action, plan.files]));
}

function preservePlanFileLineEndings(filesMap) {
  if (!filesMap || typeof filesMap !== 'object') return;
  for (const f of Object.values(filesMap)) {
    if (!f || f.preserveBytes || f.deleteAfter === true || f.anchorInternal) continue;
    if (f.existedBefore === false) continue;
    if (typeof f.before === 'string' && f.before.length > 0 && typeof f.after === 'string') {
      const eol = detectLineEnding(f.before);
      f.after = normalizeLineEndings(f.after, eol);
    }
  }
}

function buildMutationPlan(action, payload = {}) {
  const anchorService = require('./observation-anchor-service.cjs');
  const approval = anchorService.validateAnchorApproval(action, payload);
  const plan = buildRawMutationPlan(action, payload);
  if (plan?.ok && PATHS.kbMode === 'v2') require('./kb/kb-governance.cjs').attachRecords(plan,payload);
  if (plan && plan.files) {
    preservePlanFileLineEndings(plan.files);
  }
  if (approval) {
    plan.anchorApprovalRequired = true;
    anchorPlanBindings.set(plan, { payload: structuredClone(payload), fingerprint: anchorPlanFingerprint(plan) });
  }
  const gatedEntries = collectFourDimGatedEntries(action, payload);
  if (gatedEntries.length > 0) {
    plan.fourDimPrecheckRequired = true;
    plan.fourDimRuleVersion = FOUR_DIM_RULE_VERSION;
    plan.fourDimGatedOpIndices = gatedEntries.map((e) => e.opIndex);
    Object.defineProperty(plan, 'fourDimGatedEntries', { value: gatedEntries, enumerable: false });
  }
  const sidecarWrites = collectDailyReviewSidecarWrites(action, payload);
  if (plan.ok && sidecarWrites.length > 0) {
    plan.sidecarWrites = sidecarWrites;
    if (!Array.isArray(plan.summaryBullets)) plan.summaryBullets = [];
    plan.summaryBullets.push(
      `同步旁挂原子落盘结构化 Sidecar：${sidecarWrites.map((s) => `market_packets/${s.tradeDate}_review_structured.json`).join('、')}（Schema v${sidecarWrites[0]?.sidecar?.schemaVersion || DAILY_REVIEW_SIDECAR_SCHEMA_VERSION}）。`
    );
  }
  return plan;
}

function bindAnchorMutationPreview(plan) {
  const binding = anchorPlanBindings.get(plan);
  const baseHashes = planBaseHashes(plan);
  if (binding && plan.ok) {
    require('./observation-anchor-service.cjs').recordAnchorApprovalPreview(plan.action, binding.payload, baseHashes);
  }
  return baseHashes;
}

function buildRawMutationPlan(action, payload, virtualState = null) {
  if (!virtualState && action === 'kb.reviewClaims' && PATHS.kbMode === 'v2') {
    return require('./kb/kb-governance.cjs').reviewPlan(PATHS.kbDir,payload,{todayISO,buildUnifiedDiff});
  }
  if (payload.date !== undefined && !isValidCalendarDate(payload.date)) {
    return { ok: false, action, date: payload.date, validationErrors: ['请填写有效的 YYYY-MM-DD 日期。'], summaryBullets: [], diffs: [], files: {} };
  }
  if (!virtualState && PATHS.kbMode === 'v2') {
    return buildKbV2MutationPlan(action, payload || {}, {
      kbDir: PATHS.kbDir,
      paths: PATHS,
      todayISO,
      buildUnifiedDiff,
      buildJudgmentBackfill,
      bumpMinorVersion,
      appendTocRows,
      updateLedgerHeader,
      escapeTocTitle,
      parseLedger,
      formatNextDaySopMarkdownLines,
    });
  }

  const date = payload.date || todayISO();

  const mOrig = virtualState ? virtualState.mOrig : fs.readFileSync(PATHS.methodology, 'utf8');
  const cOrig = virtualState ? virtualState.cOrig : fs.readFileSync(PATHS.cognition, 'utf8');
  const lOrig = virtualState ? virtualState.lOrig : fs.readFileSync(PATHS.ledger, 'utf8');
  const ws = virtualState
    ? {
        methodology: parseMethodology(mOrig),
        cognition: parseCognition(cOrig),
        ledger: parseLedger(lOrig),
      }
    : loadWorkspace();

  // =========================================================================
  // 0. 批量合并事务（一次 Diff 预览 + 一次原子快照写入多张卡片/增订）
  // =========================================================================
  if (action === 'batch.commitOperations') {
    const ops = Array.isArray(payload.operations) ? payload.operations : [];
    if (ops.length === 0) {
      return { ok: false, action, date, validationErrors: ['请至少勾选 1 条待入库操作。'], summaryBullets: [], diffs: [], files: {} };
    }
    let mCur = mOrig;
    let cCur = cOrig;
    let lCur = lOrig;
    const allSummary = [];
    const allErrors = [];
    let mVerAfter = ws.methodology.meta.version;
    let cVerAfter = ws.cognition.meta.version;
    let lVerAfter = ws.ledger.meta.version;

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      if (!op || !op.action || op.action === 'batch.commitOperations') continue;
      const subPlan = buildRawMutationPlan(op.action, { ...(op.payload || {}), date }, { mOrig: mCur, cOrig: cCur, lOrig: lCur });
      if (!subPlan.ok) {
        allErrors.push(`第 ${i + 1} 项 (${op.action}) 失败：${subPlan.validationErrors.join('；')}`);
        continue;
      }
      if (subPlan.files.methodology) {
        mCur = subPlan.files.methodology.after;
        mVerAfter = subPlan.files.methodology.versionAfter;
      }
      if (subPlan.files.cognition) {
        cCur = subPlan.files.cognition.after;
        cVerAfter = subPlan.files.cognition.versionAfter;
      }
      if (subPlan.files.ledger) {
        lCur = subPlan.files.ledger.after;
        lVerAfter = subPlan.files.ledger.versionAfter;
      }
      allSummary.push(...subPlan.summaryBullets);
    }

    const batchFiles = {};
    if (mCur !== mOrig) {
      batchFiles.methodology = {
        path: PATHS.methodology,
        label: '方法论卡片库.md',
        before: mOrig,
        after: mCur,
        versionBefore: ws.methodology.meta.version,
        versionAfter: mVerAfter,
      };
    }
    if (cCur !== cOrig) {
      batchFiles.cognition = {
        path: PATHS.cognition,
        label: '行业前沿认知库.md',
        before: cOrig,
        after: cCur,
        versionBefore: ws.cognition.meta.version,
        versionAfter: cVerAfter,
      };
    }
    if (lCur !== lOrig) {
      batchFiles.ledger = {
        path: PATHS.ledger,
        label: '研判与复盘台账.md',
        before: lOrig,
        after: lCur,
        versionBefore: ws.ledger.meta.version,
        versionAfter: lVerAfter,
      };
    }

    preservePlanFileLineEndings(batchFiles);

    const diffs = Object.entries(batchFiles).map(([key, f]) => ({
      key,
      label: f.label,
      versionBefore: f.versionBefore,
      versionAfter: f.versionAfter,
      diff: buildUnifiedDiff(f.before, f.after, f.label),
    }));

    return {
      ok: allErrors.length === 0 && Object.keys(batchFiles).length > 0,
      action,
      date,
      validationErrors: allErrors.length > 0 ? allErrors : Object.keys(batchFiles).length === 0 ? ['无有效文件变更'] : [],
      summaryBullets: [`批量合并提交共 ${ops.length} 项操作（合并为 1 次原子快照备份）：`, ...allSummary.slice(0, 18)],
      diffs,
      files: batchFiles,
    };
  }

  const files = {}; // key -> { path, label, before, after, versionBefore, versionAfter }
  const summaryBullets = [];
  const validationErrors = [];

  // =========================================================================
  // 1. 新增方法论卡片
  // =========================================================================
  if (action === 'methodology.createCard') {
    validationErrors.push(...validateCandidate(action, payload));
    const existingIds = new Set((ws.methodology.cards || []).map((c) => c.id));
    const reservedIds = new Set(
      Array.isArray(ws.methodology.stats?.reservedMissing) ? ws.methodology.stats.reservedMissing : []
    );
    let candidateNum = Number(ws.methodology.stats.nextCardId) || 1;
    while (
      existingIds.has(String(candidateNum).padStart(3, '0')) ||
      reservedIds.has(String(candidateNum).padStart(3, '0'))
    ) {
      candidateNum += 1;
    }
    const id = String(candidateNum).padStart(3, '0');
    if (reservedIds.has(id) || existingIds.has(id)) {
      validationErrors.push(`目标卡片编号 ${id} 已被占用或声明为保留号，无法写入。`);
    }
    if (!payload.system?.trim() || !payload.topic?.trim()) validationErrors.push('请填写体系名与主题名。');
    if (!payload.coreThesis?.trim()) validationErrors.push('核心论断必填。');
    if (!payload.invalidationSignals?.trim()) validationErrors.push('失效信号必填（契约铁律：写不出可证伪性不得入库）。');
    if (!payload.source?.trim()) validationErrors.push('来源必填。');

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const batchNote = payload.batchNote?.trim() || '日常维护批次';
      const cred = candidateScore(payload.credibility);
      const headingTitle = `卡片 ${id} | ${payload.system.trim()}（${payload.topic.trim()}）【${date} 入库，${batchNote}】`;

      const cardBlock = [
        `<a id="method-${id}"></a>`,
        '',
        `## ${headingTitle}`,
        `- 核心论断：${payload.coreThesis.trim()}`,
        payload.logicChain?.trim() ? `- 逻辑链条：${payload.logicChain.trim()}` : null,
        `- 适用条件：${(payload.applicableConditions || '待补充具体适用条件').trim()}`,
        `- 失效信号：${payload.invalidationSignals.trim()}`,
        `- 历史案例：${(payload.historicalCases || '待实盘验证补充').trim()}`,
        `- 可信度：${cred ?? '未评级'}`,
        `- 来源：${payload.source.trim()}`,
      ]
        .filter((x) => x !== null)
        .join('\n');

      const newSectionTitle = payload.newSectionTitle?.trim();
      const tocRows = [];
      let appendBody = '';
      if (newSectionTitle) {
        const secAnchor = `m-sec-${Date.now().toString(36)}`;
        tocRows.push(`| H1 | [${escapeTocTitle(newSectionTitle)}](#${secAnchor}) | ${date} 新增节 | — |`);
        appendBody += `\n\n---\n\n<a id="${secAnchor}"></a>\n\n# ${newSectionTitle}\n\n${cardBlock}`;
      } else {
        appendBody += `\n\n${cardBlock}`;
      }
      tocRows.push(`| H2 | [${escapeTocTitle(headingTitle)}](#method-${id}) | ${date} 新增 | — |`);

      let mNext = appendTocRows(mOrig, tocRows) + appendBody;
      const summaryLine = `新增卡片 ${id}（${payload.system.trim()}：${payload.topic.trim()}，${batchNote}）`;
      mNext = updateMethodologyHeader(mNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        totalTitles: ws.methodology.stats.totalTitles + 1,
        activeCount: ws.methodology.stats.activeCount + 1,
        conflictCount: ws.methodology.stats.conflictCount,
        maxId: id,
        cogVersion: ws.cognition.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.methodology = {
        path: PATHS.methodology,
        label: '方法论卡片库.md',
        before: mOrig,
        after: mNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：新增卡片 ${id}（${payload.topic.trim()}），同步完整目录与文件头索引。`);
    }
  }

  // =========================================================================
  // 2. 方法论卡片追加增订（不覆盖原字段）
  // =========================================================================
  else if (action === 'methodology.appendAmendment') {
    const card = ws.methodology.cards.find((c) => c.id === payload.cardId);
    if (!card) validationErrors.push(`未找到方法论卡片 ${payload.cardId}。`);
    if (!payload.content?.trim()) validationErrors.push('增订内容不能为空。');

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const batchNote = payload.batchNote?.trim() || '日常增订';
      const amendLine = `- ${newVer} 增订（${date}，${batchNote}）：${payload.content.trim()}`;

      const lines = mOrig.split(/\r?\n/);
      lines.splice(card.endLine, 0, amendLine);
      let mNext = lines.join('\n');
      const summaryLine = `增订卡片 ${card.id}（${batchNote}，保留原字段不覆盖）`;
      mNext = updateMethodologyHeader(mNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        cogVersion: ws.cognition.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.methodology = {
        path: PATHS.methodology,
        label: '方法论卡片库.md',
        before: mOrig,
        after: mNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：在卡片 ${card.id} 末尾追加增订记录，保留历史原字段。`);
    }
  }

  // =========================================================================
  // 3. 方法论卡片可信度复盘调整
  // =========================================================================
  else if (action === 'methodology.adjustCredibility') {
    const normCid = parseTargetId(payload.cardId, 'M');
    const card = ws.methodology.cards.find((c) => c.id === normCid);
    if (!card) validationErrors.push(`未找到方法论卡片 ${payload.cardId}。`);
    if (!payload.reason?.trim()) validationErrors.push('必须填写复盘验证依据或维持说明。');
    const { delta, errors } = credibilityValidation(payload, legacyScoreCard(card), normCid, card?.reviewLogs);
    validationErrors.push(...errors);

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const oldScore = candidateScore(card.credibilityScore);
      const newScore = adjustedScore(oldScore, delta);
      const retireTag = card.isArchived ? '【封存】' : card.isHighPaused ? '【高位暂停】' : newScore != null && newScore < 0.3 ? '【待淘汰】' : '';
      const modeLabel = oldScore == null ? '维持（未评级）' : delta > 0 ? `验证为真（${oldScore}→${newScore}，+${delta}）` : delta < 0 ? `证伪（${oldScore}→${newScore}，${delta}）` : `维持现值（${oldScore}）`;

      const lines = mOrig.split(/\r?\n/);
      // 找到卡片内的 `- 可信度：` 行
      let credLineIdx = -1;
      for (let i = card.startLine - 1; i < card.endLine; i++) {
        if (/^- 可信度[：:]/.test(lines[i])) {
          credLineIdx = i;
          break;
        }
      }
      if (credLineIdx === -1 && delta !== 0) {
        validationErrors.push(`卡片 ${card.id} 正文中未定位到可信度字段行。`);
      } else {
        if (delta !== 0) {
          const shortNote = payload.shortNote?.trim() || `${date}复盘${delta > 0 ? `+${delta}` : delta}`;
          lines[credLineIdx] = `- 可信度：${newScore}${retireTag}（${shortNote}）`;
        }
        const refTag = payload.ledgerRef ? `[${String(payload.ledgerRef).trim()}] ` : '';
        const reviewLine = `- 复盘记录 ${date}：${modeLabel}——${refTag}${payload.reason.trim()}${reviewTrace(payload, delta)}`;
        lines.splice(card.endLine, 0, reviewLine);

        let mNext = lines.join('\n');
        const summaryLine = `复盘回填卡片 ${card.id}：${modeLabel}`;
        mNext = updateMethodologyHeader(mNext, {
          oldVersion: oldVer,
          newVersion: newVer,
          date,
          summaryLine,
          cogVersion: ws.cognition.meta.version,
          ledgerVersion: ws.ledger.meta.version,
        });

        files.methodology = {
          path: PATHS.methodology,
          label: '方法论卡片库.md',
          before: mOrig,
          after: mNext,
          versionBefore: oldVer,
          versionAfter: newVer,
        };
        summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：卡片 ${card.id} ${modeLabel}，并追加 ${date} 复盘记录行。`);
        if (delta !== 0 && newScore != null && newScore < 0.3 && !card.isArchived) {
          summaryBullets.push(`⚠️ 卡片 ${card.id} 可信度降至 ${newScore} (<0.3)，已自动附加【待淘汰】标记，待用户裁决。`);
        }
      }
    }
  }

  // =========================================================================
  // 3b. 方法论卡片设立 / 更新定时观察锚（v1 单文件兼容回退）
  // =========================================================================
  else if (action === 'methodology.upsertObservationAnchor') {
    const normCid = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const card = ws.methodology.cards.find((c) => c.id === payload.cardId || c.id === normCid);
    if (!card) validationErrors.push(`未找到方法论卡片 ${payload.cardId}。`);
    if (isRevokedCard(card)) validationErrors.push(`已撤销的方法论卡 M:${normCid} 不可写入观察锚。`);
    const removeAnchorId = String(payload.removeAnchorId || '').trim();
    const rawAnchor = payload.anchor && typeof payload.anchor === 'object' ? payload.anchor : payload;
    if ([removeAnchorId, rawAnchor.id].some((id) => id && !/^[\w:-]{1,100}$/.test(String(id)))) {
      validationErrors.push('观察锚 ID 只能含字母、数字、冒号、短横线与下划线。');
    }
    if (!removeAnchorId) {
      if (!String(rawAnchor.title || '').trim()) validationErrors.push('观察锚标题 title 不能为空。');
      if (!isValidCalendarDate(String(rawAnchor.due_date || rawAnchor.dueDate || '').trim())) {
        validationErrors.push('观察锚到期日期 due_date 必须为 YYYY-MM-DD 格式。');
      }
    }

    if (validationErrors.length === 0 && card) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = mOrig.split(/\r?\n/);
      let opDesc = '';

      if (removeAnchorId) {
        let removed = false;
        for (let i = card.startLine - 1; i < card.endLine; i++) {
          if (lines[i].includes(`- 定时观察锚[${removeAnchorId}]`)) {
            lines.splice(i, 1);
            removed = true;
            break;
          }
        }
        if (!removed) validationErrors.push(`未在卡片 ${card.id} 中找到观察锚 ${removeAnchorId}。`);
        opDesc = `移除观察锚 ${removeAnchorId}`;
      } else {
        const anchorId = String(rawAnchor.id || `OA-M${card.id}-${Date.now().toString(36).slice(-4)}`).trim();
        const dueDateVal = String(rawAnchor.due_date || rawAnchor.dueDate || '').trim();
        const checkType = String(rawAnchor.check_type || rawAnchor.checkType || 'mixed').trim();
        const tickers = Array.isArray(rawAnchor.tickers)
          ? rawAnchor.tickers.join(',')
          : String(rawAnchor.tickers || '').trim();
        const passVal = String(rawAnchor.pass_criteria || rawAnchor.passCriteria || '').trim();
        const failVal = String(rawAnchor.fail_criteria || rawAnchor.failCriteria || '').trim();
        const noteVal = String(rawAnchor.note || '').trim();
        const encode = (value) => value.replace(/[%｜\r\n]/g, (char) => ({'%': '%25', '｜': '%FF5C', '\r': '%0D', '\n': '%0A'})[char]);
        const anchorLine = `- 定时观察锚[${anchorId}]：[esc]${encode(String(rawAnchor.title || '').trim())}｜到期：${dueDateVal}｜类型：${encode(checkType)}${tickers ? `｜标的：${encode(tickers)}` : ''}${passVal ? `｜成立：${encode(passVal)}` : ''}${failVal ? `｜证伪：${encode(failVal)}` : ''}${noteVal ? `｜备注：${encode(noteVal)}` : ''}`;

        let updatedIdx = -1;
        for (let i = card.startLine - 1; i < card.endLine; i++) {
          if (lines[i].includes(`- 定时观察锚[${anchorId}]`)) {
            updatedIdx = i;
            break;
          }
        }
        if (updatedIdx !== -1) {
          lines[updatedIdx] = anchorLine;
          opDesc = `更新观察锚 ${anchorId}（到期 ${dueDateVal}）`;
        } else {
          lines.splice(card.endLine, 0, anchorLine);
          opDesc = `新增观察锚 ${anchorId}（到期 ${dueDateVal}）`;
        }
      }

      if (validationErrors.length === 0) {
        let mNext = lines.join('\n');
        mNext = updateMethodologyHeader(mNext, {
          oldVersion: oldVer,
          newVersion: newVer,
          date,
          summaryLine: `更新卡片 ${card.id} 观察锚：${opDesc}`,
          cogVersion: ws.cognition.meta.version,
          ledgerVersion: ws.ledger.meta.version,
        });
        files.methodology = {
          path: PATHS.methodology,
          label: '方法论卡片库.md',
          before: mOrig,
          after: mNext,
          versionBefore: oldVer,
          versionAfter: newVer,
        };
        summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：卡片 ${card.id} ${opDesc}。`);
      }
    }
  }

  // =========================================================================
  // 4. 方法论卡片高级原文局部编辑
  // =========================================================================
  else if (action === 'methodology.editCardRaw') {
    const card = ws.methodology.cards.find((c) => c.id === payload.cardId);
    if (!card) validationErrors.push(`未找到方法论卡片 ${payload.cardId}。`);
    if (!payload.rawMarkdown?.trim()) validationErrors.push('正文不能为空。');
    else if (!payload.rawMarkdown.trim().startsWith(`## 卡片 ${payload.cardId}`)) {
      validationErrors.push(`必须保留「## 卡片 ${payload.cardId}」标题前缀以维持编号锚点。`);
    }

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = mOrig.split(/\r?\n/);
      const replacementLines = payload.rawMarkdown.replace(/\r\n/g, '\n').trimEnd().split('\n');
      lines.splice(card.startLine - 1, card.endLine - card.startLine + 1, ...replacementLines);

      let mNext = lines.join('\n');
      const summaryLine = payload.summary?.trim() || `定向修订卡片 ${card.id} 正文`;
      mNext = updateMethodologyHeader(mNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        cogVersion: ws.cognition.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });
      files.methodology = {
        path: PATHS.methodology,
        label: '方法论卡片库.md',
        before: mOrig,
        after: mNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：修订卡片 ${card.id}（${summaryLine}）。`);
    }
  }

  // =========================================================================
  // 5. 新增冲突矩阵条目
  // =========================================================================
  else if (action === 'methodology.createConflict') {
    const id = ws.methodology.stats.nextConflictId;
    if (!payload.title?.trim() || !payload.sides?.trim() || !payload.conflictPoint?.trim() || !payload.resolution?.trim()) {
      validationErrors.push('冲突标题、双方观点、冲突点、折中思路/判别变量均为必填。');
    }

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const headingText = `冲突 ${id}（${newVer} 新增，${date}）：${payload.title.trim()}`;
      const conflictBlock = [
        '',
        `<a id="conflict-${id}"></a>`,
        '',
        `## ${headingText}`,
        `- 双方：${payload.sides.trim()}`,
        `- 冲突点：${payload.conflictPoint.trim()}`,
        `- 折中思路：${payload.resolution.trim()}`,
      ].join('\n');

      const lastConflict = ws.methodology.conflicts[ws.methodology.conflicts.length - 1];
      const lines = mOrig.split(/\r?\n/);
      lines.splice(lastConflict.endLine, 0, conflictBlock);
      let mNext = lines.join('\n');

      // 插入到 TOC 最后一个冲突条目后
      const tocLines = mNext.split(/\r?\n/);
      const lastConfTocIdx = tocLines.findIndex((l) => l.includes(`#conflict-${lastConflict.id})`));
      if (lastConfTocIdx !== -1) {
        tocLines.splice(
          lastConfTocIdx + 1,
          0,
          `| H2 | [${escapeTocTitle(headingText)}](#conflict-${id}) | ${date} 新增冲突条目 | — |`
        );
        mNext = tocLines.join('\n');
      }

      const summaryLine = `新增冲突 ${id}（${payload.title.trim()}）`;
      mNext = updateMethodologyHeader(mNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        totalTitles: ws.methodology.stats.totalTitles,
        activeCount: ws.methodology.stats.activeCount,
        conflictCount: ws.methodology.stats.conflictCount + 1,
        maxId: pad3(Math.max(...ws.methodology.cards.map((c) => c.num))),
        cogVersion: ws.cognition.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.methodology = {
        path: PATHS.methodology,
        label: '方法论卡片库.md',
        before: mOrig,
        after: mNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：新增冲突 ${id}（${payload.title.trim()}），同步冲突目录与索引总数。`);
    }
  }

  // =========================================================================
  // 6. 新增行业前沿认知卡
  // =========================================================================
  else if (action === 'cognition.createCard') {
    const id = ws.cognition.stats.nextCardId;
    if (!payload.title?.trim()) validationErrors.push('请填写认知卡主题标题。');
    if (!payload.facts?.trim()) validationErrors.push('事实/要点必填。');
    // validateCandidate uses explicitGrade and checks the original suggestion and review basis.
    validationErrors.push(...validateCandidate(action, payload));
    if (!payload.invalidationConditions?.trim()) {
      validationErrors.push('失效/更新条件必填（认知库铁律②，写不出不得入库）。');
    }
    if (!payload.source?.trim()) validationErrors.push('来源必填。');
    if ([payload.validUntil, payload.nextCheckDate].some((value) => value != null && !isValidCalendarDate(value))) {
      validationErrors.push('认知卡到期和复核日期必须为有效日期。');
    }

    if (validationErrors.length === 0) {
      const oldVer = ws.cognition.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const catTag = payload.categoryTag?.trim() ? `（${payload.categoryTag.trim()}）` : '';
      const headingTitle = `认知卡 ${id} | ${payload.title.trim()}【${date} 入库】${catTag}`;

      const relParts = [];
      if (payload.relatedMethodIds?.trim()) relParts.push(payload.relatedMethodIds.trim());
      const relatedCogLinks = payload.relatedCognitionIds?.trim()
        ? payload.relatedCognitionIds
            .split(/[,，、/\s]+/)
            .filter((x) => /^\d{3}$/.test(x))
            .map((x) => `[${x}](#cognition-${x})`)
            .join('、')
        : '';

      const cardBlock = [
        `<a id="cognition-${id}"></a>`,
        '',
        `## ${headingTitle}`,
        `- 事实/要点：${payload.facts.trim()}`,
        `- 来源：${payload.source.trim()}`,
        `- 证据等级：${payload.evidenceLevel.trim()}`,
        `- 产业含义（分析）：${(payload.industryImplications || '待补充产业含义分析').trim()}`,
        `- A 股映射（分析）：${(payload.aShareMapping || '待补充 A 股映射分析').trim()}`,
        ...(payload.confidence?.trim() ? [`- 置信度：${payload.confidence.trim()}`] : []),
        ...(payload.evidenceBasis?.trim() ? [`- 审核依据：${payload.evidenceBasis.trim()}`] : []),
        ...(payload.validUntil ? [`- valid_until：${payload.validUntil}`] : []),
        ...(payload.nextCheckDate ? [`- next_check_date：${payload.nextCheckDate}`] : []),
        `- 失效/更新条件：${payload.invalidationConditions.trim()}`,
        `- 关联方法论卡片：${relParts.join('、') || '待关联'}${relatedCogLinks ? `；关联认知卡：${relatedCogLinks}` : ''}。`,
        `- 更新日志：${date} 正式入库（${payload.batchName?.trim() || '日常维护批次'}）。`,
      ].join('\n');

      const newBatchTitle = payload.newBatchTitle?.trim();
      const tocRows = [];
      let appendBody = '';
      if (newBatchTitle) {
        const bAnchor = `c-batch-${Date.now().toString(36)}`;
        tocRows.push(`| H1 | [${escapeTocTitle(newBatchTitle)}](#${bAnchor}) | ${date} 新增批次 | — |`);
        appendBody += `\n\n---\n\n<a id="${bAnchor}"></a>\n\n# ${newBatchTitle}\n\n${cardBlock}`;
      } else {
        appendBody += `\n\n${cardBlock}`;
      }
      tocRows.push(`| H2 | [${escapeTocTitle(headingTitle)}](#cognition-${id}) | ${date} 新增 | — |`);

      let cNext = appendTocRows(cOrig, tocRows) + appendBody;
      const summaryLine = `新增认知卡 ${id}（${payload.title.trim()}，证据等级 ${payload.evidenceLevel.trim().slice(0, 12)}）`;
      const maxCardNum = Math.max(
        Number(id) || 0,
        ...(ws.cognition.cards || []).map((c) => Number(c.num) || 0)
      );
      cNext = updateCognitionHeader(cNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        totalCount: ws.cognition.stats.totalCount + 1,
        maxCardNum,
        methodVersion: ws.methodology.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.cognition = {
        path: PATHS.cognition,
        label: '行业前沿认知库.md',
        before: cOrig,
        after: cNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`行业前沿认知库 ${oldVer} → ${newVer}：新增认知卡 ${id}，同步目录与版本号。`);
    }
  }

  // =========================================================================
  // 7. 认知卡追加增订或状态标记
  // =========================================================================
  else if (action === 'cognition.appendAmendment' || action === 'cognition.markStatus') {
    const card = ws.cognition.cards.find((c) => c.id === payload.cardId);
    if (!card) validationErrors.push(`未找到认知卡 ${payload.cardId}。`);
    if (action === 'cognition.appendAmendment' && !payload.content?.trim()) {
      validationErrors.push('增订内容不能为空。');
    }
    if (action === 'cognition.markStatus' && [payload.validUntil, payload.nextCheckDate].some((value) => value != null && !isValidCalendarDate(value))) {
      validationErrors.push('认知卡到期和复核日期必须为有效日期。');
    }
    if (action === 'cognition.markStatus' && !payload.statusType) {
      validationErrors.push('请选择状态标记类型。');
    }

    if (validationErrors.length === 0) {
      const oldVer = ws.cognition.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = cOrig.split(/\r?\n/);
      let summaryLine = '';

      if (action === 'cognition.appendAmendment') {
        const note = payload.batchNote?.trim() || '跨源互证增订';
        lines.splice(card.endLine, 0, `- ${date} 增订（${note}）：${payload.content.trim()}`);
        summaryLine = `增订认知卡 ${card.id}（${note}，不覆盖原数据）`;
      } else {
        const statusDetail = String(payload.statusDetail || payload.reason || '').trim();
        let badge = '';
        if ((payload.statusType === 'updated' || payload.statusType === 'superseded') && payload.targetCardId) {
          badge = `【已更新→卡号${pad3(String(payload.targetCardId).replace(/\D/g, ''))}】`;
        } else if (payload.statusType === 'superseded') {
          badge = `【${date} 已替代：${statusDetail || '待补充新卡引用'}】`;
        } else if (payload.statusType === 'falsified' || payload.statusType === 'partially_falsified') {
          badge = `【⚠️部分证伪 ${date}：${statusDetail || '待补充依据'}】`;
        } else if (payload.statusType === 'archived') {
          badge = `【${date} 整卡归档】`;
        } else if (payload.statusType === 'extend' || payload.statusType === 'active') {
          badge = `【${date} 复核延期${payload.validUntil ? `至 ${payload.validUntil}` : ''}】`;
          for (const [field, value] of [['valid_until', payload.validUntil], ['next_check_date', payload.nextCheckDate]]) {
            if (value) lines.splice(card.endLine, 0, `- ${field}：${value}`);
          }
        }
        if (badge) {
          lines[card.startLine - 1] = `${lines[card.startLine - 1]}${badge}`;
          if (statusDetail) {
            lines.splice(card.endLine, 0, `- ${date} 状态更新：${badge} ${statusDetail}`);
          }
        }
        summaryLine = `更新认知卡 ${card.id} 状态标记为 ${badge}`;
      }

      let cNext = lines.join('\n');
      const maxCardNum = (ws.cognition.cards || []).reduce((m, c) => Math.max(m, Number(c.num) || 0), 0);
      cNext = updateCognitionHeader(cNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        totalCount: ws.cognition.stats.totalCount,
        maxCardNum,
        methodVersion: ws.methodology.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.cognition = {
        path: PATHS.cognition,
        label: '行业前沿认知库.md',
        before: cOrig,
        after: cNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`行业前沿认知库 ${oldVer} → ${newVer}：${summaryLine}。`);
    }
  }

  // =========================================================================
  // 8. 认知卡高级原文编辑
  // =========================================================================
  else if (action === 'cognition.editCardRaw') {
    const card = ws.cognition.cards.find((c) => c.id === payload.cardId);
    if (!card) validationErrors.push(`未找到认知卡 ${payload.cardId}。`);
    if (!payload.rawMarkdown?.trim()) validationErrors.push('正文不能为空。');
    else if (!payload.rawMarkdown.trim().startsWith(`## 认知卡 ${payload.cardId}`)) {
      validationErrors.push(`必须保留「## 认知卡 ${payload.cardId}」标题前缀。`);
    }

    if (validationErrors.length === 0) {
      const oldVer = ws.cognition.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = cOrig.split(/\r?\n/);
      const replacementLines = payload.rawMarkdown.replace(/\r\n/g, '\n').trimEnd().split('\n');
      lines.splice(card.startLine - 1, card.endLine - card.startLine + 1, ...replacementLines);
      let cNext = lines.join('\n');
      const summaryLine = payload.summary?.trim() || `定向修订认知卡 ${card.id}`;
      const maxCardNum = (ws.cognition.cards || []).reduce((m, c) => Math.max(m, Number(c.num) || 0), 0);
      cNext = updateCognitionHeader(cNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        totalCount: ws.cognition.stats.totalCount,
        maxCardNum,
        methodVersion: ws.methodology.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });

      files.cognition = {
        path: PATHS.cognition,
        label: '行业前沿认知库.md',
        before: cOrig,
        after: cNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`行业前沿认知库 ${oldVer} → ${newVer}：${summaryLine}。`);
    }
  }

  // =========================================================================
  // 9. 台账新增标的研判记录（工作模式二）
  // =========================================================================
  else if (action === 'ledger.createJudgment') {
    const evidence = checkJudgmentChartEvidence(payload);
    if (evidence.error) validationErrors.push(evidence.error);
    const recordKey = payload.recordKey?.trim() || ws.ledger.stats.nextJudgmentKey;
    if (!payload.target?.trim()) validationErrors.push('请填写标的名称与代码。');
    if (!payload.conclusion?.trim()) validationErrors.push('请填写一句话综合结论。');
    const validHyps = (payload.hypotheses || []).filter((h) => h.claim?.trim());
    if (validHyps.length === 0) validationErrors.push('至少填写 1 条可证伪的关键假设（含验证方式/时点/证伪条件）。');

    if (validationErrors.length === 0) {
      const oldVer = ws.ledger.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const anchor = `l-judge-${recordKey.replace('#', '')}-${date.replaceAll('-', '')}`;
      const heading = `研判记录 ${recordKey}（${payload.target.trim()}，${date}）`;

      const hypLines = validHyps.map(
        (h, idx) =>
          `  - H${idx + 1}：${h.claim.trim()}｜验证方式：${(h.verifyMethod || '待补').trim()}｜验证时点：${(h.verifyDate || '待定').trim()}｜证伪条件：${(h.falsifyCond || '待补').trim()}`
      );

      const block = [
        '',
        '---',
        '',
        `<a id="${anchor}"></a>`,
        '',
        `## ${heading}`,
        '',
        evidence.id ? `- 看图证据快照：${evidence.id}` : null,
        `- 标的：${payload.target.trim()}`,
        `- 研判日期：${date}（数据截止：${payload.dataCutoff?.trim() || date}）`,
        `- 评分：${payload.score ?? '待定'} / 10（仅供研究，不构成投资建议）`,
        payload.direction ? `- 研判方向：${String(payload.direction).trim()}` : null,
        payload.degradedDraft === true ? `- 降级草稿标记：degradedDraft: true（数据包质量降级生成，自动排除出正式研判绩效统计分母）` : null,
        payload.isSimulation === true ? `- 模拟盘标记：isSimulation: true（自动排除出正式研判绩效统计分母）` : null,
        `- 市场状态与双线定位：${(payload.marketState || '趋势池 / 短线池分别管理').trim()}`,
        `- 一句话结论：${payload.conclusion.trim()}`,
        payload.industryPosition?.trim() ? `- 产业定位：${payload.industryPosition.trim()}` : null,
        payload.bullArgs?.trim() ? `- 多头核心论断：${payload.bullArgs.trim()}` : null,
        payload.bearArgs?.trim() ? `- 空头核心论断：${payload.bearArgs.trim()}` : null,
        payload.tradingStructure?.trim() ? `- 交易结构（介入/失效/仓位边界）：${payload.tradingStructure.trim()}` : null,
        payload.behavioralCheck?.trim() ? `- 行为金融检视：${payload.behavioralCheck.trim()}` : null,
        `- 关键假设清单：`,
        ...hypLines,
        `- 引用卡片（方法论）：${(payload.methodIds || '待关联').trim()}；认知卡：${(payload.cognitionIds || '待关联').trim()}`,
      ]
        .filter((x) => x !== null)
        .join('\n');

      let lNext = appendTocRows(lOrig, [`| H2 | [${escapeTocTitle(heading)}](#${anchor}) | ${date} 新增标的研判 | — |`]) + '\n' + block;
      const summaryLine = `新增标的研判 ${recordKey}（${payload.target.trim()}，评分 ${payload.score ?? '待定'}/10）`;
      lNext = updateLedgerHeader(lNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine,
        latestDailyDate: ws.ledger.stats.latestDailyDate,
        methodVersion: ws.methodology.meta.version,
        cogVersion: ws.cognition.meta.version,
      });

      files.ledger = {
        path: PATHS.ledger,
        label: '研判与复盘台账.md',
        before: lOrig,
        after: lNext,
        versionBefore: oldVer,
        versionAfter: newVer,
      };
      summaryBullets.push(`研判与复盘台账 ${oldVer} → ${newVer}：新增 ${heading}，含 ${validHyps.length} 条可证伪假设。`);
    }
  }

  // =========================================================================
  // 9b. 台账追加标的研判 / 前瞻观察锚复盘回填（v1 兼容回退，历史正文与 ①-⑧ 原样保留）
  // =========================================================================
  else if (action === 'ledger.appendJudgmentBackfill') {
    const backfill = buildJudgmentBackfill(lOrig, payload, date);
    validationErrors.push(...backfill.errors);
    if (!backfill.errors.length) {
      files.ledger = {
        path: PATHS.ledger,
        label: '研判与复盘台账.md',
        before: lOrig,
        after: backfill.after,
        versionBefore: backfill.oldVersion,
        versionAfter: backfill.newVersion,
      };
      summaryBullets.push(`研判与复盘台账追加 ${backfill.heading}。`);
    }
  }

  // =========================================================================
  // 10. 台账新增每日 A 股复盘（工作模式四 + 可选原子联动方法论库可信度）
  // =========================================================================
  else if (action === 'ledger.createDailyReview') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) validationErrors.push('请填写有效的复盘日期 YYYY-MM-DD。');
    if (ws.ledger.dailyReviews.some((d) => d.date === date)) {
      validationErrors.push(`台账中已存在 ${date} 的日度复盘记录，请勿重复创建。`);
    }
    if (!payload.headline?.trim()) validationErrors.push('请填写当日盘面一句话定性标题。');
    if (!payload.marketFacts?.trim()) validationErrors.push('请填写指数与盘面事实（含数据来源）。');
    const windows = prepareDailyWindows({ ...payload, date }, ws.ledger.dailyReviews, { workspaceId: PATHS.projectRoot });
    validationErrors.push(...windows.errors);

    if (validationErrors.length === 0) {
      const oldLVer = ws.ledger.meta.version;
      const newLVer = bumpMinorVersion(oldLVer);
      const anchor = `l-daily-${date.replaceAll('-', '')}`;
      const heading = `复盘记录 ${date}（${payload.headline.trim()}）`;

      const anchorTable = formatAnchorTable(windows.checks);

      const credAdjusts = Array.isArray(payload.credibilityAdjustments)
        ? payload.credibilityAdjustments.filter((x) => x.cardId)
        : [];

      // Use the same validated transition in the ledger and card, including repeat entries.
      const historyByCard = new Map();
      const scoresByCard = new Map();
      const transitions = [];
      const credSectionLines = [];
      for (const adj of credAdjusts) {
        const cid = parseTargetId(adj.cardId, 'M');
        if (!cid) { validationErrors.push('日复盘可信度调整须使用方法论编号。'); continue; }
        const card = ws.methodology.cards.find(c => c.id === cid);
        const history = historyByCard.get(cid) || [...(card?.reviewLogs || [])];
        const { delta, errors } = credibilityValidation(adj, legacyScoreCard(card), cid, history, { daily: true });
        if (!card && (payload.syncMethodology !== false || delta !== 0)) errors.push(`未找到方法论卡 M:${cid}。`);
        if (errors.length) { validationErrors.push(...errors); continue; }
        const oldScore = scoresByCard.get(cid) ?? candidateScore(card?.credibilityScore);
        const newScore = adjustedScore(oldScore, delta);
        const tag = oldScore == null ? '未评级' : delta > 0 ? `${oldScore}→${newScore}，+${delta}` : delta < 0 ? `${oldScore}→${newScore}，${delta}` : `${oldScore}维持`;
        credSectionLines.push(`- ${cid}（${tag}）：${(adj.reason || '按框架记录').trim()}`);
        if (payload.syncMethodology !== false) {
          history.push({ evidence_chain_id: String(adj.evidenceChainId || '').trim(), legacy_delta: delta });
          historyByCard.set(cid, history);
          scoresByCard.set(cid, newScore);
          transitions.push({ adj, card, delta, oldScore, newScore });
        }
      }
      if (!credAdjusts.length) credSectionLines.push('- 本日无卡片可信度数值调整（全部高频卡维持现值）。');

      const block = [
        '',
        '---',
        '',
        `<a id="${anchor}"></a>`,
        '',
        `## ${heading}`,
        '',
        '### 一、前置检查与数据口径',
        `- 交易日：${date}；数据来源与口径：${(payload.dataSource || '用户实盘取数').trim()}。`,
        payload.evidenceCutoff ? `- 证据冻结时点：${payload.evidenceCutoff}` : null,
        '',
        '### 二、隔夜美股与宏观事件（框架增订①）',
        (payload.macroNotes || '- 无重大宏观变量。').trim(),
        '',
        '### 三、指数与盘面事实',
        payload.marketFacts.trim(),
        '',
        '### 四、日内结构（框架增订②）',
        (payload.intradayStructure || '- 待补充分钟级分时结构与关键转折点。').trim(),
        '',
        '### 五、主跌段拆分：投机高标 vs 价值成长',
        (payload.dualLineSplit || '- 投机高标与价值成长两线独立管理，不互相强清。').trim(),
        '',
        '### 六、上期跟踪锚逐条回填',
        anchorTable,
        '',
        '### 七、卡片可信度调整（三处一致）',
        ...credSectionLines,
        '',
        '### 八、方法论失效 vs 应用错误',
        `- **方法论失效**：${(payload.methodFailure || '无').trim()}`,
        `- **应用错误**：${(payload.applicationError || '无新增').trim()}`,
        '',
        '### 九、行为金融检视（常设模块）',
        (payload.behavioralReview || '- 保持事实与叙事分离，防范锚定与近因偏差。').trim(),
        '',
        '### 十、评分与下一交易日观察（仅供研究，不构成投资建议）',
        `- **${date.slice(5)}盘面评分：${payload.score ?? '5.0'}/10**。${(payload.scoreReason || '').trim()}`,
        `- **市场状态**：${(payload.marketState || '待标注').trim()}`,
        `- **次日跟踪锚**：${(payload.nextAnchors || '① 待补充次日关键观察锚').trim().split(/\r?\n/)[0]}`,
        ...formatNextDaySopMarkdownLines(payload.nextDaySop || payload.structuredSidecar?.nextDaySop || null),
        '',
        `**缺口登记（更新）**：${(payload.gaps || '无新增数据缺口').trim()}`,
        '',
        `**优化建议（待拍板，不得擅自落库）**：①-⑧维持待拍板，未拍板规则不自动执行。`,
        formatRules(windows.rules),
      ]
        .filter((x) => x !== null)
        .join('\n');

      // 如果有需要同步回写方法论卡片库的条目，原子联动修改方法论库
      let finalMVer = ws.methodology.meta.version;
      if (transitions.length > 0) {
        const oldMVer = ws.methodology.meta.version;
        const newMVer = bumpMinorVersion(oldMVer);
        finalMVer = newMVer;

        const mLines = mOrig.split(/\r?\n/);
        // 为避免行号偏移，按卡片在文件中的 endLine 从后往前修改！
        transitions.sort((a, b) => b.card.endLine - a.card.endLine);
        const changedIds = [];
        for (const { adj, card, delta, oldScore, newScore } of transitions) {
          const retireTag = card.isArchived ? '【封存】' : card.isHighPaused ? '【高位暂停】' : newScore != null && newScore < 0.3 ? '【待淘汰】' : '';
          const modeLabel = oldScore == null ? '维持（未评级）' : delta > 0 ? `验证为真（${oldScore}→${newScore}）` : delta < 0 ? `证伪（${oldScore}→${newScore}）` : `维持（${oldScore}）`;

          if (delta !== 0) {
            for (let i = card.startLine - 1; i < card.endLine; i++) {
              if (/^- 可信度[：:]/.test(mLines[i])) {
                mLines[i] = `- 可信度：${newScore}${retireTag}（${date.slice(5)}复盘${delta > 0 ? `+${delta}` : delta}）`;
                break;
              }
            }
          }
          mLines.splice(card.endLine, 0, `- 复盘记录 ${date}：${modeLabel}——${(adj.reason || '见台账同日复盘').trim()}${reviewTrace(adj, delta)}`);
          changedIds.push(card.id);
        }

        let mNext = mLines.join('\n');
        const mSummary = `${date.slice(5)}日度复盘联动回填（${changedIds.sort().join('/')} 共${changedIds.length}张追加复盘记录）`;
        mNext = updateMethodologyHeader(mNext, {
          oldVersion: oldMVer,
          newVersion: newMVer,
          date,
          summaryLine: mSummary,
          cogVersion: ws.cognition.meta.version,
          ledgerVersion: newLVer,
        });

        files.methodology = {
          path: PATHS.methodology,
          label: '方法论卡片库.md',
          before: mOrig,
          after: mNext,
          versionBefore: oldMVer,
          versionAfter: newMVer,
        };
        summaryBullets.push(`方法论卡片库 ${oldMVer} → ${newMVer}：联动回填 ${changedIds.length} 张卡片（三处一致）。`);
      }

      let lNext = appendTocRows(lOrig, [`| H2 | [${escapeTocTitle(heading)}](#${anchor}) | ${date} 日度复盘 | — |`]) + '\n' + block;
      const lSummary = `${date} 日度复盘入库（${payload.headline.trim()}，评分 ${payload.score ?? '5.0'}/10）`;
      lNext = updateLedgerHeader(lNext, {
        oldVersion: oldLVer,
        newVersion: newLVer,
        date,
        summaryLine: lSummary,
        latestDailyDate: date,
        methodVersion: finalMVer,
        cogVersion: ws.cognition.meta.version,
      });

      files.ledger = {
        path: PATHS.ledger,
        label: '研判与复盘台账.md',
        before: lOrig,
        after: lNext,
        versionBefore: oldLVer,
        versionAfter: newLVer,
      };
      summaryBullets.push(`研判与复盘台账 ${oldLVer} → ${newLVer}：新增 ${date} 日度复盘并同步目录。`);
    }
  }

  // =========================================================================
  // 11. 同步三库头部版本互挂声明（不改任何历史正文）
  // =========================================================================
  else if (action === 'maintenance.syncCompanionVersions') {
    const mVer = ws.methodology.meta.version;
    const cVer = ws.cognition.meta.version;
    const lVer = ws.ledger.meta.version;

    const curDirSlash = PATHS.currentDir.replace(/\\/g, '/');
    const mNext = mOrig.replace(
      /^> 配套现行文件：[^\r\n]+/m,
      `> 配套现行文件：[行业前沿认知库 ${cVer}](<${curDirSlash}/行业前沿认知库.md>)；[研判与复盘台账 ${lVer}](<${curDirSlash}/研判与复盘台账.md>)。历史记录中的版本、旧库映射和“已核验”字样按当时记录解释，不自动等于本轮重验通过。`
    );
    const cNext = cOrig.replace(
      /^> 配套现行文件：[^\r\n]+/m,
      `> 配套现行文件：[方法论卡片库 ${mVer}](<${curDirSlash}/方法论卡片库.md>)；[研判与复盘台账 ${lVer}](<${curDirSlash}/研判与复盘台账.md>)。文件版本不代表所有事实截至同步日仍然有效。`
    );
    const lNext = lOrig.replace(
      /^> 关联文件：[^\r\n]+/m,
      `> 关联文件：[方法论卡片库.md](<${curDirSlash}/方法论卡片库.md>) ${mVer}；[行业前沿认知库.md](<${curDirSlash}/行业前沿认知库.md>) ${cVer}（文档同步日期${date}；“卡片XXX”与“认知卡XXX”分别指对应库，局部明确标记的旧库引用除外）。历史正文的版本标记保留当时含义。`
    );

    if (mNext !== mOrig) {
      files.methodology = { path: PATHS.methodology, label: '方法论卡片库.md', before: mOrig, after: mNext, versionBefore: mVer, versionAfter: mVer };
    }
    if (cNext !== cOrig) {
      files.cognition = { path: PATHS.cognition, label: '行业前沿认知库.md', before: cOrig, after: cNext, versionBefore: cVer, versionAfter: cVer };
    }
    if (lNext !== lOrig) {
      files.ledger = { path: PATHS.ledger, label: '研判与复盘台账.md', before: lOrig, after: lNext, versionBefore: lVer, versionAfter: lVer };
    }

    if (Object.keys(files).length === 0) {
      summaryBullets.push('三库头部版本互挂已完全一致，无需修改。');
    } else {
      summaryBullets.push(`仅同步文件头关联版本声明至（方法论 ${mVer} / 认知库 ${cVer} / 台账 ${lVer}），历史正文零修改。`);
    }
  }

  // =========================================================================
  // 12. 撤销 / 删减方法论卡片（保留原子快照备份，支持蓝团子高权限删减）
  // =========================================================================
  else if (action === 'methodology.revokeCard') {
    const cid = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const card = ws.methodology.cards.find((c) => c.id === cid);
    if (!card) validationErrors.push(`未找到方法论卡片 ${cid}。`);
    const reason = String(payload.reason || '用户指令撤销/清理').trim();
    const hardDelete = Boolean(payload.hardDelete);

    if (validationErrors.length === 0) {
      const oldVer = ws.methodology.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = mOrig.split(/\r?\n/);

      if (hardDelete) {
        let startIdx = card.startLine - 1;
        while (startIdx > 0 && (lines[startIdx - 1].trim() === '' || /^<a id="method-/.test(lines[startIdx - 1].trim()))) {
          startIdx -= 1;
        }
        lines.splice(startIdx, card.endLine - startIdx);
        // 同步清理 TOC 对应行
        const filtered = lines.filter((l) => !l.includes(`(#method-${cid})`));
        let mNext = filtered.join('\n').replace(/\n{3,}/g, '\n\n');
        mNext = updateMethodologyHeader(mNext, {
          oldVersion: oldVer,
          newVersion: newVer,
          date,
          summaryLine: `移除方法论卡片 ${cid}（${reason}）`,
          totalTitles: Math.max(0, ws.methodology.stats.totalTitles - 1),
          activeCount: Math.max(0, ws.methodology.stats.activeCount - (card.isRevoked ? 0 : 1)),
          conflictCount: ws.methodology.stats.conflictCount,
          cogVersion: ws.cognition.meta.version,
          ledgerVersion: ws.ledger.meta.version,
        });
        files.methodology = { path: PATHS.methodology, label: '方法论卡片库.md', before: mOrig, after: mNext, versionBefore: oldVer, versionAfter: newVer };
        summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：已移除卡片 ${cid}（${reason}，已留原子快照可随时回滚）。`);
      } else {
        if (!/已撤销/.test(lines[card.startLine - 1])) {
          lines[card.startLine - 1] = `${lines[card.startLine - 1]}【已撤销 ${date}】`;
        }
        lines.splice(card.endLine, 0, `- 撤销记录 ${date}：${reason}`);
        let mNext = lines.join('\n');
        mNext = updateMethodologyHeader(mNext, {
          oldVersion: oldVer,
          newVersion: newVer,
          date,
          summaryLine: `撤销方法论卡片 ${cid}（${reason}）`,
          activeCount: Math.max(0, ws.methodology.stats.activeCount - (card.isRevoked ? 0 : 1)),
          cogVersion: ws.cognition.meta.version,
          ledgerVersion: ws.ledger.meta.version,
        });
        files.methodology = { path: PATHS.methodology, label: '方法论卡片库.md', before: mOrig, after: mNext, versionBefore: oldVer, versionAfter: newVer };
        summaryBullets.push(`方法论卡片库 ${oldVer} → ${newVer}：已标记撤销卡片 ${cid}（保留历史编号不复用，原因：${reason}）。`);
      }
    }
  }

  // =========================================================================
  // 13. 删除 / 移除行业前沿认知卡（保留原子快照备份，支持蓝团子高权限删减）
  // =========================================================================
  else if (action === 'cognition.removeCard') {
    const cid = pad3(String(payload.cardId || '').replace(/\D/g, ''));
    const card = ws.cognition.cards.find((c) => c.id === cid);
    if (!card) validationErrors.push(`未找到认知卡 ${cid}。`);
    const reason = String(payload.reason || '用户指令清理/移出').trim();

    if (validationErrors.length === 0) {
      const oldVer = ws.cognition.meta.version;
      const newVer = bumpMinorVersion(oldVer);
      const lines = cOrig.split(/\r?\n/);
      let startIdx = card.startLine - 1;
      while (startIdx > 0 && (lines[startIdx - 1].trim() === '' || /^<a id="cognition-/.test(lines[startIdx - 1].trim()))) {
        startIdx -= 1;
      }
      lines.splice(startIdx, card.endLine - startIdx);
      const filtered = lines.filter((l) => !l.includes(`(#cognition-${cid})`));
      let cNext = filtered.join('\n').replace(/\n{3,}/g, '\n\n');
      const remainingMaxNum = (ws.cognition.cards || [])
        .filter((c) => c.id !== cid)
        .reduce((m, c) => Math.max(m, Number(c.num) || 0), 0);
      cNext = updateCognitionHeader(cNext, {
        oldVersion: oldVer,
        newVersion: newVer,
        date,
        summaryLine: `移出认知卡 ${cid}（${reason}）`,
        totalCount: Math.max(0, ws.cognition.stats.totalCount - 1),
        maxCardNum: remainingMaxNum,
        methodVersion: ws.methodology.meta.version,
        ledgerVersion: ws.ledger.meta.version,
      });
      files.cognition = { path: PATHS.cognition, label: '行业前沿认知库.md', before: cOrig, after: cNext, versionBefore: oldVer, versionAfter: newVer };
      summaryBullets.push(`行业前沿认知库 ${oldVer} → ${newVer}：已移出认知卡 ${cid}（${reason}，已留原子快照可随时撤回）。`);
    }
  } else {
    validationErrors.push(`不支持的写库操作：${action}`);
  }

  preservePlanFileLineEndings(files);

  const diffs = Object.entries(files).map(([key, f]) => ({
    key,
    label: f.label,
    versionBefore: f.versionBefore,
    versionAfter: f.versionAfter,
    diff: buildUnifiedDiff(f.before, f.after, f.label),
  }));

  return {
    ok: validationErrors.length === 0,
    action,
    date,
    validationErrors,
    summaryBullets,
    diffs,
    files,
  };
}

/**
 * 从变更计划中提取实际涉及的对象标识（库名 + 卡号/研判号/日期），供统一审计边界使用
 */
function extractMutationTargetIds(plan, entries) {
  const ids = new Set();
  if (Array.isArray(plan.targetIds)) {
    for (const id of plan.targetIds) {
      if (id) ids.add(String(id));
    }
  }
  const bullets = Array.isArray(plan.summaryBullets) ? plan.summaryBullets : [];
  for (const line of bullets) {
    for (const m of String(line).matchAll(/(?:卡片|认知卡|冲突|研判|#|快照)\s*([A-Za-z0-9_-]{1,32})/g)) {
      ids.add(m[0].trim());
    }
    for (const m of String(line).matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g)) {
      ids.add(m[1]);
    }
  }
  for (const [key, f] of entries) {
    ids.add(f?.label || key);
  }
  return [...ids];
}

function assertRecoveryCleanForWriter(operationLabel, opts = {}) {
  if (opts && opts._internalRecovery === true) return;
  const { assertRestoreRecoveryClean } = require('./backup-zip-service.cjs');
  assertRestoreRecoveryClean(operationLabel);
}

/**
 * 共享写入边界四维结构预检强重验（覆盖 HTTP index.cjs 与团子 slime-bot.cjs 所有入口）
 * - 合法 backup restore 仅通过模块私有 WeakSet（TRUSTED_RESTORE_PLANS）识别放行；
 * - 外部严禁伪造 restore_* 动作或任何 skip/bypass 标志跳过四维强重验。
 */
function enforceFourDimPrecheckOnCommit(plan, opts = {}) {
  if (TRUSTED_RESTORE_PLANS.has(plan)) return null;
  const actionStr = String(plan?.action || '').trim();
  if (/^restore_/i.test(actionStr)) {
    throw Object.assign(new Error('禁止外部伪造备份恢复通道绕过共享写入校验（FOUR_DIM_PRECHECK_REQUIRED）'), {
      code: 'FOUR_DIM_PRECHECK_REQUIRED',
      statusCode: 403,
    });
  }

  const gatedFromPlan = Array.isArray(plan?.fourDimGatedEntries) ? plan.fourDimGatedEntries : null;
  const batchHasManualGated =
    actionStr === 'batch.commitOperations' &&
    Array.isArray(plan.operations || opts.operations) &&
    (plan.operations || opts.operations).some((op) => op && FOUR_DIM_GATED_ACTIONS.has(op.action));
  const mustVerify =
    FOUR_DIM_GATED_ACTIONS.has(actionStr) ||
    Boolean(gatedFromPlan && gatedFromPlan.length > 0) ||
    plan.fourDimPrecheckRequired === true ||
    batchHasManualGated ||
    opts.requireFourDimPrecheck === true;
  if (!mustVerify) return null;

  const currentWorkspaceRoot = PATHS.projectRoot;
  const curNorm = normalizeWorkspaceRootPath(currentWorkspaceRoot);
  if (opts.expectedWorkspaceRoot) {
    const expNorm = normalizeWorkspaceRootPath(opts.expectedWorkspaceRoot);
    if (!expNorm || expNorm !== curNorm) {
      throw Object.assign(new Error('提交目标工作区与当前活动工作区不一致（WORKSPACE_MISMATCH）'), {
        code: 'WORKSPACE_MISMATCH',
        statusCode: 409,
        details: { expectedWorkspaceRoot: expNorm, currentWorkspaceRoot: curNorm },
      });
    }
  }

  const entriesToVerify = gatedFromPlan
    ? gatedFromPlan
    : batchHasManualGated
    ? (plan.operations || opts.operations)
        .map((op, opIndex) => ({ op, opIndex }))
        .filter(({ op }) => op && FOUR_DIM_GATED_ACTIONS.has(op.action))
        .map(({ op, opIndex }, gatedIndex) => ({
          opIndex,
          gatedIndex,
          action: op.action,
          payload: op.payload || {},
          opTicket: op.fourDimPrecheckTicket ?? op.precheckTicket ?? null,
          opResearchPacket: op.researchPacket,
          opEvidenceVersion: op.evidenceVersion,
          opEvidencePacketId: op.evidencePacketId,
          opEvidenceRef: op.evidenceRef,
          opResearchPacketRef: op.researchPacketRef,
          opSourceJobId: op.sourceJobId,
          opAnalysisBrief: op.analysisBrief,
          opDepthTier: op.depthTier,
          opToday: op.today,
          opConfirmKeepDrift: op.confirmKeepDrift,
        }))
    : [{ opIndex: 0, gatedIndex: 0, action: actionStr, payload: plan.payload || opts.payload || opts.draft || {} }];

  const lookupByOp = (mapObj, opIndex) => {
    if (!mapObj || typeof mapObj !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(mapObj, opIndex)) return mapObj[opIndex];
    if (Object.prototype.hasOwnProperty.call(mapObj, String(opIndex))) return mapObj[String(opIndex)];
    return undefined;
  };
  const ticketsByOp = opts.precheckTicketsByOpIndex || opts.fourDimPrecheckTicketsByOpIndex || null;
  const ticketsArr = Array.isArray(opts.precheckTickets)
    ? opts.precheckTickets
    : Array.isArray(opts.fourDimPrecheckTickets)
    ? opts.fourDimPrecheckTickets
    : null;
  const isMulti = entriesToVerify.length > 1;

  const receipts = [];
  for (const entry of entriesToVerify) {
    const entryPayload = entry.payload || {};
    const evidence = checkJudgmentChartEvidence(entryPayload);
    if (evidence.error) {
      throw Object.assign(new Error(evidence.error), { statusCode: 422, code: 'INVALID_CHART_EVIDENCE' });
    }
    const opIdx = Number.isInteger(entry.opIndex) ? entry.opIndex : 0;
    const gatedIdx = Number.isInteger(entry.gatedIndex) ? entry.gatedIndex : receipts.length;
    const ticket =
      lookupByOp(ticketsByOp, opIdx) ??
      (ticketsArr ? ticketsArr[gatedIdx] : undefined) ??
      entry.opTicket ??
      entryPayload.fourDimPrecheckTicket ??
      entryPayload.precheckTicket ??
      opts.fourDimPrecheckTicket ??
      opts.precheckTicket ??
      plan.fourDimPrecheckTicket ??
      plan.precheckTicket ??
      null;

    if (ticket && typeof ticket === 'object' && ticket.workspaceRoot) {
      const ticketRoot = normalizeWorkspaceRootPath(ticket.workspaceRoot);
      if (ticketRoot && curNorm && ticketRoot !== curNorm) {
        throw Object.assign(new Error('预检上下文归属工作区与当前写入工作区不一致（WORKSPACE_MISMATCH）'), {
          code: 'WORKSPACE_MISMATCH',
          statusCode: 409,
          opIndex: opIdx,
          details: { ticketWorkspaceRoot: ticketRoot, expectedWorkspaceRoot: curNorm, opIndex: opIdx },
        });
      }
    }

    const perOpPacket = lookupByOp(opts.researchPacketsByOpIndex, opIdx) ?? entry.opResearchPacket ?? entryPayload.researchPacket;
    const researchPacket = isMulti
      ? (perOpPacket ?? opts.researchPacket ?? plan.researchPacket ?? null)
      : (opts.researchPacket ?? perOpPacket ?? plan.researchPacket ?? null);
    const perOpVer = lookupByOp(opts.evidenceVersionsByOpIndex, opIdx) ?? entry.opEvidenceVersion ?? entryPayload.evidenceVersion;
    const evidenceVersion = isMulti ? (perOpVer ?? opts.evidenceVersion ?? null) : (opts.evidenceVersion ?? perOpVer ?? null);
    const evidencePacketId = isMulti
      ? (entry.opEvidencePacketId ?? entryPayload.evidencePacketId ?? opts.evidencePacketId ?? null)
      : (opts.evidencePacketId ?? entry.opEvidencePacketId ?? entryPayload.evidencePacketId ?? null);
    const researchPacketRef = isMulti
      ? (entry.opResearchPacketRef ?? entryPayload.researchPacketRef ?? opts.researchPacketRef ?? null)
      : (opts.researchPacketRef ?? entry.opResearchPacketRef ?? entryPayload.researchPacketRef ?? null);
    const evidenceRef = isMulti
      ? (entry.opEvidenceRef ?? entryPayload.evidenceRef ?? opts.evidenceRef ?? null)
      : (opts.evidenceRef ?? entry.opEvidenceRef ?? entryPayload.evidenceRef ?? null);
    const sourceJobId = isMulti
      ? (entry.opSourceJobId ?? entryPayload.sourceJobId ?? opts.sourceJobId ?? null)
      : (opts.sourceJobId ?? entry.opSourceJobId ?? entryPayload.sourceJobId ?? null);

    const resolvedEv = resolveJudgmentEvidencePacket(researchPacket, {
      evidencePacketId,
      evidenceRef,
      researchPacketRef,
      sourceJobId,
      workspaceRoot: curNorm,
      evidenceVersion,
    });
    if (resolvedEv.workspaceMismatch) {
      throw Object.assign(new Error(resolvedEv.error || '证据数据包引用跨工作区冲突（WORKSPACE_MISMATCH）'), {
        code: 'WORKSPACE_MISMATCH',
        statusCode: 409,
        opIndex: opIdx,
        details: { ...(resolvedEv.details || {}), opIndex: opIdx },
      });
    }
    if (resolvedEv.refConflict) {
      throw Object.assign(new Error(resolvedEv.error || '证据引用与内联数据包冲突（EVIDENCE_REF_MISMATCH）'), {
        code: resolvedEv.errorCode || 'EVIDENCE_REF_MISMATCH',
        statusCode: 409,
        opIndex: opIdx,
        details: { ...(resolvedEv.details || {}), opIndex: opIdx },
      });
    }

    const liveAudit = validateJudgmentStructure(entryPayload, {
      getKbCardDetail: require('./knowledge-store.cjs').getWorkspaceCardDetail,
      depthTier: isMulti ? (entry.opDepthTier || entryPayload.depthTier || opts.depthTier) : (opts.depthTier || entry.opDepthTier || entryPayload.depthTier),
      analysisBrief: isMulti ? (entry.opAnalysisBrief ?? entryPayload.analysisBrief ?? opts.analysisBrief ?? null) : (opts.analysisBrief ?? entry.opAnalysisBrief ?? entryPayload.analysisBrief ?? null),
      researchPacket: resolvedEv.packet,
      evidencePacketId: resolvedEv.evidencePacketId,
      evidenceRef,
      researchPacketRef,
      sourceJobId: resolvedEv.sourceJobId || sourceJobId,
      evidenceVersion,
      evidenceWorkspaceRoot: curNorm,
      confirmKeepDrift: Boolean(opts.confirmKeepDrift === true || entry.opConfirmKeepDrift === true || entryPayload.confirmKeepDrift === true || plan.confirmKeepDrift === true),
      edition: opts.edition,
      today: isMulti ? (entry.opToday || entryPayload.today || opts.today) : (opts.today || entry.opToday || entryPayload.today),
      marketContext: opts.marketContext || entryPayload.marketContext,
      etfContext: opts.etfContext || entryPayload.etfContext,
      reviewDate: opts.reviewDate || entryPayload.reviewDate,
      isEtfTarget: opts.isEtfTarget ?? entryPayload.isEtfTarget,
    });

    if (!liveAudit.ok) {
      const failedChecks = liveAudit.checks.filter((c) => !c.passed && c.severity === 'blocking');
      throw Object.assign(
        new Error(`落盘核验未通过（${failedChecks.map((c) => `${c.name}: ${c.message}`).join('；')}）`),
        {
          code: liveAudit.reconcile?.evidenceErrorCode || 'FOUR_DIM_PRECHECK_REQUIRED',
          statusCode: 422,
          opIndex: opIdx,
          details: {
            blockingCount: liveAudit.blockingCount,
            reconcileDriftCount: liveAudit.reconcile?.driftCount || 0,
            failedChecks: failedChecks.map((c) => ({ id: c.id, dimension: c.dimension, name: c.name, message: c.message })),
            opIndex: opIdx,
          },
        }
      );
    }

    receipts.push({
      opIndex: opIdx,
      action: entry.action,
      ruleVersion: liveAudit.ruleVersion,
      draftHash: liveAudit.draftHash,
      evidenceVersion: resolvedEv.evidenceVersion,
      workspaceRoot: curNorm,
      verifiedAt: liveAudit.checkedAt,
    });
  }

  return receipts;
}

/**
 * 执行写盘前原子备份，然后安全落盘（统一在业务写入边界落审计日志）
 */
function commitMutationPlan(plan, opts = {}) {
  return writerTransaction.exclusive(() => commitMutationLocked(plan, opts));
}

function commitMutationLocked(plan, opts) {
  assertRecoveryCleanForWriter('writer.commitMutationPlan', opts);
  if (!plan.ok) {
    throw new Error(`校验未通过：${plan.validationErrors.join('；')}`);
  }
  if(PATHS.kbMode==='v2') require('./kb/kb-writer.cjs').assertRelationTargets(plan);
  const fourDimReceipts = enforceFourDimPrecheckOnCommit(plan, opts);
  const anchorService = require('./observation-anchor-service.cjs');
  const binding = anchorPlanBindings.get(plan);
  let approval = null;
  if (binding || plan.anchorApprovalRequired || anchorService.identifiesAnchorApproval(plan.action, plan) ||
    anchorService.identifiesAnchorApproval(plan.action, plan.payload)) {
    if (!binding || binding.fingerprint !== anchorPlanFingerprint(plan)) {
      throw Object.assign(new Error('观察锚审批缺少可信写入计划。'), { statusCode: 409 });
    }
    approval = anchorService.validateAnchorApproval(plan.action, binding.payload);
    const expectedRoot = opts.expectedWorkspaceRoot;
    const approvedRoot = approval.context.workspaceRoot;
    if (typeof expectedRoot !== 'string' || !expectedRoot ||
      path.relative(path.resolve(expectedRoot), approvedRoot) !== '') {
      throw Object.assign(new Error('观察锚审批提交的工作区与预览不一致。'), { statusCode: 409 });
    }
    const hashes = planBaseHashes(plan);
    anchorService.assertApprovalHashes(approval.record.previewBaseHashes, hashes);
    anchorService.assertApprovalHashes(opts.expectedBaseHashes, hashes);
  }
  if (!Object.keys(plan.files || {}).length || (!TRUSTED_RESTORE_PLANS.has(plan) &&
      !Object.values(plan.files).some(f => f.deleteAfter || f.existedBefore === false || f.before !== f.after))) {
    return { committed: false, message: '无文件变更', backupId: null, auditRecorded: false, auditError: null };
  }

  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
    '-',
    String(now.getHours()).padStart(2, '0'),
    String(now.getMinutes()).padStart(2, '0'),
    String(now.getSeconds()).padStart(2, '0'),
    String(now.getMilliseconds()).padStart(3, '0'),
  ].join('');
  const randHex = crypto.randomBytes(2).toString('hex');
  const backupId = `${stamp}_${randHex}_${plan.action.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
  const backupPath = path.join(PATHS.backupsDir, backupId);
  const finalPlan = { ...plan, operationId: backupId, files: { ...plan.files } };
  // Capture the exact bytes that will reach disk, including mixed or CRLF line endings.
  if (!TRUSTED_RESTORE_PLANS.has(plan)) {
    for (const f of Object.values(finalPlan.files)) {
      if (!f || f.preserveBytes || f.deleteAfter === true || f.anchorInternal || f.existedBefore === false) continue;
      if (typeof f.after !== 'string') continue;
      const sourceForEol =
        typeof f.before === 'string' && f.before.length > 0
          ? f.before
          : fs.existsSync(f.path)
          ? fs.readFileSync(f.path, 'utf8')
          : '';
      if (sourceForEol) {
        f.after = normalizeLineEndings(f.after, detectLineEnding(sourceForEol));
      }
    }
  }

  if (plan.kbMode === 'v2' || PATHS.kbMode === 'v2') {
    if (!TRUSTED_RESTORE_PLANS.has(plan)) {
      for (const file of Object.values(finalPlan.files)) {
        if (file.existedBefore === false && !file.deleteAfter &&
            /^cards[\\/](?:methodology|cognition)[\\/][MC]-\d+\.md$/i.test(path.relative(PATHS.kbDir,file.path))) {
          file.after = require('./kb/kb-edits.cjs').patchScalars(file.after,{ approved_at:now.toISOString() });
        }
      }
    }
    require('./kb/kb-identities.cjs').addWaterEntry(finalPlan, PATHS.kbDir);
    try { require('./kb/kb-versions.cjs').appendRevisionPlan(finalPlan, PATHS.kbDir, now.toISOString()); }
    catch (error) { throw Object.assign(error, { statusCode: 409, code: 'CONFLICT_MODIFIED' }); }
  }
  if (TRUSTED_RESTORE_PLANS.has(plan)) plan.files = finalPlan.files;
  const entries = Object.entries(finalPlan.files);
  const anchorCommit = approval ? anchorService.prepareAnchorCommit(approval, backupId) : null;
  if (anchorCommit) entries.push(...Object.entries(anchorCommit.files));

  // 乐观锁冲突检查：避免双标签页或自动化写盘并发覆盖（Lost Update）
  if (approval || !opts.skipConflictCheck) {
    for (const [, f] of entries) {
      if (f.existedBefore === false && fs.existsSync(f.path)) {
        const conflictErr = new Error(`写入冲突：新建文件「${f.label}」在预览后已存在，请刷新后重新预览确认。`);
        conflictErr.statusCode = 409;
        throw conflictErr;
      }
      if (f.existedBefore !== false && typeof f.before === 'string') {
        const diskNow = fs.existsSync(f.path) ? fs.readFileSync(f.path, 'utf8') : null;
        if (diskNow === null || sha256(diskNow) !== sha256(f.before)) {
          const conflictErr = new Error(`写入冲突：文件「${f.label}」在预览后已被其他操作修改，请刷新后重新预览确认。`);
          conflictErr.statusCode = 409;
          throw conflictErr;
        }
      }
    }
  }

  fs.mkdirSync(backupPath, { recursive: true });

  const hasKb = PATHS.kbMode === 'v2' && fs.existsSync(path.join(PATHS.kbDir, 'kb.manifest.yaml'));
  const manifest = {
    backupId, operationId: backupId, workspaceRoot: PATHS.projectRoot, workspaceHash: getWorkspaceHashReadOnly(),
    commitState: { source: 'ready', index: hasKb ? 'pending' : 'skipped',
      mirror: hasKb && !TRUSTED_RESTORE_PLANS.has(plan) ? 'pending' : 'skipped', audit: opts.skipAudit ? 'skipped' : 'pending' },
    auditPayload: { category: opts.category || (String(plan.action).startsWith('restore_') ? 'backup_restore' : 'library_mutation'),
      action: plan.action, summary: plan.summaryBullets?.join('；') || plan.action, backupId,
      targetIds: opts.targetIds?.length ? opts.targetIds : extractMutationTargetIds(plan, entries), actor: opts.actor || 'local_user' },
    createdAt: now.toISOString(),
    action: plan.action,
    kbMode: plan.kbMode || PATHS.kbMode || 'v1',
    summary: plan.summaryBullets || [],
    ...(fourDimReceipts ? { fourDimPrecheck: fourDimReceipts } : {}),
    files: [],
  };

  for (const [key, f] of entries) {
    if (f.anchorInternal) continue;
    // 1. 写入原件备份（兼容 v1 扁平文件名与 v2 子路径单卡安全扁平化文件名）
    const backupFileName =
      f.backupFileName ||
      (/[\\/]/.test(String(f.label || ''))
        ? String(f.label).replace(/[\\/]+/g, '__')
        : f.label);
    const bakFile = path.join(backupPath, backupFileName);
    if (f.existedBefore !== false) {
      fs.writeFileSync(bakFile, f.before, {encoding:'utf8',flush:true});
    }
    manifest.files.push({
      key,
      label: f.label,
      backupFileName,
      existedBefore: f.existedBefore !== false,
      deleteAfter: Boolean(f.deleteAfter),
      targetPath: f.path,
      relToProject: path.relative(PATHS.projectRoot, f.path).replace(/\\/g, '/'),
      sha256Before: sha256(f.before),
      sha256After: sha256(f.after),
      versionBefore: f.versionBefore,
      versionAfter: f.versionAfter,
    });
  }
  const manifestPath = path.join(backupPath, 'manifest.json');

  // 2. 原子写回三库与旁挂 Sidecar（先写唯一随机 .tmp 再 rename 覆盖，遇 Windows 文件占用短退避重试，中途失败立即回滚）
  const writeStaged = atomicWriteTextStaged;
  const sidecarWrites = [
    ...(Array.isArray(plan.sidecarWrites) ? plan.sidecarWrites : []),
    ...(opts?.structuredSidecar && typeof opts.structuredSidecar === 'object' && !Array.isArray(opts.structuredSidecar)
      ? [
          {
            tradeDate: String(opts.structuredSidecar.tradeDate || plan.date || todayISO()).trim(),
            sidecar: opts.structuredSidecar,
            packetsDir: opts.packetsDir || null,
          },
        ]
      : []),
  ];
  const writtenSidecars = sidecarWrites.map(scReq => {
    const sc = prepareDailyReviewSidecar(scReq.tradeDate, scReq.sidecar, {
      packetsDir: scReq.packetsDir || opts?.packetsDir || null,
      workspaceId: opts?.workspaceId || PATHS.projectRoot,
    });
    const existedBefore = fs.existsSync(sc.path);
    const before = existedBefore ? fs.readFileSync(sc.path, 'utf8') : null;
    if (existedBefore) {
      const dir = path.join(backupPath,'sidecars');
      fs.mkdirSync(dir,{recursive:true});
      fs.writeFileSync(path.join(dir,sc.tradeDate + '_review_structured.json'),before,{flush:true});
    }
    return { ...sc,existedBefore,before,after:sc.serialized };
  });
  const sources = [...entries.map(([,f]) => f),...writtenSidecars];
  const tx = writerTransaction.prepare(backupId,sources);
  try {
    for (const f of sources) {
      if (f.deleteAfter) {
        if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
      } else writeStaged(f.path, f.after);
    }
    if (writtenSidecars.length > 0) {
      manifest.sidecars = writtenSidecars.map((s) => ({
        tradeDate: s.tradeDate,
        fileName: `${s.tradeDate}_review_structured.json`,
        targetPath: s.path,
        schemaVersion: s.schemaVersion,
        bytes: s.bytes,
        existedBefore: s.existedBefore,
      }));
    }
    if (anchorCommit) manifest.anchorReceipt = anchorCommit.receipt;
    writeStaged(manifestPath, JSON.stringify(manifest, null, 2));
    writerTransaction.finish(tx);
  } catch (error) {
    try { writerTransaction.resolveJournal(); }
    catch (recovery) {
      throw Object.assign(new Error('写入失败，自动恢复未完成。' + recovery.message),
        {statusCode:503,code:'WORKSPACE_RECOVERY_REQUIRED',cause:error});
    }
    throw error;
  }

  const projections = runMutationProjections(manifest, manifestPath, false);

  // 自动滚动清理超出配额的历史快照（保留最近 50 份，避免长期挂机磁盘膨胀）
  try {
    const allDirs = fs
      .readdirSync(PATHS.backupsDir)
      .filter((d) => fs.existsSync(path.join(PATHS.backupsDir, d, 'manifest.json')))
      .sort();
    if (allDirs.length > 50) {
      for (const oldDir of allDirs.slice(0, allDirs.length - 50)) {
        try {
          const record = JSON.parse(fs.readFileSync(path.join(PATHS.backupsDir, oldDir, 'manifest.json'), 'utf8'));
          if (Object.values(record.commitState || {}).includes('pending')) continue;
          fs.rmSync(path.join(PATHS.backupsDir, oldDir), { recursive: true, force: true });
        } catch {
          // non-fatal
        }
      }
    }
  } catch {
    // non-fatal
  }

  // 2c. 显式失效版本化 WorkspaceSnapshot 缓存并推送 workspace_epoch 事件
  const touchedKinds = [...new Set(entries.map(([k]) => String(k || '').split('_')[0]).filter(Boolean))];
  const nextEpoch = invalidateWorkspaceCache(String(plan.action || 'commit'), touchedKinds);

  return {
    committed: true,
    backupId,
    workspaceEpoch: nextEpoch,
    manifest,
    ...(fourDimReceipts ? { fourDimPrecheck: fourDimReceipts } : {}),
    ...(anchorCommit ? { anchorReceipt: anchorCommit.receipt } : {}),
    ...(writtenSidecars.length > 0
      ? {
          sidecars: writtenSidecars.map(({ beforeContent, ...rest }) => rest),
          sidecarPath: writtenSidecars[0].path,
        }
      : {}),
    ...projections,
  };
}

function runMutationProjections(manifest, file, retry) {
  const state = manifest.commitState;
  const result = { operationId: manifest.operationId, commitState: state };
  if (state.index === 'pending') {
    try {
      const sync = syncPrimaryKnowledgeIndex(PATHS.kbDir, { forceRebuild: retry, refreshTopics: true });
      result.kbSync = sync;
      if (!sync.ok || sync.sqliteAvailable === false) throw new Error('索引尚未就绪。');
      state.index = 'ready';
    } catch (error) { result.kbSyncError = error.message; }
  }
  if (state.mirror === 'pending' && state.index === 'ready') {
    try {
      const deletedRelPaths = manifest.files.filter(f => f.deleteAfter && f.relToProject.startsWith('kb/'))
        .map(f => f.relToProject.slice(3)).filter(rel => !fs.existsSync(path.join(PATHS.kbDir, rel)));
      const sync = require('./kb/kb-ssot-guard.cjs').syncPrimaryKbToMirror({
        primaryDir: PATHS.kbDir, rebuildMirrorSqlite: true, forceRebuild: retry, deletedRelPaths,
      });
      result.ssotSync = sync;
      if (sync.ok && sync.skipped) state.mirror = 'skipped';
      else if (sync.ok && sync.inSync === true) state.mirror = 'ready';
    } catch (error) { result.ssotSync = { ok: false, error: error.message }; }
  }
  if (state.audit === 'pending') {
    try {
      const audit = require('./audit-trail.cjs');
      if (retry && audit.queryAuditTrail({ q: manifest.operationId, all: true }).items?.some(e => e.backupId === manifest.operationId)) {
        state.audit = 'ready';
      } else {
        const aud = safeAppendAuditLog(manifest.auditPayload);
        if (aud.ok) state.audit = 'ready';
        else result.auditError = aud.error;
      }
    } catch (error) { result.auditError = error.message; }
  }
  result.auditRecorded = state.audit === 'ready';
  // The first manifest already persists all pending work. Never turn a committed edit into an HTTP error.
  try { atomicWriteTextStaged(file, JSON.stringify(manifest, null, 2)); }
  catch (error) { result.checkpointError = error.message; }
  return result;
}

function retryMutationProjections(operationId) {
  return writerTransaction.exclusive(() => retryMutationLocked(operationId));
}

function retryMutationLocked(operationId) {
  assertRecoveryCleanForWriter('writer.retryMutationProjections');
  if (!/^\d{8}-\d{9}_[a-f0-9]{4}_[a-zA-Z0-9_-]+$/.test(operationId || '')) {
    throw Object.assign(new Error('无效提交编号。'), { statusCode: 400 });
  }
  const file = path.join(PATHS.backupsDir, operationId, 'manifest.json');
  if (!fs.existsSync(file)) throw Object.assign(new Error('未找到原始提交。'), { statusCode: 404 });
  const manifest = JSON.parse(fs.readFileSync(file,'utf8'));
  if (manifest.operationId !== operationId || manifest.workspaceHash !== getWorkspaceHashReadOnly() ||
      path.relative(PATHS.projectRoot, manifest.workspaceRoot) !== '' || manifest.commitState?.source !== 'ready') {
    throw Object.assign(new Error('提交与当前工作区不匹配。'), { statusCode: 409 });
  }
  const result = runMutationProjections(manifest, file, true);
  return { ok: true, ...result, workspaceEpoch: invalidateWorkspaceCache('projection_retry') };
}

function listBackups() {
  if (!fs.existsSync(PATHS.backupsDir)) return [];
  return fs
    .readdirSync(PATHS.backupsDir)
    .map((dir) => {
      const mPath = path.join(PATHS.backupsDir, dir, 'manifest.json');
      if (!fs.existsSync(mPath)) return null;
      try {
        return JSON.parse(fs.readFileSync(mPath, 'utf8'));
      } catch {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
}

/**
 * 一键回滚指定快照备份（兼容三库 Markdown 与 ZIP 还原前状态快照，失败自动回滚）
 */
function restoreBackup(backupId, opts = {}) {
  assertRecoveryCleanForWriter('writer.restoreBackup', opts);
  if (!backupId || /[\\/]/.test(backupId)) throw new Error('非法的备份 ID');
  const backupPath = path.join(PATHS.backupsDir, backupId);
  const mPath = path.join(backupPath, 'manifest.json');
  if (!fs.existsSync(mPath)) throw new Error(`未找到备份：${backupId}`);

  const manifest = JSON.parse(fs.readFileSync(mPath, 'utf8'));
  if (manifest.workspaceRoot && path.relative(PATHS.projectRoot, manifest.workspaceRoot) !== '') {
    throw Object.assign(new Error('该还原快照属于其他工作区。'), { statusCode: 409 });
  }
  if (manifest.workspaceHash && manifest.workspaceHash !== getWorkspaceHashReadOnly()) {
    throw Object.assign(new Error('该还原快照的工作区归属与当前工作区不一致。'), { statusCode: 409 });
  }
  if (manifest.anchorReceipt && path.relative(PATHS.projectRoot, manifest.anchorReceipt.workspaceRoot) !== '') {
    throw Object.assign(new Error('该观察锚备份属于其他工作区。'), { statusCode: 409 });
  }
  const safeCurrentRoot = path.resolve(PATHS.currentDir);
  const safeKbRoot = path.resolve(PATHS.kbDir);
  const safeStateRoot = path.resolve(PATHS.stateDir);
  const clampInside = (baseDir, candidatePath, fallbackFileName) => {
    const baseResolved = path.resolve(baseDir);
    const safeName = path.basename(String(fallbackFileName || ''));
    const defaultTarget = path.join(baseResolved, safeName);
    if (!candidatePath) return defaultTarget;
    const resolved = path.resolve(candidatePath);
    const rel = path.relative(baseResolved, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      // 便携目录迁移后拒绝旧绝对路径越界，自动映射回当前激活工作空间内对应文件
      return defaultTarget;
    }
    return resolved;
  };
  const resolveKbTarget = (item) => {
    const relRaw = String(item.relToProject || item.label || '').replace(/\\/g, '/');
    if (relRaw.startsWith('kb/')) {
      const subRel = relRaw.slice(3);
      const resolved = path.resolve(safeKbRoot, subRel);
      if (isPathInsideDir(safeKbRoot, resolved)) return resolved;
    }
    if (item.targetPath && isPathInsideDir(safeKbRoot, item.targetPath)) {
      return path.resolve(item.targetPath);
    }
    return null;
  };
  const files = {};
  let touchesKb = false;
  for (const item of manifest.files || []) {
    const label = item.label || item.fileName;
    const bakFileName = item.backupFileName || label;
    if (!bakFileName || /[\\/]/.test(bakFileName)) continue;

    const relNorm = String(item.relToProject || label || '').replace(/\\/g, '/');
    if (relNorm === 'kb/meta/identities.json' || relNorm === 'kb/events/versions.jsonl' || relNorm === 'kb/events/records.jsonl') continue;
    const isKbFile =
      relNorm.startsWith('kb/') || (item.targetPath && isPathInsideDir(safeKbRoot, item.targetPath));

    let targetPath = null;
    if (isKbFile) {
      targetPath = resolveKbTarget(item);
      if (!targetPath) continue;
      touchesKb = true;
    } else {
      targetPath = clampInside(safeCurrentRoot, item.targetPath, label);
    }

    const key =
      item.key ||
      (label === '方法论卡片库.md'
        ? 'methodology'
        : label === '行业前沿认知库.md'
        ? 'cognition'
        : label === '研判与复盘台账.md'
        ? 'ledger'
        : `md_${bakFileName}`);

    if (item.existedBefore === false) {
      if (!fs.existsSync(targetPath)) continue;
      const curContent = fs.readFileSync(targetPath, 'utf8');
      files[key] = {
        path: targetPath,
        label,
        backupFileName: bakFileName,
        existedBefore: true,
        deleteAfter: true,
        before: curContent,
        after: '',
        versionBefore: item.versionAfter || 'current',
        versionAfter: 'removed_on_restore',
      };
      continue;
    }

    const bakFile = path.join(backupPath, bakFileName);
    if (!fs.existsSync(bakFile)) continue;
    const bakContent = fs.readFileSync(bakFile, 'utf8');
    const existedNow = fs.existsSync(targetPath);
    const curContent = existedNow ? fs.readFileSync(targetPath, 'utf8') : '';
    files[key] = {
      path: targetPath,
      label,
      backupFileName: bakFileName,
      existedBefore: existedNow,
      deleteAfter: false,
      before: curContent,
      after: bakContent,
      versionBefore: item.versionAfter || 'current',
      versionAfter: item.versionBefore || 'restored',
    };
  }

  // 若快照含研究状态文件（如 pre-zip-restore-*），先校验并准备可回滚的状态恢复队列（绝不覆盖审计日志）
  // 支持 existed: false 记录：导入前原工作空间不存在的工作空间级状态文件（如 watchlist.local.json），恢复快照时一并清理并纳入回滚
  const stateSnapDir = path.join(backupPath, 'state');
  const stateRestores = [];
  for (const st of manifest.stateFiles || []) {
    const label = st.label;
    if (!label || label === 'audit-trail.local.jsonl' || /[\\/]/.test(label)) continue;
    const targetPath = clampInside(safeStateRoot, st.targetPath, label);
    const existedNow = fs.existsSync(targetPath);
    if (st.existed === false) {
      stateRestores.push({
        label,
        src: null,
        targetPath,
        shouldDelete: true,
        existed: existedNow,
        prevBuf: existedNow ? fs.readFileSync(targetPath) : null,
      });
      continue;
    }
    const src = path.join(stateSnapDir, label);
    if (!fs.existsSync(src)) continue;
    stateRestores.push({
      label,
      src,
      targetPath,
      shouldDelete: false,
      existed: existedNow,
      prevBuf: existedNow ? fs.readFileSync(targetPath) : null,
    });
  }

  // 若快照包含工作空间证据快照与图片 Blob 记录（如多卷备份 pre-zip-restore-*），一并准备可回滚的证据恢复队列
  const evidenceSnapDir = path.join(backupPath, 'evidence_snapshots');
  const evidenceRestores = [];
  const hasEvidenceRecords =
    manifest.managesEvidence === true ||
    (Array.isArray(manifest.evidenceFiles) && manifest.evidenceFiles.length > 0) ||
    fs.existsSync(evidenceSnapDir);

  if (hasEvidenceRecords) {
    const targetEvidenceRoot = path.resolve(getEvidenceRootDirReadOnly());
    const plannedEvRelPaths = new Set();

    for (const ev of manifest.evidenceFiles || []) {
      const relPath = String(ev?.relPath || '').replace(/\\/g, '/');
      if (!isValidEvidenceRelativePath(relPath)) continue;
      const targetPath = path.resolve(targetEvidenceRoot, ...relPath.split('/'));
      if (!isPathInsideDir(targetEvidenceRoot, targetPath)) continue;
      plannedEvRelPaths.add(relPath);
      const existedNow = fs.existsSync(targetPath);

      if (ev.existedBefore === false) {
        evidenceRestores.push({
          relPath,
          src: null,
          targetPath,
          shouldDelete: true,
          existed: existedNow,
          prevBuf: existedNow ? fs.readFileSync(targetPath) : null,
        });
        continue;
      }
      const src = path.resolve(evidenceSnapDir, ...relPath.split('/'));
      if (!isPathInsideDir(evidenceSnapDir, src) || !fs.existsSync(src)) continue;
      evidenceRestores.push({
        relPath,
        src,
        targetPath,
        shouldDelete: false,
        existed: existedNow,
        prevBuf: existedNow ? fs.readFileSync(targetPath) : null,
      });
    }

    // 清理快照留存之后在当前工作空间新写入的孤儿证据文件，确保完整回到快照时点态
    if (manifest.managesEvidence === true || Array.isArray(manifest.evidenceFiles)) {
      for (const liveEv of listWorkspaceEvidenceFilesReadOnly()) {
        if (plannedEvRelPaths.has(liveEv.relPath)) continue;
        const targetPath = path.resolve(liveEv.fullPath);
        if (!isPathInsideDir(targetEvidenceRoot, targetPath)) continue;
        evidenceRestores.push({
          relPath: liveEv.relPath,
          src: null,
          targetPath,
          shouldDelete: true,
          existed: true,
          prevBuf: fs.readFileSync(targetPath),
        });
      }
    }
  }

  // 准备旁挂结构化 Sidecar 的可回滚恢复队列，并在还原前同步快照进反向撤销备份（B2），确保“撤销回滚”绝不丢失 Sidecar
  const sidecarBakDir = path.join(backupPath, 'sidecars');
  const sidecarRestores = [];
  for (const sc of manifest.sidecars || []) {
    const safeDate = String(sc?.tradeDate || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(safeDate)) continue;
    const defaultPath = resolveDailyReviewSidecarPath(safeDate, { workspaceId: PATHS.projectRoot });
    const targetPath =
      sc.targetPath && isPathInsideDir(safeStateRoot, sc.targetPath)
        ? path.resolve(sc.targetPath)
        : defaultPath;
    if (!targetPath) continue;
    const shouldDelete = sc.existedBefore === false;
    const bakSrc = path.join(sidecarBakDir, `${safeDate}_review_structured.json`);
    if (!shouldDelete && !fs.existsSync(bakSrc)) continue;
    const existedNow = fs.existsSync(targetPath);
    const prevContent = existedNow ? fs.readFileSync(targetPath, 'utf8') : null;
    sidecarRestores.push({
      tradeDate: safeDate,
      fileName: `${safeDate}_review_structured.json`,
      targetPath,
      bakSrc: shouldDelete ? null : bakSrc,
      shouldDelete,
      existedNow,
      prevContent,
      schemaVersion: sc.schemaVersion || DAILY_REVIEW_SIDECAR_SCHEMA_VERSION,
    });
  }

  const mdLabels = Object.values(files).map((f) => f.label);
  const stLabels = stateRestores.map((s) => s.label);
  const evLabels = evidenceRestores.map((e) => e.relPath);
  const scLabels = sidecarRestores.map((s) => s.fileName);
  if (mdLabels.length === 0 && stLabels.length === 0 && evLabels.length === 0 && scLabels.length === 0) {
    throw new Error(`快照 ${backupId} 不包含可恢复的档案文件`);
  }

  let mdRes = { committed: false, backupId: null, manifest: null, auditRecorded: false, auditError: null };
  let restorePlan = null;
  if (mdLabels.length > 0) {
    restorePlan = {
      ok: true,
      kbMode: touchesKb ? 'v2' : undefined,
      action: `restore_${backupId.slice(0, 20)}`,
      date: todayISO(),
      validationErrors: [],
      summaryBullets: [
        `从快照 ${backupId} 恢复 ${mdLabels.join('、')}${stLabels.length ? ` 及 ${stLabels.length} 份研究状态` : ''}${evLabels.length ? ` 与 ${evLabels.length} 份证据快照/图片` : ''}${scLabels.length ? ` 与 ${scLabels.length} 份结构化 Sidecar` : ''}`,
      ],
      files: {
        ...files,
        ...require('./observation-anchor-service.cjs').prepareAnchorRestore(backupId, manifest.anchorReceipt),
      },
    };
    TRUSTED_RESTORE_PLANS.add(restorePlan);
    mdRes = commitMutationPlan(restorePlan, {
      category: 'backup_restore',
      actor: opts.actor || 'local_user',
      targetIds: [backupId, ...mdLabels, ...stLabels, ...evLabels, ...scLabels],
    });
  } else if (scLabels.length > 0) {
    const now = new Date();
    const stamp = now.toISOString().replace(/[:.]/g, '-');
    const undoBackupId = `${stamp}_restore_${backupId.slice(0, 20)}`;
    const undoBackupPath = path.join(PATHS.backupsDir, undoBackupId);
    fs.mkdirSync(undoBackupPath, { recursive: true });
    const undoManifest = {
      backupId: undoBackupId,
      createdAt: now.toISOString(),
      action: `restore_${backupId.slice(0, 20)}`,
      kbMode: PATHS.kbMode || 'v1',
      summary: [`从快照 ${backupId} 恢复 ${scLabels.length} 份结构化 Sidecar`],
      files: [],
    };
    atomicWriteTextStaged(path.join(undoBackupPath, 'manifest.json'), JSON.stringify(undoManifest, null, 2));
    mdRes = {
      committed: true,
      backupId: undoBackupId,
      manifest: undoManifest,
      auditRecorded: false,
      auditError: null,
    };
  }

  // 在删除或覆盖当前磁盘上的 Sidecar 之前，先把还原前现有的 Sidecar 快照进本次反向撤销备份（B2）
  if (mdRes.backupId && sidecarRestores.length > 0) {
    const undoBackupPath = path.join(PATHS.backupsDir, mdRes.backupId);
    const undoManifestPath = path.join(undoBackupPath, 'manifest.json');
    const undoSidecarsDir = path.join(undoBackupPath, 'sidecars');
    const undoSidecarEntries = [];
    for (const sr of sidecarRestores) {
      let parsedSchema = sr.schemaVersion;
      if (sr.existedNow && sr.prevContent != null) {
        fs.mkdirSync(undoSidecarsDir, { recursive: true });
        fs.writeFileSync(path.join(undoSidecarsDir, sr.fileName), sr.prevContent, 'utf8');
        try {
          const parsedPrev = JSON.parse(sr.prevContent);
          if (parsedPrev?.schemaVersion) parsedSchema = String(parsedPrev.schemaVersion);
        } catch {
          // ignore malformed sidecar metadata
        }
      }
      undoSidecarEntries.push({
        tradeDate: sr.tradeDate,
        fileName: sr.fileName,
        targetPath: sr.targetPath,
        schemaVersion: parsedSchema,
        bytes: sr.prevContent != null ? Buffer.byteLength(sr.prevContent, 'utf8') : 0,
        existedBefore: sr.existedNow,
      });
    }
    const baseUndoManifest =
      mdRes.manifest && typeof mdRes.manifest === 'object'
        ? mdRes.manifest
        : fs.existsSync(undoManifestPath)
        ? JSON.parse(fs.readFileSync(undoManifestPath, 'utf8'))
        : null;
    if (baseUndoManifest) {
      baseUndoManifest.sidecars = undoSidecarEntries;
      mdRes.manifest = baseUndoManifest;
      atomicWriteTextStaged(undoManifestPath, JSON.stringify(baseUndoManifest, null, 2));
    }
  }

  // 恢复关联状态文件、证据快照/Blob 与旁挂结构化 Sidecar（如发生异常立即回滚）
  const touchedStates = [];
  const touchedEvidence = [];
  const touchedSidecars = [];
  const restoredSidecars = [];
  const writeEvidenceRoot = evidenceRestores.length > 0 ? path.resolve(getEvidenceRootDirForWrite()) : null;
  try {
    for (const item of stateRestores) {
      if (item.shouldDelete) {
        if (fs.existsSync(item.targetPath)) {
          fs.unlinkSync(item.targetPath);
        }
        touchedStates.push(item);
      } else {
        const nextBuf = fs.readFileSync(item.src);
        atomicWriteBufferStaged(item.targetPath, nextBuf);
        touchedStates.push(item);
      }
    }
    for (const item of evidenceRestores) {
      if (item.shouldDelete) {
        if (fs.existsSync(item.targetPath)) {
          fs.unlinkSync(item.targetPath);
          if (writeEvidenceRoot) pruneEmptyEvidenceDirs(path.dirname(item.targetPath), writeEvidenceRoot);
        }
        touchedEvidence.push(item);
      } else {
        const nextBuf = fs.readFileSync(item.src);
        atomicWriteBufferStaged(item.targetPath, nextBuf);
        touchedEvidence.push(item);
      }
    }
    for (const sr of sidecarRestores) {
      if (sr.shouldDelete) {
        if (fs.existsSync(sr.targetPath)) fs.unlinkSync(sr.targetPath);
        touchedSidecars.push(sr);
        restoredSidecars.push(`${sr.fileName} (removed)`);
      } else if (sr.bakSrc && fs.existsSync(sr.bakSrc)) {
        atomicWriteTextStaged(sr.targetPath, fs.readFileSync(sr.bakSrc, 'utf8'));
        touchedSidecars.push(sr);
        restoredSidecars.push(`${sr.fileName} (restored)`);
      }
    }
  } catch (err) {
    for (let i = touchedSidecars.length - 1; i >= 0; i--) {
      const sr = touchedSidecars[i];
      try {
        if (sr.existedNow && sr.prevContent != null) {
          atomicWriteTextStaged(sr.targetPath, sr.prevContent);
        } else if (!sr.existedNow && fs.existsSync(sr.targetPath)) {
          fs.unlinkSync(sr.targetPath);
        }
      } catch {
        // best effort
      }
    }
    for (let i = touchedEvidence.length - 1; i >= 0; i--) {
      const item = touchedEvidence[i];
      try {
        if (item.existed && item.prevBuf) {
          atomicWriteBufferStaged(item.targetPath, item.prevBuf);
        } else if (!item.existed && fs.existsSync(item.targetPath)) {
          fs.unlinkSync(item.targetPath);
          if (writeEvidenceRoot) pruneEmptyEvidenceDirs(path.dirname(item.targetPath), writeEvidenceRoot);
        }
      } catch {
        // best effort
      }
    }
    for (let i = touchedStates.length - 1; i >= 0; i--) {
      const item = touchedStates[i];
      try {
        if (item.existed && item.prevBuf) atomicWriteBufferStaged(item.targetPath, item.prevBuf);
        else if (!item.existed && fs.existsSync(item.targetPath)) fs.unlinkSync(item.targetPath);
      } catch {
        // best effort
      }
    }
    const rollbackMdFiles = Object.values(restorePlan ? restorePlan.files : files);
    for (let i = rollbackMdFiles.length - 1; i >= 0; i--) {
      const f = rollbackMdFiles[i];
      try {
        if (f.existedBefore === false) {
          if (fs.existsSync(f.path)) fs.unlinkSync(f.path);
        } else {
          atomicWriteTextStaged(f.path, f.before);
        }
      } catch {
        // best effort
      }
    }
    if ((touchesKb || PATHS.kbMode === 'v2') && fs.existsSync(path.join(PATHS.kbDir, 'kb.manifest.yaml'))) {
      try {
        syncPrimaryKnowledgeIndex(PATHS.kbDir, { forceRebuild: true, refreshTopics: false });
      } catch {
        // best effort
      }
    }
    throw new Error(`快照状态恢复失败，已完整回滚：${err.message}`);
  }

  if (mdLabels.length === 0 && (stLabels.length > 0 || evLabels.length > 0 || scLabels.length > 0)) {
    const effectiveBackupId = mdRes.backupId || backupId;
    const aud = safeAppendAuditLog({
      category: 'backup_restore',
      action: `restore_${backupId.slice(0, 20)}`,
      summary: `从快照 ${backupId} 恢复 ${stLabels.length} 份研究状态文件、${evLabels.length} 份证据快照/图片与 ${scLabels.length} 份结构化 Sidecar`,
      targetIds: [backupId, ...stLabels, ...evLabels, ...scLabels],
      backupId: effectiveBackupId,
      actor: opts.actor || 'local_user',
    });
    const nextEpoch = invalidateWorkspaceCache('backup_restore', ['state', 'evidence', 'sidecar']);
    mdRes = {
      committed: true,
      backupId: effectiveBackupId,
      workspaceEpoch: nextEpoch,
      manifest: mdRes.manifest || manifest,
      auditRecorded: aud.ok,
      ...(aud.error ? { auditError: aud.error } : {}),
    };
  } else if (touchedStates.length > 0 || touchedEvidence.length > 0 || restoredSidecars.length > 0) {
    mdRes.workspaceEpoch = invalidateWorkspaceCache('backup_restore', ['ledger', 'state', 'evidence', 'sidecar']);
  }

  // 还原成功路径统一安全联动刷新记忆索引、ETF 缓存与 KB v2 SSOT 镜像（惰性 require + try/catch 零循环依赖）
  try {
    const memoryMod = require('./memory/index.cjs');
    if (typeof memoryMod?.onMemoryWorkspaceRestored === 'function') {
      memoryMod.onMemoryWorkspaceRestored();
    }
  } catch {
    // non-fatal
  }
  try {
    const etfMod = require('./etf-flow-engine.cjs');
    if (typeof etfMod?.clearEtfCaches === 'function') {
      etfMod.clearEtfCaches();
    }
  } catch {
    // non-fatal
  }
  let ssotSync = null;
  if ((touchesKb || PATHS.kbMode === 'v2') && fs.existsSync(path.join(PATHS.kbDir, 'kb.manifest.yaml'))) {
    try {
      const kbSsotGuard = require('./kb/kb-ssot-guard.cjs');
      if (typeof kbSsotGuard?.syncPrimaryKbToMirror === 'function') {
        const deletedRelPaths = Object.values(files)
          .filter((f) => f && f.deleteAfter === true && isPathInsideDir(PATHS.kbDir, f.path))
          .map((f) => path.relative(PATHS.kbDir, f.path).replace(/\\/g, '/'));
        ssotSync = kbSsotGuard.syncPrimaryKbToMirror({
          primaryDir: PATHS.kbDir,
          rebuildMirrorSqlite: true,
          deletedRelPaths,
        });
      }
    } catch {
      // non-fatal
    }
  }

  return {
    ...mdRes,
    restoredMarkdown: mdLabels,
    restoredState: stLabels,
    restoredEvidence: evLabels,
    ...(restoredSidecars.length > 0 ? { restoredSidecars } : {}),
    ...(ssotSync ? { ssotSync } : {}),
  };
}

module.exports = {
  retryMutationProjections,
  FOUR_DIM_GATED_ACTIONS,
  DAILY_REVIEW_SIDECAR_SCHEMA_VERSION,
  detectLineEnding,
  normalizeLineEndings,
  updateCognitionHeader,
  updateLedgerHeader,
  buildJudgmentBackfill,
  resolveDailyReviewSidecarPath,
  readDailyReviewSidecar,
  writeDailyReviewSidecar,
  formatNextDaySopMarkdownLines,
  buildMutationPlan,
  bindAnchorMutationPreview,
  commitMutationPlan,
  listBackups,
  restoreBackup,
};
