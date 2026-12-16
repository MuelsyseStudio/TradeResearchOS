'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const CLI_ENTRY = path.resolve(__dirname, '..', 'bin', 'srw.cjs');
const { handleOpenApiRoutes } = require('./routes/open-api-routes.cjs');

function createMinimalWorkspace(rootDir) {
  const cur = path.join(rootDir, '现行三库');
  fs.mkdirSync(cur, { recursive: true });
  fs.writeFileSync(
    path.join(cur, '方法论卡片库.md'),
    '# 方法论卡片库\n\n<a id="sec-1"></a>\n\n# 第一编 核心框架\n\n<a id="method-001"></a>\n## 卡片 001 | 安全边际与自由现金流估值\n\n- 适用场景：消费与周期龙头估值锚定\n- 核心要点：自由现金流折现与安全边际\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cur, '行业前沿认知库.md'),
    '# 行业前沿认知库\n\n<a id="cog-sec-1"></a>\n\n# 第一编 主线认知\n\n<a id="cognition-001"></a>\n## 认知卡 001 | 2026-12-01 入库 | 算力基础设施与液冷渗透率\n\n- 核心观点：高密度机柜加速液冷渗透。\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(cur, '研判与复盘台账.md'),
    '# 研判与复盘台账\n\n<a id="daily-2026-12-10"></a>\n## 复盘记录 2026-12-10\n\n- 结论：观察算力与消费板块分化，保持仓位纪律。\n',
    'utf8'
  );
  return rootDir;
}

function runSrw(args, env = {}) {
  return spawnSync(process.execPath, [CLI_ENTRY, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      SRW_EDITION: 'personal',
      SRW_CLI_TOKEN: '',
      SRW_MCP_TOKEN: '',
      SRW_OPEN_API_TOKEN: '',
      SRW_URL: '',
      SRW_WORKSPACE: '',
      SRW_MCP_WORKSPACE: '',
      SRW_STATE_DIR: '',
      SRW_DATA_DIR: '',
      ...env,
    },
  });
}

function runSrwAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_ENTRY, ...args], {
      env: {
        ...process.env,
        SRW_EDITION: 'personal',
        SRW_CLI_TOKEN: '',
        SRW_MCP_TOKEN: '',
        SRW_OPEN_API_TOKEN: '',
        SRW_URL: '',
        SRW_WORKSPACE: '',
        SRW_MCP_WORKSPACE: '',
        SRW_STATE_DIR: '',
        SRW_DATA_DIR: '',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('srw CLI: help, version, direct local token lifecycle, KB queries, draft guard & revocation', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-cli-local-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const wsDir = createMinimalWorkspace(path.join(tmp, 'ws'));
  const stateDir = path.join(tmp, 'state');
  const absentStateDir = path.join(tmp, 'never-created-state');
  const cfgPath = path.join(tmp, 'cli-config.json');

  // 1) help & version
  const helpRes = runSrw(['--help']);
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /srw kb search/);
  assert.match(helpRes.stdout, /srw mcp config/);

  // 2) Read command with absent stateDir must fail auth without creating directories
  const unauthRes = runSrw([
    'kb',
    'search',
    '现金流',
    '--workspace',
    wsDir,
    '--state-dir',
    absentStateDir,
    '--config',
    cfgPath,
    '--json',
  ]);
  assert.equal(unauthRes.status, 1);
  const unauthErr = JSON.parse(unauthRes.stderr);
  assert.equal(unauthErr.code, 'APPROVAL_UNAUTHENTICATED');
  assert.equal(fs.existsSync(absentStateDir), false, 'read command must not create stateDir');
  assert.equal(fs.existsSync(cfgPath), false, 'read command must not create cli config');

  // 3) Issue token + --save
  fs.mkdirSync(stateDir, { recursive: true });
  const issueRes = runSrw([
    'token',
    'issue',
    '--label',
    'cli-test',
    '--days',
    '30',
    '--workspace',
    wsDir,
    '--state-dir',
    stateDir,
    '--config',
    cfgPath,
    '--save',
    '--json',
  ]);
  assert.equal(issueRes.status, 0, issueRes.stderr);
  const issued = JSON.parse(issueRes.stdout);
  assert.equal(issued.ok, true);
  assert.ok(issued.token.startsWith('srw_oa_'));
  assert.equal(issued.savedTo, cfgPath);
  assert.ok(fs.existsSync(cfgPath));

  // 3b) Without --days the token defaults to a 30-day lifetime
  const beforeDefaultIssueMs = Date.now();
  const defaultIssueRes = runSrw([
    'token',
    'issue',
    '--label',
    'cli-test-default-ttl',
    '--workspace',
    wsDir,
    '--state-dir',
    stateDir,
    '--json',
  ]);
  assert.equal(defaultIssueRes.status, 0, defaultIssueRes.stderr);
  const defaultIssued = JSON.parse(defaultIssueRes.stdout);
  const defaultTtlDays = (Date.parse(defaultIssued.grant.expiresAt) - beforeDefaultIssueMs) / 86400000;
  assert.ok(defaultTtlDays > 29.9 && defaultTtlDays < 30.1, `default token lifetime should be 30 days, got ${defaultTtlDays}`);

  // 4) Subsequent commands work with ONLY --config (saved token + workspace + stateDir)
  const verifyRes = runSrw(['token', 'verify', '--config', cfgPath, '--json']);
  assert.equal(verifyRes.status, 0, verifyRes.stderr);
  const verified = JSON.parse(verifyRes.stdout);
  assert.equal(verified.ok, true);
  assert.equal(verified.grant.tokenId, issued.grant.tokenId);

  const searchRes = runSrw(['kb', 'search', '自由现金流', '--config', cfgPath, '--json']);
  assert.equal(searchRes.status, 0, searchRes.stderr);
  const searchData = JSON.parse(searchRes.stdout);
  assert.equal(searchData.ok, true);
  assert.ok((searchData.total || 0) >= 1, 'must find matching methodology card');

  const cardRes = runSrw(['card', 'M:001', '--config', cfgPath, '--json']);
  assert.equal(cardRes.status, 0, cardRes.stderr);
  const cardData = JSON.parse(cardRes.stdout);
  assert.equal(cardData.ok, true);
  assert.match(JSON.stringify(cardData), /自由现金流/);

  const reviewRes = runSrw(['review', '--config', cfgPath, '--json']);
  assert.equal(reviewRes.status, 0, reviewRes.stderr);
  const reviewData = JSON.parse(reviewRes.stdout);
  assert.equal(reviewData.ok, true);

  const metaRes = runSrw(['meta', '--config', cfgPath, '--json']);
  assert.equal(metaRes.status, 0, metaRes.stderr);
  const metaData = JSON.parse(metaRes.stdout);
  assert.equal(metaData.tools.length, 11);

  // 5) MCP config generator
  const mcpCfgRes = runSrw(['mcp', 'config', '--client', 'codex', '--config', cfgPath, '--json']);
  assert.equal(mcpCfgRes.status, 0, mcpCfgRes.stderr);
  const mcpCfg = JSON.parse(mcpCfgRes.stdout);
  assert.equal(mcpCfg.ok, true);
  assert.equal(mcpCfg.json.mcpServers['srw-workbench'].command, 'node');
  assert.equal(mcpCfg.json.mcpServers['srw-workbench'].env.SRW_MCP_TOKEN, issued.token);
  assert.match(mcpCfg.codexToml, /\[mcp_servers\.srw-workbench\]/);

  // 6) Revoke token -> immediate denial
  const revokeRes = runSrw(['token', 'revoke', issued.grant.tokenId, '--config', cfgPath, '--json']);
  assert.equal(revokeRes.status, 0, revokeRes.stderr);

  const afterRevoke = runSrw(['kb', 'search', '现金流', '--config', cfgPath, '--json']);
  assert.equal(afterRevoke.status, 1);
  const afterErr = JSON.parse(afterRevoke.stderr);
  assert.equal(afterErr.code, 'APPROVAL_REVOKED');
});

