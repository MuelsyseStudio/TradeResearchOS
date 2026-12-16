'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..');
const { findMissing, loadDictionary } = require('../scripts/i18n-en-dictionary.cjs');

const CJK = /[一-鿿]/;
// Values that are meant to keep Chinese: the language switch label and the list of
// Chinese CSV column names that the importer accepts.
const CJK_ALLOWED_KEYS = new Set(['中文', 'EN → 中文', '中文 → EN']);
const CJK_ALLOWED_PREFIX = '自动识别中文/英文表头';

function loadUiTranslate() {
  const ts = require(path.join(APP_ROOT, 'node_modules', 'typescript'));
  const src = fs.readFileSync(path.join(APP_ROOT, 'src', 'i18n', 'uiTranslate.ts'), 'utf8');
  const { outputText } = ts.transpileModule(src, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputText)(mod, mod.exports, require);
  return mod.exports;
}

const placeholders = (s) => (s.match(/\{\d+\}/g) || []).sort().join(',');

test('every built-in Chinese UI string has an English entry', () => {
  const missing = findMissing();
  assert.equal(missing.length, 0, `missing English for: ${missing.slice(0, 10).map((m) => `${m.file}: ${m.key}`).join(' | ')}`);
});

test('dictionary values keep their placeholders and contain no Chinese', () => {
  const dict = loadDictionary();
  for (const [key, value] of Object.entries(dict)) {
    assert.equal(typeof value, 'string', key);
    if (value !== '') assert.equal(placeholders(value), placeholders(key), `placeholders differ for ${key}`);
    if (CJK_ALLOWED_KEYS.has(key) || key.startsWith(CJK_ALLOWED_PREFIX)) continue;
    assert.ok(!CJK.test(value), `value still has Chinese: ${key} -> ${value}`);
  }
});

test('translator handles exact text, templates, whitespace and unknown text', () => {
  const { createUiTranslator } = loadUiTranslate();
  const tr = createUiTranslator({
    '知识核验': 'Knowledge check',
    '回测完成：{0} ({1}%)': 'Backtest done: {0} ({1}%)',
    '沪深300': 'CSI 300',
    '{0}亿': '{0}×100M',
    '节点 {0}': 'Node {0}',
  });
  assert.equal(tr.translate('知识核验'), 'Knowledge check');
  assert.equal(tr.translate('  知识核验\n'), '  Knowledge check\n');
  assert.equal(tr.translate('回测完成：沪深300 (12.5%)'), 'Backtest done: CSI 300 (12.5%)');
  assert.equal(tr.translate('12.34亿'), '12.34×100M');
  assert.equal(tr.translate('节点 3'), 'Node 3');
  assert.equal(tr.translate('完全没见过的文字'), null);
  assert.equal(tr.translate('plain English'), null);
});

test('real dictionary covers the research cockpit labels', () => {
  const { createUiTranslator } = loadUiTranslate();
  const tr = createUiTranslator(loadDictionary());
  assert.equal(tr.translate('上期复盘缺口'), 'Gaps from the last review');
  assert.equal(tr.translate('复盘进度'), 'Review progress');
  assert.equal(tr.translate('锚点 2'), 'Anchor 2');
  assert.equal(tr.translate('日度复盘(2026-11-23) 次日跟踪锚 #1'), 'Daily review (2026-11-23) next-day tracking anchor #1');
  assert.equal(tr.translate('二级投研工作台'), 'Alpha Research Desk');
});
