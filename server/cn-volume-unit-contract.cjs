'use strict';

/**
 * CN Volume Unit Contract (Phase 0.1 · P0-1a)
 *
 * Single source of truth for CN symbol normalization, STAR (`688*`/`689*`) detection,
 * board inference, and absolute volume unit normalization across all Node market data
 * entry points.
 *
 * Empirical calibration verified against live endpoints (2026-12-03):
 *   - Tencent `newfqkline` / `fqkline` / `mkline` / `minute/query`:
 *       * CN STAR (`688*` e.g. 688981.SH & `689*` e.g. 689009.SH): raw unit = `share` (股)
 *       * CN MAIN / CHINEXT / BSE / ETF / INDEX (`600519`, `000001`, `300750`, `920002`, `sh000001`): raw unit = `lot` (手)
 *       * HK / US: raw unit = `share` (股)
 *   - Eastmoney `push2his` (`kline/get`, `trends2/get`) & `push2` (`details/get`):
 *       * All CN symbols (including STAR `688*`/`689*`, MAIN, CHINEXT, BSE, INDEX): raw unit = `lot` (手)
 *       * HK / US: raw unit = `share` (股)
 *   - Sina `CN_MarketData.getKLineData` (minute K-line):
 *       * All CN symbols (STAR, MAIN, CHINEXT, BSE, INDEX): raw unit = `share` (股)
 *   - Tushare Pro `daily`:
 *       * All CN stocks: raw `vol` unit = `lot` (手), raw `amount` unit = thousand CNY (千元)
 *   - Custom REST K-line:
 *       * Respects explicit `rawUnit` (`share`/`lot`) when present; otherwise calibrates from
 *         `amount / (rawVolume * close)` when available, defaulting to `lot`.
 *
 * Node external contract:
 *   All CN K-line and intraday bar volumes serialized by Node standardize to **lots (手)**
 *   with explicit `volumeUnit: 'lot'` (1 lot = 100 shares).
 */

const CN_LOT_SIZE = 100;

const KNOWN_SH_INDICES = new Set([
  '000001', '000002', '000003', '000010', '000016', '000018',
  '000300', '000688', '000852', '000905', '000906', '000922', '000985',
  '932000',
]);

function inferCnExchangeFromCode(code) {
  if (!/^\d{6}$/.test(code)) return null;
  if (code.startsWith('4') || code.startsWith('8') || code.startsWith('92')) return 'BJ';
  if (code.startsWith('6') || code.startsWith('9') || code.startsWith('5')) return 'SH';
  return 'SZ';
}

function isCnIndexCode(code, exchange) {
  if (!/^\d{6}$/.test(code)) return false;
  if (exchange === 'SH') {
    return code.startsWith('000') || code.startsWith('999') || KNOWN_SH_INDICES.has(code);
  }
  if (exchange === 'SZ') {
    return code.startsWith('399');
  }
  if (exchange === 'BJ') {
    return code.startsWith('899');
  }
  return false;
}

/**
 * Infer CN board type strictly from a parsed or raw symbol.
 * `688*` AND `689*` ALWAYS map to `'STAR'` (never relies solely on legacy `board === 'STAR'`).
 */
function inferCnBoardType(input) {
  const parsed = typeof input === 'object' && input !== null && input.market
    ? input
    : normalizeCnSymbolStrict(input);
  if (!parsed) return 'UNKNOWN';
  if (parsed.market !== 'CN') return parsed.market;

  const { code, exchange } = parsed;
  if (isCnIndexCode(code, exchange)) return 'INDEX';
  if (code.startsWith('688') || code.startsWith('689')) return 'STAR';
  if (code.startsWith('300') || code.startsWith('301')) return 'CHINEXT';
  if (exchange === 'BJ' || code.startsWith('8') || code.startsWith('4') || code.startsWith('920') || code.startsWith('92')) {
    return 'BSE';
  }
  if (
    (exchange === 'SH' && (code.startsWith('51') || code.startsWith('56') || code.startsWith('58'))) ||
    (exchange === 'SZ' && (code.startsWith('15') || code.startsWith('16')))
  ) {
    return 'ETF';
  }
  if (
    code.startsWith('600') || code.startsWith('601') || code.startsWith('603') || code.startsWith('605') ||
    code.startsWith('000') || code.startsWith('001') || code.startsWith('002') || code.startsWith('003')
  ) {
    return 'MAIN';
  }
  return 'MAIN';
}

