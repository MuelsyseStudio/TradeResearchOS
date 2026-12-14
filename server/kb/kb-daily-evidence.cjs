'use strict';
const {randomUUID} = require('node:crypto');
const {isUsableCard,cardKnownAt,cardKnowledgeTimes} = require('./kb-replay.cjs');
const {hash} = require('./kb-evidence.cjs');
const {parseIntelCutoff,visibleByCutoff} = require('../phase3-intel-bridge.cjs');
const contexts = new Map();
const keyOf = (workspace,packet,mode) => hash(JSON.stringify([workspace.paths?.projectRoot, packet,
  mode.asOfDate || null, mode.reviewMode || '', Boolean(mode.replayActive)]));

function registerDailyEvidence(workspace, packet, mode, manifest, catalystSummary) {
  const now = Date.now();
  for (const [id,item] of contexts) if (item.expires < now) contexts.delete(id);
  if (contexts.size >= 128) contexts.delete(contexts.keys().next().value);
  const id = randomUUID();
  contexts.set(id, { key:keyOf(workspace,packet,mode), expires:now + 4 * 3600 * 1000,
    entries:structuredClone(manifest), catalysts:catalystReceipts(catalystSummary) });
  return id;
}

function resolveDailyEvidence(workspace,packet,mode,id) {
  const found = contexts.get(id);
  if (!found || found.expires < Date.now() || found.key !== keyOf(workspace,packet,mode)) return null;
  return found;
}

const normalize = s => String(s || '').normalize('NFKC').toLowerCase().replace(/[\s·\-_()（）【】\[\]]+/g,'');
const topicMatches = (theme,text) => {
  const hay = normalize(text);
  return String(theme).split(/[、/＋+，,]/).map(normalize).some(term =>
    term.length >= 2 && !['产业','赛道','行业','概念','板块','龙头','公司'].includes(term) &&
      (/^[a-z\d]+$/.test(term) ? new RegExp('(?:^|[^a-z0-9])'+term+'(?:$|[^a-z0-9])','i').test(text) : hay.includes(term)));
};
const sid = raw => String(raw || '').trim().toUpperCase().replace(/^S0*(\d+)$/, (_,n) => 'S'+n.padStart(2,'0'));

// An ID in topThemes only proves that a topic was sent. A source citation
// requires a matching excerpt, origin and time in the actual prompt payload.
function excerptOf(item) {
  const value = [item.summary, item.content, item.excerpt, item.snippet]
    .find(x => typeof x === 'string' && x.trim());
  const text = value?.trim() || '';
  return text === String(item.title || '').trim() ? '' : text;
}
function receipt(item) {
  return hash(JSON.stringify([item.title, item.sourceName, item.channel, item.url,
    item.publishedAt, item.availableAt, item.knownFrom, item.recordedAt, item.updatedAt, excerptOf(item)]));
}
function catalystReceipts(summary) {
  const receipts = new Map();
  if (!Array.isArray(summary?.items)) return receipts;
  for (const item of summary.items) {
    if (!item || typeof item !== 'object') continue;
    const id = sid(item.sourceId || item.id || item.evidenceId);
    if (!id) continue;
    const value = excerptOf(item) ? receipt(item) : null;
    receipts.set(id,receipts.has(id) && receipts.get(id) !== value ? null : value);
  }
  return receipts;
}

function cognitionRevision(card) {
  return card.v2Meta?.fileSha256 || hash(JSON.stringify([card.id,card.title,card.facts,
    card.aShareMapping,cardKnowledgeTimes(card)]));
}

