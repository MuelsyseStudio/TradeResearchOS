import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { ArrowRight, GitBranch } from 'lucide-react';
import { api } from '../api';
import type { HlgEdge, HlgGraph, HlgNode } from '../types/hlgGraph';
import '../styles/hlg-result.css';

const levels = ['L1', 'L2', 'L3'] as const;
const levelNames = ['投资主题', '框架与机制', '实证与触发条件'];
const relations: Record<string, string> = {
  ABSTRACTS: '归纳', IMPLEMENTS: '体现', ENABLES: '促成', INTERACTS_WITH: '相互作用',
  EVOLVES_INTO: '演化为', CONTRADICTS: '冲突', SUPERSEDES: '替代',
};
const statuses: Record<string, string> = {
  verified: '已核验', flagged: '待复核', pending: '待核验', rejected: '已驳回',
};

function useRead<T>(load: (signal: AbortSignal) => Promise<T>) {
  const [value, setValue] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setValue(null);
    setError('');
    load(controller.signal).then(data => {
      if (!controller.signal.aborted) setValue(data);
    }).catch(err => {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '读取失败');
    });
    return () => controller.abort();
  }, [load, attempt]);
  return { value, error, retry: () => setAttempt(n => n + 1) };
}

function ReadState({ message, error, retry }: { message: string; error: string; retry: () => void }) {
  return <div className="hlg-read-state" role="status">{error || message}
    {error && <button className="btn btn-sm" type="button" onClick={retry}>重试</button>}
  </div>;
}

function PastSources() {
  const request = useRead(api.getHlgGraphSources);
  const [sourceId, select] = useState('');
  if (!request.value) return <ReadState message="正在读取已有材料…" {...request} />;
  if (!request.value.sources.length) return <p>还没有保存的分层图。</p>;
  return <>
    <label className="hlg-source-picker">材料
      <select className="input" value={sourceId} onChange={e => select(e.target.value)}>
        <option value="">选择已拆解的材料</option>
        {request.value.sources.map(s => <option value={s.id} key={s.id}>{s.title}</option>)}
      </select>
    </label>
    {sourceId && <HlgResultGraph key={sourceId} sourceId={sourceId} />}
  </>;
}

export function HlgGraphHistory() {
  const [open, setOpen] = useState(false);
  return <details className="hlg-history" onToggle={e => setOpen(e.currentTarget.open)}>
    <summary>查看已保存的深度拆解图</summary>
    {open && <PastSources />}
  </details>;
}

function OriginalPassages({ sourceId, graphHash, edge }: { sourceId: string; graphHash: string; edge: HlgEdge }) {
  const load = useCallback((signal: AbortSignal) => api.getHlgEdgeEvidence(sourceId, edge.id, graphHash, signal), [sourceId, edge.id, graphHash]);
  const request = useRead(load);
  if (!request.value) return <ReadState message="正在定位原文…" {...request} />;
  const { passages, donorTitle } = request.value;
  return <div className="hlg-evidence">
    {donorTitle && <p>迁移依据来自《{donorTitle}》</p>}
    {!passages.length && <p>尚未定位到可核对的原文摘录。</p>}
    {passages.map((p, i) => <figure key={p.chunkId + ':' + i}>
      <figcaption>{[p.propId, p.anchor || p.chunkId].filter(Boolean).join(' · ')}</figcaption>
      <blockquote><mark>{p.quote}</mark></blockquote>
      {(p.before || p.after) && <details className="hlg-context">
        <summary>查看前后文</summary>
        <blockquote>{p.before}<strong>{p.quote}</strong>{p.after}</blockquote>
      </details>}
    </figure>)}
  </div>;
}

