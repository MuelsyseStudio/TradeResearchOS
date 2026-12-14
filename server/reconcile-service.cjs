'use strict';

/**
 * AI 产出事后数值对账门禁（Reconcile）+ 跨市场/全标签风险核查 + 交易所重点监管红线（卡片174）
 *
 * 精简版确定性核对主干（无多层外括号回溯栈、无对抗词表、无未闭合括号硬拒）：
 * 1. 标的身份一致性校验（含集团/控股/股份类别/交易所别名归一）；
 * 2. 行情交易日及财报/分部披露日与报告期末截点校验（防未来数据进入回放）；
 * 3. 同句明确的现价、MA5/MA20、MA5 乖离率、带符号正负 PE、明确币种（CNY/USD/HKD 等）与标准报期
 *    （Q1/H1/9M/Q3/FY）的营收/净利/毛利率/ROE/净利率数值对账，及捕获组级精确一键修正（不改坏 MA5）；
 * 4. 句式含混、未识别币种或包外补充数字统一归为 unverified 提示，不阻断个人笔记保存。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const {
  PATHS,
  stateFile,
  getActiveProjectRootReadOnly,
  resolveStateDirNoCreate,
} = require('./app-paths.cjs');
const { canonicalStringify } = require('./evidence-snapshot-store.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const {
  reportPeriodMentions,
  reportPeriods,
  parseYearlessPeriodKind,
  inferPeriodEndDay,
  explicitPeriodDates,
  periodCutoffViolation,
  ROW_PERIOD_DATE_FIELDS,
  trailingPeriod,
  wholePeriod,
  cumulativeQualifier,
} = require('./financial-period.cjs');
const { parseIntelCutoff, visibleByCutoff, resolvePacketReplayCutoff } = require('./phase3-intel-bridge.cjs');
const { getLocalClockParts } = require('./equity-session-calendar.cjs');

function todayCnDate(now = new Date()) {
  return getLocalClockParts(now, 'CN').dateStr;
}

const REGULATORY_PATH = stateFile('regulatory-watchlist.local.json');
const EVIDENCE_PACKET_STORE_FILENAME = 'judgment-evidence-packets.local.json';
const MAX_MEM_EVIDENCE_PACKETS = 120;
const MAX_DISK_EVIDENCE_PACKETS = 60;
const judgmentEvidencePacketMemory = new Map();

function normalizeEvidenceWorkspaceRoot(workspaceRoot) {
  const raw = String(workspaceRoot || '').trim();
  if (!raw) return '';
  let resolved = path.resolve(raw);
  try {
    if (fs.existsSync(resolved)) resolved = fs.realpathSync.native(resolved);
  } catch {
    // keep path.resolve result
  }
  const normalized = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function resolveEvidencePacketStorePath(workspaceRoot = null) {
  const baseDir = resolveStateDirNoCreate();
  const effectiveRoot = workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot;
  const normRoot = normalizeEvidenceWorkspaceRoot(effectiveRoot);
  if (!normRoot) return path.join(baseDir, EVIDENCE_PACKET_STORE_FILENAME);
  const hash = crypto.createHash('sha256').update(normRoot).digest('hex').slice(0, 12);
  return path.join(baseDir, `ws-evp-${hash}-${EVIDENCE_PACKET_STORE_FILENAME}`);
}

function hasUsableEvidencePacket(packet) {
  if (!packet || typeof packet !== 'object' || Array.isArray(packet)) return false;
  const snap = packet.snapshot && typeof packet.snapshot === 'object' ? packet.snapshot : null;
  const rawPrice = snap ? (snap.close ?? snap.price ?? snap.latestPrice) : null;
  const hasUsableSnapshot = Boolean(
    snap && snap.ok !== false && rawPrice !== null && rawPrice !== undefined && rawPrice !== '' && Number.isFinite(Number(rawPrice)) && Number(rawPrice) > 0
  );
  const unified = packet.companyAnnualUnified;
  const hasUsableFinancials = [
    packet.financials,
    unified?.annual5Y,
    unified?.quarterlyRecent,
    unified?.rows,
    packet.businessBreakdown,
    unified?.latestSegments,
  ].some((rows) => Array.isArray(rows) && rows.length > 0);
  return hasUsableSnapshot || hasUsableFinancials;
}

function extractEvidencePacketId(packetOrRef, opts = {}) {
  const candidates = [
    opts?.evidencePacketId,
    typeof opts?.evidenceRef === 'string' ? opts.evidenceRef : opts?.evidenceRef?.evidencePacketId || opts?.evidenceRef?.id,
    typeof opts?.researchPacketRef === 'string' ? opts.researchPacketRef : opts?.researchPacketRef?.evidencePacketId || opts?.researchPacketRef?.id,
    typeof packetOrRef === 'string'
      ? packetOrRef
      : packetOrRef?.evidencePacketId ||
        packetOrRef?.evidenceRef?.evidencePacketId ||
        packetOrRef?.researchPacketRef?.evidencePacketId ||
        packetOrRef?.researchPacketRef?.id,
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s) return s;
  }
  return null;
}

function extractSourceJobId(packetOrRef, opts = {}) {
  const candidates = [
    opts?.sourceJobId,
    opts?.evidenceRef && typeof opts.evidenceRef === 'object' ? opts.evidenceRef.sourceJobId || opts.evidenceRef.jobId : null,
    opts?.researchPacketRef && typeof opts.researchPacketRef === 'object' ? opts.researchPacketRef.sourceJobId || opts.researchPacketRef.jobId : null,
    packetOrRef && typeof packetOrRef === 'object'
      ? packetOrRef.sourceJobId ||
        packetOrRef.evidenceRef?.sourceJobId ||
        packetOrRef.evidenceRef?.jobId ||
        packetOrRef.researchPacketRef?.sourceJobId ||
        packetOrRef.researchPacketRef?.jobId
      : null,
  ];
  for (const c of candidates) {
    const s = String(c || '').trim();
    if (s) return s;
  }
  return null;
}

function readDiskEvidencePacketStoreReadOnly(workspaceRoot = null, explicitStorePath = null) {
  try {
    const filePath = explicitStorePath || resolveEvidencePacketStorePath(workspaceRoot);
    if (!filePath || !fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function registerJudgmentEvidencePacket(researchPacket, opts = {}) {
  if (!hasUsableEvidencePacket(researchPacket)) return null;
  const workspaceRoot = normalizeEvidenceWorkspaceRoot(opts.workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const storePath = opts.evidenceStorePath || resolveEvidencePacketStorePath(workspaceRoot);
  const evidenceVersion = computeEvidencePacketVersion(researchPacket, opts.evidenceVersion ?? null);
  const evidencePacketId = 'evp_' + crypto.createHash('sha256').update(`${workspaceRoot}|${evidenceVersion}`).digest('hex').slice(0, 16);
  const savedAt = nowOffsetISO();
  const entry = { evidencePacketId, evidenceVersion, workspaceRoot, storePath, savedAt, packet: researchPacket };

  judgmentEvidencePacketMemory.delete(evidencePacketId);
  judgmentEvidencePacketMemory.set(evidencePacketId, entry);
  while (judgmentEvidencePacketMemory.size > MAX_MEM_EVIDENCE_PACKETS) {
    const oldestKey = judgmentEvidencePacketMemory.keys().next().value;
    if (!oldestKey) break;
    judgmentEvidencePacketMemory.delete(oldestKey);
  }

  if (opts.persist !== false) {
    try {
      const parentDir = path.dirname(storePath);
      if (parentDir && !fs.existsSync(parentDir)) fs.mkdirSync(parentDir, { recursive: true });
      const current = readDiskEvidencePacketStoreReadOnly(workspaceRoot, storePath);
      current[evidencePacketId] = entry;
      const keys = Object.keys(current).sort((a, b) => String(current[b]?.savedAt || '').localeCompare(String(current[a]?.savedAt || '')));
      const pruned = {};
      for (const k of keys.slice(0, MAX_DISK_EVIDENCE_PACKETS)) pruned[k] = current[k];
      atomicWriteFileSync(storePath, JSON.stringify(pruned));
    } catch {
      // non-fatal
    }
  }

  return { evidencePacketId, evidenceVersion, workspaceRoot, evidenceStorePath: storePath, savedAt };
}

function resolveJudgmentEvidencePacket(researchPacket = null, opts = {}) {
  const workspaceRoot = normalizeEvidenceWorkspaceRoot(opts.workspaceRoot || getActiveProjectRootReadOnly() || PATHS.projectRoot);
  const storePath = opts.evidenceStorePath || resolveEvidencePacketStorePath(workspaceRoot);
  const refId = extractEvidencePacketId(researchPacket, opts);
  const sourceJobId = extractSourceJobId(researchPacket, opts);
  const explicitVersion = opts.evidenceVersion ?? null;
  const hasInline = hasUsableEvidencePacket(researchPacket);
  const fail = (source, errorCode, error, details, workspaceMismatch = false, packetId = refId) => ({
    ok: false,
    packet: null,
    evidencePacketId: packetId || null,
    sourceJobId,
    evidenceVersion: computeEvidencePacketVersion(null, explicitVersion),
    source,
    workspaceMismatch,
    refConflict: !workspaceMismatch,
    errorCode,
    error,
    details,
  });

  if (refId || sourceJobId) {
    let refEntry = null;
    let refSource = null;
    if (refId) {
      let entry = judgmentEvidencePacketMemory.get(refId) || null;
      if (!entry) {
        const diskStore = readDiskEvidencePacketStoreReadOnly(workspaceRoot, storePath);
        if (diskStore[refId] && typeof diskStore[refId] === 'object') entry = diskStore[refId];
      }
      if (entry && hasUsableEvidencePacket(entry.packet)) {
        if (workspaceRoot && entry.workspaceRoot && entry.workspaceRoot !== workspaceRoot) {
          return fail(
            'workspace_mismatch',
            'WORKSPACE_MISMATCH',
            '证据数据包引用归属工作区与当前写入工作区不一致，严禁跨工作区引用证据包（WORKSPACE_MISMATCH）',
            { evidencePacketId: refId, registeredWorkspaceRoot: entry.workspaceRoot, expectedWorkspaceRoot: workspaceRoot },
            true
          );
        }
        refEntry = { packet: entry.packet, evidencePacketId: refId, digest: computeEvidencePacketVersion(entry.packet, null) };
        refSource = 'server_ref';
      }
    }

    let jobEntry = null;
    if (sourceJobId) {
      try {
        const { getJob } = require('./job-runner.cjs');
        const job = getJob(sourceJobId);
        const jobPacket = job?.kind === 'judgment_draft' ? job?.result?.researchPacket : null;
        if (job && hasUsableEvidencePacket(jobPacket)) {
          const jobWsRaw = job.meta?.workspaceRoot || job.meta?.workspaceId || '';
          const jobWs = jobWsRaw ? normalizeEvidenceWorkspaceRoot(jobWsRaw) : '';
          if (workspaceRoot && jobWs && jobWs !== workspaceRoot) {
            return fail(
              'workspace_mismatch',
              'WORKSPACE_MISMATCH',
              '来源研判任务归属工作区与当前写入工作区不一致，严禁跨工作区引用任务证据（WORKSPACE_MISMATCH）',
              { sourceJobId, registeredWorkspaceRoot: jobWs, expectedWorkspaceRoot: workspaceRoot },
              true,
              refId || job?.result?.evidencePacketId || null
            );
          }
          jobEntry = {
            packet: jobPacket,
            evidencePacketId: job?.result?.evidencePacketId || null,
            digest: computeEvidencePacketVersion(jobPacket, null),
          };
        }
      } catch {
        // non-fatal
      }
    }

    if (sourceJobId && !jobEntry) {
      return fail(
        'source_job_not_found',
        'EVIDENCE_SOURCE_JOB_NOT_FOUND',
        `显式提交的来源任务号 ${sourceJobId} 在服务端未找到对应的有效研判证据记录（EVIDENCE_SOURCE_JOB_NOT_FOUND）`,
        { evidencePacketId: refId || null, sourceJobId, expectedWorkspaceRoot: workspaceRoot }
      );
    }
    if (refEntry && jobEntry && (refEntry.digest !== jobEntry.digest || (jobEntry.evidencePacketId && jobEntry.evidencePacketId !== refId))) {
      return fail(
        'ref_mismatch',
        'EVIDENCE_REF_MISMATCH',
        `evidencePacketId（${refEntry.digest}）与 sourceJobId（${jobEntry.digest}）指向的服务端证据不一致（EVIDENCE_REF_MISMATCH）`,
        { evidencePacketId: refId, sourceJobId, registeredDigest: refEntry.digest, jobDigest: jobEntry.digest, jobEvidencePacketId: jobEntry.evidencePacketId || null }
      );
    }
    if (refId && !refEntry) {
      if (jobEntry && jobEntry.evidencePacketId === refId) {
        refEntry = jobEntry;
        refSource = 'job_ref';
      } else {
        return fail(
          'ref_not_found',
          'EVIDENCE_REF_NOT_FOUND',
          `证据引用 ${refId} 在当前工作区服务端未登记或已失效（EVIDENCE_REF_NOT_FOUND）`,
          { evidencePacketId: refId, sourceJobId, expectedWorkspaceRoot: workspaceRoot }
        );
      }
    }

    const authoritative = refEntry || jobEntry;
    const authoritativeSource = refSource || (jobEntry ? 'job_ref' : null);
    if (!authoritative) {
      return fail(
        'ref_not_found',
        'EVIDENCE_REF_NOT_FOUND',
        `来源证据引用（${refId || sourceJobId}）在当前工作区服务端未找到可解析记录（EVIDENCE_REF_NOT_FOUND）`,
        { evidencePacketId: refId, sourceJobId, expectedWorkspaceRoot: workspaceRoot }
      );
    }
    if (hasInline) {
      const inlineDigest = computeEvidencePacketVersion(researchPacket, null);
      if (inlineDigest !== authoritative.digest) {
        return fail(
          'ref_mismatch',
          'EVIDENCE_REF_MISMATCH',
          `内联证据包内容摘要（${inlineDigest}）与服务端登记引用（${authoritative.digest}）不一致（EVIDENCE_REF_MISMATCH）`,
          { evidencePacketId: authoritative.evidencePacketId || refId, sourceJobId, inlineDigest, registeredDigest: authoritative.digest },
          false,
          authoritative.evidencePacketId || refId
        );
      }
    }

    return {
      ok: true,
      packet: authoritative.packet,
      evidencePacketId: authoritative.evidencePacketId || refId || null,
      sourceJobId: jobEntry ? sourceJobId : null,
      sourceJobVerified: Boolean(jobEntry),
      evidenceVersion: computeEvidencePacketVersion(authoritative.packet, explicitVersion),
      source: authoritativeSource,
      inlineVerified: hasInline,
      workspaceMismatch: false,
      refConflict: false,
    };
  }

  if (hasInline) {
    return {
      ok: true,
      packet: researchPacket,
      evidencePacketId: null,
      sourceJobId: null,
      evidenceVersion: computeEvidencePacketVersion(researchPacket, explicitVersion),
      source: 'inline',
      inlineVerified: true,
      workspaceMismatch: false,
      refConflict: false,
    };
  }

  return {
    ok: false,
    packet: null,
    evidencePacketId: null,
    sourceJobId: null,
    evidenceVersion: computeEvidencePacketVersion(null, explicitVersion),
    source: 'missing',
    workspaceMismatch: false,
    refConflict: false,
  };
}

// ============================================================================
// 确定性金额/行情/财务指标模式（同句直接提取，无多层散文括号状态机）
// ============================================================================

const AMOUNT_METRIC = /(?:营收|营业总收入|营业收入|(?:归母[ \t]*)?扣非(?:后)?[ \t]*(?:归母)?净利(?:润)?|扣除非经常性损益后(?:的)?[ \t]*(?:归母)?净利润|(?:归母)?净利润[（(]扣非[）)]|归母净利(?:润)?|净利润)/;
const CURRENCIES = {
  CNY: ['人民币', 'RMB'],
  USD: ['美元', '美金'],
  HKD: ['港元', '港币'],
  EUR: ['欧元'],
  JPY: ['日元', '日圆'],
  GBP: ['英镑'],
  AUD: ['澳元', '澳币', '澳大利亚元'],
  CAD: ['加元', '加币', '加拿大元'],
  CHF: ['瑞郎', '瑞士法郎'],
  KRW: ['韩元', '韩币'],
  TWD: ['新台币', '台币'],
  RUB: ['卢布', '俄罗斯卢布'],
  SGD: ['新元', '新加坡元', '新加坡币'],
};
const currencyCodes = new Map(Object.entries(CURRENCIES).flatMap(([code, names]) => [code, ...names].map((n) => [n, code])));
const CURRENCY_TOKEN = new RegExp(
  [...currencyCodes.keys()].filter((n) => !/^[A-Z]+$/.test(n)).join('|') +
    '|(?!FY[ \\t]*\\d{4})[A-Z]{3,6}|[\\u3400-\\u9fff]{1,6}?(?:元|币|镑|郎)'
);
const AMOUNT_SUFFIX =
  '(?:元)?(?:[ \\t]*(?<after>' + CURRENCY_TOKEN.source + ')(?:元)?)?' +
  '(?:[ \\t]*[（(][ \\t]*(?:(?:单位|币种|货币)[ \\t]*(?:[:：]|为|是)[ \\t]*(?<labelled>[^()（）\\n]+)|(?<annotation>' + CURRENCY_TOKEN.source + '))[ \\t]*[)）])?';

function normalizeWidth1to1(str) {
  return String(str || '').replace(/[\uFF01-\uFF5E\u3000]/g, (ch) =>
    ch === '\u3000' ? ' ' : String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

const SIGNED_NUMBER = /(?:[+\-−–负][ \t]*)?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/;
const TRAILING_ARITH = /(?:[ \t]*\([^()\n]*\))*[ \t]*(?:[×*^÷]|\*\*|[xX][ \t]*[+\-−–负\d(]|[ \t]*\/[ \t]*[+\-−–负]?\d+(?:\.\d+)?(?![\d.A-Za-z个天日周月年]))/;
const NUMBER_END = '(?![\\dA-Za-z×*^÷]|\\.\\d|,\\d|[ \\t]*[eE][+-]?\\d|' + TRAILING_ARITH.source + ')';

const AMOUNT_SUFFIX_NONCAP = AMOUNT_SUFFIX.replace(/\(\?<[^>]+>/g, '(?:');
const AMOUNT_CLAIM = new RegExp(
  AMOUNT_METRIC.source +
    '[ \\t]*(?:(?:约为|约|为|达到|录得|实现|合计|达|[:：])[ \\t]*)*' +
    '(?:(?<before>' + CURRENCY_TOKEN.source + ')[ \\t]*)?' +
    '(?<amount>' + SIGNED_NUMBER.source + ')' + NUMBER_END +
    '[ \\t]*亿(?!' + AMOUNT_SUFFIX_NONCAP + TRAILING_ARITH.source + ')' + AMOUNT_SUFFIX + '(?!' + TRAILING_ARITH.source + ')',
  'gi'
);

const CN_MULT_CHARS = '零一二两兩三四五六七八九十百千万亿壹貳贰參参肆伍陆柒捌玖拾佰仟萬兆廿';
const PE_LABEL = /(?<![A-Za-z])PE(?:\(TTM\)|（TTM）|-TTM|TTM)?/i;
const pePrefix = PE_LABEL.source + /(?:[ \t\u3000:：=（(）)]|约|为|等于)*/.source;
const PE_CLAIM = new RegExp(
  pePrefix +
    '(' + SIGNED_NUMBER.source + ')' +
    '(?:[ \\t]*(?:倍|x(?![ \\t]*(?:[+\\-−–负\\d' + CN_MULT_CHARS + ']|\\([ \\t]*[+\\-−–负\\d(' + CN_MULT_CHARS + ']))))?' +
    NUMBER_END +
    '(?![ \\t]*(?:[x倍%×*^÷' + CN_MULT_CHARS + ']|/[ \\t]*[+\\-−–负]?\\d|(?!\\([ \\t]*(?:19|20)\\d{2}[-/.]\\d{1,2}[-/.]\\d{1,2}[ \\t]*\\))\\([ \\t]*[+\\-−–负\\d.,eE^×*÷' + CN_MULT_CHARS + '() ]+\\)))(?!(?:[ \\t]*\\([^()\\n]*\\))*[ \\t]*[×*^÷])',
  'gi'
);

const percentConnector = /[^\d+\-−–负()\n,;。]{0,8}(?:\([^()\n]*\)[ \t]*)*/.source;
const financialPercent = (label) =>
  new RegExp(label + percentConnector + '(' + SIGNED_NUMBER.source + ')' + NUMBER_END + /[ \t]*%/.source + '(?!' + TRAILING_ARITH.source + ')', 'i');
const pricePrefix = /(?:现价|当前价|最新价|收盘价)[^\d+\-−–负/\n,;。]{0,8}/.source;
const maPrefix = (days) => 'MA' + days + /(?!\s*乖离)(?:均线)?[^\d+\-−–负%/\n,;。]{0,8}/.source;

const JUDGMENT_VALUES = {
  price: new RegExp(pricePrefix + '(' + SIGNED_NUMBER.source + ')' + NUMBER_END + '(?!%|(?:[ \\t]*元)?' + TRAILING_ARITH.source + ')'),
  ma5: new RegExp(maPrefix(5) + '(' + SIGNED_NUMBER.source + ')' + NUMBER_END + '(?![%个天日周月年倍]|(?:[ \\t]*元)?' + TRAILING_ARITH.source + ')', 'i'),
  ma20: new RegExp(maPrefix(20) + '(' + SIGNED_NUMBER.source + ')' + NUMBER_END + '(?![%个天日周月年倍]|(?:[ \\t]*元)?' + TRAILING_ARITH.source + ')', 'i'),
  bias: new RegExp(/MA5\s*乖离率?[^\d+＋\-−–－负/\n]{0,6}/.source + '(' + SIGNED_NUMBER.source + ')' + NUMBER_END + '%(?!' + TRAILING_ARITH.source + ')', 'i'),
  pe: PE_CLAIM,
  amount: AMOUNT_CLAIM,
  grossMargin: financialPercent('毛利率'),
  roe: financialPercent('ROE'),
  netMargin: financialPercent('净利率'),
};

