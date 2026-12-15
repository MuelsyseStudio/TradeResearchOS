const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const ledger = require('./strategy-iteration-ledger.cjs');

test('calendar validation and target-day censoring', () => {
  assert.ok(ledger.validateDevWindow('2024-01-01','2024-01-31','2024-02-01').ok);
  for (const end of ['2024-02-01','2024-02-02']) assert.throws(
    ()=>ledger.validateDevWindow('2024-01-01',end,'2024-02-01'),{code:'HOLDOUT_WINDOW_OVERLAP'});
  for (const start of ['2024-02-30','2024-04-15']) assert.throws(
    ()=>ledger.validateDevWindow(start,'2024-01-31','2024-02-01'),{code:'INVALID_DATE_WINDOW'});
  const dates=['2024-01-02','2024-01-04','2024-01-05','2024-01-08'];
  assert.deepEqual(ledger.stripHoldoutCrossingLabels(dates,dates[3],2,{calendarDates:dates}).filtered,[dates[0]]);
  assert.deepEqual(ledger.stripHoldoutCrossingLabels(dates,dates[3],1).filtered,dates.slice(0,2));
});

for (const verdicts of [['flat','regressed'],Array(8).fill('improved')]) {
  test('immutable family evidence, stop after ' + verdicts.length, t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lane-b-ledger-'));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const opts={stateDir:path.join(dir,'state'),workspaceRoot:dir};
    assert.deepEqual(ledger.listFamilies(opts),[]);
    assert.equal(fs.existsSync(opts.stateDir),false);
    const f=ledger.createFamily({name:'价值',hypothesis:'EP',market:'CN',universeId:'all',holdoutStartDate:'2024-02-01'},opts);
    const id=f.strategyFamilyId;
    const p={devStartDate:'2024-01-01',devEndDate:'2024-01-31',runId:'bt',hypothesis:'EP',variableChanged:'period',
      strategyDigest:'s',paramsDigest:'p',dataDigest:'d',metrics:{},failureCategory:'sample'};
    for(const verdict of verdicts) ledger.appendRound(id,{...p,verdict},opts);
    const stored=ledger.getFamily(id,opts);
    assert.equal(stored.stopRecommended,true);
    assert.equal(stored.totalRounds,verdicts.length);
    assert.deepEqual(stored.stopReasons,[verdicts.length===2?'consecutive_non_improving_2':'max_rounds_8']);
    assert.equal(stored.negativeKnowledge.length,verdicts.length===2?2:0);
    assert.throws(()=>ledger.appendRound(id,p,opts),{statusCode:409,code:'ITERATION_STOPPED'});
    assert.deepEqual(ledger.listFamilies({...opts,workspaceRoot:dir+'-other'}),[]);
    const binding={actualSymbols:['600001.SH'],actualSymbolsDigest:ledger.symbolsDigest(['600001.SH']),universeResolutionMode:'duckdb_all',familyId:id, market:f.market, universeId:f.universeId, ...p, holdoutStartDate:f.holdoutStartDate, holdoutEndDate:'2024-04-01', specDigest:'spec'};
    assert.throws(()=>ledger.unsealHoldout(id,binding,opts),{code:'UNVERIFIED_HOLDOUT_RUN'});
    const {reservation:r}=ledger.reserveFinalHoldoutUnseal(binding,opts);
    const frozen={...binding,reservationToken:r.reservationToken};
    assert.throws(()=>ledger.reserveFinalHoldoutUnseal({...binding,paramsDigest:'new'},opts),{code:'HOLDOUT_ALREADY_RESERVED'});
    assert.throws(()=>ledger.appendRound(id,p,opts),{code:'HOLDOUT_ALREADY_RESERVED'});
    ledger.recordFinalHoldoutRunOutcome({...frozen,status:'completed',manifestStrategyDigest:'c',manifestParamsDigest:'m'},opts);
    const payload={...frozen,codeDigest:'c',passed:false};
    for(const key of ['reservationToken','runId','strategyDigest','paramsDigest','specDigest','dataDigest','holdoutEndDate'])
      assert.throws(()=>ledger.unsealHoldout(id,{...payload,[key]:'different'},opts),{code:'UNVERIFIED_HOLDOUT_RUN'});
    const final=ledger.unsealHoldout(id,payload,opts);
    assert.equal(final.status,'unsealed');
    for (const fn of [ledger.unsealHoldout,ledger.appendRound]) assert.throws(()=>fn(id,p,opts),{statusCode:409,code:'HOLDOUT_ALREADY_UNSEALED'});
    assert.deepEqual(ledger.getFamily(id,opts).unsealHistory,final.unsealHistory);
  });
}

