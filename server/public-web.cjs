'use strict';

const dns = require('node:dns');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');

const MAX_PUBLIC_WEB_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_REDIRECTS = 10;

const excluded = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) excluded.addSubnet(address, prefix, 'ipv4');
const globalIPv6 = new net.BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  excluded.addSubnet(address, prefix, 'ipv6');
}

const fakeIpPool = new net.BlockList();
fakeIpPool.addSubnet('198.18.0.0', 15, 'ipv4');

function isPublicAddress(address) {
  if (net.isIPv4(address)) return !excluded.check(address, 'ipv4');
  return net.isIPv6(address) && globalIPv6.check(address, 'ipv6') && !excluded.check(address, 'ipv6');
}

function isTunFakeIpAddress(address) {
  return net.isIPv4(address) && fakeIpPool.check(address, 'ipv4');
}

function isPublicFqdnHost(host) {
  const clean = String(host || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').trim().toLowerCase();
  if (!clean || net.isIP(clean) || !clean.includes('.')) return false;
  return !/(?:^|\.)(?:localhost|local|internal|lan|home\.arpa|arpa)$/i.test(clean);
}

function isLoopbackHost(host) {
  const clean = String(host || '').replace(/^\[|\]$/g, '').replace(/\.+$/, '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === 'localhost';
}

function isLoopbackAddress(address) {
  const clean = String(address || '').trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1';
}

function normalizePortSet(rawPorts) {
  const set = new Set();
  if (!rawPorts) return set;
  const list = rawPorts instanceof Set ? [...rawPorts] : Array.isArray(rawPorts) ? rawPorts : [rawPorts];
  for (const item of list) {
    const p = Number(item);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) {
      set.add(p);
    }
  }
  return set;
}

function effectivePortOf(url) {
  if (url.port) return Number(url.port);
  return url.protocol === 'https:' ? 443 : 80;
}

function makePublicLookup(lookupFn = dns.lookup, policy = {}) {
  const allowFakeIp = policy?.allowTunFakeIp === true && isPublicFqdnHost(policy?.host);
  return function publicLookup(host, options, done) {
    const opts = typeof options === 'object' && options !== null ? options : { family: Number(options) || 0 };
    lookupFn(host, { all: true, family: opts.family || 0 }, (error, records) => {
      if (error) return done(error);
      const isAllowed = (addr) => isPublicAddress(addr) || (allowFakeIp && isTunFakeIpAddress(addr));
      if (!Array.isArray(records) || !records.length || !records.every((record) => isAllowed(record.address))) {
        return done(new Error('文章链接须指向公网地址，已拦截内网/回环/链路本地地址访问'));
      }
      if (opts.all) return done(null, records);
      done(null, records[0].address, records[0].family);
    });
  };
}

function makeLoopbackLookup(lookupFn = dns.lookup) {
  return function loopbackLookup(host, options, done) {
    const opts = typeof options === 'object' && options !== null ? options : { family: Number(options) || 0 };
    if (host === '127.0.0.1') {
      if (opts.all) return done(null, [{ address: '127.0.0.1', family: 4 }]);
      return done(null, '127.0.0.1', 4);
    }
    lookupFn(host, { all: true, family: opts.family || 0 }, (error, records) => {
      if (error) return done(error);
      const filtered = Array.isArray(records) ? records.filter((r) => isLoopbackAddress(r.address)) : [];
      if (!filtered.length || filtered.length !== records.length) {
        return done(new Error('本机白名单直连仅允许解析至回环地址 127.0.0.1 / ::1'));
      }
      if (opts.all) return done(null, filtered);
      done(null, filtered[0].address, filtered[0].family);
    });
  };
}

async function readMockedFetchHop(urlStr, { headers, signal, maxBytes, fetchFn }) {
  const res = await fetchFn(urlStr, {
    headers,
    redirect: 'manual',
    signal,
  });
  const status = typeof res.status === 'number' ? res.status : (res.ok ? 200 : 500);
  const location = typeof res.headers?.get === 'function'
    ? res.headers.get('location')
    : res.headers?.location || null;
  if ([301, 302, 303, 307, 308].includes(status) && location) {
    try { await res.body?.cancel?.(); } catch {}
    return { redirectLocation: location };
  }
  if (!res.ok && (status < 200 || status >= 300)) {
    try { await res.body?.cancel?.(); } catch {}
    throw new Error('抓取链接失败：HTTP ' + status);
  }
  const declaredLen = typeof res.headers?.get === 'function' ? Number(res.headers.get('content-length')) : NaN;
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    try { await res.body?.cancel?.(); } catch {}
    throw new Error('文章页面超过 8 MiB，建议导入本地文档');
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const parts = [];
    let bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        bytes += buf.length;
        if (bytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          throw new Error('文章页面超过 8 MiB，建议导入本地文档');
        }
        parts.push(buf);
      }
      return { text: Buffer.concat(parts).toString('utf8') };
    } finally {
      try { reader.releaseLock(); } catch {}
    }
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error('文章页面超过 8 MiB，建议导入本地文档');
  }
  return { text };
}