/**
 * Strict symbol normalizer preserving explicit exchange suffixes/prefixes (e.g. `000001.SH` vs `000001.SZ`)
 * and cleanly distinguishing CN vs HK vs US vs index instruments.
 */
function normalizeCnSymbolStrict(input) {
  if (input === null || input === undefined) return null;
  const raw = String(input).trim();
  if (!raw) return null;

  // 1. Eastmoney numeric secid format: `1.689009`, `0.000001`, `116.00700`, `105.NVDA`, `106.TSM`, `107.SPY`, `100.SPX`
  const emMatch = raw.match(/^(\d{1,3})\.([A-Za-z0-9._-]+)$/);
  if (emMatch) {
    const mktPrefix = emMatch[1];
    const body = emMatch[2];
    if ((mktPrefix === '1' || mktPrefix === '0') && /^\d{6}$/.test(body)) {
      let exchange;
      if (mktPrefix === '1') {
        exchange = 'SH';
      } else if (body.startsWith('4') || body.startsWith('8') || body.startsWith('92')) {
        exchange = 'BJ';
      } else {
        exchange = 'SZ';
      }
      return buildCnRecord(body, exchange);
    }
    if (mktPrefix === '116' && /^\d{1,5}$/.test(body)) {
      const code = body.padStart(5, '0');
      return {
        market: 'HK',
        exchange: 'HK',
        code,
        canonical: `${code}.HK`,
        tencent: `hk${code}`,
        secid: `116.${code}`,
        board: 'HK',
        isIndex: false,
        isStar: false,
      };
    }
    if (mktPrefix === '105' || mktPrefix === '106' || mktPrefix === '107' || mktPrefix === '100') {
      const code = body.toUpperCase();
      return {
        market: 'US',
        exchange: 'US',
        code,
        canonical: `${code}.US`,
        tencent: `us${code}`,
        secid: `${mktPrefix}.${code}`,
        board: mktPrefix === '100' ? 'INDEX' : 'US',
        isIndex: mktPrefix === '100',
        isStar: false,
      };
    }
  }

  // 2. Canonical suffix format: `689009.SH`, `000001.SZ`, `000001.SH`, `832566.BJ`, `00700.HK`, `NVDA.US`
  const sufMatch = raw.match(/^([A-Za-z0-9.-]+)\.(SH|SS|SZ|BJ|HK|US|OQ|N|A|AM|NYSE|NASDAQ)$/i);
  if (sufMatch) {
    const body = sufMatch[1].trim();
    const suf = sufMatch[2].toUpperCase();
    if ((suf === 'SH' || suf === 'SS' || suf === 'SZ' || suf === 'BJ') && /^\d{6}$/.test(body)) {
      const exchange = suf === 'SS' ? 'SH' : suf;
      return buildCnRecord(body, exchange);
    }
    if (suf === 'HK' && /^\d{1,5}$/.test(body)) {
      const code = body.padStart(5, '0');
      return {
        market: 'HK',
        exchange: 'HK',
        code,
        canonical: `${code}.HK`,
        tencent: `hk${code}`,
        secid: `116.${code}`,
        board: 'HK',
        isIndex: false,
        isStar: false,
      };
    }
    if (['US', 'OQ', 'N', 'A', 'AM', 'NYSE', 'NASDAQ'].includes(suf)) {
      const cleanCode = body.replace(/^us/i, '').toUpperCase();
      const secPrefix = suf === 'N' || suf === 'NYSE' ? '106' : suf === 'A' || suf === 'AM' ? '107' : '105';
      return {
        market: 'US',
        exchange: 'US',
        code: cleanCode,
        canonical: `${cleanCode}.US`,
        tencent: `us${cleanCode}`,
        secid: `${secPrefix}.${cleanCode}`,
        board: 'US',
        isIndex: false,
        isStar: false,
      };
    }
  }

  // 3. Exchange-prefixed format: `sh689009`, `SH689009`, `sh.689009`, `sz000001`, `bj920002`, `hk00700`, `usNVDA`
  const prefMatch = raw.match(/^(sh|sz|bj)\.?(\d{6})$/i);
  if (prefMatch) {
    return buildCnRecord(prefMatch[2], prefMatch[1].toUpperCase());
  }
  const hkPref = raw.match(/^hk\.?(\d{1,5})$/i);
  if (hkPref) {
    const code = hkPref[1].padStart(5, '0');
    return {
      market: 'HK',
      exchange: 'HK',
      code,
      canonical: `${code}.HK`,
      tencent: `hk${code}`,
      secid: `116.${code}`,
      board: 'HK',
      isIndex: false,
      isStar: false,
    };
  }
  const usPref = raw.match(/^us\.?([A-Za-z][A-Za-z0-9.-]*)$/i);
  if (usPref) {
    const code = usPref[1].toUpperCase();
    return {
      market: 'US',
      exchange: 'US',
      code,
      canonical: `${code}.US`,
      tencent: `us${code}`,
      secid: `105.${code}`,
      board: 'US',
      isIndex: false,
      isStar: false,
    };
  }

  // 4. Bare 6-digit CN code: `688981`, `689009`, `600519`, `000001`
  if (/^\d{6}$/.test(raw)) {
    const exchange = inferCnExchangeFromCode(raw);
    return buildCnRecord(raw, exchange);
  }

  // 5. Bare 5-digit HK code: `00700`
  if (/^\d{5}$/.test(raw)) {
    return {
      market: 'HK',
      exchange: 'HK',
      code: raw,
      canonical: `${raw}.HK`,
      tencent: `hk${raw}`,
      secid: `116.${raw}`,
      board: 'HK',
      isIndex: false,
      isStar: false,
    };
  }

  // 6. Bare US ticker: `NVDA`, `AAPL`, `BRK.B`
  if (/^[A-Za-z][A-Za-z0-9]{0,5}(?:[.-][A-Za-z])?$/.test(raw)) {
    const code = raw.toUpperCase();
    return {
      market: 'US',
      exchange: 'US',
      code,
      canonical: `${code}.US`,
      tencent: `us${code}`,
      secid: `105.${code}`,
      board: 'US',
      isIndex: false,
      isStar: false,
    };
  }

  return null;
}

