'use strict';

/**
 * 零幻觉「实盘行为硬事实画像」确定性聚合引擎（0 LLM Token · 100% 纯读）
 *
 * 从当前工作空间的交易账本、自选配置、否决池与台账复盘中确定性提炼：
 * 1. 实盘平仓胜率、盈亏比/R倍数、高胜率方法论卡片 Top3、高频亏钱行为错因 Top3（多币种分币种绝不混加）；
 * 2. 止损设定覆盖率与当前持仓数；
 * 3. 自选高频分组与核心观察标的 Top8；
 * 4. 近期复盘平均分趋势与高频否决教训。
 */

const fs = require('node:fs');
const path = require('node:path');
const { getActiveProjectRootReadOnly, workspaceStateFileReadOnly } = require('../app-paths.cjs');
const { nowOffsetISO } = require('./memory-schema.cjs');

let profileCache = { key: '', ts: 0, data: null };

function invalidateBehavioralProfileCache() {
  profileCache = { key: '', ts: 0, data: null };
}

function readJsonQuiet(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function formatByCurrencyMap(byCurrency) {
  if (!byCurrency || typeof byCurrency !== 'object') return '';
  const parts = Object.entries(byCurrency)
    .filter(([, v]) => Number.isFinite(Number(v)) && Number(v) !== 0)
    .map(([ccy, v]) => `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(0)} ${ccy}`);
  return parts.join(' / ');
}

async function computeBehavioralHardProfile(opts = {}) {
  const wsKey = path.resolve(getActiveProjectRootReadOnly());
  if (!opts.forceRefresh && profileCache.data && profileCache.key === wsKey && Date.now() - profileCache.ts < 60000) {
    return profileCache.data;
  }

  let tradeSummary = {
    available: false,
    accountFilter: 'real',
    totalTrades: 0,
    closedCount: 0,
    openHoldingsCount: 0,
    trackedStopCount: 0,
    stopCoveragePct: null,
    winRatePct: null,
    avgR: null,
    hasMixedCurrencies: false,
    topCards: [],
    topMistakes: [],
  };

  try {
    const ledgerPath = workspaceStateFileReadOnly('trade-ledger.local.json');
    if (fs.existsSync(ledgerPath)) {
      const { computeTradeLedgerAnalytics } = require('../trade-ledger.cjs');
      const ws = opts.workspace || null;
      const analytics = await computeTradeLedgerAnalytics(ws, {
        withMarketData: false,
        accountFilter: opts.accountFilter || 'real',
      });
      const holdings = Array.isArray(analytics.holdings) ? analytics.holdings : [];
      const trackedStopCount = holdings.filter((h) => h.stopLossPrice != null && h.stopLossPrice > 0).length;
      const topCards = (analytics.cardAttribution || [])
        .filter((c) => c.cardId && c.cardId !== '未标卡' && c.count >= 1)
        .slice(0, 3)
        .map((c) => ({
          cardId: c.cardId,
          cardTitle: c.cardTitle,
          count: c.count,
          winRatePct: c.winRatePct,
          avgR: c.avgR,
          totalPnl: c.totalPnl,
          currency: c.currency || null,
          byCurrencyText: formatByCurrencyMap(c.byCurrency),
        }));
      const topMistakes = (analytics.mistakeAttribution || [])
        .filter((m) => !m.isDiscipline && m.count >= 1)
        .slice(0, 3)
        .map((m) => ({
          tag: m.tag,
          count: m.count,
          winRatePct: m.winRatePct,
          lossCost: m.lossCost,
          currency: m.currency || null,
          lossByCurrencyText: formatByCurrencyMap(m.lossByCurrency || m.byCurrency),
        }));

      tradeSummary = {
        available: (analytics.kpi?.totalTrades || 0) > 0,
        accountFilter: analytics.accountFilter || 'real',
        totalTrades: analytics.kpi?.totalTrades || 0,
        closedCount: analytics.kpi?.closedCount || 0,
        openHoldingsCount: holdings.length,
        trackedStopCount,
        stopCoveragePct: holdings.length > 0 ? Math.round((trackedStopCount / holdings.length) * 100) : null,
        winRatePct: analytics.kpi?.winRatePct ?? null,
        avgR: analytics.kpi?.avgR ?? null,
        hasMixedCurrencies: Boolean(analytics.hasMixedCurrencies),
        topCards,
        topMistakes,
      };
    }
  } catch {
    // non-fatal, pure-read fallback
  }

  // 自选高频关注分组与核心标的（100% 纯读，不写盘）
  let watchlistFocus = {
    totalCount: 0,
    topGroups: [],
    topSymbols: [],
  };
  try {
    const wlPath = workspaceStateFileReadOnly('watchlist.local.json');
    const wl = readJsonQuiet(wlPath);
    const items = Array.isArray(wl?.items) ? wl.items : [];
    const groupCounts = new Map();
    for (const it of items) {
      const g = String(it?.group || '未分组').trim();
      if (g) groupCounts.set(g, (groupCounts.get(g) || 0) + 1);
    }
    watchlistFocus = {
      totalCount: items.length,
      topGroups: [...groupCounts.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([name, count]) => ({ name, count })),
      topSymbols: items.slice(0, 8).map((x) => `${x.name || x.code}(${x.code})`),
    };
  } catch {
    // ignore
  }

  // 近期复盘趋势与否决池教训（100% 纯读）
  let reviewTrend = {
    dailyCount: 0,
    recentAvgScore: null,
    latestDate: null,
    vetoCount: 0,
    recentVetoReasons: [],
  };
  try {
    const ws = opts.workspace || null;
    const reviews = Array.isArray(ws?.ledger?.dailyReviews) ? ws.ledger.dailyReviews : [];
    const scored = reviews.slice(0, 5).map((r) => Number(r.score)).filter((n) => Number.isFinite(n));
    const vetoPath = workspaceStateFileReadOnly('veto-ledger.local.json');
    const vetoData = readJsonQuiet(vetoPath);
    const vetos = Array.isArray(vetoData?.items) ? vetoData.items : [];
    reviewTrend = {
      dailyCount: reviews.length,
      recentAvgScore: scored.length > 0 ? Number((scored.reduce((a, b) => a + b, 0) / scored.length).toFixed(1)) : null,
      latestDate: reviews[0]?.date || null,
      vetoCount: vetos.length,
      recentVetoReasons: vetos
        .slice(0, 3)
        .map((v) => `${v.name || v.code}: ${String(v.reason || '').slice(0, 32)}`)
        .filter(Boolean),
    };
  } catch {
    // ignore
  }

  // 组装严格无幻觉的紧凑提示词摘要（<= 380 字）
  const lines = [];
  if (tradeSummary.available) {
    const parts = [`实盘记录 ${tradeSummary.totalTrades} 笔（已平仓 ${tradeSummary.closedCount} 笔`];
    if (tradeSummary.winRatePct != null) parts[0] += `，胜率 ${tradeSummary.winRatePct}%`;
    if (tradeSummary.avgR != null) parts[0] += `，均R ${tradeSummary.avgR}`;
    parts[0] += '）';
    if (tradeSummary.openHoldingsCount > 0) {
      parts.push(`在途持仓 ${tradeSummary.openHoldingsCount} 只（设硬止损 ${tradeSummary.trackedStopCount}/${tradeSummary.openHoldingsCount}）`);
    }
    lines.push(`- 实盘概况：${parts.join('；')}`);
    if (tradeSummary.topCards.length > 0) {
      lines.push(
        `- 高频实战卡片：${tradeSummary.topCards
          .map((c) => `卡${c.cardId}(n=${c.count},胜率${c.winRatePct}%${c.avgR != null ? `,R=${c.avgR}` : ''})`)
          .join(' / ')}`
      );
    }
    if (tradeSummary.topMistakes.length > 0) {
      lines.push(
        `- 近期高频坏习惯错因：${tradeSummary.topMistakes
          .map((m) => `${m.tag}(n=${m.count}${m.lossByCurrencyText ? `,${m.lossByCurrencyText}` : ''})`)
          .join(' / ')}`
      );
    }
  }
  if (watchlistFocus.totalCount > 0) {
    const grpText = watchlistFocus.topGroups.map((g) => `${g.name}(${g.count})`).join('、');
    lines.push(`- 自选聚焦（共${watchlistFocus.totalCount}只）：${grpText || watchlistFocus.topSymbols.slice(0, 4).join('、')}`);
  }
  if (reviewTrend.dailyCount > 0 && reviewTrend.recentAvgScore != null) {
    lines.push(`- 近期复盘节奏：近5篇均分 ${reviewTrend.recentAvgScore}（最新 ${reviewTrend.latestDate}）`);
  }

  const result = {
    computedAt: nowOffsetISO(),
    workspaceKey: wsKey,
    tradeSummary,
    watchlistFocus,
    reviewTrend,
    hasHardStats: lines.length > 0,
    promptSummary: lines.join('\n').slice(0, 420),
  };

  profileCache = { key: wsKey, ts: Date.now(), data: result };
  return result;
}

module.exports = {
  computeBehavioralHardProfile,
  invalidateBehavioralProfileCache,
};
