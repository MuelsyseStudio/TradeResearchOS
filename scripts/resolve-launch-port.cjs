'use strict';

/**
 * Resolves the local port for start.bat / start.sh / start.command.
 *
 * Rules:
 * - Never hijack a workbench running from a different projectRoot (e.g. a full personal
 *   instance on 3721 when launching a separate TradeResearchOS directory).
 * - If PORT is explicitly set (env or .env):
 *     - Reuse it if /api/health confirms the same projectRoot is already running there.
 *     - Start on it if free.
 *     - Fail clearly (BUSY) if occupied by a different workspace or app.
 * - If PORT is not explicitly set:
 *     - Scan [startPort..endPort] (default 3721..3750).
 *     - If any port already serves this exact projectRoot, emit `REUSE <port>`.
 *     - Otherwise emit `START <firstFreePort>` (automatically skipping ports occupied
 *       by other workbench instances or apps).
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..');

function normalizePath(p) {
  let resolved = path.resolve(String(p || ''));
  try {
    resolved = fs.realpathSync.native(resolved);
  } catch {
    // Directory may not exist yet on first run before ./data is initialized.
  }
  resolved = resolved.replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveExpectedProjectRoot(appRoot = APP_ROOT) {
  if (process.env.SRW_EXPECTED_PROJECT_ROOT && process.env.SRW_EXPECTED_PROJECT_ROOT.trim()) {
    return path.resolve(process.env.SRW_EXPECTED_PROJECT_ROOT.trim());
  }
  const appPathsFile = path.join(appRoot, 'server', 'app-paths.cjs');
  if (fs.existsSync(appPathsFile)) {
    try {
      const appPaths = require(appPathsFile);
      if (typeof appPaths.getActiveProjectRootReadOnly === 'function') {
        return path.resolve(appPaths.getActiveProjectRootReadOnly());
      }
    } catch {
      // Fall back to SRW_DATA_DIR or ./data
    }
  }
  if (process.env.SRW_DATA_DIR && process.env.SRW_DATA_DIR.trim()) {
    return path.resolve(process.env.SRW_DATA_DIR.trim());
  }
  return path.resolve(appRoot, 'data');
}

function parsePort(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const n = Number(String(raw).trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : NaN;
}

function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
      srv.close(() => resolve(true));
    });
  });
}

async function probeWorkbenchHealth(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data || typeof data !== 'object' || !data.buildInfo || typeof data.projectRoot !== 'string') {
      return null;
    }
    return {
      projectRoot: data.projectRoot,
      buildInfo: data.buildInfo,
    };
  } catch {
    return null;
  }
}

async function resolveLaunchPort({
  appRoot = APP_ROOT,
  explicitPortRaw = process.env.PORT,
  startPort = parsePort(process.env.SRW_LAUNCH_START_PORT) || 3721,
  endPort = parsePort(process.env.SRW_LAUNCH_END_PORT) || 3750,
} = {}) {
  const expectedRoot = resolveExpectedProjectRoot(appRoot);
  const expectedNorm = normalizePath(expectedRoot);
  const explicitPort = parsePort(explicitPortRaw);

  if (Number.isNaN(explicitPort)) {
    return {
      action: 'ERROR',
      port: null,
      message: `[Error] Invalid PORT value: ${explicitPortRaw}. Expected an integer between 1 and 65535.`,
    };
  }

  if (explicitPort !== null) {
    const free = await isPortFree(explicitPort);
    if (free) {
      return { action: 'START', port: explicitPort, expectedRoot, message: '' };
    }
    const health = await probeWorkbenchHealth(explicitPort);
    if (health && normalizePath(health.projectRoot) === expectedNorm) {
      return { action: 'REUSE', port: explicitPort, expectedRoot, message: '' };
    }
    const owner = health ? `another workbench instance (${health.projectRoot})` : 'another application';
    return {
      action: 'BUSY',
      port: explicitPort,
      expectedRoot,
      message: `[Error] Port ${explicitPort} is already in use by ${owner}. Set a different PORT or unset PORT to auto-select a free port.`,
    };
  }

  const lo = Math.min(startPort, endPort);
  const hi = Math.max(startPort, endPort);
  let firstFree = null;
  let defaultOwner = null;

  for (let p = lo; p <= hi; p += 1) {
    const free = await isPortFree(p);
    if (free) {
      if (firstFree === null) firstFree = p;
      continue;
    }
    const health = await probeWorkbenchHealth(p);
    if (health && normalizePath(health.projectRoot) === expectedNorm) {
      return { action: 'REUSE', port: p, expectedRoot, message: '' };
    }
    if (p === lo) {
      defaultOwner = health ? `another workbench instance (${health.projectRoot})` : 'another application';
    }
  }

  if (firstFree !== null) {
    const notice =
      firstFree !== lo
        ? `[Info] Port ${lo} is already in use by ${defaultOwner || 'another application'}; starting this folder on http://127.0.0.1:${firstFree} instead.`
        : '';
    return { action: 'START', port: firstFree, expectedRoot, message: notice };
  }

  return {
    action: 'BUSY',
    port: lo,
    expectedRoot,
    message: `[Error] All local ports ${lo}-${hi} are currently in use. Set PORT=<free-port> and try again.`,
  };
}

if (require.main === module) {
  resolveLaunchPort()
    .then((res) => {
      if (res.message) process.stderr.write(res.message + '\n');
      if (res.action === 'REUSE' || res.action === 'START') {
        process.stdout.write(`${res.action} ${res.port}\n`);
        process.exit(0);
      }
      if (res.action === 'BUSY') {
        process.stdout.write(`BUSY ${res.port}\n`);
        process.exit(2);
      }
      process.exit(1);
    })
    .catch((err) => {
      process.stderr.write(`[Error] Failed to resolve launch port: ${err?.message || err}\n`);
      process.exit(1);
    });
}

module.exports = {
  normalizePath,
  resolveExpectedProjectRoot,
  resolveLaunchPort,
};