function buildCnRecord(code, exchange) {
  const exch = String(exchange || inferCnExchangeFromCode(code) || 'SZ').toUpperCase();
  const isIndex = isCnIndexCode(code, exch);
  const isStar = !isIndex && (code.startsWith('688') || code.startsWith('689'));
  const secidPrefix = exch === 'SH' ? '1' : '0';
  const tencentPrefix = exch === 'SH' ? 'sh' : exch === 'BJ' ? 'bj' : 'sz';
  const rec = {
    market: 'CN',
    exchange: exch,
    code,
    canonical: `${code}.${exch}`,
    tencent: `${tencentPrefix}${code}`,
    secid: `${secidPrefix}.${code}`,
    isIndex,
    isStar,
    board: 'MAIN',
  };
  rec.board = inferCnBoardType(rec);
  return rec;
}

/**
 * Mandatory STAR board detection iron rule:
 *   market === 'CN' && (code.startsWith('688') || code.startsWith('689'))
 * Never relies solely on legacy `board === 'STAR'` metadata that missed `689*`.
 */
function isCnStarSymbol(symbol) {
  const parsed = typeof symbol === 'object' && symbol !== null && symbol.market
    ? symbol
    : normalizeCnSymbolStrict(symbol);
  if (!parsed) return false;
  return parsed.market === 'CN' && !parsed.isIndex && (parsed.code.startsWith('688') || parsed.code.startsWith('689'));
}