interface Point { x: number; y: number }
function LayerDiagram({ graph, selected, onPick }: { graph: HlgGraph; selected?: HlgEdge; onPick: (id: string) => void }) {
  const marker = useId().replace(/[^a-z0-9_-]/gi, '');
  const layout = useMemo(() => {
    const columns = levels.map(level => graph.nodes.filter(node => node.level === level));
    const rows = Math.max(1, ...columns.map(col => col.length));
    const positions = new Map<string, Point>();
    columns.forEach((col, lane) => col.forEach((node, i) => positions.set(node.id, {
      x: 109 + lane * 287, y: 26 + (i + 0.5) * rows * 47 / col.length,
    })));
    return { positions, height: 34 + rows * 47 };
  }, [graph.nodes]);
  const nodes = useMemo(() => new Map(graph.nodes.map(n => [n.id, n])), [graph.nodes]);
  const routes = useMemo(() => {
    const between = new Map<string, number>();
    return graph.edges.map(edge => {
      const a = layout.positions.get(edge.from), b = layout.positions.get(edge.to);
      if (!a || !b) return null;
      const group = [edge.from, edge.to].sort().join('|');
      const index = between.get(group) || 0;
      between.set(group, index + 1);
      let path: string;
      if (a.x === b.x) {
        const side = a.x > 500 ? -1 : 1;
        const start = a.x + side * 80, bend = start + side * (34 + 8 * index);
        path = `M ${start} ${a.y} C ${bend} ${a.y}, ${bend} ${b.y}, ${start} ${b.y}`;
      } else {
        const direction = Math.sign(b.x - a.x);
        const start = a.x + direction * 80, end = b.x - direction * 80;
        const middle = (start + end) / 2;
        const offset = index ? Math.ceil(index / 2) * (index % 2 ? 18 : -18) : 0;
        path = `M ${start} ${a.y} C ${middle} ${a.y + offset}, ${middle} ${b.y + offset}, ${end} ${b.y}`;
      }
      return { edge, path };
    });
  }, [graph.edges, layout]);
  // Paint the active edge last so it stays legible at crossings.
  const ordered = [...routes.filter(r => r?.edge.id !== selected?.id), ...routes.filter(r => r?.edge.id === selected?.id)];
  return <div className="hlg-plot" aria-label="可滚动的三层关系图">
    <svg width="792" height={layout.height} viewBox={`0 0 792 ${layout.height}`} aria-label="分层逻辑图">
      <defs>{['normal', 'active'].map(state => <marker id={marker + state} key={state} viewBox="0 0 8 8" refX="7" refY="4"
        markerWidth="8" markerHeight="8" orient="auto" markerUnits="userSpaceOnUse">
        <path d="M0,0 L8,4 L0,8 z" className={'hlg-arrow-' + state} /></marker>)}</defs>
      {levels.map((level, i) => <text className="hlg-lane" x={109 + 287 * i} y="18" textAnchor="middle" key={level}>{level} · {levelNames[i]}</text>)}
      {ordered.map(route => {
        if (!route) return null;
        const { edge, path } = route;
        const active = edge.id === selected?.id;
        const label = (nodes.get(edge.from)?.label || edge.from) + ' → ' + (nodes.get(edge.to)?.label || edge.to) + ' · ' + (relations[edge.relation] || edge.relation);
        return <g key={edge.id} className={'hlg-link' + (active ? ' active' : '')} role="button" tabIndex={0}
          aria-label={label} aria-pressed={active} data-edge-id={edge.id} onClick={() => onPick(edge.id)}
          onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onPick(edge.id); } }}>
          <title>{label}</title>
          <path className="hlg-hit" d={path} />
          <path className="hlg-line" d={path} markerEnd={`url(#${marker}${active ? 'active' : 'normal'})`} />
        </g>;
      })}
      {graph.nodes.map(node => {
        const p = layout.positions.get(node.id)!;
        const active = node.id === selected?.from || node.id === selected?.to;
        const chars = Array.from(node.label);
        return <g className={'hlg-node' + (active ? ' active' : '')} key={node.id} transform={`translate(${p.x} ${p.y})`}>
          <title>{node.label}{node.description && ' · ' + node.description}</title>
          <rect x="-80" y="-15" width="160" height="30" rx="5" />
          <text textAnchor="middle" y="4">{chars.length > 12 ? chars.slice(0, 11).join('') + '…' : node.label}</text>
        </g>;
      })}
    </svg>
  </div>;
}

