import React from 'react';
import {
  AlertTriangle,
  Calculator,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  FileText,
  Flame,
  Loader2,
  Moon,
  Radio,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  Sparkles,
} from 'lucide-react';
import { AiProviderPicker } from '../../components/AiProviderPicker';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import type {
  AiProvider,
  AiSafeConfig,
  CatalystValuationEstimateResult,
  CatalystValuationModelType,
  EveningBoardResponse,
  EveningEventCard,
} from '../../types';
import { CatalystValuationDrawer } from './CatalystValuationDrawer';
import {
  EVENING_THEME,
  shiftIsoDate,
  type EveningDirectionFilter,
} from './intelHubHelpers';

export interface EveningCatalystBoardPanelProps {
  eveningDate: string;
  onChangeEveningDate: (next: string) => void;
  eveningBoard: EveningBoardResponse | null;
  loadingEveningBoard: boolean;
  refreshingCatalyst: boolean;
  generatingEveningBoard: boolean;
  exportingEveningHtml: boolean;
  stagingCardId: string | null;
  eveningDirectionFilter: EveningDirectionFilter;
  onChangeDirectionFilter: (next: EveningDirectionFilter) => void;
  sseCatalystNotice: { date: string; stage: string; ts?: string } | null;
  provider: AiProvider;
  aiConfig: AiSafeConfig | null;
  onChangeProvider: (p: AiProvider) => void;
  onOpenAiSettings: () => void;
  onJumpToDailyReview?: (date: string) => void;
  onRefreshCatalyst: () => void;
  onGenerateBoard: () => void;
  onExportHtml: (saveToDisk: boolean) => void;
  onLoadCardIntoCalculator: (card: EveningEventCard) => void;
  onStageCardToCognition: (card: EveningEventCard) => void;
  isReplaying: boolean;
  asOfDate: string | null;
  // Valuation calculator props
  calcContainerRef: React.RefObject<HTMLDivElement | null>;
  calcModelType: CatalystValuationModelType;
  calcStockName: string;
  calcStockCode: string;
  calcBaseCapYi: number;
  calcParams: Record<string, number>;
  calcDisclosedFacts: string[];
  newFactInput: string;
  calcEstimate: CatalystValuationEstimateResult | null;
  calcLoading: boolean;
  calcError: string | null;
  onSwitchCalcModel: (nextModel: CatalystValuationModelType) => void;
  onChangeStockName: (val: string) => void;
  onChangeStockCode: (val: string) => void;
  onChangeBaseCapYi: (val: number) => void;
  onUpdateParam: (key: string, val: number) => void;
  onChangeNewFactInput: (val: string) => void;
  onAddDisclosedFact: () => void;
  onRecomputeValuation: () => void;
}

