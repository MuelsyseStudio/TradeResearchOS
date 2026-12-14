'use strict';

/**
 * 零外部依赖 · 机构级真公式 Excel (.xlsx) 估值底稿导出器
 *
 * 严格遵循跨表真公式链接与零假数回填契约：
 * 1. Raw Data          — 原始历史财报（显式单位/倍率/币种/汇率归一，保留真实 0，缺项留空绝不造假）
 * 2. Operating Drivers — 蓝色可调假设区（支持显式 drivers.waccPct 覆盖并透明披露）
 * 3. Revenue Model     — 历史基期 + 5年预测营收（全部公式引用 Raw Data 与 Operating Drivers）
 * 4. Income Statement  — 历史 + 5年预测利润表（Revenue/GrossProfit/EBIT/Tax/NOPAT 全公式）
 * 5. Balance Sheet     — 营运资本、固定资产、现金与债务框架（含 Balance Check 校验行）
 * 6. Cash Flow         — NOPAT + D&A - CapEx - ΔNWC = FCFF 自由现金流（全公式）
 * 7. DCF               — WACC 公式（优先显式 waccPct，否则 CAPM）+ 5年 FCFF 折现 + Gordon Growth / 退出倍数 + EV→股权价值→每股隐含价值
 * 8. Comps & Sensitivity — 5×5 WACC × Terminal Growth 2D 敏感性矩阵 + 同行可比估值统计（空 peers 仅跳过同行统计，绝不回填假 ROE）
 *
 * 模式隔离：
 * - production（默认）：严格校验真实财报与估值前提，绝不生成任何虚拟财报/100M股本/15%ROE 假数；
 * - sample_template（显式请求）：仅用于生成演示模板，显式标注示例来源。
 *
 * 零外部 npm/pip 依赖：使用 Node 内置 zlib 构建标准 ECMA-376 OOXML SpreadsheetML 压缩包。
 */

const zlib = require('node:zlib');

// -------------------- Structured Error --------------------

class ValuationExportError extends Error {
  constructor(errorCode, message, { httpStatus = 422, details = {} } = {}) {
    super(message);
    this.name = 'ValuationExportError';
    this.errorCode = errorCode;
    this.httpStatus = httpStatus;
    this.statusCode = httpStatus;
    this.details = details;
  }
}

// -------------------- Minimal Standards-Compliant ZIP Builder --------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(String(entry.content), 'utf8');
    const compBuf = zlib.deflateRawSync(rawBuf, { level: 6 });
    const crc = crc32(rawBuf);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 filename
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, compBuf);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralChunks.push(central, nameBuf);

    offset += local.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

// -------------------- Minimal OOXML SpreadsheetML Helpers --------------------

const INVALID_XML_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g;
const LONE_SURROGATE_RE = /([\uD800-\uDBFF][\uDC00-\uDFFF])|[\uD800-\uDFFF]/g;

function xmlEsc(val) {
  return String(val ?? '')
    .replace(INVALID_XML_CTRL_RE, '')
    .replace(LONE_SURROGATE_RE, (_, validPair) => validPair || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(colIdx1Based) {
  let n = colIdx1Based;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

// Style indices in styles.xml:
// 0: default text
// 1: title bold navy (13pt)
// 2: table header (white bold on navy fill)
// 3: input number (blue text, 0.00)
// 4: input percent (blue text, 0.0%)
// 5: formula number (black, #,##0.00)
// 6: formula percent (black, 0.0%)
// 7: bold total number (bold, top/bottom border, #,##0.00)
// 8: section subheader (bold light gray fill)
// 9: note / muted text
// 10: bold total percent (0.0%)

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="2">
    <numFmt numFmtId="164" formatCode="#,##0.00"/>
    <numFmt numFmtId="165" formatCode="0.0%"/>
  </numFmts>
  <fonts count="5">
    <font><sz val="10"/><color rgb="FF16181D"/><name val="Calibri"/></font>
    <font><b/><sz val="13"/><color rgb="FF102A43"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
    <font><sz val="10"/><color rgb="FF0044CC"/><name val="Calibri"/></font>
    <font><b/><sz val="10"/><color rgb="FF102A43"/><name val="Calibri"/></font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FF1A365D"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEDF2F7"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD9E2EC"/></left>
      <right style="thin"><color rgb="FFD9E2EC"/></right>
      <top style="thin"><color rgb="FFD9E2EC"/></top>
      <bottom style="thin"><color rgb="FFD9E2EC"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left/><right/>
      <top style="thin"><color rgb="FF102A43"/></top>
      <bottom style="double"><color rgb="FF102A43"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="11">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="2" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="3" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="3" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
    <xf numFmtId="165" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1"/>
    <xf numFmtId="164" fontId="4" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="4" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="165" fontId="4" fillId="3" borderId="2" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>
  </cellXfs>
</styleSheet>`;
}

function createSheetBuilder(name, colWidths = []) {
  const rows = [];
  return {
    name,
    colWidths,
    addRow(cells) {
      rows.push(cells);
      return rows.length;
    },
    toXml() {
      const colsXml = colWidths.length
        ? `<cols>${colWidths.map((w, i) => `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>`
        : '';
      const rowsXml = rows
        .map((cells, rIdx) => {
          const rNum = rIdx + 1;
          const cellXml = cells
            .map((cell, cIdx) => {
              if (cell === null || cell === undefined) return '';
              const ref = `${colLetter(cIdx + 1)}${rNum}`;
              if (typeof cell === 'object' && cell.f) {
                const sAttr = cell.s != null ? ` s="${cell.s}"` : '';
                const fText = String(cell.f).replace(/^=/, '');
                const vXml = cell.v != null && typeof cell.v === 'number' && Number.isFinite(cell.v) ? `<v>${cell.v}</v>` : '';
                return `<c r="${ref}"${sAttr}><f>${xmlEsc(fText)}</f>${vXml}</c>`;
              }
              if (typeof cell === 'object') {
                const sAttr = cell.s != null ? ` s="${cell.s}"` : '';
                if (typeof cell.v === 'number' && Number.isFinite(cell.v)) {
                  return `<c r="${ref}"${sAttr}><v>${cell.v}</v></c>`;
                }
                if (cell.v === null || cell.v === undefined) {
                  return '';
                }
                return `<c r="${ref}" t="inlineStr"${sAttr}><is><t>${xmlEsc(cell.v)}</t></is></c>`;
              }
              if (typeof cell === 'number' && Number.isFinite(cell)) {
                return `<c r="${ref}"><v>${cell}</v></c>`;
              }
              return `<c r="${ref}" t="inlineStr"><is><t>${xmlEsc(cell)}</t></is></c>`;
            })
            .filter(Boolean)
            .join('');
          return `<row r="${rNum}">${cellXml}</row>`;
        })
        .join('');
      return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  ${colsXml}
  <sheetData>${rowsXml}</sheetData>
</worksheet>`;
    },
  };
}

function buildWorkbookXlsx(sheets) {
  const entries = [
    {
      name: '[Content_Types].xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  ${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('\n  ')}
</Types>`,
    },
    {
      name: '_rels/.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <calcPr calcId="191029" fullCalcOnLoad="1"/>
  <sheets>
    ${sheets.map((s, i) => `<sheet name="${xmlEsc(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('\n    ')}
  </sheets>
</workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      content: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  ${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('\n  ')}
  <Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`,
    },
    {
      name: 'xl/styles.xml',
      content: buildStylesXml(),
    },
  ];

  sheets.forEach((s, i) => {
    entries.push({ name: `xl/worksheets/sheet${i + 1}.xml`, content: s.toXml() });
  });

  return createZipBuffer(entries);
}

// -------------------- Strict Numeric / Unit / Currency Helpers --------------------

const MONETARY_UNIT_SCALES = {
  '1': 1,
  raw: 1,
  unit: 1,
  base: 1,
  yuan: 1,
  dollar: 1,
  thousand: 1e3,
  k: 1e3,
  '1000': 1e3,
  ten_thousand: 1e4,
  wan: 1e4,
  '10000': 1e4,
  million: 1e6,
  mil: 1e6,
  m: 1e6,
  '1000000': 1e6,
  yi: 1e8,
  '100000000': 1e8,
  billion: 1e9,
  b: 1e9,
  '1000000000': 1e9,
};

const STRICT_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?[0-9]+)?$/;

function parseStrictFiniteNumber(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? (Object.is(val, -0) ? 0 : val) : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed || !STRICT_NUMBER_RE.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? (Object.is(n, -0) ? 0 : n) : null;
  }
  return null;
}

function parseOptionalNumber(val) {
  return parseStrictFiniteNumber(val);
}

function normalizeCurrency(val) {
  const raw = String(val ?? '').trim().toUpperCase();
  if (!raw) return '';
  if (raw === 'RMB' || raw === 'CNH') return 'CNY';
  return raw;
}

function resolveUnitScale(row, topUnitScale, topMonetaryUnit) {
  const rawExplicit = row?.unit_scale ?? row?.unitScale ?? topUnitScale;
  if (rawExplicit !== null && rawExplicit !== undefined && rawExplicit !== '') {
    const scale = parseOptionalNumber(rawExplicit);
    if (scale === null || scale <= 0) {
      throw new ValuationExportError(
        'INVALID_UNIT_SCALE',
        `财报单位倍率 unit_scale 必须为正数，收到：${String(rawExplicit)}`,
        { details: { unitScale: rawExplicit } }
      );
    }
    return { scale, explicit: true };
  }
  const unitName = String(row?.monetary_unit ?? row?.monetaryUnit ?? topMonetaryUnit ?? '').trim().toLowerCase();
  if (unitName && Object.prototype.hasOwnProperty.call(MONETARY_UNIT_SCALES, unitName)) {
    return { scale: MONETARY_UNIT_SCALES[unitName], explicit: true };
  }
  return { scale: 1e6, explicit: false };
}

function resolveFxRate(fromCur, toCur, { rowFxRate = null, fxRate = null, fxRates = null, allowScalarFxRate = true } = {}) {
  const from = normalizeCurrency(fromCur);
  const to = normalizeCurrency(toCur);
  if (!from || !to || from === to) return 1;

  // 1. Explicit per-row FX rate (unambiguously scoped to this row's currency -> target)
  const perRow = parseOptionalNumber(rowFxRate);
  if (perRow !== null) {
    if (perRow <= 0) {
      throw new ValuationExportError(
        'INVALID_FX_RATE',
        `单期汇率 fxRate 必须为正数（${from} -> ${to}），收到：${String(rowFxRate)}`,
        { details: { fromCurrency: from, toCurrency: to, fxRate: rowFxRate } }
      );
    }
    return perRow;
  }

  // 2. Explicit currency-pair map (e.g. fxRates: { 'USD/CNY': 7.2, 'HKD/CNY': 0.92 })
  if (fxRates && typeof fxRates === 'object') {
    const directKeys = [
      `${from}/${to}`,
      `${from}->${to}`,
      `${from}_${to}`,
      `${from}_TO_${to}`,
      `${from}${to}`,
    ];
    for (const k of directKeys) {
      const rawVal = fxRates[k] ?? fxRates[k.toLowerCase()];
      if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
        const candidate = parseOptionalNumber(rawVal);
        if (candidate === null || candidate <= 0) {
          throw new ValuationExportError(
            'INVALID_FX_RATE',
            `币种对汇率 fxRates[${k}] 必须为正数，收到：${String(rawVal)}`,
            { details: { fromCurrency: from, toCurrency: to, pairKey: k, fxRate: rawVal } }
          );
        }
        return candidate;
      }
    }
    const inverseKeys = [
      `${to}/${from}`,
      `${to}->${from}`,
      `${to}_${from}`,
      `${to}_TO_${from}`,
      `${to}${from}`,
    ];
    for (const k of inverseKeys) {
      const rawVal = fxRates[k] ?? fxRates[k.toLowerCase()];
      if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
        const candidate = parseOptionalNumber(rawVal);
        if (candidate === null || candidate <= 0) {
          throw new ValuationExportError(
            'INVALID_FX_RATE',
            `币种对汇率 fxRates[${k}] 必须为正数，收到：${String(rawVal)}`,
            { details: { fromCurrency: from, toCurrency: to, pairKey: k, fxRate: rawVal } }
          );
        }
        return 1 / candidate;
      }
    }
  }

  // 3. Top-level scalar fxRate ONLY when at most ONE distinct non-target currency exists
  const direct = parseOptionalNumber(fxRate);
  if (direct !== null) {
    if (direct <= 0) {
      throw new ValuationExportError(
        'INVALID_FX_RATE',
        `汇率 fxRate 必须为正数（${from} -> ${to}），收到：${String(fxRate)}`,
        { details: { fromCurrency: from, toCurrency: to, fxRate } }
      );
    }
    if (!allowScalarFxRate) {
      return null;
    }
    return direct;
  }

  return null;
}

