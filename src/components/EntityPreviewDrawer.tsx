import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  Calendar,
  Check,
  ChevronRight,
  Flame,
  Lightbulb,
  Network,
  Target,
  X,
} from 'lucide-react';
import type {
  EntityRef,
  WorkspaceCardDetailResponse,
  WorkspaceData,
  WorkspaceHydratableKind,
} from '../types';
import { useI18n } from '../i18n';
import { CardLinkText } from './CardLinkText';
import { MarkdownBlock } from './MarkdownBlock';
import {
  canonicalizeEntityKey,
  canonicalizeEdgeKey,
  resolveEdgeVerification,
  setVerificationStatus,
  useCitationVerificationError,
  useVerificationMap,
} from '../utils/citationVerifyStore';
import { useResearchViewStyle } from '../utils/viewStyleStore';

interface EntityPreviewDrawerProps {
  entity: EntityRef | null;
  workspace: WorkspaceData;
  onClose: () => void;
  onJumpToMain: (ref: EntityRef) => void;
  onPreviewEntity: (ref: EntityRef) => void;
  onHydrateEntity?: (
    kind: WorkspaceHydratableKind | 'daily',
    id: string
  ) => Promise<WorkspaceCardDetailResponse | null> | void;
  contextEdgeKey?: string | null;
}

function refKey(r: EntityRef): string {
  return `${r.kind}:${r.id}`;
}

function shortRefTag(r: EntityRef): string {
  if (r.kind === 'methodology') return `M-${r.id}`;
  if (r.kind === 'cognition') return `C-${r.id}`;
  if (r.kind === 'conflict') return `CF-${r.id}`;
  if (r.kind === 'judgment') return r.id.startsWith('#') ? r.id : `研判 ${r.id}`;
  return r.id.replace(/^daily-/, '');
}

/**
 * 就地溯源侧滑抽屉（支持「经典预览」与「神经网溯源」一键切换）：
 * - 经典预览：简洁直读卡片全部字段，不打断主屏上下文；
 * - 神经网溯源：多跳面包屑历史栈 + 局部关联图谱 + 双侧支撑/冲突张力矩阵 + 人工复核闭环。
 */