function evidenceResolver(cards, pool, day, options) {
  const delivered = options.deliveredEvidence;
  const cutoff = parseIntelCutoff(options.asOfDate || day);
  const catalog = new Map();
  const ambiguous = new Set();
  const add = (sourceId, data) => {
    if (!sourceId || !data.summary || ambiguous.has(sourceId)) return;
    const existing = catalog.get(sourceId);
    const textHash = hash(data.summary);
    if (existing && (existing.textHash !== textHash || existing.label !== data.label ||
        existing.availableAt !== data.availableAt || existing.revision !== data.revision)) {
      ambiguous.add(sourceId);
      catalog.delete(sourceId);
      return;
    }
    catalog.set(sourceId, { ...data, sourceId, textHash, excerpt:data.summary,
      citationId:hash([sourceId,data.revision,data.spanId,textHash].join('|')) });
  };
  for (const c of cards) {
    if (!c || !/^(?:C:)?\d{1,3}$/.test(String(c.id || '')) || !Number(String(c.id).replace(/^C:/,''))) continue;
    const id = 'C:' + String(c.id || '').replace(/^C:/,'').padStart(3,'0');
    if (!isUsableCard(c,day) || !cardKnownAt(c,cutoff)) continue;
    const entries = delivered?.entries.filter(e => e.support && e.id === id &&
      e.revision === cognitionRevision(c)) || [];
    if (delivered && !entries.length) continue;
    const quote = entries.length ? entries.map(e => e.quote).join('\n') :
      String(c.facts || '').trim();
    if (!quote) continue;
    const availableAt = cardKnowledgeTimes(c).sort((a,b) =>
      Number(parseIntelCutoff(b).instant - parseIntelCutoff(a).instant))[0] || null;
    add(id,{kind:'cognition',label:'认知卡 ' + id + '｜' + c.title, availableAt,
      summary:quote,revision:cognitionRevision(c),
      spanId:entries.map(e=>e.spanId).join('/') || 'facts:' + hash(quote),
      sourcePath:entries.map(e=>e.section + (e.line ? ' L'+e.line : '')).join(' / ')});
  }
  for (const item of pool?.items || []) {
    if (!item) continue;
    const id = sid(item.sourceId || item.id || item.evidenceId);
    if (!id || /^C:|^M:|^KLINE-1M$/.test(id)) continue;
    const availableAt = item.availableAt || item.publishedAt;
    if (!availableAt || !visibleByCutoff(cutoff,availableAt,item.publishedAt,item.knownFrom,item.recordedAt,item.updatedAt)) continue;
    const summary = excerptOf(item);
    if (!summary || (delivered && delivered.catalysts?.get(id) !== receipt(item))) continue;
    const revision = hash(JSON.stringify(item));
    add(id,{ kind:item.channel === 'zsxq_archive' ? 'zsxq' : 'announcement', label:item.title || item.sourceName || id,
      sourcePath:item.url || '', availableAt, summary, revision, spanId:'item:' + revision });
  }
  function eligible(raw, theme, cognition) {
    const key = sid(raw);
    const match = cognition ? key.match(/^(?:C:)?(\d{1,3})$/) : null;
    const id = match ? 'C:' + match[1].padStart(3,'0') : key;
    const row = catalog.get(id);
    if (!row || cognition !== (row.kind === 'cognition') ||
        (!cognition && parseIntelCutoff(row.availableAt)?.day !== day)) return null;
    return topicMatches(theme,row.summary) ? id : null;
  }

  function citationsFor(draft, rows, packet) {
    if (packet.totalIntradayBars && packet.indices?.length) {
      const revision = hash(JSON.stringify([day,packet.indices,packet.totalIntradayBars]));
      add('KLINE-1M',{ kind:'kline', label:day+' 交易日行情包', availableAt:null,
        summary:'交易日 '+day+' 分时记录 '+packet.totalIntradayBars+' 条', revision, spanId:'packet:'+revision });
    }
    const refs = new Map();
    const unresolved = [];
    const requested = new Set();
    const blocked = new Set();
    for (const raw of Array.isArray(draft?.citations) ? draft.citations.slice(0,64) : []) {
      const id = sid(raw?.sourceId || raw?.id);
      const ref = String(raw?.ref ?? '').trim().toUpperCase();
      if (ref && refs.has(ref) && id !== refs.get(ref)) {
        blocked.add(ref);
        unresolved.push({ ref, reason:'duplicate_ref' });
      }
      if (ref) refs.set(ref,id);
      if (!catalog.has(id) || !ref || !/^[1-9]\d{0,2}$/.test(ref)) {
        if (ref) blocked.add(ref);
        unresolved.push({ ref, sourceId:id, reason:ambiguous.has(id) ? 'ambiguous_source' : 'unresolved' });
      } else requested.add(id);
    }
    for (const pm of rows) for (const id of [...pm.cognitionIds,...pm.evidenceIds]) requested.add(id);
    if (!requested.size && catalog.has('KLINE-1M')) requested.add('KLINE-1M');
    // Do not reuse an unresolved number in the response body for an unrelated source.
    const reserved = new Set([...JSON.stringify(draft || {}).matchAll(/\[(\d{1,3})\]/g)].map(m => m[1]));
    let seq = 0;
    const citations = [];
    for (const id of requested) {
      const aliases = [...refs].filter(([ref,key]) => !blocked.has(ref) && key === id).map(([ref]) => ref);
      if (!aliases.length) {
        do { seq++; } while (refs.has(String(seq)) || reserved.has(String(seq)));
      }
      citations.push({ ...catalog.get(id), ref:aliases[0] || String(seq), aliases:aliases.slice(1) });
    }
    return { citations, unresolvedCitations:unresolved };
  }
  return { eligible, citationsFor };
}

module.exports = { registerDailyEvidence, resolveDailyEvidence, evidenceResolver, cognitionRevision };
