#!/usr/bin/env node
'use strict';

/**
 * 二级投研 · 三库工作台统一命令行入口（bin/srw.cjs）
 *
 * - 零外部 npm 依赖，纯 Node.js 原生实现；
 * - 默认本地直连（复用 server/open-api-auth.cjs + server/mcp-server.cjs，无需先启 HTTP 服务），
 *   也可通过 --url http://127.0.0.1:3721 或 SRW_URL 走分级 HTTP Open API；
 * - `srw mcp` 顶层第一时间锁定 stdout 并移交 server/mcp-stdio-bridge.cjs，保证 100% 协议洁净；
 * - 所有只读命令严格零建目录、零建文件；仅在显式 `--save` 或 `config set` 时写入 0600 本地配置。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const APP_ROOT = path.resolve(__dirname, '..');
const SERVER_ENTRY = path.join(APP_ROOT, 'server', 'index.cjs');
const DEFAULT_SCOPES = ['read:kb', 'read:market', 'read:research', 'run:backtest'];
const DEFAULT_TOKEN_DAYS = 30;
const DEFAULT_HTTP_URL = 'http://127.0.0.1:3721';

function resolveCliConfigPath(overridePath) {
  if (overridePath && String(overridePath).trim()) {
    return path.resolve(String(overridePath).trim());
  }
  if (process.env.SRW_CLI_CONFIG && process.env.SRW_CLI_CONFIG.trim()) {
    return path.resolve(process.env.SRW_CLI_CONFIG.trim());
  }
  return path.join(os.homedir(), '.srw-cli.json');
}

function readCliConfigReadOnly(configPath) {
  try {
    if (!configPath || !fs.existsSync(configPath)) return {};
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCliConfigAtomic(configPath, data) {
  const dir = path.dirname(configPath);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${configPath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, configPath);
}

// ============================================================================
// 顶层快速分流：`srw mcp` 必须在加载任何业务模块与输出任何内容前接管 stdout
// ============================================================================
function tryRunEarlyMcpStdio(rawArgv) {
  if (rawArgv[0] !== 'mcp') return false;
  const sub = rawArgv[1] || '';
  if (sub === 'config' || sub === 'help' || sub === '--help' || sub === '-h') return false;

  const { checkFeatureEntitlement } = require(path.join(APP_ROOT, 'server', 'entitlement-guard.cjs'));
  const denied = checkFeatureEntitlement('mcp_stdio');
  if (denied) {
    process.stderr.write(`${denied.message || 'Stdio MCP server is not enabled for this edition.'}\n`);
    process.exit(1);
  }

  const mcpArgs = rawArgv.slice(1);
  let configOverride = null;
  let hasExplicitToken = Boolean(process.env.SRW_MCP_TOKEN || process.env.SRW_OPEN_API_TOKEN || process.env.SRW_CLI_TOKEN);
  let hasExplicitWorkspace = Boolean(process.env.SRW_MCP_WORKSPACE || process.env.SRW_WORKSPACE);
  let hasExplicitStateDir = Boolean(process.env.SRW_STATE_DIR);

  const forwarded = ['--mcp'];
  for (let i = 0; i < mcpArgs.length; i++) {
    const a = String(mcpArgs[i] || '');
    if (a === '--config' && mcpArgs[i + 1]) {
      configOverride = mcpArgs[++i];
      continue;
    }
    if (a.startsWith('--config=')) {
      configOverride = a.slice('--config='.length);
      continue;
    }
    if (a === '--token' || a.startsWith('--token=')) hasExplicitToken = true;
    if (a === '--workspace' || a.startsWith('--workspace=')) hasExplicitWorkspace = true;
    if (a === '--state-dir' || a.startsWith('--state-dir=')) hasExplicitStateDir = true;
    forwarded.push(a);
  }

  const saved = readCliConfigReadOnly(resolveCliConfigPath(configOverride));
  if (!hasExplicitToken && typeof saved.token === 'string' && saved.token.trim()) {
    forwarded.push('--token', saved.token.trim());
  }
  if (!hasExplicitWorkspace && typeof saved.workspaceRoot === 'string' && saved.workspaceRoot.trim()) {
    forwarded.push('--workspace', saved.workspaceRoot.trim());
  }
  if (!hasExplicitStateDir && typeof saved.stateDir === 'string' && saved.stateDir.trim()) {
    forwarded.push('--state-dir', saved.stateDir.trim());
  }

  require(path.join(APP_ROOT, 'server', 'mcp-stdio-bridge.cjs')).runCli(forwarded);
  return true;
}

if (require.main === module && tryRunEarlyMcpStdio(process.argv.slice(2))) {
  return;
}

// ============================================================================
// 参数解析器
// ============================================================================

const BOOLEAN_FLAGS = new Set([
  'json',
  'pretty',
  'local',
  'save',
  'help',
  'h',
  'version',
  'v',
  'enable-draft',
  'allow-draft',
  'active-only',
  'include-rebuilt',
  'raw',
]);

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i] || '');
    if (raw === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (raw.startsWith('--')) {
      const body = raw.slice(2);
      const eq = body.indexOf('=');
      if (eq !== -1) {
        const key = body.slice(0, eq);
        const val = body.slice(eq + 1);
        flags[key] = val;
      } else if (BOOLEAN_FLAGS.has(body)) {
        flags[body] = true;
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        flags[body] = argv[++i];
      } else {
        flags[body] = true;
      }
      continue;
    }
    if (raw === '-h') {
      flags.help = true;
      continue;
    }
    if (raw === '-v') {
      flags.version = true;
      continue;
    }
    positionals.push(raw);
  }
  return { positionals, flags };
}

function getPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8'));
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function maskToken(token) {
  if (!token || typeof token !== 'string') return '(未配置)';
  const s = token.trim();
  if (s.length <= 14) return `${s.slice(0, 6)}****`;
  return `${s.slice(0, 12)}…${s.slice(-4)}`;
}

function splitCsv(val) {
  if (!val) return undefined;
  if (Array.isArray(val)) return val.map((x) => String(x).trim()).filter(Boolean);
  const items = String(val)
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);
  return items.length > 0 ? items : undefined;
}

function toOptionalInt(val) {
  if (val === undefined || val === null || val === '' || val === true) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? Math.trunc(n) : undefined;
}

function toOptionalNum(val) {
  if (val === undefined || val === null || val === '' || val === true) return undefined;
  const n = Number(val);
  return Number.isFinite(n) ? n : undefined;
}

function resolveRuntimeContext(flags) {
  const configPath = resolveCliConfigPath(flags.config);
  const saved = readCliConfigReadOnly(configPath);
  const workspaceRoot =
    (typeof flags.workspace === 'string' && flags.workspace.trim()) ||
    (process.env.SRW_WORKSPACE && process.env.SRW_WORKSPACE.trim()) ||
    (process.env.SRW_MCP_WORKSPACE && process.env.SRW_MCP_WORKSPACE.trim()) ||
    (typeof saved.workspaceRoot === 'string' && saved.workspaceRoot.trim()) ||
    undefined;
  const stateDir =
    (typeof flags['state-dir'] === 'string' && flags['state-dir'].trim()) ||
    (process.env.SRW_STATE_DIR && process.env.SRW_STATE_DIR.trim()) ||
    (typeof saved.stateDir === 'string' && saved.stateDir.trim()) ||
    undefined;
  const dataDir =
    (typeof flags['data-dir'] === 'string' && flags['data-dir'].trim()) ||
    (process.env.SRW_QUANT_DATA_DIR && process.env.SRW_QUANT_DATA_DIR.trim()) ||
    undefined;
  const runsDir =
    (typeof flags['runs-dir'] === 'string' && flags['runs-dir'].trim()) ||
    undefined;
  const token =
    (typeof flags.token === 'string' && flags.token.trim()) ||
    (process.env.SRW_CLI_TOKEN && process.env.SRW_CLI_TOKEN.trim()) ||
    (process.env.SRW_MCP_TOKEN && process.env.SRW_MCP_TOKEN.trim()) ||
    (process.env.SRW_OPEN_API_TOKEN && process.env.SRW_OPEN_API_TOKEN.trim()) ||
    (typeof saved.token === 'string' && saved.token.trim()) ||
    '';
  const explicitUrl =
    (typeof flags.url === 'string' && flags.url.trim()) ||
    (process.env.SRW_URL && process.env.SRW_URL.trim()) ||
    (!flags.local && typeof saved.url === 'string' && saved.url.trim()) ||
    '';
  const url = flags.local ? '' : explicitUrl.replace(/\/+$/, '');
  const allowDraft = Boolean(
    flags['enable-draft'] ||
      flags['allow-draft'] ||
      /^(1|true|yes|on)$/i.test(String(process.env.SRW_MCP_ENABLE_DRAFT || '')) ||
      /^(1|true|yes|on)$/i.test(String(process.env.SRW_OPEN_API_ENABLE_DRAFT || ''))
  );

  return {
    configPath,
    saved,
    workspaceRoot: workspaceRoot ? path.resolve(workspaceRoot) : undefined,
    stateDir: stateDir ? path.resolve(stateDir) : undefined,
    dataDir: dataDir ? path.resolve(dataDir) : undefined,
    runsDir: runsDir ? path.resolve(runsDir) : undefined,
    token,
    url,
    allowDraft,
    json: Boolean(flags.json),
    pretty: Boolean(flags.pretty),
  };
}

// ============================================================================
// HTTP Open API 客户端 & 本地直连执行器
// ============================================================================

async function requestHttpJson(baseUrl, method, reqPath, { token = '', body = null, localClient = false } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (localClient) headers['X-SRW-Client'] = 'workbench';
  if (body !== null && body !== undefined) headers['Content-Type'] = 'application/json';

  let resp;
  try {
    resp = await fetch(`${baseUrl}${reqPath}`, {
      method,
      headers,
      body: body !== null && body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw Object.assign(new Error(`无法连接工作台服务 ${baseUrl}: ${err?.message || err}`), {
      code: 'CONNECTION_FAILED',
      statusCode: 503,
    });
  }

  let data;
  try {
    data = await resp.json();
  } catch {
    data = { ok: false, error: `服务端返回非 JSON 响应 (HTTP ${resp.status})` };
  }
  if (!resp.ok || data?.ok === false) {
    throw Object.assign(new Error(data?.error || `请求失败 (HTTP ${resp.status})`), {
      code: data?.code || `HTTP_${resp.status}`,
      statusCode: resp.status,
      payload: data,
    });
  }
  return data;
}

function loadServerAuthAndMcp() {
  const openApiAuth = require(path.join(APP_ROOT, 'server', 'open-api-auth.cjs'));
  const mcpServer = require(path.join(APP_ROOT, 'server', 'mcp-server.cjs'));
  return { openApiAuth, mcpServer };
}

async function runToolDirect(ctx, toolName, requiredScope, args) {
  const { openApiAuth, mcpServer } = loadServerAuthAndMcp();
  const workspace = openApiAuth.resolveWorkspaceContextReadOnly({
    workspaceRoot: ctx.workspaceRoot,
    stateDir: ctx.stateDir,
  });
  const auth = await openApiAuth.authorizeScopedAccess({
    token: ctx.token,
    channel: 'open_api',
    requiredScope,
    workspaceId: workspace.workspaceId,
    workspaceRoot: workspace.workspaceRoot,
    stateDir: workspace.stateDir,
    allowDraft: ctx.allowDraft,
  });
  if (!auth.allowed) {
    const hint =
      auth.code === 'APPROVAL_UNAUTHENTICATED'
        ? '\n提示：可先执行 `srw token issue --save` 签发并保存本机令牌，或传入 `--token <token>`。'
        : '';
    throw Object.assign(new Error(`${auth.error || '鉴权拒绝'}${hint}`), {
      code: auth.code || 'AUTH_DENIED',
      statusCode: auth.statusCode || 403,
      payload: auth,
    });
  }
  const runner = mcpServer.createWorkbenchToolExecutors({});
  const result = await runner.execute(toolName, args, {
    workspace: auth.workspace,
    grant: auth.grant,
    license: auth.license,
    channel: 'open_api',
    dataDir: ctx.dataDir,
    runsDir: ctx.runsDir,
  });
  if (result && result.ok === false) {
    throw Object.assign(new Error(result.error || '工具执行失败'), {
      code: result.code || 'TOOL_ERROR',
      statusCode: result.statusCode || 500,
      payload: result,
    });
  }
  return result;
}

function buildQuery(params) {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.set(k, Array.isArray(v) ? v.join(',') : String(v));
  }
  const qs = sp.toString();
  return qs ? `?${qs}` : '';
}

// ============================================================================
// MCP 配置生成器（Antigravity / Codex / Claude / Cursor）
// ============================================================================

function buildMcpConfigBundle({ serverName = 'srw-workbench', workspaceRoot, stateDir, token, allowDraft = false }) {
  const args = [SERVER_ENTRY, '--mcp'];
  if (workspaceRoot) args.push('--workspace', workspaceRoot);
  if (stateDir) args.push('--state-dir', stateDir);
  if (allowDraft) args.push('--enable-draft');

  const env = {
    SRW_MCP_TOKEN: token || '<YOUR_SRW_TOKEN>',
  };
  if (allowDraft) env.SRW_MCP_ENABLE_DRAFT = '1';

  const jsonServerEntry = {
    command: 'node',
    args,
    env,
  };

  const jsonWrapped = {
    mcpServers: {
      [serverName]: jsonServerEntry,
    },
  };

  const tomlString = (v) => `'${String(v).replace(/'/g, "''")}'`;
  const codexLines = [
    `[mcp_servers.${serverName}]`,
    `command = "node"`,
    `args = [${args.map((a) => tomlString(a)).join(', ')}]`,
    ``,
    `[mcp_servers.${serverName}.env]`,
    `SRW_MCP_TOKEN = "${String(env.SRW_MCP_TOKEN).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`,
  ];
  if (allowDraft) {
    codexLines.push(`SRW_MCP_ENABLE_DRAFT = "1"`);
  }

  return {
    serverName,
    mcpEntry: SERVER_ENTRY,
    workspaceRoot: workspaceRoot || null,
    stateDir: stateDir || null,
    allowDraft,
    json: jsonWrapped,
    codexToml: codexLines.join('\n'),
  };
}

// ============================================================================
// 人类可读输出格式器
// ============================================================================

function printOutput(ctx, payload, humanFormatter) {
  if (ctx.json || ctx.pretty || !humanFormatter) {
    const text = ctx.pretty ? JSON.stringify(payload, null, 2) : JSON.stringify(payload);
    process.stdout.write(`${text}\n`);
    return;
  }
  const rendered = humanFormatter(payload);
  process.stdout.write(rendered.endsWith('\n') ? rendered : `${rendered}\n`);
}

function printHelp() {
  const version = getPackageVersion();
  const text = `二级投研 · 三库工作台统一 CLI (srw v${version})

用法:
  srw <命令> [子命令] [选项]

核心投研命令:
  srw kb search <关键词> [--kinds methodology,cognition,conflict] [--ticker 标的] [--limit 15]
  srw card <编号> [--kind methodology|cognition]      (别名: srw kb card)
  srw anchors [--status open|due] [--as-of YYYY-MM-DD] [--limit 50]
  srw review [--date YYYY-MM-DD] [--limit 5]          (别名: srw daily-review)
  srw quote <标的> [--tf 1d|1w|60m|15m] [--limit 60] [--as-of YYYY-MM-DD]
  srw temp [--index 代码] [--as-of YYYY-MM-DD]        (别名: srw temperature)
  srw company <标的或名称> [--view summary|annual|valuation]
  srw qa [--symbol 标的] [--as-of YYYY-MM-DD] [--limit 50]
  srw backtest list [--as-of YYYY-MM-DD] [--limit 50]
  srw backtest evidence <runId>
  srw backtest run --spec <spec.json> | --strategy-id <id> --start YYYY-MM-DD --end YYYY-MM-DD
  srw draft list [--limit 50]
  srw draft submit --title <标题> (--content <正文> | --file <路径>) [--type cognition_card] [--enable-draft]

令牌、MCP 与配置:
  srw health                                          检查本地工作空间、令牌与 3721 服务健康状态
  srw meta                                            查看 Open API 能力矩阵与当前令牌权限
  srw token issue [--label 名称] [--scopes ...] [--days 30] [--enable-draft] [--save]
  srw token list [--active-only]
  srw token verify
  srw token revoke <tokenId> [--reason 原因]
  srw mcp [--workspace 目录] [--token 令牌] [--enable-draft]
  srw mcp config [--client antigravity|codex|claude|cursor|all] [--enable-draft]
  srw config show | set [--token ...] [--url ...] [--workspace ...] | clear
  srw quant <quant_engine 参数...>                    透传调用 Python quant_engine CLI

全局选项:
  --json                 输出单行标准 JSON（适合脚本/Agent 管道解析）
  --pretty               输出缩进格式化 JSON
  --url <http://...>     走运行中的工作台 HTTP Open API（默认本地直连，免启服务）
  --local                强制使用本地直连模式
  --token <srw_oa_...>   显式指定访问令牌（默认读取 SRW_CLI_TOKEN / ~/.srw-cli.json）
  --workspace <目录>     显式指定三库工作空间根目录
  --state-dir <目录>     显式指定状态目录
  --config <路径>        指定 CLI 配置文件路径（默认 ~/.srw-cli.json）
`;
  process.stdout.write(text);
}

// ============================================================================
// 主命令路由
// ============================================================================

async function runCli(argv = process.argv.slice(2)) {
  const { positionals, flags } = parseArgs(argv);
  const cmd = positionals[0] || '';

  if (flags.version && !cmd) {
    process.stdout.write(`${getPackageVersion()}\n`);
    return 0;
  }
  if (!cmd || cmd === 'help' || (flags.help && positionals.length === 0)) {
    printHelp();
    return 0;
  }

  // `srw quant ...` 透传 Python quant_engine CLI（优先使用项目内置 .venv）
  if (cmd === 'quant') {
    const rawIdx = argv.indexOf('quant');
    const passArgs = rawIdx >= 0 ? argv.slice(rawIdx + 1) : positionals.slice(1);
    const venvWin = path.join(APP_ROOT, 'quant_engine', '.venv', 'Scripts', 'python.exe');
    const venvPosix = path.join(APP_ROOT, 'quant_engine', '.venv', 'bin', 'python');
    const pyBin =
      process.env.SRW_PYTHON_BIN ||
      (fs.existsSync(venvWin) ? venvWin : fs.existsSync(venvPosix) ? venvPosix : 'python');
    const res = spawnSync(pyBin, ['-m', 'quant_engine', ...passArgs], {
      cwd: path.join(APP_ROOT, 'quant_engine'),
      stdio: 'inherit',
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });
    if (res.error) {
      throw Object.assign(new Error(`调用 Python quant_engine 失败: ${res.error.message}`), {
        code: 'QUANT_CLI_ERROR',
      });
    }
    return res.status ?? 0;
  }

  const ctx = resolveRuntimeContext(flags);

  // ---------------- health ----------------
  if (cmd === 'health') {
    const { openApiAuth } = loadServerAuthAndMcp();
    const ws = openApiAuth.resolveWorkspaceContextReadOnly({
      workspaceRoot: ctx.workspaceRoot,
      stateDir: ctx.stateDir,
    });
    const probeUrl = ctx.url || DEFAULT_HTTP_URL;
    let httpHealth = { reachable: false, url: probeUrl };
    try {
      const resp = await fetch(`${probeUrl}/api/health`);
      const body = await resp.json();
      httpHealth = {
        reachable: resp.ok && Boolean(body?.ok),
        url: probeUrl,
        status: resp.status,
        projectRoot: body?.projectRoot || null,
        kbMode: body?.kbMode || null,
        degraded: Boolean(body?.degraded),
      };
    } catch (err) {
      httpHealth = { reachable: false, url: probeUrl, error: err?.message || 'unreachable' };
    }

    let tokenStatus = { configured: Boolean(ctx.token), valid: false, scopes: [], expiresAt: null };
    if (ctx.token) {
      const auth = await openApiAuth.authorizeScopedAccess({
        token: ctx.token,
        channel: 'open_api',
        requiredScope: null,
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        stateDir: ws.stateDir,
        allowDraft: ctx.allowDraft,
      });
      tokenStatus = {
        configured: true,
        valid: Boolean(auth.allowed),
        code: auth.code,
        tokenPrefix: maskToken(ctx.token),
        scopes: auth.grant?.scopes || [],
        expiresAt: auth.grant?.expiresAt || null,
        error: auth.allowed ? null : auth.error,
      };
    }

    const payload = {
      ok: true,
      version: getPackageVersion(),
      mode: ctx.url ? 'http' : 'local',
      appRoot: APP_ROOT,
      mcpEntry: SERVER_ENTRY,
      workspaceId: ws.workspaceId,
      workspaceRoot: ws.workspaceRoot,
      stateDir: ws.stateDir,
      configPath: ctx.configPath,
      token: tokenStatus,
      httpServer: httpHealth,
    };
    printOutput(ctx, payload, (p) => {
      const lines = [
        `三库工作台 CLI v${p.version} (${p.mode === 'http' ? `HTTP ${p.httpServer.url}` : '本地直连模式'})`,
        `- 程序目录: ${p.appRoot}`,
        `- 工作空间: ${p.workspaceRoot} (${p.workspaceId})`,
        `- 令牌状态: ${p.token.configured ? (p.token.valid ? `有效 (${p.token.tokenPrefix} · scopes: ${p.token.scopes.join(', ')})` : `无效 (${p.token.code}: ${p.token.error})`) : '未配置（执行 `srw token issue --save` 即可一键生成）'}`,
        `- 本机服务: ${p.httpServer.reachable ? `在线 ${p.httpServer.url} (kbMode=${p.httpServer.kbMode || 'unknown'})` : `未检测到 ${p.httpServer.url}（本地直连命令仍可正常使用）`}`,
      ];
      return lines.join('\n');
    });
    return 0;
  }

  // ---------------- config ----------------
  if (cmd === 'config') {
    const sub = positionals[1] || 'show';
    if (sub === 'show') {
      const payload = {
        ok: true,
        configPath: ctx.configPath,
        exists: fs.existsSync(ctx.configPath),
        token: maskToken(ctx.saved.token || ''),
        hasToken: Boolean(ctx.saved.token),
        url: ctx.saved.url || null,
        workspaceRoot: ctx.saved.workspaceRoot || null,
        stateDir: ctx.saved.stateDir || null,
        savedAt: ctx.saved.savedAt || null,
      };
      printOutput(ctx, payload, (p) =>
        [
          `配置文件: ${p.configPath} (${p.exists ? '已存在' : '未创建'})`,
          `- token: ${p.token}`,
          `- url: ${p.url || '(默认本地直连)'}`,
          `- workspaceRoot: ${p.workspaceRoot || '(自动识别)'}`,
          `- stateDir: ${p.stateDir || '(自动识别)'}`,
        ].join('\n')
      );
      return 0;
    }
    if (sub === 'clear') {
      const existed = fs.existsSync(ctx.configPath);
      if (existed) fs.unlinkSync(ctx.configPath);
      printOutput(ctx, { ok: true, configPath: ctx.configPath, removed: existed }, (p) =>
        p.removed ? `已清除本地 CLI 配置: ${p.configPath}` : `配置文件不存在，无需清除: ${p.configPath}`
      );
      return 0;
    }
    if (sub === 'set') {
      const next = { ...ctx.saved };
      if (typeof flags.token === 'string' && flags.token.trim()) next.token = flags.token.trim();
      if (typeof flags.url === 'string') next.url = flags.url.trim() || undefined;
      if (typeof flags.workspace === 'string') next.workspaceRoot = flags.workspace.trim() ? path.resolve(flags.workspace.trim()) : undefined;
      if (typeof flags['state-dir'] === 'string') next.stateDir = flags['state-dir'].trim() ? path.resolve(flags['state-dir'].trim()) : undefined;
      next.savedAt = new Date().toISOString();
      writeCliConfigAtomic(ctx.configPath, next);
      printOutput(ctx, { ok: true, configPath: ctx.configPath, savedAt: next.savedAt }, (p) =>
        `已保存 CLI 配置至 ${p.configPath}`
      );
      return 0;
    }
    throw Object.assign(new Error(`未知 config 子命令: ${sub}（可选 show / set / clear）`), { code: 'INVALID_SUBCOMMAND' });
  }

  // ---------------- mcp config ----------------
  if (cmd === 'mcp') {
    const sub = positionals[1] || '';
    if (sub !== 'config') {
      printHelp();
      return 0;
    }
    const { openApiAuth } = loadServerAuthAndMcp();
    const ws = openApiAuth.resolveWorkspaceContextReadOnly({
      workspaceRoot: ctx.workspaceRoot,
      stateDir: ctx.stateDir,
    });
    const client = String(flags.client || 'all').trim().toLowerCase();
    const serverName = String(flags.name || 'srw-workbench').trim();
    const bundle = buildMcpConfigBundle({
      serverName,
      workspaceRoot: ws.workspaceRoot,
      stateDir: ctx.stateDir,
      token: ctx.token,
      allowDraft: ctx.allowDraft,
    });
    printOutput(ctx, { ok: true, client, ...bundle }, (b) => {
      if (client === 'codex') return b.codexToml;
      if (['antigravity', 'claude', 'cursor', 'json'].includes(client)) {
        return JSON.stringify(b.json, null, 2);
      }
      return [
        '# Antigravity / Claude / Cursor (JSON mcpServers):',
        JSON.stringify(b.json, null, 2),
        '',
        '# Codex (~/.codex/config.toml):',
        b.codexToml,
      ].join('\n');
    });
    return 0;
  }

  // ---------------- token management ----------------
  if (cmd === 'token') {
    const sub = positionals[1] || 'list';
    if (sub === 'issue') {
      const scopes = splitCsv(flags.scopes) || [...DEFAULT_SCOPES];
      if (ctx.allowDraft && !scopes.includes('propose:draft') && !flags.scopes) {
        scopes.push('propose:draft');
      }
      const days = toOptionalNum(flags.days);
      const ttlSeconds = toOptionalInt(flags.ttl) || (days ? Math.round(days * 86400) : DEFAULT_TOKEN_DAYS * 86400);
      const label = String(flags.label || 'srw-cli').trim();

      let issued;
      if (ctx.url) {
        issued = await requestHttpJson(ctx.url, 'POST', '/api/open/v1/tokens', {
          localClient: true,
          body: { label, scopes, ttlSeconds },
        });
      } else {
        const { openApiAuth } = loadServerAuthAndMcp();
        issued = openApiAuth.issueScopedToken(
          { label, scopes, ttlSeconds },
          {
            workspaceRoot: ctx.workspaceRoot,
            stateDir: ctx.stateDir,
            allowDraft: ctx.allowDraft,
          }
        );
      }

      let savedPath = null;
      if (flags.save) {
        const { openApiAuth } = loadServerAuthAndMcp();
        const ws = openApiAuth.resolveWorkspaceContextReadOnly({
          workspaceRoot: ctx.workspaceRoot,
          stateDir: ctx.stateDir,
        });
        const nextCfg = {
          ...ctx.saved,
          token: issued.token,
          tokenId: issued.grant?.tokenId || null,
          workspaceId: ws.workspaceId,
          workspaceRoot: ws.workspaceRoot,
          ...(ctx.stateDir ? { stateDir: ctx.stateDir } : {}),
          ...(ctx.url ? { url: ctx.url } : {}),
          savedAt: new Date().toISOString(),
        };
        writeCliConfigAtomic(ctx.configPath, nextCfg);
        savedPath = ctx.configPath;
      }

      const payload = { ...issued, savedTo: savedPath };
      printOutput(ctx, payload, (p) =>
        [
          `已签发工作台访问令牌（仅显示一次，请妥善保存）:`,
          `- tokenId: ${p.grant?.tokenId}`,
          `- token:   ${p.token}`,
          `- label:   ${p.grant?.label || '(无)'}`,
          `- scopes:  ${(p.grant?.scopes || []).join(', ')}`,
          `- 到期时间: ${p.grant?.expiresAt}`,
          ...(p.savedTo ? [`- 已保存至: ${p.savedTo}（后续 srw 命令免传 --token）`] : [`- 提示: 加上 --save 可自动保存到 ~/.srw-cli.json`]),
        ].join('\n')
      );
      return 0;
    }

    if (sub === 'list') {
      const includeRevoked = !flags['active-only'];
      let listed;
      if (ctx.url) {
        listed = await requestHttpJson(
          ctx.url,
          'GET',
          `/api/open/v1/tokens${buildQuery({ includeRevoked: includeRevoked ? 'true' : 'false' })}`
        );
      } else {
        const { openApiAuth } = loadServerAuthAndMcp();
        const ws = openApiAuth.resolveWorkspaceContextReadOnly({
          workspaceRoot: ctx.workspaceRoot,
          stateDir: ctx.stateDir,
        });
        const ent = openApiAuth.checkScopedEntitlement({ channel: 'open_api', stateDir: ws.stateDir });
        if (!ent.allowed) throw Object.assign(new Error(ent.error || '当前版本未解锁'), { code: ent.code });
        const raw = openApiAuth.listScopedTokens({
          workspaceRoot: ws.workspaceRoot,
          stateDir: ws.stateDir,
          includeRevoked,
        });
        listed = { ok: true, workspaceId: ws.workspaceId, grants: raw.grants };
      }

      printOutput(ctx, listed, (p) => {
        const grants = Array.isArray(p.grants) ? p.grants : [];
        if (grants.length === 0) return `当前工作空间 (${p.workspaceId}) 暂无已签发令牌。`;
        const lines = [`当前工作空间 (${p.workspaceId}) 共 ${grants.length} 条令牌：`];
        for (const g of grants) {
          const status = g.revokedAt ? '已撤销' : g.expired ? '已过期' : '生效中';
          lines.push(
            `- ${g.tokenId} [${status}] ${g.tokenPrefix}… | label=${g.label || '-'} | scopes=${(g.scopes || []).join(',')} | exp=${String(g.expiresAt || '').slice(0, 19)}`
          );
        }
        return lines.join('\n');
      });
      return 0;
    }

    if (sub === 'verify') {
      let verified;
      if (ctx.url) {
        verified = await requestHttpJson(ctx.url, 'GET', '/api/open/v1/tokens/verify', { token: ctx.token });
      } else {
        const { openApiAuth } = loadServerAuthAndMcp();
        const ws = openApiAuth.resolveWorkspaceContextReadOnly({
          workspaceRoot: ctx.workspaceRoot,
          stateDir: ctx.stateDir,
        });
        const auth = await openApiAuth.authorizeScopedAccess({
          token: ctx.token,
          channel: 'open_api',
          requiredScope: null,
          workspaceId: ws.workspaceId,
          workspaceRoot: ws.workspaceRoot,
          stateDir: ws.stateDir,
          allowDraft: ctx.allowDraft,
        });
        if (!auth.allowed) {
          throw Object.assign(new Error(auth.error || '令牌校验失败'), { code: auth.code, statusCode: auth.statusCode });
        }
        verified = { ok: true, approvalState: auth.approvalState, workspaceId: auth.workspace.workspaceId, grant: auth.grant };
      }
      printOutput(ctx, verified, (p) =>
        `令牌有效 | tokenId=${p.grant?.tokenId} | workspace=${p.workspaceId} | scopes=${(p.grant?.scopes || []).join(', ')} | exp=${p.grant?.expiresAt}`
      );
      return 0;
    }

    if (sub === 'revoke') {
      const tokenId = positionals[2] || flags.id;
      if (!tokenId) throw Object.assign(new Error('请提供要撤销的 tokenId，例如: srw token revoke oat_xxx'), { code: 'MISSING_TOKEN_ID' });
      const reason = String(flags.reason || 'revoked_via_srw_cli');
      let revoked;
      if (ctx.url) {
        revoked = await requestHttpJson(ctx.url, 'POST', `/api/open/v1/tokens/${encodeURIComponent(tokenId)}/revoke`, {
          localClient: true,
          body: { reason },
        });
      } else {
        const { openApiAuth } = loadServerAuthAndMcp();
        revoked = openApiAuth.revokeScopedToken(tokenId, reason, {
          workspaceRoot: ctx.workspaceRoot,
          stateDir: ctx.stateDir,
        });
      }
      printOutput(ctx, revoked, (p) => `已撤销令牌 ${p.grant?.tokenId || tokenId}（原因: ${reason}）`);
      return 0;
    }

    throw Object.assign(new Error(`未知 token 子命令: ${sub}（可选 issue / list / verify / revoke）`), { code: 'INVALID_SUBCOMMAND' });
  }

  // ---------------- meta ----------------
  if (cmd === 'meta') {
    let data;
    if (ctx.url) {
      data = await requestHttpJson(ctx.url, 'GET', '/api/open/v1/meta', { token: ctx.token });
    } else {
      const { openApiAuth, mcpServer } = loadServerAuthAndMcp();
      const ws = openApiAuth.resolveWorkspaceContextReadOnly({
        workspaceRoot: ctx.workspaceRoot,
        stateDir: ctx.stateDir,
      });
      const auth = await openApiAuth.authorizeScopedAccess({
        token: ctx.token,
        channel: 'open_api',
        requiredScope: null,
        workspaceId: ws.workspaceId,
        workspaceRoot: ws.workspaceRoot,
        stateDir: ws.stateDir,
        allowDraft: ctx.allowDraft,
      });
      if (!auth.allowed) throw Object.assign(new Error(auth.error || '鉴权失败'), { code: auth.code, statusCode: auth.statusCode });
      data = {
        ok: true,
        workspaceId: auth.workspace.workspaceId,
        draftEnabled: ctx.allowDraft,
        scopes: openApiAuth.OPEN_API_SCOPES,
        grantedScopes: auth.grant.scopes,
        tools: mcpServer.getExposedMcpTools({ allowDraft: ctx.allowDraft }).map((t) => ({
          name: t.name,
          scope: t.annotations.requiredScope,
          readOnly: t.annotations.readOnlyHint,
        })),
      };
    }
    printOutput(ctx, data, (p) => {
      const lines = [
        `工作空间: ${p.workspaceId} | 草稿提案: ${p.draftEnabled ? '已开启' : '关闭'} | 已授权 Scope: ${(p.grantedScopes || []).join(', ')}`,
        `可用工具 (${(p.tools || []).length} 个):`,
      ];
      for (const t of p.tools || []) {
        lines.push(`- ${t.name} [${t.scope}] (${t.readOnly ? '只读' : '执行/写入'})`);
      }
      return lines.join('\n');
    });
    return 0;
  }

  // ---------------- KB: search / card / anchors / review ----------------
  if (cmd === 'kb') {
    const sub = positionals[1] || '';
    if (sub === 'search') {
      const query = positionals.slice(2).join(' ') || String(flags.query || flags.q || '');
      const kinds = splitCsv(flags.kinds);
      const ticker = flags.ticker ? String(flags.ticker) : undefined;
      const limit = toOptionalInt(flags.limit);
      const data = ctx.url
        ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/kb/search${buildQuery({ query, kinds, ticker, limit })}`, {
            token: ctx.token,
          })
        : await runToolDirect(ctx, 'srw_search_kb', 'read:kb', { query, kinds, ticker, limit });
      printOutput(ctx, data, (p) => {
        const items = p.items || p.results || [];
        const lines = [`三库检索「${query || '*'}」命中 ${p.total ?? items.length} 条（返回 ${items.length} 条）：`];
        for (const it of items) {
          const id = it.cardId || it.id || it.code || '-';
          const kind = it.kind || it.library || '';
          const title = it.title || it.name || it.summary || '';
          lines.push(`- [${id}${kind ? ` · ${kind}` : ''}] ${title}`);
        }
        return lines.join('\n');
      });
      return 0;
    }
    if (sub === 'card') {
      return await handleCardCommand(ctx, positionals[2] || flags.id, flags);
    }
    if (sub === 'anchors') {
      return await handleAnchorsCommand(ctx, flags);
    }
    if (sub === 'review' || sub === 'daily-review') {
      return await handleReviewCommand(ctx, flags);
    }
    throw Object.assign(new Error(`未知 kb 子命令: ${sub}（可选 search / card / anchors / review）`), { code: 'INVALID_SUBCOMMAND' });
  }

  if (cmd === 'card') {
    return await handleCardCommand(ctx, positionals[1] || flags.id, flags);
  }
  if (cmd === 'anchors') {
    return await handleAnchorsCommand(ctx, flags);
  }
  if (cmd === 'review' || cmd === 'daily-review') {
    return await handleReviewCommand(ctx, flags);
  }

  // ---------------- Market: quote / temp ----------------
  if (cmd === 'quote' || cmd === 'kline') {
    const symbol = positionals[1] || flags.symbol;
    if (!symbol) throw Object.assign(new Error('请提供标的代码，例如: srw quote 600519.SH'), { code: 'MISSING_SYMBOL' });
    const timeframe = String(flags.tf || flags.timeframe || '1d');
    const limit = toOptionalInt(flags.limit);
    const asOfDate = flags['as-of'] || flags.asOfDate || undefined;
    const data = ctx.url
      ? await requestHttpJson(
          ctx.url,
          'GET',
          `/api/open/v1/market/quote-kline${buildQuery({ symbol, timeframe, limit, asOfDate })}`,
          { token: ctx.token }
        )
      : await runToolDirect(ctx, 'srw_get_quote_kline', 'read:market', { symbol, timeframe, limit, asOfDate });
    printOutput(ctx, data, (p) => {
      const bars = p.bars || p.klines || [];
      const latest = bars[bars.length - 1];
      const lines = [
        `${p.symbol || symbol} (${p.timeframe || timeframe}) 共 ${bars.length} 根 K 线${p.volumeUnit ? ` · volumeUnit=${p.volumeUnit}` : ''}`,
      ];
      if (latest) {
        lines.push(
          `最新: ${latest.date || latest.time || latest.timestamp} | O=${latest.open} H=${latest.high} L=${latest.low} C=${latest.close} V=${latest.volume}`
        );
      }
      return lines.join('\n');
    });
    return 0;
  }

  if (cmd === 'temp' || cmd === 'temperature') {
    const indexCode = positionals[1] || flags.index || flags.indexCode || undefined;
    const asOfDate = flags['as-of'] || flags.asOfDate || undefined;
    const data = ctx.url
      ? await requestHttpJson(
          ctx.url,
          'GET',
          `/api/open/v1/market/temperature${buildQuery({ indexCode, asOfDate })}`,
          { token: ctx.token }
        )
      : await runToolDirect(ctx, 'srw_get_market_temperature', 'read:market', { indexCode, asOfDate });
    printOutput(ctx, data, (p) => {
      const root = p.data && typeof p.data === 'object' ? p.data : p;
      const groups = Array.isArray(root.groups) ? root.groups : [];
      const flatIndices =
        groups.length > 0
          ? groups.flatMap((g) => (Array.isArray(g.items) ? g.items : []))
          : root.indices || root.items || (root.index ? [root.index] : []);
      const asOf = root.asOfDate || root.resolvedDate || p.asOfDate || '';
      const lines = [`市场温度概览${asOf ? ` (${asOf})` : ''}：`];
      if (flatIndices.length === 0) {
        lines.push('暂无可用指数温度数据（可追加 --json 查看原始返回）。');
      } else {
        for (const row of flatIndices) {
          const code = row.code || row.indexCode || row.symbol || '-';
          const name = row.name || '';
          const dr = row.displayReading && typeof row.displayReading === 'object' ? row.displayReading : null;
          const useDr = Boolean(dr && (dr.mode === 'intraday_live' || dr.mode === 'last_confirmed_close') && dr.temperature != null);
          const temp = useDr ? dr.temperature : (row.temperature ?? row.temp ?? row.score ?? '-');
          const pVal = useDr ? dr.pScore : row.pScore;
          const bVal = useDr ? dr.bScore : row.bScore;
          const fVal = useDr ? dr.fScore : row.fScore;
          const bfStr =
            bVal != null && fVal != null
              ? ` [P=${pVal}/B=${bVal}/F=${fVal}]`
              : bVal != null
              ? ` [P=${pVal}/B=${bVal}/F=待补]`
              : pVal != null
              ? ` [P=${pVal}]`
              : '';
          const modeNote =
            useDr && dr.mode === 'intraday_live'
              ? ' · 盘中实时三因子'
              : useDr && dr.mode === 'last_confirmed_close'
              ? ` · 收盘${dr.date}${dr.livePriceP != null ? `/实时P=${dr.livePriceP}` : ''}`
              : row.breadthStatus === 'timeout'
              ? ' · 广度超时'
              : '';
          const zone = row.tempZoneLabel || row.zone || row.regime || row.band || '';
          const state = row.state ? ` · ${row.state}` : '';
          const pos =
            row.position && Number.isFinite(Number(row.position.executedPosPct))
              ? ` | 参考仓位 ${row.position.executedPosPct}%`
              : '';
          lines.push(`- ${code} ${name}: T=${temp}${bfStr}${zone ? ` (${zone}${state}${modeNote})` : modeNote}${pos}`);
        }
      }
      return lines.join('\n');
    });
    return 0;
  }

  // ---------------- Research: company / qa ----------------
  if (cmd === 'company') {
    const query = positionals.slice(1).join(' ') || flags.query || flags.symbol;
    if (!query) throw Object.assign(new Error('请提供股票代码或公司名称，例如: srw company 600519.SH'), { code: 'MISSING_QUERY' });
    const view = String(flags.view || 'summary');
    const data = ctx.url
      ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/research/company${buildQuery({ query, view })}`, {
          token: ctx.token,
        })
      : await runToolDirect(ctx, 'srw_get_company_research', 'read:research', { query, view });
    printOutput(ctx, data, (p) => JSON.stringify(p, null, 2));
    return 0;
  }

  if (cmd === 'qa') {
    const symbol = positionals[1] || flags.symbol || undefined;
    const asOfDate = flags['as-of'] || flags.asOfDate || undefined;
    const cutoffIso = flags.cutoff || flags.cutoffIso || undefined;
    const includeRebuilt = Boolean(flags['include-rebuilt']);
    const limit = toOptionalInt(flags.limit);
    const data = ctx.url
      ? await requestHttpJson(
          ctx.url,
          'GET',
          `/api/open/v1/research/investor-qa${buildQuery({
            symbol,
            asOfDate,
            cutoffIso,
            includeRebuilt: includeRebuilt ? 'true' : undefined,
            limit,
          })}`,
          { token: ctx.token }
        )
      : await runToolDirect(ctx, 'srw_query_investor_qa', 'read:research', {
          symbol,
          asOfDate,
          cutoffIso,
          includeRebuilt,
          limit,
        });
    printOutput(ctx, data, (p) => {
      const items = p.items || p.records || [];
      const lines = [`互动问答查询命中 ${items.length} 条：`];
      for (const it of items.slice(0, 15)) {
        lines.push(`- [${it.symbol || '-'} ${String(it.first_visible_at || it.published_at || '').slice(0, 10)}] ${String(it.question || it.title || '').slice(0, 80)}`);
      }
      return lines.join('\n');
    });
    return 0;
  }

  // ---------------- Backtest: list / evidence / run ----------------
  if (cmd === 'backtest' || cmd === 'backtests') {
    const sub = positionals[1] || 'list';
    if (sub === 'list') {
      const asOfDate = flags['as-of'] || flags.asOfDate || undefined;
      const limit = toOptionalInt(flags.limit);
      const data = ctx.url
        ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/backtests${buildQuery({ asOfDate, limit })}`, {
            token: ctx.token,
          })
        : await runToolDirect(ctx, 'srw_list_backtests', 'run:backtest', { asOfDate, limit });
      printOutput(ctx, data, (p) => {
        const runs = p.runs || p.items || [];
        if (runs.length === 0) return '当前工作空间暂无回测归档。';
        const lines = [`当前工作空间回测归档 (${runs.length} 条)：`];
        for (const r of runs) {
          lines.push(`- ${r.runId || r.id} | ${r.strategyName || '-'} | ${r.startDate || ''}~${r.endDate || ''}`);
        }
        return lines.join('\n');
      });
      return 0;
    }

    if (sub === 'evidence') {
      const runId = positionals[2] || flags.id || flags.runId;
      if (!runId) throw Object.assign(new Error('请提供回测归档 ID，例如: srw backtest evidence run_xxx'), { code: 'MISSING_RUN_ID' });
      const data = ctx.url
        ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/backtests/${encodeURIComponent(runId)}/evidence`, {
            token: ctx.token,
          })
        : await runToolDirect(ctx, 'srw_get_backtest_evidence', 'run:backtest', { runId });
      printOutput(ctx, data, (p) => JSON.stringify(p, null, 2));
      return 0;
    }

    if (sub === 'run') {
      let spec = {};
      if (flags.spec) {
        spec = JSON.parse(fs.readFileSync(path.resolve(String(flags.spec)), 'utf8'));
      }
      if (flags['strategy-id']) spec.strategyId = String(flags['strategy-id']);
      if (flags['strategy-mode']) spec.strategyMode = String(flags['strategy-mode']);
      if (flags['strategy-name']) spec.strategyName = String(flags['strategy-name']);
      if (flags.market) spec.market = String(flags.market).toUpperCase();
      if (flags.symbols) spec.symbols = splitCsv(flags.symbols);
      if (flags.start || flags.startDate) spec.startDate = String(flags.start || flags.startDate);
      if (flags.end || flags.endDate) spec.endDate = String(flags.end || flags.endDate);
      if (flags.freq) spec.freq = String(flags.freq);
      if (flags.cash) spec.initialCash = toOptionalNum(flags.cash);

      const data = ctx.url
        ? await requestHttpJson(ctx.url, 'POST', '/api/open/v1/backtests/run', {
            token: ctx.token,
            body: spec,
          })
        : await runToolDirect(ctx, 'srw_run_backtest', 'run:backtest', spec);
      printOutput(ctx, data, (p) => JSON.stringify(p, null, 2));
      return 0;
    }

    throw Object.assign(new Error(`未知 backtest 子命令: ${sub}（可选 list / evidence / run）`), { code: 'INVALID_SUBCOMMAND' });
  }

  // ---------------- Draft proposals ----------------
  if (cmd === 'draft' || cmd === 'drafts') {
    const sub = positionals[1] || 'list';
    if (sub === 'list') {
      const limit = toOptionalInt(flags.limit) || 50;
      let data;
      if (ctx.url) {
        data = await requestHttpJson(ctx.url, 'GET', `/api/open/v1/drafts/proposals${buildQuery({ limit })}`, {
          token: ctx.token,
        });
      } else {
        const { openApiAuth } = loadServerAuthAndMcp();
        const ws = openApiAuth.resolveWorkspaceContextReadOnly({
          workspaceRoot: ctx.workspaceRoot,
          stateDir: ctx.stateDir,
        });
        const auth = await openApiAuth.authorizeScopedAccess({
          token: ctx.token,
          channel: 'open_api',
          requiredScope: null,
          workspaceId: ws.workspaceId,
          workspaceRoot: ws.workspaceRoot,
          stateDir: ws.stateDir,
          allowDraft: ctx.allowDraft,
        });
        if (!auth.allowed) throw Object.assign(new Error(auth.error || '鉴权失败'), { code: auth.code, statusCode: auth.statusCode });
        const granted = Array.isArray(auth.grant?.scopes) ? auth.grant.scopes : [];
        if (!granted.includes('read:kb') && !granted.includes('propose:draft')) {
          throw Object.assign(new Error('查看待审草稿需要 read:kb 或 propose:draft 权限'), { code: 'INSUFFICIENT_SCOPE' });
        }
        data = openApiAuth.listPendingDraftProposals({ workspace: auth.workspace, limit });
      }
      printOutput(ctx, data, (p) => {
        const list = p.proposals || [];
        if (list.length === 0) return '当前工作空间待审草稿收件箱为空。';
        const lines = [`待审草稿收件箱 (${list.length} 条)：`];
        for (const item of list) {
          lines.push(`- ${item.proposalId} [${item.proposalType}] ${item.title} (${String(item.createdAt || '').slice(0, 19)})`);
        }
        return lines.join('\n');
      });
      return 0;
    }

    if (sub === 'submit') {
      const title = String(flags.title || '').trim();
      let content = String(flags.content || '').trim();
      if (!content && flags.file) {
        content = fs.readFileSync(path.resolve(String(flags.file)), 'utf8').trim();
      }
      const body = {
        proposalType: String(flags.type || 'cognition_card'),
        title,
        content,
        ...(flags.symbol ? { symbol: String(flags.symbol) } : {}),
        ...(flags.rationale ? { rationale: String(flags.rationale) } : {}),
        ...(flags['card-refs'] ? { cardRefs: splitCsv(flags['card-refs']) } : {}),
      };
      const data = ctx.url
        ? await requestHttpJson(ctx.url, 'POST', '/api/open/v1/drafts/proposals', {
            token: ctx.token,
            body,
          })
        : await runToolDirect(ctx, 'srw_submit_draft_proposal', 'propose:draft', body);
      printOutput(ctx, data, (p) => `已提交待审草稿 ${p.proposal?.proposalId || ''}: ${p.message || '待人工确认'}`);
      return 0;
    }

    throw Object.assign(new Error(`未知 draft 子命令: ${sub}（可选 list / submit）`), { code: 'INVALID_SUBCOMMAND' });
  }

  throw Object.assign(new Error(`未知命令: ${cmd}（运行 \`srw --help\` 查看全部命令）`), { code: 'UNKNOWN_COMMAND' });
}

async function handleCardCommand(ctx, cardId, flags) {
  if (!cardId) throw Object.assign(new Error('请提供卡片编号，例如: srw card M:001'), { code: 'MISSING_CARD_ID' });
  const kind = flags.kind ? String(flags.kind) : undefined;
  const data = ctx.url
    ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/kb/cards/${encodeURIComponent(cardId)}${buildQuery({ kind })}`, {
        token: ctx.token,
      })
    : await runToolDirect(ctx, 'srw_get_card', 'read:kb', { cardId: String(cardId), kind });
  printOutput(ctx, data, (p) => {
    const c = p.card || p;
    const header = `[${c.cardId || c.id || cardId}] ${c.title || ''}`;
    const body = c.content || c.markdown || c.body || JSON.stringify(c, null, 2);
    return `${header}\n\n${body}`;
  });
  return 0;
}

async function handleAnchorsCommand(ctx, flags) {
  const asOfDate = flags['as-of'] || flags.asOfDate || undefined;
  const status = flags.status ? String(flags.status) : undefined;
  const limit = toOptionalInt(flags.limit);
  const data = ctx.url
    ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/kb/anchors${buildQuery({ asOfDate, status, limit })}`, {
        token: ctx.token,
      })
    : await runToolDirect(ctx, 'srw_list_anchors', 'read:kb', { asOfDate, status, limit });
  printOutput(ctx, data, (p) => {
    const items = p.anchors || p.items || [];
    const lines = [`观察锚列表（共 ${p.total ?? items.length} 条，展示 ${items.length} 条）：`];
    for (const a of items) {
      lines.push(`- [${a.status || '-'}] ${a.id || a.anchorId || '-'} ${a.title || a.condition || a.summary || ''}`);
    }
    return lines.join('\n');
  });
  return 0;
}

async function handleReviewCommand(ctx, flags) {
  const date = flags.date ? String(flags.date) : undefined;
  const limit = toOptionalInt(flags.limit);
  const data = ctx.url
    ? await requestHttpJson(ctx.url, 'GET', `/api/open/v1/kb/daily-review${buildQuery({ date, limit })}`, {
        token: ctx.token,
      })
    : await runToolDirect(ctx, 'srw_get_daily_review', 'read:kb', { date, limit });
  printOutput(ctx, data, (p) => {
    const rev = p.review || p.entry || p;
    const title = rev.date ? `每日复盘 (${rev.date})` : '每日复盘';
    const content = rev.content || rev.markdown || rev.body || JSON.stringify(p, null, 2);
    return `${title}\n\n${content}`;
  });
  return 0;
}

if (require.main === module) {
  runCli()
    .then((code) => {
      process.exit(Number.isInteger(code) ? code : 0);
    })
    .catch((err) => {
      const wantsJson = process.argv.includes('--json') || process.argv.includes('--pretty');
      if (wantsJson) {
        process.stderr.write(
          `${JSON.stringify({
            ok: false,
            code: err?.code || 'CLI_ERROR',
            statusCode: err?.statusCode || null,
            error: err?.message || String(err),
          })}\n`
        );
      } else {
        process.stderr.write(`错误 [${err?.code || 'CLI_ERROR'}]: ${err?.message || String(err)}\n`);
      }
      process.exit(1);
    });
}

module.exports = {
  parseArgs,
  resolveCliConfigPath,
  buildMcpConfigBundle,
  runCli,
};
