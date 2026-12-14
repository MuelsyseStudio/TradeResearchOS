'use strict';

const path = require('node:path');
const { existsSync } = require('node:fs');
const { HLG_ROOT, resolveHlgDataDir } = require('./hlg-bridge.cjs');

function getDatabaseSync() {
  try {
    const mod = require('node:sqlite');
    return typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null;
  } catch {
    return null;
  }
}

function resolveHlgWorkspaceDbPath(options = {}) {
  if (typeof options.dbPath === 'string' && options.dbPath.trim()) {
    return path.resolve(options.dbPath.trim());
  }
  const effectiveDataDir = resolveHlgDataDir(options.dataDir, options.env, options.appDir);
  if (effectiveDataDir) {
    return path.join(effectiveDataDir, 'workspace.sqlite');
  }
  if (HLG_ROOT) {
    return path.join(HLG_ROOT, 'data', 'workspace.sqlite');
  }
  return '';
}

function missing(message) {
  return Object.assign(new Error(message), { statusCode: 404 });
}

// The text on either side of the mark also comes verbatim from the archived chunk.
function excerpt(chunk, quote, propId = '', stored = '', findNext) {
  let alignment;
  if (stored) {
    try { alignment = JSON.parse(stored); } catch {}
    if (alignment?.chunkHash && alignment.chunkHash !== require('node:crypto').createHash('sha256').update(chunk.raw_text).digest('hex')) return null;
  }
  const helper = path.join(__dirname, '..', 'hlg-core', 'src', 'evidence.cjs');
  let last = chunk;
  if (existsSync(helper)) {
    const { alignSourceQuote } = require(helper);
    const next = alignment?.nextChunkId ? findNext?.(alignment.nextChunkId) : null;
    const checked = alignSourceQuote(quote, chunk, next ? [chunk, next] : [chunk], alignment?.occurrence);
    if (!checked || (alignment?.nextChunkHash && checked.nextChunkHash !== alignment.nextChunkHash)) return null;
    if (checked.nextChunkId) last = next;
    alignment = checked;
  } else if (!alignment?.ranges?.length) {
      const start = chunk.raw_text.indexOf(quote);
      if (!quote || start < 0) return null;
      alignment = { method: 'exact', ranges: [{ start, end: start + quote.length, text: quote }] };
  }
  if (!alignment || !alignment.ranges.every(r => r.start >= 0 && r.end > r.start &&
    r.text === (r.chunkId && r.chunkId !== chunk.chunk_id ? last : chunk).raw_text.slice(r.start, r.end))) return null;
  const at = alignment.ranges[0].start;
  const end = alignment.ranges.at(-1).end;
  return {
    propId, chunkId: chunk.chunk_id, anchor: last !== chunk
      ? chunk.source_anchor + ' → ' + last.source_anchor : chunk.source_anchor || chunk.section_path || '',
    before: (at > 140 ? '…' : '') + chunk.raw_text.slice(Math.max(0, at - 140), at),
    quote: alignment.ranges.map(r => r.text).join(' … '),
    after: last.raw_text.slice(end, end + 160) + (end + 160 < last.raw_text.length ? '…' : ''),
    ...alignment,
  };
}