function parseSignedNumericText(raw) {
  return Number(normalizeWidth1to1(String(raw ?? '')).replace(/,/g, '').replace(/[−–负]/g, '-').replace(/^([+-])[ \t]+/, '$1').trim());
}

function amountMetricId(text) {
  if (/^(?:营收|营业总收入|营业收入)/.test(text)) return 'revenueYi';
  if (/^(?:归母[ \t]*)?扣非|^扣除非经常性损益|^(?:归母)?净利润[（(]扣非[）)]/.test(text)) return 'deductNetProfitYi';
  if (/^归母净利/.test(text)) return 'parentNetProfitYi';
  if (/^净利润/.test(text)) return 'netProfitYi';
  return null;
}

function currencyCode(value) {
  const code = String(value ?? '').normalize('NFKC').trim().toUpperCase();
  return currencyCodes.get(code);
}

const USD_BILLION_FIELDS = {
  revenueYi: ['revenueUsdB'],
  netProfitYi: ['netIncomeUsdB', 'netProfitUsdB'],
  parentNetProfitYi: ['parentNetProfitUsdB'],
  deductNetProfitYi: ['deductNetProfitUsdB'],
};
const NATIVE_AMOUNT_FIELDS = {
  revenueYi: ['revenue'],
  netProfitYi: ['netProfit', 'net_profit'],
  parentNetProfitYi: ['parentNetProfit', 'netProfitParent', 'net_profit_parent'],
  deductNetProfitYi: ['deductNetProfit', 'netProfitDeduct', 'net_profit_deduct'],
};
const SCALE_TO_BASE = new Map([['元', 1], ['千元', 1e3], ['万元', 1e4], ['百万元', 1e6], ['亿元', 1e8]]);
const FINANCIAL_METRIC = new RegExp(AMOUNT_METRIC.source + '|毛利率|净利率|营业利润率|ROE|ROA|ROIC|现金流|同比|环比', 'i');
const NUMERIC_FIN_METRIC = new RegExp('(?:' + AMOUNT_METRIC.source + '|毛利率|净利率|营业利润率|ROE|ROA|ROIC|现金流)[^\\d。！？；;!?\\n]{0,10}\\d', 'i');
const NON_CURRENCY_LABEL = /^(?:GAAP|Non[- ]?GAAP|IFRS|CAS|TTM|YoY|QoQ|同比|环比|约|经调整|单季度?|季度累计|累计|YTD|quarter(?:ly)?|卡片[ \t]*\d+[A-Za-z0-9/、-]*|(?:以|按)?[ \t]*(?:GAAP|Non[- ]?GAAP|IFRS|CAS)[ \t]*口径)$/i;
const UNIT_LABEL = /(?:单位|币种|货币)[ \t]*(?:[:：]|为|是)[ \t]*([^，,。；;\n]+)/g;
const IN_CURRENCY_LABEL = /(?:以|按)[ \t]*([^，,。；;：:！？!?\n]+?)[ \t]*(?:计价|计量|口径|为单位|计(?![算划提入]))|([^，,。；;：:、（）()！？!?\n]+?)[ \t]*口径/gu;

function annotationSpans(text) {
  let depth = 0;
  let start = 0;
  const spans = [];
  for (const m of String(text || '').matchAll(/[()（）]/g)) {
    if (m[0] === '(' || m[0] === '（') {
      if (depth++ === 0) start = m.index;
    } else if (depth && --depth === 0) {
      spans.push({ start, end: m.index + 1, inner: text.slice(start + 1, m.index) });
    }
  }
  return spans;
}

function adjacentNoteEnd(text) {
  if (!/^[ \t]*[（(]/.test(text)) return 0;
  let end = 0;
  for (const note of annotationSpans(text)) {
    if (text.slice(end, note.start).trim()) break;
    end = note.end;
  }
  return end;
}

function splitOutsideNotes(text, separator) {
  const spans = annotationSpans(text);
  if (!spans.length) return String(text || '').split(separator);
  const pieces = [];
  let start = 0;
  for (const m of text.matchAll(separator)) {
    if (spans.some((note) => note.start < m.index && m.index < note.end)) continue;
    pieces.push(text.slice(start, m.index));
    start = m.index + m[0].length;
  }
  pieces.push(text.slice(start));
  return pieces;
}

function labelledUnits(text) {
  const out = [];
  for (const m of String(text || '').matchAll(UNIT_LABEL)) out.push(m[1]);
  for (const m of String(text || '').matchAll(IN_CURRENCY_LABEL)) {
    const val = m[1] ?? m[2];
    if (val && !NON_CURRENCY_LABEL.test(val.trim())) out.push(val);
  }
  return out;
}

function annotationUnits(inner) {
  const text = String(inner || '').normalize('NFKC').trim();
  if (!text || NON_CURRENCY_LABEL.test(text) || wholePeriod.test(text) || explicitPeriodDates(text).some((d) => !d.isYearMonth && d.raw === text && d.parsed)) {
    return [];
  }
  const parts = text
    .replace(/(?<!\d)\d{4}\/\d{1,2}\/\d{1,2}(?!\d)/g, (d) => d.replaceAll('/', '-'))
    .split(/[/|\\、,;；()（）]/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length > 1) return parts.flatMap(annotationUnits);
  if (!parts.length) return [];
  const single = parts[0];
  if (NON_CURRENCY_LABEL.test(single) || wholePeriod.test(single) || explicitPeriodDates(single).some((d) => !d.isYearMonth && d.raw === single && d.parsed)) {
    return [];
  }
  const labels = labelledUnits(single);
  return labels.length ? labels.flatMap(annotationUnits) : [single];
}

function statedCurrencies(match, prefix, rest) {
  const { before, after, annotation, labelled } = match.groups;
  const stated = [before, after];
  const clauses = splitOutsideNotes(prefix, /[，,、]/g);
  clauses.forEach((clause, idx) => {
    const isLocal = idx === clauses.length - 1;
    const hasPriorClaimInClause =
      !isLocal && (NUMERIC_FIN_METRIC.test(clause) || PE_LABEL.test(clause) || /(?:现价|当前价|最新价|收盘价|MA5|MA20|PB|PS|市值|股价)/i.test(clause));
    let outside = '';
    let pos = 0;
    for (const note of annotationSpans(clause)) {
      if (!hasPriorClaimInClause) stated.push(...annotationUnits(note.inner));
      else for (const lb of labelledUnits(note.inner)) stated.push(...annotationUnits(lb));
      outside += clause.slice(pos, note.start) + ' ';
      pos = note.end;
    }
    outside += clause.slice(pos);
    for (const lb of labelledUnits(outside)) stated.push(...annotationUnits(lb));
  });
  if (labelled != null) stated.push(...annotationUnits(labelled));
  if (annotation) stated.push(...annotationUnits(annotation));
  let end = 0;
  for (const note of annotationSpans(rest)) {
    const gap = rest.slice(end, note.start);
    if (!gap.trim()) {
      stated.push(...annotationUnits(note.inner));
      end = note.end;
    } else if (/^[ \t),，、;；]+$/.test(gap) && !NUMERIC_FIN_METRIC.test(note.inner)) {
      const units = annotationUnits(note.inner).filter((u) => currencyCode(u));
      const explicit = labelledUnits(note.inner).flatMap(annotationUnits);
      stated.push(...units, ...explicit);
      end = note.end;
    } else {
      break;
    }
  }
  const restSentence = splitOutsideNotes(rest.slice(end), /[。！？!?\n]/g)[0] || '';
  const nextMetricMatch = NUMERIC_FIN_METRIC.exec(restSentence);
  const restUnitScope = nextMetricMatch ? restSentence.slice(0, nextMetricMatch.index) : restSentence;
  for (const lb of labelledUnits(restUnitScope)) stated.push(...annotationUnits(lb));
  const hasOpaqueUnit =
    /亿元?$/.test(match[0]) &&
    /^[ \t]*[\u3400-\u9fff$€£¥￥]/.test(rest) &&
    !/^[ \t]*(?:同比|环比|增长|下降|减少|增加|左右|以上|以下|占|来自|对应|取自|截至|为|是|较|保持|显示|仍|并|而|且|的|约|计入|创|反映|说明|分别|口径|数据|报告期|报期)/.test(rest);
  if (hasOpaqueUnit) stated.push('');
  const codes = stated.filter((v) => v != null).map(currencyCode);
  return codes.length ? codes : ['CNY'];
}

function judgmentFields(form) {
  const fields = [];
  function add(fieldPath, label, value) {
    if (Array.isArray(value)) {
      value.forEach((item, i) => add([...fieldPath, i], label, item));
    } else if (typeof value === 'string') {
      fields.push({ key: fieldPath.join('.'), path: fieldPath, label, text: value, normalized: normalizeWidth1to1(value) });
    }
  }
  for (const [key, label] of Object.entries({
    conclusion: '一句话结论', tradingStructure: '三、交易结构', bullArgs: '二、多头论断', bearArgs: '二、空头论断',
    industryPosition: '一、产业定位', marketState: '市场状态与双线定位', behavioralCheck: '行为金融检视',
    coreLogic: '核心逻辑', priceAnchor: '价格锚点', keyCatalysts: '关键催化', riskNote: '风险提示', falsifiable: '证伪条件',
    target: '标的', date: '研判日期', dataCutoff: '数据截止', recordKey: '记录编号', score: '评分', direction: '研判方向',
    methodIds: '引用方法论卡', cognitionIds: '引用认知卡',
  })) add([key], label, form?.[key]);
  (Array.isArray(form?.hypotheses) ? form.hypotheses : []).forEach((h, i) => {
    for (const [key, label] of Object.entries({ claim: '关键假设', verifyMethod: '验证方式', verifyDate: '验证时点', falsifyCond: '证伪条件' })) {
      add(['hypotheses', i, key], label, h?.[key]);
    }
  });
  return fields;
}

function isForecast(field, match) {
  if (!['hypotheses', 'falsifiable'].includes(field.path[0])) return false;
  const clause = field.normalized.slice(0, match.index).split(/[,。;!?\n]|但是|但|然而/).at(-1);
  const marker = clause.match(/若(?!干)|如果|假设|预计|预期|目标(?!公司)|实际|已披露|已实现|已公布|披露|显示/g)?.at(-1);
  return /^(若|如果|假设|预计|预期|目标)$/.test(marker) || /^(?:目标|预计|预期)/.test(match[0].replace(AMOUNT_METRIC, '').trimStart());
}

function detectNumericClaimsInJudgmentDraft(form = {}) {
  const fieldsToScan = judgmentFields(form);
  if (!fieldsToScan.some((f) => f.text.trim().length > 0)) {
    return {
      hasMarketClaims: false,
      hasFinancialClaims: false,
      hasNumericClaims: false,
      marketClaims: [],
      financialClaims: [],
      claims: [],
      occurrences: [],
      forecastClaims: [],
    };
  }

  const looseBaseNum = '(?:[+\\-−–负][ \\t]*)?\\d[\\d,.]*';
  const arithTail = '(?:[ \\t]*\\([^()\\n]*\\))*[ \\t]*(?:[eE][+-]?\\d+|(?:\\*\\*|[*^×÷xX/])[ \\t]*(?:[+\\-−–负][ \\t]*)?[\\d,.]+(?:[ \\t]*\\^[ \\t]*[+\\-−–负]?\\d+)?)';
  const marketPatterns = [
    JUDGMENT_VALUES.price,
    JUDGMENT_VALUES.ma5,
    JUDGMENT_VALUES.ma20,
    JUDGMENT_VALUES.bias,
    PE_CLAIM,
    new RegExp('(?:' + [pricePrefix, maPrefix(5), maPrefix(20)].join('|') + ')' + looseBaseNum + '(?:[ \\t]*元)?(?:' + arithTail + '|[,.]\\d+)[ \\t]*元?', 'gi'),
    new RegExp(PE_LABEL.source + /[ \t]*(?:(?:[:：为=]|[+＋\-−–－负\d]|N\/A|NaN|暂无|无|缺失|亏损|待核|未披露|未知|不详)[^，,。；;\n]{0,28}|[^\s，,。；;\n]{1,16}倍)/.source, 'gi'),
  ];
  const financialPatterns = [
    AMOUNT_CLAIM,
    JUDGMENT_VALUES.grossMargin,
    JUDGMENT_VALUES.roe,
    JUDGMENT_VALUES.netMargin,
    new RegExp('(?:' + AMOUNT_METRIC.source + '|毛利率|净利率|ROE|MA5\\s*乖离率?)' + percentConnector + looseBaseNum + '(?:[ \\t]*亿' + AMOUNT_SUFFIX + '|[ \\t]*%)?' + arithTail + '[ \\t]*(?:亿元?|%)?', 'gi'),
    new RegExp(/(?:营收|营业总收入|营业收入|归母净利(?:润)?|扣非净利(?:润)?|净利润|自由现金流|经营现金流|总市值|市值|成交额)[^\d+＋\-−–－负\n]{0,10}[+＋\-−–－负]?\d+(?:\.\d+)?[ \t]*(?:万亿|亿|万)/.source + AMOUNT_SUFFIX, 'gi'),
    /(?:毛利率|净利率|营业利润率|ROE|ROA|ROIC|资产负债率|股息率|分红率|同比(?:增长|增速|下滑|下降)?|环比(?:增长|增速|下滑|下降)?|增速|涨幅|跌幅)[^\d+＋\-−–－负\n]{0,8}[+＋\-−–－负]?\d+(?:\.\d+)?\s*%/gi,
    /(?<![A-Za-z])(?:PB|PS|EV\/EBITDA)[^\d+＋\-−–－负/\n]{0,6}[+＋\-−–－负]?\d+(?:\.\d+)?\s*(?:倍|x|X)/gi,
    /(?:股价|支撑位?|压力位?|止损位?|跌破|站上)[^\d/\n]{0,6}\d+(?:\.\d+)?\s*(?:元|港元|美元)/g,
  ];

  const occurrences = [];
  const forecastClaims = [];
  const marketClaims = [];
  const financialClaims = [];

  const scanCategory = (patterns, category, bucket) => {
    for (const f of fieldsToScan) {
      if (!f.text) continue;
      for (const pat of patterns) {
        const re = new RegExp(pat.source, pat.global ? pat.flags : pat.flags + 'g');
        let m;
        while ((m = re.exec(f.normalized)) !== null) {
          const raw = f.text.slice(m.index, m.index + m[0].length);
          const cleaned = raw.trim();
          if (!cleaned) continue;
          const start = m.index;
          const end = m.index + raw.length;
          const forecast = isForecast(f, m);
          const target = forecast ? forecastClaims : occurrences;
          if (!target.some((occ) => occ.field === f.key && start < occ.matchEnd && occ.matchIndex < end)) {
            target.push({
              field: f.key,
              fieldLabel: f.label,
              category,
              metricId: amountMetricId(m[0]),
              matchIndex: start,
              matchEnd: end,
              snippet: raw,
            });
          }
          if (!forecast && !bucket.includes(cleaned)) bucket.push(cleaned);
        }
      }
    }
  };

  scanCategory(marketPatterns, 'market', marketClaims);
  scanCategory(financialPatterns, 'financial', financialClaims);
  const claims = [...new Set([...marketClaims, ...financialClaims])];
  return {
    hasMarketClaims: marketClaims.length > 0,
    hasFinancialClaims: financialClaims.length > 0,
    hasNumericClaims: claims.length > 0,
    marketClaims,
    financialClaims,
    claims,
    occurrences,
    forecastClaims,
  };
}

function nowOffsetISO() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// ============================================================================
// 1. 交易所重点监管 / 严重异动名单管理（卡片 174）
// ============================================================================

function loadRegulatoryWatchlist() {
  try {
    if (fs.existsSync(REGULATORY_PATH)) {
      const raw = JSON.parse(fs.readFileSync(REGULATORY_PATH, 'utf8'));
      if (Array.isArray(raw.items)) return { items: raw.items, updatedAt: raw.updatedAt || null };
    }
  } catch {
    // fallback
  }
  return { items: [], updatedAt: null };
}