test('srw CLI: HTTP Open API mode (--url) and draft proposal flow', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-cli-http-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const wsDir = createMinimalWorkspace(path.join(tmp, 'ws'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const cfgPath = path.join(tmp, 'http-cli.json');

  const server = http.createServer(async (req, res) => {
    const handled = await handleOpenApiRoutes(req, res, {
      workspaceRoot: wsDir,
      stateDir,
      allowDraft: true,
      requireOnlineApproval: false,
    });
    if (!handled) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'not found' }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections?.();
    return new Promise((resolve) => server.close(resolve));
  });

  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // Issue token via HTTP with --enable-draft & --save
  const issueRes = await runSrwAsync([
    'token',
    'issue',
    '--url',
    baseUrl,
    '--label',
    'http-agent',
    '--scopes',
    'read:kb,propose:draft',
    '--enable-draft',
    '--workspace',
    wsDir,
    '--state-dir',
    stateDir,
    '--config',
    cfgPath,
    '--save',
    '--json',
  ]);
  assert.equal(issueRes.status, 0, issueRes.stderr);
  const issued = JSON.parse(issueRes.stdout);
  assert.ok(issued.token.startsWith('srw_oa_'));

  // Search via HTTP using saved url + token
  const searchRes = await runSrwAsync(['kb', 'search', '液冷', '--config', cfgPath, '--json']);
  assert.equal(searchRes.status, 0, searchRes.stderr);
  const searchData = JSON.parse(searchRes.stdout);
  assert.equal(searchData.ok, true);
  assert.ok((searchData.total || 0) >= 1);

  // Submit draft proposal via HTTP
  const draftRes = await runSrwAsync([
    'draft',
    'submit',
    '--title',
    'CLI 草稿测试',
    '--content',
    '仅写入待审收件箱，不修改正式三库。',
    '--type',
    'cognition_card',
    '--config',
    cfgPath,
    '--json',
  ]);
  assert.equal(draftRes.status, 0, draftRes.stderr);
  const draftData = JSON.parse(draftRes.stdout);
  assert.equal(draftData.ok, true);
  assert.equal(draftData.writesToFormalLibraries, false);

  const listDrafts = await runSrwAsync(['draft', 'list', '--config', cfgPath, '--json']);
  assert.equal(listDrafts.status, 0, listDrafts.stderr);
  const draftListData = JSON.parse(listDrafts.stdout);
  assert.equal(draftListData.proposals.length, 1);
  assert.equal(draftListData.proposals[0].title, 'CLI 草稿测试');
});

test('srw mcp: launches protocol-clean Stdio MCP bridge with saved CLI config token', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-cli-mcp-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const wsDir = createMinimalWorkspace(path.join(tmp, 'ws'));
  const stateDir = path.join(tmp, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const cfgPath = path.join(tmp, 'mcp-cli.json');

  const issueRes = runSrw([
    'token',
    'issue',
    '--label',
    'mcp-stdio-test',
    '--workspace',
    wsDir,
    '--state-dir',
    stateDir,
    '--config',
    cfgPath,
    '--save',
    '--json',
  ]);
  assert.equal(issueRes.status, 0, issueRes.stderr);

  const child = spawn(process.execPath, [CLI_ENTRY, 'mcp', '--config', cfgPath], {
    env: {
      ...process.env,
      SRW_EDITION: 'personal',
      SRW_CLI_TOKEN: '',
      SRW_MCP_TOKEN: '',
      SRW_OPEN_API_TOKEN: '',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  t.after(() => {
    try {
      child.kill();
    } catch {
      // ignore
    }
  });

  let rawOut = '';
  const messages = [];
  let lineBuf = '';
  child.stdout.on('data', (chunk) => {
    const s = chunk.toString('utf8');
    rawOut += s;
    lineBuf += s;
    let idx;
    while ((idx = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (line) messages.push(JSON.parse(line));
    }
  });

  function waitForId(id) {
    return new Promise((resolve, reject) => {
      const deadline = Date.now() + 10000;
      const timer = setInterval(() => {
        const hit = messages.find((m) => m.id === id);
        if (hit) {
          clearInterval(timer);
          resolve(hit);
        } else if (Date.now() > deadline) {
          clearInterval(timer);
          reject(new Error(`Timed out waiting for MCP id=${id}; stdout=${rawOut.slice(0, 300)}`));
        }
      }, 20);
    });
  }

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }) + '\n');
  const initResp = await waitForId(1);
  assert.equal(initResp.result.serverInfo.name, 'srw-workbench-mcp');

  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
  const listResp = await waitForId(2);
  assert.equal(listResp.result.tools.length, 11);

  child.stdin.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'srw_search_kb', arguments: { query: '安全边际' } },
    }) + '\n'
  );
  const callResp = await waitForId(3);
  assert.equal(callResp.result.isError, false);
  assert.ok((callResp.result.structuredContent?.total || 0) >= 1);

  child.stdin.end();
  await new Promise((resolve) => child.once('exit', resolve));
});
