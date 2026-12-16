'use strict';

// Which language the workbench interface is set to (zh or en), saved on the server so that
// every AI call, including scheduled and background ones, can answer in that language.
// The frontend sends the choice to POST /api/ui-language whenever it changes.

const fs = require('node:fs');
const { stateFile } = require('./app-paths.cjs');
const { atomicWriteFileSync } = require('./lru-cache.cjs');

const UI_LANGUAGE_FILE = 'ui-language.local.json';
const SUPPORTED = ['zh', 'en'];
const DEFAULT_LANG = 'zh';

let cached = null;

function filePath() {
  return stateFile(UI_LANGUAGE_FILE);
}

function normalizeUiLanguage(value) {
  const v = String(value || '').trim().toLowerCase();
  if (v === 'en' || v.startsWith('en-') || v.startsWith('en_')) return 'en';
  if (v === 'zh' || v.startsWith('zh-') || v.startsWith('zh_')) return 'zh';
  return null;
}

function getUiLanguage() {
  // An environment override helps headless runs (scripts, schedulers) that never open the UI.
  const fromEnv = normalizeUiLanguage(process.env.SRW_UI_LANG);
  if (fromEnv) return fromEnv;
  if (cached) return cached;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    cached = normalizeUiLanguage(raw && raw.lang) || DEFAULT_LANG;
  } catch {
    cached = DEFAULT_LANG;
  }
  return cached;
}

function setUiLanguage(value) {
  const lang = normalizeUiLanguage(value);
  if (!lang) {
    throw Object.assign(new Error(`Unsupported interface language: ${String(value || '')}`), { statusCode: 400 });
  }
  if (lang !== getUiLanguageFromFile()) {
    atomicWriteFileSync(filePath(), JSON.stringify({ lang, updatedAt: new Date().toISOString() }, null, 2));
  }
  cached = lang;
  return { ok: true, lang };
}

function getUiLanguageFromFile() {
  try {
    return normalizeUiLanguage(JSON.parse(fs.readFileSync(filePath(), 'utf8')).lang);
  } catch {
    return null;
  }
}

const ENGLISH_OUTPUT_MARKER = 'OUTPUT LANGUAGE: ENGLISH';

/**
 * Directive added to the system prompt when the interface is in English. Many built-in prompts
 * are written in Chinese and ask for Chinese answers; this tells the model to answer in English
 * while keeping any fixed values (JSON keys, enum labels) exactly as the prompt specifies, because
 * the workbench parses those.
 */
function buildEnglishOutputDirective() {
  return [
    `${ENGLISH_OUTPUT_MARKER}. The user reads this workbench in English.`,
    'Write every natural-language part of your answer in clear, professional English: explanations, summaries, reasons, titles, bullet points, and the free-text values inside JSON.',
    'This overrides any instruction elsewhere in this prompt to answer in Chinese (中文/简体中文).',
    'Keep exactly as the instructions write them, even when they are Chinese, because the workbench reads them back: JSON keys and field names; any fixed option values or labels the instructions list; and the headings and field labels of any template you are told to fill (for example a line such as "- 研判方向：" or "证伪条件：" keeps its label word for word, and only the text after the colon is English). Also keep tickers, stock codes, numbers, dates and URLs unchanged.',
    'Company and security names may stay in their original form; add an English name in brackets when you know it. When quoting a source, quote it in its original language and follow with an English rendering.',
  ].join(' ');
}

const ENGLISH_OUTPUT_TAIL = '[Answer in English, as the system instructions say.]';

function _resetUiLanguageCacheForTests() {
  cached = null;
}

module.exports = {
  UI_LANGUAGE_FILE,
  SUPPORTED_UI_LANGUAGES: SUPPORTED,
  ENGLISH_OUTPUT_MARKER,
  ENGLISH_OUTPUT_TAIL,
  normalizeUiLanguage,
  getUiLanguage,
  setUiLanguage,
  buildEnglishOutputDirective,
  _resetUiLanguageCacheForTests,
};
