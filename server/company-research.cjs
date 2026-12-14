'use strict';

const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const { existsSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { promisify } = require('node:util');
const { resolveStockQuery } = require('./stock-researcher.cjs');
const { isDbBusy } = require('./phase3-intel-bridge.cjs');

const execFileAsync = promisify(execFile);
const quantRoot = path.join(__dirname, '..', 'quant_engine');
const maxPdfBytes = 24 * 1024 * 1024;
const TTL = 6 * 60 * 60 * 1000;
const CACHE_LIMIT = 300;
const known = new Map([
  ['中芯国际', '688981.SH'], ['中芯', '688981.SH'],
  ['腾讯控股', '00700.HK'], ['腾讯', '00700.HK'],
  ['英伟达', 'NVDA.US'], ['英偉達', 'NVDA.US'], ['NVIDIA', 'NVDA.US'],
]);

class CompanyResearchError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = 'CompanyResearchError';
    this.statusCode = statusCode;
  }
}

function explicitSymbol(input) {
  const upper = input.toUpperCase();
  const prefixed = upper.match(/^(0|1|116|105|106|107)\.([A-Z0-9.-]+)$/);
  if (prefixed) {
    const [, prefix, code] = prefixed;
    if (prefix === '116' && /^\d{1,5}$/.test(code)) return code.padStart(5, '0') + '.HK';
    if (prefix === '0' || prefix === '1') {
      if (!/^\d{6}$/.test(code)) return null;
      return code + (prefix === '1' ? '.SH' : /^(4|8|92)/.test(code) ? '.BJ' : '.SZ');
    }
    if (/^10[567]$/.test(prefix) && /^[A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?$/.test(code)) {
      return code.replace('.', '-') + '.US';
    }
    return null;
  }
  const cn = upper.match(/^(\d{6})(?:\.(SH|SZ|BJ))?$/);
  if (cn) {
    const [, code, exchange] = cn;
    return code + '.' + (exchange || (/^(4|8|92)/.test(code) ? 'BJ' : /^[69]/.test(code) ? 'SH' : 'SZ'));
  }
  const hk = upper.match(/^(\d{1,5})\.HK$|^(\d{5})$/);
  if (hk) return (hk[1] || hk[2]).padStart(5, '0') + '.HK';
  const us = upper.match(/^([A-Z][A-Z0-9]{0,9}(?:[.-][A-Z])?)\.(?:US|O|N|A|NASDAQ|NYSE)$/);
  if (us) return us[1].replace('.', '-') + '.US';
  if (/^[A-Z][A-Z0-9]{0,6}(?:[.-][A-Z])?$/.test(upper)) return upper.replace('.', '-') + '.US';
  return null;
}

function marketOf(symbol) {
  return symbol.endsWith('.US') ? 'US' : symbol.endsWith('.HK') ? 'HK' : 'CN';
}

async function normalizeCompanyQuery(query, resolverOrOptions, maybeOptions = {}) {
  const resolver = typeof resolverOrOptions === 'function' ? resolverOrOptions : resolveStockQuery;
  const options = typeof resolverOrOptions === 'function' ? maybeOptions : resolverOrOptions || maybeOptions;
  const offlineOnly = options.offlineOnly === true || options.readOnly === true;
  const label = typeof query === 'string' ? query.trim() : '';
  if (!label || label.length > 120) throw new CompanyResearchError(400, '请提供有效的股票代码或公司名称');
  const alias = known.get(label.toUpperCase());
  const explicit = alias || (offlineOnly && /^[A-Z][a-z]+$/.test(label) ? null : explicitSymbol(label));
  // Canonicalize Eastmoney secid before invoking the shared resolver.
  let resolved;
  try {
    resolved = await resolver(explicit || label, {...options, offlineOnly});
  } catch (err) {
    if (isDbBusy(err)) resolved = err;
    else if (!explicit && !offlineOnly) throw new CompanyResearchError(503, '证券搜索暂不可用');
  }
  if (isDbBusy(resolved)) {
    const err = new CompanyResearchError(503, '本地证券数据库正被占用，请稍后重试');
    err.code = 'DB_BUSY';
    throw err;
  }
  const supported = resolved?.resolved && ['CN', 'HK', 'US'].includes(resolved.marketKind);
  const candidate = supported
    ? explicitSymbol(resolved.secuCode || '') || explicitSymbol(resolved.secid || '') ||
      (resolved.marketKind === 'US' ? explicitSymbol(String(resolved.code || '') + '.US') : null)
    : null;
  const symbol = explicit || candidate;
  if (!symbol || (supported && !explicit && marketOf(symbol) !== resolved.marketKind)) {
    if (offlineOnly) throw new CompanyResearchError(404, '本地证券索引未找到该标的');
    throw new CompanyResearchError(404, '未找到支持的 A 股、港股或美股标的');
  }
  if (!supported && resolved?.resolved && !alias && !/[.]|^\d{5,6}$/.test(label)) {
    throw new CompanyResearchError(404, '当前标的暂无公司投研数据');
  }
  const market = marketOf(symbol);
  const same = candidate === symbol && market === resolved.marketKind;
  const displayName = same && resolved.name && resolved.name !== resolved.code
    ? resolved.name : [...known.entries()].find(([, value]) => value === symbol)?.[0] || symbol;
  return { symbol, market, name: displayName };
}

function resolveCompanyDataDirReadOnly(overrideDataDir = null) {
  if (typeof overrideDataDir === 'string' && overrideDataDir.trim()) {
    return path.resolve(overrideDataDir.trim());
  }
  if (typeof process.env.SRW_COMPANY_DATA_DIR === 'string' && process.env.SRW_COMPANY_DATA_DIR.trim()) {
    return path.resolve(process.env.SRW_COMPANY_DATA_DIR.trim());
  }
  const { getDataDirReadOnly } = require('./quant-bridge.cjs');
  return path.resolve(getDataDirReadOnly());
}

function pythonExecutable() {
  if (process.env.SRW_COMPANY_PYTHON) return process.env.SRW_COMPANY_PYTHON;
  if (process.env.SRW_PYTHON_BIN) return process.env.SRW_PYTHON_BIN;
  const local = process.platform === 'win32'
    ? path.join(quantRoot, '.venv', 'Scripts', 'python.exe') : path.join(quantRoot, '.venv', 'bin', 'python');
  return existsSync(local) ? local : process.platform === 'win32' ? 'python' : 'python3';
}

async function defaultRunner(args, options = {}) {
  const companyDataDir = resolveCompanyDataDirReadOnly(options?.dataDir);
  let output;
  let failure;
  try {
    output = await execFileAsync(
      pythonExecutable(),
      ['-B', '-m', 'quant_engine.company_cli', '--data-dir', companyDataDir, ...args],
      {
        cwd: quantRoot,
        windowsHide: true,
        encoding: 'utf8',
        maxBuffer: 12 * 1024 * 1024,
        env: {
          ...process.env,
          SRW_COMPANY_DATA_DIR: companyDataDir,
          PYTHONUTF8: '1',
          PYTHONDONTWRITEBYTECODE: '1',
        },
        timeout: 150_000,
      }
    );
  } catch (error) {
    failure = error;
    output = error;
  }
  let result;
  try {
    result = JSON.parse(output.stdout);
  } catch {
    throw new CompanyResearchError(503, failure?.killed ? '公司投研数据源请求超时' : '公司投研本地 Python 服务不可用');
  }
  if (!result || result.ok !== true) {
    throw new CompanyResearchError(failure?.code === 1 ? 422 : 503, result?.error || '公司投研任务执行失败');
  }
  return result;
}

function fiscalYear(value) {
  if (!/^\d{4}$/.test(String(value)) || Number(value) < 1900 || Number(value) > 2100) {
    throw new CompanyResearchError(400, '请输入有效的四位财年');
  }
  return Number(value);
}

function setBounded(map, key, value) {
  map.delete(key);
  map.set(key, value);
  if (map.size > CACHE_LIMIT) map.delete(map.keys().next().value);
}

function createCompanyResearchService({ resolver = resolveStockQuery, run = defaultRunner, now = Date.now, ttl = TTL } = {}) {
  const cache = new Map();
  const inflight = new Map();
  const epochs = new Map();
  const targets = new Map();
  const resolving = new Map();
  let secQueue = Promise.resolve();

  function invoke(target, args) {
    if (target.market !== 'US') return run(args);
    // Keep US subprocesses from multiplying the rate-limit budget of the EDGAR client.
    const next = secQueue.then(() => run(args));
    secQueue = next.catch(() => {});
    return next;
  }

  async function targetFor(query) {
    const key = typeof query === 'string' ? query.trim().toUpperCase() : '';
    const cached = targets.get(key);
    if (cached && cached.until > now()) return cached.target;
    if (!resolving.has(key)) {
      const pending = normalizeCompanyQuery(query, resolver)
        .then((target) => {
          setBounded(targets, key, { target, until: now() + ttl });
          return target;
        })
        .finally(() => resolving.delete(key));
      resolving.set(key, pending);
    }
    return resolving.get(key);
  }

  async function lookup(symbol, suffix, loader, refresh = false) {
    const key = symbol + ':' + suffix;
    const epoch = epochs.get(symbol);
    const cached = cache.get(key);
    const current = now();
    const old = cached?.data;
    if (!refresh && cached?.freshUntil > current) return { ...old, cacheStatus: 'hit' };
    if (cached?.retryAt > current) {
      if (old) return { ...old, stale: true, cacheStatus: 'backoff', refreshError: cached.error,
        refreshErrorAt: cached.refreshErrorAt, staleObservedAt: cached.refreshErrorAt };
      throw cached.failure;
    }
    if (!inflight.has(key)) {
      const job = Promise.resolve().then(() => loader(refresh || Boolean(old))).then((data) => {
        if (data.refreshFailed || data.unavailableReason === 'report_source_unavailable') {
          throw Object.assign(new CompanyResearchError(503, data.warnings?.join('；') || '数据源暂不可用'), { data });
        }
        if (epochs.get(symbol) === epoch) {
          const freshness = data.unavailableReason ? Math.min(ttl, 10 * 60 * 1000) : ttl;
          setBounded(cache, key, { data, freshUntil: now() + freshness, failures: 0 });
        }
        return { ...data, cacheStatus: old ? 'revalidated' : 'miss' };
      }).catch((error) => {
        const failures = (cached?.failures || 0) + 1;
        const failedAt = now();
        const refreshErrorAt = new Date(failedAt).toISOString();
        const retryAt = failedAt + Math.min(30_000 * 2 ** (failures - 1), 15 * 60 * 1000);
        const fallback = old || error.data;
        const message = error.message || '公司投研刷新失败';
        if (epochs.get(symbol) === epoch) {
          setBounded(cache, key, { data: fallback, retryAt, failures, failure: error, error: message, refreshErrorAt });
        }
        if (fallback) return { ...fallback, stale: Boolean(old || fallback.annual?.length), cacheStatus: 'backoff',
          refreshError: message, refreshErrorAt, staleObservedAt: refreshErrorAt };
        throw error;
      }).finally(() => {
        if (inflight.get(key) === job) inflight.delete(key);
      });
      inflight.set(key, job);
    }
    const pending = inflight.get(key);
    if (!refresh && old) {
      pending.catch(() => {});
      return { ...old, stale: true, cacheStatus: 'stale', staleObservedAt: new Date(current).toISOString() };
    }
    return pending;
  }

  function annualFor(target, refresh) {
    return lookup(target.symbol, 'annual', (revalidate) => invoke(target, [
      'annual', '--symbol', target.symbol, ...(revalidate ? ['--refresh'] : []),
    ]), refresh);
  }

  async function getCompanyAnnualResearch(query, { refresh = false } = {}) {
    const target = await targetFor(query);
    return { ...await annualFor(target, refresh), ...target };
  }

  async function getCompanyValuation(query, { refresh = false } = {}) {
    const target = await targetFor(query);
    if (target.market !== 'CN' || target.symbol.endsWith('.BJ')) {
      return { ok: true, ...target, bands: null, warnings: [], unavailableReason: 'market_unsupported' };
    }
    const data = await lookup(target.symbol, 'valuation', (revalidate) => run([
      'valuation', '--symbol', target.symbol, ...(revalidate ? ['--refresh'] : []),
    ]), refresh);
    return { ...data, ...target };
  }

  async function getCompanyKeywordsResearch(query, { year, compareYear, refresh = false } = {}) {
    year = fiscalYear(year);
    compareYear = fiscalYear(compareYear ?? year - 1);
    if (compareYear >= year) throw new CompanyResearchError(400, '对比财年必须早于当前财年');
    const target = await targetFor(query);
    const keywordArgs = ['keywords', '--symbol', target.symbol, '--year', String(year), '--compare-year', String(compareYear)];
    const payload = await lookup(target.symbol, 'keywords:' + year + ':' + compareYear, async (revalidate) => {
      // Load disk first so local PDF comparisons work without the providers being online.
      let data = await invoke(target, [...keywordArgs, ...(revalidate ? ['--refresh'] : [])]);
      if (data.unavailableReason === 'annual_report_missing' && !cache.get(target.symbol + ':annual')?.data) {
        const annual = await annualFor(target, false);
        if (annual.reports?.some((report) => report.fiscal_year === year || report.fiscal_year === compareYear)) {
          data = await invoke(target, keywordArgs);
        }
      }
      return data;
    }, refresh);
    return { ...payload, ...target };
  }

  async function resolveComparison(queries) {
    if (!Array.isArray(queries) || !queries.length || queries.length > 10) {
      throw new CompanyResearchError(400, '请输入 1 至 10 个待对比标的');
    }
    const resolved = await Promise.allSettled(queries.map(targetFor));
    const targets = new Map();
    const errors = [];
    resolved.forEach((row, i) => {
      if (row.status === 'fulfilled') targets.set(row.value.symbol, row.value);
      else errors.push({ query: queries[i], error: row.reason.message });
    });
    return { targets: [...targets.values()], errors };
  }

  async function getPeerSnapshot(queries) {
    const { targets, errors } = await resolveComparison(queries);
    if (!targets.length) return { ok: true, companies: [], errors };
    const snapshot = await run(['peer-snapshot', '--symbols', ...targets.map(target => target.symbol)]);
    if (!Array.isArray(snapshot?.companies)) throw new CompanyResearchError(503, '同行财务快照暂不可用');
    const bySymbol = new Map(snapshot.companies.map(company => [company.symbol, company]));
    const companies = targets.map(target => ({ ...bySymbol.get(target.symbol), ...target }));
    return { ok: true, companies, errors };
  }

  async function compareCompaniesResearch(queries) {
    const { targets, errors } = await resolveComparison(queries);
    const companies = await Promise.all(targets.map(async (target) => {
      try {
        return { ...await annualFor(target, false), ...target };
      } catch (error) {
        errors.push({ query: target.symbol, error: error.message });
        return null;
      }
    }));
    return { ok: true, companies: companies.filter(Boolean), errors };
  }

  function invalidate(symbol) {
    epochs.set(symbol, Symbol(symbol));
    const prefix = symbol + ':';
    for (const map of [cache, inflight]) {
      for (const key of map.keys()) if (key.startsWith(prefix)) map.delete(key);
    }
  }

  async function importCompanyAnnualReport({ query, fiscalYear: year, fileName, base64, language } = {}) {
    year = fiscalYear(year);
    if (language != null && !['zh', 'en'].includes(language)) throw new CompanyResearchError(400, '年报语言须为 zh 或 en');
    const filename = typeof fileName === 'string' ? fileName.split(/[/\\]/).at(-1).trim() : '';
    if (!filename || !filename.toLowerCase().endsWith('.pdf') || filename.length > 180 || /[\x00-\x1f]/.test(filename) ||
        typeof base64 !== 'string' || !base64.length || base64.length > 4 * Math.ceil(maxPdfBytes / 3) ||
        base64.length % 4 !== 0 || /[^A-Za-z0-9+/=]/.test(base64) || /=/.test(base64.slice(0, -2))) {
      throw new CompanyResearchError(400, '请上传不超过 24 MiB 的有效 PDF');
    }
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > maxPdfBytes || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
      throw new CompanyResearchError(400, 'PDF 文件头无效或文件超过 24 MiB');
    }
    const target = await targetFor(query);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'srw-company-report-'));
    const file = path.join(dir, 'upload.pdf');
    try {
      await fs.writeFile(file, bytes, { flag: 'wx', mode: 0o600 });
      const result = await run([
        'import-report', '--symbol', target.symbol, '--year', String(year), '--pdf', file, '--file-name=' + filename,
        ...(language ? ['--language', language] : []),
      ]);
      invalidate(target.symbol);
      return { ...result, ...target };
    } finally {
      await fs.unlink(file).catch(() => {});
      await fs.rmdir(dir).catch(() => {});
    }
  }

  async function getCompanyAnnualReportPdf(query, { year, version } = {}) {
    if (typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version)) {
      throw new CompanyResearchError(400, '本地年报版本无效');
    }
    const target = await targetFor(query);
    return run(['report-file', '--symbol', target.symbol, '--year', String(fiscalYear(year)), '--version', version]);
  }

  async function getCompanyFundamentalsSummaryForBot(query) {
    const data = await getCompanyAnnualResearch(query);
    const fields = ['fiscal_year', 'fiscal_year_end', 'currency', 'unit_scale', 'revenue', 'net_profit_parent',
      'ocf', 'fcf', 'gross_margin_pct', 'roe_pct', 'rd_intensity_pct', 'source_name', 'source_ref'];
    const annual = (data.annual || []).slice(-3).map((row) =>
      Object.fromEntries(fields.map((field) => [field, row[field] ?? null])));
    const latest = annual.at(-1)?.fiscal_year;
    const segments = (data.segments || []).filter((row) => row.fiscal_year === latest).slice(0, 6).map((row) => ({
      name: row.segment_name_zh || row.segment_name, revenue: row.revenue ?? null, sharePct: row.revenue_share_pct ?? null,
      currency: row.currency ?? null, source: row.source_ref || row.source_name || null,
    }));
    return {
      symbol: data.symbol, market: data.market, name: data.name,
      annual, segments, coverage: data.coverage || null, coverageNote: data.coverageNote || null,
      updatedAt: data.updatedAt || null, stale: Boolean(data.stale),
      unavailableReason: annual.length ? null : data.warnings?.[0] || '暂无可核对的年度财务',
    };
  }

  return {
    getCompanyAnnualResearch, getCompanyKeywordsResearch, compareCompaniesResearch, importCompanyAnnualReport,
    getCompanyAnnualReportPdf, getCompanyFundamentalsSummaryForBot, getPeerSnapshot, getCompanyValuation,
  };
}

module.exports = {
  ...createCompanyResearchService(),
  createCompanyResearchService,
  normalizeCompanyQuery,
  resolveCompanyDataDirReadOnly,
  CompanyResearchError,
};
