'use strict';

// English interface → English AI answers.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'srw-ui-lang-'));
process.env.SRW_STATE_DIR = stateDir;
delete process.env.SRW_UI_LANG;

const uiLang = require('./ui-language.cjs');
const { invokeModel } = require('./ai-provider.cjs');

function sseResponse(events) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const okEvents = [
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 10, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"ok":true}' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
  { type: 'message_stop' },
];

function anthropicConfig() {
  return {
    provider: 'anthropic',
    anthropic: { apiKey: 'sk-ant-test', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' },
  };
}

async function captureRequest(extra = {}) {
  const seen = {};
  await invokeModel({
    configOverride: anthropicConfig(),
    systemPrompt: '你是投研助理，请用简体中文回答。',
    userPrompt: '总结今天的市场。',
    expectJson: true,
    recordUsage: false,
    fetchFn: async (url, init) => {
      seen.body = JSON.parse(init.body);
      return sseResponse(okEvents);
    },
    ...extra,
  });
  const system = typeof seen.body.system === 'string'
    ? seen.body.system
    : (seen.body.system || []).map((b) => b.text || '').join('\n');
  const lastUser = [...seen.body.messages].reverse().find((m) => m.role === 'user');
  const userText = typeof lastUser.content === 'string'
    ? lastUser.content
    : lastUser.content.map((p) => p.text || '').join('\n');
  return { system, userText };
}

test('normalizeUiLanguage accepts zh and en forms only', () => {
  assert.equal(uiLang.normalizeUiLanguage('en'), 'en');
  assert.equal(uiLang.normalizeUiLanguage('en-US'), 'en');
  assert.equal(uiLang.normalizeUiLanguage('ZH-cn'), 'zh');
  assert.equal(uiLang.normalizeUiLanguage('fr'), null);
  assert.equal(uiLang.normalizeUiLanguage(''), null);
});

test('the interface language defaults to Chinese and is saved when changed', () => {
  uiLang._resetUiLanguageCacheForTests();
  assert.equal(uiLang.getUiLanguage(), 'zh');
  assert.deepEqual(uiLang.setUiLanguage('en'), { ok: true, lang: 'en' });
  uiLang._resetUiLanguageCacheForTests();
  assert.equal(uiLang.getUiLanguage(), 'en', 'read back from the saved file');
  const saved = JSON.parse(fs.readFileSync(path.join(stateDir, uiLang.UI_LANGUAGE_FILE), 'utf8'));
  assert.equal(saved.lang, 'en');
  assert.throws(() => uiLang.setUiLanguage('fr'), /Unsupported interface language/);
  uiLang.setUiLanguage('zh');
});

test('SRW_UI_LANG overrides the saved language for headless runs', () => {
  process.env.SRW_UI_LANG = 'en';
  try {
    assert.equal(uiLang.getUiLanguage(), 'en');
  } finally {
    delete process.env.SRW_UI_LANG;
  }
});

test('the English directive keeps fixed labels that the workbench parses', () => {
  const d = uiLang.buildEnglishOutputDirective();
  assert.ok(d.startsWith(uiLang.ENGLISH_OUTPUT_MARKER));
  assert.match(d, /overrides any instruction/);
  assert.match(d, /JSON keys/);
  assert.match(d, /研判方向/);
});

test('in Chinese mode the AI request has no English directive', async () => {
  uiLang.setUiLanguage('zh');
  const { system, userText } = await captureRequest();
  assert.ok(!system.includes(uiLang.ENGLISH_OUTPUT_MARKER));
  assert.ok(!userText.includes(uiLang.ENGLISH_OUTPUT_TAIL));
  assert.ok(system.includes('请用简体中文回答'));
});

test('in English mode every AI request asks for English answers', async () => {
  uiLang.setUiLanguage('en');
  try {
    const { system, userText } = await captureRequest();
    assert.ok(system.includes(uiLang.ENGLISH_OUTPUT_MARKER));
    assert.ok(system.indexOf(uiLang.ENGLISH_OUTPUT_MARKER) > system.indexOf('请用简体中文回答'), 'directive comes after the built-in prompt');
    assert.ok(userText.endsWith(uiLang.ENGLISH_OUTPUT_TAIL));
  } finally {
    uiLang.setUiLanguage('zh');
  }
});

test('a caller can still ask for a specific output language', async () => {
  uiLang.setUiLanguage('zh');
  const en = await captureRequest({ outputLanguage: 'en' });
  assert.ok(en.system.includes(uiLang.ENGLISH_OUTPUT_MARKER));
  uiLang.setUiLanguage('en');
  try {
    const zh = await captureRequest({ outputLanguage: 'zh' });
    assert.ok(!zh.system.includes(uiLang.ENGLISH_OUTPUT_MARKER));
  } finally {
    uiLang.setUiLanguage('zh');
  }
});

test('chat-style requests get the English reminder on the last user message', async () => {
  uiLang.setUiLanguage('en');
  try {
    const { system, userText } = await captureRequest({
      userPrompt: undefined,
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: 'First answer' },
        { role: 'user', content: '第二问' },
      ],
    });
    assert.ok(system.includes(uiLang.ENGLISH_OUTPUT_MARKER));
    assert.ok(userText.startsWith('第二问'));
    assert.ok(userText.endsWith(uiLang.ENGLISH_OUTPUT_TAIL));
  } finally {
    uiLang.setUiLanguage('zh');
  }
});

test.after(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});