export const EveningCatalystBoardPanel: React.FC<EveningCatalystBoardPanelProps> = ({
  eveningDate,
  onChangeEveningDate,
  eveningBoard,
  loadingEveningBoard,
  refreshingCatalyst,
  generatingEveningBoard,
  exportingEveningHtml,
  stagingCardId,
  eveningDirectionFilter,
  onChangeDirectionFilter,
  sseCatalystNotice,
  provider,
  aiConfig,
  onChangeProvider,
  onOpenAiSettings,
  onJumpToDailyReview,
  onRefreshCatalyst,
  onGenerateBoard,
  onExportHtml,
  onLoadCardIntoCalculator,
  onStageCardToCognition,
  isReplaying,
  asOfDate,
  calcContainerRef,
  calcModelType,
  calcStockName,
  calcStockCode,
  calcBaseCapYi,
  calcParams,
  calcDisclosedFacts,
  newFactInput,
  calcEstimate,
  calcLoading,
  calcError,
  onSwitchCalcModel,
  onChangeStockName,
  onChangeStockCode,
  onChangeBaseCapYi,
  onUpdateParam,
  onChangeNewFactInput,
  onAddDisclosedFact,
  onRecomputeValuation,
}) => {
  const { t, pctColor, colorConvention } = useI18n();

  const board = eveningBoard;
  const stage = board?.stage || board?.catalystSummary?.stage || 'post_close_preliminary';
  const isComplete = stage === 'evening_complete';
  const radarItems = Array.isArray(board?.heatDivergenceRadar) ? board.heatDivergenceRadar : [];
  const riskAlerts = Array.isArray(board?.riskHedgeFeed)
    ? board.riskHedgeFeed
    : Array.isArray(board?.riskHedgeAlerts)
    ? board.riskHedgeAlerts
    : [];
  const allCards = Array.isArray(board?.eventCards) ? board.eventCards : [];
  const filteredCards = allCards.filter((card) => {
    if (eveningDirectionFilter === 'all') return true;
    const cardTier = String(card.evidenceTier || card.tier || '').toUpperCase();
    if (eveningDirectionFilter === 'tier_b') return cardTier.startsWith('B');
    return String(card.direction || '').includes(eveningDirectionFilter);
  });

  const fmtPctSigned = (v: number | null | undefined) =>
    v == null || !Number.isFinite(Number(v)) ? '--' : `${Number(v) > 0 ? '+' : ''}${Number(v).toFixed(2)}%`;

  const canStepNext = !isReplaying || !asOfDate || shiftIsoDate(eveningDate, 1) <= asOfDate;

  const translateDirection = (dir: string) => {
    if (dir.includes('利好')) return t(dir, 'Bullish');
    if (dir.includes('利空')) return t(dir, 'Bearish');
    if (dir.includes('关注')) return t(dir, 'Watch');
    return dir;
  };

  return (
    <div
      style={{
        background: EVENING_THEME.bg,
        color: EVENING_THEME.text,
        borderRadius: 12,
        border: `1px solid ${EVENING_THEME.border}`,
        padding: '18px 20px',
        display: 'flex',
        flexDirection: 'column',
        gap: 16,
      }}
    >
      {isReplaying && asOfDate && (
        <ReplayMuteNotice
          moduleName={t('晚间催化定价看板', 'Evening Catalyst Pricing Board')}
          supportLevel="archived_packet"
          reason={t(
            `历史回溯模式（截面日 ${asOfDate}）：日期选择器已锁定 ≤ ${asOfDate}，未来事件卡、风险预警、实时催化池刷新及 SSE 推送已自动截断静默。`,
            `Historical Replay (As-Of ${asOfDate}): date picker is locked to ≤ ${asOfDate}; future event cards, risk alerts, live pool refresh & SSE notices are muted.`
          )}
        />
      )}

      {/* 1. 顶部指挥头：日期切换 + 阶段状态 + SSE 实时徽章 + 刷新/LLM生成/导出HTML */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
          paddingBottom: 14,
          borderBottom: `1px solid ${EVENING_THEME.border}`,
        }}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Moon size={18} color={EVENING_THEME.gold} />
            <h2 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: EVENING_THEME.gold, letterSpacing: '0.02em' }}>
              {t('晚间调研纪要 & 三情景增量市值定价看板', 'Evening Catalyst Brief & 3-Scenario Pricing Board')}
            </h2>
            <span
              className="mono"
              style={{
                fontSize: 11,
                padding: '2px 8px',
                borderRadius: 4,
                background: isComplete ? EVENING_THEME.emeraldSoft : EVENING_THEME.goldSoft,
                color: isComplete ? EVENING_THEME.emerald : EVENING_THEME.gold,
                border: `1px solid ${isComplete ? EVENING_THEME.emeraldBorder : EVENING_THEME.goldBorder}`,
                fontWeight: 700,
              }}
            >
              {isComplete
                ? t('晚间完整版 · 含归档催化', 'Evening Complete · With Archived Feeds')
                : t('盘后初版 · 昨夜归档+实时电报', 'Post-Close Preliminary · Overnight + Wire')}
            </span>
            {!isReplaying && sseCatalystNotice && (
              <button
                type="button"
                onClick={onRefreshCatalyst}
                style={{
                  cursor: 'pointer',
                  fontSize: 11,
                  padding: '2px 9px',
                  borderRadius: 999,
                  background: EVENING_THEME.crimsonSoft,
                  color: EVENING_THEME.crimson,
                  border: `1px solid ${EVENING_THEME.crimson}`,
                  fontWeight: 700,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
                title={t('SSE 检测到最新催化池落盘，点击立即增量刷新', 'SSE detected updated catalyst pool; click to refresh')}
              >
                <Radio size={11} />
                {t(
                  `SSE 实时推送：${sseCatalystNotice.date} 最新催化已就绪 · 点击刷新`,
                  `SSE Live: ${sseCatalystNotice.date} catalyst pool ready · Refresh`
                )}
              </button>
            )}
          </div>
          <div style={{ fontSize: 12, color: EVENING_THEME.sub, display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <span>
              {t(
                '19:30 日切全天候催化池 · 热度×涨跌背离雷达零 LLM 秒出 · 估值算术 100% 确定性计算',
                '19:30 cutoff catalyst pool · Zero-LLM heat×price divergence radar · 100% deterministic valuation math'
              )}
            </span>
            {(board?.pitAudit?.pitCutoff || board?.catalystSummary?.pitCutoff) && (
              <span className="mono" style={{ color: EVENING_THEME.muted, fontSize: 11 }}>
                PIT Cutoff: {board?.pitAudit?.pitCutoff || board?.catalystSummary?.pitCutoff}
              </span>
            )}
          </div>
        </div>

        {/* 日期与主操作组 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <div
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              background: EVENING_THEME.card,
              border: `1px solid ${EVENING_THEME.borderStrong}`,
              borderRadius: 6,
              overflow: 'hidden',
            }}
          >
            <button
              type="button"
              onClick={() => onChangeEveningDate(shiftIsoDate(eveningDate, -1))}
              style={{
                background: 'transparent',
                border: 'none',
                color: EVENING_THEME.sub,
                padding: '5px 7px',
                cursor: 'pointer',
              }}
              title={t('前一日', 'Previous Day')}
            >
              <ChevronLeft size={14} />
            </button>
            <input
              type="date"
              value={eveningDate}
              max={isReplaying && asOfDate ? asOfDate : undefined}
              onChange={(e) => {
                const v = e.target.value;
                if (!v) return;
                if (isReplaying && asOfDate && v > asOfDate) {
                  onChangeEveningDate(asOfDate);
                } else {
                  onChangeEveningDate(v);
                }
              }}
              className="mono"
              style={{
                background: 'transparent',
                border: 'none',
                color: EVENING_THEME.text,
                fontSize: 12,
                padding: '4px 6px',
                outline: 'none',
              }}
            />
            <button
              type="button"
              disabled={!canStepNext}
              onClick={() => canStepNext && onChangeEveningDate(shiftIsoDate(eveningDate, 1))}
              style={{
                background: 'transparent',
                border: 'none',
                color: EVENING_THEME.sub,
                padding: '5px 7px',
                cursor: canStepNext ? 'pointer' : 'not-allowed',
                opacity: canStepNext ? 1 : 0.4,
              }}
              title={
                canStepNext
                  ? t('后一日', 'Next Day')
                  : t(`历史回溯已锁定截面 ≤ ${asOfDate}`, `Replay locked to ≤ ${asOfDate}`)
              }
            >
              <ChevronRight size={14} />
            </button>
          </div>

          {onJumpToDailyReview && (
            <button
              type="button"
              onClick={() => onJumpToDailyReview(eveningDate)}
              style={{
                background: EVENING_THEME.card,
                color: EVENING_THEME.text,
                border: `1px solid ${EVENING_THEME.borderStrong}`,
                borderRadius: 6,
                padding: '5px 10px',
                fontSize: 12,
                cursor: 'pointer',
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
              }}
              title={t('跳转回台账查看同日复盘', 'Jump to Daily Review in Ledger for this date')}
            >
              <FileText size={13} /> {t('配对日度复盘', 'Paired Daily Review')}
            </button>
          )}

          <button
            type="button"
            disabled={refreshingCatalyst || isReplaying}
            onClick={onRefreshCatalyst}
            style={{
              background: EVENING_THEME.cardAlt,
              color: EVENING_THEME.gold,
              border: `1px solid ${EVENING_THEME.goldBorder}`,
              borderRadius: 6,
              padding: '5px 11px',
              fontSize: 12,
              fontWeight: 600,
              opacity: isReplaying ? 0.45 : 1,
              cursor: isReplaying ? 'not-allowed' : refreshingCatalyst ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
            title={
              isReplaying
                ? t('历史回溯态下禁止拉取实时催化池', 'Live catalyst pool refresh disabled during replay')
                : t('增量刷新当日催化池（20:00 归档后一键刷新）', 'Incrementally refresh catalyst pool')
            }
          >
            <RefreshCw size={12} className={refreshingCatalyst ? 'spin' : ''} />
            {refreshingCatalyst
              ? t('增量刷新中...', 'Refreshing...')
              : t('增量刷新催化池（20:00 归档后一键刷新）', 'Refresh Catalyst Pool')}
          </button>

          <AiProviderPicker
            value={provider}
            config={aiConfig}
            onChange={onChangeProvider}
            onOpenSettings={onOpenAiSettings}
          />

          <button
            type="button"
            disabled={generatingEveningBoard || isReplaying}
            onClick={onGenerateBoard}
            style={{
              background: EVENING_THEME.goldFill,
              color: EVENING_THEME.goldInk,
              border: 'none',
              borderRadius: 6,
              padding: '6px 12px',
              fontSize: 12,
              fontWeight: 800,
              opacity: isReplaying ? 0.45 : 1,
              cursor: isReplaying ? 'not-allowed' : generatingEveningBoard ? 'wait' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
            title={
              isReplaying
                ? t('历史回溯态下禁止重新生成晚间定价看板', 'Generating live board is disabled during replay')
                : undefined
            }
          >
            {generatingEveningBoard ? <Loader2 size={13} className="spin" /> : <Sparkles size={13} />}
            {generatingEveningBoard
              ? t('单次 LLM 提纯中...', 'Distilling via LLM...')
              : t('生成晚间定价看板（单次 LLM）', 'Generate Pricing Board (1× LLM)')}
          </button>

          <button
            type="button"
            disabled={exportingEveningHtml || !board}
            onClick={() => onExportHtml(false)}
            style={{
              background: EVENING_THEME.card,
              color: EVENING_THEME.text,
              border: `1px solid ${EVENING_THEME.borderStrong}`,
              borderRadius: 6,
              padding: '5px 10px',
              fontSize: 12,
              cursor: exportingEveningHtml || !board ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 5,
            }}
            title={t('下载零外链独立 HTML 单文件', 'Download self-contained standalone HTML file')}
          >
            <Download size={13} /> {t('导出独立 HTML', 'Export HTML')}
          </button>
          <button
            type="button"
            disabled={exportingEveningHtml || !board}
            onClick={() => onExportHtml(true)}
            style={{
              background: EVENING_THEME.card,
              color: EVENING_THEME.sub,
              border: `1px solid ${EVENING_THEME.border}`,
              borderRadius: 6,
              padding: '5px 9px',
              fontSize: 11.5,
              cursor: exportingEveningHtml || !board ? 'not-allowed' : 'pointer',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 4,
            }}
            title={t('保存到本地项目目录 复盘简报HTML/', 'Save standalone HTML to local project folder')}
          >
            <Save size={12} /> {t('存盘', 'Save')}
          </button>
        </div>
      </div>

      {loadingEveningBoard && !board && (
        <div style={{ padding: 36, textAlign: 'center', color: EVENING_THEME.sub, fontSize: 13 }}>
          <Loader2 size={18} className="spin" style={{ marginRight: 8, verticalAlign: -3 }} />
          {t(
            `正在加载 ${eveningDate} 全天候催化池与零 LLM 背离雷达...`,
            `Loading ${eveningDate} catalyst pool & zero-LLM divergence radar...`
          )}
        </div>
      )}

      {/* 2. 零 LLM 秒出双区块：舆情热度 TOP10 × 核心股涨跌背离雷达 + 同日减持/问询/澄清红框对冲 */}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1.55fr) minmax(0, 1fr)', gap: 14 }}>
        {/* 左侧：热度 TOP10 × 核心股涨跌背离雷达 */}
        <div
          style={{
            background: EVENING_THEME.card,
            border: `1px solid ${EVENING_THEME.border}`,
            borderRadius: 10,
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '10px 14px',
              borderBottom: `1px solid ${EVENING_THEME.border}`,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
              <Flame size={15} color={EVENING_THEME.gold} />
              <strong style={{ fontSize: 13.5, color: EVENING_THEME.text }}>
                {t('舆情热度 TOP10 × 核心股当日涨跌背离雷达', 'Sentiment Heat TOP10 × Core Stock Divergence Radar')}
              </strong>
              <span
                className="mono"
                style={{
                  fontSize: 10.5,
                  padding: '1px 6px',
                  borderRadius: 4,
                  background: EVENING_THEME.navySoft,
                  color: EVENING_THEME.navy,
                  fontWeight: 700,
                }}
              >
                {t('零 LLM 秒出', 'Zero-LLM Instant')}
              </span>
            </div>
            <span style={{ fontSize: 11, color: EVENING_THEME.muted }}>
              {colorConvention === 'global_green_up'
                ? t('绿涨红跌 · 热度前5且核心股回调自动点亮预期差背离', 'Green-up/Red-down · Top-5 heat pullback highlights divergence')
                : t('红涨绿跌 · 热度前5且核心股回调自动点亮预期差背离', 'Red-up/Green-down · Top-5 heat pullback highlights divergence')}
            </span>
          </div>

          {radarItems.length === 0 ? (
            <div style={{ padding: '24px 16px', textAlign: 'center', color: EVENING_THEME.muted, fontSize: 12.5 }}>
              {t(
                '当前日期暂无催化热度统计，点击右上角「增量刷新催化池」即可基于 19:30 日切全量扫描生成。',
                'No catalyst heat stats for this date yet. Click "Refresh Catalyst Pool" to scan using the 19:30 cutoff.'
              )}
            </div>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
                <thead>
                  <tr style={{ background: EVENING_THEME.cardAlt, color: EVENING_THEME.muted, textAlign: 'left' }}>
                    <th style={{ padding: '7px 10px', width: 38 }}>#</th>
                    <th style={{ padding: '7px 10px' }}>{t('主线 / 细分题材', 'Theme / Sub-Sector')}</th>
                    <th style={{ padding: '7px 10px', width: 76 }}>{t('热度', 'Heat')}</th>
                    <th style={{ padding: '7px 10px' }}>{t('关联核心股当日表现', 'Core Stocks Daily Move')}</th>
                    <th style={{ padding: '7px 10px', width: 82 }}>{t('均涨幅', 'Avg %')}</th>
                    <th style={{ padding: '7px 10px', width: 138 }}>{t('预期差雷达', 'Divergence')}</th>
                  </tr>
                </thead>
                <tbody>
                  {radarItems.slice(0, 10).map((item, idx) => {
                    const isDiv = Boolean(item.divergenceAlert || item.divergenceBadge || item.isDivergent);
                    const stocks = item.coreStocks || item.representativeStocks || [];
                    const tier = String(item.tier || '').toUpperCase();
                    const mentions = item.mentionCount ?? item.mentions ?? item.heatScore ?? null;
                    const deduped = item.dedupedCount ?? item.uniqueCount ?? null;
                    return (
                      <tr
                        key={`${item.theme}-${idx}`}
                        style={{
                          borderTop: `1px solid ${EVENING_THEME.border}`,
                          background: isDiv ? EVENING_THEME.goldSoft : 'transparent',
                        }}
                      >
                        <td
                          className="mono"
                          style={{ padding: '8px 10px', color: idx < 3 ? EVENING_THEME.gold : EVENING_THEME.muted, fontWeight: 700 }}
                        >
                          {item.rank ?? idx + 1}
                        </td>
                        <td style={{ padding: '8px 10px' }}>
                          <div style={{ fontWeight: 700, color: EVENING_THEME.text, display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                            <span>{item.theme}</span>
                            {tier && (
                              <span
                                className="mono"
                                style={{
                                  fontSize: 10,
                                  padding: '0 5px',
                                  borderRadius: 3,
                                  background: tier.startsWith('A')
                                    ? EVENING_THEME.emeraldSoft
                                    : tier.startsWith('B')
                                    ? EVENING_THEME.goldSoft
                                    : EVENING_THEME.cardAlt,
                                  color: tier.startsWith('A')
                                    ? EVENING_THEME.emerald
                                    : tier.startsWith('B')
                                    ? EVENING_THEME.gold
                                    : EVENING_THEME.sub,
                                }}
                              >
                                {t(`${tier}类`, `Tier ${tier}`)}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="mono" style={{ padding: '8px 10px', color: EVENING_THEME.gold, fontWeight: 700 }}>
                          {mentions ?? deduped ?? '-'}
                          {deduped != null && mentions != null && deduped !== mentions && (
                            <span style={{ fontSize: 10, color: EVENING_THEME.muted, marginLeft: 3 }}>
                              {t(`(${deduped}条)`, `(${deduped})`)}
                            </span>
                          )}
                        </td>
                        <td style={{ padding: '8px 10px' }}>
                          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                            {stocks.length === 0 ? (
                              <span style={{ color: EVENING_THEME.muted }}>—</span>
                            ) : (
                              stocks.slice(0, 4).map((st, si) => (
                                <span
                                  key={`${st.name}-${si}`}
                                  className="mono"
                                  style={{
                                    fontSize: 11,
                                    padding: '1px 6px',
                                    borderRadius: 4,
                                    background: EVENING_THEME.cardAlt,
                                    border: `1px solid ${EVENING_THEME.border}`,
                                    color: EVENING_THEME.text,
                                  }}
                                >
                                  {st.name}{' '}
                                  <strong style={{ color: pctColor(st.pct) }}>{fmtPctSigned(st.pct)}</strong>
                                </span>
                              ))
                            )}
                          </div>
                        </td>
                        <td className="mono" style={{ padding: '8px 10px', fontWeight: 700, color: pctColor(item.avgCorePct) }}>
                          {fmtPctSigned(item.avgCorePct)}
                        </td>
                        <td style={{ padding: '8px 10px' }}>
                          {isDiv ? (
                            <span
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 4,
                                padding: '2px 7px',
                                borderRadius: 4,
                                background: EVENING_THEME.goldSoft,
                                border: `1px solid ${EVENING_THEME.gold}`,
                                color: EVENING_THEME.gold,
                                fontSize: 11,
                                fontWeight: 700,
                              }}
                              title={
                                item.divergenceNote ||
                                t(
                                  '高舆情热度叠加核心股当日逆势回调，存在显著预期差背离方向',
                                  'High sentiment heat paired with core stock pullback signals expectation-gap divergence'
                                )
                              }
                            >
                              {typeof item.divergenceBadge === 'string' && item.divergenceBadge
                                ? item.divergenceBadge
                                : `⚡ ${item.divergenceDirection || t('预期差背离', 'Divergence')}`}
                            </span>
                          ) : (
                            <span style={{ fontSize: 11, color: EVENING_THEME.muted }}>
                              {item.divergenceNote || t('价热同步', 'Aligned')}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* 右侧：同日减持 / 问询 / 澄清公告红框对冲 */}
        <div
          style={{
            background: EVENING_THEME.crimsonSoft,
            border: `1px solid ${EVENING_THEME.crimsonBorder}`,
            borderRadius: 10,
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
          }}
        >
          <div
            style={{
              padding: '10px 14px',
              borderBottom: `1px solid ${EVENING_THEME.crimsonBorder}`,
              background: EVENING_THEME.crimsonSoft,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: EVENING_THEME.crimson, fontWeight: 800, fontSize: 13 }}>
              <ShieldAlert size={15} color={EVENING_THEME.crimson} />
              {t('同日风险公告冷水对冲（HARD_VETO）', 'Same-Day Risk Filing Hedge (HARD_VETO)')}
            </div>
            <span className="mono" style={{ fontSize: 11.5, color: EVENING_THEME.crimson, fontWeight: 700 }}>
              {t(`${riskAlerts.length} 条预警`, `${riskAlerts.length} Alerts`)}
            </span>
          </div>
          <div style={{ padding: 12, display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 360, overflowY: 'auto' }}>
            {riskAlerts.length === 0 ? (
              <div style={{ fontSize: 12, color: EVENING_THEME.sub, padding: '16px 4px', textAlign: 'center' }}>
                {t(
                  '当日催化池中暂未命中减持 / 问询函 / 立案 / 营收极小澄清类硬风险公告。',
                  'No hard-risk filings (insider selloff, inquiry letter, investigation, minimal-revenue clarification) matched today.'
                )}
              </div>
            ) : (
              riskAlerts.map((alert, idx) => (
                <div
                  key={alert.id || idx}
                  style={{
                    padding: '9px 11px',
                    borderRadius: 7,
                    background: EVENING_THEME.card,
                    border: `1px solid ${EVENING_THEME.crimsonBorder}`,
                    fontSize: 12,
                    lineHeight: 1.48,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 4 }}>
                    <span style={{ fontWeight: 700, color: EVENING_THEME.crimson }}>
                      {alert.name || alert.code || t('关联标的', 'Related Stock')}
                      {alert.code && alert.name ? ` (${alert.code})` : ''}
                    </span>
                    <span
                      className="mono"
                      style={{
                        fontSize: 10.5,
                        padding: '1px 6px',
                        borderRadius: 4,
                        background: EVENING_THEME.crimsonSoft,
                        color: EVENING_THEME.crimson,
                        fontWeight: 700,
                      }}
                    >
                      {alert.riskType || (alert.matchedKeywords || alert.riskTags || [t('风险公告', 'Risk Filing')]).slice(0, 2).join('/')}
                    </span>
                  </div>
                  <div style={{ color: EVENING_THEME.text, fontWeight: 600 }}>{alert.title}</div>
                  {alert.summary && (
                    <div style={{ color: EVENING_THEME.sub, fontSize: 11.5, marginTop: 3 }}>{alert.summary}</div>
                  )}
                  <div className="mono" style={{ fontSize: 10.5, color: EVENING_THEME.muted, marginTop: 4 }}>
                    {alert.source || t('公告', 'Filing')} {alert.availableAt || alert.publishedAt ? `· ${alert.availableAt || alert.publishedAt}` : ''}
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* 3. Top 8–12 事件定价卡 */}
      <div
        style={{
          background: EVENING_THEME.card,
          border: `1px solid ${EVENING_THEME.border}`,
          borderRadius: 10,
          padding: '14px 16px',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
            marginBottom: 12,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Sparkles size={15} color={EVENING_THEME.gold} />
            <strong style={{ fontSize: 14, color: EVENING_THEME.text }}>
              {t(`晚间核心事件定价卡（Top ${allCards.length || '8–12'}）`, `Evening Event Pricing Cards (Top ${allCards.length || '8–12'})`)}
            </strong>
            {board?.llmMeta?.model && (
              <span className="mono" style={{ fontSize: 11, color: EVENING_THEME.muted }}>
                {board.llmMeta.provider?.toUpperCase()} · {board.llmMeta.model}
              </span>
            )}
          </div>

          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {(
              [
                ['all', t(`全部 (${allCards.length})`, `All (${allCards.length})`)],
                [
                  '利好',
                  t(
                    `利好 (${allCards.filter((c) => String(c.direction).includes('利好')).length})`,
                    `Bullish (${allCards.filter((c) => String(c.direction).includes('利好')).length})`
                  ),
                ],
                [
                  '利空',
                  t(
                    `利空 (${allCards.filter((c) => String(c.direction).includes('利空')).length})`,
                    `Bearish (${allCards.filter((c) => String(c.direction).includes('利空')).length})`
                  ),
                ],
                [
                  '关注',
                  t(
                    `关注 (${allCards.filter((c) => String(c.direction).includes('关注')).length})`,
                    `Watch (${allCards.filter((c) => String(c.direction).includes('关注')).length})`
                  ),
                ],
                [
                  'tier_b',
                  t(
                    `B类可推认知 (${allCards.filter((c) => String(c.evidenceTier || c.tier || '').toUpperCase().startsWith('B')).length})`,
                    `Tier-B Stageable (${allCards.filter((c) => String(c.evidenceTier || c.tier || '').toUpperCase().startsWith('B')).length})`
                  ),
                ],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => onChangeDirectionFilter(key)}
                style={{
                  padding: '3px 9px',
                  fontSize: 11.5,
                  borderRadius: 5,
                  cursor: 'pointer',
                  border: `1px solid ${eveningDirectionFilter === key ? EVENING_THEME.gold : EVENING_THEME.border}`,
                  background: eveningDirectionFilter === key ? EVENING_THEME.goldSoft : EVENING_THEME.cardAlt,
                  color: eveningDirectionFilter === key ? EVENING_THEME.gold : EVENING_THEME.sub,
                  fontWeight: eveningDirectionFilter === key ? 700 : 500,
                }}
              >
                {label}
              </button>
            ))}
          </div>
        </div>

        {filteredCards.length === 0 ? (
          <div
            style={{
              padding: '28px 16px',
              borderRadius: 8,
              border: `1px dashed ${EVENING_THEME.borderStrong}`,
              textAlign: 'center',
              color: EVENING_THEME.sub,
              fontSize: 12.5,
            }}
          >
            {allCards.length === 0 ? (
              <>
                {t(
                  '尚未执行当日单次 LLM 提纯。上方「舆情热度背离雷达」与「同日风险公告对冲」已零成本秒出；',
                  'Single-pass LLM distillation has not been run for this date yet. Heat divergence radar and risk hedges above are already available.'
                )}
                <br />
                {t('点击右上角 ', 'Click ')}
                <strong style={{ color: EVENING_THEME.gold }}>
                  {t('「生成晚间定价看板（单次 LLM）」', '"Generate Pricing Board (1× LLM)"')}
                </strong>
                {t(
                  ' 即可一键提炼 Top 8–12 事件卡、三段式智能点评与四类估值参数种子。',
                  ' above to extract Top 8–12 event cards, 3-part commentary, and valuation seeds.'
                )}
              </>
            ) : (
              t('当前筛选条件下暂无事件卡。', 'No event cards match the current filter.')
            )}
          </div>
        ) : (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))', gap: 12 }}>
            {filteredCards.map((card) => {
              const dir = String(card.direction || '关注');
              const isBull = dir.includes('利好');
              const isBear = dir.includes('利空');
              const accentColor = isBull ? EVENING_THEME.up : isBear ? EVENING_THEME.down : EVENING_THEME.gold;
              const accentSoft = isBull ? EVENING_THEME.upSoft : isBear ? EVENING_THEME.downSoft : EVENING_THEME.goldSoft;
              const tierUpper = String(card.evidenceTier || card.tier || '').trim().toUpperCase();
              const isTierA = tierUpper.startsWith('A');
              const isTierB = tierUpper.startsWith('B');
              const isCognitionEligible = isTierA || isTierB;
              const scRaw = card.smartCommentary || card.commentary;
              const commObj =
                scRaw && typeof scRaw === 'object'
                  ? {
                      marginalDelta: scRaw.marginalDelta || card.marginalDelta,
                      chainTransmission: scRaw.industryTransmission || scRaw.chainTransmission || card.chainTransmission,
                      expectationGapRisk: scRaw.expectationGapAndRisk || scRaw.expectationGapRisk || card.expectationGapRisk,
                      raw: scRaw.raw || '',
                    }
                  : {
                      marginalDelta: card.marginalDelta,
                      chainTransmission: card.chainTransmission,
                      expectationGapRisk: card.expectationGapRisk,
                      raw: typeof scRaw === 'string' ? scRaw : '',
                    };
              const cardStocks = Array.isArray(card.relatedStocks)
                ? card.relatedStocks
                : Array.isArray(card.stocks)
                ? card.stocks
                : [];
              const telemetryList = [
                ...(Array.isArray(card.telemetry) ? card.telemetry : []),
                ...(cardStocks
                  .map((s) => (s.telemetry ? { ...s.telemetry, name: s.telemetry.name || s.name, code: s.telemetry.code || s.code } : null))
                  .filter(Boolean) as any[]),
              ];
              const cardRisks = Array.isArray(card.riskHedges) ? card.riskHedges : [];
              const cardSourceIds = Array.isArray(card.sourceIds)
                ? card.sourceIds
                : Array.isArray(card.evidenceIds)
                ? card.evidenceIds
                : card.evidenceId
                ? [card.evidenceId]
                : [];
              const cardCogIds = Array.isArray(card.matchedCognitionCards)
                ? card.matchedCognitionCards.map((m: any) => (typeof m === 'string' ? m : m?.id || m?.cardId || '')).filter(Boolean)
                : Array.isArray(card.cognitionCardIds)
                ? card.cognitionCardIds
                : [];
              const cardConcepts =
                Array.isArray(card.concepts) && card.concepts.length > 0
                  ? card.concepts
                  : Array.isArray(card.themes) && card.themes.length > 0
                  ? card.themes
                  : card.theme
                  ? [card.theme]
                  : [];

              return (
                <article
                  key={card.id}
                  style={{
                    background: EVENING_THEME.cardAlt,
                    border: `1px solid ${EVENING_THEME.borderStrong}`,
                    borderLeft: `3px solid ${accentColor}`,
                    borderRadius: 9,
                    padding: '12px 14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 9,
                  }}
                >
                  {/* 卡头：方向标签 + 标题 + A/B/C 定性 + 证据编号 */}
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', flex: 1 }}>
                      <span
                        style={{
                          fontSize: 11,
                          fontWeight: 800,
                          padding: '2px 7px',
                          borderRadius: 4,
                          background: accentSoft,
                          color: accentColor,
                          border: `1px solid ${accentColor}`,
                        }}
                      >
                        {translateDirection(dir)}
                      </span>
                      {tierUpper && (
                        <span
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            padding: '2px 6px',
                            borderRadius: 4,
                            background: isTierA
                              ? EVENING_THEME.emeraldSoft
                              : isTierB
                              ? EVENING_THEME.goldSoft
                              : EVENING_THEME.card,
                            color: isTierA
                              ? EVENING_THEME.emerald
                              : isTierB
                              ? EVENING_THEME.gold
                              : EVENING_THEME.sub,
                            fontWeight: 700,
                          }}
                        >
                          {isTierA
                            ? t('A类·认知有根', 'Tier A · Grounded')
                            : isTierB
                            ? t('B类·实证催化', 'Tier B · Verified Catalyst')
                            : t('C类·筹码观察', 'Tier C · Flow Watch')}
                        </span>
                      )}
                      {cardSourceIds.length > 0 && (
                        <span className="mono" style={{ fontSize: 10.5, color: EVENING_THEME.muted }}>
                          [{cardSourceIds.slice(0, 3).join(', ')}]
                        </span>
                      )}
                    </div>
                    {card.availableAt && (
                      <span className="mono" style={{ fontSize: 10.5, color: EVENING_THEME.muted, flexShrink: 0 }}>
                        {card.availableAt.slice(5, 16).replace('T', ' ')}
                      </span>
                    )}
                  </div>

                  <h3 style={{ margin: 0, fontSize: 14, fontWeight: 700, color: EVENING_THEME.text, lineHeight: 1.4 }}>
                    {card.title}
                  </h3>

                  {/* 概念标签 */}
                  {(cardConcepts.length > 0 || cardCogIds.length > 0) && (
                    <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                      {cardConcepts.map((c) => (
                        <span
                          key={c}
                          style={{
                            fontSize: 10.5,
                            padding: '1px 6px',
                            borderRadius: 4,
                            background: EVENING_THEME.surfaceInset,
                            border: `1px solid ${EVENING_THEME.border}`,
                            color: EVENING_THEME.gold,
                          }}
                        >
                          #{c}
                        </span>
                      ))}
                      {cardCogIds.map((cid: string) => (
                        <span
                          key={cid}
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            padding: '1px 6px',
                            borderRadius: 4,
                            background: EVENING_THEME.tealSoft,
                            color: EVENING_THEME.teal,
                          }}
                        >
                          {cid}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* 材料摘要（硬事实） */}
                  <div
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: EVENING_THEME.surfaceInset,
                      border: `1px solid ${EVENING_THEME.border}`,
                      fontSize: 12,
                      lineHeight: 1.55,
                      color: EVENING_THEME.text,
                    }}
                  >
                    <div style={{ fontSize: 10.5, fontWeight: 700, color: EVENING_THEME.muted, marginBottom: 3 }}>
                      {t('材料摘要（公告 / 一手事实）', 'Material Summary (Filing / Primary Facts)')}
                    </div>
                    {card.materialSummary}
                  </div>

                  {/* 三段式智能点评 */}
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, lineHeight: 1.52 }}>
                    {commObj.marginalDelta && (
                      <div>
                        <span style={{ color: EVENING_THEME.gold, fontWeight: 700 }}>
                          {t('① 边际增量：', '1. Marginal Delta: ')}
                        </span>
                        <span style={{ color: EVENING_THEME.sub }}>{commObj.marginalDelta}</span>
                      </div>
                    )}
                    {commObj.chainTransmission && (
                      <div>
                        <span style={{ color: EVENING_THEME.navy, fontWeight: 700 }}>
                          {t('② 产业链传导与映射：', '2. Chain Transmission & Mapping: ')}
                        </span>
                        <span style={{ color: EVENING_THEME.sub }}>{commObj.chainTransmission}</span>
                      </div>
                    )}
                    {commObj.expectationGapRisk && (
                      <div>
                        <span style={{ color: EVENING_THEME.crimson, fontWeight: 700 }}>
                          {t('③ 预期差 / 兑现冷水：', '3. Expectation Gap / Cold-Water Risk: ')}
                        </span>
                        <span style={{ color: EVENING_THEME.sub }}>{commObj.expectationGapRisk}</span>
                      </div>
                    )}
                    {!commObj.marginalDelta && !commObj.chainTransmission && !commObj.expectationGapRisk && commObj.raw && (
                      <div style={{ color: EVENING_THEME.sub }}>{commObj.raw}</div>
                    )}
                  </div>

                  {/* 涨停盘口遥测胶囊 */}
                  {telemetryList.length > 0 && (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {telemetryList.slice(0, 4).map((tel, ti) => (
                        <span
                          key={`${tel.code || tel.name}-${ti}`}
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            padding: '3px 8px',
                            borderRadius: 999,
                            background: EVENING_THEME.surfaceInset,
                            border: `1px solid ${EVENING_THEME.borderStrong}`,
                            color: EVENING_THEME.text,
                          }}
                        >
                          <strong style={{ color: EVENING_THEME.gold }}>{tel.name || tel.code}</strong>
                          {tel.boardCount ? t(` ${tel.boardCount}板`, ` ${tel.boardCount}B`) : ''}
                          {tel.firstSealTime ? t(` · 首封 ${tel.firstSealTime}`, ` · Seal ${tel.firstSealTime}`) : ''}
                          {tel.openCount != null || tel.burstCount != null
                            ? t(` · 炸${tel.openCount ?? tel.burstCount}次`, ` · Breaks ${tel.openCount ?? tel.burstCount}`)
                            : ''}
                          {tel.sealFundYi != null
                            ? t(` · 封单${Number(tel.sealFundYi).toFixed(2)}亿`, ` · Queue ¥${Number(tel.sealFundYi).toFixed(2)}B/10`)
                            : ''}
                        </span>
                      ))}
                    </div>
                  )}

                  {/* 同日风险冷水框 */}
                  {cardRisks.length > 0 && (
                    <div
                      style={{
                        padding: '7px 10px',
                        borderRadius: 6,
                        background: EVENING_THEME.crimsonSoft,
                        border: `1px solid ${EVENING_THEME.crimsonBorder}`,
                        fontSize: 11.5,
                        color: EVENING_THEME.crimson,
                      }}
                    >
                      <div style={{ fontWeight: 800, marginBottom: 3, display: 'flex', alignItems: 'center', gap: 5 }}>
                        <AlertTriangle size={12} color={EVENING_THEME.crimson} />{' '}
                        {t('同日风险冷水对冲', 'Same-Day Risk Hedge')}
                      </div>
                      {cardRisks.map((rh, rhi) => (
                        <div key={rhi} style={{ lineHeight: 1.45 }}>
                          · {rh.name ? `[${rh.name}] ` : ''}
                          {rh.title}
                        </div>
                      ))}
                    </div>
                  )}

                  {/* 底部动作条：带入交互估值计算器 + B类一键推送认知库候选收件箱 */}
                  <div
                    style={{
                      marginTop: 'auto',
                      paddingTop: 8,
                      borderTop: `1px solid ${EVENING_THEME.border}`,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      flexWrap: 'wrap',
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => onLoadCardIntoCalculator(card)}
                      style={{
                        background: EVENING_THEME.card,
                        color: EVENING_THEME.gold,
                        border: `1px solid ${EVENING_THEME.goldBorder}`,
                        borderRadius: 5,
                        padding: '4px 9px',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                      }}
                    >
                      <Calculator size={12} />
                      {t('带入三情景估值计算器', 'Load into 3-Scenario Calculator')}
                    </button>

                    <button
                      type="button"
                      disabled={stagingCardId === card.id || Boolean(card.stagedToInbox) || !isCognitionEligible || isReplaying}
                      onClick={() => onStageCardToCognition(card)}
                      style={{
                        background: card.stagedToInbox
                          ? EVENING_THEME.emeraldSoft
                          : !isCognitionEligible || isReplaying
                          ? EVENING_THEME.surfaceInset
                          : isTierB
                          ? EVENING_THEME.goldFill
                          : EVENING_THEME.card,
                        color: card.stagedToInbox
                          ? EVENING_THEME.emerald
                          : !isCognitionEligible || isReplaying
                          ? EVENING_THEME.muted
                          : isTierB
                          ? EVENING_THEME.goldInk
                          : EVENING_THEME.text,
                        border: card.stagedToInbox
                          ? `1px solid ${EVENING_THEME.emeraldBorder}`
                          : `1px solid ${isCognitionEligible && isTierB && !isReplaying ? EVENING_THEME.gold : EVENING_THEME.borderStrong}`,
                        borderRadius: 5,
                        padding: '4px 10px',
                        fontSize: 11.5,
                        fontWeight: 700,
                        opacity: (!isCognitionEligible || isReplaying) && !card.stagedToInbox ? 0.6 : 1,
                        cursor:
                          card.stagedToInbox || stagingCardId === card.id || !isCognitionEligible || isReplaying
                            ? 'not-allowed'
                            : 'pointer',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                      }}
                      title={
                        isReplaying
                          ? t('历史回溯态下禁止推送暂存至认知库收件箱', 'Staging to cognition inbox is disabled during replay')
                          : !isCognitionEligible
                          ? t(
                              'C类纯筹码博弈卡仅作盘面观察，禁止暂存至认知库收件箱（仅开放 A/B 类实证卡）',
                              'Tier-C flow-only cards are watch-only and cannot be staged to Cognition Inbox (Tier A/B only)'
                            )
                          : t(
                              '推送为待审候选卡片写入认知库收件箱，须经人工 Diff 确认门方写入知识库',
                              'Stage as pending candidate in Cognition Inbox (requires human Diff Gate commit)'
                            )
                      }
                    >
                      {stagingCardId === card.id ? (
                        <Loader2 size={12} className="spin" />
                      ) : card.stagedToInbox ? (
                        <CheckCircle2 size={12} />
                      ) : (
                        <Send size={12} />
                      )}
                      {card.stagedToInbox
                        ? t('已推送至认知收件箱', 'Staged to Inbox')
                        : !isCognitionEligible
                        ? t('C类筹码观察（不入认知库）', 'Tier-C Watch Only')
                        : isTierB
                        ? t('B类实证一键推送认知收件箱', 'Stage Tier-B to Inbox')
                        : t('暂存至认知库收件箱', 'Stage to Cognition Inbox')}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>

      {/* 4. 内置交互式「四类分型三情景增量市值计算器」 */}
      <CatalystValuationDrawer
        calcContainerRef={calcContainerRef}
        calcModelType={calcModelType}
        calcStockName={calcStockName}
        calcStockCode={calcStockCode}
        calcBaseCapYi={calcBaseCapYi}
        calcParams={calcParams}
        calcDisclosedFacts={calcDisclosedFacts}
        newFactInput={newFactInput}
        calcEstimate={calcEstimate}
        calcLoading={calcLoading}
        calcError={calcError}
        onSwitchCalcModel={onSwitchCalcModel}
        onChangeStockName={onChangeStockName}
        onChangeStockCode={onChangeStockCode}
        onChangeBaseCapYi={onChangeBaseCapYi}
        onUpdateParam={onUpdateParam}
        onChangeNewFactInput={onChangeNewFactInput}
        onAddDisclosedFact={onAddDisclosedFact}
        onRecompute={onRecomputeValuation}
      />
    </div>
  );
};