/**
 * SSRF-safe public web content reader (HTML / RSS / Atom):
 * - Enforces HTTP/HTTPS without embedded credentials;
 * - Validates every hop (including 3xx redirects) against public IP allowlist via socket-level DNS lookup;
 * - Never allows a public URL to redirect into loopback / LAN / link-local (169.254.*);
 * - Allows direct localhost/127.0.0.1 ONLY when allowLocalLoopback === true (personal edition),
 *   initial hop target is 127.0.0.1/localhost, AND port hits explicit allowedLocalPorts;
 * - Enforces streaming 8 MiB response ceiling.
 */
async function readPublicWebContent(rawUrl, headers = {}, options = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error('请输入可公开访问的 HTTP 或 HTTPS 文章链接');
  }
  const timeoutMs = Math.max(500, Math.min(60000, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS));
  const maxBytes = Math.max(1024, Math.min(MAX_PUBLIC_WEB_BYTES, Number(options.maxBytes) || MAX_PUBLIC_WEB_BYTES));
  const maxRedirects = Math.max(0, Math.min(15, Number(options.maxRedirects ?? DEFAULT_MAX_REDIRECTS)));
  const allowLocalLoopback = options.allowLocalLoopback === true;
  const allowTunFakeIp = options.allowTunFakeIp === true;
  const allowedLocalPorts = normalizePortSet(options.allowedLocalPorts);
  const lookupFn = typeof options.lookupFn === 'function' ? options.lookupFn : dns.lookup;
  const signal = options.signal || AbortSignal.timeout(timeoutMs);
  const mockFetch =
    !options.lookupFn &&
    options.forceSocket !== true &&
    typeof options.mockFetch === 'function'
      ? options.mockFetch
      : null;

  let startedAsAllowedLoopback = false;

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.+$/, '').toLowerCase();
    const port = effectivePortOf(url);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      throw new Error('请输入可公开访问的 HTTP 或 HTTPS 文章链接');
    }

    let hopAllowsLoopback = false;
    if (redirects === 0) {
      if (allowLocalLoopback && isLoopbackHost(host) && allowedLocalPorts.has(port)) {
        startedAsAllowedLoopback = true;
        hopAllowsLoopback = true;
      }
    } else if (startedAsAllowedLoopback) {
      if (isLoopbackHost(host) && allowedLocalPorts.has(port)) {
        hopAllowsLoopback = true;
      } else {
        // Leaving allowlisted loopback permanently revokes loopback privilege for subsequent hops
        startedAsAllowedLoopback = false;
      }
    }

    if (!hopAllowsLoopback) {
      if (
        host === 'localhost' ||
        host.endsWith('.localhost') ||
        (net.isIP(host) && !isPublicAddress(host))
      ) {
        throw new Error('文章链接须指向公网地址，已拦截内网/回环/链路本地地址访问');
      }
    }

    if (mockFetch) {
      const mocked = await readMockedFetchHop(url.toString(), { headers, signal, maxBytes, fetchFn: mockFetch });
      if (mocked.redirectLocation) {
        url = new URL(mocked.redirectLocation, url);
        continue;
      }
      return mocked.text;
    }

    const transport = url.protocol === 'https:' ? https : http;
    const lookup = hopAllowsLoopback
      ? makeLoopbackLookup(lookupFn)
      : makePublicLookup(lookupFn, { allowTunFakeIp, host });
    const response = await new Promise((resolve, reject) => {
      const req = transport.get(url, { headers, signal, lookup, agent: false }, resolve);
      req.once('error', reject);
    });

    if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.destroy();
      throw new Error('抓取链接失败：HTTP ' + response.statusCode);
    }

    const declaredLen = Number(response.headers['content-length']);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      response.destroy();
      throw new Error('文章页面超过 8 MiB，建议导入本地文档');
    }

    const parts = [];
    let bytes = 0;
    try {
      for await (const part of response) {
        const buf = Buffer.isBuffer(part) ? part : Buffer.from(part);
        bytes += buf.length;
        if (bytes > maxBytes) {
          response.destroy();
          throw new Error('文章页面超过 8 MiB，建议导入本地文档');
        }
        parts.push(buf);
      }
    } catch (err) {
      try { response.destroy(); } catch {}
      throw err;
    }
    return Buffer.concat(parts).toString('utf8');
  }
  throw new Error('文章链接重定向次数过多');
}

async function readPublicArticle(rawUrl, headers = {}, options = {}) {
  return readPublicWebContent(rawUrl, headers, options);
}

module.exports = {
  MAX_PUBLIC_WEB_BYTES,
  isPublicAddress,
  isTunFakeIpAddress,
  isLoopbackHost,
  readPublicWebContent,
  readPublicArticle,
};
