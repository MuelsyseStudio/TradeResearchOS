'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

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

  const pyProjText = fs.readFileSync(path.join(APP_ROOT, 'quant_engine', 'pyproject.toml'), 'utf8');
  assert.equal(/\r(?!\n)/.test(pyProjText), false, 'quant_engine/pyproject.toml must not contain bare CR line breaks');
  assert.match(pyProjText, /"beautifulsoup4>=/, 'quant_engine/pyproject.toml must declare beautifulsoup4');
  assert.match(pyProjText, /"lxml>=/, 'quant_engine/pyproject.toml must declare lxml');
  const editionSrc = fs.readFileSync(path.join(APP_ROOT, 'server', 'edition.cjs'), 'utf8');
  assert.match(editionSrc, /DEFAULT_FALLBACK_EDITION\s*=\s*'open_source'/, 'OSS server/edition.cjs must default safely to open_source');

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
});