export const EntityPreviewDrawer: React.FC<EntityPreviewDrawerProps> = ({
  entity: rawEntity,
  workspace,
  onClose,
  onJumpToMain,
  onPreviewEntity,
  onHydrateEntity,
  contextEdgeKey = null,
}) => {
  const entity = useMemo<EntityRef | null>(() => {
    if (!rawEntity) return null;
    if (rawEntity.kind === 'methodology') {
      return { ...rawEntity, id: String(rawEntity.id || '').trim().replace(/^M:/i, '') };
    }
    return rawEntity;
  }, [rawEntity]);
  const { t } = useI18n();
  const verifyMap = useVerificationMap();
  const verificationError = useCitationVerificationError();
  const [viewStyle, setViewStyle] = useResearchViewStyle();
  const [trail, setTrail] = useState<EntityRef[]>([]);
  const [showMiniSvg, setShowMiniSvg] = useState(true);
  const [hydratedRawMap, setHydratedRawMap] = useState<Record<string, string>>({});
  const [hydratedItemMap, setHydratedItemMap] = useState<Record<string, Record<string, any>>>({});

  useEffect(() => {
    if (!entity) return;
    const key = refKey(entity);
    let currentItem: Record<string, any> | undefined;
    let apiKind: 'methodology' | 'cognition' | 'conflict' | 'judgment' | 'dailyReview' | null = null;
    let targetId = entity.id;

    if (entity.kind === 'methodology') {
      const methId = String(entity.id || '').trim().replace(/^M:/i, '');
      currentItem = workspace.methodology.cards.find((c) => c.id === methId);
      apiKind = currentItem ? 'methodology' : null;
      targetId = methId;
    } else if (entity.kind === 'cognition') {
      currentItem = workspace.cognition.cards.find((c) => c.id === entity.id);
      apiKind = currentItem ? 'cognition' : null;
      targetId = entity.id;
    } else if (entity.kind === 'conflict') {
      currentItem = workspace.methodology.conflicts.find((c) => String(c.id) === entity.id);
      apiKind = currentItem ? 'conflict' : null;
      targetId = entity.id;
    } else if (entity.kind === 'judgment') {
      const j = workspace.ledger.judgments.find((x) => x.id === entity.id || x.recordKey === entity.id);
      currentItem = j;
      apiKind = j ? 'judgment' : null;
      targetId = j?.id || entity.id;
    } else if (entity.kind === 'daily') {
      const d = workspace.ledger.dailyReviews.find((x) => x.id === entity.id || `daily-${x.date}` === entity.id);
      currentItem = d;
      apiKind = d ? 'dailyReview' : null;
      targetId = d?.id || entity.id;
    }

    if (!apiKind || !currentItem) return;
    const needsHydration =
      Boolean(currentItem.detailOmitted) ||
      Boolean(currentItem.rawMarkdownOmitted) ||
      Boolean(currentItem.rawContentOmitted) ||
      ((apiKind === 'judgment' || apiKind === 'dailyReview') && !currentItem.rawMarkdown);

    if (!needsHydration) return;

    if (onHydrateEntity) {
      void onHydrateEntity(apiKind, targetId);
      return;
    }

    if (hydratedRawMap[key] || hydratedItemMap[key] || typeof fetch !== 'function') return;
    let alive = true;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 25_000);
    const wsRoot = String(workspace?.paths?.projectRoot || '').trim();
    const headers: Record<string, string> = {
      'X-SRW-Client': 'workbench',
      ...(wsRoot ? { 'X-SRW-Workspace': encodeURIComponent(wsRoot) } : {}),
    };
    fetch(`/api/workspace/card/${encodeURIComponent(apiKind)}/${encodeURIComponent(targetId)}`, {
      headers,
      signal: ctrl.signal,
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((res) => {
        if (!alive || !res) return;
        const md = res?.item?.rawMarkdown || res?.rawMarkdown || res?.rawContent || '';
        if (md) {
          setHydratedRawMap((prev) => ({ ...prev, [key]: md }));
        }
        if (res?.item && typeof res.item === 'object') {
          setHydratedItemMap((prev) => ({ ...prev, [key]: res.item }));
        }
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timer);
      });
    return () => {
      alive = false;
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [entity, workspace, onHydrateEntity, hydratedRawMap, hydratedItemMap]);

  useEffect(() => {
    if (!entity) {
      setTrail([]);
      return;
    }
    setTrail((prev) => {
      const k = refKey(entity);
      const existingIdx = prev.findIndex((p) => refKey(p) === k);
      if (existingIdx >= 0) return prev.slice(0, existingIdx + 1);
      return [...prev.slice(-7), entity];
    });
  }, [entity]);

  // Collect 1-hop outgoing & incoming links for the currently inspected entity
  const lineage = useMemo(() => {
    if (!entity) {
      return {
        out: [] as { ref: EntityRef; label: string; color: string; dashed?: boolean }[],
        inLinks: [] as { ref: EntityRef; label: string; color: string; dashed?: boolean }[],
        conflictRefs: [] as { ref: EntityRef; title: string; resolution: string }[],
      };
    }

    const methodById = new Map(workspace.methodology.cards.map((c) => [c.id, c]));
    const cogById = new Map(workspace.cognition.cards.map((c) => [c.id, c]));
    const conflictById = new Map(workspace.methodology.conflicts.map((cf) => [String(cf.id), cf]));

    const out: { ref: EntityRef; label: string; color: string; dashed?: boolean }[] = [];
    const inLinks: { ref: EntityRef; label: string; color: string; dashed?: boolean }[] = [];
    const conflictRefs: { ref: EntityRef; title: string; resolution: string }[] = [];

    if (entity.kind === 'methodology') {
      const card = methodById.get(entity.id);
      if (card) {
        for (const id of card.references.methodIds) {
          out.push({ ref: { kind: 'methodology', id }, label: `M-${id} ${methodById.get(id)?.title || ''}`, color: 'var(--navy)' });
        }
        for (const id of card.references.cognitionIds) {
          out.push({ ref: { kind: 'cognition', id }, label: `C-${id} ${cogById.get(id)?.title || ''}`, color: 'var(--teal)' });
        }
        for (const id of card.references.conflictIds) {
          const cf = conflictById.get(String(id));
          out.push({ ref: { kind: 'conflict', id: String(id) }, label: `CF-${id} ${cf?.title || ''}`, color: 'var(--crimson)', dashed: true });
          if (cf) conflictRefs.push({ ref: { kind: 'conflict', id: String(id) }, title: cf.title, resolution: cf.resolution });
        }
        for (const bl of workspace.backlinks.methodBacklinks[card.id] || []) {
          inLinks.push({
            ref: { kind: bl.type, id: bl.id },
            label: bl.label,
            color: bl.type === 'conflict' ? 'var(--crimson)' : bl.type === 'cognition' ? 'var(--teal)' : bl.type === 'methodology' ? 'var(--navy)' : 'var(--amber)',
            dashed: bl.type === 'conflict' || bl.type === 'daily',
          });
        }
      }
    } else if (entity.kind === 'cognition') {
      const card = cogById.get(entity.id);
      if (card) {
        for (const id of card.references.methodIds) {
          out.push({ ref: { kind: 'methodology', id }, label: `M-${id} ${methodById.get(id)?.title || ''}`, color: 'var(--navy)' });
        }
        for (const id of card.references.cognitionIds) {
          out.push({ ref: { kind: 'cognition', id }, label: `C-${id} ${cogById.get(id)?.title || ''}`, color: 'var(--teal)' });
        }
        for (const id of card.references.conflictIds) {
          const cf = conflictById.get(String(id));
          out.push({ ref: { kind: 'conflict', id: String(id) }, label: `CF-${id} ${cf?.title || ''}`, color: 'var(--crimson)', dashed: true });
          if (cf) conflictRefs.push({ ref: { kind: 'conflict', id: String(id) }, title: cf.title, resolution: cf.resolution });
        }
        for (const bl of workspace.backlinks.cognitionBacklinks[card.id] || []) {
          inLinks.push({
            ref: { kind: bl.type, id: bl.id },
            label: bl.label,
            color: bl.type === 'methodology' ? 'var(--navy)' : bl.type === 'conflict' ? 'var(--crimson)' : 'var(--amber)',
            dashed: bl.type === 'daily',
          });
        }
      }
    } else if (entity.kind === 'conflict') {
      const rawCf = conflictById.get(entity.id);
      const cf = rawCf && hydratedItemMap[refKey(entity)] ? { ...rawCf, ...hydratedItemMap[refKey(entity)] } : rawCf;
      if (cf) {
        const text = `${cf.sides || ''} ${cf.conflictPoint || ''} ${cf.resolution || ''}`;
        const mMatches = [...text.matchAll(/(?:方法论)?卡片\s*(\d{3})/g)].map((m) => m[1]);
        const cMatches = [...text.matchAll(/认知(?:卡片|条目)?\s*(\d{3})/g)].map((m) => m[1]);
        const uniqM = [...new Set([...(cf.relatedMethodIds || []), ...mMatches])];
        for (const id of uniqM) {
          out.push({ ref: { kind: 'methodology', id }, label: `M-${id} ${methodById.get(id)?.title || ''}`, color: 'var(--navy)' });
        }
        const uniqC = [...new Set([...(cf.relatedCognitionIds || []), ...cMatches])];
        for (const id of uniqC) {
          out.push({ ref: { kind: 'cognition', id }, label: `C-${id} ${cogById.get(id)?.title || ''}`, color: 'var(--teal)' });
        }
      }
    }

    return { out, inLinks, conflictRefs };
  }, [entity, workspace, hydratedItemMap]);

  if (!entity) return null;

  const currentVerifyKey = canonicalizeEntityKey(entity);
  const verifyRec = verifyMap[currentVerifyKey];
  const isVerified = verifyRec?.status === 'HumanVerified';
  const isDisputed = verifyRec?.status === 'Disputed';

  const activeEdgeKey = contextEdgeKey ? canonicalizeEdgeKey(contextEdgeKey) : '';
  const edgeResolved =
    activeEdgeKey && !activeEdgeKey.startsWith('entity:')
      ? resolveEdgeVerification(verifyMap, activeEdgeKey)
      : null;
  const edgeIsVerified = edgeResolved?.explicitStatus === 'HumanVerified';
  const edgeIsDisputed = edgeResolved?.explicitStatus === 'Disputed';
  const edgeInheritsStatus = !edgeResolved?.explicitStatus && edgeResolved?.inheritedStatus;

  let headerIcon = <BookOpen size={16} color="var(--navy)" />;
  let badgeText = '';
  let titleText = '';
  let stage1Summary: React.ReactNode = null;
  let stage3Body: React.ReactNode = <div className="drawer-honest-empty">{t('未找到对应条目。', 'Entity not found.')}</div>;

  const entityKey = refKey(entity);
  const fallbackItem = hydratedItemMap[entityKey];

  if (entity.kind === 'methodology') {
    const methId = String(entity.id || '').trim().replace(/^M:/i, '');
    const rawCard = workspace.methodology.cards.find((c) => c.id === methId);
    const card = rawCard && fallbackItem ? { ...rawCard, ...fallbackItem } : rawCard;
    badgeText = `M-${methId}`;
    if (!card) {
      titleText = t(`方法论卡片 M-${methId}（当前工作区未收录）`, `Methodology Card M-${methId} (Not in workspace)`);
      stage3Body = (
        <div className="drawer-honest-empty">
          {t(
            `当前工作区未收录卡片 M-${methId}，可在方法论库导入或新建`,
            `Card M-${methId} is not included in the current workspace; you can import or create it in the Methodology Library.`
          )}
        </div>
      );
    }
    if (card) {
      titleText = card.title;
      stage1Summary = (
        <div>
          <div className="cockpit-meta-strip" style={{ marginBottom: 8 }}>
            <span style={{ fontWeight: 600, color: 'var(--text)' }}>{card.system}</span>
            <span className="cockpit-meta-sep" aria-hidden="true" />
            <span className="mono num" style={{ color: 'var(--emerald)', fontWeight: 700 }}>
              {t('可信度', 'Score')} {card.credibilityScore ?? '-'}
            </span>
            <span className="cockpit-meta-sep" aria-hidden="true" />
            <span className="mono num">
              {card.reviewCount ?? card.reviewHistoryTotal ?? card.reviewLogs.length} {t('条复盘', 'reviews')}
            </span>
            {card.isArchived && <span className="cockpit-status cockpit-status-violet"><span className="cockpit-dot cockpit-dot-violet" />封存</span>}
            {card.isHighPaused && <span className="cockpit-status cockpit-status-amber"><span className="cockpit-dot cockpit-dot-amber" />高位暂停</span>}
            {card.isRevoked && <span className="cockpit-status cockpit-status-crimson"><span className="cockpit-dot cockpit-dot-crimson" />已撤销</span>}
          </div>
          <div style={{ fontSize: 13.5, lineHeight: 1.7, color: 'var(--text)' }}>
            <CardLinkText text={card.coreThesis} onOpenEntity={onPreviewEntity} />
          </div>
        </div>
      );
      stage3Body = (
        <div>
          {card.logicChain && (
            <div className="field-block">
              <div className="field-block-label">逻辑链条</div>
              <CardLinkText text={card.logicChain} onOpenEntity={onPreviewEntity} />
            </div>
          )}
          <div className="field-block">
            <div className="field-block-label">适用条件</div>
            <CardLinkText text={card.applicableConditions} onOpenEntity={onPreviewEntity} />
          </div>
          <div className="field-block field-block-danger">
            <div className="field-block-label">失效信号（可证伪判据）</div>
            <CardLinkText text={card.invalidationSignals} onOpenEntity={onPreviewEntity} />
          </div>
          <div className="field-block">
            <div className="field-block-label">历史案例与来源</div>
            <div style={{ marginBottom: 6 }}>
              <CardLinkText text={card.historicalCases} onOpenEntity={onPreviewEntity} />
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
              来源：<CardLinkText text={card.source} onOpenEntity={onPreviewEntity} />
            </div>
          </div>
        </div>
      );
    }
  } else if (entity.kind === 'cognition') {
    headerIcon = <Lightbulb size={16} color="var(--teal)" />;
    const rawCard = workspace.cognition.cards.find((c) => c.id === entity.id);
    const card = rawCard && fallbackItem ? { ...rawCard, ...fallbackItem } : rawCard;
    badgeText = `C-${entity.id}`;
    if (card) {
      titleText = card.title;
      stage1Summary = (
        <div>
          <div className="cockpit-meta-strip" style={{ marginBottom: 8 }}>
            <span className="mono" style={{ fontWeight: 700, color: card.primaryGrade === 'A' ? 'var(--emerald)' : card.primaryGrade === 'B' ? 'var(--navy)' : 'var(--amber)' }}>
              {t('证据等级', 'Grade')} {card.evidenceGrades.join('/')}
            </span>
            {card.ingestedDate && (
              <>
                <span className="cockpit-meta-sep" aria-hidden="true" />
                <span className="mono">{card.ingestedDate} {t('入库', 'Ingested')}</span>
              </>
            )}
            {card.isPartiallyFalsified && (
              <span className="cockpit-status cockpit-status-crimson">
                <span className="cockpit-dot cockpit-dot-crimson" />部分证伪
              </span>
            )}
          </div>
          <div style={{ fontSize: 13.5, lineHeight: 1.7, color: 'var(--text)' }}>
            <CardLinkText text={card.facts} onOpenEntity={onPreviewEntity} />
          </div>
        </div>
      );
      stage3Body = (
        <div>
          <div className="field-block field-block-analysis">
            <div className="field-block-label">产业含义（分析）</div>
            <CardLinkText text={card.industryImplications} onOpenEntity={onPreviewEntity} />
          </div>
          <div className="field-block field-block-mapping">
            <div className="field-block-label">A 股映射（分析，非事实）</div>
            <CardLinkText text={card.aShareMapping} onOpenEntity={onPreviewEntity} />
          </div>
          <div className="field-block field-block-danger">
            <div className="field-block-label">失效 / 更新条件</div>
            <CardLinkText text={card.invalidationConditions} onOpenEntity={onPreviewEntity} />
          </div>
          <div style={{ fontSize: 12, color: 'var(--text-muted)', paddingTop: 8 }}>
            来源：{card.source}
          </div>
        </div>
      );
    }
  } else if (entity.kind === 'conflict') {
    headerIcon = <Flame size={16} color="var(--crimson)" />;
    const rawCf = workspace.methodology.conflicts.find((c) => String(c.id) === entity.id);
    const cf = rawCf && fallbackItem ? { ...rawCf, ...fallbackItem } : rawCf;
    badgeText = `CF-${entity.id}`;
    if (cf) {
      titleText = cf.title;
      stage1Summary = (
        <div className="drawer-tension-note">
          <div style={{ fontWeight: 700, color: 'var(--crimson)', marginBottom: 4 }}>
            {t('核心冲突点（严禁简单多数决，需按下方判别变量使用）', 'Core Tension (Check Discriminator Below)')}
          </div>
          <CardLinkText text={cf.conflictPoint} onOpenEntity={onPreviewEntity} />
        </div>
      );
      stage3Body = (
        <div>
          <div className="field-block">
            <div className="field-block-label">冲突双方</div>
            <CardLinkText text={cf.sides} onOpenEntity={onPreviewEntity} />
          </div>
          <div className="field-block field-block-mapping">
            <div className="field-block-label">折中思路与判别变量</div>
            <CardLinkText text={cf.resolution} onOpenEntity={onPreviewEntity} />
          </div>
        </div>
      );
    }
  } else if (entity.kind === 'judgment') {
    headerIcon = <Target size={16} color="var(--amber)" />;
    const rawJudge = workspace.ledger.judgments.find((j) => j.id === entity.id || j.recordKey === entity.id);
    const judge = rawJudge && fallbackItem ? { ...rawJudge, ...fallbackItem } : rawJudge;
    badgeText = judge ? judge.recordKey : `研判 ${entity.id}`;
    if (judge) {
      titleText = judge.target;
      stage1Summary = (
        <div>
          <div className="cockpit-meta-strip" style={{ marginBottom: 8 }}>
            <span className="mono" style={{ fontWeight: 700, color: 'var(--amber)' }}>{judge.recordKey}</span>
            {judge.date && <span className="mono">{judge.date}</span>}
            {judge.score !== null && (
              <span className="mono num" style={{ fontWeight: 700, color: judge.score >= 6.5 ? 'var(--emerald)' : 'var(--amber)' }}>
                {judge.score} / 10
              </span>
            )}
          </div>
          {judge.conclusion && (
            <div style={{ fontSize: 13.5, lineHeight: 1.7, color: 'var(--text)' }}>
              <CardLinkText text={judge.conclusion} onOpenEntity={onPreviewEntity} />
            </div>
          )}
        </div>
      );
      stage3Body = (
        <div>
          {judge.hypotheses.length > 0 && (
            <div className="field-block">
              <div className="field-block-label">事前关键假设（{judge.hypotheses.length} 条）</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {judge.hypotheses.map((h) => (
                  <div key={h.id} style={{ fontSize: 12.5 }}>
                    <span className="mono" style={{ color: 'var(--amber)', fontWeight: 700, marginRight: 6 }}>{h.id}</span>
                    <CardLinkText text={h.content} onOpenEntity={onPreviewEntity} />
                  </div>
                ))}
              </div>
            </div>
          )}
          <div className="field-block">
            <div className="field-block-label">研判正文档案</div>
            <MarkdownBlock content={judge.rawMarkdown || hydratedRawMap[refKey(entity)] || ''} onOpenEntity={onPreviewEntity} />
          </div>
        </div>
      );
    }
  } else if (entity.kind === 'daily') {
    headerIcon = <Calendar size={16} color="var(--amber)" />;
    const rawDaily = workspace.ledger.dailyReviews.find((d) => d.id === entity.id || `daily-${d.date}` === entity.id);
    const daily = rawDaily && fallbackItem ? { ...rawDaily, ...fallbackItem } : rawDaily;
    badgeText = daily ? daily.date : entity.id;
    if (daily) {
      titleText = daily.title;
      stage1Summary = (
        <div className="cockpit-meta-strip">
          <span className="mono">{daily.date}</span>
          {daily.score !== null && (
            <>
              <span className="cockpit-meta-sep" aria-hidden="true" />
              <span className="mono num" style={{ color: 'var(--amber)', fontWeight: 700 }}>
                {t('大盘评分', 'Score')} {daily.score} / 10
              </span>
            </>
          )}
        </div>
      );
      stage3Body = (
        <div className="field-block">
          <div className="field-block-label">日度复盘全文</div>
          <MarkdownBlock content={daily.rawMarkdown || hydratedRawMap[refKey(entity)] || ''} onOpenEntity={onPreviewEntity} />
        </div>
      );
    }
  }

  // Build compact 1-hop SVG inside Stage 1 of the drawer
  const renderLocalSvg = () => {
    const outs = lineage.out.slice(0, 5);
    const ins = lineage.inLinks.slice(0, 5);
    if (outs.length === 0 && ins.length === 0) return null;
    const W = 520;
    const H = 166;
    const cx = W / 2;
    const cy = H / 2;

    const place = (arr: typeof outs, side: 'l' | 'r') =>
      arr.map((it, idx) => {
        const y = arr.length > 1 ? 22 + ((H - 44) / (arr.length - 1)) * idx : cy;
        const x = side === 'l' ? 84 : W - 84;
        return { ...it, x, y };
      });
    const L = place(outs, 'l');
    const R = place(ins, 'r');

    return (
      <div className="neural-svg-frame" style={{ padding: '4px 6px' }}>
        <svg className="neural-svg" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="关联知识关系图">
          {L.map((n, i) => {
            const nv = verifyMap[canonicalizeEntityKey(n.ref)];
            const v = nv?.status === 'HumanVerified';
            const d = nv?.status === 'Disputed';
            return (
            <path
              key={`dl-${i}`}
              className="neural-axon"
              d={`M ${cx - 48} ${cy} Q ${(cx + n.x) / 2} ${(cy + n.y) / 2 - 8} ${n.x + 68} ${n.y}`}
              stroke={v ? 'var(--emerald)' : d ? 'var(--crimson)' : n.color}
              strokeWidth={v ? 2 : 1.5}
              strokeDasharray={d ? '5 3' : n.dashed ? '4 3' : undefined}
              opacity={0.78}
              onClick={() => onPreviewEntity(n.ref)}
            />
          );
          })}
          {R.map((n, i) => {
            const nv = verifyMap[canonicalizeEntityKey(n.ref)];
            const v = nv?.status === 'HumanVerified';
            const d = nv?.status === 'Disputed';
            return (
            <path
              key={`dr-${i}`}
              className="neural-axon"
              d={`M ${n.x - 68} ${n.y} Q ${(cx + n.x) / 2} ${(cy + n.y) / 2 + 8} ${cx + 48} ${cy}`}
              stroke={v ? 'var(--emerald)' : d ? 'var(--crimson)' : n.color}
              strokeWidth={v ? 2 : 1.4}
              strokeDasharray={d ? '5 3' : n.dashed ? '2 3' : undefined}
              opacity={0.72}
              onClick={() => onPreviewEntity(n.ref)}
            />
          );
          })}
          <rect x={cx - 48} y={cy - 16} width={96} height={32} rx={4} fill="var(--accent-fill-navy)" />
          <text x={cx} y={cy + 4} textAnchor="middle" fontSize={10.5} fontWeight={700} fontFamily="var(--font-mono)" fill="var(--accent-ink-on-navy)">
            {badgeText}
          </text>
          {[...L, ...R].map((n, i) => {
            const nv = verifyMap[canonicalizeEntityKey(n.ref)];
            const v = nv?.status === 'HumanVerified';
            const d = nv?.status === 'Disputed';
            return (
            <g key={`dn-${i}`} className="neural-node" onClick={() => onPreviewEntity(n.ref)}>
              <rect
                x={n.x - 68}
                y={n.y - 11}
                width={136}
                height={22}
                rx={4}
                fill="var(--bg-elev)"
                stroke={v ? 'var(--emerald)' : d ? 'var(--crimson)' : n.color}
                strokeWidth={v || d ? 1.8 : 1.1}
                strokeDasharray={d ? '4 2' : undefined}
              />
              <text x={n.x} y={n.y + 3.5} textAnchor="middle" fontSize={9.5} fontWeight={600} fill="var(--text)">
                {v ? '✓ ' : d ? '⚠ ' : ''}
                {n.label.length > 14 ? `${n.label.slice(0, 13)}…` : n.label}
              </text>
              <title>{`${n.label} — 点击在抽屉内继续钻取`}</title>
            </g>
          );
          })}
        </svg>
      </div>
    );
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="drawer-panel"
        style={{ width: viewStyle === 'neural' ? 'min(660px, 94vw)' : 'min(580px, 92vw)' }}
        onClick={(e) => e.stopPropagation()}
      >
        {verificationError && <div role="alert">{verificationError}</div>}
        <div className="modal-header" style={{ padding: '12px 18px' }}>
          <div style={{ minWidth: 0, flex: 1 }}>
            <div className="cockpit-meta-strip" style={{ marginBottom: 4 }}>
              {headerIcon}
              <span className="mono" style={{ fontWeight: 700, color: 'var(--text)' }}>{badgeText}</span>
              {viewStyle === 'neural' && (
                <>
                  <span className="cockpit-meta-sep" aria-hidden="true" />
                  <span
                    className="mono"
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: isVerified ? 'var(--emerald)' : isDisputed ? 'var(--crimson)' : 'var(--text-muted)',
                    }}
                  >
                    {isVerified ? t('✓ 人工已复核', '✓ Verified') : isDisputed ? t('⚠ 存疑待核', '⚠ Disputed') : t('关联溯源', 'Trace View')}
                  </span>
                </>
              )}
            </div>
            <div style={{ fontWeight: 700, fontSize: 15, color: 'var(--text)', lineHeight: 1.35 }}>
              {titleText || t('未找到条目', 'Not Found')}
            </div>
          </div>

          <div style={{ display: 'flex', gap: 5, flexShrink: 0, alignItems: 'center' }}>
            <div className="neural-mini-toggle" role="group" aria-label={t('预览模式切换', 'Preview mode')}>
              <button
                type="button"
                className={viewStyle === 'classic' ? 'active' : ''}
                onClick={() => setViewStyle('classic')}
              >
                {t('经典', 'Classic')}
              </button>
              <button
                type="button"
                className={viewStyle === 'neural' ? 'active' : ''}
                onClick={() => setViewStyle('neural')}
              >
                {t('神经网', 'Neural')}
              </button>
            </div>
            {viewStyle === 'neural' && (
              <button
                type="button"
                className={`evidence-mini-btn ${isVerified ? 'verified' : ''}`}
                onClick={() => setVerificationStatus(currentVerifyKey, isVerified ? 'CandidateIndexed' : 'HumanVerified')}
              >
                <Check size={11} /> {isVerified ? t('已复核', 'Verified') : t('复核', 'Verify')}
              </button>
            )}
            {viewStyle === 'neural' && activeEdgeKey && (
              <button
                type="button"
                className={`evidence-mini-btn ${edgeIsVerified ? 'verified' : ''}`}
                title={t('切换该条引用边的人工复核状态', 'Toggle edge verification')}
                onClick={() =>
                  setVerificationStatus(
                    activeEdgeKey,
                    edgeIsVerified ? 'CandidateIndexed' : 'HumanVerified'
                  )
                }
              >
                <Network size={11} /> {edgeIsVerified ? t('撤销边复核', 'Unverify edge') : edgeInheritsStatus ? t('单独标边复核', 'Verify edge') : t('复核边', 'Verify edge')}
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                onJumpToMain(entity);
                onClose();
              }}
            >
              {t('主屏打开', 'Open')} <ArrowUpRight size={12} />
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} aria-label="关闭">
              <X size={15} />
            </button>
          </div>
        </div>

        {/* 多跳面包屑溯源轨迹 */}
        {trail.length > 1 && (
          <div className="drawer-trail">
            <button
              type="button"
              className="drawer-trail-btn"
              onClick={() => {
                const prev = trail[trail.length - 2];
                if (prev) onPreviewEntity(prev);
              }}
            >
              <ArrowLeft size={11} /> {t('返回上一跳', 'Back')}
            </button>
            <span className="cockpit-meta-sep" aria-hidden="true" />
            {trail.map((step, idx) => (
              <React.Fragment key={refKey(step)}>
                {idx > 0 && <ChevronRight size={11} />}
                <button
                  type="button"
                  className="drawer-trail-btn mono"
                  style={idx === trail.length - 1 ? { color: 'var(--navy)', fontWeight: 700 } : undefined}
                  onClick={() => onPreviewEntity(step)}
                >
                  {shortRefTag(step)}
                </button>
              </React.Fragment>
            ))}
          </div>
        )}

        <div className="modal-body" style={{ padding: '14px 20px' }}>
          {viewStyle === 'classic' ? (
            <div>
              {stage1Summary && <div style={{ marginBottom: 12 }}>{stage1Summary}</div>}
              {stage3Body}
            </div>
          ) : (
            <>
              {/* 第一段：核心论断与局部关联子图 */}
              <section className="drawer-stage">
                <div className="drawer-stage-head">
                  <h4 className="drawer-stage-title">
                    <span className="cockpit-dot cockpit-dot-navy" />
                    {t('核心论断与关联图谱', 'Core Thesis & Local Graph')}
                  </h4>
                  {(lineage.out.length > 0 || lineage.inLinks.length > 0) && (
                    <button type="button" className="cockpit-link-btn" style={{ fontSize: 11 }} onClick={() => setShowMiniSvg((v) => !v)}>
                      <Network size={11} />
                      {showMiniSvg ? t('收起子图', 'Hide Graph') : t('展开关联子图', 'Show Graph')}
                    </button>
                  )}
                </div>
                {stage1Summary}
                {showMiniSvg && renderLocalSvg()}
              </section>

              {/* 第二段：关联依据与冲突张力 */}
              {(entity.kind === 'methodology' || entity.kind === 'cognition') && (
                <section className="drawer-stage">
                  <div className="drawer-stage-head">
                    <h4 className="drawer-stage-title">
                      <span className="cockpit-dot cockpit-dot-teal" />
                      {t('关联依据与冲突张力', 'Citations & Conflict Tension')}
                    </h4>
                    <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
                      {t(`引用 ${lineage.out.length} / 反引 ${lineage.inLinks.length}`, `Out ${lineage.out.length} / In ${lineage.inLinks.length}`)}
                    </span>
                  </div>

                  {lineage.conflictRefs.length > 0 && (
                    <div className="drawer-tension-note">
                      <div style={{ fontWeight: 700, color: 'var(--crimson)', display: 'flex', alignItems: 'center', gap: 5, marginBottom: 4 }}>
                        <AlertTriangle size={12} />
                        {t('冲突张力提醒（按判别变量使用）', 'Conflict Tension Alert')}
                      </div>
                      {lineage.conflictRefs.map((cf) => (
                        <div key={cf.ref.id} style={{ marginTop: 3 }}>
                          <button
                            type="button"
                            className="cockpit-inline-trigger"
                            style={{ color: 'var(--crimson)', fontSize: 12 }}
                            onClick={() => onPreviewEntity(cf.ref)}
                          >
                            CF-{cf.ref.id} {cf.title} ↗
                          </button>
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="cockpit-split-2">
                    <div className="cockpit-pane" style={{ padding: '8px 12px' }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                        {t(`显式引用依据 (${lineage.out.length})`, `Outgoing Refs (${lineage.out.length})`)}
                      </div>
                      {lineage.out.length === 0 ? (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {t('暂无显式引用', 'None')}
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {lineage.out.slice(0, 8).map((x, i) => (
                            <button
                              key={i}
                              type="button"
                              className="cockpit-inline-trigger"
                              style={{ fontSize: 11.5, color: x.color, justifyContent: 'flex-start' }}
                              onClick={() => onPreviewEntity(x.ref)}
                            >
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>

                    <div className="cockpit-pane" style={{ padding: '8px 12px' }}>
                      <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 6 }}>
                        {t(`反向复盘与引用 (${lineage.inLinks.length})`, `Backlinks & Reviews (${lineage.inLinks.length})`)}
                      </div>
                      {lineage.inLinks.length === 0 ? (
                        <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                          {t('暂无反向引用', 'None')}
                        </div>
                      ) : (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {lineage.inLinks.slice(0, 8).map((x, i) => (
                            <button
                              key={i}
                              type="button"
                              className="cockpit-inline-trigger"
                              style={{ fontSize: 11.5, color: x.color, justifyContent: 'flex-start' }}
                              onClick={() => onPreviewEntity(x.ref)}
                            >
                              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{x.label}</span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                </section>
              )}

              {/* 第三段：完整卡片内容与核验 */}
              <section className="drawer-stage">
                <div className="drawer-stage-head">
                  <h4 className="drawer-stage-title">
                    <span className="cockpit-dot cockpit-dot-amber" />
                    {t('完整卡片内容', 'Full Card Details')}
                  </h4>
                  <div style={{ display: 'inline-flex', gap: 6, flexWrap: 'wrap' }}>
                    <button
                      type="button"
                      className={`evidence-mini-btn ${isDisputed ? 'disputed' : ''}`}
                      onClick={() => setVerificationStatus(currentVerifyKey, isDisputed ? 'CandidateIndexed' : 'Disputed')}
                    >
                      {isDisputed ? t('撤销存疑', 'Clear Dispute') : t('标为存疑', 'Mark Disputed')}
                    </button>
                    {activeEdgeKey && (
                      <button
                        type="button"
                        className={`evidence-mini-btn ${edgeIsDisputed ? 'disputed' : ''}`}
                        onClick={() =>
                          setVerificationStatus(activeEdgeKey, edgeIsDisputed ? 'CandidateIndexed' : 'Disputed')
                        }
                      >
                        {edgeIsDisputed ? t('撤销边存疑', 'Clear edge dispute') : edgeInheritsStatus ? t('单独标边存疑', 'Dispute edge') : t('边标存疑', 'Dispute edge')}
                      </button>
                    )}
                    {activeEdgeKey && (
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--text-muted)', alignSelf: 'center' }}>
                        {edgeInheritsStatus
                          ? edgeResolved?.inheritedStatus === 'HumanVerified'
                            ? t('承接实体已复核', 'Inherited entity verification')
                            : t('承接实体存疑', 'Inherited entity dispute')
                          : t(`边键 ${activeEdgeKey}`, `Edge ${activeEdgeKey}`)}
                      </span>
                    )}
                  </div>
                </div>
                {stage3Body}
              </section>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
