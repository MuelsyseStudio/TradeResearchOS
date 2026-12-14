'use strict';
const {hash}=require('./kb-evidence.cjs');
const fields=['mechanism','preconditions','invalidation_trigger'];
function sentences(raw) {
  return (Array.isArray(raw)?raw:[raw]).flatMap(v=>typeof v==='string'?
    (v.match(/[^。！？；\n]+[。！？；]?/gu)||[]).map(s=>s.trim()).filter(Boolean):[]);
}

// A match to a card body is a derivation pointer, not independent verification.
// No token overlap or unscoped list of evidence refs is authority to certify text.
function fieldEvidence(fm,ev) {
  const rationale=fm.hlg_rationale||{};
  const result=[];
  const mirrored=new Set(ev.spans.filter(s=>/^\s*[-*]?\s*\**附注[-－]HLG/i.test(s.text)).map(s=>s.line));
  for (const key of fields) {
    for(const [i,sentence] of sentences(rationale[key]).entries()) {
      const id=hash(JSON.stringify([ev.revision,key,i,sentence]));
      const links=[];
      if(sentence.length>=8) {
        for(const span of ev.spans) {
          const pos=span.text.indexOf(sentence);
          if(pos===-1)continue;
          links.push({kind:mirrored.has(span.line)?'mirror':'card',line:span.line,start:span.start+pos,end:span.start+pos+sentence.length,
            spanId:span.id,revision:ev.revision});
        }
        for (const c of Array.isArray(fm.claims)?fm.claims:[]) {
          if (!c?.id || c.ambiguous || c.method==='unresolved' ||
              !/^[a-f0-9]{64}$/.test(fm.source_sha256) || !/^[a-f0-9]{64}$/.test(c.chunkHash))continue;
          for(const part of Array.isArray(c.ranges)?c.ranges:[]) {
            if(typeof part.text!=='string' || !part.text.includes(sentence) ||
                !Number.isSafeInteger(part.sourceStart) || part.sourceStart<0 ||
                part.sourceEnd!==part.sourceStart+part.text.length)continue;
            const start=part.sourceStart+part.text.indexOf(sentence);
            links.push({kind:'source_candidate',claimId:c.id,sha256:fm.source_sha256,start,end:start+sentence.length,
              anchor:part.anchor||c.anchor||null,chunkId:part.chunkId||c.chunkId,coordinate:'adapter_utf16'});
          }
        }
      }
      const origin=fm.hlg_meta?.source||'unknown';
      result.push({id,key,ordinal:i+1,sentence,origin,links,verified:false,
        provenance:links.some(x=>x.kind==='source_candidate')?'source_candidate':links.some(x=>x.kind==='card')?'card':
          origin==='card_body_distilled'?'derived':ev.source?'source_only':'unknown'});
    }
  }
  return result;
}
module.exports={fieldEvidence};
