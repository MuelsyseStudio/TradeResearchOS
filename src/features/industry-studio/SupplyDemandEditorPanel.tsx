import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Database,
  ExternalLink,
  Eye,
  GitBranch,
  Loader2,
  Lock,
  Plus,
  Radar,
  RefreshCw,
  Scale,
  ShieldAlert,
  Trash2,
  TrendingUp,
  Unlock,
} from 'lucide-react';
import {
  STAGE_LABELS,
  canonicalTicker,
  createEmptyChainNode,
  createEmptyEvidenceItem,
  createEmptyForecastItem,
  createEmptyPrimarySignal,
  formatNullablePct,
  formatNullableRatio,
  getStageLabel,
  parseNullableNumberInput,
} from './types';
import { useI18n } from '../../i18n';
import type {
  ChainImageAsset,
  ChainNode,
  ChainNodeTicker,
  EvidenceGrade,
  EvidenceItem,
  ForecastItem,
  IndustryStudioViewProps,
  PrimarySignalItem,
  SupplyDemandSheet,
} from './types';

export interface SupplyDemandEditorPanelProps {
  mode: 'chain' | 'sheet';
  chainNodes: ChainNode[];
  chainImages: ChainImageAsset[];
  sheet: SupplyDemandSheet;
  selectedNodeId: string | null;
  onSelectNode: (id: string | null) => void;
  highlightTargetId?: string | null;
  enrichingFundamentals?: boolean;
  onChangeNodes: (next: ChainNode[]) => void;
  onChangeSheet: (next: SupplyDemandSheet) => void;
  onEnrichFundamentals: (tickers?: string[]) => Promise<void>;
  onOpenEntity?: IndustryStudioViewProps['onOpenEntity'];
  onComparePeers?: IndustryStudioViewProps['onComparePeers'];
  onPreviewImage?: (imageId: string) => void;
}

const PENETRATION_OPTIONS: Array<{
  value: SupplyDemandSheet['demand']['penetrationStage'];
  label: string;
  labelEn: string;
}> = [
  { value: '0_to_1', label: '0→1 商业破冰', labelEn: '0→1 Breakthrough' },
  { value: '1_to_10', label: '1→10 渗透爆发', labelEn: '1→10 Rapid Adoption' },
  { value: 'replacement_cycle', label: '存量替换周期', labelEn: 'Replacement Cycle' },
  { value: 'unknown', label: '待确认', labelEn: 'Unconfirmed' },
];

const ANTI_INVOLUTION_OPTIONS: Array<{
  value: SupplyDemandSheet['supply']['antiInvolutionStage'];
  label: string;
  labelEn: string;
}> = [
  { value: 'none', label: '无供给约束', labelEn: 'No Supply Cap' },
  { value: 'verbal_invalid', label: '口头倡议(无效)', labelEn: 'Verbal Only (Weak)' },
  { value: 'stage1_hard_cap', label: '阶段1·硬约束限产', labelEn: 'Stage 1 · Hard Cap' },
  { value: 'stage2_plateau', label: '阶段2·平台出清', labelEn: 'Stage 2 · Shakeout' },
  { value: 'stage3_dividend', label: '阶段3·格局红利', labelEn: 'Stage 3 · Consolidation Dividend' },
];

const PRIMARY_KIND_OPTIONS: Array<{ value: PrimarySignalItem['kind']; label: string; labelEn: string }> = [
  { value: 'cvc_jv', label: 'CVC / 产业合资', labelEn: 'CVC / Strategic JV' },
  { value: 'ipo_prospectus', label: 'IPO 招股书披露', labelEn: 'IPO Prospectus' },
  { value: 'institute_standard', label: '院所 / 行业标准', labelEn: 'Institute / Industry Std' },
  { value: 'primary_valuation', label: '一级估值与融资锚', labelEn: 'Primary Valuation Anchor' },
];

const VALID_PEER_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,19}$/;

function extractComparablePeerCodes(tickers: ChainNode['tickers'] | undefined): string[] {
  if (!Array.isArray(tickers)) return [];
  const seen = new Set<string>();
  const codes: string[] = [];
  for (const tk of tickers) {
    const raw = String(tk?.code || '').trim();
    if (!raw || !VALID_PEER_CODE_RE.test(raw)) continue;
    const key = canonicalTicker(raw) || raw.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    codes.push(raw);
  }
  return codes;
}

