'use strict';

/**
 * A 股沪深北板块与涨跌停统一规则契约（server/cn-board-rules.cjs）
 *
 * 单一事实源（Single Source of Truth）：
 * - 交易所与代码段归属：
 *   - 北交所（BJ）：43x / 83x / 87x / 92x（含 920xxx 新代码段）及 40x / 42x / 82x / 88x / 899x
 *     → market='BJ', suffix='.BJ', emMarket=0, emSecid='0.<code>', txPrefix='bj', txCode='bj<code>', board='BSE'
 *   - 沪市（SH）：60x（主板 MAIN）、688x（科创板 STAR）、689x（科创板 CDR STAR_CDR）、仅 900x（沪市 B 股 B_SHARE）、5x（沪市 ETF/基金）
 *     以及带显式沪市标识的指数（如 1.000001 / sh000300 / 000001.SH）
 *     → market='SH', suffix='.SH', emMarket=1, emSecid='1.<code>', txPrefix='sh', txCode='sh<code>'
 *   - 深市（SZ）：00x（002x 归 SME，其余 00x 归 MAIN）、30x（300x 与 301x 归 CHINEXT）、200x（深市 B 股 B_SHARE）、15x / 16x / 18x / 399x
 *     → market='SZ', suffix='.SZ', emMarket=0, emSecid='0.<code>', txPrefix='sz', txCode='sz<code>'
 * - 法定涨跌停幅度（getCnBoardPriceLimitPct）：
 *   - 北交所（43/83/87/92）：一律 30%（含 ST）
 *   - 科创板（688/689）与创业板（300/301）：一律 20%（含 ST / *ST）
 *   - 主板 / 中小板 / B 股 ST / *ST：5%
 *   - 普通主板 / 中小板 / B 股：10%
 */

function parseRawCnInput(codeOrSecid) {
  if (codeOrSecid === null || codeOrSecid === undefined) return null;
  if (typeof codeOrSecid !== 'string' && typeof codeOrSecid !== 'number') return null;
  const raw = String(codeOrSecid).trim();
  if (!raw) return null;

  // 1) Eastmoney secid: 0.xxxxxx / 1.xxxxxx
  const emMatch = raw.match(/^([01])\.(\d{6})$/);
  if (emMatch) {
    return {
      code: emMatch[2],
      explicitMarket: emMatch[1] === '1' ? 'SH' : null,
      emZeroHint: emMatch[1] === '0',
    };
  }

  // 2) Canonical suffix: xxxxxx.SH / .SS / .SZ / .BJ
  const sufMatch = raw.match(/^(\d{6})\.(SH|SS|SZ|BJ)$/i);
  if (sufMatch) {
    const suf = sufMatch[2].toUpperCase();
    return {
      code: sufMatch[1],
      explicitMarket: suf === 'SS' ? 'SH' : suf,
      emZeroHint: false,
    };
  }

  // 3) Tencent/Sina prefix: shxxxxxx / szxxxxxx / bjxxxxxx (optional dot)
  const prefMatch = raw.match(/^(sh|sz|bj)\.?(\d{6})$/i);
  if (prefMatch) {
    return {
      code: prefMatch[2],
      explicitMarket: prefMatch[1].toUpperCase(),
      emZeroHint: false,
    };
  }

  // 4) Bare 6-digit code
  if (/^\d{6}$/.test(raw)) {
    return {
      code: raw,
      explicitMarket: null,
      emZeroHint: false,
    };
  }

  return null;
}

function buildClassification(code, market, board) {
  const isBse = market === 'BJ' || board === 'BSE';
  const isStar = board === 'STAR' || board === 'STAR_CDR';
  const isChiNext = board === 'CHINEXT';
  const is20cm = isStar || isChiNext;
  const is30cm = isBse;
  const emMarket = market === 'SH' ? 1 : 0;
  const txPrefix = market === 'SH' ? 'sh' : market === 'BJ' ? 'bj' : 'sz';
  const suffix = `.${market}`;
  return {
    code,
    market,
    suffix,
    emMarket,
    emSecid: `${emMarket}.${code}`,
    txPrefix,
    txCode: `${txPrefix}${code}`,
    board,
    isBse,
    isStar,
    isChiNext,
    is20cm,
    is30cm,
  };
}

/**
 * 统一解析并归类沪深北 6 位证券代码（支持裸码 / 东财 secid / 腾讯前缀 / 标准后缀）。
 * 非 A 股合法代码返回 null。
 */