function normalizeUnitToken(unit) {
  if (unit === null || unit === undefined) return null;
  const s = String(unit).trim().toLowerCase();
  if (!s || s === 'auto' || s === 'unknown') return null;
  if (s === 'share' || s === 'shares' || s === '股' || s === 'sh' || s === 'unit') return 'share';
  if (s === 'lot' || s === 'lots' || s === 'hand' || s === 'hands' || s === '手') return 'lot';
  return null;
}

function normalizeProviderToken(provider) {
  const s = String(provider || '').trim().toLowerCase();
  if (!s) return 'unknown';
  if (s.includes('tencent') || s.includes('qq') || s.includes('gtimg')) return 'tencent';
  if (s.includes('eastmoney') || s.includes('em') || s.includes('push2')) return 'eastmoney';
  if (s.includes('sina')) return 'sina';
  if (s.includes('tushare')) return 'tushare';
  if (s.includes('xueqiu')) return 'xueqiu';
  if (s.includes('custom')) return 'custom';
  return s;
}

function normalizeEndpointToken(endpoint) {
  const s = String(endpoint || '').trim().toLowerCase();
  if (!s) return 'default';
  if (s.includes('newfqkline') || s.includes('fqkline')) return 'fqkline';
  if (s.includes('mkline')) return 'mkline';
  if (s.includes('minute/query') || s.includes('minute_query') || s.includes('intraday')) return 'minute_query';
  if (s.includes('trends2')) return 'trends2_get';
  if (s.includes('kline/get') || s.includes('kline_get') || s.includes('push2his')) return 'kline_get';
  if (s.includes('cn_marketdata') || s.includes('cn_market_data') || s.includes('getklinedata')) return 'cn_market_data';
  if (s.includes('daily')) return 'daily';
  if (s.includes('custom')) return 'custom_rest';
  return s;
}

function inferUnitFromAmountAndClose(rawVolume, amount, close) {
  const v = Number(rawVolume);
  const a = Number(amount);
  const c = Number(close);
  if (!Number.isFinite(v) || v <= 0 || !Number.isFinite(a) || a <= 0 || !Number.isFinite(c) || c <= 0) {
    return null;
  }
  const ratio = a / (v * c);
  if (ratio >= 0.4 && ratio <= 2.5) return 'share';
  if (ratio >= 40 && ratio <= 250) return 'lot';
  return null;
}

function resolveRawVolumeUnit({
  symbol,
  board,
  provider,
  endpoint,
  freq,
  rawUnit,
  rawVolume,
  amount,
  close,
} = {}) {
  const explicit = normalizeUnitToken(rawUnit);
  if (explicit) return explicit;

  const parsed = symbol && typeof symbol === 'object' && symbol.market ? symbol : normalizeCnSymbolStrict(symbol);
  if (parsed && parsed.market !== 'CN') {
    return 'share';
  }

  const prov = normalizeProviderToken(provider);
  const ep = normalizeEndpointToken(endpoint);
  const isStar = isCnStarSymbol(parsed || symbol);

  if (prov === 'tencent') {
    // Verified live (2026-12-03): Tencent newfqkline, fqkline, mkline, minute/query all return
    // SHARES for CN STAR (688* and 689*), and LOTS for MAIN / CHINEXT / BSE / ETF / INDEX.
    return isStar ? 'share' : 'lot';
  }
  if (prov === 'sina') {
    // Verified live (2026-12-03): Sina CN_MarketData.getKLineData returns SHARES for all CN symbols.
    return 'share';
  }
  if (prov === 'eastmoney') {
    // Eastmoney push2his kline/get & trends2/get return LOTS for all CN symbols including 688*/689*.
    return 'lot';
  }
  if (prov === 'tushare') {
    // Tushare Pro daily returns vol in LOTS (手) and amount in thousand CNY (千元).
    return 'lot';
  }
  if (prov === 'xueqiu') {
    // Xueqiu CN kline returns shares.
    const inferred = inferUnitFromAmountAndClose(rawVolume, amount, close);
    return inferred || 'share';
  }
  if (prov === 'custom' || prov === 'unknown' || ep === 'custom_rest') {
    const inferred = inferUnitFromAmountAndClose(rawVolume, amount, close);
    if (inferred) return inferred;
    return 'lot';
  }

  // Fallback for unrecognized board/provider
  void board;
  void freq;
  return 'lot';
}

