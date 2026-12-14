import React, { useMemo, useState } from 'react';
import { ArrowUpRight, Check, Maximize2, Network, RotateCcw, Sparkles } from 'lucide-react';
import type { EntityRef, MethodologyCard, WorkspaceData } from '../types';
import { useI18n } from '../i18n';
import {
  resolveEdgeVerification,
  setVerificationStatus,
  useCitationVerificationError,
  useVerificationMap,
} from '../utils/citationVerifyStore';

export type NeuralRelationFilter = 'ALL' | 'HIGH' | 'method' | 'cognition' | 'conflict' | 'ledger';

export interface NeuralTaxonomyFilters {
  subsystem: string;
  domain: string;
  regime: string;
  horizon: string;
}

interface NeuralTaxonomyGraphProps {
  mode: 'compact' | 'workbench';
  workspace: WorkspaceData;
  cards: MethodologyCard[];
  filters: NeuralTaxonomyFilters;
  onChangeFilters: (patch: Partial<NeuralTaxonomyFilters>) => void;
  onResetFilters: () => void;
  onOpenWorkbench?: () => void;
  onSelectCard?: (cardId: string) => void;
  onOpenEntity: (ref: EntityRef, contextEdgeKey?: string) => void;
  domainLabels: Record<string, [string, string]>;
  regimeLabels: Record<string, [string, string]>;
  horizonLabels: Record<string, [string, string]>;
  subsystemLabels: Record<string, [string, string]>;
}

interface NeuralNode {
  key: string;
  layer: 'T3' | 'T2' | 'T1';
  filterKind: 'subsystem' | 'domain' | 'regime' | 'horizon';
  filterValue: string;
  label: string;
  fullLabel: string;
  count: number;
  x: number;
  y: number;
  r: number;
}

interface NeuralEdge {
  id: string;
  from: string;
  to: string;
  weight: number;
  fromNode: NeuralNode;
  toNode: NeuralNode;
}

interface CrossLibraryLinkEdge {
  id: string;
  kind: 'method' | 'cognition' | 'conflict' | 'ledger';
  relationCn: string;
  relationEn: string;
  highSignal: boolean;
  sourceCardId: string;
  sourceTitle: string;
  sourceSubsystem: string;
  targetRef: EntityRef;
  targetLabel: string;
  targetSubtitle: string;
  credibility: number | null;
}

function directedRefs(edge: CrossLibraryLinkEdge) {
  const card: EntityRef = { kind: 'methodology', id: edge.sourceCardId };
  return edge.kind === 'ledger'
    ? { sourceRef: edge.targetRef, targetRef: card }
    : { sourceRef: card, targetRef: edge.targetRef };
}

const SUBSYSTEM_ORDER = ['S1', 'S2', 'S3', 'S4', 'S5'] as const;

function shortLabel(s: string, maxCjk: number): string {
  const clean = String(s || '').trim();
  const hasCjk = /[\u4e00-\u9fff]/.test(clean);
  const lim = hasCjk ? maxCjk : maxCjk + 5;
  return clean.length > lim ? `${clean.slice(0, lim - 1)}…` : clean;
}