function classifyCnCode(codeOrSecid) {
  const parsed = parseRawCnInput(codeOrSecid);
  if (!parsed) return null;
  const { code, explicitMarket } = parsed;

  // 1) 北交所明确代码段：43* / 83* / 87* / 92*（含 920xxx），以及 40*/42*/82*/88*/899*
  //    无论上游是否误标 1. 或 .SH，均强制纠偏归 .BJ（emMarket=0, txPrefix='bj'）
  if (
    code.startsWith('43') ||
    code.startsWith('83') ||
    code.startsWith('87') ||
    code.startsWith('92') ||
    code.startsWith('40') ||
    code.startsWith('42') ||
    code.startsWith('82') ||
    code.startsWith('88') ||
    code.startsWith('899')
  ) {
    return buildClassification(code, 'BJ', 'BSE');
  }

  // 2) 仅 900* 归沪市 B 股（严禁把 920* 等其他 9* 误归沪市）
  if (code.startsWith('900')) {
    return buildClassification(code, 'SH', 'B_SHARE');
  }

  // 3) 科创板（688*）与科创板 CDR（689*）：均归 SH、isStar=true、is20cm=true
  if (code.startsWith('688')) {
    return buildClassification(code, 'SH', 'STAR');
  }
  if (code.startsWith('689')) {
    return buildClassification(code, 'SH', 'STAR_CDR');
  }

  // 4) 沪市主板（60*）
  if (code.startsWith('60')) {
    return buildClassification(code, 'SH', 'MAIN');
  }

  // 5) 创业板（300* / 301*）及其他 30* 深市代码
  if (code.startsWith('300') || code.startsWith('301')) {
    return buildClassification(code, 'SZ', 'CHINEXT');
  }
  if (code.startsWith('30')) {
    return buildClassification(code, 'SZ', 'MAIN');
  }

  // 6) 深市 B 股（200*）
  if (code.startsWith('200')) {
    return buildClassification(code, 'SZ', 'B_SHARE');
  }

  // 7) 00*：保留显式沪市指数（如 1.000001 / sh000300 / 000001.SH），其余归深市（002* 归 SME，其余 00* 归 MAIN）
  if (code.startsWith('00')) {
    if (explicitMarket === 'SH' && code.startsWith('000')) {
      return buildClassification(code, 'SH', 'MAIN');
    }
    return buildClassification(code, 'SZ', code.startsWith('002') ? 'SME' : 'MAIN');
  }

  // 8) 沪深 ETF / 基金 / 指数辅助代码段（供批量行情与指数温度模块复用）
  if (
    code.startsWith('50') ||
    code.startsWith('51') ||
    code.startsWith('52') ||
    code.startsWith('56') ||
    code.startsWith('58')
  ) {
    return buildClassification(code, 'SH', 'MAIN');
  }
  if (code.startsWith('15') || code.startsWith('16') || code.startsWith('18') || code.startsWith('399')) {
    return buildClassification(code, 'SZ', 'MAIN');
  }

  // 9) 其他带显式交易所标识的 6 位代码（如 sh932000 中证指数、bj899050 等）
  if (explicitMarket === 'SH') {
    return buildClassification(code, 'SH', 'MAIN');
  }
  if (explicitMarket === 'SZ') {
    return buildClassification(code, 'SZ', 'MAIN');
  }
  if (explicitMarket === 'BJ') {
    return buildClassification(code, 'BJ', 'BSE');
  }

  return null;
}

/**
 * 识别 A 股名称中的 ST / *ST / SST / S*ST 风险警示标识（兼容全角星号、全角字母与除权除息前缀 XD/XR/DR），
 * 同时避免误命中 BEST / FAST / STAR 等普通英文词。
 */
function isStStockName(name) {
  if (typeof name !== 'string' && typeof name !== 'number') return false;
  const normalized = String(name)
    .trim()
    .replace(/＊/g, '*')
    .replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  if (!normalized) return false;
  const stripped = normalized.replace(/^(?:XD|XR|DR)(?=\s*(?:\*?S?ST|S\*ST)(?![A-Za-z]))/i, '');
  return /(?<![A-Za-z])(?:S\*ST|\*?S?ST)(?![A-Za-z])/i.test(stripped);
}

/**
 * 计算 A 股法定涨跌停幅度百分比：
 * - 北交所（43/83/87/92）：一律 30（含 ST）
 * - 科创板（688/689）与创业板（300/301）：一律 20（含 ST/*ST）
 * - 主板 / 中小板 / B 股 ST / *ST：5
 * - 普通主板 / 中小板 / B 股：10
 */
function getCnBoardPriceLimitPct(codeOrSecid, name = '', isSt = false) {
  const info = classifyCnCode(codeOrSecid);
  if (info) {
    if (info.is30cm || info.isBse) return 30;
    if (info.is20cm || info.isStar || info.isChiNext) return 20;
  }
  const stFlag = typeof name === 'boolean' ? name : Boolean(isSt) || isStStockName(name);
  return stFlag ? 5 : 10;
}

function toEmSecid(code) {
  const info = classifyCnCode(code);
  return info ? info.emSecid : '';
}

function toTxCode(code) {
  const info = classifyCnCode(code);
  return info ? info.txCode : '';
}

function toCanonicalCnSymbol(code) {
  const info = classifyCnCode(code);
  return info ? `${info.code}${info.suffix}` : '';
}

function toFiniteNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

function isOpeningAuctionSealTime(firstSealTime) {
  if (firstSealTime === null || firstSealTime === undefined) return false;
  const raw = String(firstSealTime).trim();
  if (!raw) return false;
  if (/^0?9:25(?::[0-5]\d)?$/.test(raw)) return true;
  const digits = raw.replace(/\D/g, '');
  if (digits.length >= 5 && digits.length <= 6) {
    const padded = digits.padStart(6, '0');
    return padded >= '092500' && padded <= '092559';
  }
  return false;
}

