'use strict';

/**
 * A 股半自动交易计划卡测算 & 可选用户自购券商官方 MiniQMT (xtquant) 本地合规插件槽位
 *
 * 合规边界：
 * 1. 国内商业版仅支持模拟盘回测、A 股半自动交易计划卡（仓位/止损测算与一键复制）
 *    及默认关闭的券商官方 MiniQMT (xtquant) 本地合规接口槽位；
 * 2. 不内置、不分发任何券商客户端、模拟点击外挂或虚拟货币交易接入；
 * 3. 本地槽位配置文件 execution-slot.local.json 自动受打包隐私门禁排除，账号字段对外严格脱敏。
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { stateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');
const { encryptSecret, decryptSecret } = require('./secret-vault.cjs');
const { getEditionInfo } = require('./edition.cjs');
const { resolvePythonExecutable } = require('./quant-bridge.cjs');

const SLOT_CONFIG_PATH = stateFile('execution-slot.local.json');

function round2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function round4(n) {
  return Math.round(Number(n) * 10000) / 10000;
}

function maskAccountId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s.length <= 4) return '****';
  return `${s.slice(0, 2)}${'*'.repeat(Math.max(4, s.length - 4))}${s.slice(-2)}`;
}

function inferAShareBoard(code) {
  const clean = String(code || '').replace(/[^\d]/g, '');
  if (clean.startsWith('688')) return { board: 'STAR', label: '科创板 (±20%)', limitPct: 20 };
  if (clean.startsWith('300') || clean.startsWith('301')) return { board: 'CHINEXT', label: '创业板 (±20%)', limitPct: 20 };
  if (clean.startsWith('4') || clean.startsWith('8') || clean.startsWith('92')) {
    return { board: 'BSE', label: '北交所 (±30%)', limitPct: 30 };
  }
  return { board: 'MAIN', label: '沪深主板 (±10%)', limitPct: 10 };
}

/**
 * A 股半自动交易计划卡纯函数测算（严格按 A 股 100 股/手向下取整 + 单笔风险与单票仓位双约束）
 */