function toMillions(rawVal, unitScale, fxMultiplier = 1) {
  const n = parseOptionalNumber(rawVal);
  if (n === null) return null;
  const out = (n * unitScale * fxMultiplier) / 1e6;
  return Object.is(out, -0) ? 0 : out;
}

function buildSampleAnnualRows() {
  const baseYr = new Date().getFullYear() - 1;
  return [
    {
      year: baseYr - 2,
      yearEnd: `${baseYr - 2}-12-31`,
      currency: 'CNY',
      originalCurrency: 'CNY',
      unitScale: 1e6,
      unitScaleExplicit: true,
      fxRateApplied: 1,
      revenue: 800,
      netProfit: 96,
      ocf: 110,
      capex: 48,
      fcf: 62,
      grossMargin: 0.34,
      netMargin: 0.12,
      debtRatio: 0.42,
      totalAssets: 1120,
      ebit: null,
      monetaryFunds: 168,
      interestBearingDebt: 211.68,
      sharesMil: 100,
      source: '示例模板数据 (sample_template，非真实财报)',
    },
    {
      year: baseYr - 1,
      yearEnd: `${baseYr - 1}-12-31`,
      currency: 'CNY',
      originalCurrency: 'CNY',
      unitScale: 1e6,
      unitScaleExplicit: true,
      fxRateApplied: 1,
      revenue: 900,
      netProfit: 112,
      ocf: 128,
      capex: 54,
      fcf: 74,
      grossMargin: 0.35,
      netMargin: 0.124444,
      debtRatio: 0.40,
      totalAssets: 1250,
      ebit: null,
      monetaryFunds: 187.5,
      interestBearingDebt: 225,
      sharesMil: 100,
      source: '示例模板数据 (sample_template，非真实财报)',
    },
    {
      year: baseYr,
      yearEnd: `${baseYr}-12-31`,
      currency: 'CNY',
      originalCurrency: 'CNY',
      unitScale: 1e6,
      unitScaleExplicit: true,
      fxRateApplied: 1,
      revenue: 1000,
      netProfit: 130,
      ocf: 145,
      capex: 60,
      fcf: 85,
      grossMargin: 0.36,
      netMargin: 0.13,
      debtRatio: 0.38,
      totalAssets: 1400,
      ebit: null,
      monetaryFunds: 210,
      interestBearingDebt: 239.4,
      sharesMil: 100,
      source: '示例模板数据 (sample_template，非真实财报)',
    },
  ];
}

function extractInterestBearingDebt(row, unitScale, fxMultiplier) {
  const directDebt = parseStrictFiniteNumber(
    row.total_debt ?? row.totalDebt ?? row.interest_bearing_debt ?? row.interestBearingDebt
  );
  if (directDebt !== null) {
    return toMillions(directDebt, unitScale, fxMultiplier);
  }
  // Only derive total interest-bearing debt from components when ALL 5 component fields
  // are explicitly provided as valid strict numbers (NEVER treat partial short_loan=0 with missing siblings as 0!).
  const rawParts = [
    row.short_loan ?? row.shortLoan,
    row.noncurrent_liab_1y ?? row.noncurrentLiab1y ?? row.non_current_liab_due_1y ?? row.nonCurrentLiabDue1y,
    row.long_loan ?? row.longLoan,
    row.bonds_payable ?? row.bondsPayable,
    row.lease_liab ?? row.leaseLiab,
  ];
  const parsedParts = rawParts.map(parseStrictFiniteNumber);
  if (parsedParts.every((v) => v !== null)) {
    const sumRaw = parsedParts.reduce((a, b) => a + b, 0);
    return toMillions(sumRaw, unitScale, fxMultiplier);
  }
  return null;
}

function normalizeAnnualRows(
  rawAnnual = [],
  {
    mode = 'production',
    reportingCurrency = '',
    targetCurrency = '',
    topUnitScale = null,
    topMonetaryUnit = '',
    fxRate = null,
    fxRates = null,
    extraForeignCurrencies = [],
  } = {}
) {
  const list = Array.isArray(rawAnnual) ? [...rawAnnual].filter((r) => r && typeof r === 'object') : [];
  if (list.length === 0) {
    if (mode === 'sample_template') {
      return {
        rows: buildSampleAnnualRows(),
        reportingCurrency: 'CNY',
        valuationCurrency: targetCurrency || 'CNY',
        fxRateApplied: 1,
        fxRatesApplied: {},
        distinctForeignCurrencies: [],
        allowScalarFxRate: true,
        unitScaleExplicit: true,
        unitScalesUsed: [1e6],
      };
    }
    throw new ValuationExportError(
      'MISSING_ANNUAL_FINANCIALS',
      '缺少真实历史财报数据（annual 为空），生产模式已阻断导出，绝不回填虚拟营收 1000；如需空白演示底稿请显式传入 mode="sample_template"。',
      { httpStatus: 422, details: { annualCount: 0, mode } }
    );
  }

  list.sort((a, b) => Number(a.fiscal_year ?? a.fiscalYear ?? 0) - Number(b.fiscal_year ?? b.fiscalYear ?? 0));
  const recent = list.slice(-5);

  const rowCurrencies = recent.map((r) => normalizeCurrency(r.currency || reportingCurrency || targetCurrency || 'CNY'));
  const distinctRowCurrencies = [...new Set(rowCurrencies.filter(Boolean))];
  const effectiveReportingCur =
    normalizeCurrency(reportingCurrency) ||
    rowCurrencies[rowCurrencies.length - 1] ||
    normalizeCurrency(targetCurrency) ||
    'CNY';
  const effectiveTargetCur = normalizeCurrency(targetCurrency) || effectiveReportingCur;

  const distinctForeignCurrencies = [
    ...new Set(
      [...rowCurrencies, ...(Array.isArray(extraForeignCurrencies) ? extraForeignCurrencies : [])]
        .map(normalizeCurrency)
        .filter((c) => c && c !== effectiveTargetCur)
    ),
  ];
  const allowScalarFxRate = distinctForeignCurrencies.length <= 1;
  const fxRatesApplied = {};

  const unitScalesUsed = [];
  let allUnitScaleExplicit = true;
  let primaryFxApplied = 1;

  const normalized = recent.map((r, idx) => {
    const { scale: unitScale, explicit: unitScaleExplicit } = resolveUnitScale(r, topUnitScale, topMonetaryUnit);
    if (!unitScaleExplicit) allUnitScaleExplicit = false;
    unitScalesUsed.push(unitScale);

    const rowCur = rowCurrencies[idx] || effectiveReportingCur;
    const rowFx = resolveFxRate(rowCur, effectiveTargetCur, {
      rowFxRate: r.fx_rate ?? r.fxRate ?? null,
      fxRate,
      fxRates,
      allowScalarFxRate,
    });
    if (rowFx === null) {
      const hasAmbiguousScalar = !allowScalarFxRate && parseOptionalNumber(fxRate) !== null;
      const errMsg = hasAmbiguousScalar
        ? `检测到多源财报币种（${distinctForeignCurrencies.join(', ')} -> ${effectiveTargetCur}），禁止将单一标量 fxRate=${String(fxRate)} 复用至不同币种；请通过 fxRates 按币种对提供汇率（如 { "${rowCur}/${effectiveTargetCur}": ... }）或逐期提供 fx_rate。`
        : `检测到跨币种口径不一致（财报币种 ${rowCur} vs 估值/市场币种 ${effectiveTargetCur}），缺少显式汇率 fxRate/fxRates，已阻断 1:1 跨币种加总与每股估值。`;
      throw new ValuationExportError('MISSING_FX_RATE', errMsg, {
        httpStatus: 422,
        details: {
          reportingCurrency: rowCur,
          marketCurrency: effectiveTargetCur,
          distinctRowCurrencies,
          distinctForeignCurrencies,
          ambiguousScalarFxRate: hasAmbiguousScalar,
          fiscalYear: r.fiscal_year ?? r.fiscalYear ?? null,
        },
      });
    }
    if (rowCur !== effectiveTargetCur) {
      fxRatesApplied[`${rowCur}/${effectiveTargetCur}`] = rowFx;
    }
    if (idx === recent.length - 1) primaryFxApplied = rowFx;

    const rev = toMillions(r.revenue, unitScale, rowFx);
    const np = toMillions(r.net_profit_parent ?? r.netProfitParent ?? r.net_profit ?? r.netProfit, unitScale, rowFx);
    const ocf = toMillions(r.ocf, unitScale, rowFx);
    const capexRawVal = toMillions(r.capex, unitScale, rowFx);
    const capex = capexRawVal !== null ? Math.abs(capexRawVal) : null;
    const fcfRawVal = toMillions(r.fcf, unitScale, rowFx);
    const fcf = fcfRawVal !== null ? fcfRawVal : (ocf !== null && capex !== null ? ocf - capex : null);
    const totalAssets = toMillions(r.total_assets ?? r.totalAssets, unitScale, rowFx);
    const totalLiab = toMillions(r.total_liab ?? r.totalLiab, unitScale, rowFx);
    const ebit = toMillions(r.ebit ?? r.operating_profit ?? r.operatingProfit, unitScale, rowFx);
    const operatingCost = toMillions(r.operating_cost ?? r.operatingCost, unitScale, rowFx);
    const monetaryFunds = toMillions(
      r.monetary_funds ?? r.monetaryFunds ?? r.cash_and_equivalents ?? r.cashAndEquivalents ?? r.cash,
      unitScale,
      rowFx
    );
    const interestBearingDebt = extractInterestBearingDebt(r, unitScale, rowFx);

    const gmPct = parseOptionalNumber(r.gross_margin_pct ?? r.grossMarginPct);
    const grossMargin =
      gmPct !== null
        ? gmPct / 100
        : rev !== null && rev > 0 && operatingCost !== null
        ? (rev - operatingCost) / rev
        : null;

    const nmPct = parseOptionalNumber(r.net_margin_pct ?? r.netMarginPct);
    const netMargin =
      nmPct !== null
        ? nmPct / 100
        : rev !== null && rev > 0 && np !== null
        ? np / rev
        : null;

    const drPct = parseOptionalNumber(r.debt_ratio_pct ?? r.debtRatioPct);
    const debtRatio =
      drPct !== null
        ? drPct / 100
        : totalAssets !== null && totalAssets > 0 && totalLiab !== null
        ? totalLiab / totalAssets
        : null;

    const sharesMilDirect = parseOptionalNumber(r.shares_mil ?? r.sharesMil);
    const sharesRaw = parseOptionalNumber(r.shares ?? r.total_shares ?? r.totalShares);
    const sharesMil = sharesMilDirect !== null ? sharesMilDirect : sharesRaw !== null ? sharesRaw / 1e6 : null;

    const yearParsed = parseOptionalNumber(r.fiscal_year ?? r.fiscalYear);

    return {
      year: yearParsed !== null ? Math.trunc(yearParsed) : new Date().getFullYear() - 1,
      yearEnd: String(r.fiscal_year_end ?? r.fiscalYearEnd ?? ''),
      currency: effectiveTargetCur,
      originalCurrency: rowCur,
      unitScale,
      unitScaleExplicit,
      fxRateApplied: rowFx,
      revenue: rev,
      netProfit: np,
      ocf,
      capex,
      fcf,
      grossMargin,
      netMargin,
      debtRatio,
      totalAssets,
      ebit,
      monetaryFunds,
      interestBearingDebt,
      sharesMil,
      source: String(r.source_name ?? r.sourceName ?? r.source_ref ?? r.source ?? '三库工作台财报档案'),
    };
  });

  return {
    rows: normalized,
    reportingCurrency: effectiveReportingCur,
    valuationCurrency: effectiveTargetCur,
    fxRateApplied: primaryFxApplied,
    fxRatesApplied,
    distinctForeignCurrencies,
    allowScalarFxRate,
    unitScaleExplicit: allUnitScaleExplicit,
    unitScalesUsed: [...new Set(unitScalesUsed)],
  };
}

