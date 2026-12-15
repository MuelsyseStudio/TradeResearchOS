'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

function httpGetJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode, json: JSON.parse(raw) });
          } catch (err) {
            reject(new Error(`Invalid JSON from ${url}: ${raw.slice(0, 200)}`));
          }
        });
      })
      .on('error', reject);
  });
}

test('TradeResearchOS OSS research-lite invariants and live server cold start', async (t) => {
  const rc = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'release-config.json'), 'utf8'));
  assert.equal(rc.edition, 'open_source');
  assert.equal(rc.distribution, 'oss_research_lite');
  assert.equal(rc.features.shortTermMode, false);
  assert.equal(rc.features.crypto, false);
  assert.equal(rc.features.allowCommunityScrapers, false);

  for (const forbidden of [
    'src/pages/ShortTermWatchPage.tsx',
    'src/pages/ShortTermLadderPage.tsx',
    'src/pages/CloudTreemapPage.tsx',
    'src/pages/AnomalyCenterPage.tsx',
    'src/pages/ThemeRangePage.tsx',
    'src/pages/DragonTigerPage.tsx',
    'hlg-core',
    'server/extensions/crypto-adapter.cjs',
    'server/extensions/community-scrapers.cjs',
  ]) {
    assert.equal(fs.existsSync(path.join(APP_ROOT, forbidden)), false, `Forbidden path must not exist: ${forbidden}`);
  }

  const pyProjPath = path.join(APP_ROOT, 'quant_engine', 'pyproject.toml');
  const pyProjText = fs.readFileSync(pyProjPath, 'utf8');
  assert.equal(/\r(?!\n)/.test(pyProjText), false, 'quant_engine/pyproject.toml must not contain bare CR line breaks');
  let parsedPyDeps = null;
  for (const pyBin of [process.env.PYTHON, 'python3', 'python'].filter(Boolean)) {
    const pyCheck = spawnSync(
      pyBin,
      ['-c', 'import json, pathlib, sys, tomllib; d = tomllib.loads(pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")); print(json.dumps(d.get("project", {}).get("dependencies", [])))', pyProjPath],
      { encoding: 'utf8', windowsHide: true }
    );
    if (pyCheck.status === 0 && pyCheck.stdout.trim()) {
      parsedPyDeps = JSON.parse(pyCheck.stdout.trim());
      break;
    }
  }
  if (parsedPyDeps) {
    assert.ok(parsedPyDeps.some((d) => /^beautifulsoup4\b/i.test(d)), 'Parsed pyproject.toml dependencies must include beautifulsoup4');
    assert.ok(parsedPyDeps.some((d) => /^lxml\b/i.test(d)), 'Parsed pyproject.toml dependencies must include lxml');
  } else {
    assert.match(pyProjText, /"beautifulsoup4>=/, 'quant_engine/pyproject.toml must declare beautifulsoup4');
    assert.match(pyProjText, /"lxml>=/, 'quant_engine/pyproject.toml must declare lxml');
  }

  // Behavioral check 1: edition.cjs fails closed to open_source (with warning) when release-config.json is missing or corrupted,
  // and app-paths.cjs isolates state under ./data without silently mounting a parent 现行三库 directory.
  const isoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'traderesearch-oss-behavior-'));
  t.after(() => fs.rmSync(isoRoot, { recursive: true, force: true }));
  const decoyParentLib = path.join(isoRoot, '现行三库');
  fs.mkdirSync(decoyParentLib, { recursive: true });
  for (const md of ['方法论卡片库.md', '行业前沿认知库.md', '研判与复盘台账.md']) {
    fs.writeFileSync(path.join(decoyParentLib, md), '# decoy\n', 'utf8');
  }
  const isoApp = path.join(isoRoot, 'app');
  const isoServer = path.join(isoApp, 'server');
  fs.mkdirSync(isoServer, { recursive: true });
  for (const f of ['edition.cjs', 'app-paths.cjs', 'lru-cache.cjs', 'license-service.cjs', 'entitlement-catalog.cjs']) {
    fs.copyFileSync(path.join(APP_ROOT, 'server', f), path.join(isoServer, f));
  }
  fs.copyFileSync(path.join(APP_ROOT, 'package.json'), path.join(isoApp, 'package.json'));
  const cleanEnv = { ...process.env };
  delete cleanEnv.SRW_EDITION;
  delete cleanEnv.SRW_DATA_DIR;
  delete cleanEnv.SRW_STATE_DIR;
  delete cleanEnv.SRW_ALLOW_PARENT_WORKSPACE;

  const probeEdition = () =>
    spawnSync(
      process.execPath,
      ['-e', 'const e = require("./server/edition.cjs"); console.log(JSON.stringify(e.getEditionInfo()));'],
      { cwd: isoApp, env: cleanEnv, encoding: 'utf8', windowsHide: true }
    );

  // 1a. Missing release-config.json -> open_source + warning
  const missingCfgRes = probeEdition();
  assert.equal(missingCfgRes.status, 0, `edition.cjs missing-config probe failed: ${missingCfgRes.stderr}`);
  const missingInfo = JSON.parse(missingCfgRes.stdout.trim());
  assert.equal(missingInfo.edition, 'open_source', 'Missing release-config.json must fall back to open_source');
  assert.equal(missingInfo.features.crypto, false);
  assert.equal(missingInfo.features.allowCommunityScrapers, false);
  assert.equal(missingInfo.features.shortTermMode, false);
  assert.match(missingCfgRes.stderr, /release-config\.json/, 'Missing release-config.json must log a warning');

  // 1a-2. Missing release-config.json -> license-service loadReleaseConfig uses package.json version & TradeResearchOS
  const appPkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
  const missingReleaseRes = spawnSync(
    process.execPath,
    ['-e', 'const ls = require("./server/license-service.cjs"); console.log(JSON.stringify(ls.loadReleaseConfig()));'],
    { cwd: isoApp, env: cleanEnv, encoding: 'utf8', windowsHide: true }
  );
  assert.equal(missingReleaseRes.status, 0, `license-service.cjs missing-config probe failed: ${missingReleaseRes.stderr}`);
  const missingReleaseCfg = JSON.parse(missingReleaseRes.stdout.trim());
  assert.equal(missingReleaseCfg.appVersion, appPkg.version, 'Missing release-config.json must fall back to package.json version');
  assert.equal(missingReleaseCfg.productName, 'TradeResearchOS', 'Missing release-config.json must fall back to TradeResearchOS');

  // 1b. Corrupted release-config.json -> open_source + warning
  fs.writeFileSync(path.join(isoApp, 'release-config.json'), '{not-valid-json', 'utf8');
  const brokenCfgRes = probeEdition();
  assert.equal(brokenCfgRes.status, 0, `edition.cjs broken-config probe failed: ${brokenCfgRes.stderr}`);
  const brokenInfo = JSON.parse(brokenCfgRes.stdout.trim());
  assert.equal(brokenInfo.edition, 'open_source', 'Corrupted release-config.json must fall back to open_source');
  assert.equal(brokenInfo.features.crypto, false);
  assert.equal(brokenInfo.features.allowCommunityScrapers, false);
  assert.equal(brokenInfo.features.shortTermMode, false);
  assert.match(brokenCfgRes.stderr, /release-config\.json/, 'Corrupted release-config.json must log a warning');

  // 1c. app-paths.cjs ignores decoy parent 现行三库 by default and keeps state under ./data
  const pathProbe = spawnSync(
    process.execPath,
    ['-e', 'const p = require("./server/app-paths.cjs"); console.log(JSON.stringify({ root: p.getActiveProjectRootReadOnly(), state: p.getStateDirReadOnly() }));'],
    { cwd: isoApp, env: cleanEnv, encoding: 'utf8', windowsHide: true }
  );
  assert.equal(pathProbe.status, 0, `app-paths.cjs probe failed: ${pathProbe.stderr}`);
  const pathInfo = JSON.parse(pathProbe.stdout.trim());
  assert.equal(path.resolve(pathInfo.root).toLowerCase(), path.resolve(isoApp, 'data').toLowerCase(), 'OSS must not silently mount parent 现行三库');
  assert.equal(path.resolve(pathInfo.state).toLowerCase(), path.resolve(isoApp, 'data').toLowerCase(), 'OSS default state dir must stay under ./data');

  // 1d. Explicit opt-in SRW_ALLOW_PARENT_WORKSPACE=1 allows mounting parent 现行三库
  const optInProbe = spawnSync(
    process.execPath,
    ['-e', 'const p = require("./server/app-paths.cjs"); console.log(JSON.stringify({ root: p.getActiveProjectRootReadOnly() }));'],
    { cwd: isoApp, env: { ...cleanEnv, SRW_ALLOW_PARENT_WORKSPACE: '1' }, encoding: 'utf8', windowsHide: true }
  );
  assert.equal(optInProbe.status, 0, `app-paths.cjs opt-in probe failed: ${optInProbe.stderr}`);
  assert.equal(path.resolve(JSON.parse(optInProbe.stdout.trim()).root).toLowerCase(), path.resolve(isoRoot).toLowerCase());

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traderesearch-oss-smoke-'));
  const dataDir = path.join(tmp, 'data');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });

  const port = await getFreePort();
  const child = spawn(process.execPath, [path.join(APP_ROOT, 'server', 'index.cjs')], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      SRW_DATA_DIR: dataDir,
      SRW_STATE_DIR: stateDir,
      SRW_EDITION: 'open_source',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (!child.killed) child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const h = await httpGetJson(`${base}/api/health`);
      if (h.status === 200 && h.json.ok) {
        ready = true;
        break;
      }
    } catch {
      // keep waiting
    }
  }
  assert.equal(ready, true, 'TradeResearchOS server failed to become healthy');

  const lic = await httpGetJson(`${base}/api/license/status`);
  assert.equal(lic.status, 200);
  assert.equal(lic.json.license.edition, 'open_source');
  assert.equal(lic.json.license.enforcementMode, 'permissive');
  assert.equal(lic.json.license.proUnlocked, true);
  assert.equal(lic.json.license.maxUnlocked, true);
  assert.equal(lic.json.entitlements.enforced, false);

  const watch = await httpGetJson(`${base}/api/bot/watch/state`);
  assert.equal(watch.status, 200);
  assert.equal(watch.json.ok, true);
  assert.equal(Boolean(watch.json.alertsStore?.newsStream), true);
  const rssEntry = (watch.json.newsSourceCatalog || []).find((s) => s.id === 'rss');
  assert.equal(rssEntry?.available, true);
  const scraperEntry = (watch.json.newsSourceCatalog || []).find((s) => s.id === 'wscn_astock');
  assert.equal(scraperEntry?.available, false);

  const shadow = await httpGetJson(`${base}/api/market-temp/shadow-observation`);
  assert.equal(shadow.status, 200);
  assert.equal(shadow.json.source, 'empty');

  const quantRuns = await httpGetJson(`${base}/api/quant/runs`);
  assert.equal(quantRuns.status, 200, '/api/quant/runs must not crash under OSS online-approval stub');

  const aiUsage = await httpGetJson(`${base}/api/observability/ai-usage`);
  assert.equal(aiUsage.status, 200, '/api/observability/ai-usage must not crash under OSS online-approval stub');

  for (const blockedPath of ['/api/short-term/dragon-tiger', '/api/short-term/hot-rank', '/api/short-term/sprite']) {
    const res = await httpGetJson(`${base}${blockedPath}`);
    assert.equal(res.status, 403, `Short-term route must be disabled in OSS: ${blockedPath}`);
    assert.equal(res.json.code, 'SHORT_TERM_MODULE_DISABLED');
  }

  for (const missingParamPath of ['/api/stock/dossier', '/api/technical/analyze']) {
    const res = await httpGetJson(`${base}${missingParamPath}`);
    assert.equal(res.status, 400, `Missing query param must return 400: ${missingParamPath}`);
  }
});

test('TradeResearchOS OSS server starts cleanly with --no-experimental-sqlite', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'traderesearch-oss-nosqlite-'));
  const dataDir = path.join(tmp, 'data');
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const port = await getFreePort();
  const child = spawn(process.execPath, ['--no-experimental-sqlite', path.join(APP_ROOT, 'server', 'index.cjs')], {
    cwd: APP_ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      SRW_DATA_DIR: dataDir,
      SRW_STATE_DIR: stateDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let noSqliteStderr = '';
  child.stderr.on('data', (c) => { noSqliteStderr += c.toString('utf8'); });
  t.after(() => {
    if (!child.killed) child.kill('SIGTERM');
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const h = await httpGetJson(`${base}/api/health`);
      if (h.status === 200 && h.json.ok) {
        ready = true;
        break;
      }
    } catch {
      // keep waiting
    }
  }
  assert.equal(ready, true, `Server must start cleanly even when node:sqlite is disabled. stderr=${noSqliteStderr}`);
  const lic = await httpGetJson(`${base}/api/license/status`);
  assert.equal(lic.status, 200);
  assert.equal(lic.json.license.edition, 'open_source');
});