function calculateAShareTradePlan(input = {}) {
  const code = String(input.code || '').trim().toUpperCase();
  const name = String(input.name || '').trim();
  const accountCapital = Number(input.accountCapital);
  const riskPct = Number(input.riskPct ?? 1.5);
  const maxSinglePct = Number(input.maxSinglePct ?? 25);
  const entryPrice = Number(input.entryPrice);
  const stopLossPrice = Number(input.stopLossPrice);
  const targetPrice = input.targetPrice !== '' && input.targetPrice != null ? Number(input.targetPrice) : null;
  const commissionRate = Number(input.commissionRate ?? 0.00025);
  const note = String(input.note || '').trim();

  if (!Number.isFinite(accountCapital) || accountCapital <= 0) {
    throw new Error('账户总资金必须大于 0');
  }
  if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
    throw new Error('计划买入价必须大于 0');
  }
  if (!Number.isFinite(stopLossPrice) || stopLossPrice <= 0) {
    throw new Error('硬止损价必须大于 0');
  }
  if (Math.abs(entryPrice * 10000 - Math.round(entryPrice * 10000)) > 1e-6 || Math.abs(stopLossPrice * 10000 - Math.round(stopLossPrice * 10000)) > 1e-6) {
    throw new Error('买入价与硬止损价最多支持 4 位小数精度');
  }
  if (stopLossPrice >= entryPrice) {
    throw new Error('硬止损价必须严格低于计划买入价');
  }
  const rawRiskPerShare = entryPrice - stopLossPrice;
  if (rawRiskPerShare < 0.0001) {
    throw new Error('买入价与硬止损价价差过小（需 ≥ ¥0.0001），无法进行有效风险仓位测算');
  }
  if (!Number.isFinite(riskPct) || riskPct <= 0 || riskPct > 20) {
    throw new Error('单笔最大风险比例需在 0% ~ 20% 之间');
  }
  if (!Number.isFinite(maxSinglePct) || maxSinglePct <= 0 || maxSinglePct > 100) {
    throw new Error('单票最大仓位上限需在 0% ~ 100% 之间');
  }

  const boardInfo = inferAShareBoard(code);
  const rawRiskBudget = accountCapital * (riskPct / 100);
  if (!Number.isFinite(rawRiskBudget) || rawRiskBudget <= 0) {
    throw new Error('单笔风险预算必须大于 0');
  }
  const riskBudget = round2(rawRiskBudget);
  const riskPerShare = round4(rawRiskPerShare);
  const stopLossPct = round2((rawRiskPerShare / entryPrice) * 100);

  const sharesByRisk = Math.max(0, Math.floor(rawRiskBudget / rawRiskPerShare / 100) * 100);
  const maxCapitalByPos = round2(accountCapital * (maxSinglePct / 100));
  const sharesByPos = Math.max(0, Math.floor(maxCapitalByPos / entryPrice / 100) * 100);

  const suggestedShares = Math.min(sharesByRisk, sharesByPos);
  const suggestedLots = suggestedShares / 100;
  const bindingConstraint = sharesByRisk <= sharesByPos ? '单笔风险预算约束' : '单票仓位上限约束';

  const plannedAmount = round2(suggestedShares * entryPrice);
  const positionPct = round2((plannedAmount / accountCapital) * 100);
  const maxLossAmount = round2(suggestedShares * rawRiskPerShare);
  const actualRiskPct = round2((maxLossAmount / accountCapital) * 100);
  const estCommission = plannedAmount > 0 ? Math.max(5, round2(plannedAmount * Math.max(0, commissionRate))) : 0;

  let rewardRiskRatio = null;
  let targetGainPct = null;
  let expectedProfit = null;
  if (targetPrice != null && Number.isFinite(targetPrice) && targetPrice > entryPrice) {
    rewardRiskRatio = round2((targetPrice - entryPrice) / rawRiskPerShare);
    targetGainPct = round2(((targetPrice - entryPrice) / entryPrice) * 100);
    expectedProfit = round2(suggestedShares * (targetPrice - entryPrice));
  }

  const ed = getEditionInfo();
  const stockTitle = [code || '待填代码', name].filter(Boolean).join(' ');
  const lines = [
    `【A股半自动交易计划卡】${stockTitle}（${boardInfo.label}）`,
    `方向：买入计划 | 计划买价：¥${entryPrice.toFixed(2)} | 硬止损价：¥${stopLossPrice.toFixed(2)}（止损幅度 -${stopLossPct.toFixed(2)}%）`,
    targetPrice && targetPrice > entryPrice
      ? `目标止盈：¥${targetPrice.toFixed(2)}（+${targetGainPct?.toFixed(2)}% | 盈亏比 ${rewardRiskRatio?.toFixed(2)} : 1 | 预期毛利 ¥${expectedProfit?.toLocaleString()}）`
      : `目标止盈：未设（请按分批兑现纪律跟踪）`,
    `建议股数：${suggestedShares.toLocaleString()} 股（${suggestedLots} 手，100股整数倍） | 计划金额：¥${plannedAmount.toLocaleString()}（占总资金 ${positionPct.toFixed(2)}%）`,
    `最大止损亏损：¥${maxLossAmount.toLocaleString()}（占总资金 ${actualRiskPct.toFixed(2)}% / 预算 ${riskPct}%） | 主约束：${bindingConstraint} | 预估佣金：¥${estCommission.toFixed(2)}`,
    ...(note ? [`执行逻辑与纪律：${note}`] : []),
    `边界说明：本计划卡仅作个人投研测算与人工核对复制，不构成投资建议；${ed.executionBoundaryText}`,
  ];

  return {
    ok: true,
    code,
    name,
    board: boardInfo.board,
    boardLabel: boardInfo.label,
    accountCapital: round2(accountCapital),
    riskPct,
    maxSinglePct,
    entryPrice: round2(entryPrice),
    stopLossPrice: round2(stopLossPrice),
    targetPrice: targetPrice && targetPrice > entryPrice ? round2(targetPrice) : null,
    riskBudget,
    riskPerShare,
    stopLossPct,
    sharesByRisk,
    sharesByPos,
    suggestedShares,
    suggestedLots,
    bindingConstraint,
    plannedAmount,
    positionPct,
    maxLossAmount,
    actualRiskPct,
    estCommission,
    rewardRiskRatio,
    targetGainPct,
    expectedProfit,
    copyText: lines.join('\n'),
  };
}

