'use strict';
// Short-lived receipts are local to this process. Cache only digests, never
// retain the user's research text. Canonicalize keyed objects, not arrays.
const { createHash, randomUUID }=require('node:crypto');
const pending=new Map();
const lifetime=30*60*1000;
const hash=raw=>createHash('sha256').update(raw).digest('hex');
function ordered(v) {
  if(Array.isArray(v))return v.map(ordered);
  if(v && typeof v==='object')return Object.fromEntries(Object.keys(v).sort().map(k=>[k,ordered(v[k])]));
  return v;
}
function signature(workspace,body,plan) {
  const files=Object.entries(plan.files||{}).map(([key,v])=>
    [key,v.path,v.existedBefore!==false,hash(v.before??''),!!v.deleteAfter]).sort(([a],[b])=>a.localeCompare(b));
  const related=require('./kb-writer.cjs').relationPreviewHashes(plan);
  return hash(JSON.stringify(ordered([workspace,plan.date,body.action,body.payload||{},files,related])));
}
function expire() {
  for(const [id,row] of pending)if(row.expiry<=Date.now())pending.delete(id);
}
function preview(workspace,body,plan){
  expire();
  while(pending.size>=512)pending.delete(pending.keys().next().value);
  const token=randomUUID();
  pending.set(token,{key:signature(workspace,body,plan),expiry:Date.now()+lifetime});
  return token;
}
function check(workspace,body,plan) {
  expire();
  const key=signature(workspace,body,plan);
  // Older clients echo only the base hashes. Permit an exact, already
  // previewed request for them, with the same workspace and file versions.
  const token=body.previewToken ?? [...pending].find(([,v])=>v.key===key)?.[0];
  if(!token || pending.get(token)?.key!==key)throw Object.assign(
    new Error('预览已过期，或工作区、写入内容及关联发生变化。请重新预览后再确认。'),
    {statusCode:409,code:'CONFLICT_MODIFIED'});
  return ()=>{for(const [id,v] of pending)if(v.key===key)pending.delete(id);};
}
module.exports={preview,check};