export const SupplyDemandEditorPanel: React.FC<SupplyDemandEditorPanelProps> = ({
  mode,
  chainNodes,
  chainImages,
  sheet,
  selectedNodeId,
  onSelectNode,
  highlightTargetId,
  enrichingFundamentals = false,
  onChangeNodes,
  onChangeSheet,
  onEnrichFundamentals,
  onOpenEntity,
  onComparePeers,
  onPreviewImage,
}) => {
  const { lang, t } = useI18n();
  const emptyMetricText = t('待补', 'TBD');
  const [collapsedNodes, setCollapsedNodes] = useState<Record<string, boolean>>({});
  const [tickerDrafts, setTickerDrafts] = useState<
    Record<string, { code: string; name: string; role: string }>
  >({});
  const [expandedTickerMetrics, setExpandedTickerMetrics] = useState<Record<string, boolean>>({});
  const [editingTickerKey, setEditingTickerKey] = useState<string | null>(null);

  const sortedNodes = useMemo(() => {
    const indexed = chainNodes.map((node, originalIdx) => ({ node, originalIdx }));
    indexed.sort((a, b) => {
      const ra =
        typeof a.node.profitCaptureRank === 'number' && Number.isFinite(a.node.profitCaptureRank)
          ? a.node.profitCaptureRank
          : Number.POSITIVE_INFINITY;
      const rb =
        typeof b.node.profitCaptureRank === 'number' && Number.isFinite(b.node.profitCaptureRank)
          ? b.node.profitCaptureRank
          : Number.POSITIVE_INFINITY;
      if (ra !== rb) return ra - rb;
      return a.originalIdx - b.originalIdx;
    });
    return indexed.map((entry) => entry.node);
  }, [chainNodes]);

  const rankedNodeIds = useMemo(
    () =>
      sortedNodes
        .filter((n) => typeof n.profitCaptureRank === 'number' && Number.isFinite(n.profitCaptureRank))
        .map((n) => n.id),
    [sortedNodes]
  );

  const totalTickerCount = useMemo(
    () => chainNodes.reduce((acc, n) => acc + (n.tickers?.length || 0), 0),
    [chainNodes]
  );

  // ============================================================================
  // Chain Mode Mutations
  // ============================================================================
  const updateNode = (
    nodeId: string,
    patch: Partial<ChainNode>,
    explicitLockToggle = false
  ) => {
    const next = chainNodes.map((n) => {
      if (n.id !== nodeId) return n;
      return {
        ...n,
        ...patch,
        editedBy: explicitLockToggle ? n.editedBy : 'user',
        manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
      };
    });
    onChangeNodes(next);
  };

  const renumberRankedOnly = (ordered: ChainNode[]): ChainNode[] => {
    let nextRank = 1;
    return ordered.map((n) => {
      if (typeof n.profitCaptureRank === 'number' && Number.isFinite(n.profitCaptureRank)) {
        const assigned = nextRank++;
        return assigned === n.profitCaptureRank ? n : { ...n, profitCaptureRank: assigned };
      }
      return { ...n, profitCaptureRank: null };
    });
  };

  const handleAddNode = () => {
    const created = createEmptyChainNode(null, t('新产业链环节', 'New Chain Node'));
    onChangeNodes([...chainNodes, created]);
    onSelectNode(created.id);
  };

  const handleDeleteNode = (nodeId: string) => {
    const remaining = renumberRankedOnly(sortedNodes.filter((n) => n.id !== nodeId));
    onChangeNodes(remaining);
    if (selectedNodeId === nodeId) {
      onSelectNode(remaining[0]?.id ?? null);
    }
  };

  const handleMoveNodeRank = (nodeId: string, direction: 'up' | 'down') => {
    const ranked = sortedNodes.filter(
      (n) => typeof n.profitCaptureRank === 'number' && Number.isFinite(n.profitCaptureRank)
    );
    const unranked = sortedNodes.filter(
      (n) => !(typeof n.profitCaptureRank === 'number' && Number.isFinite(n.profitCaptureRank))
    );

    const rankedIdx = ranked.findIndex((n) => n.id === nodeId);
    if (rankedIdx >= 0) {
      const swapIdx = direction === 'up' ? rankedIdx - 1 : rankedIdx + 1;
      if (swapIdx < 0 || swapIdx >= ranked.length) return;
      const nextRanked = [...ranked];
      const moved = nextRanked[rankedIdx];
      const other = nextRanked[swapIdx];
      nextRanked[rankedIdx] = { ...other, editedBy: 'user', manualLocked: true };
      nextRanked[swapIdx] = { ...moved, editedBy: 'user', manualLocked: true };
      const normalizedRanked = nextRanked.map((n, i) => ({ ...n, profitCaptureRank: i + 1 }));
      // Keep untouched unranked nodes strictly as null
      onChangeNodes([...normalizedRanked, ...unranked]);
      return;
    }

    // Unranked node: clicking 'up' explicitly assigns it into the ranked tail while keeping other unranked nodes null
    if (direction === 'up') {
      const unrankedIdx = unranked.findIndex((n) => n.id === nodeId);
      if (unrankedIdx < 0) return;
      const promoted: ChainNode = {
        ...unranked[unrankedIdx],
        profitCaptureRank: ranked.length + 1,
        editedBy: 'user',
        manualLocked: true,
      };
      const remainingUnranked = unranked.filter((n) => n.id !== nodeId);
      const normalizedRanked = [...ranked, promoted].map((n, i) => ({
        ...n,
        profitCaptureRank: i + 1,
      }));
      onChangeNodes([...normalizedRanked, ...remainingUnranked]);
    }
  };

  const handleClearNodeRank = (nodeId: string) => {
    const next = sortedNodes.map((n) =>
      n.id === nodeId
        ? { ...n, profitCaptureRank: null, editedBy: 'user' as const, manualLocked: true }
        : n
    );
    onChangeNodes(renumberRankedOnly(next));
  };

  const handleAddTicker = (nodeId: string) => {
    const draft = tickerDrafts[nodeId] || { code: '', name: '', role: '' };
    const code = draft.code.trim();
    const name = draft.name.trim();
    if (!code && !name) return;
    const node = chainNodes.find((n) => n.id === nodeId);
    if (!node) return;
    const newTicker: ChainNodeTicker = {
      code: code || name,
      name: name || code,
      role: draft.role.trim() || t('核心标的', 'Core Ticker'),
      fundamentalsSnapshot: null,
    };
    updateNode(nodeId, { tickers: [...(node.tickers || []), newTicker] });
    setTickerDrafts((prev) => ({ ...prev, [nodeId]: { code: '', name: '', role: '' } }));
  };

  const handleUpdateTicker = (
    nodeId: string,
    tickerIdx: number,
    patch: Partial<ChainNodeTicker>
  ) => {
    const node = chainNodes.find((n) => n.id === nodeId);
    if (!node) return;
    const nextTickers = (node.tickers || []).map((tk, i) => {
      if (i !== tickerIdx) return tk;
      const codeChanged =
        patch.code !== undefined &&
        canonicalTicker(patch.code) !== canonicalTicker(tk.code);
      return {
        ...tk,
        ...patch,
        ...(codeChanged ? { fundamentalsSnapshot: null } : {}),
      };
    });
    updateNode(nodeId, { tickers: nextTickers });
  };

  const handleRemoveTicker = (nodeId: string, tickerIdx: number) => {
    const node = chainNodes.find((n) => n.id === nodeId);
    if (!node) return;
    updateNode(nodeId, {
      tickers: (node.tickers || []).filter((_, i) => i !== tickerIdx),
    });
  };

  const handleToggleLinkedImage = (nodeId: string, imageId: string) => {
    const node = chainNodes.find((n) => n.id === nodeId);
    if (!node) return;
    const exists = (node.linkedImageIds || []).includes(imageId);
    const nextIds = exists
      ? node.linkedImageIds.filter((id) => id !== imageId)
      : [...(node.linkedImageIds || []), imageId];
    updateNode(nodeId, { linkedImageIds: nextIds });
  };

  // ============================================================================
  // Sheet Mode Mutations (Demand / Supply / Fact <-> Forecast Swap / Risk / Radar)
  // ============================================================================
  const patchSheet = (
    updater: (prev: SupplyDemandSheet) => SupplyDemandSheet,
    explicitLockToggle = false
  ) => {
    const updated = updater(sheet);
    onChangeSheet({
      ...updated,
      editedBy: explicitLockToggle ? updated.editedBy : 'user',
      manualLocked: explicitLockToggle ? updated.manualLocked : true,
    });
  };

  const updateFact = (
    side: 'demand' | 'supply',
    id: string,
    patch: Partial<EvidenceItem>,
    explicitLockToggle = false
  ) => {
    patchSheet((prev) => ({
      ...prev,
      [side]: {
        ...prev[side],
        facts: prev[side].facts.map((f) =>
          f.id === id
            ? {
                ...f,
                ...patch,
                editedBy: explicitLockToggle ? f.editedBy : 'user',
                manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
              }
            : f
        ),
      },
    }));
  };

  const updateForecast = (
    side: 'demand' | 'supply',
    id: string,
    patch: Partial<ForecastItem>,
    explicitLockToggle = false
  ) => {
    patchSheet((prev) => ({
      ...prev,
      [side]: {
        ...prev[side],
        forecasts: prev[side].forecasts.map((f) =>
          f.id === id
            ? {
                ...f,
                ...patch,
                editedBy: explicitLockToggle ? f.editedBy : 'user',
                manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
              }
            : f
        ),
      },
    }));
  };

  const moveFactToForecast = (side: 'demand' | 'supply', item: EvidenceItem) => {
    const converted: ForecastItem = {
      id: item.id,
      text: item.text,
      source: item.source,
      date: item.date,
      physicalDeviationNote: '',
      editedBy: 'user',
      manualLocked: true,
    };
    patchSheet((prev) => ({
      ...prev,
      [side]: {
        ...prev[side],
        facts: prev[side].facts.filter((f) => f.id !== item.id),
        forecasts: [converted, ...prev[side].forecasts],
      },
    }));
  };

  const promoteForecastToFact = (side: 'demand' | 'supply', item: ForecastItem) => {
    const converted: EvidenceItem = {
      id: item.id,
      text: item.text,
      source: item.source,
      date: item.date,
      grade: '',
      editedBy: 'user',
      manualLocked: true,
    };
    patchSheet((prev) => ({
      ...prev,
      [side]: {
        ...prev[side],
        forecasts: prev[side].forecasts.filter((f) => f.id !== item.id),
        facts: [converted, ...prev[side].facts],
      },
    }));
  };

  const updatePrimarySignal = (
    id: string,
    patch: Partial<PrimarySignalItem>,
    explicitLockToggle = false
  ) => {
    patchSheet((prev) => ({
      ...prev,
      primarySignals: prev.primarySignals.map((sig) =>
        sig.id === id
          ? {
              ...sig,
              ...patch,
              editedBy: explicitLockToggle ? sig.editedBy : 'user',
              manualLocked: explicitLockToggle ? Boolean(patch.manualLocked) : true,
            }
          : sig
      ),
    }));
  };

  const scrollToStep = (stepId: string) => {
    const el = document.querySelector(`[data-istudio-step="${stepId}"]`);
    el?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  // ============================================================================
  // RENDER MODE 1: CHAIN TOPOLOGY & PROFIT ALLOCATION
  // ============================================================================
  if (mode === 'chain') {
    return (
      <section className="istudio-panel">
        <div className="istudio-panel-head">
          <div className="istudio-panel-title">
            <GitBranch size={15} color="var(--navy)" />
            <span>{t('产业链环节与利润捕获排序', 'Value-Chain Nodes & Profit Capture Ranking')}</span>
            <span className="istudio-tab-count">{sortedNodes.length}</span>
            <span style={{ fontSize: 11, fontWeight: 500, color: 'var(--text-muted)' }}>
              {t('(#1 = 利润最厚环节)', '(#1 = Highest Margin Capture)')}
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="istudio-btn istudio-btn-xs istudio-btn-teal"
              disabled={enrichingFundamentals || totalTickerCount === 0}
              onClick={() => void onEnrichFundamentals()}
              title={t(
                '批量抓取所有环节核心标的最新年报毛利率、ROE、OCF/净利与研发占比',
                'Batch-fetch latest annual gross margin, ROE, OCF/NI, and R&D ratio for all mapped tickers'
              )}
            >
              {enrichingFundamentals ? (
                <Loader2 size={12} className="istudio-spin" />
              ) : (
                <Database size={12} />
              )}
              {t(`一键回填核心标的年报指标 (${totalTickerCount})`, `Enrich Annual Metrics (${totalTickerCount})`)}
            </button>
            <button
              type="button"
              className="istudio-btn istudio-btn-xs istudio-btn-primary"
              onClick={handleAddNode}
            >
              <Plus size={12} />
              {t('新增环节', 'Add Node')}
            </button>
          </div>
        </div>

        <div className="istudio-panel-body">
          {sortedNodes.length === 0 ? (
            <div className="istudio-empty">
              <div style={{ fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 4 }}>
                {t('尚未建立产业链环节', 'No value-chain nodes yet')}
              </div>
              <div>
                {t(
                  '点击右上角「新增环节」手工搭建，或在顶部材料条上传招股书 / 卖方深度研报自动拆解。',
                  'Click "Add Node" above to build manually, or upload a prospectus / deep-dive report in the top ingestion bar.'
                )}
              </div>
            </div>
          ) : (
            sortedNodes.map((node) => {
              const isSelected = selectedNodeId === node.id;
              const isCollapsed = Boolean(collapsedNodes[node.id]);
              const isHighlighted = highlightTargetId === node.id;
              const draft = tickerDrafts[node.id] || { code: '', name: '', role: '' };
              const hasRank =
                typeof node.profitCaptureRank === 'number' &&
                Number.isFinite(node.profitCaptureRank);
              const rankedPos = hasRank ? rankedNodeIds.indexOf(node.id) : -1;

              return (
                <article
                  key={node.id}
                  data-audit-target={node.id}
                  data-istudio-target={node.id}
                  className={`istudio-node-card ${
                    isSelected ? 'istudio-node-card-selected' : ''
                  } ${isHighlighted ? 'istudio-highlight-pulse' : ''}`}
                  onClick={() => onSelectNode(node.id)}
                >
                  {/* Node Header */}
                  <div className="istudio-node-head">
                    <span
                      className={`istudio-rank-pill ${
                        node.profitCaptureRank === 1 ? 'istudio-rank-pill-top' : ''
                      }`}
                      style={
                        !hasRank
                          ? {
                              background: 'var(--bg-elev)',
                              color: 'var(--text-muted)',
                              borderColor: 'var(--border)',
                              fontWeight: 600,
                            }
                          : undefined
                      }
                      title={
                        hasRank
                          ? t(
                              '利润捕获排序（#1 为全产业链最厚利润环节；点击可取消排序回到 #待排）',
                              'Profit capture rank (#1 = highest margin; click to clear rank)'
                            )
                          : t('尚未评定利润排序（点击右侧 ↑ 加入排序）', 'Unranked (click ↑ to assign rank)')
                      }
                      onClick={(e) => {
                        if (!hasRank) return;
                        e.stopPropagation();
                        handleClearNodeRank(node.id);
                      }}
                    >
                      {hasRank ? `#${node.profitCaptureRank}` : t('#待排', '#Unranked')}
                    </span>

                    <div style={{ display: 'inline-flex', gap: 2 }}>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-icon"
                        title={hasRank ? t('提升利润排序', 'Rank Higher') : t('加入利润排序末尾', 'Add to Ranking')}
                        disabled={hasRank && rankedPos === 0}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMoveNodeRank(node.id, 'up');
                        }}
                      >
                        <ArrowUp size={11} />
                      </button>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-icon"
                        title={t('降低利润排序', 'Rank Lower')}
                        disabled={!hasRank || rankedPos === rankedNodeIds.length - 1}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleMoveNodeRank(node.id, 'down');
                        }}
                      >
                        <ArrowDown size={11} />
                      </button>
                    </div>

                    <input
                      className="istudio-input istudio-input-sm"
                      style={{ flex: '1 1 160px', fontWeight: 700, minWidth: 130 }}
                      value={node.segmentName}
                      placeholder={t('环节名称（如：行星滚柱丝杠 / 光模块封装）', 'Segment name (e.g. Planetary Roller Screw / Optical Transceiver)')}
                      onChange={(e) => updateNode(node.id, { segmentName: e.target.value })}
                    />

                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto', minWidth: 118 }}
                      value={node.stage}
                      onChange={(e) =>
                        updateNode(node.id, { stage: e.target.value as ChainNode['stage'] })
                      }
                    >
                      {(Object.keys(STAGE_LABELS) as Array<ChainNode['stage']>).map((st) => (
                        <option key={st} value={st}>
                          {getStageLabel(st, lang)}
                        </option>
                      ))}
                    </select>

                    {onComparePeers && node.tickers.length >= 2 && (() => {
                      const validPeerCodes = extractComparablePeerCodes(node.tickers);
                      const canCompare = validPeerCodes.length >= 2;
                      return (
                        <button
                          type="button"
                          className="istudio-btn istudio-btn-xs"
                          disabled={!canCompare}
                          title={
                            canCompare
                              ? t(
                                  `在同行对照视图并排比对本环节 ${validPeerCodes.length} 家有效标的财报`,
                                  `Compare financials side-by-side for ${validPeerCodes.length} valid tickers in this node`
                                )
                              : t(
                                  '本环节有效证券代码不足 2 家（纯中文占位名无法直接对照，请先补充股票代码）',
                                  'Need at least 2 valid ticker codes to compare peers'
                                )
                          }
                          onClick={(e) => {
                            e.stopPropagation();
                            if (canCompare) {
                              onComparePeers(validPeerCodes, node.segmentName || undefined);
                            }
                          }}
                        >
                          {t('本环节同行对照', 'Compare Peers')}
                        </button>
                      );
                    })()}

                    <button
                      type="button"
                      className={`istudio-lock-btn ${
                        node.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
                      }`}
                      title={t(
                        '切换人工锁定（锁定后增量研报不会静默覆盖）',
                        'Toggle manual lock (prevents incremental reports from silently overwriting)'
                      )}
                      onClick={(e) => {
                        e.stopPropagation();
                        updateNode(node.id, { manualLocked: !node.manualLocked }, true);
                      }}
                    >
                      {node.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                      {node.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                    </button>

                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                      title={isCollapsed ? t('展开详情', 'Expand') : t('收起详情', 'Collapse')}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCollapsedNodes((prev) => ({ ...prev, [node.id]: !prev[node.id] }));
                      }}
                    >
                      {isCollapsed ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
                    </button>

                    <button
                      type="button"
                      className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-danger"
                      title={t('删除该环节', 'Delete Node')}
                      onClick={(e) => {
                        e.stopPropagation();
                        if (window.confirm(t(`确认删除环节「${node.segmentName}」？`, `Delete node "${node.segmentName}"?`))) {
                          handleDeleteNode(node.id);
                        }
                      }}
                    >
                      <Trash2 size={11} />
                    </button>
                  </div>

                  {/* Node Body */}
                  {!isCollapsed && (
                    <div className="istudio-node-body">
                      {/* Structural Attributes */}
                      <div className="istudio-form-grid-3">
                        <div>
                          <div className="istudio-field-label">{t('瓶颈刚性', 'Bottleneck Rigidity')}</div>
                          <select
                            className="istudio-select istudio-select-sm"
                            value={node.bottleneckRigidity}
                            onChange={(e) =>
                              updateNode(node.id, {
                                bottleneckRigidity: e.target.value as ChainNode['bottleneckRigidity'],
                              })
                            }
                          >
                            <option value="high">{t('高刚性（卡脖子/独家）', 'High (Chokepoint / Sole Source)')}</option>
                            <option value="medium">{t('中刚性（有壁垒可扩）', 'Medium (Moat, Expandable)')}</option>
                            <option value="low">{t('低刚性（易内卷同质）', 'Low (Commoditized / Price War)')}</option>
                          </select>
                        </div>

                        <div>
                          <div className="istudio-field-label">{t('扩产周期', 'Expansion Lead Time')}</div>
                          <input
                            className="istudio-input istudio-input-sm"
                            value={node.expansionCycleMonths}
                            placeholder={t('例：18-24个月（核心设备交付受限）', 'e.g. 18-24 months (key tool lead time)')}
                            onChange={(e) =>
                              updateNode(node.id, { expansionCycleMonths: e.target.value })
                            }
                          />
                        </div>

                        <div>
                          <div className="istudio-field-label">{t('成本曲线与格局', 'Cost Curve & Structure')}</div>
                          <select
                            className="istudio-select istudio-select-sm"
                            value={node.costCurveDirection}
                            onChange={(e) =>
                              updateNode(node.id, {
                                costCurveDirection: e.target.value as ChainNode['costCurveDirection'],
                              })
                            }
                          >
                            <option value="counter_clockwise">{t('逆时针（降本且份额集中）', 'Counter-Clockwise (Lower Cost + Consolidating)')}</option>
                            <option value="flat_involution">{t('平坦内卷（价格战消耗）', 'Flat Involution (Price War)')}</option>
                            <option value="negative_second_deriv">{t('边际恶化（二阶导转负）', 'Deteriorating (Negative 2nd Deriv)')}</option>
                            <option value="unknown">{t('待核验', 'Unverified')}</option>
                          </select>
                        </div>
                      </div>

                      <div className="istudio-form-grid-2">
                        <div>
                          <div className="istudio-field-label">{t('BOM 占比与定价权', 'BOM Share & Pricing Power')}</div>
                          <input
                            className="istudio-input istudio-input-sm"
                            value={node.bomShareAndPricingPower}
                            placeholder={t('例：占整机 BOM 18%，客户切换认证需 12 个月', 'e.g. 18% of BOM, 12-month customer qualification')}
                            onChange={(e) =>
                              updateNode(node.id, { bomShareAndPricingPower: e.target.value })
                            }
                          />
                        </div>

                        <div>
                          <div className="istudio-field-label">{t('环节批注与竞争壁垒', 'Segment Notes & Moat')}</div>
                          <input
                            className="istudio-input istudio-input-sm"
                            value={node.notes}
                            placeholder={t('补充工艺良率、国产替代进度或利润传导机制...', 'Add yield rate, localization progress, or margin transmission...')}
                            onChange={(e) => updateNode(node.id, { notes: e.target.value })}
                          />
                        </div>
                      </div>

                      {/* Linked Images Checkboxes */}
                      {chainImages.length > 0 && (
                        <div>
                          <div className="istudio-field-label">
                            <span>{t('关联原图（勾选后支持左侧一键过滤）', 'Linked Images (check to filter on left gallery)')}</span>
                          </div>
                          <div className="istudio-linked-imgs">
                            {chainImages.map((img) => {
                              const checked = (node.linkedImageIds || []).includes(img.id);
                              return (
                                <label
                                  key={img.id}
                                  className={`istudio-img-link-chip ${
                                    checked ? 'istudio-img-link-chip-on' : ''
                                  }`}
                                  onClick={(e) => e.stopPropagation()}
                                >
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => handleToggleLinkedImage(node.id, img.id)}
                                  />
                                  <span>
                                    {img.pageNumber !== null ? `P.${img.pageNumber} ` : ''}
                                    {img.title || img.fileName}
                                  </span>
                                  {checked && onPreviewImage && (
                                    <button
                                      type="button"
                                      className="istudio-btn-ghost"
                                      style={{
                                        border: 'none',
                                        padding: 0,
                                        display: 'inline-flex',
                                        cursor: 'pointer',
                                        color: 'inherit',
                                      }}
                                      title={t('在左侧定位该原图', 'Locate image in left gallery')}
                                      onClick={(e) => {
                                        e.preventDefault();
                                        e.stopPropagation();
                                        onPreviewImage(img.id);
                                      }}
                                    >
                                      <Eye size={11} />
                                    </button>
                                  )}
                                </label>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {/* Tickers & Fundamentals */}
                      <div className="istudio-tickers-wrap">
                        <div className="istudio-field-label" style={{ marginBottom: 0 }}>
                          <span>{t('核心映射标的与年报硬指标（缺失值严格标“待补”）', 'Mapped Core Tickers & Annual Hard Metrics (missing marked TBD)')}</span>
                          <span className="istudio-mono">{node.tickers.length} {t('家', 'names')}</span>
                        </div>

                        {node.tickers.length > 0 && (
                          <div className="istudio-ticker-list">
                            {node.tickers.map((tk, tkIdx) => {
                              const tkKey = `${node.id}:${tkIdx}`;
                              const rawSnap = tk.fundamentalsSnapshot;
                              const snapCanon = canonicalTicker(rawSnap?.tickerCode);
                              const tkCanon = canonicalTicker(tk.code);
                              const snap =
                                rawSnap &&
                                (!snapCanon ||
                                  !tkCanon ||
                                  snapCanon === tkCanon ||
                                  snapCanon.replace(/\.HK$/, '') === tkCanon.replace(/\.HK$/, ''))
                                  ? rawSnap
                                  : null;
                              const showMore = Boolean(expandedTickerMetrics[tkKey]);
                              const isEditingTk = editingTickerKey === tkKey;

                              return (
                                <div key={`${tk.code}-${tkIdx}`} className="istudio-ticker-row">
                                  <div
                                    style={{
                                      display: 'flex',
                                      flexWrap: 'wrap',
                                      alignItems: 'center',
                                      gap: 6,
                                      flex: '1 1 200px',
                                    }}
                                  >
                                    {isEditingTk ? (
                                      <>
                                        <input
                                          className="istudio-input istudio-input-sm istudio-mono"
                                          style={{ width: 88 }}
                                          value={tk.code}
                                          placeholder={t('代码', 'Code')}
                                          onChange={(e) =>
                                            handleUpdateTicker(node.id, tkIdx, { code: e.target.value })
                                          }
                                        />
                                        <input
                                          className="istudio-input istudio-input-sm"
                                          style={{ width: 100 }}
                                          value={tk.name}
                                          placeholder={t('名称', 'Name')}
                                          onChange={(e) =>
                                            handleUpdateTicker(node.id, tkIdx, { name: e.target.value })
                                          }
                                        />
                                        <input
                                          className="istudio-input istudio-input-sm"
                                          style={{ width: 130 }}
                                          value={tk.role}
                                          placeholder={t('角色', 'Role')}
                                          onChange={(e) =>
                                            handleUpdateTicker(node.id, tkIdx, { role: e.target.value })
                                          }
                                        />
                                        <button
                                          type="button"
                                          className="istudio-btn istudio-btn-xs istudio-btn-primary"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setEditingTickerKey(null);
                                          }}
                                        >
                                          {t('完成', 'Done')}
                                        </button>
                                      </>
                                    ) : (
                                      <>
                                        <button
                                          type="button"
                                          className="istudio-ticker-link"
                                          title={t('点击打开个股研报/行情抽屉', 'Open stock research & quote drawer')}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            onOpenEntity?.({
                                              kind: 'stock',
                                              id: tk.code,
                                              label: tk.name,
                                            });
                                          }}
                                        >
                                          <span className="istudio-mono">{tk.code}</span>
                                          <span>{tk.name}</span>
                                          {onOpenEntity && <ExternalLink size={11} />}
                                        </button>
                                        <span className="istudio-badge istudio-badge-muted">
                                          {tk.role || t('核心标的', 'Core Ticker')}
                                        </span>
                                        <button
                                          type="button"
                                          className="istudio-btn istudio-btn-xs istudio-btn-ghost"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            setEditingTickerKey(tkKey);
                                          }}
                                        >
                                          {t('改', 'Edit')}
                                        </button>
                                      </>
                                    )}
                                  </div>

                                  {/* Compact Fundamentals Metrics */}
                                  <div className="istudio-metrics-strip">
                                    {snap?.fiscalYear !== null && snap?.fiscalYear !== undefined && (
                                      <span className="istudio-badge istudio-badge-navy istudio-mono">
                                        FY{snap.fiscalYear}
                                      </span>
                                    )}
                                    <span className="istudio-metric-cell">
                                      <span>{t('毛利', 'GM')}</span>
                                      <span
                                        className={
                                          typeof snap?.grossMarginPct === 'number'
                                            ? 'istudio-metric-val'
                                            : 'istudio-metric-missing'
                                        }
                                      >
                                        {formatNullablePct(snap?.grossMarginPct, 1, emptyMetricText)}
                                      </span>
                                    </span>
                                    <span className="istudio-metric-cell">
                                      <span>ROE</span>
                                      <span
                                        className={
                                          typeof snap?.roePct === 'number'
                                            ? 'istudio-metric-val'
                                            : 'istudio-metric-missing'
                                        }
                                      >
                                        {formatNullablePct(snap?.roePct, 1, emptyMetricText)}
                                      </span>
                                    </span>
                                    <span className="istudio-metric-cell">
                                      <span>{t('OCF/净利', 'OCF/NI')}</span>
                                      <span
                                        className={
                                          typeof snap?.ocfToNetProfit === 'number'
                                            ? 'istudio-metric-val'
                                            : 'istudio-metric-missing'
                                        }
                                      >
                                        {formatNullableRatio(snap?.ocfToNetProfit, 2, 'x', emptyMetricText)}
                                      </span>
                                    </span>
                                    <span className="istudio-metric-cell">
                                      <span>{t('研发%', 'R&D%')}</span>
                                      <span
                                        className={
                                          typeof snap?.rdIntensityPct === 'number'
                                            ? 'istudio-metric-val'
                                            : 'istudio-metric-missing'
                                        }
                                      >
                                        {formatNullablePct(snap?.rdIntensityPct, 1, emptyMetricText)}
                                      </span>
                                    </span>

                                    {snap && (
                                      <button
                                        type="button"
                                        className="istudio-btn istudio-btn-xs istudio-btn-ghost"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          setExpandedTickerMetrics((prev) => ({
                                            ...prev,
                                            [tkKey]: !prev[tkKey],
                                          }));
                                        }}
                                      >
                                        {showMore ? t('收起', 'Less') : t('详表', 'Details')}
                                      </button>
                                    )}

                                    <button
                                      type="button"
                                      className="istudio-btn istudio-btn-xs istudio-btn-icon"
                                      title={t(`单独回填 ${tk.code} 年报指标`, `Fetch annual metrics for ${tk.code}`)}
                                      disabled={enrichingFundamentals}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void onEnrichFundamentals([tk.code]);
                                      }}
                                    >
                                      <RefreshCw
                                        size={11}
                                        className={enrichingFundamentals ? 'istudio-spin' : ''}
                                      />
                                    </button>

                                    <button
                                      type="button"
                                      className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                                      title={t('移除该标的', 'Remove ticker')}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleRemoveTicker(node.id, tkIdx);
                                      }}
                                    >
                                      <Trash2 size={11} color="var(--crimson)" />
                                    </button>
                                  </div>

                                  {/* Expanded Fundamentals Detail */}
                                  {showMore && snap && (
                                    <div
                                      style={{
                                        width: '100%',
                                        paddingTop: 6,
                                        marginTop: 4,
                                        borderTop: '1px dashed var(--border)',
                                        display: 'flex',
                                        flexWrap: 'wrap',
                                        gap: 6,
                                        fontSize: 11,
                                        color: 'var(--text-secondary)',
                                      }}
                                    >
                                      <span className="istudio-metric-cell">
                                        {t('资产负债率', 'Debt/Assets')}{' '}
                                        <span className="istudio-metric-val">
                                          {formatNullablePct(snap.debtRatioPct, 1, emptyMetricText)}
                                        </span>
                                      </span>
                                      <span className="istudio-metric-cell">
                                        {t('应收周转', 'AR Turnover')}{' '}
                                        <span className="istudio-metric-val">
                                          {formatNullableRatio(snap.receivableTurnover, 2, t('次', 'x'), emptyMetricText)}
                                        </span>
                                      </span>
                                      <span className="istudio-metric-cell">
                                        {t('固无周转', 'FA/IA Turnover')}{' '}
                                        <span className="istudio-metric-val">
                                          {formatNullableRatio(snap.fixedIntangibleTurnover, 2, t('次', 'x'), emptyMetricText)}
                                        </span>
                                      </span>
                                      <span className="istudio-metric-cell">
                                        {t('净营运资本率', 'NWC Ratio')}{' '}
                                        <span className="istudio-metric-val">
                                          {formatNullablePct(snap.netWorkingCapitalRatio, 1, emptyMetricText)}
                                        </span>
                                      </span>
                                      {snap.sourceRef && (
                                        <span className="istudio-metric-cell">{t('来源:', 'Source:')} {snap.sourceRef}</span>
                                      )}
                                      {snap.unavailableReason && (
                                        <span className="istudio-badge istudio-badge-yellow">
                                          {t('缺失说明:', 'Unavailable:')} {snap.unavailableReason}
                                        </span>
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}

                        {/* Inline Add Ticker Form */}
                        <div
                          style={{
                            display: 'flex',
                            flexWrap: 'wrap',
                            gap: 6,
                            alignItems: 'center',
                          }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <input
                            className="istudio-input istudio-input-sm istudio-mono"
                            style={{ width: 96 }}
                            placeholder={t('代码 如 300308', 'Code e.g. 300308')}
                            value={draft.code}
                            onChange={(e) =>
                              setTickerDrafts((prev) => ({
                                ...prev,
                                [node.id]: { ...draft, code: e.target.value },
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddTicker(node.id);
                              }
                            }}
                          />
                          <input
                            className="istudio-input istudio-input-sm"
                            style={{ width: 112 }}
                            placeholder={t('简称 如 中际旭创', 'Name e.g. Innolight')}
                            value={draft.name}
                            onChange={(e) =>
                              setTickerDrafts((prev) => ({
                                ...prev,
                                [node.id]: { ...draft, name: e.target.value },
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddTicker(node.id);
                              }
                            }}
                          />
                          <input
                            className="istudio-input istudio-input-sm"
                            style={{ flex: '1 1 130px', minWidth: 110 }}
                            placeholder={t('环节角色（如：1.6T 龙头 / 核心二供）', 'Role (e.g. 1.6T Leader / Tier-2 Supplier)')}
                            value={draft.role}
                            onChange={(e) =>
                              setTickerDrafts((prev) => ({
                                ...prev,
                                [node.id]: { ...draft, role: e.target.value },
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                handleAddTicker(node.id);
                              }
                            }}
                          />
                          <button
                            type="button"
                            className="istudio-btn istudio-btn-xs"
                            disabled={!draft.code.trim() && !draft.name.trim()}
                            onClick={() => handleAddTicker(node.id)}
                          >
                            <Plus size={11} /> {t('添加标的', 'Add Ticker')}
                          </button>
                        </div>
                      </div>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </section>
    );
  }

  // ============================================================================
  // RENDER MODE 2: 5-STEP SUPPLY/DEMAND SHEET & PRIMARY RADAR
  // ============================================================================
  const renderFactForecastSplit = (side: 'demand' | 'supply') => {
    const facts = sheet[side].facts || [];
    const forecasts = sheet[side].forecasts || [];
    const sideLabel = side === 'demand' ? t('需求', 'Demand') : t('供给', 'Supply');

    return (
      <div className="istudio-ff-grid">
        {/* LEFT: HARD FACTS (Green Solid Border) */}
        <div className="istudio-fact-col">
          <div className="istudio-ff-col-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <CheckCircle2 size={14} color="var(--emerald)" />
              <strong style={{ fontSize: 12.5, color: 'var(--emerald)' }}>
                {t(
                  `${sideLabel} · Fact 硬事实（A/B 级，必填来源与日期）`,
                  `${sideLabel} · Hard Facts (Grade A/B, source & date required)`
                )}
              </strong>
              <span className="istudio-badge istudio-badge-green">{facts.length}</span>
            </div>
            <button
              type="button"
              className="istudio-btn istudio-btn-xs"
              onClick={() =>
                patchSheet((prev) => ({
                  ...prev,
                  [side]: {
                    ...prev[side],
                    facts: [createEmptyEvidenceItem(), ...prev[side].facts],
                  },
                }))
              }
            >
              <Plus size={11} /> {t('新增 Fact', 'Add Fact')}
            </button>
          </div>

          {facts.length === 0 ? (
            <div className="istudio-empty" style={{ padding: '14px 10px' }}>
              {t(
                `暂无 ${sideLabel} Fact。请仅录入已发生的财报/公告/海关/草根可复核硬事实。`,
                `No ${sideLabel} facts yet. Record only verifiable historical filings, customs data, or channel checks.`
              )}
            </div>
          ) : (
            facts.map((item) => {
              const missingSource = !item.source.trim() || !item.date.trim();
              const scopedTarget = `${side}:${item.id}`;
              const isHighlighted =
                highlightTargetId === scopedTarget ||
                highlightTargetId === item.id ||
                (highlightTargetId === 'FACT_MISSING_SOURCE' && missingSource);

              return (
                <div
                  key={item.id}
                  data-audit-target={scopedTarget}
                  data-istudio-target={item.id}
                  className={`istudio-fact-item ${isHighlighted ? 'istudio-highlight-pulse' : ''}`}
                >
                  <div className="istudio-item-toolbar">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                      <select
                        className="istudio-select istudio-select-sm"
                        style={{ width: 'auto', fontWeight: 700 }}
                        value={item.grade}
                        onChange={(e) =>
                          updateFact(side, item.id, { grade: e.target.value as EvidenceGrade })
                        }
                      >
                        <option value="">{t('未定级', 'Unrated')}</option>
                        <option value="A">{t('A级·一手公告/财报', 'Grade A · Primary Filing / Report')}</option>
                        <option value="B">{t('B级·权威数据/草根', 'Grade B · Authoritative / Channel')}</option>
                        <option value="C">{t('C级·间接转述(慎用)', 'Grade C · Secondary (Caution)')}</option>
                        <option value="D">{t('D级·待核', 'Grade D · Pending review')}</option>
                      </select>

                      <button
                        type="button"
                        className={`istudio-lock-btn ${
                          item.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
                        }`}
                        onClick={() =>
                          updateFact(side, item.id, { manualLocked: !item.manualLocked }, true)
                        }
                      >
                        {item.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                        {item.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                      </button>

                      {missingSource && (
                        <span className="istudio-badge istudio-badge-red">
                          <AlertTriangle size={10} /> {t('缺来源或日期', 'Missing Source / Date')}
                        </span>
                      )}
                    </div>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-amber"
                        title={t(
                          '如果 AI 误将预测/预期归入 Fact，一键降级移至右侧 Forecast',
                          'Demote to Forecast if AI misclassified an estimate as a Fact'
                        )}
                        onClick={() => moveFactToForecast(side, item)}
                      >
                        <ArrowLeftRight size={10} /> {t('移至 Forecast', 'To Forecast')}
                      </button>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                        title={t('删除此条 Fact', 'Delete Fact')}
                        onClick={() =>
                          patchSheet((prev) => ({
                            ...prev,
                            [side]: {
                              ...prev[side],
                              facts: prev[side].facts.filter((f) => f.id !== item.id),
                            },
                          }))
                        }
                      >
                        <Trash2 size={11} color="var(--crimson)" />
                      </button>
                    </div>
                  </div>

                  <textarea
                    className="istudio-textarea"
                    rows={2}
                    value={item.text}
                    placeholder={t(
                      '填写可验证的硬事实（数量、价格、招标额、良率、资本开支实绩等）...',
                      'Enter verifiable hard fact (volume, price, tender size, yield, realized CapEx)...'
                    )}
                    onChange={(e) => updateFact(side, item.id, { text: e.target.value })}
                  />

                  <div className="istudio-form-grid-2">
                    <input
                      className="istudio-input istudio-input-sm"
                      value={item.source}
                      placeholder={t('出处来源（必填：如 2025年报 P42 / 海关总署）', 'Source (required: e.g. FY25 Annual Report P42 / Customs)')}
                      onChange={(e) => updateFact(side, item.id, { source: e.target.value })}
                    />
                    <input
                      type="date"
                      className="istudio-input istudio-input-sm"
                      value={item.date}
                      onChange={(e) => updateFact(side, item.id, { date: e.target.value })}
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>

        {/* RIGHT: SELL-SIDE FORECASTS / ASSUMPTIONS (Amber Dashed Border) */}
        <div className="istudio-forecast-col">
          <div className="istudio-ff-col-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <TrendingUp size={14} color="var(--amber)" />
              <strong style={{ fontSize: 12.5, color: 'var(--amber)' }}>
                {t(
                  `${sideLabel} · Forecast 卖方预测与假设（物理隔离区）`,
                  `${sideLabel} · Forecasts & Assumptions (Quarantined)`
                )}
              </strong>
              <span className="istudio-badge istudio-badge-yellow">{forecasts.length}</span>
            </div>
            <button
              type="button"
              className="istudio-btn istudio-btn-xs"
              onClick={() =>
                patchSheet((prev) => ({
                  ...prev,
                  [side]: {
                    ...prev[side],
                    forecasts: [createEmptyForecastItem(), ...prev[side].forecasts],
                  },
                }))
              }
            >
              <Plus size={11} /> {t('新增 Forecast', 'Add Forecast')}
            </button>
          </div>

          {forecasts.length === 0 ? (
            <div className="istudio-empty" style={{ padding: '14px 10px' }}>
              {t(
                `暂无 ${sideLabel} Forecast。所有卖方空间测算、远期渗透率假设均隔离在此，不污染硬事实。`,
                `No ${sideLabel} forecasts yet. Keep sell-side TAM projections and assumptions isolated here.`
              )}
            </div>
          ) : (
            forecasts.map((item) => {
              const scopedTarget = `${side}:${item.id}`;
              const isHighlighted =
                highlightTargetId === scopedTarget ||
                highlightTargetId === item.id ||
                highlightTargetId === 'FORECAST_CONTAMINATION';

              return (
                <div
                  key={item.id}
                  data-audit-target={scopedTarget}
                  data-istudio-target={item.id}
                  className={`istudio-forecast-item ${isHighlighted ? 'istudio-highlight-pulse' : ''}`}
                >
                  <div className="istudio-item-toolbar">
                    <button
                      type="button"
                      className={`istudio-lock-btn ${
                        item.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
                      }`}
                      onClick={() =>
                        updateForecast(side, item.id, { manualLocked: !item.manualLocked }, true)
                      }
                    >
                      {item.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                      {item.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                    </button>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-teal"
                        title={t('移至事实栏后仍需核验来源和定级', 'Move to Facts for source review and grading')}
                        onClick={() => promoteForecastToFact(side, item)}
                      >
                        <ArrowLeftRight size={10} /> {t('移至事实栏', 'Move to Facts')}
                      </button>
                      <button
                        type="button"
                        className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                        title={t('删除此条 Forecast', 'Delete Forecast')}
                        onClick={() =>
                          patchSheet((prev) => ({
                            ...prev,
                            [side]: {
                              ...prev[side],
                              forecasts: prev[side].forecasts.filter((f) => f.id !== item.id),
                            },
                          }))
                        }
                      >
                        <Trash2 size={11} color="var(--crimson)" />
                      </button>
                    </div>
                  </div>

                  <textarea
                    className="istudio-textarea"
                    rows={2}
                    value={item.text}
                    placeholder={t(
                      '填写卖方预测/远期指引假设（如：预计 2027 年全球出货达 XX 万台）...',
                      'Enter sell-side forecast or forward guidance (e.g. Est. 2027 global shipments XX units)...'
                    )}
                    onChange={(e) => updateForecast(side, item.id, { text: e.target.value })}
                  />

                  <div className="istudio-form-grid-2">
                    <input
                      className="istudio-input istudio-input-sm"
                      value={item.source}
                      placeholder={t('预测机构 / 报告出处', 'Forecast Broker / Source')}
                      onChange={(e) => updateForecast(side, item.id, { source: e.target.value })}
                    />
                    <input
                      type="date"
                      className="istudio-input istudio-input-sm"
                      value={item.date}
                      onChange={(e) => updateForecast(side, item.id, { date: e.target.value })}
                    />
                  </div>

                  <div>
                    <div className="istudio-field-label" style={{ color: 'var(--amber)' }}>
                      {t('物理底稿偏差备注（反线性外推核对）', 'Physical Reality Deviation Note (Anti-Extrapolation Check)')}
                    </div>
                    <input
                      className="istudio-input istudio-input-sm"
                      value={item.physicalDeviationNote}
                      placeholder={t(
                        '例：卖方隐含产能超当前设备交付物理上限 2.5x，存在双重计数风险',
                        'e.g. Implied sell-side capacity is 2.5x physical tool delivery cap; double-counting risk'
                      )}
                      onChange={(e) =>
                        updateForecast(side, item.id, { physicalDeviationNote: e.target.value })
                      }
                    />
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    );
  };

  const hopsExceeded =
    typeof sheet.bayesianRisk.logicChainHops === 'number' &&
    sheet.bayesianRisk.logicChainHops > 3;
  const drawdownExceeded =
    typeof sheet.bayesianRisk.wrongCaseDrawdownPct === 'number' &&
    sheet.bayesianRisk.wrongCaseDrawdownPct > 44;
  const vetoMissing =
    !sheet.bayesianRisk.vetoNodeX.trim() || !sheet.bayesianRisk.vetoNodeY.trim();

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {/* Step Jump Bar */}
      <div className="istudio-sheet-nav">
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)' }}>
            {t('五步供需底稿导航：', '5-Step Supply/Demand Sheet:')}
          </span>
          {[
            ['step1', t('① 需求与真付费方', '① Demand & Real Payer')],
            ['step2', t('② 供给与反内卷', '② Supply & Hard Cap')],
            ['step3', t('③ 隐含DCF定价', '③ Implied DCF Pricing')],
            ['step4', t('④ 贝叶斯风控', '④ Bayesian Risk')],
            ['step5', t(`⑤ 一级前置雷达 (${sheet.primarySignals.length})`, `⑤ Primary Radar (${sheet.primarySignals.length})`)],
          ].map(([id, label]) => (
            <button
              key={id}
              type="button"
              className="istudio-btn istudio-btn-xs"
              onClick={() => scrollToStep(id)}
            >
              {label}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`istudio-lock-btn ${
            sheet.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
          }`}
          onClick={() =>
            patchSheet((prev) => ({ ...prev, manualLocked: !prev.manualLocked }), true)
          }
        >
          {sheet.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
          {sheet.manualLocked ? t('底稿已人工锁定', 'Sheet Manual Locked') : t('底稿为 AI 初稿', 'Sheet AI Draft')}
        </button>
      </div>

      {/* STEP 1: DEMAND */}
      <section className="istudio-step-card" data-istudio-step="step1">
        <div className="istudio-step-head">
          <div className="istudio-panel-title">
            <span className="istudio-badge istudio-badge-navy">STEP 1</span>
            <span>{t('需求拆解 · 真付费方、防重复计数与渗透阶段', 'Demand Breakdown · Real Payer, Dedup & Penetration')}</span>
          </div>
          <div className="istudio-seg-group">
            {PENETRATION_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`istudio-seg-btn ${
                  sheet.demand.penetrationStage === opt.value ? 'istudio-seg-btn-active' : ''
                }`}
                onClick={() =>
                  patchSheet((prev) => ({
                    ...prev,
                    demand: { ...prev.demand, penetrationStage: opt.value },
                  }))
                }
              >
                {lang === 'en' ? opt.labelEn : opt.label}
              </button>
            ))}
          </div>
        </div>
        <div className="istudio-step-body">
          <div>
            <div className="istudio-field-label">
              {t(
                '真付费方 & 防重复计数公式（区分真 Capex 买单方 vs 渠道压货/概念重叠）',
                'Real Payer & Anti-Double-Counting Formula (true CapEx payer vs channel stuffing / overlap)'
              )}
            </div>
            <textarea
              className="istudio-textarea"
              rows={2}
              value={sheet.demand.realPayerAndDedupFormula}
              placeholder={t(
                '例：真付费方 = 北美四大云厂商 Capex；需求公式 = GPU出货量 × 单卡光模块配比(1:3) × 去重后增量替换率',
                'e.g. Real payer = Top-4 Cloud CapEx; Demand = GPU shipments × transceiver attach ratio × net replacement rate'
              )}
              onChange={(e) =>
                patchSheet((prev) => ({
                  ...prev,
                  demand: { ...prev.demand, realPayerAndDedupFormula: e.target.value },
                }))
              }
            />
          </div>
          {renderFactForecastSplit('demand')}
        </div>
      </section>

      {/* STEP 2: SUPPLY */}
      <section className="istudio-step-card" data-istudio-step="step2">
        <div className="istudio-step-head">
          <div className="istudio-panel-title">
            <span className="istudio-badge istudio-badge-teal">STEP 2</span>
            <span>{t('供给约束 · 物理产能核验与反内卷三阶段', 'Supply Constraints · Physical Capacity & Consolidation')}</span>
          </div>
          <div className="istudio-seg-group">
            {ANTI_INVOLUTION_OPTIONS.map((opt) => (
              <button
                key={opt.value}
                type="button"
                className={`istudio-seg-btn ${
                  sheet.supply.antiInvolutionStage === opt.value ? 'istudio-seg-btn-active' : ''
                }`}
                onClick={() =>
                  patchSheet((prev) => ({
                    ...prev,
                    supply: { ...prev.supply, antiInvolutionStage: opt.value },
                  }))
                }
              >
                {lang === 'en' ? opt.labelEn : opt.label}
              </button>
            ))}
          </div>
        </div>
        <div className="istudio-step-body">
          <div>
            <div className="istudio-field-label">
              {t(
                '物理产能与有效产出核验（关键设备交期 / 良率 / 环评能评 / 资本开支现金约束）',
                'Physical Capacity & Effective Output Check (tool lead time / yield / permits / CapEx cash constraints)'
              )}
            </div>
            <textarea
              className="istudio-textarea"
              rows={2}
              value={sheet.supply.physicalCapacityCheck}
              placeholder={t(
                '例：核心磨床年全球交付仅 120 台，叠加爬坡良率 65%，2026 年物理有效产出上限约 XX 万套',
                'e.g. Only 120 key grinders delivered globally/yr; at 65% yield, physical 2026 output caps at XXk units'
              )}
              onChange={(e) =>
                patchSheet((prev) => ({
                  ...prev,
                  supply: { ...prev.supply, physicalCapacityCheck: e.target.value },
                }))
              }
            />
          </div>
          {renderFactForecastSplit('supply')}
        </div>
      </section>

      {/* STEP 3: IMPLIED DCF PRICING */}
      <section className="istudio-step-card" data-istudio-step="step3">
        <div className="istudio-step-head">
          <div className="istudio-panel-title">
            <Scale size={15} color="var(--violet)" />
            <span className="istudio-badge istudio-badge-violet">STEP 3</span>
            <span>{t('隐含 DCF 定价与业绩预期差四象限', 'Implied DCF Pricing & Earnings Expectation Quadrants')}</span>
          </div>
        </div>
        <div className="istudio-step-body">
          <div className="istudio-form-grid-3">
            <div>
              <div className="istudio-field-label">
                <span>{t('锚定代表标的', 'Anchor Representative Ticker')}</span>
                {sheet.impliedPricing.representativeTicker.trim() && onOpenEntity && (
                  <button
                    type="button"
                    className="istudio-ticker-link"
                    style={{ fontSize: 11 }}
                    onClick={() =>
                      onOpenEntity({
                        kind: 'stock',
                        id: sheet.impliedPricing.representativeTicker.trim(),
                        label: sheet.impliedPricing.representativeTicker.trim(),
                      })
                    }
                  >
                    {t('查行情', 'Quote')} <ExternalLink size={10} />
                  </button>
                )}
              </div>
              <input
                className="istudio-input"
                value={sheet.impliedPricing.representativeTicker}
                placeholder={t('例：300308 中际旭创', 'e.g. 300308 / NVDA')}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    impliedPricing: {
                      ...prev.impliedPricing,
                      representativeTicker: e.target.value,
                    },
                  }))
                }
              />
            </div>

            <div>
              <div className="istudio-field-label">{t('定价坐标轴（①-② 价值 vs ②-③ 交易）', 'Pricing Axis (①-② Value vs ②-③ Trading)')}</div>
              <select
                className="istudio-select"
                value={sheet.impliedPricing.axisPosition}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    impliedPricing: {
                      ...prev.impliedPricing,
                      axisPosition: e.target.value as SupplyDemandSheet['impliedPricing']['axisPosition'],
                    },
                  }))
                }
              >
                <option value="axis_1_2_value">{t('①-② 轴 · 价值与景气左侧', '①-② Axis · Value & Left-Side Inflection')}</option>
                <option value="axis_2_3_trading">{t('②-③ 轴 · 情绪交易与远期透支', '②-③ Axis · Momentum & Priced-Forward')}</option>
                <option value="unassessed">{t('待评估', 'Unassessed')}</option>
              </select>
            </div>

            <div>
              <div className="istudio-field-label">{t('业绩超预期四象限', 'Earnings Surprise Quadrant')}</div>
              <select
                className="istudio-select"
                value={sheet.impliedPricing.earningsBeatZone}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    impliedPricing: {
                      ...prev.impliedPricing,
                      earningsBeatZone:
                        e.target.value as SupplyDemandSheet['impliedPricing']['earningsBeatZone'],
                    },
                  }))
                }
              >
                <option value="zone1_blacklist">{t('一区 · 业绩证伪黑名单', 'Zone 1 · Earnings Miss Blacklist')}</option>
                <option value="zone2_low">{t('二区 · 低预期底部待催化', 'Zone 2 · Low Expectations / Bottoming')}</option>
                <option value="zone3_mild">{t('三区 · 温和超预期主升段', 'Zone 3 · Mild Beat / Main Uptrend')}</option>
                <option value="zone4_high_trap">{t('四区 · 高预期见光死陷阱', 'Zone 4 · High-Bar Sell-the-News Trap')}</option>
                <option value="unknown">{t('待评估', 'Unassessed')}</option>
              </select>
            </div>
          </div>

          <div>
            <div className="istudio-field-label">
              {t(
                '隐含终值 L 与股价倒推假设（当前市值隐含了几年后多大市占率与净利率？）',
                'Implied Terminal Value L & Reverse-DCF Note (what steady-state share & margin is priced in?)'
              )}
            </div>
            <textarea
              className="istudio-textarea"
              rows={2}
              value={sheet.impliedPricing.impliedTerminalNote}
              placeholder={t(
                '例：按当前 1200 亿市值与 15x 终值 PE 倒推，需 2028 年稳态净利 80 亿（隐含全球份额 35% + 净利率 22%）',
                'e.g. At 120B cap & 15x terminal PE, market prices in 8B steady-state NI by 2028 (35% share, 22% net margin)'
              )}
              onChange={(e) =>
                patchSheet((prev) => ({
                  ...prev,
                  impliedPricing: {
                    ...prev.impliedPricing,
                    impliedTerminalNote: e.target.value,
                  },
                }))
              }
            />
          </div>
        </div>
      </section>

      {/* STEP 4: BAYESIAN RISK & VETO NODES */}
      <section
        className={`istudio-step-card ${
          highlightTargetId === 'LOGIC_HOPS_EXCEEDED' || highlightTargetId === 'VETO_NODE_MISSING'
            ? 'istudio-highlight-pulse'
            : ''
        }`}
        data-istudio-step="step4"
        data-istudio-target={
          highlightTargetId === 'LOGIC_HOPS_EXCEEDED'
            ? 'LOGIC_HOPS_EXCEEDED'
            : 'VETO_NODE_MISSING'
        }
      >
        <div className="istudio-step-head">
          <div className="istudio-panel-title">
            <ShieldAlert size={15} color="var(--crimson)" />
            <span className="istudio-badge istudio-badge-red">STEP 4</span>
            <span>{t('贝叶斯风控 · 逻辑链跳数、双证伪节点与错判回撤边界', 'Bayesian Risk · Logic Hops, Dual Veto Nodes & Wrong-Case Drawdown')}</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            {hopsExceeded && (
              <span className="istudio-inline-warn">
                <AlertTriangle size={11} /> {t('逻辑跳数 > 3，链条脆弱易断！', 'Logic hops > 3: fragile chain!')}
              </span>
            )}
            {drawdownExceeded && (
              <span className="istudio-inline-warn">
                <AlertTriangle size={11} /> {t('错判回撤 > 44%，触发止损红线！', 'Wrong-case drawdown > 44% redline!')}
              </span>
            )}
            {vetoMissing && (
              <span className="istudio-inline-caution">
                <AlertTriangle size={11} /> {t('需补全独立证伪节点 X 与 Y', 'Fill both independent veto nodes X & Y')}
              </span>
            )}
          </div>
        </div>
        <div className="istudio-step-body">
          <div className="istudio-form-grid-3">
            <div data-audit-target="LOGIC_HOPS_EXCEEDED">
              <div className="istudio-field-label">
                <span>{t('逻辑推演跳数（建议 ≤ 3，空=待填）', 'Logic Chain Hops (≤ 3 recommended)')}</span>
                {hopsExceeded && <span style={{ color: 'var(--crimson)' }}>{t('超限', 'Exceeded')}</span>}
              </div>
              <input
                type="number"
                min={0}
                step={1}
                className="istudio-input istudio-mono"
                placeholder={t('待填（非负整数，留空为 null）', 'TBD (non-negative int, blank = null)')}
                value={
                  sheet.bayesianRisk.logicChainHops === null ||
                  sheet.bayesianRisk.logicChainHops === undefined
                    ? ''
                    : String(sheet.bayesianRisk.logicChainHops)
                }
                onChange={(e) => {
                  const raw = e.target.value.trim();
                  let val: number | null = null;
                  if (/^\d+$/.test(raw)) {
                    const parsed = Number(raw);
                    if (Number.isSafeInteger(parsed) && parsed >= 0) {
                      val = parsed;
                    }
                  }
                  patchSheet((prev) => ({
                    ...prev,
                    bayesianRisk: { ...prev.bayesianRisk, logicChainHops: val },
                  }));
                }}
              />
            </div>

            <div>
              <div className="istudio-field-label">
                <span>{t('错判潜在回撤 %（红线 > 44%，空=待测算）', 'Wrong-Case Drawdown % (>44% redline)')}</span>
                {drawdownExceeded && <span style={{ color: 'var(--crimson)' }}>{t('高危', 'High Risk')}</span>}
              </div>
              <input
                type="number"
                step="0.5"
                className="istudio-input istudio-mono"
                placeholder={t('待测算（不填默认为 null）', 'TBD (blank = null)')}
                value={
                  sheet.bayesianRisk.wrongCaseDrawdownPct === null ||
                  sheet.bayesianRisk.wrongCaseDrawdownPct === undefined
                    ? ''
                    : String(sheet.bayesianRisk.wrongCaseDrawdownPct)
                }
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    bayesianRisk: {
                      ...prev.bayesianRisk,
                      wrongCaseDrawdownPct: parseNullableNumberInput(e.target.value),
                    },
                  }))
                }
              />
            </div>

            <div>
              <div className="istudio-field-label">{t('下次硬核验复核日', 'Next Verification Date')}</div>
              <input
                type="date"
                className="istudio-input"
                value={sheet.bayesianRisk.nextCheckDate}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    bayesianRisk: { ...prev.bayesianRisk, nextCheckDate: e.target.value },
                  }))
                }
              />
            </div>
          </div>

          <div className="istudio-form-grid-2" data-audit-target="VETO_NODE_MISSING">
            <div>
              <div className="istudio-field-label">
                <span>{t('独立证伪节点 X（需求/订单侧否决锚）', 'Independent Veto Node X (Demand / Order Falsifier)')}</span>
                {!sheet.bayesianRisk.vetoNodeX.trim() && (
                  <span style={{ color: 'var(--crimson)' }}>{t('必填', 'Required')}</span>
                )}
              </div>
              <textarea
                className="istudio-textarea"
                rows={2}
                value={sheet.bayesianRisk.vetoNodeX}
                placeholder={t(
                  '例：若连续两季度北美头部客户 Capex 指引下修 > 10% 或 1.6T 招标延期，则需求逻辑证伪',
                  'e.g. If major cloud CapEx guidance cuts >10% for 2 quarters or tenders slip -> demand thesis vetoed'
                )}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    bayesianRisk: { ...prev.bayesianRisk, vetoNodeX: e.target.value },
                  }))
                }
              />
            </div>

            <div>
              <div className="istudio-field-label">
                <span>{t('独立证伪节点 Y（供给/技术路线替代否决锚）', 'Independent Veto Node Y (Supply / Tech Displacement Falsifier)')}</span>
                {!sheet.bayesianRisk.vetoNodeY.trim() && (
                  <span style={{ color: 'var(--crimson)' }}>{t('必填', 'Required')}</span>
                )}
              </div>
              <textarea
                className="istudio-textarea"
                rows={2}
                value={sheet.bayesianRisk.vetoNodeY}
                placeholder={t(
                  '例：若 CPO 方案提前量产导致可插拔光模块单价年降超 30%，则利润捕获假设失效',
                  'e.g. If early CPO adoption cuts pluggable ASP >30%/yr -> profit capture assumption fails'
                )}
                onChange={(e) =>
                  patchSheet((prev) => ({
                    ...prev,
                    bayesianRisk: { ...prev.bayesianRisk, vetoNodeY: e.target.value },
                  }))
                }
              />
            </div>
          </div>
        </div>
      </section>

      {/* STEP 5: PRIMARY MARKET RADAR */}
      <section
        className={`istudio-step-card ${
          highlightTargetId === 'NO_PRIMARY_BASE' ? 'istudio-highlight-pulse' : ''
        }`}
        data-istudio-step="step5"
        data-audit-target="NO_PRIMARY_BASE"
        data-istudio-target="NO_PRIMARY_BASE"
      >
        <div className="istudio-step-head">
          <div className="istudio-panel-title">
            <Radar size={15} color="var(--teal)" />
            <span className="istudio-badge istudio-badge-teal">STEP 5</span>
            <span>{t('一级市场前置雷达（CVC 合资 / 招股书 / 院所标准 / 一级估值锚）', 'Primary-Market Precursor Radar (CVC / Prospectus / Standards / Primary Valuation)')}</span>
          </div>
          <button
            type="button"
            className="istudio-btn istudio-btn-xs istudio-btn-primary"
            onClick={() =>
              patchSheet((prev) => ({
                ...prev,
                primarySignals: [createEmptyPrimarySignal(), ...prev.primarySignals],
              }))
            }
          >
            <Plus size={11} /> {t('新增一级信号', 'Add Primary Signal')}
          </button>
        </div>

        <div className="istudio-step-body">
          {sheet.primarySignals.length === 0 ? (
            <div className="istudio-empty" style={{ padding: '16px 12px' }}>
              {t(
                '暂无一级前置信号。建议冷启动新行业时先补全产业 CVC 投资、招股书披露或院所标准验证，防止纯二级故事空转。',
                'No primary signals yet. Ground new themes with CVC JVs, IPO filings, or standards to avoid hollow secondary narratives.'
              )}
            </div>
          ) : (
            sheet.primarySignals.map((sig) => (
              <div
                key={sig.id}
                data-audit-target={sig.id}
                data-istudio-target={sig.id}
                className={`istudio-fact-item ${
                  highlightTargetId === sig.id ? 'istudio-highlight-pulse' : ''
                }`}
                style={{ borderLeftColor: 'var(--teal)' }}
              >
                <div className="istudio-item-toolbar">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                    <select
                      className="istudio-select istudio-select-sm"
                      style={{ width: 'auto', fontWeight: 600 }}
                      value={sig.kind}
                      onChange={(e) =>
                        updatePrimarySignal(sig.id, {
                          kind: e.target.value as PrimarySignalItem['kind'],
                        })
                      }
                    >
                      {PRIMARY_KIND_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {lang === 'en' ? opt.labelEn : opt.label}
                        </option>
                      ))}
                    </select>

                    <label
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: sig.antiBubbleChecked ? 'var(--emerald)' : 'var(--amber)',
                        cursor: 'pointer',
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={sig.antiBubbleChecked}
                        onChange={(e) =>
                          updatePrimarySignal(sig.id, { antiBubbleChecked: e.target.checked })
                        }
                      />
                      {t('防一级泡沫/PPT画饼已核验', 'Anti-Bubble / Non-Vaporware Checked')}
                    </label>

                    <button
                      type="button"
                      className={`istudio-lock-btn ${
                        sig.manualLocked ? 'istudio-lock-btn-locked' : 'istudio-lock-btn-ai'
                      }`}
                      onClick={() =>
                        updatePrimarySignal(sig.id, { manualLocked: !sig.manualLocked }, true)
                      }
                    >
                      {sig.manualLocked ? <Lock size={10} /> : <Unlock size={10} />}
                      {sig.manualLocked ? t('人工锁定', 'Manual Lock') : t('AI 初稿', 'AI Draft')}
                    </button>
                  </div>

                  <button
                    type="button"
                    className="istudio-btn istudio-btn-xs istudio-btn-icon istudio-btn-ghost"
                    title={t('删除该一级信号', 'Delete Primary Signal')}
                    onClick={() =>
                      patchSheet((prev) => ({
                        ...prev,
                        primarySignals: prev.primarySignals.filter((s) => s.id !== sig.id),
                      }))
                    }
                  >
                    <Trash2 size={11} color="var(--crimson)" />
                  </button>
                </div>

                <textarea
                  className="istudio-textarea"
                  rows={2}
                  value={sig.summary}
                  placeholder={t(
                    '记录一级战投落子、合资公司实缴、IPO招股书核心客户占比或院所中试进展...',
                    'Record CVC investments, paid-in JVs, IPO customer concentration, or pilot-line progress...'
                  )}
                  onChange={(e) => updatePrimarySignal(sig.id, { summary: e.target.value })}
                />

                <div className="istudio-form-grid-2">
                  <input
                    className="istudio-input istudio-input-sm"
                    value={sig.source}
                    placeholder={t('信息出处（工商变更/招股书/行业标准号）', 'Source (registry filing / prospectus / standard ID)')}
                    onChange={(e) => updatePrimarySignal(sig.id, { source: e.target.value })}
                  />
                  <input
                    type="date"
                    className="istudio-input istudio-input-sm"
                    value={sig.date}
                    onChange={(e) => updatePrimarySignal(sig.id, { date: e.target.value })}
                  />
                </div>
              </div>
            ))
          )}
        </div>
      </section>
    </div>
  );
};
