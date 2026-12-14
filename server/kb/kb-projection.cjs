'use strict';

const {evidenceForText}=require('./kb-evidence.cjs');
// A rebuilt projection must preserve which layer supplied an anchor. A quote
// of a card is not evidence that its external source has been located.
const schema = `
CREATE TABLE IF NOT EXISTS source_versions(
  card_id TEXT PRIMARY KEY, revision TEXT NOT NULL, source_id TEXT NOT NULL,
  family TEXT, name TEXT, sha256 TEXT, published_at TEXT, acquired_at TEXT, claim_count INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS source_family ON source_versions(family,sha256);
CREATE TABLE IF NOT EXISTS claim_versions(
  claim_id TEXT PRIMARY KEY, card_id TEXT NOT NULL, revision TEXT NOT NULL,
  claim_type TEXT, metric TEXT, period TEXT, grade TEXT, amendment_id TEXT, amendment_date TEXT,
  statement TEXT NOT NULL, section TEXT NOT NULL, span_id TEXT NOT NULL, line INTEGER NOT NULL,
  start_offset INTEGER NOT NULL, end_offset INTEGER NOT NULL, link_type TEXT NOT NULL,
  primary_status TEXT NOT NULL, source_id TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS claims_by_card ON claim_versions(card_id,revision,line);
CREATE INDEX IF NOT EXISTS claims_by_metric ON claim_versions(metric,period);
`;
function projection(db) {
  const removeSource=db.prepare('DELETE FROM source_versions WHERE card_id=?');
  const removeClaims=db.prepare('DELETE FROM claim_versions WHERE card_id=?');
  const insertSource=db.prepare('INSERT INTO source_versions VALUES(?,?,?,?,?,?,?,?,?)');
  const insertClaim=db.prepare('INSERT INTO claim_versions VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
  const remove=id=>{removeClaims.run(id);removeSource.run(id);};
  function replace(id,content){
    remove(id);
    const {revision,claims,spans,links,sourceVersion:s}=evidenceForText(content);
    insertSource.run(id,revision,s.id,s.family,String(s.name||''),s.sha256,s.publishedAt,s.acquiredAt,claims.length);
    claims.forEach((c,i)=>{
      const p=spans[i];
      if (p.id!==c.spanId || content.slice(p.start,p.end)!==c.statement) throw new Error('证据偏移不一致 '+id);
      insertClaim.run(c.id,id,revision,c.type,c.metric,c.period,c.grade,c.amendment?.id||null,c.amendment?.date||null,
        c.statement,p.section,p.id,p.line,p.start,p.end,links[i].kind,links[i].primary,s.id);
    });
  }
  return {remove,replace};
}
function complete(db) {
  return !db.prepare('SELECT id FROM cards EXCEPT SELECT card_id FROM source_versions LIMIT 1').get() &&
    !db.prepare('SELECT card_id FROM source_versions EXCEPT SELECT id FROM cards LIMIT 1').get() &&
    !db.prepare('SELECT 1 FROM cards c JOIN source_versions s ON c.id=s.card_id WHERE s.revision<>c.file_sha256 OR s.claim_count<>(SELECT COUNT(*) FROM claim_versions q WHERE q.card_id=s.card_id AND q.revision=s.revision) LIMIT 1').get();
}
module.exports={schema,projection,complete};