function EdgeDetail({ edge, nodes, source }: { edge: HlgEdge; nodes: Map<string, HlgNode>; source: HlgGraph['source'] }) {
  return <article className="hlg-detail" aria-label="所选边明细">
    <div className="hlg-detail-top"><strong>{relations[edge.relation] || edge.relation}</strong>
      <small>{edge.relation}</small><span className={'hlg-status ' + edge.status}>{statuses[edge.status] || edge.status}</span></div>
    <div className="hlg-endpoints">{[edge.from, edge.to].map((id, i) => {
      const n = nodes.get(id);
      return <div key={i}><small>{i === 0 ? '起点' : '终点'} · {n?.level}</small>
        <strong>{n?.label || id}</strong>{n?.description && <p>{n.description}</p>}</div>;
    })}</div>
    <dl>{[['为什么成立', edge.mechanism], ['成立前提', edge.preconditions], ['何时失效', edge.invalidation]].map(([label, value]) =>
      <div key={label}><dt>{label}</dt><dd>{value || '未记录'}</dd></div>)}</dl>
    <h5>对应原文</h5>
    {edge.citation && <div className="hlg-citation">边上记录的出处 · {edge.citation}</div>}
    <OriginalPassages key={edge.id} sourceId={source.id} graphHash={source.graphHash} edge={edge} />
  </article>;
}

export function HlgResultGraph({ sourceId, graphHash = '' }: { sourceId: string; graphHash?: string }) {
  const load = useCallback((signal: AbortSignal) => api.getHlgGraph(sourceId, graphHash, signal), [sourceId, graphHash]);
  const request = useRead(load);
  const graph = request.value;
  const [selectedId, select] = useState('');
  const detail = useRef<HTMLDivElement>(null);
  const nodes = useMemo(() => new Map(graph?.nodes.map(n => [n.id, n])), [graph]);
  const selected = graph?.edges.find(e => e.id === selectedId) || graph?.edges[0];
  const pick = (id: string, fromDiagram = false) => {
    select(id);
    if (fromDiagram || (detail.current?.closest('section')?.clientWidth || 0) < 620) {
      detail.current?.scrollIntoView({ block: 'start' });
    }
  };
  const graphUpdated = Boolean((graph as (HlgGraph & { graphUpdated?: boolean }) | null)?.graphUpdated);
  return <section className="hlg-inspector" aria-label="分层图与推理边">
    <header><GitBranch size={17} /><h4>分层图与推理边</h4></header>
    {!graph ? <ReadState message="正在读取图谱…" {...request} /> : <>
      {graphUpdated && (
        <div className="hlg-graph-hint" role="status" style={{ color: 'var(--amber)' }}>
          该材料已重新拆解，当前展示最新版本。
        </div>
      )}
      <p className="hlg-caption">{graph.source.title} · {graph.nodes.length} 个节点 · {graph.edges.length} 条边</p>
      {!!graph.nodes.length && <>
        <div className="hlg-graph-hint">点选连线或下方列表查看依据。图内可滚动。</div>
        <LayerDiagram graph={graph} selected={selected} onPick={id => pick(id, true)} />
      </>}
      {selected ? <div className="hlg-review">
        <div className="hlg-index" aria-label="推理边列表">
          {graph.edges.map(edge => <button key={edge.id} type="button" data-edge-id={edge.id}
            aria-pressed={edge.id === selected.id} onClick={() => pick(edge.id)}>
            <span>{nodes.get(edge.from)?.label || edge.from} <ArrowRight size={12} /> {nodes.get(edge.to)?.label || edge.to}</span>
            <small>{relations[edge.relation] || edge.relation} · {statuses[edge.status] || edge.status}</small>
          </button>)}
        </div>
        <div ref={detail}><EdgeDetail edge={selected} nodes={nodes} source={graph.source} /></div>
      </div> : <p>本次深度拆解没有可查看的推理边。</p>}
    </>}
  </section>;
}
