'use strict';

/**
 * 雪球可视化登录窗口控制器（仅限 personal 个人版本地使用）
 *
 * 工作流：
 *   1. 当用户需要雪球数据但未登录或登录态过期时，点击「弹出雪球登录窗口」；
 *   2. 后端启动一个独立的、真实可见的本机 Edge/Chrome 应用窗口打开 https://xueqiu.com/，
 *      使用独立 profile 目录（位于 %LOCALAPPDATA%/ResearchWorkbench/xueqiu-login-profile，绝不接触工作区）；
 *   3. 用户在真实浏览器窗口内亲自完成登录（微信/App 扫码、手机号验证码或账号密码；如有任何校验由用户本人完成）；
 *   4. 后端仅向自己拉起的这个隔离窗口的 127.0.0.1 本地 CDP 查询 xueqiu.com 的登录 Cookie；
 *   5. 检测到正式登录态后，自动通过 secret-vault AES-256-GCM 静态加密存盘并校验连通性，随即自动关闭登录窗。
 */

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { getEditionInfo } = require('./edition.cjs');
const { saveConfig, testXueqiuConnection } = require('./xueqiu-service.cjs');

let activeSession = null;

function assertPersonalAllowed() {
  const ed = getEditionInfo();
  if (!ed.features.allowCommunityScrapers) {
    const err = new Error('商业版与开源版不支持雪球交互式登录窗口（仅限本地个人研究版）');
    err.code = 'EDITION_FEATURE_DISABLED';
    err.statusCode = 403;
    throw err;
  }
}

function getLoginProfileDir() {
  if (process.env.SRW_XUEQIU_PROFILE_DIR) {
    return path.resolve(process.env.SRW_XUEQIU_PROFILE_DIR);
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'ResearchWorkbench', 'xueqiu-login-profile');
  }
  return path.join(os.homedir(), '.config', 'ResearchWorkbench', 'xueqiu-login-profile');
}

function findInstalledChromiumBrowser() {
  const candidates = [];
  if (process.env.SRW_BROWSER_PATH) {
    candidates.push({ name: 'Custom Browser', path: process.env.SRW_BROWSER_PATH });
  }
  if (process.platform === 'win32') {
    const localApp = process.env.LOCALAPPDATA || '';
    candidates.push(
      { name: 'Microsoft Edge', path: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' },
      { name: 'Microsoft Edge', path: 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe' },
      { name: 'Google Chrome', path: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' },
      { name: 'Google Chrome', path: 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe' },
      ...(localApp
        ? [
            { name: 'Google Chrome', path: path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') },
            { name: 'Microsoft Edge', path: path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') },
          ]
        : [])
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      { name: 'Google Chrome', path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' },
      { name: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge' }
    );
  } else {
    candidates.push(
      { name: 'Google Chrome', path: '/usr/bin/google-chrome' },
      { name: 'Microsoft Edge', path: '/usr/bin/microsoft-edge' },
      { name: 'Chromium', path: '/usr/bin/chromium' },
      { name: 'Chromium', path: '/usr/bin/chromium-browser' }
    );
  }

  for (const c of candidates) {
    try {
      if (c.path && fs.existsSync(c.path)) return c;
    } catch {
      // ignore
    }
  }
  return null;
}

function allocateFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

/**
 * 通过原生 Node WebSocket 向我们拉起的本地 CDP 端口发送单条指令
 */
function cdpSendCommand(wsUrl, method, params = {}, timeoutMs = 3500) {
  return new Promise((resolve, reject) => {
    if (typeof globalThis.WebSocket !== 'function') {
      return reject(new Error('当前 Node 运行时不支持原生 WebSocket'));
    }
    const ws = new globalThis.WebSocket(wsUrl);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try {
        ws.close();
      } catch {
        // ignore
      }
      reject(new Error(`CDP 指令超时 (${method})`));
    }, timeoutMs);

    ws.addEventListener('open', () => {
      try {
        ws.send(JSON.stringify({ id: 1, method, params }));
      } catch (err) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      }
    });

    ws.addEventListener('message', (ev) => {
      if (done) return;
      try {
        const msg = JSON.parse(String(ev.data || ''));
        if (msg.id === 1) {
          done = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {
            // ignore
          }
          if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
          else resolve(msg.result || {});
        }
      } catch {
        // ignore unrelated CDP events
      }
    });

    ws.addEventListener('error', () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(new Error('无法连接本地登录窗口调试通道'));
    });
  });
}

async function fetchCdpWsUrl(cdpPort) {
  // 优先浏览器级 WebSocket（可读取所有 xueqiu.com / stock.xueqiu.com 域 Cookie，含 HttpOnly）
  try {
    const r = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1800) });
    if (r.ok) {
      const v = await r.json();
      if (v?.webSocketDebuggerUrl) return v.webSocketDebuggerUrl;
    }
  } catch {
    // retry via /json/list
  }
  const r2 = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, { signal: AbortSignal.timeout(1800) });
  if (!r2.ok) throw new Error('登录窗口尚未就绪');
  const list = await r2.json();
  const page = Array.isArray(list) ? list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || list[0] : null;
  if (!page?.webSocketDebuggerUrl) throw new Error('未检测到雪球登录页面');
  return page.webSocketDebuggerUrl;
}