function saveRegulatoryWatchlist(items) {
  const clean = (Array.isArray(items) ? items : [])
    .filter((x) => x && (String(x.code || '').trim() || String(x.name || '').trim()))
    .map((x, idx) => ({
      id: String(x.id || `reg-${Date.now()}-${idx}`),
      code: String(x.code || '').trim().toUpperCase(),
      name: String(x.name || '').trim(),
      reason: String(x.reason || '交易所重点监控/严重异动红线（卡片174）').trim(),
      level: ['ban', 'monitor', 'warning'].includes(x.level) ? x.level : 'ban',
      startDate: String(x.startDate || '').trim(),
      endDate: String(x.endDate || '').trim(),
      active: x.active !== false,
    }));
  const payload = { updatedAt: nowOffsetISO(), items: clean };
  atomicWriteFileSync(REGULATORY_PATH, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

function checkRegulatoryRedline(code, name, observation = {}) {
  const { replay, cutoff } = resolvePacketReplayCutoff(observation);
  const { items, updatedAt } = loadRegulatoryWatchlist();
  const today = todayCnDate(observation?.now || new Date());
  const cNorm = String(code || '').replace(/\.(SH|SZ|BJ|US|HK)$/i, '').trim().toUpperCase();
  const nNorm = String(name || '').trim();
  const hits = items.filter((item) => {
    if (item.active === false) return false;
    if (replay) {
      const start = parseIntelCutoff(item.startDate);
      const end = item.endDate ? parseIntelCutoff(item.endDate) : null;
      if (!cutoff || !start || start.day > cutoff.day || (item.endDate && (!end || end.day < cutoff.day))) return false;
      if (!visibleByCutoff(cutoff, item.firstVisibleAt, item.updatedAt || updatedAt)) return false;
    } else if (item.endDate && item.endDate < today) return false;
    const ic = String(item.code || '').replace(/\.(SH|SZ|BJ|US|HK)$/i, '').trim().toUpperCase();
    if (cNorm && ic && cNorm === ic) return true;
    if (nNorm && item.name && (nNorm.includes(item.name) || item.name.includes(nNorm))) return true;
    return false;
  });
  return {
    hit: hits.length > 0,
    hits,
    summary: hits.length
      ? `⚠ 命中交易所重点监管/严重异动红线（卡片174）：${hits.map((h) => `${h.name || h.code}[${h.level === 'ban' ? '禁追买' : '严监控'}：${h.reason}]`).join('；')}`
      : replay
      ? '截至回放截点无可核实的监管命中，历史名单覆盖待核'
      : '未命中本地重点监管异动红线',
  };
}

// ============================================================================
// 2. 全标签 / 跨市场关联链完整性核查
// ============================================================================

function buildFullTagCrossCheck(researchPacket, replayOptions = {}) {
  if (!researchPacket || !researchPacket.target) {
    return {
      tags: [],
      draggingSignals: [],
      regulatory: { hit: false, hits: [], summary: '未提供标的' },
      overseasDivergence: null,
      promptBlock: '',
    };
  }
  const target = researchPacket.target;
  const { replay, asOfDate } = resolvePacketReplayCutoff(replayOptions, researchPacket);
  const reg = checkRegulatoryRedline(target.code, target.name, { replayActive: replay, asOfDate });
  const concepts = Array.isArray(researchPacket.concepts) ? researchPacket.concepts.slice(0, 10) : [];
  const benchmarks = Array.isArray(researchPacket.crossMarketBenchmarks) ? researchPacket.crossMarketBenchmarks : [];
  const snap = researchPacket.snapshot || null;

  const draggingSignals = [];
  if (reg.hit) draggingSignals.push(reg.summary);

  const usBench = benchmarks.filter((b) => b.marketKind === 'US' && Number.isFinite(Number(b.pct)));
  const cnBench = benchmarks.filter((b) => b.marketKind === 'CN' && Number.isFinite(Number(b.pct)));
  const sox = benchmarks.find((b) => /SOX|费城半导体/i.test(`${b.name} ${b.code}`));
  const ndx = benchmarks.find((b) => /NDX|纳斯达克/i.test(`${b.name} ${b.code}`));

  if (sox && Number(sox.pct) <= -2.0) draggingSignals.push(`海外半导体风向标费城半导体(SOX)走弱 ${Number(sox.pct).toFixed(2)}%，警惕映射拖累（卡片159/192）`);
  if (ndx && Number(ndx.pct) <= -1.5) draggingSignals.push(`纳斯达克指数走弱 ${Number(ndx.pct).toFixed(2)}%，成长估值承压`);
  if (snap && Number.isFinite(Number(snap.ma5BiasPct)) && Number(snap.ma5BiasPct) >= 8) {
    draggingSignals.push(`现价 MA5 乖离率达 +${Number(snap.ma5BiasPct).toFixed(2)}%（超框架增订④ 8%红线，严禁追高）`);
  }
  if (snap && Number.isFinite(Number(snap.peTtm)) && Number(snap.peTtm) < 0) {
    draggingSignals.push(`PE(TTM) 为负值（${snap.peTtm}），当前处于亏损态，估值无盈利安全垫`);
  }
  if (Array.isArray(researchPacket.shareholders?.upcomingLockups) && researchPacket.shareholders.upcomingLockups.length > 0) {
    const soon = researchPacket.shareholders.upcomingLockups[0];
    draggingSignals.push(`存在限售股解禁压力：${soon.date || ''} ${soon.ratioPct ? `占比 ${soon.ratioPct}%` : ''}`);
  }

  let overseasDivergence = null;
  if (snap && Number.isFinite(Number(snap.pct)) && usBench.length > 0 && cnBench.length > 0) {
    const usAvg = usBench.reduce((s, b) => s + Number(b.pct), 0) / usBench.length;
    const cnAvg = cnBench.reduce((s, b) => s + Number(b.pct), 0) / cnBench.length;
    overseasDivergence = {
      usAvgPct: Number(usAvg.toFixed(2)),
      cnAvgPct: Number(cnAvg.toFixed(2)),
      stockPct: Number(Number(snap.pct).toFixed(2)),
      spreadVsUs: Number((Number(snap.pct) - usAvg).toFixed(2)),
    };
  }

  const lines = [
    `【全标签与风险拖累核查（防片面叙事纪律——AI 必须在空头论断/交易结构中逐一正面回应以下风险点，禁止隐瞒）】`,
    `- 监管异动红线（卡片174）：${reg.summary}`,
    `- 标的关联全部题材/概念标签（共 ${concepts.length} 个）：${concepts.length ? concepts.join('、') : '未披露'}`,
    `- 跨市场基准快照：${benchmarks.slice(0, 6).map((b) => `${b.name} ${b.pct != null ? (Number(b.pct) >= 0 ? '+' : '') + Number(b.pct).toFixed(2) + '%' : '-'}`).join('｜') || '无'}`,
    `- 机械识别的硬风险/拖后腿信号（共 ${draggingSignals.length} 项）：${draggingSignals.length ? draggingSignals.join('；') : '当前未检测到显著机械红线'}`,
  ];

  return { tags: concepts, draggingSignals, regulatory: reg, overseasDivergence, promptBlock: lines.join('\n') };
}

// ============================================================================
// 3. 每日复盘 AI 产出数值对账门禁
// ============================================================================

function findMetricMatches(text, patterns) {
  const results = [];
  if (!text) return results;
  for (const pat of patterns) {
    const re = new RegExp(pat.source, pat.flags.includes('g') ? pat.flags : pat.flags + 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      const val = Number(m[1]);
      if (Number.isFinite(val)) results.push({ fullMatch: m[0], rawNumStr: m[1], value: val, index: m.index });
    }
  }
  return results;
}

const DAILY_RECONCILE_FIELDS = [
  { key: 'marketFacts', label: '三、指数与盘面事实' },
  { key: 'intradayStructure', label: '四、日内结构' },
  { key: 'macroNotes', label: '二、隔夜美股与宏观' },
  { key: 'scoreReason', label: '评分拆解' },
];

function reconcileDailyReviewDraft(form, packet, opts = {}) {
  const items = [];
  if (!form || !packet) return { checkedCount: 0, driftCount: 0, passCount: 0, items };

  const authAmtYi = Number(packet.marketSummary?.twoMarketAmtYi);
  if (Number.isFinite(authAmtYi) && authAmtYi > 0) {
    let foundAny = false;
    for (const f of DAILY_RECONCILE_FIELDS) {
      const text = String(form[f.key] || '');
      const mWan = findMetricMatches(text, [/(?:两市(?:成交(?:额)?|合计成交)|全市场成交(?:额)?)[^。\n，,；;]{0,16}?(\d+\.\d{1,3})\s*万亿/]);
      for (const hit of mWan) {
        foundAny = true;
        const aiYi = hit.value * 10000;
        const diffYi = Math.abs(aiYi - authAmtYi);
        const isDrift = diffYi > Math.max(150, authAmtYi * 0.015);
        const authWanStr = (authAmtYi / 10000).toFixed(2);
        items.push({
          id: `rc-amt-wan-${f.key}-${hit.index}`,
          field: f.key,
          fieldLabel: f.label,
          metricLabel: '两市总成交额',
          aiValue: `${hit.value}万亿`,
          authValue: `${authWanStr}万亿（${authAmtYi.toFixed(0)}亿）`,
          diffText: isDrift ? `偏差 ${diffYi.toFixed(0)} 亿元` : '核对一致',
          status: isDrift ? 'drift' : 'pass',
          severity: isDrift ? 'high' : 'ok',
          snippet: hit.fullMatch,
          replacement: hit.fullMatch.replace(hit.rawNumStr, authWanStr),
          autoFixable: isDrift,
        });
      }
      const mYi = findMetricMatches(text, [/(?:两市(?:成交(?:额)?|合计成交)|全市场成交(?:额)?)[^。\n，,；;]{0,16}?(\d{4,5}(?:\.\d+)?)\s*亿/]);
      for (const hit of mYi) {
        foundAny = true;
        const diffYi = Math.abs(hit.value - authAmtYi);
        const isDrift = diffYi > Math.max(150, authAmtYi * 0.015);
        const authStr = authAmtYi.toFixed(0);
        items.push({
          id: `rc-amt-yi-${f.key}-${hit.index}`,
          field: f.key,
          fieldLabel: f.label,
          metricLabel: '两市总成交额(亿)',
          aiValue: `${hit.value}亿`,
          authValue: `${authStr}亿`,
          diffText: isDrift ? `偏差 ${diffYi.toFixed(0)} 亿元` : '核对一致',
          status: isDrift ? 'drift' : 'pass',
          severity: isDrift ? 'high' : 'ok',
          snippet: hit.fullMatch,
          replacement: hit.fullMatch.replace(hit.rawNumStr, authStr),
          autoFixable: isDrift,
        });
      }
    }
    if (!foundAny) {
      items.push({
        id: 'rc-amt-missing',
        field: 'marketFacts',
        fieldLabel: '三、指数与盘面事实',
        metricLabel: '两市总成交额',
        aiValue: '正文未显式提及',
        authValue: `${authAmtYi.toFixed(0)}亿 (${(authAmtYi / 10000).toFixed(2)}万亿)`,
        diffText: '建议补写权威两市成交额',
        status: 'info',
        severity: 'low',
        snippet: '',
        replacement: '',
        autoFixable: false,
      });
    }
  }

  const indices = Array.isArray(packet.indices) ? packet.indices : [];
  for (const idx of indices) {
    const authPct = Number(idx.dailyAuth?.pct ?? idx.intraday?.closePct);
    if (!Number.isFinite(authPct)) continue;
    const aliases = [idx.name];
    if (idx.name === '上证指数') aliases.push('沪指', '上证');
    if (idx.name === '深证成指') aliases.push('深成指');
    if (idx.name === '创业板指') aliases.push('创业板', '创指');
    if (idx.name === '科创50') aliases.push('科创50指');
    if (idx.name === '中证1000') aliases.push('中证1000指');

    const re = new RegExp(`(?:${aliases.map(escapeRegExp).join('|')})(?:指数)?[^。\n；;，,]{0,16}?([+-]?\\d+(?:\\.\\d+)?)%`, 'g');
    for (const f of DAILY_RECONCILE_FIELDS) {
      const text = String(form[f.key] || '');
      let m;
      while ((m = re.exec(text)) !== null) {
        let parsedVal = Number(m[1]);
        const prefixText = m[0].slice(0, m[0].lastIndexOf(m[1]));
        if (parsedVal > 0 && !m[1].startsWith('+') && /(?:跌|下挫|回落|收绿|走低)/.test(prefixText)) parsedVal = -parsedVal;
        const diff = Math.abs(parsedVal - authPct);
        const isDrift = diff > 0.12;
        const authSign = authPct >= 0 ? `+${authPct.toFixed(2)}` : authPct.toFixed(2);
        const signedReplace = m[1].startsWith('+') || m[1].startsWith('-') ? authSign : Math.abs(authPct).toFixed(2);
        items.push({
          id: `rc-idx-${idx.code}-${f.key}-${m.index}`,
          field: f.key,
          fieldLabel: f.label,
          metricLabel: `${idx.name}涨跌幅`,
          aiValue: `${parsedVal >= 0 ? '+' : ''}${parsedVal.toFixed(2)}%`,
          authValue: `${authSign}%`,
          diffText: isDrift ? `偏差 ${diff.toFixed(2)} 个百分点` : '核对一致',
          status: isDrift ? 'drift' : 'pass',
          severity: isDrift ? (diff >= 0.5 ? 'high' : 'medium') : 'ok',
          snippet: m[0],
          replacement: m[0].replace(`${m[1]}%`, `${signedReplace}%`),
          autoFixable: isDrift && (Math.sign(parsedVal) === Math.sign(authPct) || m[1].startsWith('+') || m[1].startsWith('-')),
        });
        break;
      }
    }
  }

  const pools = packet.limitPools;
  if (pools && pools.ok) {
    const checkInt = (metricLabel, authVal, regex, tol = 2, unit = '只') => {
      if (!Number.isFinite(Number(authVal))) return;
      const text = String(form.marketFacts || '');
      const m = withIndicesFlag(regex).exec(text);
      if (!m) return;
      const aiVal = Number(m[1]);
      const diff = Math.abs(aiVal - Number(authVal));
      const isDrift = diff > tol;
      const built = buildCapturedReplacement(m, 1, String(authVal), regex, Number(authVal));
      items.push({
        id: `rc-pool-${metricLabel}`,
        field: 'marketFacts',
        fieldLabel: '三、指数与盘面事实',
        metricLabel,
        aiValue: `${aiVal}${unit}`,
        authValue: `${authVal}${unit}`,
        diffText: isDrift ? `偏差 ${diff.toFixed(1)}${unit}` : '核对一致',
        status: isDrift ? 'drift' : 'pass',
        severity: isDrift ? 'medium' : 'ok',
        snippet: m[0],
        replacement: built ? built.replacement : '',
        autoFixable: Boolean(isDrift && built),
      });
    };
    checkInt('涨停家数', pools.ztCount, /涨停(?:家数|数)?[^\d\n]{0,6}(\d{1,3})\s*(?:只|家)/, 2, '只');
    checkInt('跌停家数', pools.dtCount, /跌停(?:家数|数)?[^\d\n]{0,6}(\d{1,3})\s*(?:只|家)/, 2, '只');
    checkInt('炸板率', pools.burstRatePct, /炸板率[^\d\n]{0,6}(\d+(?:\.\d+)?)%/, 1.5, '%');
  }

  const redRate = Number(packet.marketSummary?.breadth?.redRatePct);
  if (Number.isFinite(redRate)) {
    const text = String(form.marketFacts || '');
    const redRe = /红盘率[^\d\n]{0,6}(\d+(?:\.\d+)?)%/;
    const m = withIndicesFlag(redRe).exec(text);
    if (m) {
      const aiVal = Number(m[1]);
      const diff = Math.abs(aiVal - redRate);
      const isDrift = diff > 1.2;
      const built = buildCapturedReplacement(m, 1, String(redRate), redRe, redRate);
      items.push({
        id: 'rc-red-rate',
        field: 'marketFacts',
        fieldLabel: '三、指数与盘面事实',
        metricLabel: '全市场红盘率',
        aiValue: `${aiVal}%`,
        authValue: `${redRate}%`,
        diffText: isDrift ? `偏差 ${diff.toFixed(1)} 个百分点` : '核对一致',
        status: isDrift ? 'drift' : 'pass',
        severity: isDrift ? 'medium' : 'ok',
        snippet: m[0],
        replacement: built ? built.replacement : '',
        autoFixable: Boolean(isDrift && built),
      });
    }
  }

  const sidecarArg = opts?.structuredSidecar || form?.structuredSidecar || null;
  let sidecarAudit = null;
  if (opts?.includeSidecarGates !== false) {
    sidecarAudit = auditDailyReviewSidecar(form, packet, sidecarArg, opts);
    if (sidecarAudit.items.length > 0) {
      items.push(...sidecarAudit.items);
    }
  }

  return {
    checkedCount: items.length,
    driftCount: items.filter((i) => i.status === 'drift').length,
    passCount: items.filter((i) => i.status === 'pass').length,
    items,
    ...(sidecarAudit
      ? {
          warnings: sidecarAudit.warnings,
          sidecarGateViolations: sidecarAudit.violationCount,
          intradaySampleViolations: sidecarAudit.intradayGate.violationCount,
          anchorIsolationViolations: sidecarAudit.anchorGate.violationCount,
          complianceViolations: sidecarAudit.complianceGate.violationCount,
          sidecarAudit,
        }
      : {}),
  };
}

// ============================================================================
// 3.5 日度复盘 Sidecar v2.0 三大硬门禁（1m 分时防后视镜 / 观察锚隔离 / 去荐股化红线）
// ============================================================================

const SIDEBAR_HARD_VETO_RISK_RE =
  /减持|问询函|关注函|监管函|警示函|立案调查|行政处罚|退市风险|业绩预亏|业绩下修|业绩变脸|商誉减值|终止重组|重大诉讼|澄清公告|风险提示公告|异动风险|收入占比极小|营收占比不足|未产生收入|尚无实质订单/;

const COMPLIANCE_DIRECTIVE_PATTERNS = Object.freeze([
  {
    rule: 'buy_sell_directive',
    label: '违规买卖指令/荐股措辞',
    regex:
      /(?:立即|马上|立刻|果断|大胆|明日(?:开盘)?|开盘(?:直接)?|盘中(?:直接)?|逢低|积极|强烈|务必|抓紧|直接|建议|推荐|闭眼|无脑|一键)[ \t]*(?:买入|买进|建仓|加仓|重仓|满仓|抄底|上车|杀入|卖出|清仓|跟单)/g,
  },
  {
    rule: 'buy_sell_directive',
    label: '违规满仓/荐股评级指令词',
    regex:
      /(?:满仓干|重仓干|全仓干|一把梭|梭哈|无脑买|闭眼买|强烈买入|买入评级|增持评级|强烈推荐|推荐买入|建议买入|建议买进|建议加仓|建议抄底|立即买入|马上买入|立刻买入|果断买入|逢低买入|直接买入|明日买入|开盘买入|满仓杀入|全仓买入|重仓买入|跟单指令|荐股名单|干就完了|挂单买入|市价买入|竞价买入|水下买入|低吸买入|分批买入|直接上车|满仓介入|重仓介入)/g,
  },
  {
    rule: 'target_price_prediction',
    label: '违规目标价预测表述',
    regex:
      /(?:(?:第一|第二|短期|中期)?目标价(?:位|格)?[ \t]*(?:[:：=为是约达至到]|看至|上看)?[ \t]*[¥￥]?\d+(?:\.\d+)?[ \t]*(?:元|块|港元|美元)?|(?:看高至|上看至|目标看至|目标位看至)[ \t]*[¥￥]?\d+(?:\.\d+)?[ \t]*(?:元|块|港元|美元)?)/g,
  },
]);

const COMPLIANCE_NEGATION_RE =
  /(?:严禁|禁止|不得|绝不|切忌|杜绝|避免|不要|切勿|勿|不构成|并非|不是|拦截|屏蔽|不可|不建议|不推荐|无|非|禁用|警惕|拒绝)[ \t“"『「《]*$/;

function normalizeCnCode6(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const m = s.match(/(?:^|[^0-9])(\d{6})(?:$|[^0-9])/);
  return m ? m[1] : '';
}

function normalizeCnStockNameKey(raw) {
  return String(raw || '')
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/^[\*＊]?ST/i, 'ST')
    .replace(/[\s·\-_()（）【】\[\]]+/g, '');
}

function parseHhMmToMinutes(raw) {
  const m = String(raw || '').trim().match(/\b([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?\b/);
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  return { hhmm: `${m[1]}:${m[2]}`, totalMinutes: hh * 60 + mm };
}

function isFormalAShareMinute(totalMinutes) {
  if (!Number.isFinite(totalMinutes)) return false;
  return (totalMinutes >= 9 * 60 + 30 && totalMinutes <= 11 * 60 + 30) || (totalMinutes >= 13 * 60 && totalMinutes <= 15 * 60);
}

function collectReal1mUniverseFromPacket(packet) {
  const byCode = new Map();
  const byName = new Map();
  const allEntries = [];
  if (!packet || typeof packet !== 'object') {
    return { byCode, byName, allEntries };
  }

  const registerEntry = (rawItem, sourcePool) => {
    if (!rawItem || typeof rawItem !== 'object') return;
    const intra = rawItem.intraday && typeof rawItem.intraday === 'object' ? rawItem.intraday : null;
    const rawBars =
      (Array.isArray(intra?.bars) && intra.bars) ||
      (Array.isArray(intra?.minutes) && intra.minutes) ||
      (Array.isArray(intra?.points) && intra.points) ||
      (Array.isArray(rawItem.bars) && rawItem.bars) ||
      (Array.isArray(rawItem.minuteBars) && rawItem.minuteBars) ||
      [];
    const rawSpark = Array.isArray(intra?.sparkline) ? intra.sparkline : [];
    const barCount = Number(intra?.barCount ?? rawBars.length ?? 0);
    const available = Boolean(intra?.available === true || rawBars.length > 0);
    if (!available) return;

    const explicitBarTimes = new Set();
    for (const b of rawBars) {
      const tRaw = typeof b === 'string' ? b : b?.t ?? b?.time ?? b?.hhmm ?? b?.datetime ?? '';
      const parsed = parseHhMmToMinutes(tRaw);
      if (parsed) explicitBarTimes.add(parsed.hhmm);
    }

    const sparklineTimes = new Set();
    const sparklineMinutes = new Set();
    for (const pt of rawSpark) {
      const tRaw = typeof pt === 'string' ? pt : pt?.t ?? pt?.time ?? '';
      const parsed = parseHhMmToMinutes(tRaw);
      if (parsed) {
        sparklineTimes.add(parsed.hhmm);
        sparklineMinutes.add(parsed.totalMinutes);
      }
    }
    const sortedSparkMins = [...sparklineMinutes].sort((a, b) => a - b);
    const isStep2Sparkline =
      sortedSparkMins.length >= 2 &&
      (sortedSparkMins.some((m, idx) => idx > 0 && m - sortedSparkMins[idx - 1] === 2) ||
        (Number.isFinite(barCount) && barCount > sortedSparkMins.length));

    const anchorTimes = new Set();
    const pushAnchor = (val) => {
      const parsed = parseHhMmToMinutes(val);
      if (parsed) anchorTimes.add(parsed.hhmm);
    };
    pushAnchor(intra?.dayHigh?.time);
    pushAnchor(intra?.dayLow?.time);
    pushAnchor(intra?.amSession?.high?.time);
    pushAnchor(intra?.amSession?.low?.time);
    pushAnchor(intra?.pmEarlyHigh?.time);
    pushAnchor(intra?.maxUp10m?.fromTime);
    pushAnchor(intra?.maxUp10m?.toTime);
    pushAnchor(intra?.maxDown10m?.fromTime);
    pushAnchor(intra?.maxDown10m?.toTime);
    if (intra?.segments && typeof intra.segments === 'object') {
      for (const seg of Object.values(intra.segments)) {
        pushAnchor(seg?.startTime);
        pushAnchor(seg?.endTime);
      }
    }

    const code = normalizeCnCode6(rawItem.code || rawItem.secid || rawItem.fullCode || '');
    const nameKey = normalizeCnStockNameKey(rawItem.name || '');
    const hasFull1mSession = explicitBarTimes.size === 0 && Number.isFinite(barCount) && barCount >= 240;
    const entry = {
      code,
      nameKey,
      name: String(rawItem.name || rawItem.code || '').trim(),
      sourcePool,
      barCount,
      explicitBarTimes,
      sparklineTimes,
      sparklineMinutes,
      isStep2Sparkline,
      anchorTimes,
      hasFull1mSession,
    };
    allEntries.push(entry);
    if (code && !byCode.has(code)) byCode.set(code, entry);
    if (nameKey && !byName.has(nameKey)) byName.set(nameKey, entry);
  };

  for (const [poolName, arr] of [
    ['watchStocks', packet.watchStocks],
    ['dynamicCoreStocks', packet.dynamicCoreStocks],
    ['coreStocks', packet.coreStocks],
    ['indices', packet.indices],
  ]) {
    if (Array.isArray(arr)) {
      for (const item of arr) registerEntry(item, poolName);
    }
  }

  for (const mapObj of [packet.intradaySeriesByCode, packet.minuteBarsByCode]) {
    if (mapObj && typeof mapObj === 'object' && !Array.isArray(mapObj)) {
      for (const [k, v] of Object.entries(mapObj)) {
        const bars = Array.isArray(v) ? v : Array.isArray(v?.bars) ? v.bars : [];
        if (bars.length > 0) {
          registerEntry(
            {
              code: k,
              name: v?.name || k,
              intraday: { available: true, barCount: bars.length, bars },
            },
            'minuteBarsByCode'
          );
        }
      }
    }
  }

  return { byCode, byName, allEntries };
}

function verifyMinuteInReal1mEntry(entry, rawTime) {
  const parsed = parseHhMmToMinutes(rawTime);
  if (!parsed) {
    return { ok: false, normalizedTime: '', totalMinutes: null, reason: `时间戳「${rawTime || '空'}」不是合法的 HH:MM 分钟格式` };
  }
  const { hhmm, totalMinutes } = parsed;
  if (entry.explicitBarTimes.size > 0) {
    if (entry.explicitBarTimes.has(hhmm) || entry.anchorTimes.has(hhmm)) {
      return { ok: true, normalizedTime: hhmm, totalMinutes, matchKind: 'exact_1m_bar' };
    }
    return {
      ok: false,
      normalizedTime: hhmm,
      totalMinutes,
      reason: `时刻 ${hhmm} 不存在于 ${entry.name}(${entry.code || '-'}) 的真实 1m 分时序列中`,
    };
  }
  if (entry.hasFull1mSession) {
    if (isFormalAShareMinute(totalMinutes) || entry.sparklineTimes.has(hhmm) || entry.anchorTimes.has(hhmm)) {
      return { ok: true, normalizedTime: hhmm, totalMinutes, matchKind: 'full_241_session_1m' };
    }
    return {
      ok: false,
      normalizedTime: hhmm,
      totalMinutes,
      reason: `时刻 ${hhmm} 超出 A 股正式交易 1m 分时窗口（09:30-11:30 / 13:00-15:00）`,
    };
  }
  if (entry.sparklineTimes.has(hhmm) || entry.anchorTimes.has(hhmm)) {
    return { ok: true, normalizedTime: hhmm, totalMinutes, matchKind: 'partial_1m_anchor' };
  }
  // Step-2 downsampled sparkline when barCount < 240: allow ±1 minute tolerance against adjacent real sparkline bars
  if (
    entry.isStep2Sparkline &&
    entry.sparklineMinutes &&
    isFormalAShareMinute(totalMinutes) &&
    (entry.sparklineMinutes.has(totalMinutes - 1) || entry.sparklineMinutes.has(totalMinutes + 1))
  ) {
    return { ok: true, normalizedTime: hhmm, totalMinutes, matchKind: 'step2_sparkline_adjacent_1m' };
  }
  return {
    ok: false,
    normalizedTime: hhmm,
    totalMinutes,
    reason: `时刻 ${hhmm} 未在 ${entry.name}(${entry.code || '-'}) 已采集的 1m 分时记录中找到`,
  };
}

/**
 * 硬门禁 ①：校验 intradaySamples（可执行条件样本 & T+1 最佳不交易样本）引用的标的与 HH:MM 必须存在于 packet 真实 1m 分时，
 * 且执行防后视镜时间单调性检验。
 */
function auditIntradaySamplesGrounding(intradaySamples, packet, opts = {}) {
  const items = [];
  const warnings = [];
  const sampleResults = [];
  if (!intradaySamples || typeof intradaySamples !== 'object') {
    return { ok: true, checkedCount: 0, violationCount: 0, items, warnings, sampleResults };
  }

  const universe = collectReal1mUniverseFromPacket(packet);
  const samplesToCheck = [];
  if (Array.isArray(intradaySamples.executable)) {
    intradaySamples.executable.forEach((s, idx) => {
      if (s && typeof s === 'object') {
        samplesToCheck.push({ kind: 'executable', index: idx, field: `intradaySamples.executable[${idx}]`, label: `盘中可执行条件样本#${idx + 1}`, sample: s });
      }
    });
  }
  if (Array.isArray(intradaySamples.bestNoTrade)) {
    intradaySamples.bestNoTrade.forEach((nt, idx) => {
      if (nt && typeof nt === 'object') {
        samplesToCheck.push({
          kind: 'bestNoTrade',
          index: idx,
          field: `intradaySamples.bestNoTrade[${idx}]`,
          label: `T+1 最佳不交易样本#${idx + 1}`,
          sample: nt,
        });
      }
    });
  } else if (intradaySamples.bestNoTrade && typeof intradaySamples.bestNoTrade === 'object') {
    samplesToCheck.push({
      kind: 'bestNoTrade',
      index: 0,
      field: 'intradaySamples.bestNoTrade',
      label: 'T+1 最佳不交易样本',
      sample: intradaySamples.bestNoTrade,
    });
  }

  for (const row of samplesToCheck) {
    const s = row.sample;
    const rawCode = normalizeCnCode6(s.code || s.stockCode || s.symbol || '');
    const rawName = String(s.stockName || s.name || s.stock || '').trim();
    const nameKey = normalizeCnStockNameKey(rawName);
    const rawTime = String(s.triggerTime || s.time || s.hhmm || '').trim();

    const matchedEntry = (rawCode && universe.byCode.get(rawCode)) || (nameKey && universe.byName.get(nameKey)) || null;
    if (!matchedEntry) {
      const targetDesc = rawName ? `${rawName}${rawCode ? `(${rawCode})` : ''}` : rawCode || '未命名标的';
      const reason = `样本引用标的「${targetDesc}」在 packet 真实 1m 分时池（watchStocks/dynamicCoreStocks/indices）中不存在或缺少可用 1m 分时，疑似编造或无分时背书`;
      items.push({
        id: `rc-intraday-missing-stock-${row.kind}-${row.index}`,
        field: row.field,
        fieldLabel: row.label,
        metricLabel: '反后视镜样本 1m 分时归属校验',
        category: 'intraday_sample_gate',
        rule: 'intraday_sample_missing_1m',
        aiValue: `${targetDesc} @ ${rawTime || '未标时刻'}`,
        authValue: `packet 真实 1m 标的共 ${universe.allEntries.length} 只`,
        diffText: reason,
        status: 'drift',
        severity: 'high',
        snippet: `${targetDesc} ${rawTime}`.trim(),
        replacement: '',
        autoFixable: false,
      });
      warnings.push(`[反后视镜门禁·${row.label}] ${reason}`);
      sampleResults.push({ kind: row.kind, index: row.index, grounded: false, reason });
      continue;
    }

    const timeCheck = verifyMinuteInReal1mEntry(matchedEntry, rawTime);
    if (!timeCheck.ok) {
      items.push({
        id: `rc-intraday-invalid-time-${row.kind}-${row.index}`,
        field: row.field,
        fieldLabel: row.label,
        metricLabel: '反后视镜样本 HH:MM 分钟时刻校验',
        category: 'intraday_sample_gate',
        rule: 'intraday_sample_invalid_time',
        aiValue: `${matchedEntry.name}(${matchedEntry.code || '-'}) @ ${rawTime || '空'}`,
        authValue: matchedEntry.hasFull1mSession ? '09:30-11:30 / 13:00-15:00 正式交易 1m' : 'packet 已采集 1m 时刻',
        diffText: timeCheck.reason,
        status: 'drift',
        severity: 'high',
        snippet: rawTime,
        replacement: '',
        autoFixable: false,
      });
      warnings.push(`[反后视镜门禁·${row.label}] ${timeCheck.reason}`);
      sampleResults.push({ kind: row.kind, index: row.index, grounded: false, reason: timeCheck.reason });
      continue;
    }

    // 防后视镜时间单调性检查（覆盖 executable 与 bestNoTrade）：visibleFacts / visibleSignalsBeforeTime / trapReason 中严禁引用晚于 triggerTime 的未来分钟或收盘结果
    let hindsightLeak = null;
    const beforeText = [
      s.visibleFacts,
      s.visibleSignalsBeforeTime,
      row.kind === 'bestNoTrade' ? (s.trapReason || s.whySkip || s.reason || '') : '',
    ]
      .filter(Boolean)
      .join(' ')
      .trim();
    if (beforeText && Number.isFinite(timeCheck.totalMinutes)) {
      for (const tm of beforeText.matchAll(/\b([01]\d|2[0-3]):([0-5]\d)\b/g)) {
        const mins = Number(tm[1]) * 60 + Number(tm[2]);
        if (mins > timeCheck.totalMinutes && mins <= 15 * 60 + 5) {
          hindsightLeak = `事前可见信号字段引用了晚于触发时刻 ${timeCheck.normalizedTime} 的未来时刻 ${tm[0]}，涉嫌后视镜泄漏`;
          break;
        }
      }
      if (
        !hindsightLeak &&
        timeCheck.totalMinutes < 14 * 60 + 55 &&
        /(?:全天收盘|收盘涨停|收盘跌停|收盘封死|尾盘收于|最终收涨|最终收跌|午后跌停|午后跳水至)/.test(beforeText) &&
        !/(?:不看收盘|尚未收盘|非收盘)/.test(beforeText)
      ) {
        hindsightLeak = `触发时刻 ${timeCheck.normalizedTime} 的事前可见信号引用了盘后/收盘结果，违反无后视镜纪律`;
      }
    }

    if (hindsightLeak) {
      items.push({
        id: `rc-intraday-hindsight-${row.kind}-${row.index}`,
        field: `${row.field}.${s.visibleSignalsBeforeTime ? 'visibleSignalsBeforeTime' : 'visibleFacts'}`,
        fieldLabel: row.label,
        metricLabel: '反后视镜时间单调性校验',
        category: 'intraday_sample_gate',
        rule: 'intraday_sample_hindsight_leak',
        aiValue: `${matchedEntry.name} @ ${timeCheck.normalizedTime}`,
        authValue: `仅限 <= ${timeCheck.normalizedTime} 已可见盘口事实`,
        diffText: hindsightLeak,
        status: 'drift',
        severity: 'high',
        snippet: beforeText.slice(0, 80),
        replacement: '',
        autoFixable: false,
      });
      warnings.push(`[反后视镜门禁·${row.label}] ${hindsightLeak}`);
      sampleResults.push({ kind: row.kind, index: row.index, grounded: false, reason: hindsightLeak });
      continue;
    }

    items.push({
      id: `rc-intraday-pass-${row.kind}-${row.index}`,
      field: row.field,
      fieldLabel: row.label,
      metricLabel: '反后视镜样本 1m 分时校验',
      category: 'intraday_sample_gate',
      rule: 'intraday_sample_grounded',
      aiValue: `${matchedEntry.name}(${matchedEntry.code || '-'}) @ ${timeCheck.normalizedTime}`,
      authValue: `命中 ${matchedEntry.sourcePool} (${timeCheck.matchKind})`,
      diffText: '核对一致',
      status: 'pass',
      severity: 'ok',
      snippet: `${matchedEntry.name} ${timeCheck.normalizedTime}`,
      replacement: '',
      autoFixable: false,
    });
    sampleResults.push({ kind: row.kind, index: row.index, grounded: true, normalizedTime: timeCheck.normalizedTime, matchedCode: matchedEntry.code, matchedName: matchedEntry.name });
  }

  const violationCount = items.filter((i) => i.status === 'drift').length;
  return {
    ok: violationCount === 0,
    checkedCount: samplesToCheck.length,
    violationCount,
    items,
    warnings,
    sampleResults,
  };
}

/**
 * 硬门禁 ②：校验 anchorOnlyStocks（无量一字/减持/问询/澄清/透支高标）绝不漏入 watchCandidates
 */
function auditAnchorIsolation(nextDaySop, packet = null, opts = {}) {
  const items = [];
  const warnings = [];
  const leakedStocks = [];
  const anchorByCode = new Map();
  const anchorByName = new Map();

  const registerAnchorOnly = (raw, defaultReason) => {
    if (!raw) return;
    const obj = typeof raw === 'string' ? { name: raw } : raw;
    const code = normalizeCnCode6(obj.code || obj.stockCode || obj.secid || '');
    const name = String(obj.name || obj.stockName || '').trim();
    const nameKey = normalizeCnStockNameKey(name);
    const reasonFromArr = Array.isArray(obj.isolationReasonTexts) ? obj.isolationReasonTexts.filter(Boolean).join('；') : '';
    const reason = String(obj.reason || obj.isolationReason || reasonFromArr || defaultReason || '定价观察锚隔离（不可入候选席位）').trim();
    const entry = { code, name: name || code, nameKey, reason };
    if (code && !anchorByCode.has(code)) anchorByCode.set(code, entry);
    if (nameKey && !anchorByName.has(nameKey)) anchorByName.set(nameKey, entry);
  };

  if (Array.isArray(nextDaySop?.anchorOnlyStocks)) {
    for (const st of nextDaySop.anchorOnlyStocks) registerAnchorOnly(st, 'anchorOnlyStocks 显式隔离');
  }

  const roleSummaries = [opts?.reviewRoleSummary, packet?.reviewRoleSummary].filter(Boolean);
  for (const rs of roleSummaries) {
    if (Array.isArray(rs.anchorOnlyStocks)) {
      for (const st of rs.anchorOnlyStocks) registerAnchorOnly(st, 'review-role-engine 判定 anchor_only');
    }
    for (const list of [rs.roles, rs.stocks, rs.nodes, rs.roleSwimlane?.nodes]) {
      if (!Array.isArray(list)) continue;
      for (const st of list) {
        if (st && (st.seatIsolation === 'anchor_only' || st.isAnchorOnly === true)) {
          registerAnchorOnly(st, st.isolationReason || '五级角色状态机强制隔离为定价观察锚');
        }
      }
    }
  }

  if (Array.isArray(packet?.dynamicCoreStocks)) {
    for (const st of packet.dynamicCoreStocks) {
      if (st && (st.seatIsolation === 'anchor_only' || st.isAnchorOnly === true)) {
        registerAnchorOnly(st, st.isolationReason || '动态核心池标记为仅作定价观察锚');
      }
    }
  }

  // 确定性兜底：从 packet.limitPools 自动识别无量一字板（09:25 封死、0 炸板、极低换手）与风险公告标
  const lp = packet?.limitPools;
  if (lp && lp.ok) {
    const poolStocks = [
      ...(Array.isArray(lp.boardLadder) ? lp.boardLadder.flatMap((b) => (Array.isArray(b?.stocks) ? b.stocks : [])) : []),
      ...(Array.isArray(lp.topLeaders) ? lp.topLeaders : []),
      ...(Array.isArray(lp.ztStocks) ? lp.ztStocks : []),
    ];
    for (const s of poolStocks) {
      if (!s || typeof s !== 'object') continue;
      const isOneWord =
        /^(?:一字板?|无量一字)$/.test(String(s.boardStyle || '').trim()) ||
        (/^09:25/.test(String(s.firstSealTime || '')) &&
          Number(s.openCount ?? 0) === 0 &&
          (s.turnoverPct == null || Number(s.turnoverPct) < 3.0));
      if (isOneWord) {
        registerAnchorOnly(s, `全天无量一字板（${s.boardStyle || '09:25封死'}，换手${s.turnoverPct ?? '极低'}%），无实际换手通道`);
      }
      const riskText = [
        ...(Array.isArray(s.riskFlags) ? s.riskFlags : []),
        ...(Array.isArray(s.announcements) ? s.announcements.map((a) => `${a?.title || ''} ${a?.category || ''}`) : []),
        s.riskNote || '',
      ].join(' ');
      if (riskText && SIDEBAR_HARD_VETO_RISK_RE.test(riskText)) {
        registerAnchorOnly(s, '命中同日减持/问询/澄清等硬风险红线（HARD_VETO）');
      }
    }
  }

  // 检查催化池/晚间看板挂出的风险公告对冲标的
  const catalystRiskItems = Array.isArray(opts?.catalystPool?.items)
    ? opts.catalystPool.items.filter((it) => it && (it.hardVetoRisk || it.isRiskNotice))
    : [];
  const riskSources = [
    ...(Array.isArray(packet?.catalystPoolSummary?.riskAnnouncements) ? packet.catalystPoolSummary.riskAnnouncements : []),
    ...(Array.isArray(opts?.catalystPool?.riskAnnouncements) ? opts.catalystPool.riskAnnouncements : []),
    ...catalystRiskItems,
    ...(Array.isArray(packet?.eveningBoardSummary?.riskHedges) ? packet.eveningBoardSummary.riskHedges : []),
  ];
  for (const r of riskSources) {
    if (!r || typeof r !== 'object') continue;
    const text = `${r.title || ''} ${r.summary || ''} ${r.reason || ''}`;
    if (r.hardVetoRisk || SIDEBAR_HARD_VETO_RISK_RE.test(text)) {
      const stocks =
        Array.isArray(r.stocks) && r.stocks.length > 0
          ? r.stocks
          : [{ code: r.code || r.stockCode, name: r.name || r.stockName }];
      for (const st of stocks) {
        if (!st || (!st.code && !st.name)) continue;
        registerAnchorOnly(
          {
            code: st.code || st.stockCode,
            name: st.name || st.stockName,
            reason: `同日硬风险公告对冲：${String(r.title || r.reason || '减持/问询/澄清').slice(0, 48)}`,
          },
          '同日硬风险公告对冲'
        );
      }
    }
  }

  const watchCandidates = Array.isArray(nextDaySop?.watchCandidates) ? nextDaySop.watchCandidates : [];
  watchCandidates.forEach((cand, idx) => {
    if (!cand || typeof cand !== 'object') return;
    const code = normalizeCnCode6(cand.code || cand.stockCode || '');
    const name = String(cand.name || cand.stockName || '').trim();
    const nameKey = normalizeCnStockNameKey(name);
    const hit = (code && anchorByCode.get(code)) || (nameKey && anchorByName.get(nameKey)) || null;
    if (hit) {
      const label = name ? `${name}${code ? `(${code})` : ''}` : code || `候选#${idx + 1}`;
      const reason = `观察锚隔离违规：标的「${label}」已被划定为 anchor_only（${hit.reason}），严禁混入可观察候选席位 watchCandidates`;
      leakedStocks.push({ index: idx, code: code || hit.code, name: name || hit.name, reason: hit.reason });
      items.push({
        id: `rc-anchor-iso-leak-${code || nameKey || idx}`,
        field: `nextDaySop.watchCandidates[${idx}]`,
        fieldLabel: '十、重点观察候选席位',
        metricLabel: '看 A 做 B 席位物理隔离红线',
        category: 'anchor_isolation_gate',
        rule: 'anchor_only_leaked_to_watch_candidates',
        aiValue: `${label}（误入 watchCandidates）`,
        authValue: `仅作定价观察锚 anchorOnlyStocks（${hit.reason}）`,
        diffText: reason,
        status: 'drift',
        severity: 'high',
        snippet: label,
        replacement: '',
        autoFixable: false,
      });
      warnings.push(`[观察锚隔离门禁] ${reason}`);
    }
  });

  return {
    ok: leakedStocks.length === 0,
    checkedCount: watchCandidates.length,
    violationCount: leakedStocks.length,
    items,
    warnings,
    leakedStocks,
    anchorOnlyCount: Math.max(anchorByCode.size, anchorByName.size),
  };
}

/**
 * 硬门禁 ③：去荐股化合规红线（拦截“立即买入/满仓干/目标价XX元/建议买入”等指令词并输出清晰 warning）
 */
function auditComplianceNoRecommendation(formOrObj = null, structuredSidecar = null, opts = {}) {
  const items = [];
  const warnings = [];
  const violations = [];
  const seenKeys = new Set();

  const scanText = (fieldKey, fieldLabel, text) => {
    const raw = String(text || '').trim();
    if (!raw) return;
    const clauses = raw.split(/[，,。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean);
    for (const clause of clauses) {
      for (const def of COMPLIANCE_DIRECTIVE_PATTERNS) {
        const re = new RegExp(def.regex.source, def.regex.flags);
        let m;
        while ((m = re.exec(clause)) !== null) {
          const hitText = m[0].trim();
          const before = clause.slice(Math.max(0, m.index - 16), m.index).trimEnd();
          if (COMPLIANCE_NEGATION_RE.test(before)) continue;
          const dedupKey = `${fieldKey}|${def.rule}|${hitText}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);
          const reason = `命中去荐股化合规红线（${def.label}：「${hitText}」），须改写为客观观察价区、共振确认条件或失效防守边界`;
          violations.push({ field: fieldKey, fieldLabel, rule: def.rule, label: def.label, snippet: hitText, clause: clause.slice(0, 120), reason });
          items.push({
            id: `rc-compliance-${def.rule}-${fieldKey}-${items.length}`,
            field: fieldKey,
            fieldLabel,
            metricLabel: `合规去荐股化红线：${def.label}`,
            category: 'compliance_no_recommendation',
            rule: def.rule,
            aiValue: hitText,
            authValue: '仅允许客观观察价区/共振条件/排除清单/失效防守锚，严禁买卖指令与目标价预测',
            diffText: reason,
            status: 'drift',
            severity: 'high',
            snippet: hitText,
            replacement: '',
            autoFixable: false,
          });
          warnings.push(`[去荐股化合规门禁·${fieldLabel}] ${reason}`);
        }
      }
    }
  };

  if (formOrObj && typeof formOrObj === 'object') {
    const formFields = [
      ['headline', '标题'],
      ['dualLineSplit', '五、双线拆分'],
      ['behavioralReview', '九、行为金融检视'],
      ['applicationError', '八、应用错误评估'],
      ['scoreReason', '十、评分依据'],
      ['marketState', '十、市场状态'],
      ['nextAnchors', '十、次日跟踪锚'],
    ];
    for (const [key, label] of formFields) {
      if (typeof formOrObj[key] === 'string') scanText(key, label, formOrObj[key]);
    }
    if (Array.isArray(formOrObj.contradictionResponses)) {
      formOrObj.contradictionResponses.forEach((cr, idx) => {
        if (!cr || typeof cr !== 'object') return;
        scanText(`contradictionResponses[${idx}].actionImpact`, `矛盾反证影响#${idx + 1}`, cr.actionImpact);
      });
    }
  }

  const sc = structuredSidecar || formOrObj?.structuredSidecar || null;
  if (sc && typeof sc === 'object') {
    const sop = sc.nextDaySop;
    if (sop && typeof sop === 'object') {
      if (Array.isArray(sop.timeline)) {
        sop.timeline.forEach((step, idx) => {
          if (!step || typeof step !== 'object') return;
          const checksStr = Array.isArray(step.checks) ? step.checks.join('；') : '';
          scanText(
            `nextDaySop.timeline[${idx}]`,
            `十、开盘SOP时间轴#${idx + 1}`,
            [step.title, step.focus, step.check, checksStr, step.signal, step.action, step.detail, step.triggerCondition, step.observationAction, step.abortCondition]
              .filter(Boolean)
              .join('；')
          );
        });
      }
      if (Array.isArray(sop.exposureGrid)) {
        sop.exposureGrid.forEach((row, idx) => {
          if (!row || typeof row !== 'object') return;
          scanText(
            `nextDaySop.exposureGrid[${idx}]`,
            `十、条件仓位栅格#${idx + 1}`,
            [row.condition, row.scenario, row.range, row.band, row.positionRange, row.note, row.marketCondition, row.existingPositionPolicy, row.newProbePolicy]
              .filter(Boolean)
              .join('；')
          );
        });
      }
      if (Array.isArray(sop.watchCandidates)) {
        sop.watchCandidates.forEach((c, idx) => {
          if (!c || typeof c !== 'object') return;
          const label = `十、观察候选卡[${c.name || c.code || idx + 1}]`;
          scanText(
            `nextDaySop.watchCandidates[${idx}]`,
            label,
            [
              c.resonanceLock,
              c.observeZone,
              c.observationZone,
              c.existingDefense,
              c.defenseAnchor,
              c.newTrialErrorStop,
              c.nextDayErrorAnchor,
              c.atrGuard,
              c.existingDefenseAnchor,
              c.tPlusOneFirstWindowAbort,
              c.excludeCondition,
              c.note,
              c.summary,
            ]
              .filter(Boolean)
              .join('；')
          );
        });
      }
      if (Array.isArray(sop.anchorOnlyStocks)) {
        sop.anchorOnlyStocks.forEach((a, idx) => {
          if (!a || typeof a !== 'object') return;
          scanText(`nextDaySop.anchorOnlyStocks[${idx}]`, `十、观察锚隔离[${a.name || a.code || idx + 1}]`, [a.reason, a.warning, a.notice].filter(Boolean).join('；'));
        });
      }
      if (typeof sop.summary === 'string') {
        scanText('nextDaySop.summary', '十、SOP摘要', sop.summary);
      }
    }
    if (Array.isArray(sc.focusDuels)) {
      sc.focusDuels.forEach((d, idx) => {
        if (!d || typeof d !== 'object') return;
        scanText(`focusDuels[${idx}]`, `五、焦点PK#${idx + 1}`, [d.verdict, d.reevalTrigger].filter(Boolean).join('；'));
      });
    }
    if (sc.intradaySamples && typeof sc.intradaySamples === 'object') {
      if (Array.isArray(sc.intradaySamples.executable)) {
        sc.intradaySamples.executable.forEach((s, idx) => {
          if (!s || typeof s !== 'object') return;
          scanText(
            `intradaySamples.executable[${idx}]`,
            `盘中可执行样本#${idx + 1}`,
            [s.trigger, s.triggerCondition, s.conditionRule, s.observationZone, s.invalidationLine, s.rationale].filter(Boolean).join('；')
          );
        });
      }
      if (sc.intradaySamples.bestNoTrade) {
        const bn = sc.intradaySamples.bestNoTrade;
        scanText(
          'intradaySamples.bestNoTrade',
          '最佳不交易样本',
          [bn.avoidRule, bn.reason, bn.lesson, bn.tPlus1Constraint, bn.tPlusOneConstraint, bn.tPlusOneTrap, bn.trapReason].filter(Boolean).join('；')
        );
      }
    }
    if (sc.decisionCoords?.actionBoundary) {
      const ab = sc.decisionCoords.actionBoundary;
      scanText(
        'decisionCoords.actionBoundary',
        '决策坐标·观察边界',
        [ab.exposureGridSummary, ab.exposureSummary, ab.existingPositionDefense, ab.existingDefense, ab.newObservationGuard, ab.newTrialLine, ab.note, ab.summary, ab.existingPositionRule, ab.newProbeRule]
          .filter(Boolean)
          .join('；')
      );
    }
  }

  return {
    ok: violations.length === 0,
    violationCount: violations.length,
    violations,
    items,
    warnings,
  };
}

/**
 * 聚合执行日度复盘 Sidecar v2.0 三大硬门禁
 */
function auditDailyReviewSidecar(form, packet, structuredSidecar = null, opts = {}) {
  const sc = structuredSidecar || form?.structuredSidecar || null;
  const intradayGate = auditIntradaySamplesGrounding(sc?.intradaySamples || form?.intradaySamples || null, packet, opts);
  const anchorGate = auditAnchorIsolation(sc?.nextDaySop || form?.nextDaySop || null, packet, opts);
  const complianceGate = auditComplianceNoRecommendation(form, sc, opts);

  const items = [...intradayGate.items, ...anchorGate.items, ...complianceGate.items];
  const warnings = [...intradayGate.warnings, ...anchorGate.warnings, ...complianceGate.warnings];
  const violationCount = intradayGate.violationCount + anchorGate.violationCount + complianceGate.violationCount;

  return {
    ok: violationCount === 0,
    violationCount,
    items,
    warnings,
    intradayGate,
    anchorGate,
    complianceGate,
    leakedAnchorStocks: anchorGate.leakedStocks,
    complianceViolations: complianceGate.violations,
  };
}

// ============================================================================
// 4. 标的身份核对 + 截点与核心财务/行情对账
// ============================================================================

const ROW_DISCLOSURE_DATE_FIELDS = Object.freeze([
  'noticeDate', 'notice_date', 'filingDate', 'filing_date', 'disclosedAt', 'disclosed_at',
  'announceDate', 'announce_date', 'firstVisibleAt', 'first_visible_at', 'publishedAt', 'publishDate', 'publish_date', 'publishTime',
]);

const MARKET_ALIASES = Object.freeze({
  TWSE: 'TW', TWO: 'TW', TPEX: 'TW', KRX: 'KR', KOSPI: 'KR', KOSDAQ: 'KR', KS: 'KR',
  EPA: 'FR', EURONEXT: 'FR', 'EURONEXT PARIS': 'FR', PA: 'FR', LSE: 'UK', 'LSE-IOB': 'UK', L: 'UK',
  TSE: 'JP', TYO: 'JP', JPX: 'JP', T: 'JP', XETRA: 'DE', XETR: 'DE', ETR: 'DE', FRA: 'DE',
  HKEX: 'HK', SEHK: 'HK', SSE: 'SH', SHSE: 'SH', SZSE: 'SZ', BSE: 'BJ',
});
const US_MARKET_TOKENS = new Set(['US', 'NASDAQ', 'NYSE', 'AMEX', 'O', 'N', 'A']);
const BARE_TICKER_STOPWORDS = new Set(['ETF', 'TBD', 'TODO', 'FIXME', 'CN', 'HK', 'US', 'SH', 'SZ', 'BJ', 'PE', 'PB', 'PS', 'ROE', 'ROA', 'ROIC', 'TTM', 'GAAP', 'MA']);

function inferCnMarketFromCode(code) {
  const s = String(code || '').trim();
  if (s.startsWith('4') || s.startsWith('8') || s.startsWith('92')) return 'BJ';
  if (/^(?:5[01268]|[69])/.test(s)) return 'SH';
  return 'SZ';
}

function normalizeMarketTag(rawMarket, rawMarketKind, code = '') {
  const raw = String(rawMarket || rawMarketKind || '').trim().toUpperCase();
  const m = MARKET_ALIASES[raw] || raw;
  if (['SH', 'SZ', 'BJ'].includes(m)) return { marketKind: 'CN', market: m };
  if (m === 'CN') return { marketKind: 'CN', market: /^\d{6}$/.test(code) ? inferCnMarketFromCode(code) : '' };
  if (US_MARKET_TOKENS.has(m)) return { marketKind: 'US', market: 'US' };
  return { marketKind: ['HK', 'TW', 'KR', 'FR', 'UK', 'JP', 'DE'].includes(m) ? m : String(rawMarketKind || '').toUpperCase(), market: m };
}

const SHARE_CLASS = /\b(?:class|series)[ \t-]+[a-z0-9]+\b|\b(?:ADR|ADS|GDR)\b|[ABH][ \t]*股|普通股|优先股/gi;

function shareClassesConflict(a, b) {
  const tags = (name) => [...new Set((String(name || '').match(SHARE_CLASS) || []).map((t) => t.toUpperCase().replace(/[\s-]+/g, '')))].sort().join('/');
  const left = tags(a);
  const right = tags(b);
  return Boolean(left && right && left !== right);
}

function cleanTargetDisplayName(raw, matchedToken = '') {
  let s = String(raw || '').trim();
  let removedToken = false;
  s = s.replace(/[（(]([^（）()]*)[）)]/g, (_, inner) => {
    const token = inner.trim();
    if (matchedToken && token.toUpperCase() === matchedToken.toUpperCase()) {
      removedToken = true;
      return ' ';
    }
    const isListing = /^(?:[A-Z]{1,6}(?:[.-][A-Z])?|\d{5,6}|[A-Z0-9.-]+\.(?:SH|SZ|BJ|HK|US|NASDAQ|NYSE|AMEX|O|N|A|TW|KS|PA|L|T|DE))$/.test(token);
    return isListing && !token.match(SHARE_CLASS) ? ' ' : ' ' + token + ' ';
  });
  if (matchedToken && !removedToken) {
    const escaped = matchedToken.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp('(?<![A-Za-z0-9])' + escaped + '(?![A-Za-z0-9])', 'ig'), ' ');
  }
  return s.trim();
}

function parseTargetIdentity(raw) {
  const text = String(raw || '').normalize('NFKC').trim();
  if (!text) return { raw: '', code: '', market: '', marketKind: '', marketExplicit: false, name: '' };

  const suffixed = /(?:^|[^A-Za-z0-9])([A-Za-z0-9][A-Za-z0-9-]{0,9}(?:\.[A-Za-z])?)\.(SH|SZ|BJ|HK|US|NASDAQ|NYSE|AMEX|O|N|A|TW|KS|PA|L|T|DE)(?![A-Za-z0-9])/i.exec(text);
  if (suffixed) {
    const rawCode = suffixed[1].toUpperCase();
    const suffix = suffixed[2].toUpperCase();
    const { marketKind, market } = normalizeMarketTag(suffix, '', rawCode);
    const code = marketKind === 'HK' && /^\d{1,5}$/.test(rawCode) ? rawCode.padStart(5, '0') : rawCode;
    return { raw: text, code, market, marketKind, marketExplicit: true, name: cleanTargetDisplayName(text, `${suffixed[1]}.${suffixed[2]}`) };
  }

  const cnPref = /(?:^|[^A-Za-z0-9])(?:(SH|SZ|BJ)\.?|([01])\.)(\d{6})(?![A-Za-z0-9])/i.exec(text);
  if (cnPref) {
    const code = cnPref[3];
    const market = cnPref[1] ? cnPref[1].toUpperCase() : cnPref[2] === '1' ? 'SH' : (code.startsWith('4') || code.startsWith('8') || code.startsWith('92') ? 'BJ' : 'SZ');
    return { raw: text, code, market, marketKind: 'CN', marketExplicit: true, name: cleanTargetDisplayName(text, cnPref[0].replace(/^[^A-Za-z0-9]/, '')) };
  }

  const hkPref = /(?:^|[^A-Za-z0-9])(?:HK\.?|116\.)(\d{1,5})(?![A-Za-z0-9])/i.exec(text);
  if (hkPref) {
    return { raw: text, code: hkPref[1].padStart(5, '0'), market: 'HK', marketKind: 'HK', marketExplicit: true, name: cleanTargetDisplayName(text, hkPref[0].replace(/^[^A-Za-z0-9]/, '')) };
  }

  const usSecid = /(?:^|[^A-Za-z0-9])10[567]\.([A-Za-z][A-Za-z0-9-]{0,9}(?:\.[A-Za-z])?)(?![A-Za-z0-9])/i.exec(text);
  if (usSecid) {
    return { raw: text, code: usSecid[1].toUpperCase(), market: 'US', marketKind: 'US', marketExplicit: true, name: cleanTargetDisplayName(text, usSecid[0].replace(/^[^A-Za-z0-9]/, '')) };
  }

  const intlSecid = /^(178|177|186|155|156|176|185)\.([A-Z0-9-]+)$/i.exec(text);
  if (intlSecid) {
    const market = { 178: 'TW', 177: 'KR', 186: 'FR', 155: 'UK', 156: 'UK', 176: 'JP', 185: 'DE' }[intlSecid[1]];
    return { raw: text, code: intlSecid[2].toUpperCase(), market, marketKind: market, marketExplicit: true, name: '' };
  }

  const bareCn = /(?:^|[^A-Za-z0-9])(\d{6})(?![A-Za-z0-9])/.exec(text);
  if (bareCn) {
    const code = bareCn[1];
    return { raw: text, code, market: inferCnMarketFromCode(code), marketKind: 'CN', marketExplicit: false, name: cleanTargetDisplayName(text, code) };
  }

  const bareHk = /(?:^|[^A-Za-z0-9])(\d{5})(?![A-Za-z0-9])/.exec(text);
  if (bareHk) {
    return { raw: text, code: bareHk[1], market: 'HK', marketKind: 'HK', marketExplicit: false, name: cleanTargetDisplayName(text, bareHk[1]) };
  }

  const parenTicker = Array.from(text.matchAll(/[（(]\s*([A-Za-z][A-Za-z0-9-]{0,5}(?:\.[A-Za-z])?)\s*[）)]/g))
    .find((m) => !m[1].match(SHARE_CLASS) && !BARE_TICKER_STOPWORDS.has(m[1].toUpperCase()));
  const bareTicker = !parenTicker ? /^([A-Za-z]{1,6}(?:[.-][A-Za-z])?)$/.exec(text) : null;
  const tickerToken = (parenTicker?.[1] || bareTicker?.[1] || '').toUpperCase();
  if (tickerToken && !BARE_TICKER_STOPWORDS.has(tickerToken)) {
    return { raw: text, code: tickerToken, market: 'US', marketKind: 'US', marketExplicit: false, name: cleanTargetDisplayName(text, tickerToken) };
  }

  return { raw: text, code: '', market: '', marketKind: '', marketExplicit: false, name: cleanTargetDisplayName(text) };
}

function embeddedListings(displayName) {
  return Array.from(String(displayName || '').normalize('NFKC').matchAll(/\([^()]*\)/g), (m) => parseTargetIdentity(m[0])).filter((id) => id.code);
}

function normalizeTargetCodeForCompare(code, marketKind) {
  const upper = String(code || '').trim().toUpperCase();
  if (!upper) return '';
  if (marketKind === 'HK' && /^\d{1,5}$/.test(upper)) return upper.padStart(5, '0');
  if (marketKind === 'US') return upper.replace(/-/g, '.');
  return upper;
}

function identitiesConflict(a, b) {
  if (!a || !b) return false;
  if (a.code && b.code) {
    const ka = a.marketKind || b.marketKind;
    const kb = b.marketKind || a.marketKind;
    if (normalizeTargetCodeForCompare(a.code, ka) !== normalizeTargetCodeForCompare(b.code, kb)) return true;
  }
  if (a.marketKind && b.marketKind && a.marketKind !== b.marketKind) return true;
  if (a.market && b.market && a.market !== b.market) return true;
  return false;
}

function targetNamesCompatible(nameA, nameB) {
  if (shareClassesConflict(nameA, nameB)) return false;
  const core = (name) => {
    let s = String(name || '').normalize('NFKC').replace(SHARE_CLASS, '').toUpperCase();
    const tail = /(?:股份有限公司|有限责任公司|有限公司|股份|\b(?:INCORPORATED|INC|CORPORATION|CORP|LIMITED|LTD|PLC|COMPANY|CO|N\.?V|S\.?E|A\.?G|S\.?A))?[\p{P}\s]*$/u;
    let previous;
    do {
      previous = s;
      s = s.replace(tail, '');
    } while (s !== previous);
    return s.replace(/[\p{P}\s]/gu, '');
  };
  const a = core(nameA);
  return Boolean(a && a === core(nameB));
}

function parseStructuredIdentityBlock(block) {
  if (!block || typeof block !== 'object') return { code: '', market: '', marketKind: '', name: '', label: '', sources: [] };
  const sources = [];
  if (block.secuCode) {
    const p = parseTargetIdentity(block.secuCode);
    if (p.code || p.market || p.marketKind) sources.push({ source: 'secuCode', raw: String(block.secuCode), ...p });
  }
  if (block.secid) {
    const p = parseTargetIdentity(block.secid);
    if (p.code || p.market || p.marketKind) sources.push({ source: 'secid', raw: String(block.secid), ...p });
  }
  if (block.code) {
    const p = parseTargetIdentity(block.code);
    const rawCode = String(block.code).trim().toUpperCase();
    const explicitSibling = sources.find((s) => s.marketExplicit && s.code);
    const explicitNorm = normalizeMarketTag(block.market, block.marketKind, explicitSibling ? '' : p.code || rawCode);
    const marketKind = p.marketExplicit ? p.marketKind : explicitNorm.marketKind || explicitSibling?.marketKind || p.marketKind;
    const market = p.marketExplicit ? p.market : explicitNorm.market || explicitSibling?.market || p.market;
    const code = p.code || rawCode;
    sources.push({
      source: 'code',
      raw: String(block.code),
      code: marketKind === 'HK' && /^\d{1,5}$/.test(code) ? code.padStart(5, '0') : code,
      market,
      marketKind,
      marketExplicit: Boolean(block.market || block.marketKind || p.marketExplicit),
    });
  }
  const displayName = String(block.name || '').normalize('NFKC').trim();
  const nameId = parseTargetIdentity(displayName);
  if (nameId.code && (nameId.name || nameId.marketExplicit || /^\d+$/.test(nameId.code) || /^\(/.test(displayName))) {
    sources.push({ source: 'name', ...nameId });
  }
  for (const listing of embeddedListings(displayName)) {
    if (listing.code !== nameId.code || listing.market !== nameId.market) sources.push({ source: 'name', ...listing });
  }
  for (const field of ['market', 'marketKind']) {
    if (!block[field]) continue;
    const venue = normalizeMarketTag(block[field], '');
    if (field === 'marketKind' && !venue.marketKind) {
      venue.marketKind = venue.market;
      venue.market = '';
    }
    sources.push({ source: field, raw: String(block[field]), ...venue, marketExplicit: true });
  }
  const primary = sources.find((s) => s.code) || sources[0] || { code: '', market: '', marketKind: '' };
  const explicitMarketSrc = sources.find((s) => s.marketExplicit && s.market) || primary;
  const explicitKindSrc = sources.find((s) => s.marketExplicit && s.marketKind) || primary;
  const marketKind = explicitKindSrc.marketKind || primary.marketKind || '';
  const market = explicitMarketSrc.market || primary.market || '';
  const code = marketKind === 'HK' && /^\d{1,5}$/.test(primary.code || '') ? primary.code.padStart(5, '0') : (primary.code || '');
  const name = nameId.code && sources.some((s) => s.source === 'name') ? nameId.name : cleanTargetDisplayName(displayName);
  const label = block.secuCode || (code && market ? `${code}.${market}` : code) || name || '';
  return { code, market, marketKind, name, label, sources };
}

function extractPacketTargetIdentity(packet) {
  const t = packet?.target && typeof packet.target === 'object' ? packet.target : {};
  const snap = packet?.snapshot && typeof packet.snapshot === 'object' && packet.snapshot.ok !== false ? packet.snapshot : null;
  const targetBlock = parseStructuredIdentityBlock(t);
  const snapBlock = parseStructuredIdentityBlock(snap);

  let internalConflict = null;
  const checkSourceList = [
    ...targetBlock.sources.map((s) => ({ ...s, section: 'target' })),
    ...snapBlock.sources.map((s) => ({ ...s, section: 'snapshot' })),
  ];
  for (let i = 0; i < checkSourceList.length && !internalConflict; i++) {
    for (let j = i + 1; j < checkSourceList.length; j++) {
      const a = checkSourceList[i];
      const b = checkSourceList[j];
      if (identitiesConflict(a, b)) {
        internalConflict = {
          left: `${a.section}.${a.source}=${a.raw || a.code || a.market}`,
          right: `${b.section}.${b.source}=${b.raw || b.code || b.market}`,
          reason: `证据包内部标的身份冲突（${a.section}.${a.source}=${a.raw || a.code || a.market} 与 ${b.section}.${b.source}=${b.raw || b.code || b.market} 不一致），禁止混拼（EVIDENCE_TARGET_MISMATCH）`,
        };
        break;
      }
    }
  }

  if (!internalConflict && targetBlock.name && snapBlock.name && !targetNamesCompatible(targetBlock.name, snapBlock.name)) {
    internalConflict = {
      left: 'target.name=' + targetBlock.name,
      right: 'snapshot.name=' + snapBlock.name,
      reason: `证据包标的名称（${targetBlock.name}）与快照名称（${snapBlock.name}）冲突（EVIDENCE_TARGET_MISMATCH）`,
    };
  }
  if (!internalConflict && (targetBlock.code || targetBlock.name) && (snapBlock.code || snapBlock.name) && !(targetBlock.code && snapBlock.code) && !(targetBlock.name && snapBlock.name)) {
    internalConflict = {
      left: targetBlock.label,
      right: snapBlock.label,
      reason: (snapBlock.name ? '快照仅提供名称且包头缺少可比对标的名称' : '包头仅提供名称且快照缺少可比对标的名称') + '（EVIDENCE_TARGET_MISMATCH）',
    };
  }

  const code = targetBlock.code || snapBlock.code || '';
  const marketKind = targetBlock.marketKind || snapBlock.marketKind || '';
  const market = targetBlock.market || snapBlock.market || '';
  const name = snapBlock.name.match(SHARE_CLASS) && !targetBlock.name.match(SHARE_CLASS) ? snapBlock.name : targetBlock.name || snapBlock.name;
  const label = targetBlock.label || snapBlock.label || (code && market ? `${code}.${market}` : code) || name || '';
  return { code, market, marketKind, name, label, internalConflict };
}

function checkEvidenceTargetMatch(form, packet, opts = {}) {
  if (!packet || typeof packet !== 'object') return { ok: true, checked: false, mismatch: false };
  const packetId = extractPacketTargetIdentity(packet);
  if (packetId.internalConflict) {
    return {
      ok: false,
      checked: true,
      mismatch: true,
      code: 'EVIDENCE_TARGET_MISMATCH',
      draftTarget: null,
      evidenceTarget: packetId,
      reason: packetId.internalConflict.reason,
    };
  }
  if (!packetId.code && !packetId.name) {
    if ((opts.numericClaims || detectNumericClaimsInJudgmentDraft(form)).hasNumericClaims) {
      return {
        ok: false,
        checked: true,
        mismatch: true,
        code: 'EVIDENCE_TARGET_MISMATCH',
        evidenceTarget: packetId,
        reason: '数值声明缺少可绑定的证据标的代码或名称（EVIDENCE_TARGET_MISMATCH）',
      };
    }
    return { ok: true, checked: false, mismatch: false, evidenceTarget: packetId };
  }
  const rawTargets = [String(form?.target || '').trim(), String(form?.stockCode || opts?.stockCode || '').trim()].filter(Boolean);
  if (!rawTargets.length) return { ok: true, checked: false, mismatch: false, evidenceTarget: packetId };

  for (const rawTarget of rawTargets) {
    const draftId = parseTargetIdentity(rawTarget);
    let matched = false;
    if (draftId.code && packetId.code) {
      matched =
        !identitiesConflict(draftId, packetId) &&
        embeddedListings(rawTarget).every((id) => !identitiesConflict(id, packetId)) &&
        (!draftId.name || !packetId.name || targetNamesCompatible(draftId.name, packetId.name));
    } else if ((!draftId.code || !packetId.code) && draftId.name && packetId.name) {
      matched = targetNamesCompatible(draftId.name, packetId.name);
    }

    if (!matched) {
      const draftLabel = draftId.code && draftId.market ? `${draftId.code}.${draftId.market}` : (draftId.code || rawTarget);
      const evidenceLabel = packetId.label || packetId.code || packetId.name || '未知标的';
      return {
        ok: false,
        checked: true,
        mismatch: true,
        code: 'EVIDENCE_TARGET_MISMATCH',
        draftTarget: draftId,
        evidenceTarget: packetId,
        reason: `草稿标的（${rawTarget}，归一为 ${draftLabel}）与证据包标的（${evidenceLabel}）不一致（EVIDENCE_TARGET_MISMATCH）`,
      };
    }
  }
  return { ok: true, checked: true, mismatch: false, evidenceTarget: packetId };
}

function withIndicesFlag(regex, ensureGlobal = false) {
  let flags = regex.flags;
  if (ensureGlobal && !flags.includes('g')) flags += 'g';
  if (!flags.includes('d')) flags += 'd';
  return new RegExp(regex.source, flags);
}

function buildCapturedReplacement(match, groupKeyOrIndex, authStr, verifyRegex = null, expectedVal = null, metricId = null, snippet = match[0]) {
  const span = typeof groupKeyOrIndex === 'string' ? match.indices?.groups?.[groupKeyOrIndex] : match.indices?.[groupKeyOrIndex];
  if (!span || !Number.isInteger(span[0]) || !Number.isInteger(span[1])) return null;
  const relStart = span[0] - match.index;
  const relEnd = span[1] - match.index;
  if (relStart < 0 || relEnd > match[0].length || relEnd <= relStart) return null;
  const replacement = snippet.slice(0, relStart) + String(authStr) + snippet.slice(relEnd);
  if (verifyRegex) {
    const checkRe = new RegExp(verifyRegex.source, verifyRegex.flags.replace(/[gy]/g, ''));
    const normalized = snippet === match[0] ? replacement : normalizeWidth1to1(replacement);
    const reMatch = checkRe.exec(normalized);
    if (!reMatch || reMatch[0] !== normalized) return null;
    if (metricId && amountMetricId(reMatch[0]) !== metricId) return null;
    const rawNum = typeof groupKeyOrIndex === 'string' ? reMatch.groups?.[groupKeyOrIndex] : reMatch[groupKeyOrIndex];
    const parsedNum = parseSignedNumericText(rawNum);
    if (!Number.isFinite(parsedNum)) return null;
    if (expectedVal != null && Math.abs(parsedNum - Number(expectedVal)) > 0.011) return null;
  }
  return { replacement, valueStart: span[0], valueEnd: span[1] };
}

function evaluateSnapshotCutoff(rawSnap, cutoff) {
  if (!rawSnap || rawSnap.ok === false || !cutoff) return { ok: true, violation: null };
  const rawDate = rawSnap.tradeDate ?? rawSnap.date ?? null;
  const parsed = typeof rawDate === 'string' && rawDate.trim() ? parseIntelCutoff(rawDate) : null;
  if (!parsed) {
    return {
      ok: false,
      violation: {
        type: 'snapshot',
        tradeDate: rawDate,
        dataCutoff: cutoff.day,
        reason: `行情证据缺少合法交易日（tradeDate=${rawDate || '空'}），无法按草稿 dataCutoff(${cutoff.day}) 核验`,
      },
    };
  }
  if (parsed.day > cutoff.day || parsed.instant > cutoff.instant) {
    return {
      ok: false,
      violation: {
        type: 'snapshot',
        tradeDate: parsed.day,
        dataCutoff: cutoff.day,
        reason: `行情交易日 ${parsed.day} 晚于草稿 dataCutoff(${cutoff.day})，不得作为有效证据`,
      },
    };
  }
  return { ok: true, violation: null };
}

function evaluateFinancialRowCutoff(row, cutoff, periodKey) {
  if (!row || typeof row !== 'object' || !cutoff) return { ok: true, violation: null };
  const periodLabel = String(
    row.period || row.fiscalYearEnd || row.fiscal_year_end || row.reportDate || row.report_date || row.endDate || row.end_date ||
      (row.fiscalYear ? `FY${row.fiscalYear}` : '') || row.item || row.name || '未标注报期'
  );
  const invalidEnd = periodCutoffViolation(row, cutoff, periodKey);
  if (invalidEnd) {
    const field = ROW_PERIOD_DATE_FIELDS.find((name) => row[name] === invalidEnd) || 'period';
    return {
      ok: false,
      violation: {
        type: 'financial',
        period: periodLabel,
        field,
        date: invalidEnd,
        dataCutoff: cutoff.day,
        reason: `财报(${periodLabel})报告期末 ${invalidEnd} 晚于草稿 dataCutoff(${cutoff.day})或格式非法`,
      },
    };
  }

  const nonEmptyDisclosureEntries = ROW_DISCLOSURE_DATE_FIELDS
    .filter((k) => Object.hasOwn(row, k))
    .map((k) => [k, row[k]])
    .filter(([, v]) => v != null && String(v).trim() !== '');
  if (nonEmptyDisclosureEntries.length > 0) {
    for (const [field, val] of nonEmptyDisclosureEntries) {
      const parsed = parseIntelCutoff(String(val));
      if (!parsed || parsed.day > cutoff.day || parsed.instant > cutoff.instant) {
        return {
          ok: false,
          violation: {
            type: 'financial',
            period: periodLabel,
            field,
            date: val,
            dataCutoff: cutoff.day,
            reason: `财报(${periodLabel})披露日(${field}=${val})晚于草稿 dataCutoff(${cutoff.day})或格式非法`,
          },
        };
      }
    }
    return { ok: true, violation: null };
  }

  return {
    ok: false,
    violation: {
      type: 'financial',
      period: periodLabel,
      date: null,
      dataCutoff: cutoff.day,
      reason: `财报(${periodLabel})缺少可核验披露日，无法按 dataCutoff(${cutoff.day}) 核验`,
    },
  };
}

function normalizeSegmentLabel(s) {
  return String(s || '')
    .replace(/[\s\-_/·（）()]/g, '')
    .replace(/(?:分部|业务|产品|单品|板块|条线|品类|地区|区域|渠道|子公司|事业部)+$/g, '')
    .trim()
    .toLowerCase();
}

const SEGMENT_BOILERPLATE_PREFIX = /^.*?(?:披露|显示|公布|报告|季报|年报|中报|财报|其中|实现|录得|取得|对应|公司|该股|标的|目前|当前|最新|预计|实际|A级|B级|C级|同比|环比|为|是|的)/;
const SEGMENT_SUFFIX_RE = /(分部|业务|产品|单品|板块|条线|品类|机型|品牌|地区|区域|渠道|子公司|事业部)(?:的)?[ \t]*$/;
const SEGMENT_PREFIX_RE = /(?:分部|产品|单品|业务|板块|品类|地区|区域|渠道|事业部|子公司)[ \t]*([A-Za-z0-9\u4e00-\u9fff_-]{1,14})(?:分部|业务|板块|品类|地区|区域|渠道)?(?:的)?[ \t]*$/;
const COMPANY_WIDE_BUSINESS_WORDS = new Set(['公司', '集团', '整体', '合并', '全部', '总', '主营']);

function extractSegmentScope(field, match, segments = []) {
  let prefix = field.normalized.slice(0, match.index);
  for (;;) {
    prefix = prefix.replace(/[:的\s]+$/, '');
    const note = prefix.endsWith(')') ? annotationSpans(prefix).at(-1) : null;
    if (note && note.end === prefix.length) {
      const inner = note.inner.trim();
      const names = segments
        .map((seg) => normalizeWidth1to1(String(seg.item || seg.name || '')).trim())
        .filter((name) => name && inner.toLowerCase().includes(name.toLowerCase()));
      if (names.length || /分部|业务|产品|单品|板块|条线|品类|机型|品牌|地区|区域|渠道|子公司|事业部/.test(inner)) {
        return { isSegment: true, nameHint: names.length === 1 ? names[0] : inner, fullHint: inner };
      }
      prefix = prefix.slice(0, note.start);
      continue;
    }
    const stripped = prefix.replace(trailingPeriod, '');
    if (stripped === prefix) break;
    prefix = stripped;
  }
  const immediatePrefix = prefix.replace(/[：:的 \t]+$/, '').split(/[，,。；;！？!?\n：:、（）()]/).at(-1).trim();
  if (!immediatePrefix) return null;

  const cleanedTail = immediatePrefix.replace(/的[ \t]*$/, '').trim();
  for (const seg of segments) {
    const rawSegName = normalizeWidth1to1(String(seg?.item || seg?.name || '')).trim();
    if (rawSegName.length >= 2 && cleanedTail.endsWith(rawSegName)) {
      return { isSegment: true, nameHint: rawSegName, fullHint: rawSegName };
    }
  }
  const prefMatch = SEGMENT_PREFIX_RE.exec(immediatePrefix);
  if (prefMatch) {
    const full = prefMatch[0].replace(/的[ \t]*$/, '').trim();
    const core = prefMatch[1].trim();
    const stripped = full.replace(/(?:分部|业务|板块|品类|地区|区域|渠道)$/g, '').trim();
    return { isSegment: true, nameHint: stripped || core, altNameHint: core, fullHint: full };
  }
  const suffMatch = SEGMENT_SUFFIX_RE.exec(immediatePrefix);
  if (suffMatch) {
    const qualifier = suffMatch[1];
    const beforeQual = immediatePrefix.slice(0, suffMatch.index).replace(SEGMENT_BOILERPLATE_PREFIX, '').trim();
    if (qualifier === '业务' && COMPANY_WIDE_BUSINESS_WORDS.has(beforeQual)) return null;
    const fullHint = (beforeQual ? `${beforeQual}${qualifier}` : qualifier).trim();
    return { isSegment: true, nameHint: beforeQual || fullHint, fullHint };
  }
  return null;
}

function findMatchingSegments(segScope, segments) {
  if (!segScope || !segments.length) return [];
  const targets = [segScope.nameHint, segScope.altNameHint, segScope.fullHint].map((v) => String(v || '').trim().toLowerCase()).filter(Boolean);
  const normTargets = [segScope.nameHint, segScope.altNameHint, segScope.fullHint].map(normalizeSegmentLabel).filter(Boolean);
  if (!targets.length && !normTargets.length) return [];
  return segments.filter((seg) => {
    const raw = normalizeWidth1to1(String(seg?.item || seg?.name || '')).trim().toLowerCase();
    const norm = normalizeSegmentLabel(raw);
    return (raw || norm) && (targets.includes(raw) || (norm && normTargets.includes(norm)));
  });
}

function reconcileJudgmentDraft(form, researchPacket, replayOptions = {}) {
  const items = [];
  const isMainland = researchPacket?.target?.marketKind === 'CN';
  const unverifiedReasons = {};
  const cutoffViolations = [];
  const excludedPeriodReasons = new Map();

  const { replay, cutoff: replayCutoff } = resolvePacketReplayCutoff(replayOptions || {}, researchPacket, true);
  const rawDraftCutoff = String(replayOptions?.dataCutoff ?? form?.dataCutoff ?? '').trim();
  const draftCutoff = /^\d{4}-\d{2}-\d{2}$/.test(rawDraftCutoff) ? parseIntelCutoff(rawDraftCutoff) : null;
  const invalidReplay = replay && !replayCutoff;
  let effectiveCutoff = null;
  if (invalidReplay) {
    cutoffViolations.push({ type: 'replay', reason: '请求回放截点缺失、非法或冲突，无法核验行情与财报' });
  } else if (draftCutoff && replayCutoff) {
    effectiveCutoff = draftCutoff.instant <= replayCutoff.instant ? draftCutoff : replayCutoff;
  } else {
    effectiveCutoff = draftCutoff || replayCutoff || null;
  }
  const explicitToday = /^\d{4}-\d{2}-\d{2}$/.test(String(replayOptions?.today || '').trim()) ? String(replayOptions.today).trim() : null;

  const conflictingPeriod = Symbol('conflicting fiscal period');
  const nonStandardPeriod = Symbol('non-standard period');
  const fiscalEndMonths = new Set();

  function rowPeriod(row) {
    const years = new Set();
    const kinds = new Set();
    const dates = new Set();
    const fiscalEnds = new Set();
    let hasYearMonthOnly = false;
    for (const label of [row.period, row.periodType, row.period_type]) {
      if (!label) continue;
      let labelOnly = String(label).normalize('NFKC');
      for (const { raw, parsed, isYearMonth } of explicitPeriodDates(labelOnly)) {
        if (!parsed) return conflictingPeriod;
        if (isYearMonth) hasYearMonthOnly = true;
        else dates.add(parsed.day);
        labelOnly = labelOnly.replace(raw, '');
      }
      if (/(?<!\d)(?:\d{1,2}[ \t]*[-~至到][ \t]*)?\d{1,2}[ \t]*月/.test(labelOnly) && !reportPeriods(label).length && !parseYearlessPeriodKind(labelOnly)) {
        hasYearMonthOnly = true;
      }
      for (const year of labelOnly.match(/(?:19|20)\d{2}/g) || []) years.add(year);
      const periods = reportPeriods(label);
      for (const key of periods) kinds.add(key.slice(4));
      if (!periods.length) {
        const kind = parseYearlessPeriodKind(labelOnly);
        if (kind) kinds.add(kind);
      }
    }
    const periodType = [row.periodType, row.period_type].filter(Boolean).join(' ').normalize('NFKC');
    const discrete = /单季|quarter/i.test(periodType);
    const cumulative = cumulativeQualifier.test(periodType);
    if (discrete && (cumulative || kinds.has('H1') || kinds.has('FY'))) return conflictingPeriod;
    if (discrete && kinds.has('9M')) {
      if (!/三季报/.test(row.period) || /前三季|1[ \t]*[-~至到][ \t]*9|9M/i.test([row.period, periodType].join(' '))) return conflictingPeriod;
      kinds.delete('9M');
      kinds.add('Q3');
    }
    if (cumulative && kinds.delete('Q2')) kinds.add('H1');
    if (cumulative && kinds.delete('Q3')) kinds.add('9M');
    if (cumulative && kinds.delete('Q4')) kinds.add('FY');
    for (const year of [row.fiscalYear, row.fiscal_year]) {
      if (year != null && year !== '') years.add(String(year).trim());
    }
    for (const field of ROW_PERIOD_DATE_FIELDS) {
      if (!row[field]) continue;
      const parsed = parseIntelCutoff(String(row[field]));
      if (!parsed) return conflictingPeriod;
      if (field === 'fiscalYearEnd' || field === 'fiscal_year_end') fiscalEnds.add(parsed.day);
      else dates.add(parsed.day);
    }
    for (const date of fiscalEnds) years.add(date.slice(0, 4));
    const reported = [...dates][0];
    const fiscalEnd = [...fiscalEnds][0];
    if (reported && (isMainland || !fiscalEnd || reported === fiscalEnd)) {
      const endMonthDay = !isMainland && !fiscalEnd && fiscalEndMonths.size === 1 ? [...fiscalEndMonths][0] : null;
      const calendarYear = Number(reported.slice(0, 4));
      if (isMainland || fiscalEnd || endMonthDay || !years.size) {
        years.add(String(calendarYear + (endMonthDay && reported.slice(5) > endMonthDay ? 1 : 0)));
      } else if (![...years].every((y) => Number(y) === calendarYear || Number(y) === calendarYear + 1)) {
        return conflictingPeriod;
      }
    }
    if (reported && fiscalEnd) {
      const previousEnd = String(Number(fiscalEnd.slice(0, 4)) - 1) + fiscalEnd.slice(4);
      if (reported <= previousEnd || reported > fiscalEnd) return conflictingPeriod;
    }
    if (dates.size > 1 || fiscalEnds.size > 1 || years.size > 1) return conflictingPeriod;
    if (hasYearMonthOnly) return kinds.size ? conflictingPeriod : nonStandardPeriod;
    if (fiscalEnd && (reported === fiscalEnd || (!reported && !kinds.size))) {
      if (!kinds.has('Q4') && !discrete) kinds.add('FY');
      else kinds.add('Q4');
    } else if (reported && (isMainland || (!kinds.size && !fiscalEnd))) {
      const singleQuarter = discrete || kinds.has('Q2') || kinds.has('Q4');
      const kind = { '03-31': 'Q1', '06-30': singleQuarter ? 'Q2' : 'H1', '09-30': cumulative || kinds.has('9M') ? '9M' : 'Q3', '12-31': singleQuarter ? 'Q4' : 'FY' }[reported.slice(5)];
      if (kind) kinds.add(kind);
    } else if (!reported && !kinds.size && (row.fiscalYear || row.fiscal_year)) {
      kinds.add('FY');
    }
    if (kinds.size > 1) return conflictingPeriod;
    return years.size && kinds.size ? [...years][0] + [...kinds][0] : null;
  }

  const rawSnap = researchPacket?.snapshot && researchPacket.snapshot.ok !== false ? researchPacket.snapshot : null;
  let snap = invalidReplay ? null : rawSnap;
  let snapshotCutoffReason = null;
  if (rawSnap && effectiveCutoff) {
    const snapCheck = evaluateSnapshotCutoff(rawSnap, effectiveCutoff);
    if (!snapCheck.ok) {
      snap = null;
      snapshotCutoffReason = snapCheck.violation.reason;
      cutoffViolations.push(snapCheck.violation);
    }
  }

  const rawFinancials = Array.isArray(researchPacket?.financials) ? researchPacket.financials.filter(Boolean) : [];
  const rawAnnual = Array.isArray(researchPacket?.companyAnnualUnified?.annual5Y) ? researchPacket.companyAnnualUnified.annual5Y.filter(Boolean) : [];
  const rawQuarterly = Array.isArray(researchPacket?.companyAnnualUnified?.quarterlyRecent) ? researchPacket.companyAnnualUnified.quarterlyRecent.filter(Boolean) : [];
  const rawUnified = Array.isArray(researchPacket?.companyAnnualUnified?.rows) ? researchPacket.companyAnnualUnified.rows.filter(Boolean) : [];
  const rawLatestSegs = Array.isArray(researchPacket?.companyAnnualUnified?.latestSegments) ? researchPacket.companyAnnualUnified.latestSegments.filter(Boolean) : [];
  const rawBusinessSegs = Array.isArray(researchPacket?.businessBreakdown) ? researchPacket.businessBreakdown.filter(Boolean) : [];

  if (!isMainland && !invalidReplay) {
    for (const row of [...rawAnnual, ...rawFinancials, ...rawQuarterly, ...rawUnified]) {
      const yearEnd = parseIntelCutoff(row.fiscalYearEnd || row.fiscal_year_end);
      if (yearEnd && rowPeriod(row) !== conflictingPeriod && evaluateFinancialRowCutoff(row, effectiveCutoff).ok) {
        fiscalEndMonths.add(yearEnd.day.slice(5));
      }
    }
  }

  const filterFinRows = (rows, cutoff = effectiveCutoff) => {
    const kept = [];
    if (invalidReplay) return kept;
    for (const row of rows) {
      const pKey = rowPeriod(row);
      const strKey = typeof pKey === 'string' ? pKey : null;
      const chk = evaluateFinancialRowCutoff(row, cutoff, strKey);
      if (chk.ok) {
        if (pKey !== conflictingPeriod && pKey !== nonStandardPeriod) kept.push(row);
      } else {
        cutoffViolations.push(chk.violation);
        if (strKey && !excludedPeriodReasons.has(strKey)) excludedPeriodReasons.set(strKey, chk.violation.reason);
      }
    }
    return kept;
  };

  const financials = filterFinRows(rawFinancials);
  const annual = filterFinRows(rawAnnual);
  const quarterly = filterFinRows(rawQuarterly);
  const unifiedRows = filterFinRows(rawUnified);
  const segmentCutoff = effectiveCutoff || parseIntelCutoff(explicitToday || nowOffsetISO());
  const segments = filterFinRows([...rawBusinessSegs, ...rawLatestSegs], segmentCutoff);
  const financialCutoffReason = cutoffViolations.find((v) => v.type === 'financial')?.reason || null;

  const periodRows = new Map();
  const candidates = [...financials, ...annual, ...quarterly, ...unifiedRows];
  for (const row of candidates) {
    const period = rowPeriod(row);
    if (!period) continue;
    if (!periodRows.has(period)) periodRows.set(period, []);
    periodRows.get(period).push(row);
  }
  const order = { Q1: 1, H1: 2, Q2: 2, Q3: 3, '9M': 3, H2: 4, Q4: 4, FY: 5 };
  function rowPeriodEndDay(row, period) {
    const actual = row.periodEnd || row.period_end || row.reportDate || row.report_date || row.endDate || row.end_date;
    return (
      parseIntelCutoff(actual)?.day ||
      [row.period, row.periodType, row.period_type].flatMap(explicitPeriodDates)[0]?.parsed?.day ||
      parseIntelCutoff(row.fiscalYearEnd || row.fiscal_year_end)?.day ||
      inferPeriodEndDay(period)
    );
  }
  let latestDay = '';
  let latestRank = -1;
  let latestRows = candidates;
  for (const row of candidates) {
    const period = rowPeriod(row);
    const day = rowPeriodEndDay(row, period);
    const rank = period ? order[period.slice(4)] : 0;
    if (!day || day < latestDay || (day === latestDay && rank < latestRank)) continue;
    if (day !== latestDay || rank !== latestRank) latestRows = [];
    latestRows.push(row);
    latestDay = day;
    latestRank = rank;
  }

  function extractMetricFromRow(row, keys, match, prefix, rest) {
    if (match.groups?.amount) {
      const firstAmount = (fields) => fields.map((k) => row[k]).find((v) => v != null && String(v).trim() !== '');
      let yi = firstAmount(keys);
      const raw = firstAmount(NATIVE_AMOUNT_FIELDS[keys[0]]);
      if (yi == null && raw != null) {
        const unit = String(row.unitScale ?? row.unit_scale ?? 1).normalize('NFKC').trim();
        const scale = SCALE_TO_BASE.get(unit) ?? Number(unit);
        yi = (Number(raw) * scale) / 1e8;
        if (!(scale > 0) || !Number.isFinite(yi)) return { amountError: '财报原币金额或金额单位无法换算' };
      }
      const usdB = firstAmount(USD_BILLION_FIELDS[keys[0]]);
      const nativeUsd = yi == null && usdB != null;
      if (yi == null && usdB == null) return { missing: true };
      const evidence = currencyCode(row.currency || researchPacket.currency);
      if (!evidence || statedCurrencies(match, prefix, rest).some((code) => code !== evidence) || (nativeUsd && evidence !== 'USD')) {
        return { currencyError: '声明金额与财报币种无法核对（财报币种 ' + (evidence || '未知') + '）' };
      }
      const val = nativeUsd ? Number(usdB) * 10 : yi;
      return { ok: true, result: { value: val, nativeUsd }, numericValue: Number(val) };
    }
    const found = keys.map((k) => row[k]).find((v) => v != null && String(v).trim() !== '');
    if (found == null) return { missing: true };
    return { ok: true, result: found, numericValue: Number(found) };
  }

  function financialValue(keys, field, match) {
    const before = field.normalized.slice(0, match.index).replace(/(:)[ \t]*\r?\n/g, '$1');
    const prefix = splitOutsideNotes(before, /[。！？；;!?\n]|\.(?=\s|$)/g).at(-1);
    const rest = field.normalized.slice(match.index + match[0].length);
    const key = field.key + ':' + match.index;

    const clauseSeparator = /[，,、]/g;
    const [tail = '', nextClause = ''] = splitOutsideNotes(splitOutsideNotes(rest, /[。！？；;!?\n]/g)[0], clauseSeparator);
    const nonQuoteNextClause = !/(?:现价|当前价|最新价|收盘价|MA5|MA20|PE|PB|市值|股价)/i.test(nextClause) && !NUMERIC_FIN_METRIC.test(nextClause);
    const suffix = tail + ((reportPeriods(nextClause).length || explicitPeriodDates(nextClause).length) && !FINANCIAL_METRIC.test(nextClause) && nonQuoteNextClause ? nextClause : '');
    const localPrefix = splitOutsideNotes(prefix, clauseSeparator).at(-1);
    const hasPriorClaim = NUMERIC_FIN_METRIC.test(prefix) || /(?:现价|当前价|最新价|收盘价|市值|股价)/.test(prefix);
    const localPeriods = reportPeriodMentions(hasPriorClaim ? localPrefix : prefix);
    const trailingPeriods = reportPeriodMentions(suffix);
    const mentions = [...localPeriods, ...reportPeriodMentions(match[0]), ...trailingPeriods];
    if (!mentions.length) mentions.push(...reportPeriodMentions(prefix).slice(-1));

    const stripStandardPeriods = (s) => {
      let out = String(s || '');
      for (const m of reportPeriodMentions(out)) out = out.replace(m.label, ' ');
      return out;
    };
    const nonDisclosureDates = (s) => {
      const clean = stripStandardPeriods(s);
      return explicitPeriodDates(clean).filter((d) => {
        if (d.isYearMonth || !d.parsed) return true;
        const idx = clean.indexOf(d.raw);
        const after = idx >= 0 ? clean.slice(idx + d.raw.length) : '';
        return !/^[ \t]*(?:披露|公告|发布|公布)/.test(after);
      });
    };
    const localDates = [
      ...nonDisclosureDates(hasPriorClaim ? localPrefix : prefix),
      ...nonDisclosureDates(match[0]),
      ...nonDisclosureDates(suffix),
    ];
    if (!mentions.length && !localDates.length) {
      const priorDates = nonDisclosureDates(prefix);
      const priorIsQuoteOnly = /(?:现价|当前价|最新价|收盘价|市值|股价)/.test(prefix) && !NUMERIC_FIN_METRIC.test(prefix);
      const applicablePrior = priorDates.filter((d) => d.isYearMonth || !priorIsQuoteOnly);
      if (applicablePrior.length) localDates.push(applicablePrior.at(-1));
    }
    if (!mentions.length) {
      const bareMonthScope = stripStandardPeriods(localPrefix + ' ' + tail);
      const bareMonth = /(?<!\d)(?:(\d{1,2})[ \t]*月?[ \t]*[-~～\u2013\u2014至到][ \t]*)?(\d{1,2})[ \t]*月(?![ \t]*\d{1,2}[ \t]*[日号])/.exec(bareMonthScope);
      if (bareMonth && !parseYearlessPeriodKind(bareMonth[0])) {
        unverifiedReasons[key] = '声明为单月或非标准月度区间，无法与季报/年报核对';
        return null;
      }
    }
    if (localDates.some((d) => !d.parsed || d.isYearMonth)) {
      unverifiedReasons[key] = '声明为单月或非标准月度区间，无法与标准财报核对';
      return null;
    }
    const explicitDays = [...new Set(localDates.map((d) => d.parsed.day))];
    if (explicitDays.length > 1) {
      unverifiedReasons[key] = '声明日期冲突，无法唯一核验';
      return null;
    }

    const metricParts = localPrefix.split(FINANCIAL_METRIC);
    let beforeMetric = metricParts.at(-1);
    if (metricParts.length > 1) {
      const previousUnit = /[%亿](?:元)?/.exec(beforeMetric);
      if (previousUnit) {
        const following = beforeMetric.slice(previousUnit.index + previousUnit[0].length);
        beforeMetric = following.slice(adjacentNoteEnd(following));
      }
    }
    const qualifierContext = [beforeMetric, match[0], tail.slice(0, adjacentNoteEnd(tail))].join(' ');
    const discrete = /单季|quarter/i.test(qualifierContext);
    const cumulative = cumulativeQualifier.test(qualifierContext);
    if (mentions.length && discrete && cumulative) {
      unverifiedReasons[key] = '同一声明同时指定单季与累计口径';
      return null;
    }
    const bound = new Set(
      mentions.map(({ key: pKey, label }) => {
        const kind = pKey.slice(4);
        if (cumulative) return pKey.slice(0, 4) + ({ Q2: 'H1', Q3: '9M', Q4: 'FY' }[kind] || kind);
        if (discrete && /三季报/.test(label) && kind === '9M') return pKey.slice(0, 4) + 'Q3';
        return pKey;
      })
    );
    if (bound.size > 1 || (trailingPeriods.length && FINANCIAL_METRIC.test(suffix))) {
      unverifiedReasons[key] = '声明报期冲突或与指标的对应关系不清';
      return null;
    }
    const period = [...bound][0];
    if (discrete && period && /(?:H[12]|9M|FY)$/.test(period)) {
      unverifiedReasons[key] = '单季口径与声明报期不一致';
      return null;
    }

    const segScope = extractSegmentScope(field, match, segments);
    if (segScope?.isSegment) {
      const matchedSegs = findMatchingSegments(segScope, segments).filter((row) => !period || rowPeriod(row) === period);
      if (!matchedSegs.length) {
        unverifiedReasons[key] = `证据包分部明细中缺少「${segScope.nameHint || segScope.fullHint}」对应数据，禁止串用公司整体财报指标`;
        return null;
      }
      const extractedSeg = matchedSegs.map((row) => extractMetricFromRow(row, keys, match, prefix, rest));
      const invalidAmount = extractedSeg.find((e) => e.amountError || e.currencyError);
      if (invalidAmount) {
        unverifiedReasons[key] = invalidAmount.amountError || invalidAmount.currencyError;
        return null;
      }
      const validSegVals = extractedSeg.filter((e) => e.ok);
      if (validSegVals.length > 1) {
        const firstNum = validSegVals[0].numericValue;
        if (validSegVals.some((e) => Math.abs(e.numericValue - firstNum) > Math.max(Math.abs(firstNum) * 1e-6, 0.01))) {
          unverifiedReasons[key] = `分部「${segScope.nameHint || segScope.fullHint}」存在多口径冲突，无法唯一核验`;
          return null;
        }
      }
      if (validSegVals.length > 0) return validSegVals[0].result;
      unverifiedReasons[key] = `分部/产品「${segScope.nameHint || segScope.fullHint}」该指标缺失或为空，禁止串用公司整体财报指标`;
      return null;
    }

    let matchingRows = period ? (periodRows.get(period) || []) : latestRows;
    if (
      isMainland &&
      period &&
      !matchingRows.length &&
      mentions.every((m) => /^(?:19|20)\d{2}[ \t]*年?[ \t]*(?:Q3|三季报)$/i.test(m.label)) &&
      !discrete &&
      !cumulative &&
      !/单季|quarter/i.test(suffix) &&
      !cumulativeQualifier.test(suffix)
    ) {
      const alternate = period.endsWith('Q3') ? '9M' : 'Q3';
      const bareTitle = alternate === '9M' ? /^(?:\d{4}[ \t]*年?[ \t]*)?三季报$/ : /^\d{4}[ \t]*年?[ \t]*Q3$/i;
      matchingRows = (periodRows.get(period.slice(0, 4) + alternate) || []).filter(
        (row) => !row.periodType && !row.period_type && bareTitle.test(String(row.period || '').trim())
      );
    }
    if (explicitDays.length === 1) {
      matchingRows = matchingRows.filter((row) => rowPeriodEndDay(row, rowPeriod(row)) === explicitDays[0]);
    }
    if (!matchingRows.length) {
      unverifiedReasons[key] =
        (period && excludedPeriodReasons.get(period)) ||
        (period ? '证据包缺少声明报告期 ' + period + ' 的财报' : financialCutoffReason || '证据包缺少可用财报');
      return null;
    }
    const extracted = matchingRows.map((row) => extractMetricFromRow(row, keys, match, prefix, rest));
    const invalidAmount = extracted.find((e) => e.amountError || e.currencyError);
    if (invalidAmount) {
      unverifiedReasons[key] = invalidAmount.amountError || invalidAmount.currencyError;
      return null;
    }
    const validVals = extracted.filter((e) => e.ok);
    if (validVals.length > 1) {
      const firstNum = validVals[0].numericValue;
      if (validVals.some((e) => Math.abs(e.numericValue - firstNum) > Math.max(Math.abs(firstNum) * 1e-6, 0.01))) {
        unverifiedReasons[key] = '证据包中声明报告期 ' + (period || '最新期') + ' 存在多口径冲突，无法唯一核验';
        return null;
      }
    }
    return validVals.length > 0 ? validVals[0].result : null;
  }

  if (!form || (!snap && !latestRows.length && !researchPacket?.target)) {
    return {
      checkedCount: 0,
      numericCheckedCount: 0,
      driftCount: 0,
      passCount: 0,
      items,
      unverifiedReasons,
      replayCutoffDay: replayCutoff?.day ?? null,
      cutoffViolations,
      evidenceAfterCutoff: cutoffViolations.length > 0,
      snapshotCutoffReason,
      financialCutoffReason,
    };
  }

  const combined = judgmentFields(form);

  const checkNum = (metricLabel, sourceValue, regex, tolPct, unit = '', metricId = null) => {
    const globalRe = withIndicesFlag(regex, true);
    let occIdx = 0;
    for (const f of combined) {
      globalRe.lastIndex = 0;
      let m;
      while ((m = globalRe.exec(f.normalized)) !== null) {
        if (isForecast(f, m)) continue;
        if (metricId && amountMetricId(m[0]) !== metricId) continue;
        const amount = metricId ? financialValue(sourceValue, f, m) : null;
        const authVal = metricId ? amount?.value : sourceValue;
        const auth = Number(authVal);
        if (authVal == null || String(authVal).trim() === '' || !Number.isFinite(auth) || (auth === 0 && !metricId)) continue;
        const groupKey = m.groups?.amount !== undefined ? 'amount' : 1;
        const aiVal = parseSignedNumericText(m.groups?.amount ?? m[1]);
        if (!Number.isFinite(aiVal)) continue;
        occIdx += 1;
        const signFlip = (aiVal < 0 && auth > 0) || (aiVal > 0 && auth < 0);
        const relErr = Math.abs(aiVal - auth) / Math.max(Math.abs(auth), 0.01);
        const isDrift = signFlip || relErr > (amount?.nativeUsd ? 4 * Number.EPSILON : tolPct);
        const authStr = Number(auth.toFixed(2)).toString();
        const snippet = f.text.slice(m.index, m.index + m[0].length);
        const built = buildCapturedReplacement(m, groupKey, authStr, regex, auth, metricId, snippet);
        items.push({
          id: `rc-stk-${metricLabel}-${f.key}-${m.index}`,
          metricId,
          kind: 'numeric',
          field: f.key,
          fieldLabel: f.label,
          matchIndex: m.index,
          matchEnd: m.index + m[0].length,
          ...(built ? { valueStart: built.valueStart, valueEnd: built.valueEnd } : {}),
          occurrenceIndex: occIdx,
          metricLabel,
          aiValue: `${aiVal}${unit}`,
          authValue: `${authStr}${unit}`,
          diffText: signFlip ? `正负号相反（草稿 ${aiVal}${unit} vs 实盘 ${authStr}${unit}）` : isDrift ? `偏离实盘 ${(relErr * 100).toFixed(1)}%` : '核对一致',
          status: isDrift ? 'drift' : 'pass',
          severity: isDrift ? (signFlip || relErr > 0.08 ? 'high' : 'medium') : 'ok',
          snippet,
          replacement: built ? built.replacement : '',
          autoFixable: Boolean(isDrift && built),
        });
      }
    }
  };

  const checkPctPoint = (metricLabel, keys, regex, tolPp = 1.5) => {
    const globalRe = withIndicesFlag(regex, true);
    let occIdx = 0;
    for (const f of combined) {
      globalRe.lastIndex = 0;
      let m;
      while ((m = globalRe.exec(f.normalized)) !== null) {
        if (isForecast(f, m)) continue;
        const authVal = financialValue(keys, f, m);
        const auth = Number(authVal);
        if (authVal == null || String(authVal).trim() === '' || !Number.isFinite(auth)) continue;
        const aiVal = parseSignedNumericText(m[1]);
        if (!Number.isFinite(aiVal)) continue;
        occIdx += 1;
        const signFlip = (aiVal < 0 && auth > 0) || (aiVal > 0 && auth < 0);
        const diff = Math.abs(aiVal - auth);
        const isDrift = signFlip || diff > tolPp;
        const authStr = Number(auth.toFixed(2)).toString();
        const snippet = f.text.slice(m.index, m.index + m[0].length);
        const built = buildCapturedReplacement(m, 1, authStr, regex, auth, null, snippet);
        items.push({
          id: `rc-fin-${metricLabel}-${f.key}-${m.index}`,
          kind: 'numeric',
          field: f.key,
          fieldLabel: f.label,
          matchIndex: m.index,
          matchEnd: m.index + m[0].length,
          ...(built ? { valueStart: built.valueStart, valueEnd: built.valueEnd } : {}),
          occurrenceIndex: occIdx,
          metricLabel,
          aiValue: `${aiVal}%`,
          authValue: `${authStr}%`,
          diffText: signFlip ? `正负号相反（偏差 ${diff.toFixed(2)} 个百分点）` : isDrift ? `偏差 ${diff.toFixed(2)} 个百分点` : '核对一致',
          status: isDrift ? 'drift' : 'pass',
          severity: isDrift ? (signFlip || diff > tolPp * 2 ? 'high' : 'medium') : 'ok',
          snippet,
          replacement: built ? built.replacement : '',
          autoFixable: Boolean(isDrift && built),
        });
      }
    }
  };

  if (snap) {
    checkNum('最新收盘/现价', snap.close ?? snap.price, JUDGMENT_VALUES.price, 0.025, '');
    checkNum('MA5 均线价', snap.ma5, JUDGMENT_VALUES.ma5, 0.025, '');
    checkNum('MA20 均线价', snap.ma20, JUDGMENT_VALUES.ma20, 0.025, '');
    if (snap.ma5BiasPct != null && String(snap.ma5BiasPct).trim() !== '' && Number.isFinite(Number(snap.ma5BiasPct))) {
      const biasBaseRe = JUDGMENT_VALUES.bias;
      const biasRe = withIndicesFlag(biasBaseRe, true);
      let occIdx = 0;
      for (const f of combined) {
        biasRe.lastIndex = 0;
        let m;
        while ((m = biasRe.exec(f.normalized)) !== null) {
          if (isForecast(f, m)) continue;
          const aiVal = parseSignedNumericText(m[1]);
          if (!Number.isFinite(aiVal)) continue;
          occIdx += 1;
          const auth = Number(snap.ma5BiasPct);
          const diff = Math.abs(aiVal - auth);
          const isDrift = diff > 0.8;
          const authStr = auth >= 0 ? `+${auth.toFixed(2)}` : auth.toFixed(2);
          const snippet = f.text.slice(m.index, m.index + m[0].length);
          const built = buildCapturedReplacement(m, 1, authStr, biasBaseRe, auth, null, snippet);
          items.push({
            id: `rc-stk-ma5bias-${f.key}-${m.index}`,
            kind: 'numeric',
            field: f.key,
            fieldLabel: f.label,
            matchIndex: m.index,
            matchEnd: m.index + m[0].length,
            ...(built ? { valueStart: built.valueStart, valueEnd: built.valueEnd } : {}),
            occurrenceIndex: occIdx,
            metricLabel: 'MA5 乖离率',
            aiValue: `${aiVal}%`,
            authValue: `${authStr}%`,
            diffText: isDrift ? `偏差 ${diff.toFixed(2)} 个百分点` : '核对一致',
            status: isDrift ? 'drift' : 'pass',
            severity: isDrift ? 'high' : 'ok',
            snippet,
            replacement: built ? built.replacement : '',
            autoFixable: Boolean(isDrift && built),
          });
        }
      }
    }
    if (snap.peTtm != null && String(snap.peTtm).trim() !== '' && Number.isFinite(Number(snap.peTtm)) && Number(snap.peTtm) !== 0) {
      checkNum('PE(TTM)', snap.peTtm, PE_CLAIM, 0.08, '倍');
    }
  }

  if (latestRows.length || segments.length) {
    for (const [label, keys] of [
      ['财报营收', ['revenueYi', 'revenue_yi']],
      ['财报净利润', ['netProfitYi', 'net_profit_yi', 'netIncomeYi']],
      ['归母净利润', ['parentNetProfitYi', 'parent_net_profit_yi']],
      ['扣非净利润', ['deductNetProfitYi', 'deduct_net_profit_yi']],
    ]) {
      checkNum(label, keys, AMOUNT_CLAIM, 0.05, '亿', keys[0]);
    }
    checkPctPoint('财报毛利率', ['grossMarginPct', 'gross_margin_pct'], JUDGMENT_VALUES.grossMargin);
    checkPctPoint('财报ROE', ['roePct', 'roe_pct'], JUDGMENT_VALUES.roe);
    checkPctPoint('财报净利率', ['netMarginPct', 'net_margin_pct'], JUDGMENT_VALUES.netMargin);
  }

  const fullCheck = buildFullTagCrossCheck(researchPacket, replayOptions);
  if (fullCheck.regulatory.hit) {
    const allText = combined.map((c) => c.text).join('\n');
    const mentioned = /监管|异动|重点监控|174/.test(allText);
    items.push({
      id: 'rc-stk-regulatory',
      kind: 'regulatory',
      field: 'bearArgs',
      fieldLabel: '二、空头论断',
      metricLabel: '重点监管异动红线（卡片174）',
      aiValue: mentioned ? '已提示监管风险' : '⚠ 未在研判中提及',
      authValue: fullCheck.regulatory.summary,
      diffText: mentioned ? '核对一致' : '命中本地监管红线，必须写入空头/交易结构',
      status: mentioned ? 'pass' : 'drift',
      severity: mentioned ? 'ok' : 'high',
      snippet: '',
      replacement: '',
      autoFixable: false,
    });
  }

  return {
    checkedCount: items.length,
    numericCheckedCount: items.filter((i) => i.kind === 'numeric').length,
    driftCount: items.filter((i) => i.status === 'drift').length,
    passCount: items.filter((i) => i.status === 'pass').length,
    items,
    fullTagCrossCheck: fullCheck,
    unverifiedReasons,
    replayCutoffDay: replayCutoff?.day ?? null,
    cutoffViolations,
    evidenceAfterCutoff: cutoffViolations.length > 0,
    snapshotCutoffReason,
    financialCutoffReason,
  };
}

// ============================================================================
// 4.5 共享 ETF 防幻觉后置校验门禁
// ============================================================================

function auditEtfClaimsInDraft(formOrObj, etfContext = null, opts = {}) {
  const scope = opts.scope === 'judgment' ? 'judgment' : 'daily';
  const reviewDate = opts.reviewDate && /^\d{4}-\d{2}-\d{2}$/.test(String(opts.reviewDate)) ? String(opts.reviewDate) : null;
  const isEtfTarget = Boolean(opts.isEtfTarget);

  const ctxAvailable = Boolean(etfContext && etfContext.available !== false);
  const ctxTradeDateOk = !reviewDate || !etfContext?.tradeDate || etfContext.tradeDate === reviewDate;
  const ctxOfficialDateOk = !reviewDate || !etfContext?.officialLatestDate || etfContext.officialLatestDate === reviewDate;
  const hasMatchedCategoryConfirmed =
    Array.isArray(etfContext?.categorySummary) &&
    etfContext.categorySummary.some((c) => c && c.officialConfirmedYi != null && (!reviewDate || !c.officialTradeDate || c.officialTradeDate === reviewDate));
  const rawHasConfirmedPrimary = Boolean(
    ctxAvailable && ctxTradeDateOk && (hasMatchedCategoryConfirmed || (etfContext?.hasConfirmedPrimary === true && ctxOfficialDateOk))
  );
  const hasConfirmedPrimary = scope === 'judgment' ? Boolean(rawHasConfirmedPrimary && isEtfTarget) : rawHasConfirmedPrimary;

  const items = [];
  const warnings = [];
  const quarantinedFields = [];

  const checkText = (fieldKey, fieldLabel, text) => {
    const raw = String(text || '');
    if (!raw || !/ETF|宽基|一级(?:市场)?(?:净)?申[购赎]|净申[购赎]/i.test(raw)) return raw;
    const violations = [];
    const seenRules = new Set();
    const pushViolation = (v) => {
      if (!seenRules.has(v.rule)) {
        seenRules.add(v.rule);
        violations.push(v);
      }
    };

    const clauses = raw.split(/[，,。！？!?\n；;]+/).map((s) => s.trim()).filter(Boolean);
    const confirmedCodesSet = new Set(Array.isArray(etfContext?.confirmedCodes) ? etfContext.confirmedCodes.map((x) => String(x).trim()) : []);

    for (const clause of clauses) {
      if (!/ETF|宽基|二级|主力|成交额|申[购赎]|机构|国家队|汇金|证金|托底|该股|个股|本标的|本股/i.test(clause)) continue;
      const mentionedCodes = clause.match(/\b(?:51|56|58|159)\d{3,4}\b/g) || [];
      const clauseHasConfirmedPrimary =
        mentionedCodes.length > 0 ? Boolean(hasConfirmedPrimary && mentionedCodes.every((c) => confirmedCodesSet.has(c))) : hasConfirmedPrimary;

      const citesSecondary = /二级(?:市场)?(?:净额|成交|主力|资金)|主力净额|成交额/.test(clause);
      const claimsPrimary = /一级(?:市场)?(?:净)?申[购赎]|净申[购赎]|申赎证实|证实.*申[购赎]|已确认.*净申[购赎]/.test(clause);
      const clauseQualifiesPrimary = /未获得|待披露|待核|份额推导|并非一级|不等于一级|不能等同/.test(clause);
      if ((citesSecondary && claimsPrimary && !clauseQualifiesPrimary) || (claimsPrimary && !clauseHasConfirmedPrimary && !clauseQualifiesPrimary)) {
        pushViolation({
          rule: 'secondary_as_primary',
          metricLabel: 'ETF 口径红线：二级估算≠一级申赎',
          reason: '缺乏同日同标的已核验的一级清算确认凭据，不得由二级净额/成交额推断一级净申赎',
        });
      }

      const claimsNamedBuyer = /(?:国家队|中央汇金|汇金|证金|社保基金|险资|机构(?:资金)?(?:明确|大举|直接)?买入|获机构买入|证实.*机构.*买|证实.*托底)/.test(clause);
      const clauseQualifiesBuyer = /替代解释|无法证实|严禁臆断|待核|并非证实|不代表/.test(clause);
      if (claimsNamedBuyer && !clauseQualifiesBuyer) {
        pushViolation({
          rule: 'named_buyer_attribution',
          metricLabel: 'ETF 口径红线：严禁臆断具名机构买方',
          reason: '公开盘口与 ETF 放量无法证实特定机构/国家队买入，须仅陈述放量事实与替代解释',
        });
      }

      if (scope === 'judgment') {
        const extrapolatesToStock =
          /(?:全市场|宽基|大盘).{0,24}ETF.{0,40}(?:该股|个股|本标的|本股)|(?:该股|个股|本标的|本股).{0,24}(?:获|受到|获得).{0,24}(?:ETF|机构).{0,16}(?:买入|支持|承接|申购|流入)/i.test(clause);
        const clauseQualifiesSingle = /仅作背景|不能外推|无单票证据|待核|不构成单票/.test(clause);
        if (extrapolatesToStock && !clauseQualifiesSingle) {
          pushViolation({
            rule: 'market_to_single_stock',
            metricLabel: 'ETF 口径红线：全市场背景不得外推至单票',
            reason: '全市场或宽基 ETF 成交背景不可作为单一标的获资金/机构买入的直接证据',
          });
        }
      }
    }

    if (violations.length === 0) return raw;
    for (const v of violations) {
      items.push({
        id: `rc-etf-${v.rule}-${fieldKey}`,
        field: fieldKey,
        fieldLabel,
        metricLabel: v.metricLabel,
        aiValue: raw.slice(0, 80),
        authValue: hasConfirmedPrimary ? '仅限同日已核验清算口径' : '当前无同日同标的一级清算确认/无具名买方证据',
        diffText: v.reason,
        status: 'drift',
        severity: 'high',
        category: 'etf_claim_gate',
        rule: v.rule,
        snippet: '',
        replacement: '',
        autoFixable: false,
      });
      warnings.push(`[ETF口径门禁·${fieldLabel}] ${v.reason}`);
    }
    quarantinedFields.push(fieldKey);
    if (raw.includes('【待核·ETF口径拦截')) return raw;
    return `【待核·ETF口径拦截：${violations.map((v) => v.reason).join('；')}】\n${raw}`;
  };

  const checkStringOrArray = (k, label, val) => {
    if (typeof val === 'string' && val.trim()) return checkText(k, label, val);
    if (Array.isArray(val)) {
      let changed = false;
      const mapped = val.map((entry, idx) => {
        if (typeof entry !== 'string' || !entry.trim()) return entry;
        const checked = checkText(`${k}[${idx}]`, `${label}#${idx + 1}`, entry);
        if (checked !== entry) changed = true;
        return checked;
      });
      return changed ? mapped : val;
    }
    return val;
  };

  const next = { ...(formOrObj || {}) };
  const fieldDefs =
    scope === 'judgment'
      ? [
          ['target', '研判标的'], ['dataCutoff', '数据截止'], ['summary', '研判摘要'], ['conclusion', '一句话结论'],
          ['industryPosition', '一、产业定位'], ['bullArgs', '二、多头论断'], ['bearArgs', '二、空头论断'],
          ['tradingStructure', '三、交易结构'], ['behavioralCheck', '行为检视'], ['marketState', '市场状态'],
          ['gaps', '缺口登记'], ['chiefArbitration', '投委会风控仲裁'], ['bullThesis', '投委会多头陈述'],
          ['bearThesis', '投委会空头反驳'], ['bullUpsideScenario', '多头情景'], ['bearDownsideScenario', '空头情景'],
          ['bullCatalysts', '多头催化'], ['bullKeyNumbers', '多头硬数据支撑'], ['bearKillSwitches', '空头证伪条件'], ['bearCrowdingRisks', '拥挤风险'],
        ]
      : [
          ['headline', '标题'], ['dataSource', '数据来源'], ['macroNotes', '二、宏观与事件'], ['marketFacts', '三、盘面事实'],
          ['intradayStructure', '四、日内结构'], ['dualLineSplit', '五、双线拆分'], ['methodFailure', '方法论失效'],
          ['applicationError', '应用错误'], ['behavioralReview', '行为金融检视'], ['scoreReason', '评分依据'],
          ['marketState', '市场状态'], ['nextAnchors', '次日跟踪锚'], ['gaps', '缺口登记'],
        ];

  for (const [k, label] of fieldDefs) {
    if (next[k] != null) next[k] = checkStringOrArray(k, label, next[k]);
  }
  if (scope === 'daily' && Array.isArray(next.anchorChecks)) {
    next.anchorChecks = next.anchorChecks.map((a, idx) => {
      if (!a || typeof a !== 'object') return a;
      const checkedEv = checkText(`anchorChecks[${idx}].evidence`, `跟踪锚证据#${idx + 1}`, a.evidence);
      const checkedPre = checkText(`anchorChecks[${idx}].preset`, `跟踪锚预设#${idx + 1}`, a.preset);
      return checkedEv !== a.evidence || checkedPre !== a.preset ? { ...a, evidence: checkedEv, preset: checkedPre } : a;
    });
  }
  if (scope === 'daily' && Array.isArray(next.credibilityAdjustments)) {
    next.credibilityAdjustments = next.credibilityAdjustments.map((adj, idx) => {
      if (!adj || typeof adj !== 'object') return adj;
      const checkedReason = checkText(`credibilityAdjustments[${idx}].reason`, `卡片复核理由#${idx + 1}`, adj.reason);
      return checkedReason !== adj.reason ? { ...adj, reason: checkedReason } : adj;
    });
  }
  if (scope === 'judgment' && Array.isArray(next.hypotheses)) {
    next.hypotheses = next.hypotheses.map((h, idx) => {
      if (!h || typeof h !== 'object') return h;
      const checkedClaim = checkText(`hypotheses[${idx}].claim`, `可证伪假设#${idx + 1}`, h.claim);
      const checkedVerify = checkText(`hypotheses[${idx}].verifyMethod`, `假设核验方式#${idx + 1}`, h.verifyMethod);
      const checkedDate = checkText(`hypotheses[${idx}].verifyDate`, `假设核验日期#${idx + 1}`, h.verifyDate);
      const checkedFalsify = checkText(`hypotheses[${idx}].falsifyCond`, `假设证伪条件#${idx + 1}`, h.falsifyCond);
      return checkedClaim !== h.claim || checkedVerify !== h.verifyMethod || checkedDate !== h.verifyDate || checkedFalsify !== h.falsifyCond
        ? { ...h, claim: checkedClaim, verifyMethod: checkedVerify, verifyDate: checkedDate, falsifyCond: checkedFalsify }
        : h;
    });
  }

  return { form: next, items, warnings, violationCount: items.length, quarantinedFields: [...new Set(quarantinedFields)] };
}

function computeEvidencePacketVersion(researchPacket = null, explicitVersion = null) {
  const cleanExplicit = explicitVersion == null ? '' : String(explicitVersion).trim();
  if (researchPacket && typeof researchPacket === 'object') {
    const digest = crypto.createHash('sha256').update(canonicalStringify(researchPacket)).digest('hex').slice(0, 16);
    if (!cleanExplicit) return `ev-${digest}`;
    if (cleanExplicit === `ev-${digest}` || cleanExplicit.endsWith(`#${digest}`)) return cleanExplicit;
    return `${cleanExplicit}#${digest}`;
  }
  return cleanExplicit || 'none';
}

function runJudgmentCaliberReconcile(form = {}, researchPacket = null, opts = {}) {
  const resolved = resolveJudgmentEvidencePacket(researchPacket, {
    evidencePacketId: opts.evidencePacketId ?? form?.evidencePacketId ?? null,
    evidenceRef: opts.evidenceRef ?? form?.evidenceRef ?? null,
    researchPacketRef: opts.researchPacketRef ?? form?.researchPacketRef ?? null,
    sourceJobId: opts.sourceJobId ?? form?.sourceJobId ?? null,
    workspaceRoot: opts.workspaceRoot,
    evidenceVersion: opts.evidenceVersion ?? form?.evidenceVersion ?? null,
  });
  const effectivePacket = resolved.packet;
  const numericClaims = detectNumericClaimsInJudgmentDraft(form);
  const targetCheck = resolved.ok ? checkEvidenceTargetMatch(form, effectivePacket, { ...opts, numericClaims }) : { ok: true, checked: false, mismatch: false };
  const baseReconcile = reconcileJudgmentDraft(form, effectivePacket, {
    replayActive: opts.replayActive,
    asOfDate: opts.asOfDate,
    replayAsOfDate: opts.replayAsOfDate,
    today: opts.today,
    dataCutoff: opts.dataCutoff ?? form?.dataCutoff,
  });
  const targetCode = String(effectivePacket?.target?.code || opts.stockCode || '').trim();
  const targetName = String(effectivePacket?.target?.name || form?.target || '').trim();
  const isEtfTarget = Boolean(opts.isEtfTarget || /ETF/i.test(targetName) || /^(?:51|56|58|159)\d{3,4}$/.test(targetCode));
  const etfContext = opts.etfContext || opts.marketContext?.etfFlow || effectivePacket?.etfFlow || null;
  const reviewDate = opts.reviewDate || effectivePacket?.snapshot?.tradeDate || etfContext?.tradeDate || null;

  const etfAudit = auditEtfClaimsInDraft(form || {}, etfContext, { scope: 'judgment', reviewDate, isEtfTarget });
  const items = [...(baseReconcile.items || []), ...(etfAudit.items || [])];
  const driftCount = items.filter((i) => i.status === 'drift').length;
  const passCount = items.filter((i) => i.status === 'pass').length;
  const numericItems = (baseReconcile.items || []).filter((i) => i.kind === 'numeric');
  const numericCheckedCount = numericItems.length;

  const claimAudit = (numericClaims.occurrences || []).map((occ) => {
    const matched = numericItems.filter(
      (item) => item.field === occ.field && item.matchIndex === occ.matchIndex && (!occ.metricId || item.matchEnd === occ.matchEnd) && (item.metricId ?? null) === occ.metricId
    );
    if (matched.some((item) => item.status === 'drift')) {
      const firstDrift = matched.find((item) => item.status === 'drift');
      return { ...occ, status: 'drift', metricLabel: firstDrift.metricLabel, diffText: firstDrift.diffText };
    }
    if (matched.length > 0) {
      return { ...occ, status: 'verified', metricLabel: matched[0].metricLabel, diffText: matched[0].diffText };
    }
    const cutoffFallback = occ.category === 'market' ? baseReconcile.snapshotCutoffReason : baseReconcile.financialCutoffReason;
    return {
      ...occ,
      status: 'unverified',
      metricLabel: occ.category === 'market' ? '行情/估值指标' : '财务/量化指标',
      diffText: baseReconcile.unverifiedReasons?.[occ.field + ':' + occ.matchIndex] || cutoffFallback || '包外或待核补充数字（不计入已核验分母）',
    };
  });
  const verifiedClaims = claimAudit.filter((c) => c.status === 'verified');
  const driftedClaims = claimAudit.filter((c) => c.status === 'drift');
  const unverifiedClaims = claimAudit.filter((c) => c.status === 'unverified');
  const evidenceTargetMismatch = Boolean(targetCheck.mismatch);
  const cutoffViolations = Array.isArray(baseReconcile.cutoffViolations) ? baseReconcile.cutoffViolations : [];
  const evidenceAfterCutoff = Boolean(baseReconcile.evidenceAfterCutoff);

  return {
    ok: driftCount === 0 && !resolved.workspaceMismatch && !resolved.refConflict && !evidenceTargetMismatch && !evidenceAfterCutoff,
    checkedCount: items.length,
    numericCheckedCount,
    driftCount,
    passCount,
    etfViolationCount: etfAudit.violationCount || 0,
    items,
    claimAudit,
    claimSummary: {
      totalCount: claimAudit.length,
      verifiedCount: verifiedClaims.length,
      driftCount: driftedClaims.length,
      unverifiedCount: unverifiedClaims.length,
      verifiedDenominator: verifiedClaims.length + driftedClaims.length,
    },
    unverifiedClaims,
    unverifiedClaimCount: unverifiedClaims.length,
    warnings: etfAudit.warnings || [],
    fullTagCrossCheck: baseReconcile.fullTagCrossCheck || null,
    hasValidEvidencePacket: resolved.ok,
    evidenceSource: resolved.source,
    evidencePacketId: resolved.ok ? resolved.evidencePacketId || null : null,
    sourceJobId: resolved.ok ? resolved.sourceJobId || null : null,
    sourceJobVerified: Boolean(resolved.ok && resolved.sourceJobVerified),
    requestedEvidencePacketId: resolved.evidencePacketId || null,
    evidenceWorkspaceMismatch: Boolean(resolved.workspaceMismatch),
    evidenceRefConflict: Boolean(resolved.refConflict),
    evidenceTargetMismatch,
    evidenceTargetError: targetCheck.reason || null,
    replayCutoffDay: baseReconcile.replayCutoffDay,
    evidenceAfterCutoff,
    cutoffViolations,
    evidenceErrorCode: resolved.errorCode || (evidenceTargetMismatch ? 'EVIDENCE_TARGET_MISMATCH' : evidenceAfterCutoff ? 'EVIDENCE_AFTER_CUTOFF' : null),
    evidenceError: resolved.error || targetCheck.reason || (cutoffViolations[0]?.reason ?? null),
    evidenceErrorDetails:
      resolved.details || (evidenceTargetMismatch ? { draftTarget: targetCheck.draftTarget, evidenceTarget: targetCheck.evidenceTarget } : evidenceAfterCutoff ? { cutoffViolations } : null),
    evidenceVersion: resolved.evidenceVersion,
    numericClaims,
  };
}

function isSafeJudgmentReplacement(item, fieldText) {
  const { snippet, replacement, authValue } = item;
  if (typeof snippet !== 'string' || typeof replacement !== 'string') return false;
  const normalized = normalizeWidth1to1(fieldText);
  for (const pattern of Object.values(JUDGMENT_VALUES)) {
    const scoped = new RegExp(pattern.source, pattern.flags.replace('g', '') + 'dy');
    scoped.lastIndex = item.matchIndex;
    const match = scoped.exec(normalized);
    if (!match || scoped.lastIndex !== item.matchEnd) continue;
    const [start, end] = match.indices.groups?.amount || match.indices[1];
    return matchesNumericEdit(snippet, replacement, start - item.matchIndex, fieldText.slice(start, end), authValue);
  }
  return false;
}

function matchesNumericEdit(snippet, replacement, start, raw, authValue) {
  const prefix = snippet.slice(0, start);
  const suffix = snippet.slice(start + raw.length);
  if (!replacement.startsWith(prefix) || !replacement.endsWith(suffix)) return false;
  const normalizedRaw = normalizeWidth1to1(raw);
  if (SIGNED_NUMBER.exec(normalizedRaw)?.[0] !== normalizedRaw) return false;
  const edited = normalizeWidth1to1(replacement.slice(start, replacement.length - suffix.length));
  if (SIGNED_NUMBER.exec(edited)?.[0] !== edited) return false;
  const expected = SIGNED_NUMBER.exec(normalizeWidth1to1(String(authValue ?? '')));
  return !expected || Math.abs(parseSignedNumericText(edited) - parseSignedNumericText(expected[0])) <= 0.011;
}

function applyJudgmentReconcileFixes(form, items, opts = {}) {
  const next = structuredClone(form);
  if (opts?.researchPacket && checkEvidenceTargetMatch(form, opts.researchPacket).mismatch) {
    return { form: next, applied: 0, blockedByTargetMismatch: true };
  }
  const fields = new Map(judgmentFields(next).map((f) => [f.key, f.path]));
  let applied = 0;

  let candidateItems = Array.isArray(items) ? items : [];
  if (opts && opts.researchPacket && hasUsableEvidencePacket(opts.researchPacket)) {
    const freshReconcile = reconcileJudgmentDraft(form, opts.researchPacket, opts.replayOptions || {});
    const freshFixable = (freshReconcile.items || []).filter((i) => i && i.autoFixable);
    const matchedFresh = [];
    const usedFreshIds = new Set();
    for (const reqItem of candidateItems) {
      if (!reqItem || !reqItem.autoFixable) continue;
      const exact = freshFixable.find(
        (fi) =>
          !usedFreshIds.has(fi.id) &&
          fi.field === reqItem.field &&
          fi.snippet === reqItem.snippet &&
          (!Number.isInteger(reqItem.matchIndex) || fi.matchIndex === reqItem.matchIndex) &&
          (!Number.isInteger(reqItem.matchEnd) || fi.matchEnd === reqItem.matchEnd)
      );
      if (exact) {
        usedFreshIds.add(exact.id);
        matchedFresh.push(exact);
      }
    }
    candidateItems = matchedFresh;
  }

  const fixes = candidateItems.filter(
    (i) => i?.autoFixable && fields.has(i.field) && i.snippet && i.replacement && Number.isInteger(i.matchIndex) && Number.isInteger(i.matchEnd)
  );
  const lastStartByField = new Map();
  for (const item of fixes.sort((a, b) => a.field.localeCompare(b.field) || b.matchIndex - a.matchIndex)) {
    const fPath = fields.get(item.field);
    const parent = fPath.slice(0, -1).reduce((obj, k) => obj[k], next);
    const key = fPath.at(-1);
    const cur = parent[key];
    const { matchIndex: start, matchEnd: end } = item;
    const lastStart = lastStartByField.get(item.field);
    if (lastStart !== undefined && end > lastStart) continue;
    if (start < 0 || end > cur.length || end <= start || cur.slice(start, end) !== item.snippet) continue;
    if (!isSafeJudgmentReplacement(item, cur)) continue;
    const spliced = cur.slice(0, start) + item.replacement + cur.slice(end);
    const beforeFieldClaims = detectNumericClaimsInJudgmentDraft({ conclusion: item.snippet }).occurrences;
    if (beforeFieldClaims.length > 0) {
      const afterAtPos = detectNumericClaimsInJudgmentDraft({ conclusion: spliced }).occurrences.filter(
        (occ) => occ.matchIndex < start + item.replacement.length && occ.matchEnd > start
      );
      if (afterAtPos.length < beforeFieldClaims.length) continue;
    }
    parent[key] = spliced;
    lastStartByField.set(item.field, start);
    applied++;
  }
  return { form: next, applied };
}

function applyReconcileFixes(form, items, kind, opts = {}) {
  if (kind === 'judgment') return applyJudgmentReconcileFixes(form, items, opts);
  const next = { ...form };
  if (kind !== 'daily' || !Array.isArray(items)) return { form: next, applied: 0 };

  const fresh = opts.packet ? reconcileDailyReviewDraft(form, opts.packet).items : null;
  let applied = 0;
  for (const request of items) {
    if (!request?.autoFixable || !DAILY_RECONCILE_FIELDS.some((f) => f.key === request.field)) continue;
    const item = fresh ? fresh.find((i) => i.autoFixable && i.id === request.id && i.field === request.field && i.snippet === request.snippet) : request;
    if (!item || typeof item.snippet !== 'string' || typeof item.replacement !== 'string') continue;
    const current = next[item.field];
    if (typeof current !== 'string' || !current.includes(item.snippet)) continue;
    const value = /([+-]?\d+(?:\.\d+)?)\s*(?:万亿|亿|%|只|家)$/.exec(item.snippet);
    if (!value) continue;
    const unsignedDrop = !/^[+-]/.test(value[1]) && /跌|下挫|回落|收绿|走低/.test(item.snippet.slice(0, value.index));
    const auth = unsignedDrop ? String(item.authValue ?? '').replace(/^-/, '') : item.authValue;
    if (!matchesNumericEdit(item.snippet, item.replacement, value.index, value[1], auth)) continue;
    next[item.field] = current.replace(item.snippet, () => item.replacement);
    applied++;
  }
  return { form: next, applied };
}

module.exports = {
  loadRegulatoryWatchlist,
  saveRegulatoryWatchlist,
  checkRegulatoryRedline,
  buildFullTagCrossCheck,
  reconcileDailyReviewDraft,
  auditIntradaySamplesGrounding,
  auditAnchorIsolation,
  auditComplianceNoRecommendation,
  auditDailyReviewSidecar,
  reconcileJudgmentDraft,
  auditEtfClaimsInDraft,
  hasUsableEvidencePacket,
  resolveEvidencePacketStorePath,
  registerJudgmentEvidencePacket,
  resolveJudgmentEvidencePacket,
  detectNumericClaimsInJudgmentDraft,
  computeEvidencePacketVersion,
  runJudgmentCaliberReconcile,
  parseTargetIdentity,
  checkEvidenceTargetMatch,
  applyReconcileFixes,
  applyJudgmentReconcileFixes,
};