test('two Node processes compete for the single reservation, including after a failed run', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-reserve-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const opts={stateDir:dir,workspaceRoot:dir};
  const family=ledger.createFamily({name:'PIT', hypothesis:'EP',market:'CN',universeId:'all',holdoutStartDate:'2024-02-01'},opts);
  const binding={actualSymbols:['600001.SH'],actualSymbolsDigest:ledger.symbolsDigest(['600001.SH']),universeResolutionMode:'duckdb_all',familyId:family.strategyFamilyId, market:family.market, universeId:family.universeId, strategyDigest:'s',specDigest:'v',holdoutStartDate:family.holdoutStartDate,
    holdoutEndDate:'2024-04-01'};
  const script = `
    const ledger=require(process.argv[1]);
    process.send('ready');
    process.once('message', ({payload,opts})=>{
      try { process.send({reservation:ledger.reserveFinalHoldoutUnseal(payload,opts).reservation}); }
      catch (err) { process.send({code:err.code,status:err.statusCode}); }
      process.disconnect();
    });`;
  const children=[1,2].map(()=>require('node:child_process').spawn(process.execPath,['-e',script,require.resolve('./strategy-iteration-ledger.cjs')],
    {stdio:['ignore','ignore','inherit','ipc'], windowsHide:true}));
  const {once}=require('node:events');
  await Promise.all(children.map(child=>once(child,'message')));
  const finished=children.map(child=>once(child,'exit'));
  const responses=children.map(child=>once(child,'message'));
  children.forEach((child,i)=>child.send({opts,payload:{...binding,runId:'bt_'+i,paramsDigest:'params_'+i}}));
  const values=(await Promise.all(responses)).map(([message])=>message);
  await Promise.all(finished);
  const winner=values.filter(v=>v.reservation);
  assert.equal(winner.length,1);
  assert.deepEqual(values.find(v=>v.code),{code:'HOLDOUT_ALREADY_RESERVED',status:409});
  const {reservationToken,runId}=winner[0].reservation;
  ledger.recordFinalHoldoutRunOutcome({...binding,runId,reservationToken,status:'failed',error:'cancelled'},opts);
  assert.throws(()=>ledger.reserveFinalHoldoutUnseal({...binding,runId:'new',paramsDigest:'other'},opts),{code:'HOLDOUT_ALREADY_RESERVED'});
  assert.throws(()=>ledger.finalizeFinalHoldoutUnseal({...binding,runId,reservationToken},opts),{code:'UNVERIFIED_HOLDOUT_RUN'});
  assert.equal(ledger.getFamily(binding.familyId,opts).unsealReservation.error,'cancelled');
});

