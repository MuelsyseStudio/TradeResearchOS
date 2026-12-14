'use strict';

const { equitySession } = require('./equity-session-calendar.cjs');
const { evaluateWindow, validDay } = require('./daily-review-window.cjs');

function verdictKind(verdict) {
  const label = String(verdict || '').trim().replace(/\*/g, '');
  if (/^部分成立/.test(label)) return 'partial';
  if (/^成立/.test(label)) return 'hit';
  if (/^(?:已|被)?证伪/.test(label)) return 'fail';
  return 'pending';
}

function hasAnchorEvidence(value) {
  const text = typeof value === 'string' ? value.trim().replace(/\*/g, '').trim() : '';
  return Boolean(text) && !/^(?:待核(?:实|验)?|待填(?:写)?|未获得|未判定|无(?:数据|证据)?|未知|[-—]+|N\/?A)[。.!！]?$/i.test(text);
}

function previousWindowDates(end, count) {
  if (!validDay(end) || equitySession(end, 'CN') !== true || !Number.isSafeInteger(count) || count < 1 || count > 260) return [];
  const dates = [];
  for (let ms = Date.parse(end); dates.length < count; ms -= 86400000) {
    const day = new Date(ms).toISOString().slice(0, 10);
    const session = equitySession(day, 'CN');
    if (session === null) return [];
    if (session) dates.unshift(day);
  }
  return dates;
}

function explicitWindowGap(row) {
  return /(?:原(?:预设|定|始|观察|历史)?(?:历史)?(?:窗口|次日|时段)|原预设)[^。；;\n]{0,80}(?:未获得|缺失|缺口|未取得|未覆盖|缺少|未提供|未核实)|(?:错窗|窗口不符|非原窗口)/.test(row.evidence || '');
}

function mentionsDate(value, date) {
  if (!validDay(date)) return false;
  const [year, month, day] = date.split('-').map(Number);
  const matches = String(value || '').matchAll(/(?<!\d)(?:(\d{4})[-年])?(\d{1,2})[-月](\d{1,2})(?:日|(?!\d))/g);
  for (const [, y, m, d] of matches) {
    if ((!y || Number(y) === year) && Number(m) === month && Number(d) === day) return true;
  }
  return false;
}

function normalizeLegacyCheck(row, reviewDate, targetDate = '') {
  if (!row || typeof row !== 'object') return row;
  // 已归档的人工结论沿用原标签。仅在证据明确承认缺窗，或证据属于其他交易日时隔离。
  const gap = explicitWindowGap(row);
  const todayOnly = /当日|本日|今日/.test(row.evidence || '') || mentionsDate(row.evidence, reviewDate);
  const originalDateNamed = mentionsDate(row.evidence, targetDate);
  if (!gap && !(targetDate && targetDate !== reviewDate && todayOnly && !originalDateNamed)) return row;
  const countText = String(row.anchor || '') + ' ' + String(row.preset || '');
  const count = Number(countText.match(/(?:连续|持续)\s*(\d+)\s*(?:个)?(?:交易)?日/)?.[1] || 1);
  const dates = previousWindowDates(targetDate, count);
  return { ...row, originalVerdict: row.originalVerdict || row.verdict, verdict: '待核',
    missingDates: dates, windowEvidence: dates.length ? '原窗口缺证 ' + dates.join('、') : '原窗口缺证，待核实原预设日期' };
}

function validateAnchorChecks(checks) {
  if (checks == null) return [];
  if (!Array.isArray(checks)) return ['跟踪锚须为列表。'];
  const errors = [];
  for (const [i, row] of checks.entries()) {
    if (!row || typeof row !== 'object') {
      errors.push('第 ' + (i + 1) + ' 条跟踪锚格式无效。');
    } else if (verdictKind(row.verdict) !== 'pending' &&
        (!hasAnchorEvidence(row.windowEvidence || row.evidence) || explicitWindowGap(row))) {
      errors.push('第 ' + (i + 1) + ' 条跟踪锚缺少原窗口核验证据，请补充证据或改为待核。');
    }
  }
  return errors;
}

function formatAnchorTable(checks) {
  if (!Array.isArray(checks) || !checks.length) return '- 无上期预设跟踪锚需核对。';
  const cell = value => String(value || '').replaceAll('|', '｜').replace(/\r\n|\r|\n/g, '<br>');
  return [
    '| 锚 | 预设 | 当日观察 | 原窗口证据 | 原窗口判定 |',
    '|---|---|---|---|---|',
    ...checks.map(r => '| ' + [r.anchor, r.preset, r.evidence || '待核', r.windowEvidence || r.evidence || '待核']
      .map(cell).join(' | ') + ' | **' + cell(r.verdict || '待核') + '** |'),
  ].join('\n');
}

function parseAnchorTable(content, hasSection) {
  const lines = content.split(/\r?\n/);
  const result = [];
  let verdictCol = 3;
  let evidenceCol = 2;
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*\|.*\|\s*$/.test(lines[i])) continue;
    const cells = lines[i].trim().slice(1, -1).split('|').map(v => v.trim().replace(/<br\s*\/?>/gi, '\n'));
    if (cells.length !== 4 && cells.length !== 5) continue;
    if (cells.every(v => /^:?-+:?$/.test(v))) continue;
    if (/^\s*\|\s*:?-+/.test(lines[i + 1] || '')) {
      verdictCol = /判定|验证结果|^结果$/.test(cells[2]) && /证据|说明/.test(cells[3]) ? 2 : cells.length - 1;
      evidenceCol = verdictCol === 2 ? 3 : 2;
      continue;
    }
    if (!hasSection && !/^[①②③④⑤⑥⑦⑧⑨⑩]/.test(cells[0])) continue;
    const row = { anchor: cells[0], preset: cells[1], evidence: cells[evidenceCol],
      verdict: (cells[verdictCol] || '').replace(/\*\*/g, '') };
    if (cells.length === 5) row.windowEvidence = cells[3];
    result.push(row);
  }
  return result;
}

module.exports = { verdictKind, hasAnchorEvidence, validateAnchorChecks, formatAnchorTable, normalizeLegacyCheck,
  parseAnchorTable, evaluateWindow };