// -------------------- Valuation Model Assembly --------------------

function buildValuationModelXlsx({
  mode = 'production',
  companyName = '目标公司',
  symbol = '000000.SH',
  currency = '',
  reportingCurrency = '',
  quoteCurrency = '',
  marketCurrency = '',
  valuationCurrency = '',
  targetCurrency = '',
  unitScale = null,
  unit_scale = null,
  monetaryUnit = '',
  fxRate = null,
  fx_rate = null,
  fxRates = null,
  shares = null,
  sharesMil = null,
  dataCutoff = new Date().toISOString().slice(0, 10),
  dataSource = '',
  annual = [],
  peers = [],
  drivers = {},
} = {}) {
  const normalizedMode = mode === 'sample_template' ? 'sample_template' : 'production';
  const drv = drivers && typeof drivers === 'object' ? drivers : {};

  // Determine reporting vs target/market currency explicitly
  const explicitQuoteOrMarketCur = normalizeCurrency(
    valuationCurrency ||
      targetCurrency ||
      quoteCurrency ||
      marketCurrency ||
      drv.valuationCurrency ||
      drv.targetCurrency ||
      drv.quoteCurrency ||
      drv.marketCurrency
  );
  const explicitBaseCur = normalizeCurrency(currency);
  const explicitReportingCur = normalizeCurrency(
    reportingCurrency ||
      drv.reportingCurrency ||
      (explicitQuoteOrMarketCur && explicitBaseCur && explicitQuoteOrMarketCur !== explicitBaseCur ? explicitBaseCur : '')
  );
  const explicitTargetCur = explicitQuoteOrMarketCur || explicitBaseCur;
  const effectiveFxRateInput = fxRate ?? fx_rate ?? drv.fxRate ?? drv.fx_rate ?? null;
  const effectiveFxRates = fxRates || drv.fxRates || null;
  const effectiveTopUnitScale = unit_scale ?? unitScale ?? drv.unit_scale ?? drv.unitScale ?? null;
  const effectiveTopMonetaryUnit = monetaryUnit || drv.monetaryUnit || '';

  const explicitQuoteCurCheck = normalizeCurrency(
    quoteCurrency || marketCurrency || drv.quoteCurrency || drv.marketCurrency
  );
  const extraForeignCurrencies = [];
  if (parseOptionalNumber(drv.cashMil) !== null && (drv.cashCurrency || drv.bridgeCurrency)) {
    extraForeignCurrencies.push(drv.cashCurrency || drv.bridgeCurrency);
  }
  if (parseOptionalNumber(drv.debtMil) !== null && (drv.debtCurrency || drv.bridgeCurrency)) {
    extraForeignCurrencies.push(drv.debtCurrency || drv.bridgeCurrency);
  }
  if (explicitQuoteCurCheck && explicitTargetCur && explicitQuoteCurCheck !== explicitTargetCur) {
    extraForeignCurrencies.push(explicitQuoteCurCheck);
  }

  const normalizedAnnual = normalizeAnnualRows(annual, {
    mode: normalizedMode,
    reportingCurrency: explicitReportingCur,
    targetCurrency: explicitTargetCur,
    topUnitScale: effectiveTopUnitScale,
    topMonetaryUnit: effectiveTopMonetaryUnit,
    fxRate: effectiveFxRateInput,
    fxRates: effectiveFxRates,
    extraForeignCurrencies,
  });

  const hist = normalizedAnnual.rows;
  const latest = hist[hist.length - 1];
  const baseYear = latest.year;
  const cur = normalizedAnnual.valuationCurrency;
  const repCur = normalizedAnnual.reportingCurrency;
  const fxRateApplied = normalizedAnnual.fxRateApplied;
  const fxRatesApplied = { ...(normalizedAnnual.fxRatesApplied || {}) };
  const projYears = [1, 2, 3, 4, 5].map((n) => baseYear + n);

  const missingFields = new Set();
  const warnings = [];
  const blockedSections = [];

  if (latest.revenue === null) missingFields.add('revenue');
  if (latest.netProfit === null) missingFields.add('netProfit');
  if (latest.ocf === null) missingFields.add('ocf');
  if (latest.capex === null) missingFields.add('capex');
  if (latest.grossMargin === null) missingFields.add('grossMargin');
  if (latest.netMargin === null) missingFields.add('netMargin');
  if (latest.debtRatio === null) missingFields.add('debtRatio');
  if (latest.totalAssets === null) missingFields.add('totalAssets');

  // Also check explicit bridge item currency overrides (cashCurrency / debtCurrency / bridgeCurrency)
  const bridgeCurDefault = normalizeCurrency(drv.bridgeCurrency || cur);
  const cashCur = normalizeCurrency(drv.cashCurrency || bridgeCurDefault);
  const debtCur = normalizeCurrency(drv.debtCurrency || bridgeCurDefault);

  const convertBridgeValue = (rawVal, itemCur, fieldName) => {
    const n = parseOptionalNumber(rawVal);
    if (n === null) return null;
    const fx = resolveFxRate(itemCur, cur, {
      fxRate: effectiveFxRateInput,
      fxRates: effectiveFxRates,
      allowScalarFxRate: normalizedAnnual.allowScalarFxRate,
    });
    if (fx === null) {
      throw new ValuationExportError(
        'MISSING_FX_RATE',
        `估值桥科目 ${fieldName} 币种 (${itemCur}) 与估值币种 (${cur}) 不一致且缺少显式汇率 fxRate/fxRates，已阻断跨币种加总。`,
        {
          httpStatus: 422,
          details: { field: fieldName, reportingCurrency: itemCur, marketCurrency: cur },
        }
      );
    }
    if (itemCur && itemCur !== cur) {
      fxRatesApplied[`${itemCur}/${cur}`] = fx;
    }
    return n * fx;
  };

  // Validate cross-currency when marketCurrency/quoteCurrency explicitly differs from valuation currency
  let quoteFxRate = null;
  if (explicitQuoteCurCheck && explicitQuoteCurCheck !== cur) {
    const qFx = resolveFxRate(cur, explicitQuoteCurCheck, {
      fxRate: effectiveFxRateInput,
      fxRates: effectiveFxRates,
      allowScalarFxRate: normalizedAnnual.allowScalarFxRate,
    });
    if (qFx === null) {
      throw new ValuationExportError(
        'MISSING_FX_RATE',
        `财报估值币种 (${cur}) 与市场报价币种 (${explicitQuoteCurCheck}) 不一致且缺少显式汇率 fxRate/fxRates，已阻断每股估值换算。`,
        {
          httpStatus: 422,
          details: { reportingCurrency: cur, marketCurrency: explicitQuoteCurCheck },
        }
      );
    }
    quoteFxRate = qFx;
    fxRatesApplied[`${cur}/${explicitQuoteCurCheck}`] = qFx;
  }
  const hasQuoteCurrencyConversion = Boolean(explicitQuoteCurCheck && explicitQuoteCurCheck !== cur && quoteFxRate !== null);

  // Historical growth rate (only derived from real positive prior revenue; zero revenue handled safely)
  const prevRow = hist.length >= 2 ? hist[hist.length - 2] : null;
  const histGrowth =
    prevRow && prevRow.revenue !== null && prevRow.revenue > 0 && latest.revenue !== null
      ? Math.max(-0.5, Math.min(1.0, (latest.revenue - prevRow.revenue) / prevRow.revenue))
      : normalizedMode === 'sample_template'
      ? 0.12
      : 0;

  const explicitGY1 = parseOptionalNumber(drv.revenueGrowthY1Pct);
  const gY1 = explicitGY1 !== null ? explicitGY1 / 100 : histGrowth;
  const resolveGrowthStep = (explicitKey, decayFactor, floorPct = null) => {
    const exp = parseOptionalNumber(drv[explicitKey]);
    if (exp !== null) return exp / 100;
    if (gY1 === 0) return 0;
    const rawPct = gY1 * 100 * decayFactor;
    return (floorPct !== null && gY1 > 0 ? Math.max(floorPct, rawPct) : rawPct) / 100;
  };
  const gSteps = [
    gY1,
    resolveGrowthStep('revenueGrowthY2Pct', 0.9),
    resolveGrowthStep('revenueGrowthY3Pct', 0.8),
    resolveGrowthStep('revenueGrowthY4Pct', 0.7),
    resolveGrowthStep('revenueGrowthY5Pct', 0.6, 4),
  ];

  const taxRateInput = parseOptionalNumber(drv.taxRatePct);
  const taxRate = taxRateInput !== null ? Math.max(0, Math.min(0.6, taxRateInput / 100)) : 0.18;

  // Gross margin: explicit driver or real historical; NEVER fabricate 35% in production
  const gmInput = parseOptionalNumber(drv.grossMarginPct);
  const gmBase = gmInput !== null ? gmInput / 100 : latest.grossMargin;
  if (gmBase === null) missingFields.add('grossMarginPct');

  // EBIT margin: explicit driver, or real historical EBIT/rev, or derived from real historical netMargin/(1-taxRate);
  // NEVER fabricate 14% in production when all profit metrics are missing!
  const ebitInput = parseOptionalNumber(drv.ebitMarginPct);
  let ebitMarginBase = null;
  let ebitMarginNote = '缺少历史利润数据与显式假设（未自动估算）';
  if (ebitInput !== null) {
    ebitMarginBase = ebitInput / 100;
    ebitMarginNote = '用户显式指定 EBIT Margin';
  } else if (latest.ebit !== null && latest.revenue !== null && latest.revenue > 0) {
    ebitMarginBase = latest.ebit / latest.revenue;
    ebitMarginNote = '源自最新年报披露 EBIT / 营收';
  } else if (latest.netMargin !== null) {
    ebitMarginBase = taxRate < 1 ? latest.netMargin / (1 - taxRate) : latest.netMargin;
    ebitMarginNote = '由最新年报净利率按有效税率还原推导';
  } else if (latest.revenue === 0 && (latest.netProfit === 0 || latest.ebit === 0)) {
    ebitMarginBase = 0;
    ebitMarginNote = '基期真实零营收且零利润，默认 0%';
  } else if (normalizedMode === 'sample_template') {
    ebitMarginBase = 0.16;
    ebitMarginNote = '示例模板假设';
  } else {
    missingFields.add('ebitMarginPct');
  }

  const daInput = parseOptionalNumber(drv.daPctOfRev);
  const daPct = daInput !== null ? daInput / 100 : 0.045;

  // CapEx %: explicit driver or real historical CapEx/Rev; NEVER fabricate 6% in production
  const capexInput = parseOptionalNumber(drv.capexPctOfRev);
  let capexPct = null;
  let capexPctNote = '缺少历史 CapEx 与显式假设（未自动估算）';
  if (capexInput !== null) {
    capexPct = capexInput / 100;
    capexPctNote = '用户显式指定 CapEx/Rev';
  } else if (latest.capex !== null && latest.revenue !== null && latest.revenue > 0) {
    capexPct = latest.capex / latest.revenue;
    capexPctNote = '源自最新年报披露 CapEx / 营收';
  } else if (latest.revenue === 0 && latest.capex === 0) {
    capexPct = 0;
    capexPctNote = '基期真实零营收且零 CapEx';
  } else if (normalizedMode === 'sample_template') {
    capexPct = 0.06;
    capexPctNote = '示例模板假设';
  } else {
    missingFields.add('capexPctOfRev');
  }

  const nwcInput = parseOptionalNumber(drv.nwcPctOfDeltaRev);
  const nwcPct = nwcInput !== null ? nwcInput / 100 : 0.08;

  // WACC: explicit drivers.waccPct takes strict priority and is disclosed; otherwise CAPM
  const rfInput = parseOptionalNumber(drv.riskFreeRatePct);
  const rf = (rfInput !== null ? rfInput : cur === 'USD' ? 4.2 : 2.2) / 100;
  const betaInput = parseOptionalNumber(drv.beta);
  const beta = betaInput !== null ? betaInput : 1.05;
  const erpInput = parseOptionalNumber(drv.erpPct);
  const erp = (erpInput !== null ? erpInput : cur === 'USD' ? 5.0 : 6.0) / 100;
  const kdInput = parseOptionalNumber(drv.costOfDebtPct);
  const kdPreTax = (kdInput !== null ? kdInput : cur === 'USD' ? 5.5 : 3.8) / 100;
  const dwInput = parseOptionalNumber(drv.debtWeightPct);
  const debtWeight = Math.max(0, Math.min(0.95, (dwInput !== null ? dwInput : 20) / 100));

  const explicitWaccPct = parseOptionalNumber(drv.waccPct ?? drv.wacc_pct);
  let explicitWacc = null;
  if (explicitWaccPct !== null) {
    if (explicitWaccPct <= 0) {
      throw new ValuationExportError(
        'INVALID_WACC',
        `显式指定的 drivers.waccPct 必须大于 0%，收到：${explicitWaccPct}%`,
        { httpStatus: 422, details: { waccPct: explicitWaccPct } }
      );
    }
    explicitWacc = explicitWaccPct / 100;
  }

  const capmKe = rf + beta * erp;
  const capmWacc = (1 - debtWeight) * capmKe + debtWeight * kdPreTax * (1 - taxRate);
  const effectiveWacc = explicitWacc !== null ? explicitWacc : capmWacc;
  const waccSource = explicitWacc !== null ? 'explicit_driver_override' : 'capm_derived';

  if (!Number.isFinite(effectiveWacc) || effectiveWacc <= 0) {
    throw new ValuationExportError(
      'INVALID_WACC',
      `计算得到的有效 WACC 必须大于 0%，当前：${(effectiveWacc * 100).toFixed(4)}%`,
      { httpStatus: 422, details: { effectiveWaccPct: effectiveWacc * 100, waccSource } }
    );
  }

  // Terminal growth g: NEVER silently clamp away invalid WACC <= g!
  const terminalGInput = parseOptionalNumber(drv.terminalGrowthPct ?? drv.terminal_growth_pct);
  const terminalG = terminalGInput !== null ? terminalGInput / 100 : 0.025;

  // P0-3g: Hard guard against WACC <= g (both WACC === g and WACC < g)
  if (effectiveWacc <= terminalG + 1e-12) {
    throw new ValuationExportError(
      'INVALID_TERMINAL_GROWTH_WACC',
      `永续增长率 g (${(terminalG * 100).toFixed(2)}%) 必须严格小于折现率 WACC (${(effectiveWacc * 100).toFixed(2)}%)，Gordon Growth 终值与每股估值已阻断，绝不输出虚假终值。`,
      {
        httpStatus: 422,
        details: {
          waccPct: Number((effectiveWacc * 100).toFixed(6)),
          terminalGrowthPct: Number((terminalG * 100).toFixed(6)),
          waccSource,
        },
      }
    );
  }

  const exitEvInput = parseOptionalNumber(drv.exitEvEbitda);
  const exitEvEbitda = exitEvInput !== null ? Math.max(0.5, exitEvInput) : 12.0;

  // Valuation bridge: Cash & Debt — explicit drivers or real balance sheet lines ONLY (NO fabricated asset ratios!)
  let cashMil = convertBridgeValue(drv.cashMil, cashCur, 'cashMil');
  let cashNote = '用户显式指定现金及等价物';
  if (cashMil === null) {
    if (latest.monetaryFunds !== null) {
      cashMil = latest.monetaryFunds;
      cashNote = '源自最新年报货币资金披露';
    } else if (normalizedMode === 'sample_template') {
      cashMil = Number(((latest.totalAssets || 0) * 0.15).toFixed(2));
      cashNote = '示例模板现金假设';
    } else {
      missingFields.add('cashMil');
      cashNote = '财报与参数均未提供现金（未按总资产比例估算，桥接留空）';
    }
  }

  let debtMil = convertBridgeValue(drv.debtMil, debtCur, 'debtMil');
  let debtNote = '用户显式指定有息总负债';
  if (debtMil === null) {
    if (latest.interestBearingDebt !== null) {
      debtMil = latest.interestBearingDebt;
      debtNote = '源自最新年报有息负债披露';
    } else if (normalizedMode === 'sample_template') {
      debtMil = Number(((latest.totalAssets || 0) * (latest.debtRatio || 0.38) * 0.45).toFixed(2));
      debtNote = '示例模板有息负债假设';
    } else {
      missingFields.add('debtMil');
      debtNote = '财报与参数均未提供有息负债（未按总资产比例估算，桥接留空）';
    }
  }

  // Shares (in millions): explicit drivers / body / annual ONLY; NEVER fabricate 100M in production!
  const sharesMilFromDrivers = parseOptionalNumber(drv.sharesMil ?? drv.shares_mil);
  const sharesRawFromDrivers = parseOptionalNumber(drv.shares ?? drv.totalShares ?? drv.total_shares);
  const sharesMilFromTop = parseOptionalNumber(sharesMil);
  const sharesRawFromTop = parseOptionalNumber(shares);

  let resolvedSharesMil =
    sharesMilFromDrivers ??
    (sharesRawFromDrivers !== null ? sharesRawFromDrivers / 1e6 : null) ??
    sharesMilFromTop ??
    (sharesRawFromTop !== null ? sharesRawFromTop / 1e6 : null) ??
    latest.sharesMil ??
    (normalizedMode === 'sample_template' ? 100.0 : null);

  if (resolvedSharesMil !== null && resolvedSharesMil <= 0) {
    resolvedSharesMil = null;
  }

  const dcfInputsComplete = latest.revenue !== null && ebitMarginBase !== null && capexPct !== null;
  if (!dcfInputsComplete) {
    blockedSections.push('dcf_fcff');
    warnings.push('部分核心历史科目与驱动假设缺失（未自动估算），受影响的利润/现金流/DCF 单元格已透明留空或标注阻断。');
  }

  const bridgeInputsComplete = cashMil !== null && debtMil !== null;
  const equityBridgeBlocked = !bridgeInputsComplete;
  const equityBridgeBlockReason = equityBridgeBlocked ? 'MISSING_BRIDGE' : null;
  if (equityBridgeBlocked) {
    blockedSections.push('equity_bridge');
    warnings.push('缺少账面现金或有息负债（未按 0 占位）：已保留企业价值 (EV)，显式阻断权益价值与每股隐含估值；如需零现金/零负债请显式传入 numeric 0。');
  }

  const sharesMissing = resolvedSharesMil === null;
  if (sharesMissing) {
    missingFields.add('sharesMil');
    warnings.push('缺少总股本 sharesMil：阻断每股隐含价值（绝不回填 100M 假股本）。');
  }

  const perShareBlocked = !dcfInputsComplete || equityBridgeBlocked || sharesMissing;
  let perShareBlockReason = null;
  if (!dcfInputsComplete) {
    perShareBlockReason = 'MISSING_DCF_INPUTS';
  } else if (equityBridgeBlocked && sharesMissing) {
    perShareBlockReason = 'MISSING_BRIDGE_AND_SHARES';
  } else if (equityBridgeBlocked) {
    perShareBlockReason = 'MISSING_BRIDGE';
  } else if (sharesMissing) {
    perShareBlockReason = 'MISSING_SHARES';
  }
  if (perShareBlocked) {
    blockedSections.push('per_share_valuation');
  }

  const hasZeroRevenue = hist.some((r) => r.revenue === 0);
  const validPeers = Array.isArray(peers) ? peers.filter((p) => p && typeof p === 'object') : [];
  const peersAvailable = validPeers.length > 0;
  if (!peersAvailable) {
    warnings.push('peers 为空：仅跳过同行可比统计（绝不回填假 ROE=15%），DCF 估值不受影响。');
  }

  const modeBadge = normalizedMode === 'sample_template' ? ' [示例模板 SAMPLE_TEMPLATE]' : '';
  const fxPairEntries = Object.entries(fxRatesApplied);
  const fxNote =
    fxPairEntries.length > 1
      ? `多币种汇率换算: ${fxPairEntries.map(([pair, rate]) => `${pair}=${rate}`).join('; ')}`
      : fxPairEntries.length === 1
      ? `汇率换算: 1 ${fxPairEntries[0][0].split('/')[0]} = ${fxPairEntries[0][1]} ${fxPairEntries[0][0].split('/')[1] || cur}`
      : repCur !== cur
      ? `汇率换算: 1 ${repCur} = ${fxRateApplied} ${cur}`
      : `币种一致: ${cur} (fx=1)`;
  const unitNote = normalizedAnnual.unitScaleExplicit
    ? `原始 unit_scale=${normalizedAnnual.unitScalesUsed.join(',')} → 统一归一至 ${cur} 百万`
    : `未传 unit_scale，按百万 (${cur} 百万) 原始输入口径处理`;

  // ---------- Sheet 1: Raw Data ----------
  const sRaw = createSheetBuilder('Raw Data', [28, ...hist.map(() => 16), 38]);
  sRaw.addRow([{ v: `${companyName} (${symbol}) — 原始历史财报 (${cur} 百万)${modeBadge}`, s: 1 }]);
  sRaw.addRow([{ v: `数据截止日: ${dataCutoff} | ${unitNote} | ${fxNote}`, s: 9 }]);
  sRaw.addRow([
    { v: '财务科目', s: 2 },
    ...hist.map((r) => ({ v: `FY${r.year}`, s: 2 })),
    { v: '来源与口径', s: 2 },
  ]);
  const lastHistCol = colLetter(1 + hist.length);
  const numCellOrBlank = (v, style = 3) => (v !== null && Number.isFinite(v) ? { v, s: style } : null);

  sRaw.addRow([
    '营业收入 (Revenue)',
    ...hist.map((r) => numCellOrBlank(r.revenue, 3)),
    { v: latest.revenue === null ? '缺项留空（未回填假数）' : latest.source, s: 9 },
  ]); // row 4
  sRaw.addRow([
    '归母净利润 (Net Profit)',
    ...hist.map((r) => numCellOrBlank(r.netProfit, 3)),
    { v: latest.netProfit === null ? '缺项留空（未回填假数）' : latest.source, s: 9 },
  ]); // row 5
  sRaw.addRow([
    '经营现金流 (OCF)',
    ...hist.map((r) => numCellOrBlank(r.ocf, 3)),
    { v: latest.ocf === null ? '缺项留空（未回填假数）' : latest.source, s: 9 },
  ]); // row 6
  sRaw.addRow([
    '资本开支 (CapEx)',
    ...hist.map((r) => numCellOrBlank(r.capex, 3)),
    { v: latest.capex === null ? '缺项留空（绝不按营收比例估算）' : latest.source, s: 9 },
  ]); // row 7
  sRaw.addRow([
    '自由现金流 (FCF = OCF - CapEx)',
    ...hist.map((r, i) => {
      const col = colLetter(2 + i);
      if (r.ocf !== null && r.capex !== null) return { f: `${col}6-${col}7`, s: 5 };
      if (r.fcf !== null) return { v: r.fcf, s: 3 };
      return { f: `IF(AND(ISNUMBER(${col}6),ISNUMBER(${col}7)),${col}6-${col}7,"")`, s: 5 };
    }),
    { v: 'OCF 与 CapEx 均齐备时公式计算，缺项留空', s: 9 },
  ]); // row 8
  sRaw.addRow([
    '毛利率 (Gross Margin)',
    ...hist.map((r) => numCellOrBlank(r.grossMargin, 4)),
    { v: latest.grossMargin === null ? '缺项留空（未回填 35%）' : latest.source, s: 9 },
  ]); // row 9
  sRaw.addRow([
    '净利率 (Net Margin)',
    ...hist.map((r) => numCellOrBlank(r.netMargin, 4)),
    { v: latest.netMargin === null ? '缺项留空（未回填 12%）' : latest.source, s: 9 },
  ]); // row 10
  sRaw.addRow([
    '资产负债率 (Debt Ratio)',
    ...hist.map((r) => numCellOrBlank(r.debtRatio, 4)),
    { v: latest.debtRatio === null ? '缺项留空（未回填 40%）' : latest.source, s: 9 },
  ]); // row 11
  sRaw.addRow([
    '总资产 (Total Assets)',
    ...hist.map((r) => numCellOrBlank(r.totalAssets, 3)),
    { v: latest.totalAssets === null ? '缺项留空（绝不按 1.4x 营收估算）' : latest.source, s: 9 },
  ]); // row 12

  // ---------- Sheet 2: Operating Drivers ----------
  const sDrv = createSheetBuilder('Operating Drivers', [30, 14, 14, 14, 14, 14, 42]);
  sDrv.addRow([{ v: `${companyName} — 可调经营与估值假设（蓝色单元格可改，全表自动重算）${modeBadge}`, s: 1 }]);
  sDrv.addRow([{ v: `WACC 来源: ${waccSource === 'explicit_driver_override' ? `显式 drivers.waccPct (${(effectiveWacc * 100).toFixed(2)}%)` : `CAPM 推导 (${(effectiveWacc * 100).toFixed(2)}%)`} | 数据截止日: ${dataCutoff}`, s: 9 }]);
  sDrv.addRow([
    { v: '驱动参数', s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
    { v: '假设依据 / 披露说明', s: 2 },
  ]); // row 3
  sDrv.addRow(['营业收入同比增速', ...gSteps.map((v) => ({ v, s: 4 })), { v: explicitGY1 !== null ? '用户显式指定首年增速' : '基于可比历史增速或平基假设', s: 9 }]); // row 4
  sDrv.addRow(['毛利率 (Gross Margin)', ...projYears.map(() => numCellOrBlank(gmBase, 4)), { v: gmBase !== null ? (gmInput !== null ? '用户显式指定毛利率' : '参考基期披露毛利率') : '缺项留空（未自动估算）', s: 9 }]); // row 5
  sDrv.addRow(['营业利润率 (EBIT Margin)', ...projYears.map(() => numCellOrBlank(ebitMarginBase, 4)), { v: ebitMarginNote, s: 9 }]); // row 6
  sDrv.addRow(['有效税率 (Effective Tax Rate)', ...projYears.map(() => ({ v: taxRate, s: 4 })), { v: taxRateInput !== null ? '用户显式指定税率' : '常规企业所得税参数 (18%)', s: 9 }]); // row 7
  sDrv.addRow(['折旧摊销 / 营收 (D&A %)', ...projYears.map(() => ({ v: daPct, s: 4 })), { v: daInput !== null ? '用户显式指定 D&A %' : '常规资本强度参数 (4.5%)', s: 9 }]); // row 8
  sDrv.addRow(['资本开支 / 营收 (CapEx %)', ...projYears.map(() => numCellOrBlank(capexPct, 4)), { v: capexPctNote, s: 9 }]); // row 9
  sDrv.addRow(['新增营运资本 / 新增营收', ...projYears.map(() => ({ v: nwcPct, s: 4 })), { v: nwcInput !== null ? '用户显式指定 ΔNWC/ΔRev' : '常规营运资本增量参数 (8%)', s: 9 }]); // row 10
  sDrv.addRow([]); // row 11
  sDrv.addRow([{ v: '资本成本与估值桥参数', s: 8 }, { v: '数值', s: 8 }, { v: '单位', s: 8 }, null, null, null, { v: '披露与校验说明', s: 8 }]); // row 12
  sDrv.addRow(['无风险利率 (Rf)', { v: rf, s: 4 }, '%', null, null, null, '10年期国债收益率基准']); // row 13
  sDrv.addRow(['股票 Beta', { v: beta, s: 3 }, 'x', null, null, null, '行业与历史波动系数']); // row 14
  sDrv.addRow(['股权风险溢价 (ERP)', { v: erp, s: 4 }, '%', null, null, null, '市场长期风险溢价']); // row 15
  sDrv.addRow(['税前债务成本 (Kd)', { v: kdPreTax, s: 4 }, '%', null, null, null, '有息负债加权利率']); // row 16
  sDrv.addRow(['目标债务权重 D/(D+E)', { v: debtWeight, s: 4 }, '%', null, null, null, '资本结构权重']); // row 17
  sDrv.addRow(['永续增长率 (Terminal g)', { v: terminalG, s: 4 }, '%', null, null, null, '必须严格小于 WACC（硬校验）']); // row 18
  sDrv.addRow(['退出倍数 (Exit EV/EBITDA)', { v: exitEvEbitda, s: 3 }, 'x', null, null, null, '交叉校验用退出倍数']); // row 19
  sDrv.addRow(['账面现金及等价物', numCellOrBlank(cashMil, 3), `${cur} 百万`, null, null, null, cashNote]); // row 20
  sDrv.addRow(['有息总负债', numCellOrBlank(debtMil, 3), `${cur} 百万`, null, null, null, debtNote]); // row 21
  sDrv.addRow([
    '总股本 (百万股)',
    numCellOrBlank(resolvedSharesMil, 3),
    '百万股',
    null,
    null,
    null,
    perShareBlocked ? '缺失总股本：已阻断每股隐含价值（绝不回填 100M）' : '用于换算每股隐含价值',
  ]); // row 22
  sDrv.addRow([
    '显式覆盖 WACC (drivers.waccPct)',
    numCellOrBlank(explicitWacc, 4),
    '%',
    null,
    null,
    null,
    explicitWacc !== null ? '已生效：优先覆盖 CAPM 推导并驱动 DCF!B7 与敏感性中心' : '未指定：DCF!B7 自动采用 CAPM 公式推导',
  ]); // row 23
  sDrv.addRow([
    '汇率换算系数 (FX Rate)',
    { v: fxRateApplied, s: 3 },
    `${repCur}->${cur}`,
    null,
    null,
    null,
    fxNote,
  ]); // row 24
  sDrv.addRow([
    '模型模式与口径披露',
    { v: normalizedMode, s: 0 },
    dataCutoff,
    null,
    null,
    null,
    `dataSource=${dataSource || 'caller_supplied'} | missing=[${[...missingFields].join(',')}]`,
  ]); // row 25
  if (hasQuoteCurrencyConversion) {
    sDrv.addRow([
      '报价币种折算汇率 (Quote FX Rate)',
      { v: quoteFxRate, s: 3 },
      `${cur}->${explicitQuoteCurCheck}`,
      null,
      null,
      null,
      `估值币种 ${cur} 折算至市场报价币种 ${explicitQuoteCurCheck}（驱动 DCF!B25/C25）`,
    ]); // row 26
  }

  // ---------- Sheet 3: Revenue Model ----------
  const sRev = createSheetBuilder('Revenue Model', [28, 15, 15, 15, 15, 15, 15]);
  sRev.addRow([{ v: `${companyName} — 营收预测模型 (${cur} 百万)${modeBadge}`, s: 1 }]);
  sRev.addRow([{ v: '基期直接引用 Raw Data，预测期全部由 Operating Drivers 增速公式驱动', s: 9 }]);
  sRev.addRow([
    { v: '项目', s: 2 },
    { v: `FY${baseYear}A`, s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
  ]); // row 3
  sRev.addRow([
    '总营业收入 (Revenue)',
    latest.revenue !== null
      ? { f: `'Raw Data'!${lastHistCol}4`, s: 5 }
      : { f: `IF(ISNUMBER('Raw Data'!${lastHistCol}4),'Raw Data'!${lastHistCol}4,"")`, s: 5 },
    { f: `IF(ISNUMBER(B4),B4*(1+'Operating Drivers'!B4),"")`, s: 5 },
    { f: `IF(ISNUMBER(C4),C4*(1+'Operating Drivers'!C4),"")`, s: 5 },
    { f: `IF(ISNUMBER(D4),D4*(1+'Operating Drivers'!D4),"")`, s: 5 },
    { f: `IF(ISNUMBER(E4),E4*(1+'Operating Drivers'!E4),"")`, s: 5 },
    { f: `IF(ISNUMBER(F4),F4*(1+'Operating Drivers'!F4),"")`, s: 5 },
  ]); // row 4
  sRev.addRow([
    '同比增速 (YoY %)',
    { v: histGrowth, s: 6 },
    { f: 'IF(AND(ISNUMBER(B4),B4>0),(C4-B4)/B4,0)', s: 6 },
    { f: 'IF(AND(ISNUMBER(C4),C4>0),(D4-C4)/C4,0)', s: 6 },
    { f: 'IF(AND(ISNUMBER(D4),D4>0),(E4-D4)/D4,0)', s: 6 },
    { f: 'IF(AND(ISNUMBER(E4),E4>0),(F4-E4)/E4,0)', s: 6 },
    { f: 'IF(AND(ISNUMBER(F4),F4>0),(G4-F4)/F4,0)', s: 6 },
  ]); // row 5
  sRev.addRow([
    '年度营收增量 (ΔRevenue)',
    { v: 0, s: 5 },
    { f: 'IF(AND(ISNUMBER(C4),ISNUMBER(B4)),C4-B4,"")', s: 5 },
    { f: 'IF(AND(ISNUMBER(D4),ISNUMBER(C4)),D4-C4,"")', s: 5 },
    { f: 'IF(AND(ISNUMBER(E4),ISNUMBER(D4)),E4-D4,"")', s: 5 },
    { f: 'IF(AND(ISNUMBER(F4),ISNUMBER(E4)),F4-E4,"")', s: 5 },
    { f: 'IF(AND(ISNUMBER(G4),ISNUMBER(F4)),G4-F4,"")', s: 5 },
  ]); // row 6

  // ---------- Sheet 4: Income Statement ----------
  const sIs = createSheetBuilder('Income Statement', [28, 15, 15, 15, 15, 15, 15]);
  sIs.addRow([{ v: `${companyName} — 利润表预测 (${cur} 百万)${modeBadge}`, s: 1 }]);
  sIs.addRow([{ v: '全部科目均由 Revenue Model 与 Operating Drivers 跨表公式计算；缺项留空不造假', s: 9 }]);
  sIs.addRow([
    { v: '利润表科目', s: 2 },
    { v: `FY${baseYear}A`, s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
  ]); // row 3
  const pCols = ['C', 'D', 'E', 'F', 'G'];
  const dCols = ['B', 'C', 'D', 'E', 'F'];
  sIs.addRow(['营业收入 (Revenue)', { f: `'Revenue Model'!B4`, s: 5 }, ...pCols.map((c) => ({ f: `'Revenue Model'!${c}4`, s: 5 }))]); // row 4
  sIs.addRow([
    '毛利润 (Gross Profit)',
    { f: `IF(AND(ISNUMBER(B4),ISNUMBER('Raw Data'!${lastHistCol}9)),B4*'Raw Data'!${lastHistCol}9,"")`, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(AND(ISNUMBER(${c}4),ISNUMBER('Operating Drivers'!${dCols[i]}5)),${c}4*'Operating Drivers'!${dCols[i]}5,"")`, s: 5 })),
  ]); // row 5
  sIs.addRow([
    '营业成本 (COGS)',
    { f: 'IF(AND(ISNUMBER(B4),ISNUMBER(B5)),B4-B5,"")', s: 5 },
    ...pCols.map((c) => ({ f: `IF(AND(ISNUMBER(${c}4),ISNUMBER(${c}5)),${c}4-${c}5,"")`, s: 5 })),
  ]); // row 6
  sIs.addRow([
    '营业利润 (EBIT)',
    { f: `IF(AND(ISNUMBER(B4),ISNUMBER('Operating Drivers'!B6)),B4*'Operating Drivers'!B6,"")`, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(AND(ISNUMBER(${c}4),ISNUMBER('Operating Drivers'!${dCols[i]}6)),${c}4*'Operating Drivers'!${dCols[i]}6,"")`, s: 5 })),
  ]); // row 7
  sIs.addRow([
    '折旧与摊销 (D&A)',
    { f: `IF(ISNUMBER(B4),B4*'Operating Drivers'!B8,"")`, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(ISNUMBER(${c}4),${c}4*'Operating Drivers'!${dCols[i]}8,"")`, s: 5 })),
  ]); // row 8
  sIs.addRow([
    'EBITDA (= EBIT + D&A)',
    { f: 'IF(AND(ISNUMBER(B7),ISNUMBER(B8)),B7+B8,"")', s: 7 },
    ...pCols.map((c) => ({ f: `IF(AND(ISNUMBER(${c}7),ISNUMBER(${c}8)),${c}7+${c}8,"")`, s: 7 })),
  ]); // row 9
  sIs.addRow([
    '所得税估算 (Tax on EBIT)',
    { f: `IF(ISNUMBER(B7),MAX(0,B7*'Operating Drivers'!B7),"")`, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(ISNUMBER(${c}7),MAX(0,${c}7*'Operating Drivers'!${dCols[i]}7),"")`, s: 5 })),
  ]); // row 10
  sIs.addRow([
    '税后营业净利润 (NOPAT)',
    { f: 'IF(AND(ISNUMBER(B7),ISNUMBER(B10)),B7-B10,"")', s: 7 },
    ...pCols.map((c) => ({ f: `IF(AND(ISNUMBER(${c}7),ISNUMBER(${c}10)),${c}7-${c}10,"")`, s: 7 })),
  ]); // row 11

  // ---------- Sheet 5: Balance Sheet ----------
  const sBs = createSheetBuilder('Balance Sheet', [30, 15, 15, 15, 15, 15, 15]);
  sBs.addRow([{ v: `${companyName} — 资产负债与资本框架 (${cur} 百万)${modeBadge}`, s: 1 }]);
  sBs.addRow([{ v: '含 Balance Check 校验行（Assets - Liabilities - Equity 应恒等于 0）', s: 9 }]);
  sBs.addRow([
    { v: '资产负债科目', s: 2 },
    { v: `FY${baseYear}A`, s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
  ]); // row 3
  sBs.addRow([
    '现金及等价物 (Cash)',
    { f: `IF(ISNUMBER('Operating Drivers'!B20),'Operating Drivers'!B20,0)`, s: 5 },
    ...pCols.map((c, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return {
        f: `IF(ISNUMBER('Cash Flow'!${c}8),${prev}4+'Cash Flow'!${c}8,${prev}4+IF(ISNUMBER('Cash Flow'!${c}4),'Cash Flow'!${c}4,0)-IF(ISNUMBER('Cash Flow'!${c}7),'Cash Flow'!${c}7,0)+IF(AND(ISNUMBER('Cash Flow'!${c}5),ISNUMBER('Cash Flow'!${c}6)),'Cash Flow'!${c}5-'Cash Flow'!${c}6,0))`,
        s: 5,
      };
    }),
  ]); // row 4
  sBs.addRow([
    '营运资本净额 (NWC)',
    { f: `IF(ISNUMBER('Revenue Model'!B4),'Revenue Model'!B4*0.12,0)`, s: 5 },
    ...pCols.map((c, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return { f: `IF(ISNUMBER('Cash Flow'!${c}7),${prev}5+'Cash Flow'!${c}7,${prev}5)`, s: 5 };
    }),
  ]); // row 5
  sBs.addRow([
    '固定资产净值 (Net PP&E)',
    { f: `IF(ISNUMBER('Raw Data'!${lastHistCol}12),'Raw Data'!${lastHistCol}12-B4-B5,0)`, s: 5 },
    ...pCols.map((c, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return { f: `IF(AND(ISNUMBER('Cash Flow'!${c}6),ISNUMBER('Cash Flow'!${c}5)),${prev}6+'Cash Flow'!${c}6-'Cash Flow'!${c}5,${prev}6)`, s: 5 };
    }),
  ]); // row 6
  sBs.addRow([
    '总资产 (Total Assets)',
    { f: 'SUM(B4:B6)', s: 7 },
    ...pCols.map((c) => ({ f: `SUM(${c}4:${c}6)`, s: 7 })),
  ]); // row 7
  sBs.addRow([
    '有息总负债 (Total Debt)',
    { f: `IF(ISNUMBER('Operating Drivers'!B21),'Operating Drivers'!B21,0)`, s: 5 },
    ...pCols.map((_, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return { f: `${prev}8`, s: 5 };
    }),
  ]); // row 8
  sBs.addRow([
    '其他经营负债',
    { f: `IF(AND(ISNUMBER('Raw Data'!${lastHistCol}12),ISNUMBER('Raw Data'!${lastHistCol}11)),MAX(0,'Raw Data'!${lastHistCol}12*'Raw Data'!${lastHistCol}11-B8),0)`, s: 5 },
    ...pCols.map((_, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return { f: `${prev}9`, s: 5 };
    }),
  ]); // row 9
  sBs.addRow([
    '所有者权益 (Total Equity)',
    { f: 'B7-B8-B9', s: 5 },
    ...pCols.map((c, i) => {
      const prev = i === 0 ? 'B' : pCols[i - 1];
      return { f: `IF(ISNUMBER('Income Statement'!${c}11),${prev}10+'Income Statement'!${c}11,${prev}10)`, s: 5 };
    }),
  ]); // row 10
  sBs.addRow([
    '资产负债平衡校验 (Check = 0)',
    { f: 'ROUND(B7-(B8+B9+B10),4)', s: 7 },
    ...pCols.map((c) => ({ f: `ROUND(${c}7-(${c}8+${c}9+${c}10),4)`, s: 7 })),
  ]); // row 11

  // ---------- Sheet 6: Cash Flow ----------
  const sCf = createSheetBuilder('Cash Flow', [30, 15, 15, 15, 15, 15, 15]);
  sCf.addRow([{ v: `${companyName} — 自由现金流预测 (FCFF, ${cur} 百万)${modeBadge}`, s: 1 }]);
  sCf.addRow([{ v: 'FCFF = NOPAT + D&A - CapEx - ΔNWC（全跨表公式；缺项留空不造假）', s: 9 }]);
  sCf.addRow([
    { v: '现金流科目', s: 2 },
    { v: `FY${baseYear}A`, s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
  ]); // row 3
  sCf.addRow([
    'NOPAT',
    { f: `'Income Statement'!B11`, s: 5 },
    ...pCols.map((c) => ({ f: `'Income Statement'!${c}11`, s: 5 })),
  ]); // row 4
  sCf.addRow([
    '+ 折旧与摊销 (D&A)',
    { f: `'Income Statement'!B8`, s: 5 },
    ...pCols.map((c) => ({ f: `'Income Statement'!${c}8`, s: 5 })),
  ]); // row 5
  sCf.addRow([
    '- 资本开支 (CapEx)',
    { f: `IF(ISNUMBER('Raw Data'!${lastHistCol}7),'Raw Data'!${lastHistCol}7,"")`, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(AND(ISNUMBER('Revenue Model'!${c}4),ISNUMBER('Operating Drivers'!${dCols[i]}9)),'Revenue Model'!${c}4*'Operating Drivers'!${dCols[i]}9,"")`, s: 5 })),
  ]); // row 6
  sCf.addRow([
    '- 营运资本增加 (ΔNWC)',
    { v: 0, s: 5 },
    ...pCols.map((c, i) => ({ f: `IF(ISNUMBER('Revenue Model'!${c}6),'Revenue Model'!${c}6*'Operating Drivers'!${dCols[i]}10,"")`, s: 5 })),
  ]); // row 7
  sCf.addRow([
    '企业自由现金流 (FCFF)',
    { f: 'IF(AND(ISNUMBER(B4),ISNUMBER(B5),ISNUMBER(B6),ISNUMBER(B7)),B4+B5-B6-B7,"")', s: 7 },
    ...pCols.map((c) => ({ f: `IF(AND(ISNUMBER(${c}4),ISNUMBER(${c}5),ISNUMBER(${c}6),ISNUMBER(${c}7)),${c}4+${c}5-${c}6-${c}7,"")`, s: 7 })),
  ]); // row 8

  // ---------- Sheet 7: DCF ----------
  const sDcf = createSheetBuilder('DCF', [34, 18, 18, 16, 16, 16, 36]);
  sDcf.addRow([{ v: `${companyName} — DCF 绝对估值与股权价值桥 (${cur} 百万)${modeBadge}`, s: 1 }]);
  sDcf.addRow([{ v: `声明：估值结果完全由 Operating Drivers 与 Cash Flow 驱动 | 数据截止日: ${dataCutoff} | ${fxNote}`, s: 9 }]);
  sDcf.addRow([{ v: 'WACC 计算', s: 8 }, { v: '数值', s: 8 }, null, null, null, null, { v: '公式逻辑与来源披露', s: 8 }]); // row 3
  sDcf.addRow(['股权成本 Ke = Rf + Beta × ERP', { f: `'Operating Drivers'!B13+'Operating Drivers'!B14*'Operating Drivers'!B15`, s: 6 }, null, null, null, null, 'CAPM']); // row 4
  sDcf.addRow(['税后债务成本 Kd × (1 - Tax)', { f: `'Operating Drivers'!B16*(1-'Operating Drivers'!B7)`, s: 6 }, null, null, null, null, '税盾调整']); // row 5
  sDcf.addRow(['股权权重 E/(D+E)', { f: `1-'Operating Drivers'!B17`, s: 6 }, null, null, null, null, '1 - 债务权重']); // row 6
  sDcf.addRow([
    '加权平均资本成本 (WACC)',
    { f: `IF(ISNUMBER('Operating Drivers'!B23),'Operating Drivers'!B23,B6*B4+'Operating Drivers'!B17*B5)`, s: 10 },
    null,
    null,
    null,
    null,
    explicitWacc !== null ? `显式 drivers.waccPct=${(explicitWacc * 100).toFixed(2)}% 覆盖 CAPM` : 'CAPM + 税后债务成本加权推导',
  ]); // row 7
  sDcf.addRow([]); // row 8
  sDcf.addRow([
    { v: 'FCFF 折现明细', s: 2 },
    ...projYears.map((y) => ({ v: `FY${y}E`, s: 2 })),
    { v: '5年折现合计', s: 2 },
  ]); // row 9
  sDcf.addRow(['预测期数 (t)', { v: 1, s: 5 }, { v: 2, s: 5 }, { v: 3, s: 5 }, { v: 4, s: 5 }, { v: 5, s: 5 }, null]); // row 10
  sDcf.addRow([
    '自由现金流 (FCFF)',
    ...pCols.map((c) => ({ f: `'Cash Flow'!${c}8`, s: 5 })),
    { f: 'IF(COUNT(B11:F11)=5,SUM(B11:F11),"")', s: 5 },
  ]); // row 11
  sDcf.addRow([
    '折现因子 1/(1+WACC)^t',
    { f: '1/((1+$B$7)^B10)', s: 5 },
    { f: '1/((1+$B$7)^C10)', s: 5 },
    { f: '1/((1+$B$7)^D10)', s: 5 },
    { f: '1/((1+$B$7)^E10)', s: 5 },
    { f: '1/((1+$B$7)^F10)', s: 5 },
    null,
  ]); // row 12
  sDcf.addRow([
    '现值 PV(FCFF)',
    { f: 'IF(ISNUMBER(B11),B11*B12,"")', s: 5 },
    { f: 'IF(ISNUMBER(C11),C11*C12,"")', s: 5 },
    { f: 'IF(ISNUMBER(D11),D11*D12,"")', s: 5 },
    { f: 'IF(ISNUMBER(E11),E11*E12,"")', s: 5 },
    { f: 'IF(ISNUMBER(F11),F11*F12,"")', s: 5 },
    { f: 'IF(COUNT(B13:F13)=5,SUM(B13:F13),"")', s: 7 },
  ]); // row 13
  sDcf.addRow([]); // row 14
  sDcf.addRow([{ v: '估值汇总（永续增长法 vs 退出倍数法）', s: 8 }, { v: '永续增长法', s: 8 }, { v: '退出倍数法', s: 8 }, null, null, null, { v: '说明', s: 8 }]); // row 15
  sDcf.addRow(['显性预测期 FCFF 现值', { f: 'G13', s: 5 }, { f: 'G13', s: 5 }, null, null, null, '5年自由现金流现值和']); // row 16
  sDcf.addRow([
    '终值 (Terminal Value)',
    { f: `IF(NOT(ISNUMBER(F11)),"",IF($B$7>'Operating Drivers'!B18,F11*(1+'Operating Drivers'!B18)/($B$7-'Operating Drivers'!B18),"INVALID: WACC<=g"))`, s: 5 },
    { f: `IF(ISNUMBER('Income Statement'!G9),'Income Statement'!G9*'Operating Drivers'!B19,"")`, s: 5 },
    null,
    null,
    null,
    'Gordon Growth (WACC>g 硬校验) vs Exit EBITDA',
  ]); // row 17
  sDcf.addRow([
    '终值现值 PV(TV)',
    { f: 'IF(ISNUMBER(B17),B17*F12,IF(B17="","","INVALID: WACC<=g"))', s: 5 },
    { f: 'IF(ISNUMBER(C17),C17*F12,"")', s: 5 },
    null,
    null,
    null,
    '折现至当前',
  ]); // row 18
  sDcf.addRow([
    '企业价值 (Enterprise Value)',
    { f: 'IF(AND(ISNUMBER(B16),ISNUMBER(B18)),B16+B18,"")', s: 7 },
    { f: 'IF(AND(ISNUMBER(C16),ISNUMBER(C18)),C16+C18,"")', s: 7 },
    null,
    null,
    null,
    'PV(FCFF) + PV(TV)（缺股本时仍可独立计算 EV）',
  ]); // row 19
  sDcf.addRow([
    '+ 账面现金',
    { f: `IF(ISNUMBER('Operating Drivers'!B20),'Operating Drivers'!B20,"")`, s: 5 },
    { f: `IF(ISNUMBER('Operating Drivers'!B20),'Operating Drivers'!B20,"")`, s: 5 },
    null,
    null,
    null,
    cashMil === null ? '现金未提供（绝不按 0 占位；权益与每股估值已阻断）' : '非经营现金加回',
  ]); // row 20
  sDcf.addRow([
    '- 有息负债',
    { f: `IF(ISNUMBER('Operating Drivers'!B21),'Operating Drivers'!B21,"")`, s: 5 },
    { f: `IF(ISNUMBER('Operating Drivers'!B21),'Operating Drivers'!B21,"")`, s: 5 },
    null,
    null,
    null,
    debtMil === null ? '有息债未提供（绝不按 0 占位；权益与每股估值已阻断）' : '扣除有息债',
  ]); // row 21
  sDcf.addRow([
    '隐含股权价值 (Equity Value)',
    { f: `IF(NOT(ISNUMBER(B19)),"",IF(AND(ISNUMBER(B20),ISNUMBER(B21)),B19+B20-B21,"BLOCKED: MISSING_BRIDGE"))`, s: 7 },
    { f: `IF(NOT(ISNUMBER(C19)),"",IF(AND(ISNUMBER(C20),ISNUMBER(C21)),C19+C20-C21,"BLOCKED: MISSING_BRIDGE"))`, s: 7 },
    null,
    null,
    null,
    equityBridgeBlocked ? 'BLOCKED: MISSING_BRIDGE（缺现金或有息债，已保留 EV）' : 'EV + Cash - Debt',
  ]); // row 22
  sDcf.addRow([
    '总股本 (百万股)',
    { f: `IF(ISNUMBER('Operating Drivers'!B22),'Operating Drivers'!B22,"")`, s: 5 },
    { f: `IF(ISNUMBER('Operating Drivers'!B22),'Operating Drivers'!B22,"")`, s: 5 },
    null,
    null,
    null,
    sharesMissing ? '缺失总股本（未回填 100M 假股本）' : '用于换算每股',
  ]); // row 23
  sDcf.addRow([
    `每股隐含测算值 (${cur}/股)`,
    { f: `IF(NOT(ISNUMBER(B19)),"",IF(NOT(AND(ISNUMBER(B20),ISNUMBER(B21))),"BLOCKED: MISSING_BRIDGE",IF(AND(ISNUMBER('Operating Drivers'!$B$22),'Operating Drivers'!$B$22>0),B22/'Operating Drivers'!$B$22,"BLOCKED: MISSING_SHARES")))`, s: 7 },
    { f: `IF(NOT(ISNUMBER(C19)),"",IF(NOT(AND(ISNUMBER(C20),ISNUMBER(C21))),"BLOCKED: MISSING_BRIDGE",IF(AND(ISNUMBER('Operating Drivers'!$B$22),'Operating Drivers'!$B$22>0),C22/'Operating Drivers'!$B$22,"BLOCKED: MISSING_SHARES")))`, s: 7 },
    null,
    null,
    null,
    equityBridgeBlocked
      ? 'BLOCKED: MISSING_BRIDGE（缺现金或有息债，已保留 EV）'
      : sharesMissing
      ? 'BLOCKED: MISSING_SHARES（缺总股本，已保留 EV）'
      : '随假设实时变化',
  ]); // row 24
  if (hasQuoteCurrencyConversion) {
    sDcf.addRow([
      `报价币种每股隐含目标价 (${explicitQuoteCurCheck}/股)`,
      { f: `IF(ISNUMBER(B24),B24*'Operating Drivers'!$B$26,B24)`, s: 7 },
      { f: `IF(ISNUMBER(C24),C24*'Operating Drivers'!$B$26,C24)`, s: 7 },
      null,
      null,
      null,
      `按跨币种汇率 1 ${cur} = ${Number(quoteFxRate.toFixed(6))} ${explicitQuoteCurCheck} 折算（'Operating Drivers'!B26）`,
    ]); // row 25
  }

  // ---------- Sheet 8: Comps & Sensitivity ----------
  const shownPeers = peersAvailable ? validPeers.slice(0, 12) : [];
  const hasAnyPeerMarketCap = shownPeers.some(
    (p) => parseOptionalNumber(p.marketCap ?? p.market_cap ?? p.marketCapMil ?? p.market_cap_mil) !== null
  );
  const sSens = createSheetBuilder(
    'Comps & Sensitivity',
    hasAnyPeerMarketCap ? [30, 15, 16, 15, 15, 15, 30, 16] : [30, 15, 16, 15, 15, 15, 30]
  );
  sSens.addRow([{ v: `${companyName} — 5×5 WACC × 永续增速 敏感性矩阵 & 同行可比${modeBadge}`, s: 1 }]);
  sSens.addRow([{ v: '下方 25 个敏感性格全部使用跨表 Excel 公式动态计算每股隐含测算值（缺桥接/缺股本/WACC<=g 显式阻断）', s: 9 }]);
  sSens.addRow([
    { v: 'WACC \\ 永续增速 g', s: 2 },
    { f: `MAX(0.005,'Operating Drivers'!B18-0.01)`, s: 10 },
    { f: `MAX(0.005,'Operating Drivers'!B18-0.005)`, s: 10 },
    { f: `'Operating Drivers'!B18`, s: 10 },
    { f: `'Operating Drivers'!B18+0.005`, s: 10 },
    { f: `'Operating Drivers'!B18+0.01`, s: 10 },
    { v: '说明', s: 2 },
  ]); // row 3: g values in B3:F3
  const waccOffsets = [-0.01, -0.005, 0, 0.005, 0.01];
  const gCols = ['B', 'C', 'D', 'E', 'F'];
  waccOffsets.forEach((delta, idx) => {
    const r = 4 + idx;
    const wFormula =
      delta === 0
        ? `DCF!$B$7`
        : delta < 0
        ? `MAX(0.005,DCF!$B$7-${Math.abs(delta)})`
        : `DCF!$B$7+${delta}`;
    const cells = [{ f: wFormula, s: 10 }];
    for (const gc of gCols) {
      // Dynamic formula for Equity Value / Shares at (WACC = $A{r}, g = {gc}$3), center cell D6 aligns exactly with DCF!B24
      const f = `IF(AND($A${r}>${gc}$3,ISNUMBER('Operating Drivers'!$B$20),ISNUMBER('Operating Drivers'!$B$21),ISNUMBER('Operating Drivers'!$B$22),'Operating Drivers'!$B$22>0,ISNUMBER(DCF!$F$11)),(NPV($A${r},DCF!$B$11:$F$11)+(DCF!$F$11*(1+${gc}$3)/($A${r}-${gc}$3))/((1+$A${r})^5)+'Operating Drivers'!$B$20-'Operating Drivers'!$B$21)/'Operating Drivers'!$B$22,IF($A${r}<=${gc}$3,"INVALID: WACC<=g",IF(NOT(ISNUMBER(DCF!$F$11)),"",IF(NOT(AND(ISNUMBER('Operating Drivers'!$B$20),ISNUMBER('Operating Drivers'!$B$21))),"BLOCKED: MISSING_BRIDGE","BLOCKED: MISSING_SHARES"))))`;
      cells.push({ f, s: delta === 0 && gc === 'D' ? 7 : 5 });
    }
    cells.push({ v: delta === 0 ? '基准 WACC' : `${delta > 0 ? '+' : ''}${(delta * 100).toFixed(1)}%`, s: 9 });
    sSens.addRow(cells);
  }); // rows 4..8

  sSens.addRow([]); // row 9
  const compsHeaderRow = [
    { v: '可比同行公司', s: 2 },
    { v: '代码', s: 2 },
    { v: `最新营收 (${cur} 百万)`, s: 2 },
    { v: '毛利率', s: 2 },
    { v: '净利率', s: 2 },
    { v: 'ROE', s: 2 },
    { v: '财年/币种口径', s: 2 },
  ];
  if (hasAnyPeerMarketCap) {
    compsHeaderRow.push({ v: `市值 (${cur} 百万)`, s: 2 });
  }
  sSens.addRow(compsHeaderRow); // row 10

  const unconvertiblePeers = [];
  let convertiblePeerMonetaryCount = 0;

  if (peersAvailable) {
    const peerStartRow = 11;
    const resolvePeerCurrency = (p) => {
      const explicit = normalizeCurrency(p.currency ?? p.reportingCurrency ?? p.reporting_currency);
      if (explicit) return explicit;
      const periodText = String(p.period || '').toUpperCase();
      const m = periodText.match(/\b(USD|CNY|RMB|CNH|HKD|EUR|JPY|GBP|TWD|KRW|CHF|AUD|CAD|SGD)\b/);
      if (m) return normalizeCurrency(m[1]);
      return cur;
    };
    const resolvePeerScaleSafe = (rawScaleVal, rawUnitName, fallbackScale, fallbackUnit) => {
      const rawExplicit = rawScaleVal ?? fallbackScale;
      if (rawExplicit !== null && rawExplicit !== undefined && rawExplicit !== '') {
        const scale = parseOptionalNumber(rawExplicit);
        if (scale === null || scale <= 0) return { scale: null, valid: false };
        return { scale, valid: true };
      }
      const unitName = String(rawUnitName ?? fallbackUnit ?? '').trim().toLowerCase();
      if (unitName) {
        if (Object.prototype.hasOwnProperty.call(MONETARY_UNIT_SCALES, unitName)) {
          return { scale: MONETARY_UNIT_SCALES[unitName], valid: true };
        }
        return { scale: null, valid: false };
      }
      return { scale: 1e6, valid: true };
    };

    const peerCurrencies = shownPeers.map((p) => resolvePeerCurrency(p));
    const allPeerForeignCurrencies = [
      ...new Set([...normalizedAnnual.distinctForeignCurrencies, ...peerCurrencies.filter((c) => c && c !== cur)]),
    ];
    const allowScalarFxForPeers = !hasQuoteCurrencyConversion && allPeerForeignCurrencies.length <= 1;

    let revNumericCount = 0;
    let gmNumericCount = 0;
    let nmNumericCount = 0;
    let roeNumericCount = 0;
    let mcapNumericCount = 0;

    shownPeers.forEach((p, idx) => {
      const peerCur = peerCurrencies[idx];
      const scaleInfo = resolvePeerScaleSafe(
        p.unit_scale ?? p.unitScale,
        p.monetary_unit ?? p.monetaryUnit,
        effectiveTopUnitScale,
        effectiveTopMonetaryUnit
      );
      let peerFx = 1;
      if (peerCur !== cur) {
        try {
          peerFx = resolveFxRate(peerCur, cur, {
            rowFxRate: p.fx_rate ?? p.fxRate ?? null,
            fxRate: effectiveFxRateInput,
            fxRates: effectiveFxRates,
            allowScalarFxRate: allowScalarFxForPeers,
          });
        } catch {
          peerFx = null;
        }
      }

      const rawRev = parseOptionalNumber(p.revenue);
      const rawMcapMil = parseOptionalNumber(p.marketCapMil ?? p.market_cap_mil);
      const rawMcap = parseOptionalNumber(p.marketCap ?? p.market_cap);
      const hasAnyMonetaryInput = rawRev !== null || rawMcapMil !== null || rawMcap !== null;

      let normRev = null;
      if (rawRev !== null && scaleInfo.valid && peerFx !== null) {
        normRev = toMillions(rawRev, scaleInfo.scale, peerFx);
      }

      let normMcap = null;
      let mcapScaleValid = true;
      if (rawMcapMil !== null) {
        if (peerFx !== null) normMcap = toMillions(rawMcapMil, 1e6, peerFx);
      } else if (rawMcap !== null) {
        const mcapScaleInfo = resolvePeerScaleSafe(
          p.marketCapUnitScale ?? p.market_cap_unit_scale ?? p.unit_scale ?? p.unitScale,
          p.marketCapMonetaryUnit ?? p.market_cap_monetary_unit ?? p.monetary_unit ?? p.monetaryUnit,
          effectiveTopUnitScale,
          effectiveTopMonetaryUnit
        );
        mcapScaleValid = mcapScaleInfo.valid;
        if (mcapScaleInfo.valid && peerFx !== null) {
          normMcap = toMillions(rawMcap, mcapScaleInfo.scale, peerFx);
        }
      }

      const monetaryExcluded = hasAnyMonetaryInput && (peerFx === null || (!scaleInfo.valid && rawRev !== null) || (!mcapScaleValid && rawMcap !== null));
      if (normRev !== null) revNumericCount += 1;
      if (normMcap !== null) mcapNumericCount += 1;
      if (normRev !== null || normMcap !== null) convertiblePeerMonetaryCount += 1;

      const pGm = parseOptionalNumber(p.grossMarginPct ?? p.gross_margin_pct);
      const pNm = parseOptionalNumber(p.netMarginPct ?? p.net_margin_pct);
      const pRoe = parseOptionalNumber(p.roePct ?? p.roe_pct);
      if (pGm !== null) gmNumericCount += 1;
      if (pNm !== null) nmNumericCount += 1;
      if (pRoe !== null) roeNumericCount += 1;

      const basePeriod = String(p.period || peerCur);
      let periodNote = basePeriod;
      if (monetaryExcluded) {
        const reason = peerFx === null ? 'missing_fx_rate' : 'invalid_unit_scale';
        unconvertiblePeers.push({
          name: String(p.name || p.symbol || ''),
          symbol: String(p.symbol || ''),
          currency: peerCur,
          reason,
        });
        periodNote =
          peerFx === null
            ? `${basePeriod} (${peerCur}缺汇率·营收/市值未混算·仅计比率)`
            : `${basePeriod} (单位倍率无效·营收/市值未混算·仅计比率)`;
      } else if (peerCur !== cur && peerFx !== null) {
        periodNote = `${basePeriod} (${peerCur}->${cur}×${Number(peerFx.toFixed(4))})`;
      }

      const peerRow = [
        String(p.name || p.symbol || ''),
        String(p.symbol || ''),
        numCellOrBlank(normRev, 3),
        numCellOrBlank(pGm !== null ? pGm / 100 : null, 4),
        numCellOrBlank(pNm !== null ? pNm / 100 : null, 4),
        numCellOrBlank(pRoe !== null ? pRoe / 100 : null, 4),
        periodNote,
      ];
      if (hasAnyPeerMarketCap) {
        peerRow.push(numCellOrBlank(normMcap, 3));
      }
      sSens.addRow(peerRow);
    });

    if (unconvertiblePeers.length > 0) {
      warnings.push(
        `Comps 同行中有 ${unconvertiblePeers.length} 家异币种或无效量纲同行（${unconvertiblePeers.map((u) => `${u.symbol || u.name}[${u.currency}]`).join(', ')}）无法折算至 ${cur}，已自动排除营收/市值汇总，仅保留毛利率/净利率/ROE 参与比率统计。`
      );
    }

    const peerEndRow = peerStartRow + shownPeers.length - 1;
    const aggCell = (fnName, col, count, style) =>
      count > 0 ? { f: `${fnName}(${col}${peerStartRow}:${col}${peerEndRow})`, s: style } : { v: 'N/A', s: 9 };

    const buildSummaryRow = (label, fnName, revStyle, pctStyle) => {
      const row = [
        { v: label, s: 8 },
        '',
        aggCell(fnName, 'C', revNumericCount, revStyle),
        aggCell(fnName, 'D', gmNumericCount, pctStyle),
        aggCell(fnName, 'E', nmNumericCount, pctStyle),
        aggCell(fnName, 'F', roeNumericCount, pctStyle),
        '',
      ];
      if (hasAnyPeerMarketCap) {
        row.push(aggCell(fnName, 'H', mcapNumericCount, revStyle));
      }
      return row;
    };

    sSens.addRow(buildSummaryRow('同行均值 (AVERAGE)', 'AVERAGE', 7, 10));
    sSens.addRow(buildSummaryRow('同行中位数 (MEDIAN)', 'MEDIAN', 7, 10));
    sSens.addRow(buildSummaryRow('同行最大值 (MAX)', 'MAX', 5, 6));
    sSens.addRow(buildSummaryRow('同行最小值 (MIN)', 'MIN', 5, 6));
  } else {
    // P0-3e: Empty peers ONLY affects peer comparison statistics; NEVER fabricate ROE=15%
    sSens.addRow([
      { v: '未提供可比同行数据（peers 为空，已跳过同行统计；不影响 DCF 与敏感性矩阵）', s: 9 },
      '',
      null,
      null,
      null,
      null,
      '',
    ]);
    sSens.addRow([{ v: '同行均值 (AVERAGE)', s: 8 }, '', { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, '']);
    sSens.addRow([{ v: '同行中位数 (MEDIAN)', s: 8 }, '', { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, '']);
    sSens.addRow([{ v: '同行最大值 (MAX)', s: 8 }, '', { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, '']);
    sSens.addRow([{ v: '同行最小值 (MIN)', s: 8 }, '', { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, { v: 'N/A', s: 9 }, '']);
  }

  const buffer = buildWorkbookXlsx([sRaw, sDrv, sRev, sIs, sBs, sCf, sDcf, sSens]);
  const safeSlug = String(`${companyName}_${symbol}`).replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 48);
  const sheetNames = [
    'Raw Data',
    'Operating Drivers',
    'Revenue Model',
    'Income Statement',
    'Balance Sheet',
    'Cash Flow',
    'DCF',
    'Comps & Sensitivity',
  ];

  return {
    filename: `${safeSlug}_Valuation_Model_${dataCutoff}.xlsx`,
    sheetNames,
    buffer,
    meta: {
      mode: normalizedMode,
      sampleTemplate: normalizedMode === 'sample_template',
      companyName,
      symbol,
      reportingCurrency: repCur,
      valuationCurrency: cur,
      quoteCurrency: explicitQuoteCurCheck || cur,
      fxRateApplied,
      quoteFxRateApplied: hasQuoteCurrencyConversion ? quoteFxRate : 1,
      fxRatesApplied,
      unitScaleExplicit: normalizedAnnual.unitScaleExplicit,
      unitScalesUsed: normalizedAnnual.unitScalesUsed,
      dataCutoff,
      dataSource: dataSource || (normalizedMode === 'sample_template' ? 'sample_template' : 'caller_supplied'),
      waccSource,
      effectiveWaccPct: Number((effectiveWacc * 100).toFixed(6)),
      terminalGrowthPct: Number((terminalG * 100).toFixed(6)),
      hasZeroRevenue,
      dcfInputsComplete,
      enterpriseValueAvailable: dcfInputsComplete,
      equityBridgeAvailable: dcfInputsComplete && bridgeInputsComplete,
      equityBridgeBlocked,
      equityBridgeBlockReason,
      perShareBlocked,
      perShareBlockReason,
      peersAvailable,
      peerCount: validPeers.length,
      convertiblePeerMonetaryCount,
      excludedForeignPeerMonetaryCount: unconvertiblePeers.length,
      unconvertiblePeers,
      missingFields: [...missingFields],
      blockedSections,
      warnings,
    },
  };
}

// -------------------- Thin HTTP Integration Helper --------------------

async function handleValuationXlsxHttpRequest(body = {}, deps = {}) {
  const payload = body && typeof body === 'object' ? body : {};
  const mode = payload.mode === 'sample_template' ? 'sample_template' : 'production';
  const hasExplicitAnnualProp = Object.prototype.hasOwnProperty.call(payload, 'annual') && Array.isArray(payload.annual);
  let annual = hasExplicitAnnualProp ? payload.annual : [];
  let companyName = String(payload.companyName || '').trim();
  let symbol = String(payload.symbol || '').trim();
  let reportingCurrency = String(payload.reportingCurrency || '').trim();
  let currency = String(payload.currency || '').trim();
  let dataCutoff = String(payload.dataCutoff || '').trim();
  let dataSource = mode === 'sample_template' ? 'sample_template' : hasExplicitAnnualProp ? 'caller_supplied' : '';
  const query = String(payload.query || symbol || companyName || '').trim();

  // Auto-fetch ONLY in production mode when caller did NOT pass an explicit empty fixed annual array
  // (or explicitly opted into autoFetch: true).
  const shouldAutoFetch =
    mode !== 'sample_template' &&
    annual.length === 0 &&
    Boolean(query) &&
    (!hasExplicitAnnualProp || payload.autoFetch === true);

  let fetchFailureReason = null;
  if (shouldAutoFetch) {
    const companyResearch = deps?.companyResearch;
    if (companyResearch && typeof companyResearch.getCompanyAnnualResearch === 'function') {
      try {
        const fetched = await companyResearch.getCompanyAnnualResearch(query, {
          refresh: Boolean(payload.refresh),
        });
        if (fetched && Array.isArray(fetched.annual) && fetched.annual.length > 0) {
          annual = fetched.annual;
          companyName = companyName || String(fetched.name || fetched.companyName || fetched.symbol || '').trim();
          symbol = symbol || String(fetched.symbol || '').trim();
          const latestRow = fetched.annual[fetched.annual.length - 1];
          reportingCurrency = reportingCurrency || String(latestRow?.currency || fetched.currency || '').trim();
          if (!dataCutoff) {
            const rawCutoff =
              fetched.dataCutoff ||
              fetched.updatedAt ||
              latestRow?.updated_at ||
              latestRow?.fiscal_year_end ||
              '';
            const isoMatch = String(rawCutoff).match(/\d{4}-\d{2}-\d{2}/);
            if (isoMatch) dataCutoff = isoMatch[0];
          }
          dataSource = 'company_research_auto_fetch';
        } else {
          fetchFailureReason = 'empty_auto_fetch_result';
        }
      } catch (err) {
        fetchFailureReason = err?.message || String(err);
      }
    } else {
      fetchFailureReason = 'company_research_unavailable';
    }
  }

  const todayIso =
    typeof deps?.nowDate === 'function'
      ? deps.nowDate()
      : new Date().toISOString().slice(0, 10);

  try {
    const built = buildValuationModelXlsx({
      mode,
      companyName: companyName || query || (mode === 'sample_template' ? '示例模板公司' : '目标公司'),
      symbol: symbol || query || (mode === 'sample_template' ? 'SAMPLE.SH' : '000000.SH'),
      currency,
      reportingCurrency,
      quoteCurrency: payload.quoteCurrency || '',
      marketCurrency: payload.marketCurrency || '',
      valuationCurrency: payload.valuationCurrency || '',
      targetCurrency: payload.targetCurrency || '',
      unitScale: payload.unitScale ?? null,
      unit_scale: payload.unit_scale ?? null,
      monetaryUnit: payload.monetaryUnit || '',
      fxRate: payload.fxRate ?? null,
      fx_rate: payload.fx_rate ?? null,
      fxRates: payload.fxRates || null,
      shares: payload.shares ?? null,
      sharesMil: payload.sharesMil ?? null,
      dataCutoff: dataCutoff || todayIso,
      dataSource,
      annual,
      peers: Array.isArray(payload.peers) ? payload.peers : [],
      drivers: payload.drivers && typeof payload.drivers === 'object' ? payload.drivers : {},
    });

    return {
      ok: true,
      httpStatus: 200,
      filename: built.filename,
      sheetNames: built.sheetNames,
      buffer: built.buffer,
      headers: {
        'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(built.filename)}`,
        'Content-Length': String(built.buffer.length),
        'Cache-Control': 'no-store',
        'X-Valuation-Mode': built.meta.mode,
        'X-Valuation-Data-Cutoff': built.meta.dataCutoff,
        'X-Valuation-Equity-Bridge-Status': built.meta.equityBridgeAvailable
          ? 'computed'
          : built.meta.dcfInputsComplete
          ? 'blocked_missing_bridge'
          : 'blocked_missing_dcf_inputs',
        'X-Valuation-Per-Share-Status': built.meta.perShareBlocked
          ? `blocked_${String(built.meta.perShareBlockReason || 'missing').toLowerCase()}`
          : 'computed',
      },
      meta: built.meta,
    };
  } catch (err) {
    if (err instanceof ValuationExportError) {
      return {
        ok: false,
        httpStatus: err.httpStatus || 422,
        errorCode: err.errorCode,
        message: err.message,
        details: {
          ...(err.details || {}),
          ...(fetchFailureReason ? { fetchFailureReason } : {}),
        },
      };
    }
    throw err;
  }
}

module.exports = {
  ValuationExportError,
  xmlEsc,
  buildValuationModelXlsx,
  handleValuationXlsxHttpRequest,
};