async function readXueqiuCookiesFromCdp(cdpPort) {
  const wsUrl = await fetchCdpWsUrl(cdpPort);
  let cookies = [];
  try {
    const res = await cdpSendCommand(wsUrl, 'Storage.getCookies', {}, 3000);
    cookies = Array.isArray(res?.cookies) ? res.cookies : [];
  } catch {
    const res = await cdpSendCommand(wsUrl, 'Network.getAllCookies', {}, 3000);
    cookies = Array.isArray(res?.cookies) ? res.cookies : [];
  }
  return cookies.filter((c) => {
    const dom = String(c?.domain || '').toLowerCase();
    return dom === 'xueqiu.com' || dom.endsWith('.xueqiu.com');
  });
}

/**
 * 精准判定是否已完成「真实用户登录」而非仅访客 Cookie：
 *   - 访客打开雪球首页时就可能获得临时 xq_a_token 和短数字/时间戳 u
 *   - 真实登录后通常会出现 xq_is_login=1，或同时带有 xq_id_token / xq_r_token（或 6~11 位真实用户 UID 且有登录标记）
 */
function evaluateXueqiuLoginCookies(cookies) {
  const byName = new Map();
  // 优先保留精确 xueqiu.com / .xueqiu.com 域名的非空值
  for (const c of cookies || []) {
    if (!c?.name || c.value === undefined || c.value === '') continue;
    const prev = byName.get(c.name);
    if (!prev || String(c.domain || '').includes('xueqiu.com')) {
      byName.set(c.name, String(c.value));
    }
  }

  const xqAToken = byName.get('xq_a_token') || '';
  const xqRToken = byName.get('xq_r_token') || '';
  const xqIdToken = byName.get('xq_id_token') || '';
  const xqIsLogin = byName.get('xq_is_login') || '';
  const rawU = byName.get('u') || '';
  const isRealUid = /^\d{5,11}$/.test(rawU) && rawU !== '0';

  const hasToken = Boolean(xqAToken);
  // 雪球首页对匿名访客也会下发 xq_a_token / xq_id_token / xq_r_token，同时带 xq_is_login=0 与 15 位访客时间戳 u；
  // 严禁把访客 xq_id_token 误判为已登录导致窗口秒关。必须满足 xq_is_login !== '0' 且具备 xq_is_login=1 或真实 5~11 位 UID。
  const isLoggedIn = Boolean(
    hasToken &&
      xqIsLogin !== '0' &&
      (xqIsLogin === '1' || (isRealUid && ((xqIdToken && xqIdToken.length >= 16) || Boolean(xqRToken))))
  );

  const cookieHeader = Array.from(byName.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');

  return {
    cookieCount: byName.size,
    hasToken,
    isLoggedIn,
    userId: isRealUid ? rawU : '',
    cookieHeader,
  };
}

async function closeSessionWindow(session) {
  if (!session) return;
  if (session.pollTimer) {
    clearInterval(session.pollTimer);
    session.pollTimer = null;
  }
  if (session.timeoutTimer) {
    clearTimeout(session.timeoutTimer);
    session.timeoutTimer = null;
  }
  try {
    const wsUrl = await fetchCdpWsUrl(session.cdpPort);
    await cdpSendCommand(wsUrl, 'Browser.close', {}, 1500);
  } catch {
    // fallback to killing child process
  }
  setTimeout(() => {
    try {
      if (session.child && session.child.exitCode === null) {
        session.child.kill();
      }
    } catch {
      // ignore
    }
  }, 450);
}

async function finalizeCapture(session, evalRes) {
  if (!session || session.finalizing) return false;
  session.finalizing = true;
  session.status = 'verifying';
  session.message = '已检测到雪球登录 Cookie，正在加密保存并校验连通性...';

  try {
    saveConfig({
      cookie: evalRes.cookieHeader,
      userId: evalRes.userId || undefined,
      enabled: true,
    });
    const verify = await testXueqiuConnection();
    session.status = 'captured';
    session.userId = verify.userId || evalRes.userId || '';
    session.screenName = verify.screenName || '';
    session.verifyOk = verify.ok;
    session.message = verify.ok
      ? `雪球登录成功${verify.screenName ? `（${verify.screenName}）` : ''}，Cookie 已加密存盘并自动启用`
      : `Cookie 已加密保存（${verify.message}）`;
    session.completedAt = new Date().toISOString();
    await closeSessionWindow(session);
    return true;
  } catch (err) {
    session.finalizing = false;
    session.status = 'error';
    session.error = err.message;
    session.message = `保存雪球 Cookie 失败：${err.message}`;
    return false;
  }
}

function snapshotSession(s) {
  if (!s) {
    return {
      ok: true,
      active: false,
      status: 'idle',
      browserAvailable: Boolean(findInstalledChromiumBrowser()),
      browserName: findInstalledChromiumBrowser()?.name || '',
      message: '',
    };
  }
  return {
    ok: true,
    active: s.status === 'launching' || s.status === 'waiting_login' || s.status === 'verifying',
    sessionId: s.sessionId,
    status: s.status,
    browserAvailable: true,
    browserName: s.browserName,
    startedAt: s.startedAt,
    completedAt: s.completedAt || null,
    detectedCookiesCount: s.detectedCookiesCount || 0,
    hasToken: Boolean(s.hasToken),
    userId: s.userId || '',
    screenName: s.screenName || '',
    verifyOk: s.verifyOk ?? null,
    message: s.message || '',
    error: s.error || '',
  };
}

/**
 * 启动独立可见的雪球登录窗口
 */
async function startXueqiuLoginWindow(options = {}) {
  assertPersonalAllowed();

  // 已有进行中的登录会话直接返回状态（避免重复弹出多个窗口）
  if (
    activeSession &&
    (activeSession.status === 'launching' || activeSession.status === 'waiting_login' || activeSession.status === 'verifying')
  ) {
    return snapshotSession(activeSession);
  }

  const browser = findInstalledChromiumBrowser();
  if (!browser) {
    throw new Error('未在本机检测到 Microsoft Edge 或 Google Chrome，请改用「方式 A 书签剪藏」或手动粘贴 Cookie');
  }

  const profileDir = getLoginProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  // 当过期重登或用户主动切换账号时，清理独立登录窗 profile 里的旧 Cookie 文件，避免误读到已过期的旧登录态
  if (options.fresh) {
    for (const rel of [
      path.join('Default', 'Network', 'Cookies'),
      path.join('Default', 'Network', 'Cookies-journal'),
      path.join('Default', 'Cookies'),
      path.join('Default', 'Cookies-journal'),
    ]) {
      try {
        const full = path.join(profileDir, rel);
        if (fs.existsSync(full)) fs.unlinkSync(full);
      } catch {
        // ignore locked files
      }
    }
  }
  const cdpPort = await allocateFreeLoopbackPort();
  const targetUrl = 'https://xueqiu.com/';

  const args = [
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${cdpPort}`,
    '--remote-debugging-address=127.0.0.1',
    `--app=${targetUrl}`,
    '--window-size=1080,780',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
  ];

  const child = spawn(browser.path, args, {
    detached: false,
    windowsHide: false,
    stdio: 'ignore',
  });

  const session = {
    sessionId: `xq_login_${crypto.randomBytes(6).toString('hex')}`,
    status: 'launching',
    browserName: browser.name,
    cdpPort,
    child,
    startedAt: new Date().toISOString(),
    detectedCookiesCount: 0,
    hasToken: false,
    userId: '',
    screenName: '',
    verifyOk: null,
    finalizing: false,
    message: `正在打开 ${browser.name} 雪球登录窗口，请在新窗口中扫码或输入账号完成登录...`,
    error: '',
    pollTimer: null,
    timeoutTimer: null,
  };
  activeSession = session;

  child.on('error', (err) => {
    if (session.status !== 'captured') {
      session.status = 'error';
      session.error = err.message;
      session.message = `启动登录窗口失败：${err.message}`;
    }
    if (session.pollTimer) clearInterval(session.pollTimer);
    if (session.timeoutTimer) clearTimeout(session.timeoutTimer);
  });

  child.on('exit', () => {
    if (session.pollTimer) {
      clearInterval(session.pollTimer);
      session.pollTimer = null;
    }
    if (session.timeoutTimer) {
      clearTimeout(session.timeoutTimer);
      session.timeoutTimer = null;
    }
    if (session.status === 'launching' || session.status === 'waiting_login') {
      session.status = 'cancelled';
      session.message = '雪球登录窗口已关闭（尚未检测到完整登录态，如需接入请重新弹出登录）';
    }
  });

  // 轮询登录窗内雪球 Cookie（每 1.5s 一次，仅读取本地 CDP）
  let polling = false;
  session.pollTimer = setInterval(async () => {
    if (polling || session.finalizing || (session.status !== 'launching' && session.status !== 'waiting_login')) {
      return;
    }
    polling = true;
    try {
      const cookies = await readXueqiuCookiesFromCdp(session.cdpPort);
      const evalRes = evaluateXueqiuLoginCookies(cookies);
      session.detectedCookiesCount = evalRes.cookieCount;
      session.hasToken = evalRes.hasToken;
      if (session.status === 'launching') {
        session.status = 'waiting_login';
        session.message = '雪球登录窗口已打开，请点击右上角登录（支持微信/雪球 App 扫码或手机号），登录成功后会自动加密保存 Cookie 并关闭窗口';
      }
      if (evalRes.isLoggedIn) {
        await finalizeCapture(session, evalRes);
      }
    } catch {
      // 窗口刚启动时 CDP 尚未监听，静默等待下一轮
    } finally {
      polling = false;
    }
  }, 1500);

  // 5 分钟超时自动收尾
  session.timeoutTimer = setTimeout(async () => {
    if (session.status === 'launching' || session.status === 'waiting_login') {
      session.status = 'timeout';
      session.message = '登录窗口等待超时（5 分钟），已自动关闭，可随时重新点击弹出';
      await closeSessionWindow(session);
    }
  }, 5 * 60 * 1000);

  return snapshotSession(session);
}

/**
 * 用户手动点击「我已登录，立即捕获 Cookie」时立即读取并保存（即使雪球字段略有变动也能顺利捕获）
 */
async function captureXueqiuLoginWindowNow() {
  assertPersonalAllowed();
  if (!activeSession || (activeSession.status !== 'launching' && activeSession.status !== 'waiting_login')) {
    return snapshotSession(activeSession);
  }
  const cookies = await readXueqiuCookiesFromCdp(activeSession.cdpPort);
  const evalRes = evaluateXueqiuLoginCookies(cookies);
  activeSession.detectedCookiesCount = evalRes.cookieCount;
  activeSession.hasToken = evalRes.hasToken;

  if (!evalRes.hasToken || !evalRes.cookieHeader) {
    throw new Error('当前登录窗口尚未获取到雪球 Cookie（xq_a_token），请确认页面已加载并完成登录后再试');
  }
  await finalizeCapture(activeSession, evalRes);
  return snapshotSession(activeSession);
}

async function cancelXueqiuLoginWindow() {
  assertPersonalAllowed();
  if (!activeSession) return snapshotSession(null);
  const s = activeSession;
  if (s.status === 'launching' || s.status === 'waiting_login') {
    s.status = 'cancelled';
    s.message = '已取消雪球登录窗口';
  }
  await closeSessionWindow(s);
  return snapshotSession(s);
}

function getXueqiuLoginWindowStatus() {
  if (!getEditionInfo().features.allowCommunityScrapers) {
    return { ok: true, active: false, status: 'disabled', browserAvailable: false, message: '' };
  }
  return snapshotSession(activeSession);
}

function shutdownXueqiuLoginWindow() {
  if (activeSession) {
    closeSessionWindow(activeSession).catch(() => {});
  }
}

module.exports = {
  findInstalledChromiumBrowser,
  evaluateXueqiuLoginCookies,
  startXueqiuLoginWindow,
  captureXueqiuLoginWindowNow,
  cancelXueqiuLoginWindow,
  getXueqiuLoginWindowStatus,
  shutdownXueqiuLoginWindow,
};
