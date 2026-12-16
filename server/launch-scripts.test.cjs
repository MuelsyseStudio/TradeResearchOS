'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

function runProcessAsync(command, args, opts) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += c.toString('utf8');
    });
    child.stderr.on('data', (c) => {
      stderr += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout, stderr }));
  });
}

const APP_ROOT = path.resolve(__dirname, '..');

function createMiniDom({ protocol = 'http:', languages = ['en-US'], savedLang = null, theme = 'light' } = {}) {
  const byId = new Map();
  const listeners = new Map();

  function registerTree(node) {
    if (node.id) byId.set(node.id, node);
    for (const c of node.children || []) registerTree(c);
  }
  function unregisterTree(node) {
    if (node.id && byId.get(node.id) === node) byId.delete(node.id);
    for (const c of node.children || []) unregisterTree(c);
  }

  function makeNode(tagName, id = '') {
    let _id = id;
    let _text = '';
    const attrs = {};
    const node = {
      tagName: tagName.toUpperCase(),
      children: [],
      parentNode: null,
      style: { cssText: '' },
      href: '',
      type: '',
      value: '',
      onclick: null,
      get id() {
        return _id;
      },
      set id(v) {
        if (_id && byId.get(_id) === node) byId.delete(_id);
        _id = String(v || '');
        if (_id && node.isConnected) byId.set(_id, node);
      },
      get isConnected() {
        let cur = node;
        while (cur) {
          if (cur === doc.documentElement || cur === doc.body) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      get firstChild() {
        return node.children[0] || null;
      },
      get textContent() {
        if (node.children.length === 0) return _text;
        return node.children.map((c) => c.textContent).join('');
      },
      set textContent(v) {
        for (const c of node.children) unregisterTree(c);
        node.children = [];
        _text = String(v ?? '');
      },
      setAttribute(k, v) {
        attrs[k] = String(v);
        if (k === 'id') node.id = v;
      },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
      },
      appendChild(child) {
        child.parentNode = node;
        node.children.push(child);
        if (node.isConnected) registerTree(child);
        return child;
      },
      removeChild(child) {
        const idx = node.children.indexOf(child);
        if (idx >= 0) {
          node.children.splice(idx, 1);
          child.parentNode = null;
          unregisterTree(child);
        }
        return child;
      },
      select() {},
    };
    return node;
  }

  const doc = {
    title: '二级投研 · 三库研究工作台',
    documentElement: makeNode('html'),
    body: makeNode('body'),
    createElement(tag) {
      return makeNode(tag);
    },
    createTextNode(text) {
      const n = makeNode('#text');
      n.textContent = text;
      return n;
    },
    getElementById(id) {
      return byId.get(id) || null;
    },
    execCommand() {
      return true;
    },
  };
  doc.documentElement.setAttribute('data-theme', theme);
  doc.documentElement.appendChild(doc.body);

  const root = makeNode('div', 'root');
  const splash = makeNode('div', 'srw-boot-splash');
  const bootText = makeNode('span', 'srw-boot-text');
  bootText.textContent = '正在加载二级投研工作台...';
  splash.appendChild(bootText);
  root.appendChild(splash);
  doc.body.appendChild(root);

  const storage = new Map();
  if (savedLang) storage.set('srw-lang', savedLang);

  const timers = [];
  const win = {
    location: {
      protocol,
      reloaded: false,
      reload() {
        this.reloaded = true;
      },
    },
    document: doc,
    navigator: {
      languages,
      language: languages[0] || '',
    },
    localStorage: {
      getItem(k) {
        return storage.has(k) ? storage.get(k) : null;
      },
      setItem(k, v) {
        storage.set(k, String(v));
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatch(type, eventObj) {
      for (const fn of [...(listeners.get(type) || [])]) fn(eventObj);
    },
    setTimeout(fn, ms) {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimeout() {},
  };
  win.window = win;

  return { win, doc, root, timers };
}

function extractInlineScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (/\bsrc\s*=/.test(m[1])) continue;
    scripts.push(m[2]);
  }
  return scripts;
}

function runIndexHtmlScripts(opts) {
  const html = fs.readFileSync(path.join(APP_ROOT, 'index.html'), 'utf8');
  const inlineScripts = extractInlineScripts(html);
  assert.ok(inlineScripts.length >= 2, 'index.html should include head and body inline boot scripts');
  const dom = createMiniDom(opts);
  const ctx = vm.createContext(dom.win);
  for (const code of inlineScripts) {
    vm.runInContext(code, ctx);
  }
  return dom;
}

test('index.html shows bilingual launch guide immediately when opened via file://', () => {
  const enDom = runIndexHtmlScripts({ protocol: 'file:', languages: ['en-US'] });
  const guide = enDom.doc.getElementById('srw-launch-guide');
  assert.ok(guide, 'file:// must render #srw-launch-guide immediately');
  assert.equal(guide.getAttribute('data-reason'), 'file');
  assert.equal(enDom.doc.getElementById('srw-boot-splash'), null, 'file:// must replace the loading splash');
  assert.match(guide.textContent, /Open TradeResearchOS through its local server/);
  assert.match(guide.textContent, /start\.bat/);
  assert.match(guide.textContent, /start\.command/);
  assert.match(guide.textContent, /start\.sh/);
  assert.match(guide.textContent, /http:\/\/127\.0\.0\.1:3721/);
  assert.match(guide.textContent, /npm ci/);

  // Clicking the language toggle button switches the guide to Chinese in place
  const findButtons = (node, out = []) => {
    if (node.tagName === 'BUTTON') out.push(node);
    for (const c of node.children || []) findButtons(c, out);
    return out;
  };
  const toggleBtn = findButtons(guide).find((b) => b.textContent === '中文');
  assert.ok(toggleBtn, 'English file:// guide must include a Chinese toggle button');
  toggleBtn.onclick();
  const zhGuideAfterToggle = enDom.doc.getElementById('srw-launch-guide');
  assert.match(zhGuideAfterToggle.textContent, /请通过本地服务打开工作台/);
  assert.match(zhGuideAfterToggle.textContent, /start\.bat/);

  const zhDom = runIndexHtmlScripts({ protocol: 'file:', languages: ['zh-CN'] });
  const zhGuide = zhDom.doc.getElementById('srw-launch-guide');
  assert.ok(zhGuide, 'Chinese browser opening file:// must render Chinese launch guide');
  assert.match(zhGuide.textContent, /请通过本地服务打开工作台/);
});

test('index.html stays in normal loading mode on http:// and recovers cleanly if module script fails', () => {
  const dom = runIndexHtmlScripts({ protocol: 'http:', languages: ['en-US'] });
  assert.equal(dom.doc.getElementById('srw-launch-guide'), null);
  assert.equal(dom.doc.getElementById('srw-boot-text').textContent, 'Loading TradeResearchOS...');

  // Simulate module script load error while still on splash (e.g. served by python -m http.server)
  dom.win.dispatch('error', { target: { tagName: 'SCRIPT', type: 'module' } });
  const guide = dom.doc.getElementById('srw-launch-guide');
  assert.ok(guide, 'Module script load error before React mount must show launch guide');
  assert.equal(guide.getAttribute('data-reason'), 'script-error');
  assert.match(guide.textContent, /could not finish loading/i);

  // If React already mounted (removed #srw-boot-splash), a late timer or error must NOT overwrite #root
  const mountedDom = runIndexHtmlScripts({ protocol: 'http:', languages: ['en-US'] });
  mountedDom.root.textContent = 'Mounted App';
  mountedDom.win.dispatch('error', { target: { tagName: 'SCRIPT', type: 'module' } });
  for (const t of mountedDom.timers) t.fn();
  assert.equal(mountedDom.doc.getElementById('srw-launch-guide'), null);
  assert.equal(mountedDom.root.textContent, 'Mounted App');
});

test('cross-platform start scripts exist with valid line endings and contracts', () => {
  const batPath = path.join(APP_ROOT, 'start.bat');
  const shPath = path.join(APP_ROOT, 'start.sh');
  const cmdPath = path.join(APP_ROOT, 'start.command');
  const resolverPath = path.join(APP_ROOT, 'scripts', 'resolve-launch-port.cjs');

  for (const p of [batPath, shPath, cmdPath, resolverPath]) {
    assert.equal(fs.existsSync(p), true, `Missing launcher file: ${path.relative(APP_ROOT, p)}`);
  }

  const bat = fs.readFileSync(batPath, 'utf8');
  assert.match(bat, /process\.versions\.node/);
  assert.match(bat, /--env-file-if-exists=\.env/);
  assert.match(bat, /resolve-launch-port\.cjs/);
  assert.match(bat, /\/api\/health/);
  assert.match(bat, /buildInfo/);
  assert.match(bat, /npm\.cmd ci/);
  assert.match(bat, /npm\.cmd run build/);
  assert.match(bat, /server\\index\.cjs/);

  for (const unixPath of [shPath, cmdPath]) {
    const content = fs.readFileSync(unixPath, 'utf8');
    assert.equal(content.includes('\r'), false, `${path.basename(unixPath)} must use LF line endings only`);
    assert.ok(content.startsWith('#!/usr/bin/env bash\n'), `${path.basename(unixPath)} must start with bash shebang`);
  }

  const sh = fs.readFileSync(shPath, 'utf8');
  assert.match(sh, /process\.versions\.node/);
  assert.match(sh, /--env-file-if-exists=\.env/);
  assert.match(sh, /resolve-launch-port\.cjs/);
  assert.match(sh, /\/api\/health/);
  assert.match(sh, /buildInfo/);
  assert.match(sh, /npm ci/);
  assert.match(sh, /npm run build/);
  assert.match(sh, /server\/index\.cjs/);

  // Verify bash syntax whenever bash is available on the host
  const bashCheck = spawnSync('bash', ['-n', shPath], { encoding: 'utf8', windowsHide: true });
  if (!bashCheck.error) {
    assert.equal(bashCheck.status, 0, `bash -n start.sh failed: ${bashCheck.stderr}`);
    const cmdCheck = spawnSync('bash', ['-n', cmdPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(cmdCheck.status, 0, `bash -n start.command failed: ${cmdCheck.stderr}`);
  }
});

test('resolve-launch-port never hijacks another workspace instance and auto-selects a free port', async (t) => {
  const { resolveLaunchPort } = require(path.join(APP_ROOT, 'scripts', 'resolve-launch-port.cjs'));
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-port-resolve-'));
  const ownDataDir = path.join(tmpDir, 'data');
  const otherDataDir = path.join(tmpDir, 'other-full-edition');
  fs.mkdirSync(ownDataDir, { recursive: true });
  fs.mkdirSync(otherDataDir, { recursive: true });
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Start a mock workbench belonging to a DIFFERENT directory (simulating personal 3721)
  const otherSrv = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, projectRoot: otherDataDir, buildInfo: { version: '2.0.5' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => otherSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => otherSrv.close(resolve)));
  const otherPort = otherSrv.address().port;

  // 1. Auto-scan starting at otherPort must NOT hijack otherSrv; it must pick a different free port
  const autoRes = await resolveLaunchPort({
    appRoot: tmpDir,
    explicitPortRaw: '',
    startPort: otherPort,
    endPort: otherPort + 10,
  });
  assert.equal(autoRes.action, 'START');
  assert.notEqual(autoRes.port, otherPort, 'Must not hijack a port owned by a different projectRoot');
  assert.ok(autoRes.port > otherPort && autoRes.port <= otherPort + 10);
  assert.match(autoRes.message, /already in use by another workbench instance/);

  // 2. Explicit pinned PORT pointing at otherSrv must return BUSY instead of hijacking
  const pinnedRes = await resolveLaunchPort({
    appRoot: tmpDir,
    explicitPortRaw: String(otherPort),
  });
  assert.equal(pinnedRes.action, 'BUSY');
  assert.equal(pinnedRes.port, otherPort);
  assert.match(pinnedRes.message, /already in use by another workbench instance/);

  // 3. If THIS workspace is already running on a higher port in the scan range, reuse it
  const ownSrv = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, projectRoot: ownDataDir, buildInfo: { edition: 'open_source' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => ownSrv.listen(autoRes.port, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => ownSrv.close(resolve)));

  const reuseRes = await resolveLaunchPort({
    appRoot: tmpDir,
    explicitPortRaw: '',
    startPort: otherPort,
    endPort: otherPort + 10,
  });
  assert.equal(reuseRes.action, 'REUSE');
  assert.equal(reuseRes.port, autoRes.port);
});

test('launcher detects an already-running workbench server for THIS folder via /api/health and exits cleanly', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-launcher-test-'));
  const ownDataDir = path.join(tmpDir, 'data');
  fs.mkdirSync(ownDataDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'scripts'), { recursive: true });
  fs.copyFileSync(
    path.join(APP_ROOT, 'scripts', 'resolve-launch-port.cjs'),
    path.join(tmpDir, 'scripts', 'resolve-launch-port.cjs')
  );
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const srv = http.createServer((req, res) => {
    if (req.url === '/api/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, projectRoot: ownDataDir, buildInfo: { edition: 'open_source' } }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => srv.close(resolve)));
  const port = srv.address().port;

  fs.writeFileSync(path.join(tmpDir, '.env'), `PORT=${port}\n`, 'utf8');

  const cleanEnv = { ...process.env, SRW_NO_OPEN: '1', SRW_NO_PAUSE: '1' };
  delete cleanEnv.PORT;

  if (process.platform === 'win32') {
    const tmpBat = path.join(tmpDir, 'start.bat');
    fs.copyFileSync(path.join(APP_ROOT, 'start.bat'), tmpBat);
    const res = await runProcessAsync('cmd.exe', ['/d', '/c', tmpBat], {
      cwd: tmpDir,
      env: cleanEnv,
      windowsHide: true,
    });
    assert.equal(res.status, 0, `start.bat failed: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stdout, new RegExp(`already running at http://127\\.0\\.0\\.1:${port}`));
  } else {
    const tmpSh = path.join(tmpDir, 'start.sh');
    fs.copyFileSync(path.join(APP_ROOT, 'start.sh'), tmpSh);
    fs.chmodSync(tmpSh, 0o755);
    const res = await runProcessAsync('bash', [tmpSh], {
      cwd: tmpDir,
      env: cleanEnv,
    });
    assert.equal(res.status, 0, `start.sh failed: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stdout, new RegExp(`already running at http://127\\.0\\.0\\.1:${port}`));
  }
});