test('scope mismatches leave the final slot open and cannot finalize a completed reservation', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'srw-family-scope-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const opts={stateDir:dir,workspaceRoot:dir};
  const family=ledger.createFamily({market:' cn ',universeId:' HS300 ',name:'Value',hypothesis:'EP',holdoutStartDate:'2024-01-08'},opts);
  assert.deepEqual([family.market,family.universeId],['CN','hs300']);
  const p={actualSymbols:['600001.SH'],actualSymbolsDigest:ledger.symbolsDigest(['600001.SH']),universeResolutionMode:'static_members',familyId:family.strategyFamilyId, runId:'bt_scope',strategyDigest:'s',paramsDigest:'p',specDigest:'v',
    holdoutStartDate:family.holdoutStartDate,holdoutEndDate:'2024-02-01',market:' cn ',universeId:' HS300 '};
  const mismatch={code:'FAMILY_SCOPE_MISMATCH',statusCode:409};
  for(const edit of [{market:'HK'},{universeId:'csi500'},{universeId:''},{market:''}]){
    assert.throws(()=>ledger.reserveFinalHoldoutUnseal({...p,...edit},opts),mismatch);
    const stored=ledger.getFamily(p.familyId,opts);
    assert.equal(stored.status,'active');
    assert.equal(stored.unsealReservation,null);
  }
  const {reservation:r}=ledger.reserveFinalHoldoutUnseal(p,opts);
  assert.deepEqual([r.market,r.universeId],['CN','hs300']);
  const evidence={...p,reservationToken:r.reservationToken,metrics:{},dataDigest:'d',codeDigest:'s',passed:true};
  ledger.recordFinalHoldoutRunOutcome({...evidence,status:'completed',manifestStrategyDigest:'s',manifestParamsDigest:'p'},opts);
  for(const edit of [{market:'US'},{universeId:'csi500'}])
    assert.throws(()=>ledger.finalizeFinalHoldoutUnseal({...evidence,...edit},opts),mismatch);

  // subset_override is valid for named universes (e.g. hs300) and rejected for non-named universes (e.g. all/explicit)
  const subsetFamily=ledger.createFamily({market:'CN',universeId:'hs300',name:'SubsetNamed',hypothesis:'EP',holdoutStartDate:'2024-01-08'},opts);
  const subsetPayload={...p,familyId:subsetFamily.strategyFamilyId,runId:'bt_subset',universeResolutionMode:'subset_override'};
  assert.throws(()=>ledger.reserveFinalHoldoutUnseal({...subsetPayload,universeResolutionMode:'unknown_mode'},opts),mismatch);
  const {reservation:sr}=ledger.reserveFinalHoldoutUnseal(subsetPayload,opts);
  assert.equal(sr.universeResolutionMode,'subset_override');
  const subsetEvidence={...subsetPayload,reservationToken:sr.reservationToken,metrics:{},dataDigest:'d',codeDigest:'s',passed:true};
  ledger.recordFinalHoldoutRunOutcome({...subsetEvidence,status:'completed',manifestStrategyDigest:'s',manifestParamsDigest:'p'},opts);
  const subsetFinal=ledger.unsealHoldout(subsetFamily.strategyFamilyId,subsetEvidence,opts);
  assert.equal(subsetFinal.unsealHistory.universeResolutionMode,'subset_override');

  const nonNamedFamily=ledger.createFamily({market:'CN',universeId:'all',name:'AllPool',hypothesis:'EP',holdoutStartDate:'2024-01-08'},opts);
  assert.throws(
    ()=>ledger.reserveFinalHoldoutUnseal({...p,familyId:nonNamedFamily.strategyFamilyId,universeId:'all',universeResolutionMode:'subset_override'},opts),
    mismatch
  );
});