/**
 * 统一判定 A 股涨停板型（一字板 / 放量一字板 / T字板 / 烂板 / 换手板）。
 *
 * 规则契约：
 * - 有 OHLC 且 high <= low（O=H=L=C 零振幅）或 amplitudePct <= 0 时，绝不得判为换手板/烂板；
 * - 无正振幅 OHLC 时，首封在 09:25 集合竞价且 openCount === 0 等价于全天未开板一字，绝不得判为换手板；
 * - 未开板一字按换手率细分：turnoverPct == null || turnoverPct < 5 -> 一字板（短标：一字）；
 *   turnoverPct >= 5 -> 放量一字板（短标：放量一字）；
 * - 开盘涨停但盘中开过板（openCount > 0 或有 OHLC 且 open >= upLimit / open=high=close>low）-> T字板（短标：T字）；
 * - 仅确认有振幅/开板时，openCount >= 2 -> 烂板(N次炸)（短标：烂板(N炸)），其余 -> 换手板（短标：换手）。
 */
function classifyLimitUpBoardStyle(input = {}) {
  const {
    firstSealTime,
    openCount,
    turnoverPct,
    open,
    high,
    low,
    close,
    upLimit,
    amplitudePct,
    shortLabel = false,
  } = input || {};

  const zbcRaw = toFiniteNumberOrNull(openCount);
  const zbc = zbcRaw != null && zbcRaw >= 0 ? Math.trunc(zbcRaw) : 0;
  const hs = toFiniteNumberOrNull(turnoverPct);
  const openPx = toFiniteNumberOrNull(open);
  const highPx = toFiniteNumberOrNull(high);
  const lowPx = toFiniteNumberOrNull(low);
  const closePx = toFiniteNumberOrNull(close);
  const upLimitPx = toFiniteNumberOrNull(upLimit);
  const ampPct = toFiniteNumberOrNull(amplitudePct);

  const hasHighLow = highPx != null && lowPx != null && highPx > 0 && lowPx > 0;
  const hasZeroRangeOhlc = hasHighLow && highPx <= lowPx + 1e-9;
  const hasPositiveRangeOhlc = hasHighLow && highPx > lowPx + 1e-9;
  const isZeroAmp = ampPct != null && ampPct <= 0;
  const isOpeningSeal = isOpeningAuctionSealTime(firstSealTime);

  if (hasZeroRangeOhlc || isZeroAmp || (!hasPositiveRangeOhlc && isOpeningSeal && zbc === 0)) {
    const isHighTurnover = hs != null && hs >= 5;
    if (shortLabel) return isHighTurnover ? '放量一字' : '一字';
    return isHighTurnover ? '放量一字板' : '一字板';
  }

  const openedAtLimitWithRange =
    hasPositiveRangeOhlc &&
    openPx != null &&
    ((upLimitPx != null && openPx >= upLimitPx - 0.005) ||
      (highPx != null && closePx != null && openPx >= highPx - 1e-6 && closePx >= highPx - 1e-6));

  if ((isOpeningSeal && (zbc > 0 || hasPositiveRangeOhlc)) || openedAtLimitWithRange) {
    return shortLabel ? 'T字' : 'T字板';
  }

  if (zbc >= 2) {
    return shortLabel ? `烂板(${zbc}炸)` : `烂板(${zbc}次炸)`;
  }

  return shortLabel ? '换手' : '换手板';
}

/**
 * 识别 A 股无涨跌幅限制新股（注册制沪深上市前 5 个交易日、北交所上市首日，或 N/C 汉字前缀新股）。
 *
 * - 优先依据 1-based 上市交易日数 listedTradingDays（1 = 上市首日）：
 *   北交所 <= 1，沪深主板/创业板/科创板 <= 5；第 6 个交易日（北交所第 2 日）起恢复涨跌幅限制。
 * - 若未传入有效 listedTradingDays，则依据名称 N/C + 汉字前缀兜底识别（避免误伤纯英文简称）。
 */
function isCnNoPriceLimitNewStock(input = {}) {
  const { code, name, listedTradingDays } = input || {};
  const info = code ? classifyCnCode(code) : null;
  const isBse = Boolean(info && (info.isBse || info.is30cm));

  const daysRaw = toFiniteNumberOrNull(listedTradingDays);
  if (daysRaw != null) {
    const days = Math.trunc(daysRaw);
    if (days >= 1) {
      return isBse ? days <= 1 : days <= 5;
    }
  }

  if (typeof name === 'string' && name.trim()) {
    const normalized = name
      .trim()
      .replace(/[\uFF21-\uFF3A\uFF41-\uFF5A]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
    if (/^[NC][\u4e00-\u9fa5]/.test(normalized)) {
      return true;
    }
  }

  return false;
}

module.exports = {
  classifyCnCode,
  getCnBoardPriceLimitPct,
  isStStockName,
  classifyLimitUpBoardStyle,
  isCnNoPriceLimitNewStock,
  toEmSecid,
  toTxCode,
  toCanonicalCnSymbol,
};
