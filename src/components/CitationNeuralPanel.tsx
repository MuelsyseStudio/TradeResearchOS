import React, { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, ArrowUpRight, Check, Eye, EyeOff, Link2 } from 'lucide-react';
import type { BacklinkItem, EntityRef, WorkspaceData } from '../types';
import { useI18n } from '../i18n';
import {
  resolveEdgeVerification,
  setVerificationStatus,
  useCitationVerificationError,
  useVerificationMap,
} from '../utils/citationVerifyStore';

interface CitationItem {
  key: string;
  direction: 'out' | 'in';
  category: 'method' | 'cognition' | 'conflict' | 'ledger';
  ref: EntityRef;
  codeLabel: string;
  title: string;
  meta: string;
  verifyKey: string;
}

interface CitationNeuralPanelProps {
  centerKind: 'methodology' | 'cognition';
  centerId: string;
  centerTitle: string;
  references: {
    methodIds: string[];
    cognitionIds: string[];
    conflictIds: string[];
  };
  backlinks: BacklinkItem[];
  workspace: WorkspaceData;
  onOpenEntity: (ref: EntityRef, contextEdgeKey?: string) => void;
}

function shortText(s: string, maxCjk: number): string {
  const str = String(s || '').trim();
  const hasCjk = /[\u4e00-\u9fff]/.test(str);
  const lim = hasCjk ? maxCjk : maxCjk + 5;
  return str.length > lim ? `${str.slice(0, lim - 1)}…` : str;
}