test('two Node processes compete under --no-experimental-sqlite using atomic file lock fallback', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-reserve-nosqlite-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { stateDir: dir, workspaceRoot: dir };
  const family = ledger.createFamily({ name: 'NoSqlite', hypothesis: 'EP', market: 'CN', universeId: 'all', holdoutStartDate: '2024-02-01' }, opts);
  const binding = {
    actualSymbols: ['600001.SH'],
    actualSymbolsDigest: ledger.symbolsDigest(['600001.SH']),
    universeResolutionMode: 'duckdb_all',
    familyId: family.strategyFamilyId,
    market: family.market,
    universeId: family.universeId,
    strategyDigest: 's',
    specDigest: 'v',
    holdoutStartDate: family.holdoutStartDate,
    holdoutEndDate: '2024-04-01',
  };
  const script = `
    const ledger = require(process.argv[1]);
    process.send('ready');
    process.once('message', ({ payload, opts }) => {
      try { process.send({ reservation: ledger.reserveFinalHoldoutUnseal(payload, opts).reservation }); }
      catch (err) { process.send({ code: err.code, status: err.statusCode }); }
      process.disconnect();
    });`;
  const { spawn } = require('node:child_process');
  const { once } = require('node:events');
  const stderrs = ['', ''];
  const children = [0, 1].map((idx) => {
    const child = spawn(process.execPath, ['--no-experimental-sqlite', '-e', script, require.resolve('./strategy-iteration-ledger.cjs')], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    });
    child.stderr.on('data', (c) => { stderrs[idx] += c.toString('utf8'); });
    return child;
  });
  await Promise.all(children.map((child) => once(child, 'message')));
  const finished = children.map((child) => once(child, 'exit'));
  const responses = children.map((child) => once(child, 'message'));
  children.forEach((child, i) => child.send({ opts, payload: { ...binding, runId: 'bt_ns_' + i, paramsDigest: 'params_' + i } }));
  const values = (await Promise.all(responses)).map(([msg]) => msg);
  await Promise.all(finished);

  assert.equal(values.filter((v) => v.reservation).length, 1, 'Exactly one process must win holdout reservation without sqlite');
  assert.deepEqual(values.find((v) => v.code), { code: 'HOLDOUT_ALREADY_RESERVED', status: 409 });
  assert.ok(stderrs.every((s) => /node:sqlite/.test(s) && /\.lock/.test(s)), 'Both processes must warn loudly about file-lock fallback');
  const ledgerDir = path.join(dir, 'quant_iteration_ledger');
  assert.equal(fs.readdirSync(ledgerDir).some((n) => n.endsWith('.lock')), false, 'Lock file must be cleaned up after completion');
});

test('file lock fallback recovers dead-PID stale locks and times out on live locks under --no-experimental-sqlite', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-lock-stale-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const opts = { stateDir: dir, workspaceRoot: dir };
  const crypto = require('node:crypto');
  const ledgerDir = path.join(dir, 'quant_iteration_ledger');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const target = path.join(ledgerDir, crypto.createHash('sha256').update(path.resolve(dir)).digest('hex') + '.json');
  const lockPath = target + '.lock';

  // 1. Live lock owned by current PID must cause child to fail with 503 LEDGER_LOCK_TIMEOUT
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }), 'utf8');
  const { spawnSync } = require('node:child_process');
  const runChild = (extraOpts) => spawnSync(
    process.execPath,
    [
      '--no-experimental-sqlite',
      '-e',
      `const l = require(process.argv[1]); const opts = JSON.parse(process.argv[2]);
       try { const f = l.createFamily({ name: 'LockTest', hypothesis: 'H', market: 'CN', universeId: 'all', holdoutStartDate: '2024-02-01' }, opts); console.log(JSON.stringify({ ok: true, id: f.strategyFamilyId })); }
       catch (e) { console.log(JSON.stringify({ ok: false, code: e.code, statusCode: e.statusCode })); }`,
      require.resolve('./strategy-iteration-ledger.cjs'),
      JSON.stringify({ ...opts, ...extraOpts }),
    ],
    { encoding: 'utf8', windowsHide: true }
  );

  const blocked = runChild({ lockTimeoutMs: 120 });
  assert.equal(blocked.status, 0);
  assert.deepEqual(JSON.parse(blocked.stdout.trim()), { ok: false, code: 'LEDGER_LOCK_TIMEOUT', statusCode: 503 });
  assert.match(blocked.stderr, /node:sqlite/);

  // 2. Stale lock owned by a non-existent PID (>50ms old) must be reclaimed cleanly
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, acquiredAt: Date.now() - 60_000 }), 'utf8');
  const past = new Date(Date.now() - 5000);
  fs.utimesSync(lockPath, past, past);
  const recovered = runChild({ lockTimeoutMs: 2000 });
  assert.equal(recovered.status, 0);
  const recJson = JSON.parse(recovered.stdout.trim());
  assert.equal(recJson.ok, true);
  assert.ok(recJson.id);
  assert.equal(fs.existsSync(lockPath), false);
});