function roundVolumePrecision(val) {
  if (!Number.isFinite(val)) return null;
  if (Math.abs(val - Math.round(val)) < 1e-9) return Math.round(val);
  return Number(val.toFixed(4));
}

/**
 * Normalize raw volume under the CN Volume Unit Contract.
 *
 * Signature fields: (symbol, board, provider, endpoint, freq, rawUnit, targetUnit)
 * plus rawVolume and optional amount/close for custom-provider calibration.
 */
function normalizeVolume({
  symbol,
  board,
  provider,
  endpoint,
  freq = 'day',
  rawVolume,
  rawUnit = null,
  targetUnit = 'lot',
  amount = null,
  close = null,
} = {}) {
  const parsed = normalizeCnSymbolStrict(symbol);
  const isStar = isCnStarSymbol(parsed || symbol);
  const effectiveBoard = isStar
    ? 'STAR'
    : (parsed ? parsed.board : (board ? String(board).toUpperCase() : 'UNKNOWN'));
  const resolvedTarget = normalizeUnitToken(targetUnit) || (parsed && parsed.market !== 'CN' ? 'share' : 'lot');
  const resolvedRaw = resolveRawVolumeUnit({
    symbol: parsed || symbol,
    board: effectiveBoard,
    provider,
    endpoint,
    freq,
    rawUnit,
    rawVolume,
    amount,
    close,
  });

  if (rawVolume === null || rawVolume === undefined || rawVolume === '') {
    return {
      symbol: parsed ? parsed.canonical : String(symbol || ''),
      board: effectiveBoard,
      provider: normalizeProviderToken(provider),
      endpoint: normalizeEndpointToken(endpoint),
      freq: String(freq || 'day'),
      rawUnit: resolvedRaw,
      volumeUnit: resolvedTarget,
      targetUnit: resolvedTarget,
      divisorApplied: 1,
      volume: null,
    };
  }

  const num = Number(rawVolume);
  if (!Number.isFinite(num)) {
    return {
      symbol: parsed ? parsed.canonical : String(symbol || ''),
      board: effectiveBoard,
      provider: normalizeProviderToken(provider),
      endpoint: normalizeEndpointToken(endpoint),
      freq: String(freq || 'day'),
      rawUnit: resolvedRaw,
      volumeUnit: resolvedTarget,
      targetUnit: resolvedTarget,
      divisorApplied: 1,
      volume: null,
    };
  }

  let divisorApplied = 1;
  let volume = num;
  if (resolvedRaw === 'share' && resolvedTarget === 'lot') {
    divisorApplied = CN_LOT_SIZE;
    volume = roundVolumePrecision(num / CN_LOT_SIZE);
  } else if (resolvedRaw === 'lot' && resolvedTarget === 'share') {
    divisorApplied = 1 / CN_LOT_SIZE;
    volume = roundVolumePrecision(num * CN_LOT_SIZE);
  } else {
    volume = roundVolumePrecision(num);
  }

  return {
    symbol: parsed ? parsed.canonical : String(symbol || ''),
    board: effectiveBoard,
    provider: normalizeProviderToken(provider),
    endpoint: normalizeEndpointToken(endpoint),
    freq: String(freq || 'day'),
    rawUnit: resolvedRaw,
    volumeUnit: resolvedTarget,
    targetUnit: resolvedTarget,
    divisorApplied,
    volume,
  };
}

function normalizeVolumeToLots(params) {
  return normalizeVolume({ ...params, targetUnit: 'lot' });
}

function normalizeVolumeToShares(params) {
  return normalizeVolume({ ...params, targetUnit: 'share' });
}

module.exports = {
  CN_LOT_SIZE,
  normalizeCnSymbolStrict,
  isCnStarSymbol,
  inferCnBoardType,
  resolveRawVolumeUnit,
  normalizeVolume,
  normalizeVolumeToLots,
  normalizeVolumeToShares,
};
