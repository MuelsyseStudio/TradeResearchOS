'use strict';
/**
 * Finds built-in Chinese UI text in src/ that has no English yet.
 *
 * Strings passed to t(zh, en) are already bilingual and are skipped. Every other Chinese
 * string literal, template literal and JSX text needs an entry in src/i18n/en-ui-dictionary.json
 * (template literals use {0}, {1}… for their ${…} parts).
 *
 *   node scripts/i18n-en-dictionary.cjs            # list missing entries
 *   node scripts/i18n-en-dictionary.cjs --json     # missing entries as JSON stubs
 */
const fs = require('node:fs');
const path = require('node:path');

const APP_ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(APP_ROOT, 'src');
const DICT_PATH = path.join(SRC_DIR, 'i18n', 'en-ui-dictionary.json');
const CJK = /[一-鿿]/;
// Server files whose text is sent to the UI as-is (cockpit inbox, brand defaults). The display
// layer translates their strings too, so they are checked like src/ strings.
const SERVER_UI_FILES = ['server/judgment-tracker.cjs', 'server/brand-service.cjs', 'server/observation-anchor-service.cjs'];

function loadTs() {
  return require(path.join(APP_ROOT, 'node_modules', 'typescript'));
}

function normalizeKey(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function templateKey(ts, node) {
  let s = node.head.text;
  node.templateSpans.forEach((span, i) => {
    s += `{${i}}` + span.literal.text;
  });
  return s;
}

function isSkipped(ts, node) {
  let p = node.parent;
  while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p))) p = p.parent;
  if (!p) return false;
  if (ts.isCallExpression(p)) {
    const callee = p.expression.getText();
    if (/^(t|i18n\.t)$/.test(callee) && (p.arguments[0] === node || p.arguments[1] === node)) return true;
    if (/^console\./.test(callee) || callee === 'require') return true;
  }
  if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) return true;
  if (ts.isPropertyAssignment(p) && p.name === node) return true; // object keys
  return false;
}

/** Every built-in Chinese UI string in src/, keyed as the dictionary keys them. */
function collectUiStrings(srcDir = SRC_DIR, extraFiles = SERVER_UI_FILES) {
  const ts = loadTs();
  const found = new Map();
  const add = (raw, file) => {
    const key = normalizeKey(raw);
    if (!key || !CJK.test(key)) return;
    if (/\\[dswbDSW]|\(\?[:=!]|\[\^/.test(key)) return; // regular-expression source
    if (!found.has(key)) found.set(key, path.relative(APP_ROOT, file).split(path.sep).join('/'));
  };
  const scanFile = (full) => {
      const name = path.basename(full);
      const kind = name.endsWith('.tsx') ? ts.ScriptKind.TSX : name.endsWith('.cjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      const sf = ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true, kind);
      const visit = (node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
          if (!isSkipped(ts, node)) add(node.text, full);
        } else if (ts.isTemplateExpression(node)) {
          if (!isSkipped(ts, node)) add(templateKey(ts, node), full);
        } else if (ts.isJsxText(node)) {
          add(node.text, full);
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
  };
  const walkDir = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        walkDir(full);
        continue;
      }
      if (!/\.tsx?$/.test(name) || /\.d\.ts$/.test(name)) continue;
      scanFile(full);
    }
  };
  walkDir(srcDir);
  for (const rel of extraFiles) scanFile(path.join(APP_ROOT, rel));
  return found;
}

function loadDictionary() {
  return JSON.parse(fs.readFileSync(DICT_PATH, 'utf8'));
}

function findMissing() {
  const dict = loadDictionary();
  const keys = new Set(Object.keys(dict).map(normalizeKey));
  const missing = [];
  for (const [key, file] of collectUiStrings()) {
    if (!keys.has(key)) missing.push({ key, file });
  }
  return missing;
}

module.exports = { collectUiStrings, loadDictionary, findMissing, normalizeKey, DICT_PATH };

if (require.main === module) {
  const missing = findMissing();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(Object.fromEntries(missing.map((m) => [m.key, ''])), null, 2));
  } else {
    for (const m of missing) console.log(`${m.file}\t${m.key}`);
    console.error(`${missing.length} built-in Chinese strings have no English yet.`);
  }
  process.exitCode = missing.length ? 1 : 0;
}
