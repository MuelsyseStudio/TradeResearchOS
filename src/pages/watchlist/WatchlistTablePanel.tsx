import React, { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Clock,
  Columns2,
  FolderKanban,
  FolderPlus,
  Globe,
  LayoutGrid,
  Loader2,
  Maximize2,
  RefreshCw,
  RotateCcw,
  Search,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import {
  formatLocalCoverageCell,
  formatQuotePctCell,
  formatQuoteProvenanceCell,
} from '../../components/CustomizableQuoteTable';
import { IntradayVolumeChart } from '../../components/IntradayVolumeChart';
import { CRYPTO_ENABLED } from '../../config/edition';
import { ReplayMuteNotice } from '../../contexts/ReplayContext';
import { useI18n } from '../../i18n';
import { formatCrossPairTimingBadgeText } from '../../services/phase2-client';
import type {
  EntityRef,
  GlobalMarketsOverviewResponse,
  SecuritySearchItem,
  WatchlistLiveResponse,
  WatchlistQuoteItem,
  WorkspaceData,
} from '../../types';
import type { QuoteColumnDef, QuoteTableTemplate, WatchlistGroup } from '../../types-v4';
import type {
  CrossMarketPairLivePhase2,
  LocalCoverageItem,
  WatchlistQuoteItemPhase2,
} from '../../types/phase2-watchlist';
import {
  currencyPrefix,
  formatAmount,
  formatMarketCap,
  formatPct,
  formatPrice,
  formatVolume,
  MarketBadge,
  pairToneStatus,
  type CompanySnapState,
  type MarketFilter,
  type SortMode,
} from './watchlistHelpers';

/* ============================================================================
   1. Global Markets / Futures / Crypto Explorer Grid
   ============================================================================ */
export interface GlobalMarketsExplorerGridProps {
  explorerTab: 'global_stocks' | 'futures' | 'crypto';
  globalOverview: GlobalMarketsOverviewResponse | null;
  existingSecids: Set<string>;
  savingList: boolean;
  isReplaying: boolean;
  asOfDate: string | null;
  onRefreshGlobal: () => void;
  onOpenFullscreenStock?: (secid: string) => void;
  onAddSecurity: (cand: SecuritySearchItem) => void;
}

export const GlobalMarketsExplorerGrid: React.FC<GlobalMarketsExplorerGridProps> = ({
  explorerTab,
  globalOverview,
  existingSecids,
  savingList,
  isReplaying,
  asOfDate,
  onRefreshGlobal,
  onOpenFullscreenStock,
  onAddSecurity,
}) => {
  const { t, pctColor, formatPrice: i18nFormatPrice } = useI18n();

  if (isReplaying) {
    return (
      <ReplayMuteNotice
        moduleName={
          explorerTab === 'global_stocks'
            ? t('全球核心交易所实盘', 'Global Stock Exchanges Live Board')
            : explorerTab === 'futures' || !CRYPTO_ENABLED
            ? t('世界各地期货交易所实时行情', 'World Futures Exchanges Live Board')
            : t('加密货币 24/7 现货实盘', 'Crypto 24/7 Live Spot Board')
        }
        supportLevel="live_only_muted"
        reason={t(
          `历史回溯态（${asOfDate}）下全球市场与大宗期货实时行情面板已自动静默，防止当日实盘数据串扰历史研究。`,
          `Global equities and futures live quotes are muted during historical replay (${asOfDate}) to prevent live leakage.`
        )}
      />
    );
  }

  if (!globalOverview) return null;

  const list =
    explorerTab === 'global_stocks'
      ? globalOverview.globalStocks
      : explorerTab === 'futures' || !CRYPTO_ENABLED
      ? globalOverview.futures
      : globalOverview.cryptos;

  return (
    <div className="cockpit-sheet">
      <div className="cockpit-sheet-head">
        <h2 className="cockpit-sheet-title">
          {explorerTab === 'global_stocks'
            ? t(
                '全球核心交易所实盘（台湾 TWSE · 韩国 KRX · 法国 XPAR · 英国 LSE · 日本 JPX · 德国 XETR）',
                'Global Stock Exchanges (TWSE · KRX · Euronext Paris · LSE · JPX · XETRA)'
              )
            : explorerTab === 'futures' || !CRYPTO_ENABLED
            ? t(
                '世界各地期货交易所实时行情（COMEX · NYMEX · CBOT/CME · LME · ICE · SGX · 上期/大商/郑商/广期/INE）',
                'World Futures Exchanges Live Board'
              )
            : t('加密货币 24/7 现货实盘（点击一键全屏看多周期 K 线或设 Bot 预警）', 'Crypto 24/7 Live Spot Board')}
        </h2>
        <button type="button" className="cockpit-util-btn" onClick={onRefreshGlobal}>
          <RefreshCw size={12} /> {t('刷新全球实盘', 'Refresh')}
        </button>
      </div>
      <div
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 225px), 1fr))',
          gap: 1,
          background: 'var(--border)',
        }}
      >
        {list.map((it) => {
          const already = existingSecids.has(it.secid);
          return (
            <div
              key={it.secid}
              style={{
                padding: '10px 13px',
                background: 'var(--bg-elev)',
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                <span className="mono" style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--navy)' }}>
                  {it.exchange} · {it.currency}
                </span>
                {it.categoryZh && (
                  <span style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    {t(it.categoryZh, it.categoryEn || it.categoryZh)}
                  </span>
                )}
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 8 }}>
                <div style={{ minWidth: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--text)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {t(it.name, it.nameEn || it.name)}
                  </div>
                  <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                    {it.secuCode}
                  </div>
                </div>
                <div style={{ textAlign: 'right', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 14, color: 'var(--text)' }}>
                    {i18nFormatPrice(it.price, it.currency)}
                  </div>
                  <div className="mono" style={{ fontWeight: 700, fontSize: 12, color: pctColor(it.pct) }}>
                    {formatPct(it.pct)}
                  </div>
                  {it.extendedQuote?.price != null && (
                    <div
                      className="mono"
                      style={{ fontSize: 10.5, color: pctColor(it.extendedQuote.pct), marginTop: 1 }}
                      title={t(
                        `雪球补充 · ${it.extendedQuote.marketStatus || ''} ${it.extendedQuote.time || ''}`,
                        `Extended Quote · ${it.extendedQuote.marketStatus || ''} ${it.extendedQuote.time || ''}`
                      )}
                    >
                      {it.extendedQuote.label || t('盘后', 'After-Hrs')} {i18nFormatPrice(it.extendedQuote.price, it.currency)}{' '}
                      {formatPct(it.extendedQuote.pct)}
                    </div>
                  )}
                </div>
              </div>
              <div className="cockpit-action-group" style={{ width: '100%', marginTop: 2 }}>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  style={{ flex: 1, justifyContent: 'center', fontSize: 11, padding: '4px 6px', color: 'var(--navy)' }}
                  onClick={() => onOpenFullscreenStock?.(it.secid)}
                >
                  <Maximize2 size={11} /> {t('全屏研究', 'Fullscreen')}
                </button>
                <button
                  type="button"
                  className="cockpit-seg-btn"
                  disabled={already || savingList}
                  style={{ fontSize: 11, padding: '4px 9px', opacity: already ? 0.55 : 1 }}
                  onClick={() =>
                    onAddSecurity({
                      resolved: true,
                      marketKind: it.marketKind,
                      currency: it.currency,
                      mktNum: it.secid.split('.')[0],
                      secid: it.secid,
                      code: it.code,
                      market: it.exchange,
                      secuCode: it.secuCode,
                      name: it.name,
                      boardType: it.exchange,
                      classify: it.marketKind,
                    })
                  }
                >
                  {already ? t('已自选', 'Added') : t('+ 自选', '+ Watch')}
                </button>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

/* ============================================================================
   2. Watchlist Control Toolbar (Search + Refresh + Filters + Groups + Batch Move)
   ============================================================================ */
export interface WatchlistControlToolbarProps {
  visible: boolean;
  board: WatchlistLiveResponse | null;
  searchWrapRef: React.RefObject<HTMLDivElement | null>;
  searchInput: string;
  onChangeSearchInput: (val: string) => void;
  searchResults: SecuritySearchItem[];
  searchUnresolved: boolean;
  searching: boolean;
  dropdownOpen: boolean;
  onSetDropdownOpen: (v: boolean) => void;
  onClearSearch: () => void;
  existingSecids: Set<string>;
  savingList: boolean;
  onAddSecurity: (cand: SecuritySearchItem) => void;
  liveStrategies: any[];
  activeOverlayStrategyId: string;
  onChangeOverlayStrategyId: (id: string) => void;
  scanningSignals: boolean;
  refreshSec: number;
  onChangeRefreshSec: (sec: number) => void;
  refreshing: boolean;
  onRefreshBoard: () => void;
  syncingXueqiu: boolean;
  onSyncXueqiu: () => void;
  confirmReset: boolean;
  onSetConfirmReset: (v: boolean) => void;
  onResetDefaults: () => void;
  marketFilter: MarketFilter;
  onChangeMarketFilter: (f: MarketFilter) => void;
  sortMode: SortMode;
  onChangeSortMode: (m: SortMode) => void;
  viewMode: 'cards' | 'table' | 'tv_split';
  onChangeViewMode: (m: 'cards' | 'table' | 'tv_split') => void;
  groups: WatchlistGroup[];
  activeGroupId: string;
  onChangeActiveGroupId: (id: string) => void;
  onOpenGroupModal: () => void;
  selectedSecids: Set<string>;
  onClearSelectedSecids: () => void;
  batchTargetGroupId: string;
  onChangeBatchTargetGroupId: (id: string) => void;
  groupBusy: boolean;
  onBatchMoveToGroup: () => void;
  isReplaying: boolean;
  asOfDate: string | null;
}

export const WatchlistControlToolbar: React.FC<WatchlistControlToolbarProps> = ({
  visible,
  board,
  searchWrapRef,
  searchInput,
  onChangeSearchInput,
  searchResults,
  searchUnresolved,
  searching,
  dropdownOpen,
  onSetDropdownOpen,
  onClearSearch,
  existingSecids,
  savingList,
  onAddSecurity,
  liveStrategies,
  activeOverlayStrategyId,
  onChangeOverlayStrategyId,
  scanningSignals,
  refreshSec,
  onChangeRefreshSec,
  refreshing,
  onRefreshBoard,
  syncingXueqiu,
  onSyncXueqiu,
  confirmReset,
  onSetConfirmReset,
  onResetDefaults,
  marketFilter,
  onChangeMarketFilter,
  sortMode,
  onChangeSortMode,
  viewMode,
  onChangeViewMode,
  groups,
  activeGroupId,
  onChangeActiveGroupId,
  onOpenGroupModal,
  selectedSecids,
  onClearSelectedSecids,
  batchTargetGroupId,
  onChangeBatchTargetGroupId,
  groupBusy,
  onBatchMoveToGroup,
  isReplaying,
  asOfDate,
}) => {
  const { t, upColor, downColor } = useI18n();

  return (
    <div className="cockpit-sheet" style={{ display: visible ? 'flex' : 'none', flexDirection: 'column', overflow: 'visible' }}>
      <div
        style={{
          padding: '10px 14px',
          borderBottom: '1px solid var(--border)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        {/* 跨市场自选添加搜索框 */}
        <div ref={searchWrapRef} style={{ position: 'relative', flex: '1 1 240px', minWidth: 0, maxWidth: 520 }}>
          <Search size={14} color="var(--text-muted)" style={{ position: 'absolute', left: 10, top: 10, pointerEvents: 'none' }} />
          <input
            className="input"
            style={{ padding: '6px 32px 6px 32px', fontSize: 12.5 }}
            placeholder={
              CRYPTO_ENABLED
                ? t(
                    '搜全球股票 / 期货 / BTC（如 2330.TW 台积电 / 三星 / LVMH / 壳牌 / COMEX黄金 / BTC）',
                    'Search Global Stocks / Futures / BTC (e.g. NVDA, 2330.TW, LVMH, SHEL, Gold, BTC)'
                  )
                : t(
                    '搜全球股票 / 期货（如 2330.TW 台积电 / 三星 / LVMH / 壳牌 / COMEX黄金）',
                    'Search Global Stocks / Futures (e.g. NVDA, 2330.TW, LVMH, SHEL, Gold)'
                  )
            }
            value={searchInput}
            onFocus={() => searchResults.length > 0 && onSetDropdownOpen(true)}
            onChange={(e) => onChangeSearchInput(e.target.value)}
          />
          {searching && (
            <Loader2 size={14} className="spin" color="var(--navy)" style={{ position: 'absolute', right: 10, top: 10 }} />
          )}
          {!searching && searchInput && (
            <button
              type="button"
              className="btn-ghost"
              onClick={onClearSearch}
              style={{ position: 'absolute', right: 7, top: 6, border: 'none', padding: 3, cursor: 'pointer' }}
            >
              <X size={14} />
            </button>
          )}

          {dropdownOpen && (searchResults.length > 0 || (!searching && searchInput.trim() && searchUnresolved)) && (
            <div
              style={{
                position: 'absolute',
                top: 'calc(100% + 4px)',
                left: 0,
                right: 0,
                zIndex: 60,
                background: 'var(--bg-elev)',
                border: '1px solid var(--border-strong)',
                borderRadius: 'var(--radius-xs)',
                boxShadow: 'var(--shadow-md)',
                maxHeight: 320,
                overflowY: 'auto',
              }}
            >
              {searchUnresolved && !searchResults.length && (
                <div role="status" style={{ padding: 10, color: 'var(--text-secondary)' }}>
                  {t('暂未从本地名册或行情源核验该标的，请核对代码后重试。', 'The local roster and quote providers could not verify this symbol yet. Check the code and try again.')}
                </div>
              )}
              {searchResults.map((cand) => {
                const already = existingSecids.has(cand.secid);
                return (
                  <button
                    key={cand.secid}
                    type="button"
                    disabled={savingList || isReplaying}
                    title={
                      isReplaying
                        ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止添加自选`, `Adding symbols disabled during replay (${asOfDate || ''})`)
                        : undefined
                    }
                    onClick={() => {
                      if (!isReplaying) onAddSecurity(cand);
                    }}
                    style={{
                      width: '100%',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      padding: '8px 12px',
                      border: 'none',
                      borderBottom: '1px solid var(--border)',
                      background: 'transparent',
                      cursor: isReplaying ? 'not-allowed' : 'pointer',
                      opacity: isReplaying ? 0.5 : 1,
                      textAlign: 'left',
                      color: 'var(--text)',
                      transition: 'background 0.12s ease',
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.background = 'var(--bg-hover)')}
                    onMouseLeave={(e) => (e.currentTarget.style.background = 'transparent')}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                      <MarketBadge kind={cand.marketKind} />
                      <strong style={{ fontSize: 13 }}>{cand.name}</strong>
                      <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 12 }}>
                        {cand.secuCode}
                      </span>
                      <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>{cand.boardType}</span>
                    </div>
                    <span
                      className={`cockpit-status ${already ? 'cockpit-status-muted' : 'cockpit-status-emerald'}`}
                      style={{ fontSize: 11 }}
                    >
                      <span className={`cockpit-dot ${already ? 'cockpit-dot-muted' : 'cockpit-dot-emerald'}`} />
                      {already ? t('已在自选', 'In Watchlist') : t('加入看板', 'Add')}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* 实时刷新与量化策略 B/S 叠加 */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {isReplaying ? (
            <span
              className="cockpit-status cockpit-status-amber mono"
              style={{ fontSize: 11.5, padding: '4px 10px' }}
              title={t(
                '历史回放态防前视：已隐藏实时报价、盘中分时、雪球补充与定点补数入口，仅展示 ≤ 截面日的历史 K 线',
                'Anti-lookahead replay: live quotes, intraday charts, Xueqiu sync, and repair triggers hidden; historical K-lines ≤ snapshot date only'
              )}
            >
              <Clock size={12} />
              {t(
                `历史回放截面（≤ ${asOfDate}）· 实时报价 / 分时 / 雪球 / 补数已隐藏，点击标的查看历史 K 线`,
                `Replay Snapshot (≤ ${asOfDate}) · Live quotes/intraday/repair muted; click a symbol for historical K-lines`
              )}
            </span>
          ) : (
            <>
              {liveStrategies.length > 0 && (
                <select
                  className="select"
                  value={activeOverlayStrategyId}
                  onChange={(e) => onChangeOverlayStrategyId(e.target.value)}
                  style={{
                    width: 'auto',
                    height: 30,
                    fontSize: 11.5,
                    padding: '0 8px',
                    maxWidth: 195,
                    borderColor: activeOverlayStrategyId ? 'var(--violet)' : 'var(--border-strong)',
                    color: activeOverlayStrategyId ? 'var(--violet)' : 'var(--text)',
                    fontWeight: activeOverlayStrategyId ? 700 : 500,
                  }}
                  title={t(
                    '叠加已提取的量化策略指标，自动扫描自选股并标注「策B / 策S」实时信号',
                    'Overlay published quant strategy signals (B/S) across watchlist'
                  )}
                >
                  <option value="">{t('策略B/S叠加：关闭', 'Strategy B/S Overlay: Off')}</option>
                  {liveStrategies.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.builtinPreset ? '★ ' : '⚡ '}
                      {s.name}
                    </option>
                  ))}
                </select>
              )}
              {scanningSignals && <Loader2 size={13} className="spin" color="var(--violet)" />}
              <div
                className="seg-tabs"
                style={{ flexWrap: 'wrap', maxWidth: '100%' }}
                title={t('盘中自动刷新频率（切走页签会自动暂停节流）', 'Auto-refresh cadence (pauses when tab is inactive)')}
              >
                {[
                  { sec: 5, label: t('5秒', '5s') },
                  { sec: 15, label: t('15秒', '15s') },
                  { sec: 30, label: t('30秒', '30s') },
                  { sec: 0, label: t('手动', 'Manual') },
                ].map((opt) => (
                  <button
                    key={opt.sec}
                    type="button"
                    className={`seg-tab ${refreshSec === opt.sec ? 'active' : ''}`}
                    style={{ padding: '4px 8px', fontSize: 12 }}
                    onClick={() => onChangeRefreshSec(opt.sec)}
                  >
                    {opt.sec > 0 && refreshSec === opt.sec && <span className="cockpit-dot cockpit-dot-emerald" />}
                    {opt.label}
                  </button>
                ))}
              </div>

              <button type="button" className="btn btn-primary btn-sm" disabled={refreshing} onClick={onRefreshBoard}>
                <RefreshCw size={12} className={refreshing ? 'spin' : ''} />
                {refreshing ? t('刷新中', 'Refreshing') : t('立即刷新', 'Refresh')}
              </button>

              <button
                type="button"
                className="cockpit-util-btn"
                disabled={syncingXueqiu}
                onClick={onSyncXueqiu}
                title={t(
                  '从雪球自选股（个人 Cookie 或浏览器一键剪藏）合并导入 A/港/美自选标的',
                  'Import CN/HK/US symbols from Xueqiu watchlist'
                )}
              >
                {syncingXueqiu ? <Loader2 size={12} className="spin" /> : <Globe size={12} />}
                {syncingXueqiu ? t('同步中', 'Syncing') : t('同步雪球自选', 'Sync Xueqiu')}
              </button>

              {confirmReset ? (
                <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
                  <button type="button" className="btn btn-danger btn-sm" disabled={savingList} onClick={onResetDefaults}>
                    {t('确认重置', 'Confirm Reset')}
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => onSetConfirmReset(false)}>
                    {t('取消', 'Cancel')}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="cockpit-util-btn"
                  disabled={savingList}
                  onClick={() => onSetConfirmReset(true)}
                  title={t('重置当前空间自选为默认示例组合（需二次确认）', 'Reset watchlist to default sample symbols')}
                >
                  <RotateCcw size={12} /> {t('恢复默认', 'Reset')}
                </button>
              )}

              {board?.fetchedAt && (
                <span
                  className="mono"
                  title={t(
                    '此为整个看板的拉取时间，不代表各标的逐股成交时点；行级真实时点请见各标的「时点/口径」',
                    'Board poll timestamp (not per-symbol trade timestamp; see Timing/Source column for row-level provenance)'
                  )}
                  style={{ fontSize: 11.5, color: 'var(--text-muted)', display: 'inline-flex', alignItems: 'center', gap: 4, fontVariantNumeric: 'tabular-nums' }}
                >
                  <Clock size={12} /> {t('看板刷新', 'Polled')} {board.fetchedAt.slice(11, 19)}
                </span>
              )}
            </>
          )}
        </div>
      </div>

      {/* 第二行：市场筛选 + 排序 + 视图切换 */}
      <div style={{ padding: '0 14px', display: 'flex', alignItems: 'flex-end', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', minWidth: 0 }}>
          <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
            <button type="button" className={`seg-tab ${marketFilter === 'ALL' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('ALL')}>
              {t('全部', 'All')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.total ?? 0})</span>
            </button>
            <button type="button" className={`seg-tab ${marketFilter === 'CN' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('CN')}>
              {t('A股', 'CN')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.cnCount ?? 0})</span>
            </button>
            <button type="button" className={`seg-tab ${marketFilter === 'US' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('US')}>
              {t('美股', 'US')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.usCount ?? 0})</span>
            </button>
            {(board?.summary.hkCount || 0) > 0 && (
              <button type="button" className={`seg-tab ${marketFilter === 'HK' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('HK')}>
                {t('港股', 'HK')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.hkCount ?? 0})</span>
              </button>
            )}
            {(board?.summary.globalCount || 0) > 0 && (
              <button type="button" className={`seg-tab ${marketFilter === 'GLOBAL' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('GLOBAL')}>
                {t('台韩欧日', 'Global')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.globalCount ?? 0})</span>
              </button>
            )}
            {(board?.summary.futCount || 0) > 0 && (
              <button type="button" className={`seg-tab ${marketFilter === 'FUT' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('FUT')}>
                {t('期货', 'Futures')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.futCount ?? 0})</span>
              </button>
            )}
            {CRYPTO_ENABLED && (board?.summary.cryptoCount || 0) > 0 && (
              <button type="button" className={`seg-tab ${marketFilter === 'CRYPTO' ? 'active' : ''}`} onClick={() => onChangeMarketFilter('CRYPTO')}>
                {t('加密', 'Crypto')} <span className="mono" style={{ fontSize: 11, opacity: 0.75 }}>({board?.summary.cryptoCount ?? 0})</span>
              </button>
            )}
          </div>

          {board &&
            (isReplaying ? (
              <span style={{ fontSize: 11.5, color: 'var(--amber)', paddingBottom: 6 }}>
                {t('历史回溯模式 · 实时涨跌统计已静默', 'Replay Mode · Live adv/dec stats muted')}
              </span>
            ) : (
              <span style={{ fontSize: 11.5, color: 'var(--text-muted)', paddingBottom: 6, fontVariantNumeric: 'tabular-nums' }}>
                {t('涨', 'Up')}{' '}
                <strong style={{ color: upColor }} className="mono num">
                  {board.summary.upCount}
                </strong>{' '}
                · {t('跌', 'Down')}{' '}
                <strong style={{ color: downColor }} className="mono num">
                  {board.summary.downCount}
                </strong>
              </span>
            ))}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <select
            className="select"
            style={{ width: 'auto', padding: '3px 9px', fontSize: 12, marginBottom: 5 }}
            value={isReplaying ? 'custom' : sortMode}
            disabled={isReplaying}
            title={
              isReplaying
                ? t('历史回溯态下实时行情排序已静默，保持自选默认顺序', 'Live quote sorting muted in replay mode')
                : undefined
            }
            onChange={(e) => onChangeSortMode(e.target.value as SortMode)}
          >
            <option value="custom">{t('排序：自选默认顺序', 'Sort: Default Order')}</option>
            <option value="pctDesc">{t('排序：涨幅由高到低', 'Sort: Top Gainers')}</option>
            <option value="pctAsc">{t('排序：跌幅由深到浅', 'Sort: Top Losers')}</option>
            <option value="amountDesc">{t('排序：成交额最大', 'Sort: Highest Turnover')}</option>
            <option value="volRatioDesc">{t('排序：量比最高', 'Sort: Highest Vol Ratio')}</option>
          </select>

          <div className="seg-tabs" style={{ borderBottom: 'none', flexWrap: 'wrap', maxWidth: '100%' }}>
            <button type="button" className={`seg-tab ${viewMode === 'tv_split' ? 'active' : ''}`} onClick={() => onChangeViewMode('tv_split')}>
              <Columns2 size={13} /> {t('TradingView 盯盘', 'TV Split')}
            </button>
            <button type="button" className={`seg-tab ${viewMode === 'cards' ? 'active' : ''}`} onClick={() => onChangeViewMode('cards')}>
              <LayoutGrid size={13} /> {t('分时卡片', 'Cards Grid')}
            </button>
            <button type="button" className={`seg-tab ${viewMode === 'table' ? 'active' : ''}`} onClick={() => onChangeViewMode('table')}>
              <Table2 size={13} /> {t('行情列表', 'Quote Table')}
            </button>
          </div>
        </div>
      </div>

      {/* 第三行：自定义自选分组标签栏 + 批量移组操作 */}
      <div
        style={{
          padding: '7px 14px',
          borderTop: '1px solid var(--border)',
          background: 'var(--bg-soft)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
          <button
            type="button"
            className={`cockpit-seg-btn ${activeGroupId === 'ALL' ? 'active' : ''}`}
            style={{
              padding: '3px 9px',
              fontSize: 11.5,
              fontWeight: activeGroupId === 'ALL' ? 700 : 500,
              background: activeGroupId === 'ALL' ? 'var(--navy-soft)' : undefined,
              color: activeGroupId === 'ALL' ? 'var(--navy)' : undefined,
            }}
            onClick={() => onChangeActiveGroupId('ALL')}
          >
            {t('全部分组', 'All Groups')}{' '}
            <span className="mono" style={{ opacity: 0.75 }}>
              ({board?.items.length ?? 0})
            </span>
          </button>
          {groups.map((grp) => {
            const active = activeGroupId === grp.id;
            return (
              <button
                key={grp.id}
                type="button"
                className={`cockpit-seg-btn ${active ? 'active' : ''}`}
                style={{
                  padding: '3px 9px',
                  fontSize: 11.5,
                  fontWeight: active ? 700 : 500,
                  background: active ? 'var(--navy-soft)' : undefined,
                  color: active ? 'var(--navy)' : undefined,
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                }}
                onClick={() => onChangeActiveGroupId(grp.id)}
              >
                {grp.color && (
                  <span style={{ width: 7, height: 7, borderRadius: '50%', background: grp.color, flexShrink: 0 }} />
                )}
                <span>{grp.name}</span>
                {grp.count != null && (
                  <span className="mono" style={{ opacity: 0.75 }}>
                    ({grp.count})
                  </span>
                )}
              </button>
            );
          })}
          <button
            type="button"
            className="cockpit-util-btn"
            disabled={isReplaying}
            style={{ padding: '3px 8px', fontSize: 11.5, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
            title={
              isReplaying
                ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止新建自选分组`, `Creating groups disabled during replay`)
                : undefined
            }
            onClick={() => !isReplaying && onOpenGroupModal()}
          >
            <FolderPlus size={12} /> {t('+新建组', '+ New Group')}
          </button>
          <button
            type="button"
            className="cockpit-util-btn"
            disabled={isReplaying}
            style={{ padding: '3px 8px', fontSize: 11.5, ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined) }}
            title={
              isReplaying
                ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止管理自选分组`, `Managing groups disabled during replay`)
                : undefined
            }
            onClick={() => !isReplaying && onOpenGroupModal()}
          >
            <FolderKanban size={12} /> {t('管理分组', 'Manage Groups')}
          </button>
        </div>

        {selectedSecids.size > 0 && !isReplaying && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--navy)', fontWeight: 700 }}>
              {t(`已选 ${selectedSecids.size} 只`, `${selectedSecids.size} Selected`)}
            </span>
            <select
              className="select"
              style={{ width: 'auto', height: 26, fontSize: 11.5, padding: '0 8px' }}
              disabled={isReplaying}
              value={batchTargetGroupId}
              onChange={(e) => onChangeBatchTargetGroupId(e.target.value)}
            >
              {groups.length === 0 && <option value="">{t('请先创建分组', 'Create group first')}</option>}
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {t(`移至：${g.name}`, `Move to: ${g.name}`)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ height: 26, fontSize: 11.5 }}
              disabled={groupBusy || !batchTargetGroupId || isReplaying}
              onClick={() => !isReplaying && onBatchMoveToGroup()}
            >
              {t('确认移组', 'Move')}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 26, fontSize: 11.5 }}
              onClick={onClearSelectedSecids}
            >
              {t('取消选择', 'Clear')}
            </button>
          </div>
        )}
      </div>
    </div>
  );
};

/* ============================================================================
   3. Macro Benchmark Anchors & Cross-Market Pairs Band
   ============================================================================ */
export interface WatchlistMacroAnchorsBandProps {
  showMacroAnchors: boolean;
  isReplaying: boolean;
  asOfDate: string | null;
  board: WatchlistLiveResponse | null;
  workspace: WorkspaceData;
  onOpenEntity: (ref: EntityRef) => void;
}

export const WatchlistMacroAnchorsBand: React.FC<WatchlistMacroAnchorsBandProps> = ({
  showMacroAnchors,
  isReplaying,
  asOfDate,
  board,
  workspace,
  onOpenEntity,
}) => {
  const { t, pctColor, colorConvention } = useI18n();

  if (!showMacroAnchors) return null;

  if (isReplaying) {
    return (
      <ReplayMuteNotice
        moduleName={t('跨市场核心指数与中美联动观察', 'Cross-Market Benchmarks & US-CN Pairs')}
        supportLevel="live_only_muted"
        reason={t(
          `历史回溯态（${asOfDate}）下跨市场实时指数锚与中美产业链实时剪刀差已静默，防止当日海外与 A 股盘口数据串扰历史截面。`,
          `Cross-market benchmark anchors and US-CN supply-chain spreads are muted during replay (${asOfDate}).`
        )}
      />
    );
  }

  const cnBenchmarks = (board?.benchmarks || []).filter((b) => b.marketKind === 'CN');
  const globalBenchmarks = (board?.benchmarks || []).filter((b) => b.marketKind !== 'CN');

  return (
    <>
      {board && board.benchmarks.length > 0 && (
        <div className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <h3 className="cockpit-sheet-title">
              <Globe size={13} color="var(--navy)" />
              {t('跨市场核心指数实时锚（A股 vs 美股 / 费城半导体 SOX / 恒生）', 'Cross-Market Live Benchmark Anchors (CN vs US / SOX / HSI)')}
            </h3>
            <span style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
              {colorConvention === 'global_green_up'
                ? t('绿涨红跌 · 实时公开行情', 'Green-Up / Red-Down · Live Public Quotes')
                : t('红涨绿跌 · 实时公开行情', 'Red-Up / Green-Down · Live Public Quotes')}
            </span>
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 160px), 1fr))',
              gap: 1,
              background: 'var(--border)',
            }}
          >
            {[...cnBenchmarks, ...globalBenchmarks].map((b) => {
              const dotCls = b.marketKind === 'CN' ? 'cockpit-dot-teal' : b.marketKind === 'US' ? 'cockpit-dot-navy' : 'cockpit-dot-violet';
              return (
                <div key={b.secid} style={{ padding: '9px 12px', background: 'var(--bg-elev)', minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                      <span className={`cockpit-dot ${dotCls}`} />
                      {b.name}
                    </span>
                    <span className="mono" style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                      {b.marketKind === 'US' ? 'US' : b.marketKind === 'HK' ? 'HK' : 'CN'}
                    </span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginTop: 5, fontVariantNumeric: 'tabular-nums' }}>
                    <span className="mono num" style={{ fontSize: 14, fontWeight: 700, color: 'var(--text)' }}>
                      {b.price != null ? b.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '--'}
                    </span>
                    <span className="mono num" style={{ fontSize: 12.5, fontWeight: 700, color: pctColor(b.pct) }}>
                      {formatPct(b.pct)}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {board && board.crossPairs.length > 0 && (
        <div className="cockpit-sheet">
          <div className="cockpit-sheet-head">
            <h3 className="cockpit-sheet-title">
              <ArrowLeftRight size={13} color="var(--amber)" />
              {t('中美跨市场联动观察（美股龙头 vs A股产业链映射实时剪刀差）', 'US–CN Cross-Market Linkage (US Leaders vs A-Share Supply Chain Spread)')}
            </h3>
            {(workspace.methodology.cards.some((c) => c.id === '159') ||
              workspace.methodology.cards.some((c) => c.id === '192')) && (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: 'var(--text-muted)' }}>
                {t('对照方法论：', 'Ref Cards: ')}
                {workspace.methodology.cards.some((c) => c.id === '159') && (
                  <button type="button" className="ref-chip ref-chip-method" onClick={() => onOpenEntity({ kind: 'methodology', id: '159' })}>
                    {t('卡片159 美股高开兑现', 'Card 159 US Gap Fade')}
                  </button>
                )}
                {workspace.methodology.cards.some((c) => c.id === '192') && (
                  <button type="button" className="ref-chip ref-chip-method" onClick={() => onOpenEntity({ kind: 'methodology', id: '192' })}>
                    {t('卡片192 中美映射背离', 'Card 192 US-CN Divergence')}
                  </button>
                )}
              </div>
            )}
          </div>

          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 300px), 1fr))',
              gap: 1,
              background: 'var(--border)',
            }}
          >
            {board.crossPairs.map((pairRaw) => {
              const pair = pairRaw as CrossMarketPairLivePhase2;
              const tone = pairToneStatus(pair.signalTone);
              const timingWarn = pair.timingWarning;
              const timingWarnLabel = formatCrossPairTimingBadgeText(timingWarn);
              const timingWarnTooltip = timingWarn
                ? [
                    timingWarn.reason || timingWarnLabel || '',
                    timingWarn.usDates?.length
                      ? t(`美股腿交易日：${timingWarn.usDates.join(', ')}`, `US leg dates: ${timingWarn.usDates.join(', ')}`)
                      : t('美股腿交易日：未知', 'US leg dates: unknown'),
                    timingWarn.cnDates?.length
                      ? t(`A股腿交易日：${timingWarn.cnDates.join(', ')}`, `CN leg dates: ${timingWarn.cnDates.join(', ')}`)
                      : t('A股腿交易日：未知', 'CN leg dates: unknown'),
                    timingWarn.hasFallbackLeg ? t('提示：包含分时末点回退报价', 'Note: includes intraday-last fallback') : '',
                    timingWarn.hasUnknownLeg ? t('提示：包含上游未提供时间戳的腿', 'Note: includes unknown-timestamp leg') : '',
                  ]
                    .filter(Boolean)
                    .join('\n')
                : undefined;
              return (
                <div
                  key={pair.id}
                  style={{
                    padding: '11px 14px',
                    background: 'var(--bg-elev)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    minWidth: 0,
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
                      <strong style={{ fontSize: 13, color: 'var(--text)' }}>{pair.title}</strong>
                      {timingWarn && timingWarn.level !== 'none' && timingWarnLabel && (
                        <span
                          title={timingWarnTooltip}
                          style={{
                            display: 'inline-flex',
                            alignItems: 'center',
                            gap: 3,
                            fontSize: 10.5,
                            fontWeight: 700,
                            padding: '1px 6px',
                            borderRadius: 4,
                            background: timingWarn.level === 'warn' ? 'var(--amber-soft)' : 'var(--navy-soft)',
                            color: timingWarn.level === 'warn' ? 'var(--amber)' : 'var(--navy)',
                            border: `1px solid ${
                              timingWarn.level === 'warn'
                                ? 'color-mix(in srgb, var(--amber) 40%, transparent)'
                                : 'color-mix(in srgb, var(--navy) 28%, transparent)'
                            }`,
                            whiteSpace: 'nowrap',
                          }}
                        >
                          <AlertTriangle size={10} />
                          {timingWarnLabel}
                        </span>
                      )}
                    </div>
                    <span className={`cockpit-status ${tone.status}`} style={{ fontSize: 11.5 }}>
                      <span className={`cockpit-dot ${tone.dot}`} />
                      {pair.signal}
                    </span>
                  </div>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
                      alignItems: 'center',
                      gap: 10,
                      paddingTop: 8,
                      borderTop: '1px solid var(--border)',
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{t('美股锚均涨跌', 'US Anchor Avg')}</div>
                      <div className="mono num" style={{ fontSize: 15, fontWeight: 700, color: pctColor(pair.usAvgPct), fontVariantNumeric: 'tabular-nums' }}>
                        {formatPct(pair.usAvgPct)}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                        {pair.usLegs.map((l) => `${l.code} ${formatPct(l.pct)}`).join(' · ') || t('未加入自选', 'Not watched')}
                      </div>
                    </div>

                    <div style={{ textAlign: 'center', padding: '0 8px', borderLeft: '1px solid var(--border)', borderRight: '1px solid var(--border)' }}>
                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>{t('剪刀差(A-美)', 'Spread (CN−US)')}</div>
                      <div
                        className="mono num"
                        style={{
                          fontSize: 12.5,
                          fontWeight: 700,
                          fontVariantNumeric: 'tabular-nums',
                          color: pair.spreadPct == null ? 'var(--text-muted)' : pair.spreadPct >= 0 ? 'var(--teal)' : 'var(--amber)',
                        }}
                      >
                        {pair.spreadPct != null ? `${pair.spreadPct > 0 ? '+' : ''}${pair.spreadPct.toFixed(2)}pp` : '--'}
                      </div>
                    </div>

                    <div style={{ minWidth: 0, textAlign: 'right' }}>
                      <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>{t('A股映射均涨跌', 'CN Chain Avg')}</div>
                      <div className="mono num" style={{ fontSize: 15, fontWeight: 700, color: pctColor(pair.cnAvgPct), fontVariantNumeric: 'tabular-nums' }}>
                        {formatPct(pair.cnAvgPct)}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--text-secondary)', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                        {pair.cnLegs.map((l) => `${l.name} ${formatPct(l.pct)}`).join(' · ') || t('未加入自选', 'Not watched')}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </>
  );
};

/* ============================================================================
   4. Customizable Quote Table Column & Template Hooks (100% Bilingual)
   ============================================================================ */
export function useWatchlistQuoteColumns(params: {
  isReplaying: boolean;
  asOfDate: string | null;
  companySnapMap: Record<string, CompanySnapState>;
  strategySignalMap: Record<string, any>;
  getEffectiveLocalCoverage: (secid: string) => LocalCoverageItem | null;
  loadingCoverage: boolean;
  savingList: boolean;
  onOpenDetailModal: (secid: string) => void;
  onLoadCompanySnap: (item: WatchlistQuoteItem) => void;
  onQuickAnalyzeStock: (label: string) => void;
  onRemoveSecurity: (item: WatchlistQuoteItem) => void;
}): QuoteColumnDef<WatchlistQuoteItem>[] {
  const { t, lang, pctColor, upColor, downColor } = useI18n();
  const {
    isReplaying,
    asOfDate,
    companySnapMap,
    strategySignalMap,
    getEffectiveLocalCoverage,
    loadingCoverage,
    savingList,
    onOpenDetailModal,
    onLoadCompanySnap,
    onQuickAnalyzeStock,
    onRemoveSecurity,
  } = params;

  return useMemo<QuoteColumnDef<WatchlistQuoteItem>[]>(() => {
    const replayMuteTitle = t(
      `历史回溯态已静默当日盘口（截面日 ${asOfDate || ''}）`,
      `Live quote muted during replay (As-Of ${asOfDate || ''})`
    );
    const mutedDash = (
      <span title={replayMuteTitle} style={{ color: 'var(--text-muted)' }}>
        —
      </span>
    );
    return [
      {
        key: 'name',
        label: t('标的', 'Symbol'),
        category: 'quote',
        align: 'left',
        minWidth: 205,
        defaultVisible: true,
        sortable: true,
        sortValue: (row) => row.name,
        render: (item) => (
          <div style={{ display: 'flex', alignItems: 'center', gap: 7 }}>
            <MarketBadge kind={item.marketKind} />
            <strong style={{ color: 'var(--text)' }}>{item.name}</strong>
            <span className="mono" style={{ color: 'var(--text-muted)', fontSize: 11.5 }}>
              {item.secuCode}
            </span>
          </div>
        ),
      },
      {
        key: 'price',
        label: t('现价', 'Price'),
        category: 'quote',
        align: 'right',
        minWidth: 96,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.price),
        render: (item) =>
          isReplaying ? (
            <div className="mono num" style={{ fontWeight: 700, color: 'var(--text-muted)' }} title={replayMuteTitle}>
              —
            </div>
          ) : (
            <div className="mono num" style={{ fontWeight: 700, color: pctColor(item.pct) }}>
              <div>
                {item.price != null ? (
                  formatPrice(item.price, item.currency)
                ) : (
                  <span title={item.quoteNote || t('停牌或暂无最新报价', 'Halted or no live quote')} style={{ color: 'var(--text-muted)' }}>
                    —
                  </span>
                )}
              </div>
              {item.extendedQuote?.price != null && (
                <div style={{ fontSize: 10.5, color: pctColor(item.extendedQuote.pct), fontWeight: 600 }}>
                  {item.extendedQuote.label || t('盘后', 'Ext')} {formatPrice(item.extendedQuote.price, item.currency)}
                </div>
              )}
            </div>
          ),
      },
      {
        key: 'pct',
        label: t('涨跌幅', 'Chg %'),
        category: 'quote',
        align: 'right',
        minWidth: 92,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.pct),
        render: (item) =>
          isReplaying ? (
            <div>{formatQuotePctCell(null, t('历史回溯态已静默当日盘口', 'Live quote muted in replay'), { upColor, downColor })}</div>
          ) : (
            <div>
              {formatQuotePctCell(item.pct, item.quoteNote || t('暂无涨跌幅数据', 'No change data'), { upColor, downColor })}
              {item.extendedQuote?.pct != null && (
                <div style={{ fontSize: 10.5 }}>{formatQuotePctCell(item.extendedQuote.pct, null, { upColor, downColor })}</div>
              )}
            </div>
          ),
      },
      {
        key: 'quoteProvenance',
        label: t('时点/口径', 'Timing / Source'),
        category: 'quote',
        align: 'left',
        minWidth: 168,
        defaultVisible: true,
        sortable: false,
        tooltip: t(
          '逐股真实报价时点与四类诚实口径（直接报价 / 分时末点 / 上次收盘 / 时点未知，绝不以看板刷新时间冒充）',
          'Authentic per-symbol quote timing and source tier (direct / intraday-last / prev-close / unknown)'
        ),
        render: (item) =>
          formatQuoteProvenanceCell((item as WatchlistQuoteItemPhase2).quoteProvenance, {
            isReplaying,
            asOfDate,
          }),
      },
      {
        key: 'localCoverage',
        label: t('本地覆盖', 'Local Coverage'),
        category: 'quote',
        align: 'center',
        minWidth: 94,
        defaultVisible: true,
        sortable: false,
        tooltip: t(
          '本地行情仓历史日线覆盖状态（齐备 / 缺口N天 / 日历待核 / 补数中 / 未入库）',
          'Local historical warehouse coverage status (ready / gap / calendar uncertain / repairing / missing)'
        ),
        render: (item) =>
          formatLocalCoverageCell(getEffectiveLocalCoverage(item.secid), {
            isReplaying,
            loading: loadingCoverage,
          }),
      },
      {
        key: 'intraday',
        label: t('盘中分时+量', 'Intraday'),
        category: 'quote',
        align: 'center',
        width: 136,
        minWidth: 130,
        defaultVisible: true,
        sortable: false,
        render: (item) =>
          isReplaying ? (
            <span
              className="mono"
              title={replayMuteTitle}
              style={{ cursor: 'pointer', fontSize: 11, color: 'var(--text-muted)' }}
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetailModal(item.secid);
              }}
            >
              {t('历史态已静默', 'Replay Muted')}
            </span>
          ) : (
            <div
              style={{ cursor: 'pointer', display: 'inline-block', width: 120 }}
              onClick={(e) => {
                e.stopPropagation();
                onOpenDetailModal(item.secid);
              }}
            >
              <IntradayVolumeChart
                intraday={item.intraday}
                preClose={item.preClose}
                pct={item.pct}
                height={38}
                currencySymbol={currencyPrefix(item.currency)}
              />
            </div>
          ),
      },
      {
        key: 'amount',
        label: t('成交额', 'Turnover'),
        category: 'flow',
        align: 'right',
        minWidth: 94,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.amount),
        render: (item) => {
          if (isReplaying) return mutedDash;
          const txt = formatAmount(item, lang);
          return txt === '--' ? (
            <span title={item.quoteNote || t('暂无成交额数据', 'No turnover data')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ) : (
            <span className="mono num">{txt}</span>
          );
        },
      },
      {
        key: 'volume',
        label: t('成交量', 'Volume'),
        category: 'flow',
        align: 'right',
        minWidth: 94,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.volume),
        render: (item) => {
          if (isReplaying) return mutedDash;
          const txt = formatVolume(item, lang);
          return txt === '--' ? (
            <span title={item.quoteNote || t('暂无成交量数据', 'No volume data')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ) : (
            <span className="mono num">{txt}</span>
          );
        },
      },
      {
        key: 'turnoverPct',
        label: t('换手率', 'Turn %'),
        category: 'flow',
        align: 'right',
        minWidth: 82,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.turnoverPct),
        render: (item) =>
          isReplaying ? (
            mutedDash
          ) : item.turnoverPct != null ? (
            <span className="mono num">{item.turnoverPct.toFixed(2)}%</span>
          ) : (
            <span title={t('暂无换手率数据', 'No turnover rate')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ),
      },
      {
        key: 'volumeRatio',
        label: t('量比', 'Vol Ratio'),
        category: 'flow',
        align: 'right',
        minWidth: 72,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.volumeRatio),
        render: (item) =>
          isReplaying ? (
            mutedDash
          ) : item.volumeRatio != null ? (
            <span className="mono num">{item.volumeRatio.toFixed(2)}</span>
          ) : (
            <span title={t('暂无量比数据', 'No volume ratio')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ),
      },
      {
        key: 'amplitudePct',
        label: t('振幅', 'Amp %'),
        category: 'quote',
        align: 'right',
        minWidth: 76,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.amplitudePct),
        render: (item) =>
          isReplaying ? (
            mutedDash
          ) : item.amplitudePct != null ? (
            <span className="mono num">{item.amplitudePct.toFixed(2)}%</span>
          ) : (
            <span title={t('暂无振幅数据', 'No amplitude')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ),
      },
      {
        key: 'marketCapPe',
        label: t('总市值 / PE', 'Mkt Cap / PE'),
        category: 'valuation',
        align: 'right',
        minWidth: 126,
        defaultVisible: true,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.marketKind === 'US' ? row.totalCapUsdB : row.totalCapYi),
        render: (item) => {
          if (isReplaying) {
            return (
              <div className="mono num">
                <div>{mutedDash}</div>
              </div>
            );
          }
          const capTxt = formatMarketCap(item, lang);
          return (
            <div className="mono num">
              <div>
                {capTxt === '--' ? <span style={{ color: 'var(--text-muted)' }}>—</span> : capTxt}
                {item.peTtm != null && item.peTtm > 0 ? ` / ${item.peTtm.toFixed(0)}x` : ''}
              </div>
              {companySnapMap[item.secid] && !companySnapMap[item.secid].loading && !companySnapMap[item.secid].error && (
                <div style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                  ROE {companySnapMap[item.secid].roePct != null ? `${companySnapMap[item.secid].roePct!.toFixed(1)}%` : '—'} · YoY{' '}
                  {companySnapMap[item.secid].revYoyPct != null
                    ? `${companySnapMap[item.secid].revYoyPct! >= 0 ? '+' : ''}${companySnapMap[item.secid].revYoyPct!.toFixed(1)}%`
                    : '—'}
                </div>
              )}
            </div>
          );
        },
      },
      {
        key: 'pb',
        label: t('市净率 PB', 'P/B'),
        category: 'valuation',
        align: 'right',
        minWidth: 82,
        defaultVisible: false,
        sortable: !isReplaying,
        sortValue: (row) => (isReplaying ? null : row.pb),
        render: (item) =>
          isReplaying ? (
            mutedDash
          ) : item.pb != null ? (
            <span className="mono num">{item.pb.toFixed(2)}x</span>
          ) : (
            <span title={t('暂无市净率数据', 'No P/B data')} style={{ color: 'var(--text-muted)' }}>
              —
            </span>
          ),
      },
      {
        key: 'signal',
        label: t('策略信号', 'Signal'),
        category: 'signal',
        align: 'left',
        minWidth: 112,
        defaultVisible: false,
        sortable: false,
        render: (item) => {
          if (isReplaying) return mutedDash;
          const sig = strategySignalMap[item.secid]?.latestSignal;
          if (!sig) return <span style={{ color: 'var(--text-muted)' }}>—</span>;
          const isB = sig.side === 'BUY';
          return (
            <span
              className="mono"
              style={{ color: isB ? 'var(--violet)' : 'var(--navy)', fontWeight: 700, fontSize: 11.5 }}
              title={`${sig.strategyName} · ${sig.date} @${sig.price} · ${sig.reason}`}
            >
              {isB ? t('策B', 'BUY') : t('策S', 'SELL')} {sig.barsAgo === 0 ? t('今日', 'Today') : t(`${sig.barsAgo}日前`, `${sig.barsAgo}d ago`)}
            </span>
          );
        },
      },
      {
        key: 'group',
        label: t('自选分组', 'Group'),
        category: 'custom',
        align: 'left',
        minWidth: 98,
        defaultVisible: true,
        sortable: true,
        sortValue: (row) => row.group,
        render: (item) => <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{item.group || t('默认自选', 'Default')}</span>,
      },
      {
        key: 'actions',
        label: t('操作', 'Actions'),
        category: 'custom',
        align: 'right',
        minWidth: 196,
        defaultVisible: true,
        sortable: false,
        render: (item) => (
          <div className="cockpit-action-group" style={{ verticalAlign: 'middle' }} onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              className="cockpit-seg-btn"
              style={{ padding: '3px 7px', fontSize: 11.5 }}
              onClick={() => onOpenDetailModal(item.secid)}
            >
              {t('K线', 'Chart')}
            </button>
            {(item.marketKind === 'CN' || item.marketKind === 'US' || item.marketKind === 'HK') && (
              <button
                type="button"
                className="cockpit-seg-btn"
                style={{ padding: '3px 7px', fontSize: 11.5 }}
                disabled={isReplaying || Boolean(companySnapMap[item.secid]?.loading)}
                onClick={() => onLoadCompanySnap(item)}
                title={
                  isReplaying
                    ? t(
                        `历史回溯态（${asOfDate || '历史截面'}）下最新年报财务摘要已静默，防止未来数据泄露`,
                        `Annual financials muted during replay (${asOfDate || ''})`
                      )
                    : t('行内按需加载 ROE / 营收增速', 'Load inline ROE & revenue growth')
                }
              >
                {companySnapMap[item.secid]?.loading ? '…' : t('财务', 'Fin')}
              </button>
            )}
            <button
              type="button"
              className="cockpit-seg-btn"
              style={{ padding: '3px 7px', fontSize: 11.5, color: 'var(--navy)' }}
              onClick={() => onQuickAnalyzeStock(`${item.name}（${item.secuCode}）`)}
            >
              {t('AI研判', 'AI')}
            </button>
            <button
              type="button"
              className="cockpit-seg-btn"
              disabled={savingList || isReplaying}
              style={{
                padding: '3px 6px',
                ...(isReplaying ? { opacity: 0.45, cursor: 'not-allowed' } : undefined),
              }}
              onClick={() => {
                if (!isReplaying) onRemoveSecurity(item);
              }}
              title={
                isReplaying
                  ? t(`历史回溯态（${asOfDate || '回溯中'}）下禁止移除自选`, `Removing symbols disabled during replay`)
                  : t('移除自选', 'Remove from watchlist')
              }
            >
              <Trash2 size={12} color="var(--text-muted)" />
            </button>
          </div>
        ),
      },
    ];
  }, [
    t,
    lang,
    asOfDate,
    companySnapMap,
    downColor,
    getEffectiveLocalCoverage,
    isReplaying,
    loadingCoverage,
    onLoadCompanySnap,
    onOpenDetailModal,
    onQuickAnalyzeStock,
    onRemoveSecurity,
    pctColor,
    savingList,
    strategySignalMap,
    upColor,
  ]);
}

export function useWatchlistQuoteTemplates(): QuoteTableTemplate[] {
  const { t } = useI18n();
  return useMemo<QuoteTableTemplate[]>(
    () => [
      {
        id: 'default',
        name: t('默认看盘', 'Default'),
        columns: [
          'name',
          'price',
          'pct',
          'quoteProvenance',
          'localCoverage',
          'intraday',
          'amount',
          'volume',
          'turnoverPct',
          'volumeRatio',
          'amplitudePct',
          'marketCapPe',
          'group',
          'actions',
        ],
        fontSize: 13,
        sortKey: null,
        sortDir: null,
      },
      {
        id: 'flow_focus',
        name: t('盯资金', 'Flow Focus'),
        columns: ['name', 'price', 'pct', 'quoteProvenance', 'amount', 'volume', 'turnoverPct', 'volumeRatio', 'amplitudePct', 'signal', 'actions'],
        fontSize: 13,
        sortKey: 'amount',
        sortDir: 'desc',
      },
      {
        id: 'valuation_focus',
        name: t('看估值', 'Valuation'),
        columns: ['name', 'price', 'pct', 'quoteProvenance', 'marketCapPe', 'pb', 'group', 'actions'],
        fontSize: 13,
        sortKey: 'marketCapPe',
        sortDir: 'desc',
      },
    ],
    [t]
  );
}
