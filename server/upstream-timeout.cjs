'use strict';

const DEFAULT_UPSTREAM_TIMEOUT_MS = Math.max(
  3000,
  Math.min(60000, Number(process.env.SRW_UPSTREAM_TIMEOUT_MS) || 15000)
);

function buildUpstreamTimeoutError(label, ms) {
  return Object.assign(
    new Error(`${label} 上游数据源响应超时（>${Math.round(ms / 1000)}s），请稍后重试或检查网络连接`),
    { statusCode: 504, code: 'UPSTREAM_TIMEOUT', errorCode: 'UPSTREAM_TIMEOUT' }
  );
}

function withUpstreamTimeout(label, work, ms = DEFAULT_UPSTREAM_TIMEOUT_MS) {
  const ctrl = new AbortController();
  let timer;
  const guarded = Promise.resolve().then(() => work(ctrl.signal));
  guarded.catch(() => {});
  return Promise.race([
    guarded,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = buildUpstreamTimeoutError(label, ms);
        try {
          ctrl.abort(err);
        } catch {
          // ignore abort listener errors
        }
        reject(err);
      }, ms);
      if (typeof timer.unref === 'function') timer.unref();
    }),
  ]).finally(() => clearTimeout(timer));
}

module.exports = {
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  withUpstreamTimeout,
};