export const NeuralTaxonomyGraph: React.FC<NeuralTaxonomyGraphProps> = ({
  mode,
  workspace,
  cards,
  filters,
  onChangeFilters,
  onResetFilters,
  onOpenWorkbench,
  onSelectCard,
  onOpenEntity,
  domainLabels,
  regimeLabels,
  horizonLabels,
  subsystemLabels,
}) => {
  const { t } = useI18n();
  const verifyMap = useVerificationMap();
  const verificationError = useCitationVerificationError();
  const openEntityFromEdge = onOpenEntity;

  const [hoveredNodeKey, setHoveredNodeKey] = useState<string | null>(null);
  const [hoveredEdgeId, setHoveredEdgeId] = useState<string | null>(null);
  const [wbGraphMode, setWbGraphMode] = useState<'taxonomy' | 'citations'>('taxonomy');
  const [relFilter, setRelFilter] = useState<NeuralRelationFilter>('ALL');
  const [selectedEdgeKey, setSelectedEdgeKey] = useState<string | null>(null);

  const fmtSub = (s: string) => (subsystemLabels[s] ? t(subsystemLabels[s][0], subsystemLabels[s][1]) : s);
  const fmtSubShort = (s: string) => {
    if (s === 'UNMAPPED') return t('未映射', 'Unmap');
    const full = fmtSub(s);
    return full.replace(/^S\d\s*/, `${s} `);
  };
  const fmtDom = (d: string) => (domainLabels[d] ? t(domainLabels[d][0], domainLabels[d][1]) : d);
  const fmtReg = (r: string) => (regimeLabels[r] ? t(regimeLabels[r][0], regimeLabels[r][1]) : r);
  const fmtHor = (h: string) => (horizonLabels[h] ? t(horizonLabels[h][0], horizonLabels[h][1]) : h);

  // 1. Build live 3-tier neural topology (T3 Subsystems -> T2 Domains -> T1 Regimes/Horizons)
  const topology = useMemo(() => {
    const W = mode === 'compact' ? 344 : 820;
    const H = mode === 'compact' ? 196 : 388;

    const subCount = new Map<string, number>();
    const domCount = new Map<string, number>();
    const regCount = new Map<string, number>();
    const horCount = new Map<string, number>();
    const subDomPairs = new Map<string, number>();
    const domT1Pairs = new Map<string, number>();

    for (const c of cards) {
      const subs = (c.v2Meta?.subsystems || []).filter((s) => s !== 'UNMAPPED');
      const doms = c.v2Meta?.domains || [];
      const regs = c.v2Meta?.regimes || [];
      const hors = c.v2Meta?.horizons || [];

      for (const s of subs) subCount.set(s, (subCount.get(s) || 0) + 1);
      for (const d of doms) domCount.set(d, (domCount.get(d) || 0) + 1);
      for (const r of regs) regCount.set(r, (regCount.get(r) || 0) + 1);
      for (const h of hors) horCount.set(h, (horCount.get(h) || 0) + 1);

      for (const s of subs) {
        for (const d of doms) {
          const pk = `T3:${s}|T2:${d}`;
          subDomPairs.set(pk, (subDomPairs.get(pk) || 0) + 1);
        }
      }
      for (const d of doms) {
        for (const r of regs) {
          const pk = `T2:${d}|T1R:${r}`;
          domT1Pairs.set(pk, (domT1Pairs.get(pk) || 0) + 1);
        }
        for (const h of hors) {
          const pk = `T2:${d}|T1H:${h}`;
          domT1Pairs.set(pk, (domT1Pairs.get(pk) || 0) + 1);
        }
      }
    }

    const activeSubs = SUBSYSTEM_ORDER.filter((s) => (subCount.get(s) || 0) > 0);
    const maxT2 = mode === 'compact' ? 6 : 8;
    const maxT1 = mode === 'compact' ? 6 : 8;

    // Prioritize domains connected to active subsystem filter so clicking S1..S5 brings its cluster into focus
    const sortedDoms = [...domCount.entries()]
      .sort((a, b) => {
        if (filters.domain === a[0]) return -1;
        if (filters.domain === b[0]) return 1;
        if (filters.subsystem !== 'ALL') {
          const wa = subDomPairs.get(`T3:${filters.subsystem}|T2:${a[0]}`) || 0;
          const wb = subDomPairs.get(`T3:${filters.subsystem}|T2:${b[0]}`) || 0;
          if (wb !== wa) return wb - wa;
        }
        return b[1] - a[1];
      })
      .slice(0, maxT2);

    const t1Candidates: { key: string; kind: 'regime' | 'horizon'; val: string; count: number; label: string }[] = [
      ...[...regCount.entries()].map(([r, cnt]) => ({
        key: `T1R:${r}`,
        kind: 'regime' as const,
        val: r,
        count: cnt,
        label: fmtReg(r),
      })),
      ...[...horCount.entries()].map(([h, cnt]) => ({
        key: `T1H:${h}`,
        kind: 'horizon' as const,
        val: h,
        count: cnt,
        label: fmtHor(h),
      })),
    ];

    const sortedT1 = t1Candidates
      .sort((a, b) => {
        const aSel =
          (a.kind === 'regime' && filters.regime === a.val) ||
          (a.kind === 'horizon' && filters.horizon === a.val);
        const bSel =
          (b.kind === 'regime' && filters.regime === b.val) ||
          (b.kind === 'horizon' && filters.horizon === b.val);
        if (aSel !== bSel) return aSel ? -1 : 1;
        if (filters.domain !== 'ALL') {
          const wa = domT1Pairs.get(`T2:${filters.domain}|${a.key}`) || 0;
          const wb = domT1Pairs.get(`T2:${filters.domain}|${b.key}`) || 0;
          if (wb !== wa) return wb - wa;
        }
        return b.count - a.count;
      })
      .slice(0, maxT1);

    const bandH = mode === 'compact' ? 54 : 110;
    const bands = [
      { layer: 'T3' as const, y: 8, h: bandH, title: t('核心投研子系统', 'Core Subsystems') },
      { layer: 'T2' as const, y: 14 + bandH, h: bandH, title: t('研究领域', 'Research Domains') },
      { layer: 'T1' as const, y: 20 + bandH * 2, h: bandH, title: t('市场态与持有周期', 'Regimes & Horizons') },
    ];

    const nodeMap = new Map<string, NeuralNode>();
    const placeLayer = (
      items: { key: string; kind: NeuralNode['filterKind']; val: string; label: string; fullLabel: string; count: number }[],
      layer: 'T3' | 'T2' | 'T1',
      bandY: number,
      h: number
    ) => {
      const padX = mode === 'compact' ? 32 : 96;
      const avail = W - padX * 2;
      const count = items.length || 1;
      const step = count > 1 ? avail / (count - 1) : 0;
      const midY = bandY + h * 0.57;
      const maxCount = Math.max(1, ...items.map((x) => x.count));

      items.forEach((it, idx) => {
        const cx = count > 1 ? padX + step * idx : W / 2;
        const stagger = mode === 'compact' ? (idx % 2 === 0 ? -5 : 6) : count > 4 ? (idx % 2 === 0 ? -15 : 15) : 0;
        const baseR = mode === 'compact' ? 5.2 : 8.5;
        const r = baseR + Math.sqrt(it.count / maxCount) * (mode === 'compact' ? 4.2 : 5.5);
        nodeMap.set(it.key, {
          key: it.key,
          layer,
          filterKind: it.kind,
          filterValue: it.val,
          label: it.label,
          fullLabel: it.fullLabel,
          count: it.count,
          x: cx,
          y: midY + stagger,
          r,
        });
      });
    };

    placeLayer(
      activeSubs.map((s) => ({
        key: `T3:${s}`,
        kind: 'subsystem',
        val: s,
        label: mode === 'compact' ? s : fmtSubShort(s),
        fullLabel: fmtSub(s),
        count: subCount.get(s) || 0,
      })),
      'T3',
      bands[0].y,
      bands[0].h
    );

    placeLayer(
      sortedDoms.map(([d, cnt]) => ({
        key: `T2:${d}`,
        kind: 'domain',
        val: d,
        label: shortLabel(fmtDom(d), mode === 'compact' ? 4 : 8),
        fullLabel: fmtDom(d),
        count: cnt,
      })),
      'T2',
      bands[1].y,
      bands[1].h
    );

    placeLayer(
      sortedT1.map((x) => ({
        key: x.key,
        kind: x.kind,
        val: x.val,
        label: shortLabel(x.label, mode === 'compact' ? 4 : 8),
        fullLabel: x.label,
        count: x.count,
      })),
      'T1',
      bands[2].y,
      bands[2].h
    );

    const edges: NeuralEdge[] = [];
    const pushPairs = (pairs: Map<string, number>, maxEdges: number) => {
      const list = [...pairs.entries()]
        .map(([k, w]) => {
          const [from, to] = k.split('|');
          const fromNode = nodeMap.get(from);
          const toNode = nodeMap.get(to);
          if (!fromNode || !toNode) return null;
          return { id: k, from, to, weight: w, fromNode, toNode };
        })
        .filter((x): x is NeuralEdge => Boolean(x))
        .sort((a, b) => b.weight - a.weight)
        .slice(0, maxEdges);
      edges.push(...list);
    };

    pushPairs(subDomPairs, mode === 'compact' ? 24 : 36);
    pushPairs(domT1Pairs, mode === 'compact' ? 24 : 36);

    const maxWeight = Math.max(1, ...edges.map((e) => e.weight));
    return { W, H, bands, nodes: [...nodeMap.values()], nodeMap, edges, maxWeight, subCount, domCount };
  }, [cards, mode, filters.subsystem, filters.domain, filters.regime, filters.horizon, t]);

  // 2. Build real Cross-Library Logic Edges for Workbench mode (Method <-> Method / Cognition / Conflict / Ledger)
  const crossEdges = useMemo<CrossLibraryLinkEdge[]>(() => {
    if (mode !== 'workbench') return [];
    const methodById = new Map(workspace.methodology.cards.map((c) => [c.id, c]));
    const cogById = new Map(workspace.cognition.cards.map((c) => [c.id, c]));
    const conflictById = new Map(workspace.methodology.conflicts.map((cf) => [String(cf.id), cf]));

    const result: CrossLibraryLinkEdge[] = [];
    for (const c of cards) {
      const subs = (c.v2Meta?.subsystems || []).filter((s) => s !== 'UNMAPPED');
      const doms = c.v2Meta?.domains || [];
      const regs = c.v2Meta?.regimes || [];
      const hors = c.v2Meta?.horizons || [];

      if (filters.subsystem !== 'ALL' && !subs.includes(filters.subsystem)) continue;
      if (filters.domain !== 'ALL' && !doms.includes(filters.domain)) continue;
      if (filters.regime !== 'ALL' && !regs.includes(filters.regime)) continue;
      if (filters.horizon !== 'ALL' && !hors.includes(filters.horizon)) continue;

      const primarySub = subs[0] || '';

      for (const mid of c.references.methodIds) {
        const target = methodById.get(mid);
        result.push({
          id: `M:${c.id}->M:${mid}`,
          kind: 'method',
          relationCn: '方法论互引',
          relationEn: 'Validates',
          highSignal: true,
          sourceCardId: c.id,
          sourceTitle: c.title,
          sourceSubsystem: primarySub,
          targetRef: { kind: 'methodology', id: mid },
          targetLabel: `M-${mid} ${target?.title || ''}`.trim(),
          targetSubtitle: target?.coreThesis || c.coreThesis,
          credibility: c.credibilityScore,
        });
      }
      for (const cid of c.references.cognitionIds) {
        const target = cogById.get(cid);
        result.push({
          id: `M:${c.id}->C:${cid}`,
          kind: 'cognition',
          relationCn: '认知实证支撑',
          relationEn: 'Grounds',
          highSignal: true,
          sourceCardId: c.id,
          sourceTitle: c.title,
          sourceSubsystem: primarySub,
          targetRef: { kind: 'cognition', id: cid },
          targetLabel: `C-${cid} ${target?.title || ''}`.trim(),
          targetSubtitle: target?.facts || c.coreThesis,
          credibility: c.credibilityScore,
        });
      }
      for (const cfId of c.references.conflictIds) {
        const cf = conflictById.get(String(cfId));
        result.push({
          id: `M:${c.id}->CF:${cfId}`,
          kind: 'conflict',
          relationCn: '冲突张力',
          relationEn: 'Challenges',
          highSignal: true,
          sourceCardId: c.id,
          sourceTitle: c.title,
          sourceSubsystem: primarySub,
          targetRef: { kind: 'conflict', id: String(cfId) },
          targetLabel: `CF-${cfId} ${cf?.title || ''}`.trim(),
          targetSubtitle: cf?.conflictPoint || cf?.resolution || c.invalidationSignals,
          credibility: c.credibilityScore,
        });
      }
      const bls = workspace.backlinks.methodBacklinks[c.id] || [];
      for (const bl of bls.slice(0, 3)) {
        if (bl.type === 'daily' || bl.type === 'judgment') {
          result.push({
            id: `M:${c.id}<-${bl.type}:${bl.id}`,
            kind: 'ledger',
            relationCn: bl.type === 'judgment' ? '研判实战验证' : '复盘台账引用',
            relationEn: 'Operationalizes',
            highSignal: bl.type === 'judgment',
            sourceCardId: c.id,
            sourceTitle: c.title,
            sourceSubsystem: primarySub,
            targetRef: { kind: bl.type, id: bl.id },
            targetLabel: bl.label,
            targetSubtitle: c.coreThesis,
            credibility: c.credibilityScore,
          });
        }
      }
    }
    return result;
  }, [mode, cards, workspace, filters]);

  const filteredCrossEdges = useMemo(() => {
    return crossEdges.filter((e) => {
      if (selectedEdgeKey && e.id !== selectedEdgeKey) return false;
      if (relFilter === 'HIGH') return e.highSignal;
      if (relFilter !== 'ALL' && e.kind !== relFilter) return false;
      return true;
    });
  }, [crossEdges, relFilter, selectedEdgeKey]);

  const verifiedCount = useMemo(
    () =>
      filteredCrossEdges.filter(
        (edge) =>
          resolveEdgeVerification(verifyMap, edge.id, directedRefs(edge)).status === 'HumanVerified'
      ).length,
    [filteredCrossEdges, verifyMap]
  );
  const verifyScopeTotal = filteredCrossEdges.length;

  const isNodeSelected = (n: NeuralNode): boolean => {
    if (n.filterKind === 'subsystem') return filters.subsystem === n.filterValue;
    if (n.filterKind === 'domain') return filters.domain === n.filterValue;
    if (n.filterKind === 'regime') return filters.regime === n.filterValue;
    return filters.horizon === n.filterValue;
  };

  const hasAnyFilter =
    filters.subsystem !== 'ALL' ||
    filters.domain !== 'ALL' ||
    filters.regime !== 'ALL' ||
    filters.horizon !== 'ALL';

  const handleToggleNode = (n: NeuralNode) => {
    setSelectedEdgeKey(null);
    if (n.filterKind === 'subsystem') {
      onChangeFilters({ subsystem: filters.subsystem === n.filterValue ? 'ALL' : n.filterValue });
    } else if (n.filterKind === 'domain') {
      onChangeFilters({ domain: filters.domain === n.filterValue ? 'ALL' : n.filterValue });
    } else if (n.filterKind === 'regime') {
      onChangeFilters({ regime: filters.regime === n.filterValue ? 'ALL' : n.filterValue });
    } else {
      onChangeFilters({ horizon: filters.horizon === n.filterValue ? 'ALL' : n.filterValue });
    }
  };

  const handleClickEdge = (e: NeuralEdge) => {
    setSelectedEdgeKey(null);
    const patch: Partial<NeuralTaxonomyFilters> = {};
    const applyNode = (n: NeuralNode) => {
      if (n.filterKind === 'subsystem') patch.subsystem = n.filterValue;
      else if (n.filterKind === 'domain') patch.domain = n.filterValue;
      else if (n.filterKind === 'regime') patch.regime = n.filterValue;
      else patch.horizon = n.filterValue;
    };
    applyNode(e.fromNode);
    applyNode(e.toNode);
    onChangeFilters(patch);
  };

  const layerColor = (layer: 'T3' | 'T2' | 'T1') => {
    if (layer === 'T3') return 'var(--navy)';
    if (layer === 'T2') return 'var(--teal)';
    return 'var(--amber)';
  };

  const relColorVar = (kind: CrossLibraryLinkEdge['kind']) => {
    if (kind === 'method') return 'var(--navy)';
    if (kind === 'cognition') return 'var(--teal)';
    if (kind === 'conflict') return 'var(--crimson)';
    return 'var(--amber)';
  };

  const relDotClass = (kind: CrossLibraryLinkEdge['kind']) => {
    if (kind === 'method') return 'cockpit-dot-navy';
    if (kind === 'cognition') return 'cockpit-dot-teal';
    if (kind === 'conflict') return 'cockpit-dot-crimson';
    return 'cockpit-dot-amber';
  };

  // Highlighting logic for neural hover & selection
  const activeFocusNodeKeys = useMemo(() => {
    const keys = new Set<string>();
    if (hoveredNodeKey) {
      keys.add(hoveredNodeKey);
      for (const e of topology.edges) {
        if (e.from === hoveredNodeKey) keys.add(e.to);
        if (e.to === hoveredNodeKey) keys.add(e.from);
      }
      return keys;
    }
    if (hoveredEdgeId) {
      const e = topology.edges.find((x) => x.id === hoveredEdgeId);
      if (e) {
        keys.add(e.from);
        keys.add(e.to);
      }
      return keys;
    }
    if (hasAnyFilter) {
      for (const n of topology.nodes) {
        if (isNodeSelected(n)) {
          keys.add(n.key);
          for (const e of topology.edges) {
            if (e.from === n.key) keys.add(e.to);
            if (e.to === n.key) keys.add(e.from);
          }
        }
      }
      return keys;
    }
    return null;
  }, [hoveredNodeKey, hoveredEdgeId, hasAnyFilter, topology, filters]);

  const hoveredSummary = useMemo(() => {
    if (hoveredEdgeId) {
      const e = topology.edges.find((x) => x.id === hoveredEdgeId);
      if (e) {
        return `${e.fromNode.fullLabel} → ${e.toNode.fullLabel} (${e.weight} ${t('张卡共现', 'cards')})`;
      }
    }
    if (hoveredNodeKey) {
      const n = topology.nodeMap.get(hoveredNodeKey);
      if (n) {
        return `${n.fullLabel} · ${n.count} ${t('张卡片，点击筛选神经链路', 'cards — click to filter')}`;
      }
    }
    if (hasAnyFilter) {
      const parts: string[] = [];
      if (filters.subsystem !== 'ALL') parts.push(fmtSubShort(filters.subsystem));
      if (filters.domain !== 'ALL') parts.push(fmtDom(filters.domain));
      if (filters.regime !== 'ALL') parts.push(fmtReg(filters.regime));
      if (filters.horizon !== 'ALL') parts.push(fmtHor(filters.horizon));
      return `${t('已锁定路径', 'Active path')}: ${parts.join(' × ')}`;
    }
    return t('悬停点亮神经突触，点击节点或连线即时过滤', 'Hover to illuminate synapses, click node/edge to filter');
  }, [hoveredEdgeId, hoveredNodeKey, hasAnyFilter, filters, topology, t]);

  const renderTaxonomySvg = (svgHeight?: number) => {
    const { W, H, bands, nodes, edges, maxWeight } = topology;
    return (
      <svg
        className="neural-svg"
        viewBox={`0 0 ${W} ${H}`}
        style={svgHeight ? { maxHeight: svgHeight } : undefined}
        role="img"
        aria-label={t('投研策略神经元网状图', 'Research Neural Taxonomy Graph')}
      >
        <defs>
          <marker
            id={`neural-arrow-${mode}`}
            viewBox="0 0 8 8"
            refX="7"
            refY="4"
            markerWidth="4.5"
            markerHeight="4.5"
            orient="auto"
          >
            <path d="M 0 1 L 8 4 L 0 7 z" fill="var(--text-muted)" />
          </marker>
        </defs>

        {bands.map((b) => (
          <g key={b.layer}>
            <rect className="neural-layer-band" x={4} y={b.y} width={W - 8} height={b.h} rx={4} />
            <text className="neural-layer-caption" x={10} y={b.y + 11}>
              {b.title}
            </text>
          </g>
        ))}

        {/* Curved synaptic Bezier edges */}
        <g>
          {edges.map((e) => {
            const p1 = e.fromNode;
            const p2 = e.toNode;
            const mx = (p1.x + p2.x) / 2;
            const my = (p1.y + p2.y) / 2 + (p1.x < p2.x ? -10 : 10);
            const isDirectHover =
              hoveredEdgeId === e.id ||
              hoveredNodeKey === e.from ||
              hoveredNodeKey === e.to;
            const isFilterLinked =
              isNodeSelected(p1) || isNodeSelected(p2);
            const isDimmed =
              Boolean(hoveredNodeKey || hoveredEdgeId)
                ? !isDirectHover
                : hasAnyFilter
                ? !isFilterLinked
                : false;

            const ratio = e.weight / maxWeight;
            const strokeW = (mode === 'compact' ? 0.9 : 1.15) + ratio * (mode === 'compact' ? 1.8 : 2.4);
            const strokeColor =
              isDirectHover || isFilterLinked
                ? e.fromNode.layer === 'T3'
                  ? 'var(--teal)'
                  : 'var(--amber)'
                : 'var(--border-strong)';

            return (
              <path
                key={e.id}
                className="neural-axon"
                d={`M ${p1.x.toFixed(1)} ${(p1.y + p1.r * 0.85).toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${p2.x.toFixed(1)} ${(p2.y - p2.r * 0.95).toFixed(1)}`}
                stroke={strokeColor}
                strokeWidth={isDirectHover ? strokeW + 0.9 : strokeW}
                opacity={isDimmed ? 0.14 : isDirectHover || isFilterLinked ? 0.92 : 0.42 + ratio * 0.3}
                markerEnd={mode === 'workbench' ? `url(#neural-arrow-${mode})` : undefined}
                onMouseEnter={() => setHoveredEdgeId(e.id)}
                onMouseLeave={() => setHoveredEdgeId(null)}
                onClick={() => handleClickEdge(e)}
              >
                <title>
                  {`${e.fromNode.fullLabel} → ${e.toNode.fullLabel} (${e.weight} ${t('张方法论卡', 'cards')})`}
                </title>
              </path>
            );
          })}
        </g>

        {/* Neuron nodes */}
        <g>
          {nodes.map((n) => {
            const selected = isNodeSelected(n);
            const focused = !activeFocusNodeKeys || activeFocusNodeKeys.has(n.key);
            const col = layerColor(n.layer);

            if (mode === 'workbench') {
              const boxW = 92;
              const boxH = 26;
              return (
                <g
                  key={n.key}
                  className={`neural-node ${selected ? 'active' : ''}`}
                  opacity={focused ? 1 : 0.24}
                  onMouseEnter={() => setHoveredNodeKey(n.key)}
                  onMouseLeave={() => setHoveredNodeKey(null)}
                  onClick={() => handleToggleNode(n)}
                >
                  <rect
                    className="neural-node-halo"
                    x={n.x - boxW / 2 - 3}
                    y={n.y - boxH / 2 - 3}
                    width={boxW + 6}
                    height={boxH + 6}
                    rx={6}
                    stroke={col}
                    strokeWidth={2}
                  />
                  <rect
                    className="neural-node-core"
                    x={n.x - boxW / 2}
                    y={n.y - boxH / 2}
                    width={boxW}
                    height={boxH}
                    rx={4}
                    fill={selected ? col : 'var(--bg-elev)'}
                    stroke={col}
                    strokeWidth={selected ? 1.8 : 1.1}
                  />
                  <text
                    x={n.x}
                    y={n.y + 3.5}
                    textAnchor="middle"
                    fontSize={10.5}
                    fontWeight={600}
                    fill={selected ? '#ffffff' : 'var(--text)'}
                  >
                    {n.label} ({n.count})
                  </text>
                  <title>{`${n.fullLabel} (${n.count})`}</title>
                </g>
              );
            }

            return (
              <g
                key={n.key}
                className={`neural-node ${selected ? 'active' : ''}`}
                opacity={focused ? 1 : 0.22}
                onMouseEnter={() => setHoveredNodeKey(n.key)}
                onMouseLeave={() => setHoveredNodeKey(null)}
                onClick={() => handleToggleNode(n)}
              >
                <circle
                  className="neural-node-halo"
                  cx={n.x}
                  cy={n.y}
                  r={n.r + 4}
                  stroke={col}
                  strokeWidth={2}
                />
                <circle
                  className="neural-node-core"
                  cx={n.x}
                  cy={n.y}
                  r={n.r}
                  fill={selected ? col : 'var(--bg-elev)'}
                  stroke={col}
                  strokeWidth={selected ? 2 : 1.4}
                />
                <text
                  className="neural-node-text"
                  x={n.x}
                  y={n.y + n.r + 10}
                  textAnchor="middle"
                  fill={selected ? col : 'var(--text)'}
                >
                  {n.label}
                </text>
                <title>{`${n.fullLabel} (${n.count} ${t('张卡片', 'cards')})`}</title>
              </g>
            );
          })}
        </g>
      </svg>
    );
  };

  // Compact sidebar mode (Top-Left of MethodologyPage)
  if (mode === 'compact') {
    return (
      <div className="neural-svg-frame">
        {renderTaxonomySvg()}
        <div className="neural-readout-strip">
          <span className="neural-readout-text" title={hoveredSummary}>
            {hoveredSummary}
          </span>
          {onOpenWorkbench && (
            <button
              type="button"
              className="cockpit-link-btn"
              style={{ fontSize: 10.5, padding: '0 2px', color: 'var(--teal)' }}
              onClick={onOpenWorkbench}
              title={t('展开全宽神经元图谱与引用溯源工作台', 'Open Full Neural Graph Workbench')}
            >
              <Maximize2 size={10} /> {t('大图', 'Expand')}
            </button>
          )}
        </div>
      </div>
    );
  }

  // Build Citation 3-Tier SVG for Workbench Citation View (T3 Methodology -> T2 Cognition/Conflict -> T1 Ledger Reviews)
  const renderCitationSvg = () => {
    const W = 820;
    const H = 388;
    const rels = filteredCrossEdges.slice(0, 28);
    if (rels.length === 0) {
      return (
        <div className="drawer-honest-empty" style={{ margin: 16 }}>
          <strong>{t('当前筛选条件下暂无跨库引用连边（诚实留空）', 'No cross-library citation edges match current filter')}</strong>
          <div style={{ marginTop: 4 }}>
            {t('请放宽左侧子系统/领域或上方关系类型筛选，或在卡片详情中补充跨库引用。', 'Relax domain or relation-type filters to view citation paths.')}
          </div>
        </div>
      );
    }

    const t3Map = new Map<string, { key: string; label: string; ref: EntityRef; w: number }>();
    const t2Map = new Map<string, { key: string; label: string; ref: EntityRef; kind: string; w: number }>();
    const t1Map = new Map<string, { key: string; label: string; ref: EntityRef; w: number }>();

    for (const r of rels) {
      const sk = `M:${r.sourceCardId}`;
      if (!t3Map.has(sk)) {
        t3Map.set(sk, {
          key: sk,
          label: `M-${r.sourceCardId} ${shortLabel(r.sourceTitle, 7)}`,
          ref: { kind: 'methodology', id: r.sourceCardId },
          w: 0,
        });
      }
      t3Map.get(sk)!.w += 1;

      if (r.kind === 'ledger') {
        const tk = `L:${r.targetRef.id}`;
        if (!t1Map.has(tk)) {
          t1Map.set(tk, { key: tk, label: shortLabel(r.targetLabel, 11), ref: r.targetRef, w: 0 });
        }
        t1Map.get(tk)!.w += 1;
      } else {
        const tk = `${r.kind}:${r.targetRef.id}`;
        if (!t2Map.has(tk)) {
          t2Map.set(tk, { key: tk, label: shortLabel(r.targetLabel, 10), ref: r.targetRef, kind: r.kind, w: 0 });
        }
        t2Map.get(tk)!.w += 1;
      }
    }

    const bandH = 110;
    const bands = [
      { y: 8, h: bandH, title: t('方法论规则', 'Methodology Rules') },
      { y: 14 + bandH, h: bandH, title: t('关联规则 / 产业认知 / 冲突张力', 'Linked Rules · Intel · Conflicts') },
      { y: 20 + bandH * 2, h: bandH, title: t('实盘研判与复盘验证', 'Ledger Verification') },
    ];

    const pos = new Map<string, { x: number; y: number; label: string; ref: EntityRef; col: string }>();
    const layoutRow = (
      arr: { key: string; label: string; ref: EntityRef; col: string }[],
      bandY: number
    ) => {
      const top = arr.slice(0, 6);
      const padX = 94;
      const step = top.length > 1 ? (W - padX * 2) / (top.length - 1) : 0;
      const midY = bandY + bandH * 0.57;
      top.forEach((n, idx) => {
        const shift = top.length > 3 ? (idx % 2 === 0 ? -15 : 15) : 0;
        pos.set(n.key, {
          x: top.length > 1 ? padX + step * idx : W / 2,
          y: midY + shift,
          label: n.label,
          ref: n.ref,
          col: n.col,
        });
      });
    };

    layoutRow(
      [...t3Map.values()].sort((a, b) => b.w - a.w).map((x) => ({ ...x, col: 'var(--navy)' })),
      bands[0].y
    );
    layoutRow(
      [...t2Map.values()]
        .sort((a, b) => b.w - a.w)
        .map((x) => ({ ...x, col: x.kind === 'conflict' ? 'var(--crimson)' : x.kind === 'cognition' ? 'var(--teal)' : 'var(--navy)' })),
      bands[1].y
    );
    layoutRow(
      [...t1Map.values()].sort((a, b) => b.w - a.w).map((x) => ({ ...x, col: 'var(--amber)' })),
      bands[2].y
    );

    const visibleEdges = rels.filter((r) => {
      const sk = `M:${r.sourceCardId}`;
      const tk = r.kind === 'ledger' ? `L:${r.targetRef.id}` : `${r.kind}:${r.targetRef.id}`;
      return pos.has(sk) && pos.has(tk);
    });

    return (
      <svg className="neural-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={t('跨三库引用神经图谱', 'Cross-Library Citation Graph')}>
        <defs>
          <marker id="cite-arr" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="5" markerHeight="5" orient="auto">
            <path d="M 0 1 L 8 4 L 0 7 z" fill="var(--text-muted)" />
          </marker>
        </defs>
        {bands.map((b, i) => (
          <g key={i}>
            <rect className="neural-layer-band" x={6} y={b.y} width={W - 12} height={b.h} rx={4} />
            <text className="neural-layer-caption" x={14} y={b.y + 13}>
              {b.title}
            </text>
          </g>
        ))}

        <g>
          {visibleEdges.map((r) => {
            const p1 = pos.get(`M:${r.sourceCardId}`)!;
            const p2 = pos.get(r.kind === 'ledger' ? `L:${r.targetRef.id}` : `${r.kind}:${r.targetRef.id}`)!;
            const mx = (p1.x + p2.x) / 2;
            const my = (p1.y + p2.y) / 2 + (p1.x < p2.x ? -16 : 16);
            const isSel = selectedEdgeKey === r.id;
            const edgeVer = resolveEdgeVerification(verifyMap, r.id, directedRefs(r));
            const openEdge = () => {
              setSelectedEdgeKey(r.id);
              openEntityFromEdge(r.targetRef, r.id);
            };
            const col =
              edgeVer.status === 'HumanVerified'
                ? 'var(--emerald)'
                : edgeVer.status === 'Disputed'
                ? 'var(--crimson)'
                : relColorVar(r.kind);
            const dash =
              edgeVer.status === 'Disputed' ? '5 3' : r.kind === 'conflict' ? '4 3' : r.kind === 'ledger' ? '2 3' : undefined;
            return (
              <path
                key={r.id}
                className="neural-axon"
                d={`M ${p1.x.toFixed(1)} ${(p1.y + 14).toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${p2.x.toFixed(1)} ${(p2.y - 15).toFixed(1)}`}
                stroke={col}
                strokeWidth={isSel || edgeVer.status === 'HumanVerified' ? 2.6 : r.highSignal ? 1.8 : 1.2}
                strokeDasharray={dash}
                opacity={selectedEdgeKey ? (isSel ? 1 : 0.16) : 0.72}
                markerEnd="url(#cite-arr)"
                role="button"
                tabIndex={0}
                onClick={openEdge}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openEdge();
                  }
                }}
              >
                <title>{`${r.sourceTitle} —${r.relationCn}→ ${r.targetLabel}`}</title>
              </path>
            );
          })}
        </g>

        <g>
          {[...pos.entries()].map(([k, n]) => {
            const boxW = 122;
            const boxH = 26;
            return (
              <g
                key={k}
                className="neural-node"
                onClick={() => openEntityFromEdge(n.ref)}
              >
                <rect
                  className="neural-node-core"
                  x={n.x - boxW / 2}
                  y={n.y - boxH / 2}
                  width={boxW}
                  height={boxH}
                  rx={4}
                  fill="var(--bg-elev)"
                  stroke={
                    verifyMap[`entity:${n.ref.kind}:${n.ref.id}`]?.status === 'HumanVerified'
                      ? 'var(--emerald)'
                      : verifyMap[`entity:${n.ref.kind}:${n.ref.id}`]?.status === 'Disputed'
                      ? 'var(--crimson)'
                      : n.col
                  }
                  strokeWidth={1.25}
                />
                <text x={n.x} y={n.y + 3.5} textAnchor="middle" fontSize={10} fontWeight={600} fill="var(--text)">
                  {verifyMap[`entity:${n.ref.kind}:${n.ref.id}`]?.status === 'HumanVerified'
                    ? '✓ '
                    : verifyMap[`entity:${n.ref.kind}:${n.ref.id}`]?.status === 'Disputed'
                    ? '⚠ '
                    : ''}
                  {n.label}
                </text>
                <title>{`${n.label} — ${t('点击在右侧抽屉打开三段式溯源', 'Click to open 3-stage grounding drawer')}`}</title>
              </g>
            );
          })}
        </g>
      </svg>
    );
  };

  const allDomains = Object.keys(domainLabels);

  return (
    <div className="scroll-page">
      <div className="cockpit-canvas">
        {verificationError && <div role="alert">{verificationError}</div>}
        <header className="cockpit-header">
          <div className="cockpit-header-main">
            <div className="cockpit-title-row">
              <h1 className="cockpit-title">
                {t('神经元知识图谱与引用溯源工作台', 'Neural Taxonomy & Citation Grounding Workbench')}
              </h1>
              <div className="cockpit-meta-strip">
                <span className="cockpit-status cockpit-status-teal mono">
                  <span className="cockpit-dot cockpit-dot-teal" />
                  {cards.length} {t('张方法论卡', 'Rules')}
                </span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono">{crossEdges.length} {t('条跨库引用边', 'Cross-Lib Edges')}</span>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="cockpit-status cockpit-status-emerald mono">
                  <span className="cockpit-dot cockpit-dot-emerald" />
                  {t(`已复核 ${verifiedCount} / ${verifyScopeTotal}`, `${verifiedCount} / ${verifyScopeTotal} Verified`)}
                </span>
              </div>
            </div>
          </div>

          <div className="cockpit-actions">
            <div className="cockpit-action-group" role="group">
              <button
                type="button"
                className="cockpit-seg-btn"
                style={wbGraphMode === 'taxonomy' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                onClick={() => setWbGraphMode('taxonomy')}
              >
                <Network size={12} /> {t('三层维度神经元网', '3-Tier Taxonomy Mesh')}
              </button>
              <button
                type="button"
                className="cockpit-seg-btn"
                style={wbGraphMode === 'citations' ? { background: 'var(--navy-soft)', color: 'var(--navy)' } : undefined}
                onClick={() => setWbGraphMode('citations')}
              >
                <Sparkles size={12} /> {t('跨三库引用拓扑图', 'Citation Topology')}
              </button>
            </div>
            {(hasAnyFilter || selectedEdgeKey) && (
              <button
                type="button"
                className="cockpit-util-btn"
                onClick={() => {
                  setSelectedEdgeKey(null);
                  onResetFilters();
                }}
              >
                <RotateCcw size={12} /> {t('重置选中', 'Reset')}
              </button>
            )}
          </div>
        </header>

        {/* ① 5 大子系统矩阵（仿 HLG 域总览网格，0 覆盖项诚实标灰） */}
        <section>
          <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
            {t('① 核心子系统骨架矩阵（点击聚焦对应神经网络与逻辑链）', '1. Core Subsystem Spine (Click to focus neural cluster)')}
          </div>
          <div className="neural-wb-matrix">
            {(['S1', 'S2', 'S3', 'S4', 'S5'] as const).map((sub) => {
              const cnt = topology.subCount.get(sub) || 0;
              const isAct = filters.subsystem === sub;
              const subCards = cards.filter((c) => (c.v2Meta?.subsystems || []).includes(sub));
              const highCred = subCards.filter((c) => (c.credibilityScore ?? 0) >= 0.7).length;
              return (
                <button
                  key={sub}
                  type="button"
                  className={`neural-dom-cell ${isAct ? 'active' : ''} ${cnt === 0 ? 'empty' : ''}`}
                  style={{ borderRight: '1px solid var(--border)' }}
                  onClick={() => onChangeFilters({ subsystem: isAct ? 'ALL' : sub })}
                >
                  <div className="neural-dom-top">
                    <span>{sub}</span>
                    <span>{cnt === 0 ? t('暂空', 'Empty') : `${highCred} ${t('高确信', 'High')}`}</span>
                  </div>
                  <div className="neural-dom-name">{fmtSub(sub)}</div>
                  <div className="neural-dom-sub">
                    {cnt === 0 ? t('0 张 · 诚实留空', '0 cards (honest gap)') : t(`${cnt} 张卡片`, `${cnt} cards`)}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* ② 13 类正交研究领域网格（含 0 覆盖诚实留空） */}
        <section>
          <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
            {t('② 正交研究领域覆盖矩阵（无卡片域诚实留空，点击直滤下方神经元与引用链）', '2. Orthogonal Research Domain Matrix (0-card domains honestly marked)')}
          </div>
          <div className="neural-wb-domain-grid">
            {allDomains.map((dom, idx) => {
              const cnt = topology.domCount.get(dom) || 0;
              const isAct = filters.domain === dom;
              return (
                <button
                  key={dom}
                  type="button"
                  className={`neural-dom-cell ${isAct ? 'active' : ''} ${cnt === 0 ? 'empty' : ''}`}
                  onClick={() => onChangeFilters({ domain: isAct ? 'ALL' : dom })}
                >
                  <div className="neural-dom-top">
                    <span>{String(idx + 1).padStart(2, '0')}</span>
                    <span>{cnt === 0 ? t('暂空', '0') : `${cnt}`}</span>
                  </div>
                  <div className="neural-dom-name">{fmtDom(dom)}</div>
                  <div className="neural-dom-sub">
                    {cnt === 0 ? t('0 张 · 待沉淀', '0 cards · Gap') : t(`${cnt} 张方法论卡`, `${cnt} rules`)}
                  </div>
                </button>
              );
            })}
          </div>
        </section>

        {/* ③ 左右分屏：左侧交互式三层神经元图谱 + 右侧逻辑链证据与人工复核列 */}
        <section className="neural-wb-split">
          <div className="neural-wb-left">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  {wbGraphMode === 'taxonomy'
                    ? t('投研维度神经元网状图', 'Taxonomy Neural Graph')
                    : t('跨三库引用拓扑图', 'Cross-Library Citation Graph')}
                </h2>
                <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                  {hoveredSummary}
                </span>
              </div>
              <span className="mono num" style={{ fontSize: 11.5, color: 'var(--teal)', fontWeight: 700 }}>
                {filteredCrossEdges.length} {t('条逻辑边', 'edges')}
              </span>
            </div>

            {/* 关系边类型过滤栏（学习 HLG v2.1 8类关系筛选条） */}
            <div className="neural-filter-bar">
              {(
                [
                  ['ALL', t('全部边', 'All'), 'cockpit-dot-muted'],
                  ['HIGH', t('仅强信号', 'High Signal'), 'cockpit-dot-navy'],
                  ['method', t('方法论互引', 'Validates'), 'cockpit-dot-navy'],
                  ['cognition', t('认知实证', 'Grounds'), 'cockpit-dot-teal'],
                  ['conflict', t('冲突张力', 'Challenges'), 'cockpit-dot-crimson'],
                  ['ledger', t('复盘验证', 'Operationalizes'), 'cockpit-dot-amber'],
                ] as const
              ).map(([code, lbl, dotCls]) => (
                <button
                  key={code}
                  type="button"
                  className={`neural-rel-btn ${relFilter === code ? 'active' : ''}`}
                  onClick={() => {
                    setSelectedEdgeKey(null);
                    setRelFilter(code);
                  }}
                >
                  <span className={`cockpit-dot ${dotCls}`} />
                  {lbl}
                </button>
              ))}
              {selectedEdgeKey && (
                <button
                  type="button"
                  className="cockpit-link-btn"
                  style={{ marginLeft: 'auto', color: 'var(--crimson)' }}
                  onClick={() => setSelectedEdgeKey(null)}
                >
                  {t('清除单边聚焦', 'Clear edge')}
                </button>
              )}
            </div>

            <div style={{ padding: 12, flex: 1 }}>
              {wbGraphMode === 'taxonomy' ? renderTaxonomySvg(410) : renderCitationSvg()}
            </div>
          </div>

          {/* 右侧：逻辑边证据明细与人工复核列 */}
          <div className="neural-wb-right">
            <div className="cockpit-sheet-head">
              <div className="cockpit-sheet-title-group">
                <h2 className="cockpit-sheet-title">
                  {t(`跨库引用证据链明细 (${filteredCrossEdges.length})`, `Citation Evidence Chains (${filteredCrossEdges.length})`)}
                </h2>
              </div>
              <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                {t('点击就地三段式溯源，支持人工复核闭环', 'In-place 3-stage grounding & verification')}
              </span>
            </div>

            <div style={{ maxHeight: 460, overflowY: 'auto' }}>
              {filteredCrossEdges.length === 0 ? (
                <div className="drawer-honest-empty" style={{ margin: 14 }}>
                  <strong>{t('当前筛选域下暂无跨三库引用边（诚实留空）', '0 cross-library edges in this slice')}</strong>
                  <div style={{ marginTop: 4 }}>
                    {t('可点击左侧其他子系统/领域节点，或在卡片详情中补充跨库双链引用。', 'Select another neuron on the left or add citations to cards.')}
                  </div>
                </div>
              ) : (
                filteredCrossEdges.slice(0, 40).map((edge) => {
                  const resolved = resolveEdgeVerification(verifyMap, edge.id, directedRefs(edge));
                  const isVerified = resolved.explicitStatus === 'HumanVerified';
                  const isDisputed = resolved.explicitStatus === 'Disputed';
                  const inheritsStatus = !resolved.explicitStatus && resolved.inheritedStatus;
                  return (
                    <article
                      key={edge.id}
                      className={`evidence-row ${selectedEdgeKey === edge.id ? 'highlighted' : ''}`}
                    >
                      <div className="evidence-row-top">
                        <span className="cockpit-status" style={{ fontSize: 11.5, color: relColorVar(edge.kind) }}>
                          <span className={`cockpit-dot ${relDotClass(edge.kind)}`} />
                          {t(edge.relationCn, edge.relationEn)}
                        </span>
                        <span
                          className="mono"
                          style={{
                            fontSize: 10.5,
                            color: isVerified ? 'var(--emerald)' : isDisputed ? 'var(--crimson)' : 'var(--text-muted)',
                            fontWeight: 600,
                          }}
                        >
                          {isVerified
                            ? t('✓ 人工已复核', '✓ Verified')
                            : isDisputed
                            ? t('⚠ 存疑待核', '⚠ Disputed')
                            : t('待复核', 'Unreviewed')}
                          {edge.credibility != null ? ` · ${edge.credibility}` : ''}
                        </span>
                      </div>

                      <div className="evidence-row-chain">
                        <button
                          type="button"
                          className="cockpit-inline-trigger"
                          style={{ fontSize: 12.5, color: 'var(--text)' }}
                          onClick={() => {
                            if (onSelectCard) onSelectCard(edge.sourceCardId);
                            else onOpenEntity({ kind: 'methodology', id: edge.sourceCardId });
                          }}
                        >
                          <span className="mono" style={{ color: 'var(--navy)' }}>M-{edge.sourceCardId}</span>
                          <span>{shortLabel(edge.sourceTitle, 14)}</span>
                        </button>
                        <span style={{ color: 'var(--text-muted)' }}>→</span>
                        <button
                          type="button"
                          className="cockpit-inline-trigger"
                          style={{ fontSize: 12.5, color: relColorVar(edge.kind) }}
                          onClick={() => openEntityFromEdge(edge.targetRef, edge.id)}
                        >
                          {shortLabel(edge.targetLabel, 18)}
                        </button>
                      </div>

                      {edge.targetSubtitle && (
                        <div className="evidence-row-snippet">{edge.targetSubtitle}</div>
                      )}
                      {inheritsStatus && (
                        <div className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)' }}>
                          {resolved.inheritedStatus === 'HumanVerified'
                            ? t('承接实体已复核', 'Inherited entity verification')
                            : t('承接实体存疑', 'Inherited entity dispute')}
                        </div>
                      )}

                      <div className="evidence-row-actions">
                        <button
                          type="button"
                          className="evidence-mini-btn"
                          onClick={() => openEntityFromEdge(edge.targetRef, edge.id)}
                        >
                          {t('三段式溯源抽屉', 'Grounding Drawer')} <ArrowUpRight size={11} />
                        </button>
                        <button
                          type="button"
                          className={`evidence-mini-btn ${isVerified ? 'verified' : ''}`}
                          onClick={() =>
                            setVerificationStatus(edge.id, isVerified ? 'CandidateIndexed' : 'HumanVerified')
                          }
                        >
                          <Check size={11} />
                          {isVerified ? t('撤销复核', 'Unverify') : inheritsStatus ? t('单独标边复核', 'Verify edge') : t('标记人工已复核', 'Verify')}
                        </button>
                        <button
                          type="button"
                          className="evidence-mini-btn"
                          onClick={() => setVerificationStatus(edge.id, isDisputed ? 'CandidateIndexed' : 'Disputed')}
                        >
                          {isDisputed ? t('撤销边存疑', 'Clear edge dispute') : inheritsStatus ? t('单独标边存疑', 'Dispute edge') : t('标为存疑', 'Dispute')}
                        </button>
                      </div>
                    </article>
                  );
                })
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  );
};
