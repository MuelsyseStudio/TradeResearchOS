import type { KlineTimeframe, TechnicalAnalysisResponse, WatchlistIntradayData } from '../types';
import type { EvidenceSnapshotCreatePayload } from '../types/phase1-evidence';

type Technical = TechnicalAnalysisResponse & {
  adjustMode?: string;
  adjust?: string;
  quoteMeta?: TechnicalAnalysisResponse['quoteMeta'] & { asOf?: string };
};
type Intraday = WatchlistIntradayData & { source?: string; tradeDateVerified?: boolean };

function marketTime(tradeDate?: string | null, timestamp?: string | null) {
  if (timestamp && /^\d{4}-\d{2}-\d{2}/.test(timestamp)) return timestamp;
  if (tradeDate && timestamp && /^\d{2}:\d{2}/.test(timestamp)) return `${tradeDate} ${timestamp}`;
  return tradeDate || null;
}

export function chartEvidenceAtCapture(
  tech: Technical, intraday: Intraday | null, tab: 'kline' | 'intraday', timeframe: KlineTimeframe, capturedAt: string
): EvidenceSnapshotCreatePayload {
  const target = tech.target;
  const common = {
    symbol: target.secuCode || target.code || target.secid, code: target.code, secid: target.secid,
    name: target.name, market: target.marketKind, timeframe: tab === 'intraday' ? tab : timeframe, capturedAt,
  };
  if (tab === 'intraday') {
    const point = intraday?.available ? intraday.points.at(-1) : null;
    const tradeDate = intraday?.tradeDateVerified !== false ? intraday?.tradeDate : null;
    return {
      ...common,
      marketAsOf: point && tradeDate ? marketTime(tradeDate, intraday?.lastTime || point.t) : null,
      adjustMode: null,
      dataSource: point ? intraday?.source || null : null,
      priceLevels: null,
      quoteSnapshot: point ? {
        price: point.p, currency: target.currency, preClose: intraday?.preClose ?? null,
        averagePrice: point.a ?? null, volume: point.v ?? null,
      } : null,
    };
  }

  const { quoteMeta, indicators: ind, levels } = tech;
  const lastBar = tech.klines?.at(-1)?.date || null;
  const quoteDate = quoteMeta?.verified ? quoteMeta.tradeDate : null;
  const quoteTime = quoteMeta?.verified ? quoteMeta.quoteTime || quoteMeta.asOf : null;
  // The server's observedAt is a collection time. Only exchange times and recorded bars can date the market.
  const marketAsOf = marketTime(quoteDate, quoteTime) || lastBar;
  const firstLevels = (items: typeof levels.supports) =>
    items.slice(0, 4).map(({ code, primaryLabel, price, distPct }) => ({ code, primaryLabel, price, distPct }));
  return {
    ...common,
    marketAsOf,
    adjustMode: tech.adjustMode || tech.adjust || null,
    dataSource: quoteMeta?.source || null,
    extraMeta: {
      lastBarAt: lastBar, quoteObservedAt: quoteMeta?.observedAt || null, quoteTradeDate: quoteDate || null,
      ...(quoteMeta?.supplementalTicker ? { supplementalTicker: { ...quoteMeta.supplementalTicker } } : {}),
    },
    priceLevels: levels ? {
      supports: firstLevels(levels.supports || []), resistances: firstLevels(levels.resistances || []),
      poc: levels.volumeProfile?.poc ?? null, turtleStop2N: levels.turtleStop2N, rewardRiskRatio: levels.rewardRiskRatio,
    } : null,
    quoteSnapshot: ind ? {
      price: ind.price, pct: ind.pct, currency: target.currency,
      ma5: ind.ma5, ma20: ind.ma20, ma5BiasPct: ind.ma5BiasPct, rsi6: ind.rsi6, rsi14: ind.rsi14,
      macdHist: ind.macdHist, volRatio5d: ind.volRatio5d, atrPct: ind.atrPct, trendRegime: ind.trendRegime,
      verified: quoteMeta?.verified ?? null,
    } : null,
  };
}

interface TurnMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  replyTo?: string;
  evidence?: EvidenceSnapshotCreatePayload;
  model?: string;
  providerLabel?: string;
  visionMode?: string;
  analyzedAt?: string;
  keyTelemetry?: Record<string, unknown>;
}

export const missingQuestionImageMessage = '该轮提问没有可保存的原图，无法转交图表证据。可在图表载入后重新提问。';

export function linkedAnswerEvidence(
  messages: TurnMessage[], answerId: string, secid: string
): EvidenceSnapshotCreatePayload {
  const answer = messages.find(item => item.id === answerId && item.role === 'assistant');
  const question = messages.find(item => item.id === answer?.replyTo && item.role === 'user');
  const evidence = question?.evidence;
  if (!answer || !question || !evidence || evidence.secid !== secid) {
    throw new Error('该回答缺少匹配的原始图表记录，请重新提问。');
  }
  if (!evidence.imageDataUrl) throw new Error(missingQuestionImageMessage);
  return {
    ...evidence,
    selectedQuestion: question.content,
    selectedAnswer: answer.content,
    extraMeta: {
      ...evidence.extraMeta, origin: 'question', visionMode: answer.visionMode ?? null,
      model: answer.model ?? null, providerLabel: answer.providerLabel ?? null,
      analysisCompletedAt: answer.analyzedAt ?? null, analysisTelemetry: answer.keyTelemetry ?? null,
    },
  };
}