function evidenceFor(db, sourceId, edgeId) {
  const edge = db.prepare('SELECT * FROM hlg_edges WHERE source_id = ? AND edge_id = ?').get(sourceId, edgeId);
  if (!edge) throw missing('当前材料没有这条推理边。');
  let span = (edge.provenance_span || '').trim();
  let evidenceSource = sourceId;
  let donorTitle = '';
  if (edge.edge_origin.startsWith('transferred')) {
    const donorId = /^Transferred from verified donor edge (.+)$/.exec(span)?.[1];
    const donor = donorId && db.prepare(`SELECT e.source_id, e.provenance_span, s.title FROM hlg_edges e
      JOIN sources s ON s.source_id = e.source_id WHERE e.edge_id = ? AND s.domain_id = 'equity-research'`).get(donorId);
    if (!donor) return { passages: [], donorTitle };
    evidenceSource = donor.source_id;
    donorTitle = donor.title;
    span = donor.provenance_span.trim();
  }
  const passages = [];
  if (!span) return { passages, donorTitle };

  // A citation may contain several IDs, including chapter-scoped IDs that have the same local suffix.
  const tokens = new Set(span.split(/[\s,，;；、|/()（）\[\]【】{}]+/u).filter(Boolean));
  const props = db.prepare('SELECT * FROM propositions WHERE source_id = ? ORDER BY rowid').all(evidenceSource);
  const byShortId = new Map();
  for (const prop of props) {
    const short = prop.prop_id.split('::').at(-1);
    byShortId.set(short, (byShortId.get(short) || 0) + 1);
  }
  const getChunk = db.prepare('SELECT * FROM chunks WHERE source_id = ? AND chunk_id = ?');
  for (const prop of props) {
    const short = prop.prop_id.split('::').at(-1);
    const local = prop.prop_id.startsWith(evidenceSource + '::') ? prop.prop_id.slice(evidenceSource.length + 2) : prop.prop_id;
    if (!tokens.has(prop.prop_id) && !tokens.has(local) && !(byShortId.get(short) === 1 && tokens.has(short))) continue;
    const chunk = getChunk.get(evidenceSource, prop.chunk_id);
    const hit = chunk && excerpt(chunk, prop.evidence_span, local, prop.alignment_json, id => getChunk.get(evidenceSource, id));
    if (hit) passages.push(hit);
  }
  if (!passages.length && span.length >= 4) {
    const chunk = db.prepare('SELECT * FROM chunks WHERE source_id = ? AND instr(raw_text, ?) > 0 ORDER BY seq LIMIT 1').get(evidenceSource, span);
    const hit = chunk && excerpt(chunk, span);
    if (hit) passages.push(hit);
  }
  return { passages, donorTitle };
}

function readHlgGraph(sourceId, edgeId, options = {}) {
  const { graphHash } = options || {};
  const dbPath = resolveHlgWorkspaceDbPath(options);
  if (!dbPath || !existsSync(dbPath)) {
    if (!sourceId && !edgeId) return { sources: [] };
    throw missing('未找到这份材料的 HLG 数据库。');
  }
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) {
    throw Object.assign(new Error('当前 Node.js 版本不支持内置 node:sqlite（需 Node >= 22.13.0），无法读取深度拆解图谱数据库。'), { statusCode: 503 });
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('BEGIN');
    if (!sourceId && !edgeId) {
      return { sources: db.prepare(`SELECT source_id AS id, title FROM sources s
        WHERE domain_id = 'equity-research' AND EXISTS (SELECT 1 FROM hlg_nodes n WHERE n.source_id = s.source_id)
        ORDER BY updated_at DESC, source_id`).all() };
    }
    const source = db.prepare(`SELECT source_id AS id, title, COALESCE(json_extract(meta_json, '$.graph_hash'), '') AS graphHash
      FROM sources WHERE source_id = ? AND domain_id = 'equity-research'`).get(sourceId);
    if (!source) throw missing('未找到这份深度拆解材料。');
    const graphUpdated = Boolean(graphHash && graphHash !== source.graphHash);
    if (edgeId) {
      const ev = evidenceFor(db, sourceId, edgeId);
      return graphUpdated ? { ...ev, graphUpdated: true, requestedGraphHash: graphHash } : ev;
    }
    const nodes = db.prepare(`SELECT n.node_id AS id, n.level, n.label, n.description FROM hlg_nodes n
      WHERE (n.source_id = ? AND NOT COALESCE(json_extract(n.meta_json, '$._archived_ref'), 0)) OR n.node_id IN (SELECT from_node_id FROM hlg_edges WHERE source_id = ?
        UNION SELECT to_node_id FROM hlg_edges WHERE source_id = ?) ORDER BY n.level, n.node_id`).all(sourceId, sourceId, sourceId);
    const edges = db.prepare(`SELECT edge_id AS id, from_node_id AS "from", to_node_id AS "to", relation_type AS relation,
      mechanism, preconditions, invalidation_trigger AS invalidation, provenance_span AS citation,
      verification_status AS status FROM hlg_edges WHERE source_id = ? ORDER BY edge_id`).all(sourceId);
    return {
      source,
      nodes,
      edges,
      ...(graphUpdated ? { graphUpdated: true, requestedGraphHash: graphHash } : {}),
    };
  } finally {
    db.close();
  }
}

module.exports = { readHlgGraph, resolveHlgWorkspaceDbPath };