function createMulberry32(seed) {
  let a = (Number(seed) || 19) >>> 0;
  return function nextRandom() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentileSorted(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

function normalizeCnSecidForBootstrap(rawCode) {
  const s = String(rawCode || '').trim().toUpperCase();
  if (!s) return '';
  if (/^[01]\.\d{6}$/.test(s)) return s;
  const digits = s.replace(/[^\d]/g, '');
  if (digits.length === 6) {
    const isSh = digits.startsWith('6') || digits.startsWith('5') || digits.startsWith('9');
    return `${isSh ? '1' : '0'}.${digits}`;
  }
  return '';
}

/**
 * 开仓前纯标准库 Bootstrap 路径概率体检（A 股 T+1 + 保守先止损 + 跳空穿损按开盘成交 + 双边佣金与印花税）
 */
function simulateTradePlanBootstrap(bars, plan, opts = {}) {
  const list = Array.isArray(bars) ? bars : [];
  const lookbackBars = Math.max(25, Math.min(240, Number(opts.lookbackBars || 90)));
  const horizonDays = Math.max(2, Math.min(60, Number(opts.horizonDays || 10)));
  const paths = Math.max(200, Math.min(10000, Number(opts.paths || 3000)));
  const seed = Number.isFinite(Number(opts.seed)) ? Number(opts.seed) : 19;
  const tPlusOne = opts.tPlusOne !== false;
  const slippageRate = Math.max(0, Number(opts.slippageBps ?? 5)) / 10000;
  const commissionRate = Math.max(0, Number(opts.commissionRate ?? 0.00025));
  const sellStampDuty = Math.max(0, Number(opts.sellStampDuty ?? 0.0005));

  const cleaned = list
    .map((b) => ({
      date: String(b?.date || b?.trade_date || ''),
      open: Number(b?.open),
      high: Number(b?.high),
      low: Number(b?.low),
      close: Number(b?.close),
    }))
    .filter((b) => [b.open, b.high, b.low, b.close].every((v) => Number.isFinite(v) && v > 0));

  const recent = cleaned.slice(-(lookbackBars + 1));
  const pool = [];
  for (let i = 1; i < recent.length; i += 1) {
    const pc = recent[i - 1].close;
    const cur = recent[i];
    if (pc > 0) {
      pool.push([cur.open / pc, cur.high / pc, cur.low / pc, cur.close / pc]);
    }
  }
  if (pool.length < 20) {
    throw new Error(`历史有效 K 线不足 20 根（当前 ${pool.length} 根），无法执行 Bootstrap 路径体检`);
  }

  const entryPrice = Number(plan.entryPrice);
  const stopLossPrice = Number(plan.stopLossPrice);
  const targetPrice = plan.targetPrice != null && Number(plan.targetPrice) > entryPrice ? Number(plan.targetPrice) : null;
  const shares = Math.max(100, Number(plan.suggestedShares || 100));
  const riskPerShare = Math.max(1e-6, entryPrice - stopLossPrice);
  const nominalRisk = shares * riskPerShare;
  const buyFill = entryPrice * (1 + slippageRate);
  const buyNotional = buyFill * shares;
  const buyFee = Math.max(5, buyNotional * commissionRate);

  const rand = createMulberry32(seed);
  let targetHits = 0;
  let stopHits = 0;
  let neitherHits = 0;
  let gapThroughStopHits = 0;
  let positiveCount = 0;
  const rValues = new Array(paths);
  const endPrices = new Array(paths);

  for (let p = 0; p < paths; p += 1) {
    let prevClose = entryPrice;
    let exitPrice = null;
    let outcome = 'neither';

    for (let day = 0; day < horizonDays; day += 1) {
      const [ro, rh, rl, rc] = pool[Math.floor(rand() * pool.length)];
      const barO = prevClose * ro;
      const barH = Math.max(barO, prevClose * rh);
      const barL = Math.min(barO, prevClose * rl);
      const barC = prevClose * rc;
      const canSell = !tPlusOne || day >= 1;

      if (canSell) {
        // Conservative ordering: gap-through stop -> intraday stop -> gap-above target -> intraday target
        if (barO <= stopLossPrice) {
          exitPrice = barO * (1 - slippageRate);
          outcome = 'stop';
          gapThroughStopHits += 1;
          break;
        }
        if (barL <= stopLossPrice) {
          exitPrice = stopLossPrice * (1 - slippageRate);
          outcome = 'stop';
          break;
        }
        if (targetPrice != null) {
          if (barO >= targetPrice) {
            exitPrice = barO * (1 - slippageRate);
            outcome = 'target';
            break;
          }
          if (barH >= targetPrice) {
            exitPrice = targetPrice * (1 - slippageRate);
            outcome = 'target';
            break;
          }
        }
      }
      prevClose = barC;
    }

    if (exitPrice === null) {
      exitPrice = prevClose * (1 - slippageRate);
      neitherHits += 1;
    } else if (outcome === 'target') {
      targetHits += 1;
    } else {
      stopHits += 1;
    }

    const sellNotional = exitPrice * shares;
    const sellFee = Math.max(5, sellNotional * commissionRate) + sellNotional * sellStampDuty;
    const netPnl = sellNotional - buyNotional - buyFee - sellFee;
    if (netPnl > 0) positiveCount += 1;
    rValues[p] = netPnl / nominalRisk;
    endPrices[p] = exitPrice;
  }

  rValues.sort((a, b) => a - b);
  endPrices.sort((a, b) => a - b);

  const avgR = rValues.reduce((s, v) => s + v, 0) / paths;
  const medianR = percentileSorted(rValues, 0.5);
  const pTargetPct = round2((targetHits / paths) * 100);
  const pStopPct = round2((stopHits / paths) * 100);
  const pNeitherPct = round2((neitherHits / paths) * 100);
  const pPositivePct = round2((positiveCount / paths) * 100);
  const gapThroughStopRatePct = round2((gapThroughStopHits / paths) * 100);
  const resolvedCount = targetHits + stopHits;
  const conditionalWinRatePct = resolvedCount > 0 && targetPrice != null ? round2((targetHits / resolvedCount) * 100) : null;
  const rr = targetPrice != null ? (targetPrice - entryPrice) / riskPerShare : null;
  const breakevenWinRatePct = rr != null && rr > 0 ? round2((1 / (1 + rr)) * 100) : null;

  const expectedR = round2(avgR);
  let verdict = 'coin_flip';
  let verdictLabel = '期望接近硬币抛掷';
  let verdictDetail = `扣除佣金、印花税与滑点后 ${horizonDays} 日净期望 ${expectedR >= 0 ? '+' : ''}${expectedR}R，赔率优势不明显，需额外结合主线强度与买点结构择时。`;
  if (expectedR >= 0.15) {
    verdict = 'favorable';
    verdictLabel = '历史分布占优';
    verdictDetail = `按近 ${pool.length} 个交易日波动分布重采样，${horizonDays} 日净期望 +${expectedR}R（先触止盈 ${pTargetPct}% vs 先触止损 ${pStopPct}%），赔率结构相对有利。`;
  } else if (expectedR < -0.1) {
    verdict = 'unfavorable';
    verdictLabel = '止损距离偏紧或赔率偏弱';
    verdictDetail = `按近 ${pool.length} 日波动重采样，${horizonDays} 日净期望 ${expectedR}R（先触止损 ${pStopPct}%，跳空穿损 ${gapThroughStopRatePct}%），建议复核止损位是否落在日常噪音区间内。`;
  }

  return {
    ok: true,
    paths,
    seed,
    horizonDays,
    tPlusOne,
    sampleBarsCount: pool.length,
    sampleDateRange: [recent[0].date, recent[recent.length - 1].date],
    pTargetPct,
    pStopPct,
    pNeitherPct,
    pPositivePct,
    gapThroughStopRatePct,
    expectedR,
    medianR: round2(medianR),
    breakevenWinRatePct,
    conditionalWinRatePct,
    p05EndPrice: round2(percentileSorted(endPrices, 0.05)),
    medianEndPrice: round2(percentileSorted(endPrices, 0.5)),
    p95EndPrice: round2(percentileSorted(endPrices, 0.95)),
    verdict,
    verdictLabel,
    verdictDetail,
    note: '口径说明：基于该标的历史日 K 相对收益率自助重采样（独立日波动，不预测突发公告/财报事件），严格执行 A 股 T+1、先止损后止盈与跳空按开盘成交。',
  };
}

async function runTradePlanBootstrapCheck(input = {}, deps = {}) {
  const plan = calculateAShareTradePlan(input);
  let bars = Array.isArray(input.bars) ? input.bars : null;
  let dataSource = bars ? 'inline_bars' : '';

  if (!bars) {
    const secid = normalizeCnSecidForBootstrap(input.secid || plan.code);
    if (!secid) {
      throw new Error('请填写有效的 6 位 A 股代码（如 600519 或 000001.SZ）以拉取历史 K 线进行路径体检');
    }
    const fetchKlines =
      typeof deps.fetchDailyKlinesRobust === 'function'
        ? deps.fetchDailyKlinesRobust
        : require('./watchlist-service.cjs').fetchDailyKlinesRobust;
    const lookback = Math.max(40, Math.min(240, Number(input.lookbackBars || 90))) + 15;
    const klineRes = await fetchKlines(secid, lookback);
    bars = Array.isArray(klineRes) ? klineRes : Array.isArray(klineRes?.bars) ? klineRes.bars : Array.isArray(klineRes?.klines) ? klineRes.klines : [];
    dataSource = klineRes?.source || 'watchlist_daily';
  }

  const bootstrap = simulateTradePlanBootstrap(bars, plan, {
    horizonDays: input.horizonDays,
    paths: input.paths,
    seed: input.seed,
    lookbackBars: input.lookbackBars,
    slippageBps: input.slippageBps,
    commissionRate: input.commissionRate,
    tPlusOne: input.tPlusOne,
  });

  return {
    ok: true,
    dataSource,
    plan,
    bootstrap,
  };
}

function createDefaultSlotConfig() {
  return {
    version: 1,
    updatedAt: null,
    miniqmt: {
      enabled: false,
      mode: 'plan_card_only',
      userdataMiniPath: '',
      accountId: '',
      accountType: 'STOCK',
      readOnlyConfirmLock: true,
      notes: '',
    },
  };
}

function loadRawSlotConfig() {
  const def = createDefaultSlotConfig();
  if (!fs.existsSync(SLOT_CONFIG_PATH)) return def;
  try {
    const raw = JSON.parse(fs.readFileSync(SLOT_CONFIG_PATH, 'utf8'));
    const mq = raw && typeof raw.miniqmt === 'object' ? raw.miniqmt : {};
    return {
      version: 1,
      updatedAt: raw.updatedAt || null,
      miniqmt: {
        ...def.miniqmt,
        ...mq,
        accountId: decryptSecret(mq.accountId),
        enabled: Boolean(mq.enabled),
        mode: mq.enabled ? 'miniqmt_local_slot' : 'plan_card_only',
        accountType: 'STOCK',
        readOnlyConfirmLock: mq.readOnlyConfirmLock !== false,
      },
    };
  } catch {
    return def;
  }
}

function getSafeExecutionSlotState() {
  const ed = getEditionInfo();
  const cfg = loadRawSlotConfig();
  return {
    ok: true,
    edition: ed.edition,
    executionBoundaryText: ed.executionBoundaryText,
    disclaimerText: ed.disclaimerText,
    updatedAt: cfg.updatedAt,
    slot: {
      miniqmt: {
        enabled: cfg.miniqmt.enabled,
        mode: cfg.miniqmt.enabled ? 'miniqmt_local_slot' : 'plan_card_only',
        userdataMiniPath: cfg.miniqmt.userdataMiniPath,
        hasAccountId: Boolean(cfg.miniqmt.accountId),
        maskedAccountId: maskAccountId(cfg.miniqmt.accountId),
        accountType: 'STOCK',
        readOnlyConfirmLock: cfg.miniqmt.readOnlyConfirmLock,
        notes: cfg.miniqmt.notes,
      },
    },
    capabilities: {
      planCard: true,
      miniqmtSlotRegistered: true,
      miniqmtEnabled: cfg.miniqmt.enabled,
      autoClickForbidden: true,
      cryptoExecutionForbidden: !ed.features.crypto,
    },
  };
}

function saveExecutionSlotConfig(patch = {}) {
  const cur = loadRawSlotConfig();
  const incoming = patch && typeof patch.miniqmt === 'object' ? patch.miniqmt : patch || {};

  if (incoming.mode && !['plan_card_only', 'miniqmt_local_slot'].includes(String(incoming.mode))) {
    throw new Error('仅支持 plan_card_only（半自动计划卡）或 miniqmt_local_slot（券商官方 MiniQMT 本地合规槽位）');
  }
  if (incoming.accountType && String(incoming.accountType).toUpperCase() !== 'STOCK') {
    throw new Error('国内合规槽位仅支持 A 股现货账户 (STOCK)');
  }

  const nextEnabled =
    typeof incoming.enabled === 'boolean'
      ? incoming.enabled
      : incoming.mode === 'miniqmt_local_slot'
      ? true
      : incoming.mode === 'plan_card_only'
      ? false
      : cur.miniqmt.enabled;

  const next = {
    ...cur.miniqmt,
    enabled: nextEnabled,
    mode: nextEnabled ? 'miniqmt_local_slot' : 'plan_card_only',
    userdataMiniPath:
      typeof incoming.userdataMiniPath === 'string'
        ? incoming.userdataMiniPath.trim()
        : cur.miniqmt.userdataMiniPath,
    accountType: 'STOCK',
    readOnlyConfirmLock:
      typeof incoming.readOnlyConfirmLock === 'boolean'
        ? incoming.readOnlyConfirmLock
        : cur.miniqmt.readOnlyConfirmLock,
    notes: typeof incoming.notes === 'string' ? incoming.notes.trim().slice(0, 300) : cur.miniqmt.notes,
  };

  if (incoming.clearAccountId) {
    next.accountId = '';
  } else if (typeof incoming.accountId === 'string') {
    const trimmed = incoming.accountId.trim();
    if (trimmed && trimmed !== maskAccountId(cur.miniqmt.accountId)) {
      next.accountId = trimmed;
    }
  }

  const toWrite = {
    version: 1,
    updatedAt: new Date().toISOString(),
    miniqmt: {
      ...next,
      accountId: next.accountId ? encryptSecret(next.accountId) : '',
    },
  };
  atomicWriteFileSync(SLOT_CONFIG_PATH, JSON.stringify(toWrite, null, 2) + '\n', 'utf8', { mode: 0o600 });
  return getSafeExecutionSlotState();
}

function probeXtquantModuleAsync(pythonExe) {
  return new Promise((resolve) => {
    try {
      execFile(
        pythonExe,
        ['-B', '-c', 'import importlib.util; print("OK" if importlib.util.find_spec("xtquant") else "NO")'],
        { encoding: 'utf8', timeout: 4000, windowsHide: true },
        (err, stdout) => {
          resolve(!err && String(stdout || '').trim() === 'OK');
        }
      );
    } catch {
      resolve(false);
    }
  });
}

async function probeMiniQmtSlot(draft = {}) {
  const cur = loadRawSlotConfig();
  const mq = draft && typeof draft.miniqmt === 'object' ? draft.miniqmt : draft || {};
  const enabled = typeof mq.enabled === 'boolean' ? mq.enabled : cur.miniqmt.enabled;
  const userdataMiniPath =
    typeof mq.userdataMiniPath === 'string' ? mq.userdataMiniPath.trim() : cur.miniqmt.userdataMiniPath;

  if (!enabled) {
    return {
      ok: false,
      ready: false,
      status: 'disabled',
      pathExists: false,
      xtquantInstalled: false,
      message:
        'MiniQMT 本地合规插件槽位默认关闭（当前仅使用模拟回测与 A 股半自动交易计划卡）。如需对接您本人已开通的券商官方极简版 QMT，请先开启槽位并填写 userdata_mini 路径。',
    };
  }

  const pathExists = Boolean(userdataMiniPath && fs.existsSync(userdataMiniPath));
  let xtquantInstalled = false;
  let pythonReady = false;
  try {
    const py = resolvePythonExecutable();
    if (py && py.found) {
      pythonReady = true;
      xtquantInstalled = await probeXtquantModuleAsync(py.executable);
    }
  } catch {
    xtquantInstalled = false;
  }

  const ready = pathExists && xtquantInstalled;
  const missing = [];
  if (!pathExists) missing.push(userdataMiniPath ? '未找到指定的本机 userdata_mini 目录' : '尚未填写券商官方 QMT 的 userdata_mini 目录路径');
  if (!xtquantInstalled) missing.push('当前 Python 环境未安装用户自购券商提供的 xtquant 包');

  return {
    ok: ready,
    ready,
    status: ready ? 'ready' : 'incomplete',
    pathExists,
    xtquantInstalled,
    pythonReady,
    message: ready
      ? '本机 MiniQMT (xtquant) 合规槽位前置检测通过：userdata_mini 目录与 xtquant 模块均已就绪（只读核对与计划导出模式）。'
      : `MiniQMT 本地槽位尚未就绪：${missing.join('；')}。本软件不内置券商客户端，请使用券商官方极简版 QMT 并按需自配。`,
  };
}

module.exports = {
  SLOT_CONFIG_PATH,
  inferAShareBoard,
  calculateAShareTradePlan,
  simulateTradePlanBootstrap,
  runTradePlanBootstrapCheck,
  getSafeExecutionSlotState,
  saveExecutionSlotConfig,
  probeMiniQmtSlot,
};