export const CitationNeuralPanel: React.FC<CitationNeuralPanelProps> = ({
  centerKind,
  centerId,
  centerTitle,
  references,
  backlinks,
  workspace,
  onOpenEntity,
}) => {
  const { t } = useI18n();
  const verifyMap = useVerificationMap();
  const verificationError = useCitationVerificationError();
  const centerEntityRef = useMemo<EntityRef>(
    () => ({ kind: centerKind, id: centerId }),
    [centerKind, centerId]
  );
  const openFromItem = onOpenEntity;
  const resolveItem = useCallback((item: CitationItem) =>
    resolveEdgeVerification(verifyMap, item.verifyKey, item.direction === 'in'
      ? { sourceRef: item.ref, targetRef: centerEntityRef }
      : { sourceRef: centerEntityRef, targetRef: item.ref }
    ), [verifyMap, centerEntityRef]);
  const [catFilter, setCatFilter] = useState<'ALL' | 'method' | 'cognition' | 'conflict' | 'ledger'>('ALL');
  const [showGraph, setShowGraph] = useState(true);
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);

  const centerPrefix = centerKind === 'methodology' ? 'M' : 'C';

  const items = useMemo<CitationItem[]>(() => {
    const methodById = new Map(workspace.methodology.cards.map((c) => [c.id, c]));
    const cogById = new Map(workspace.cognition.cards.map((c) => [c.id, c]));
    const conflictById = new Map(workspace.methodology.conflicts.map((cf) => [String(cf.id), cf]));

    const list: CitationItem[] = [];
    const seen = new Set<string>();

    const push = (it: CitationItem) => {
      if (seen.has(it.key)) return;
      seen.add(it.key);
      list.push(it);
    };

    for (const id of references.methodIds || []) {
      const m = methodById.get(id);
      push({
        key: `out-m-${id}`,
        direction: 'out',
        category: 'method',
        ref: { kind: 'methodology', id },
        codeLabel: `M-${id}`,
        title: m?.title || `方法论卡片 ${id}`,
        meta: m ? `${m.system} · ${m.credibilityScore ?? '-'}` : t('方法论互引', 'Rule Ref'),
        verifyKey: `${centerPrefix}:${centerId}->M:${id}`,
      });
    }

    for (const id of references.cognitionIds || []) {
      const c = cogById.get(id);
      push({
        key: `out-c-${id}`,
        direction: 'out',
        category: 'cognition',
        ref: { kind: 'cognition', id },
        codeLabel: `C-${id}`,
        title: c?.title || `产业认知卡 ${id}`,
        meta: c ? `${c.primaryGrade || '-'}级 · ${c.ingestedDate || '-'}` : t('产业认知支撑', 'Intel Grounding'),
        verifyKey: `${centerPrefix}:${centerId}->C:${id}`,
      });
    }

    for (const id of references.conflictIds || []) {
      const cf = conflictById.get(String(id));
      push({
        key: `out-cf-${id}`,
        direction: 'out',
        category: 'conflict',
        ref: { kind: 'conflict', id: String(id) },
        codeLabel: `CF-${id}`,
        title: cf?.title || `冲突矩阵 #${id}`,
        meta: cf?.versionTag || t('判别张力', 'Conflict Tension'),
        verifyKey: `${centerPrefix}:${centerId}->CF:${id}`,
      });
    }

    for (const bl of backlinks || []) {
      const cat: CitationItem['category'] =
        bl.type === 'methodology'
          ? 'method'
          : bl.type === 'cognition'
          ? 'cognition'
          : bl.type === 'conflict'
          ? 'conflict'
          : 'ledger';
      const codeLabel =
        bl.type === 'methodology'
          ? `M-${bl.id}`
          : bl.type === 'cognition'
          ? `C-${bl.id}`
          : bl.type === 'conflict'
          ? `CF-${bl.id}`
          : bl.type === 'judgment'
          ? bl.id.startsWith('#')
            ? bl.id
            : `研判 ${bl.id}`
          : bl.id.replace(/^daily-/, '');
      push({
        key: `in-${bl.type}-${bl.id}`,
        direction: 'in',
        category: cat,
        ref: { kind: bl.type, id: bl.id },
        codeLabel,
        title: bl.label,
        meta: bl.type === 'daily' ? t('日度复盘反引', 'Daily Backlink') : bl.type === 'judgment' ? t('标的研判反引', 'Thesis Backlink') : t('反向引用', 'Backlink'),
        verifyKey: `${centerPrefix}:${centerId}<-${bl.type}:${bl.id}`,
      });
    }

    return list;
  }, [centerPrefix, centerId, references, backlinks, workspace, t]);

  const counts = useMemo(() => {
    return {
      all: items.length,
      method: items.filter((i) => i.category === 'method').length,
      cognition: items.filter((i) => i.category === 'cognition').length,
      conflict: items.filter((i) => i.category === 'conflict').length,
      ledger: items.filter((i) => i.category === 'ledger').length,
      verified: items.filter((item) => resolveItem(item).explicitStatus === 'HumanVerified').length,
      inherited: items.filter((item) => {
        const state = resolveItem(item);
        return !state.explicitStatus && state.inheritedStatus === 'HumanVerified';
      }).length,
    };
  }, [items, resolveItem]);

  const visibleItems = useMemo(
    () => (catFilter === 'ALL' ? items : items.filter((i) => i.category === catFilter)),
    [items, catFilter]
  );

  const catColor = (cat: CitationItem['category']) => {
    if (cat === 'method') return 'var(--navy)';
    if (cat === 'cognition') return 'var(--teal)';
    if (cat === 'conflict') return 'var(--crimson)';
    return 'var(--amber)';
  };

  const catDot = (cat: CitationItem['category']) => {
    if (cat === 'method') return 'cockpit-dot-navy';
    if (cat === 'cognition') return 'cockpit-dot-teal';
    if (cat === 'conflict') return 'cockpit-dot-crimson';
    return 'cockpit-dot-amber';
  };

  // Ego-network SVG: left column = Outgoing references, center hub = Current card, right column = Backlinks / Reviews
  const egoGraph = useMemo(() => {
    const W = 440;
    const H = 178;
    const cx = W / 2;
    const cy = H / 2;
    const outs = visibleItems.filter((i) => i.direction === 'out').slice(0, 6);
    const ins = visibleItems.filter((i) => i.direction === 'in').slice(0, 6);

    const placeArc = (arr: CitationItem[], side: 'left' | 'right') => {
      const n = arr.length;
      if (n === 0) return [];
      const topY = 22;
      const botY = H - 22;
      const step = n > 1 ? (botY - topY) / (n - 1) : 0;
      return arr.map((item, idx) => {
        const y = n > 1 ? topY + step * idx : cy;
        const archOffset = Math.sin(((idx + 0.5) / Math.max(1, n)) * Math.PI) * 16;
        const x = side === 'left' ? 76 - archOffset : W - 76 + archOffset;
        return { item, x, y };
      });
    };

    return {
      W,
      H,
      cx,
      cy,
      leftNodes: placeArc(outs, 'left'),
      rightNodes: placeArc(ins, 'right'),
    };
  }, [visibleItems]);

  const conflictItems = items.filter((i) => i.category === 'conflict');

  return (
    <section className="cockpit-sheet" style={{ marginBottom: 14 }}>
      {verificationError && <div role="alert">{verificationError}</div>}
      <div className="cockpit-sheet-head">
        <div className="cockpit-sheet-title-group">
          <h3 className="cockpit-sheet-title" style={{ fontSize: 13 }}>
            <Link2 size={14} color="var(--teal)" />
            {t('跨三库神经元引用网', 'Cross-Library Citation Mesh')}
          </h3>
          <span className="mono num" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
            {counts.all} {t('条连边', 'links')}
          </span>
          {counts.all > 0 && (
            <span className="cockpit-status cockpit-status-emerald mono" style={{ fontSize: 11 }}>
              <span className="cockpit-dot cockpit-dot-emerald" />
              {t(`引用已逐条复核 ${counts.verified}/${counts.all}`, `Edges verified ${counts.verified}/${counts.all}`)}
              {counts.inherited > 0 && t(` · 仅端点已核 ${counts.inherited}`, ` · Endpoint only ${counts.inherited}`)}
            </span>
          )}
        </div>
        {items.length > 0 && (
          <button
            type="button"
            className="cockpit-link-btn"
            style={{ fontSize: 11 }}
            onClick={() => setShowGraph((v) => !v)}
          >
            {showGraph ? <EyeOff size={11} /> : <Eye size={11} />}
            {showGraph ? t('收起子图', 'Hide Graph') : t('展开子图', 'Show Graph')}
          </button>
        )}
      </div>

      {/* 关系过滤栏 */}
      <div className="neural-filter-bar" style={{ padding: '6px 12px' }}>
        {(
          [
            ['ALL', `${t('全部', 'All')} (${counts.all})`, 'cockpit-dot-muted'],
            ['method', `${t('方法论', 'Rules')} (${counts.method})`, 'cockpit-dot-navy'],
            ['cognition', `${t('认知', 'Intel')} (${counts.cognition})`, 'cockpit-dot-teal'],
            ['conflict', `${t('冲突', 'Conflict')} (${counts.conflict})`, 'cockpit-dot-crimson'],
            ['ledger', `${t('台账', 'Ledger')} (${counts.ledger})`, 'cockpit-dot-amber'],
          ] as const
        ).map(([k, label, dotCls]) => (
          <button
            key={k}
            type="button"
            className={`neural-rel-btn ${catFilter === k ? 'active' : ''}`}
            style={{ fontSize: 11, padding: '2px 6px' }}
            onClick={() => setCatFilter(k)}
          >
            <span className={`cockpit-dot ${dotCls}`} />
            {label}
          </button>
        ))}
      </div>

      {/* 冲突张力前置提醒（学习 HLG 严禁多数决原则） */}
      {conflictItems.length > 0 && (
        <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)' }}>
          <div className="drawer-tension-note" style={{ padding: '6px 10px', fontSize: 11.5 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap' }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 700, color: 'var(--crimson)' }}>
                <AlertTriangle size={12} />
                {t(`存在 ${conflictItems.length} 项冲突张力（严禁多数决，需按判别变量使用）`, `${conflictItems.length} conflict tension(s) — check discriminator`)}
              </span>
              <button
                type="button"
                className="cockpit-link-btn"
                style={{ fontSize: 11, color: 'var(--crimson)' }}
                onClick={() => openFromItem(conflictItems[0].ref, conflictItems[0].verifyKey)}
              >
                {t('就地查看判别变量', 'Inspect Tension')} <ArrowUpRight size={11} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 局部中心辐射神经元子图 */}
      {showGraph && visibleItems.length > 0 && (
        <div style={{ borderBottom: '1px solid var(--border)', background: 'color-mix(in srgb, var(--bg) 65%, var(--bg-elev))', padding: '6px 10px 8px' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10.5, fontWeight: 600, color: 'var(--text-muted)', marginBottom: 4 }}>
            <span>{t('显式引用依据', 'Outgoing Citations')}</span>
            <span>{t('反向引用与复盘', 'Backlinks & Reviews')}</span>
          </div>
          <svg
            className="neural-svg"
            viewBox={`0 0 ${egoGraph.W} ${egoGraph.H}`}
            role="img"
            aria-label={t('当前卡片局部引用神经元子图', 'Local Citation Ego-Graph')}
          >

            {/* Left outgoing axons */}
            {egoGraph.leftNodes.map(({ item, x, y }) => {
              const isHov = hoveredKey === item.key;
              const edgeRes = resolveItem(item);
              const col =
                edgeRes.status === 'HumanVerified'
                  ? 'var(--emerald)'
                  : edgeRes.status === 'Disputed'
                  ? 'var(--crimson)'
                  : catColor(item.category);
              const mx = (egoGraph.cx + x) / 2;
              const my = (egoGraph.cy + y) / 2 - 8;
              return (
                <path
                  key={`ax-${item.key}`}
                  className="neural-axon"
                  d={`M ${egoGraph.cx - 42} ${egoGraph.cy} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${x + 50} ${y.toFixed(1)}`}
                  stroke={col}
                  strokeWidth={isHov || edgeRes.status === 'HumanVerified' ? 2.2 : 1.3}
                  strokeDasharray={edgeRes.status === 'Disputed' ? '5 3' : item.category === 'conflict' ? '4 3' : undefined}
                  opacity={hoveredKey ? (isHov ? 1 : 0.16) : 0.7}
                  onMouseEnter={() => setHoveredKey(item.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  onClick={() => openFromItem(item.ref, item.verifyKey)}
                />
              );
            })}

            {/* Right incoming axons */}
            {egoGraph.rightNodes.map(({ item, x, y }) => {
              const isHov = hoveredKey === item.key;
              const edgeRes = resolveItem(item);
              const col =
                edgeRes.status === 'HumanVerified'
                  ? 'var(--emerald)'
                  : edgeRes.status === 'Disputed'
                  ? 'var(--crimson)'
                  : catColor(item.category);
              const mx = (egoGraph.cx + x) / 2;
              const my = (egoGraph.cy + y) / 2 + 8;
              return (
                <path
                  key={`ax-${item.key}`}
                  className="neural-axon"
                  d={`M ${x - 50} ${y.toFixed(1)} Q ${mx.toFixed(1)} ${my.toFixed(1)} ${egoGraph.cx + 42} ${egoGraph.cy}`}
                  stroke={col}
                  strokeWidth={isHov || edgeRes.status === 'HumanVerified' ? 2.2 : 1.25}
                  strokeDasharray={
                    edgeRes.status === 'Disputed' ? '5 3' : item.category === 'ledger' ? '2 3' : item.category === 'conflict' ? '4 3' : undefined
                  }
                  opacity={hoveredKey ? (isHov ? 1 : 0.16) : 0.65}
                  onMouseEnter={() => setHoveredKey(item.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  onClick={() => openFromItem(item.ref, item.verifyKey)}
                />
              );
            })}

            {/* Center hub neuron */}
            <g>
              <rect
                x={egoGraph.cx - 46}
                y={egoGraph.cy - 18}
                width={92}
                height={36}
                rx={5}
                fill={centerKind === 'methodology' ? 'var(--accent-fill-navy)' : 'var(--accent-fill-teal)'}
              />
              <text
                x={egoGraph.cx}
                y={egoGraph.cy - 3}
                textAnchor="middle"
                fontSize={10}
                fontWeight={700}
                fontFamily="var(--font-mono)"
                fill={centerKind === 'methodology' ? 'var(--accent-ink-on-navy)' : 'var(--accent-ink-on-teal)'}
              >
                {centerPrefix}-{centerId}
              </text>
              <text
                x={egoGraph.cx}
                y={egoGraph.cy + 10}
                textAnchor="middle"
                fontSize={8.5}
                fill={centerKind === 'methodology' ? 'var(--accent-ink-on-navy)' : 'var(--accent-ink-on-teal)'}
                fillOpacity={0.9}
              >
                {shortText(centerTitle, 7)}
              </text>
            </g>

            {/* Satellite nodes */}
            {[...egoGraph.leftNodes, ...egoGraph.rightNodes].map(({ item, x, y }) => {
              const isHov = hoveredKey === item.key;
              const edgeRes = resolveItem(item);
              const isVer = edgeRes.status === 'HumanVerified';
              const isDisp = edgeRes.status === 'Disputed';
              const col = catColor(item.category);
              const boxW = 104;
              const boxH = 22;
              return (
                <g
                  key={`nd-${item.key}`}
                  className={`neural-node ${isHov ? 'active' : ''}`}
                  opacity={hoveredKey && !isHov ? 0.25 : 1}
                  onMouseEnter={() => setHoveredKey(item.key)}
                  onMouseLeave={() => setHoveredKey(null)}
                  onClick={() => openFromItem(item.ref, item.verifyKey)}
                >
                  <rect
                    className="neural-node-core"
                    x={x - boxW / 2}
                    y={y - boxH / 2}
                    width={boxW}
                    height={boxH}
                    rx={4}
                    fill="var(--bg-elev)"
                    stroke={isVer ? 'var(--emerald)' : isDisp ? 'var(--crimson)' : col}
                    strokeWidth={isHov || isVer || isDisp ? 1.8 : 1.1}
                    strokeDasharray={isDisp ? '4 2' : undefined}
                  />
                  <text
                    x={x}
                    y={y + 3.2}
                    textAnchor="middle"
                    fontSize={9}
                    fontWeight={600}
                    fill="var(--text)"
                  >
                    {isVer ? '✓ ' : isDisp ? '⚠ ' : ''}
                    {shortText(`${item.codeLabel} ${item.title.replace(item.codeLabel, '')}`, 9)}
                  </text>
                  <title>{`${item.codeLabel} ${item.title} (${item.meta}) — 点击在三段式抽屉中溯源`}</title>
                </g>
              );
            })}
          </svg>
        </div>
      )}

      {/* 结构化引用明细列表（含解析标题 + 人工复核 + 诚实留空） */}
      {visibleItems.length === 0 ? (
        <div style={{ padding: 12 }}>
          <div className="drawer-honest-empty">
            {catFilter === 'ALL'
              ? t(
                  '当前卡片暂无跨三库显式引用与反向引用（0 条外部连边，诚实留空）。',
                  'No explicit outgoing citations or backlinks recorded yet (0 edges — honest empty state).'
                )
              : t('当前关系分类下暂无关联引用（0 条，诚实留空）。', '0 citations under this relation category.')}
          </div>
        </div>
      ) : (
        <div style={{ maxHeight: 310, overflowY: 'auto' }}>
          {visibleItems.slice(0, 28).map((item) => {
            const resolved = resolveItem(item);
            const isVer = resolved.explicitStatus === 'HumanVerified';
            const isDisp = resolved.explicitStatus === 'Disputed';
            const inheritsStatus = !resolved.explicitStatus && resolved.inheritedStatus;
            return (
              <div
                key={item.key}
                className={`evidence-row ${hoveredKey === item.key ? 'highlighted' : ''}`}
                style={{ padding: '7px 12px', gap: 3 }}
                onMouseEnter={() => setHoveredKey(item.key)}
                onMouseLeave={() => setHoveredKey(null)}
              >
                <div className="evidence-row-top">
                  <button
                    type="button"
                    className="cockpit-inline-trigger"
                    style={{ fontSize: 12, color: 'var(--text)', textAlign: 'left', flex: 1, minWidth: 0 }}
                    onClick={() => openFromItem(item.ref, item.verifyKey)}
                    title={item.title}
                  >
                    <span className={`cockpit-dot ${catDot(item.category)}`} />
                    <span className="mono" style={{ color: catColor(item.category), fontSize: 11, flexShrink: 0 }}>
                      {item.codeLabel}
                    </span>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {item.title}
                    </span>
                  </button>
                  <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', flexShrink: 0 }}>
                    {item.direction === 'out' ? t('出链', 'Out') : t('反引', 'In')}
                  </span>
                </div>

                <div className="evidence-row-actions" style={{ justifyContent: 'space-between' }}>
                  <span style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                    {item.meta}
                    {inheritsStatus && (resolved.inheritedStatus === 'HumanVerified'
                      ? t(' · 承接实体已复核', ' · Inherited entity verification')
                      : t(' · 承接实体存疑', ' · Inherited entity dispute'))}
                  </span>
                  <div style={{ display: 'inline-flex', gap: 4 }}>
                    <button
                      type="button"
                      className={`evidence-mini-btn ${isVer ? 'verified' : ''}`}
                      onClick={() =>
                        setVerificationStatus(item.verifyKey, isVer ? 'CandidateIndexed' : 'HumanVerified')
                      }
                      title={t('标记该条引用依据已人工核验', 'Toggle human verification')}
                    >
                      <Check size={10} />
                      {isVer ? t('撤销复核', 'Unverify') : inheritsStatus ? t('单独标边复核', 'Verify edge') : t('复核', 'Verify')}
                    </button>
                    {!isDisp && (
                      <button
                        type="button"
                        className="evidence-mini-btn"
                        onClick={() => setVerificationStatus(item.verifyKey, 'Disputed')}
                      >
                        {inheritsStatus ? t('单独标边存疑', 'Dispute edge') : t('存疑', 'Dispute')}
                      </button>
                    )}
                    {isDisp && (
                      <button
                        type="button"
                        className="evidence-mini-btn disputed"
                        onClick={() => setVerificationStatus(item.verifyKey, 'CandidateIndexed')}
                      >
                        {t('撤销边存疑', 'Clear edge dispute')}
                      </button>
                    )}
                    <button
                      type="button"
                      className="evidence-mini-btn"
                      onClick={() => openFromItem(item.ref, item.verifyKey)}
                    >
                      {t('溯源', 'Trace')} <ArrowUpRight size={10} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
};
