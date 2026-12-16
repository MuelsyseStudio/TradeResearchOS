'use strict';

// Tests for the going-global changes: the Claude (Anthropic) provider and the user-supplied SEC contact.
const test = require('node:test');
const assert = require('node:assert/strict');

const { callAnthropicApi, buildAnthropicRequestParts, anthropicModelSupportsEffort } = require('./ai-provider.cjs');
const { VALID_PROVIDERS, API_KEY_PROVIDERS } = require('./ai-config.cjs');
const { buildSecUserAgent, validateSecContactEmail } = require('./quant-bridge.cjs');

function sseResponse(events) {
  const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function fakeFetch(events, seen) {
  return async (url, init) => {
    seen.url = url;
    seen.headers = init.headers;
    seen.body = JSON.parse(init.body);
    return sseResponse(events);
  };
}

const okEvents = [
  { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 12, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '{"ok":' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'true}' } },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
  { type: 'message_stop' },
];

test('anthropic is a known provider that stores an API key', () => {
  assert.ok(VALID_PROVIDERS.includes('anthropic'));
  assert.ok(API_KEY_PROVIDERS.includes('anthropic'));
});

test('callAnthropicApi streams text and sends the expected request', async () => {
  const seen = {};
  const deltas = [];
  const res = await callAnthropicApi(
    { apiKey: 'sk-ant-test', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' },
    'You are a research assistant.',
    'Summarise.',
    true,
    5000,
    null,
    { fetchFn: fakeFetch(okEvents, seen), onDelta: (d) => deltas.push(d) }
  );
  assert.equal(res.rawText, '{"ok":true}');
  assert.equal(res.model, 'claude-opus-5-5');
  assert.equal(res.finishReason, 'end_turn');
  assert.equal(res.usage.input_tokens, 12);
  assert.equal(res.usage.output_tokens, 5);
  assert.ok(deltas.some((d) => d.done === true));

  assert.equal(seen.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(seen.headers['x-api-key'], 'sk-ant-test');
  assert.ok(seen.headers['anthropic-version']);
  assert.equal(seen.body.model, 'claude-opus-5-5');
  assert.equal(seen.body.stream, true);
  assert.equal(seen.body.temperature, undefined);
  assert.equal(seen.body.messages[0].role, 'user');
  assert.match(seen.body.system, /valid JSON/);
});

test('callAnthropicApi turns a refusal into a clear error', async () => {
  const seen = {};
  const events = [
    { type: 'message_start', message: { model: 'claude-opus-5-5', usage: { input_tokens: 3 } } },
    { type: 'message_delta', delta: { stop_reason: 'refusal', stop_details: { category: 'cyber' } }, usage: { output_tokens: 0 } },
  ];
  await assert.rejects(
    callAnthropicApi({ apiKey: 'k', baseUrl: 'https://api.anthropic.com', model: 'claude-opus-5-5' }, 's', 'u', false, 5000, null, {
      fetchFn: fakeFetch(events, seen),
    }),
    (err) => err.code === 'MODEL_REFUSAL'
  );
});

test('callAnthropicApi asks for a key before calling out', async () => {
  let called = false;
  await assert.rejects(
    callAnthropicApi({ apiKey: '', model: 'claude-opus-5-5' }, 's', 'u', false, 5000, null, {
      fetchFn: async () => {
        called = true;
      },
    }),
    /API key/
  );
  assert.equal(called, false);
});

test('fallbacks are only requested from the official host', async () => {
  const seen = {};
  await callAnthropicApi({ apiKey: 'k', baseUrl: 'https://proxy.internal.test', model: 'claude-opus-5-5' }, 's', 'u', false, 5000, null, {
    fetchFn: fakeFetch(okEvents, seen),
  });
  assert.equal(seen.body.fallbacks, undefined);
  assert.equal(seen.headers['anthropic-beta'], undefined);
});

test('buildAnthropicRequestParts maps roles and starts with a user turn', () => {
  const { system, messages } = buildAnthropicRequestParts('sys', 'latest question', null, [
    { role: 'system', content: 'extra system' },
    { role: 'assistant', content: 'earlier answer' },
    { role: 'user', content: 'latest question' },
  ]);
  assert.ok(String(system).includes('sys'));
  assert.equal(messages[0].role, 'user');
  assert.ok(messages.every((m) => m.role === 'user' || m.role === 'assistant'));
  assert.equal(anthropicModelSupportsEffort('claude-opus-5-5'), true);
});

test('SEC contact comes only from what the user saved', () => {
  assert.equal(buildSecUserAgent({}), '');
  assert.equal(buildSecUserAgent({ secContactEmail: 'jane@yourdomain.test' }), 'TradeResearchOS user jane@yourdomain.test');
  assert.equal(buildSecUserAgent({ secContactName: 'Jane Doe', secContactEmail: 'jane@yourdomain.test' }), 'Jane Doe jane@yourdomain.test');
  assert.equal(validateSecContactEmail(''), '');
  assert.equal(validateSecContactEmail(' jane@yourdomain.test '), 'jane@yourdomain.test');
  assert.throws(() => validateSecContactEmail('not-an-email'), (e) => e.code === 'INVALID_SEC_CONTACT');
  assert.throws(() => validateSecContactEmail('someone@example.com'), (e) => e.code === 'INVALID_SEC_CONTACT');
  assert.throws(() => validateSecContactEmail('a@b.test\r\nX-Evil: 1'), (e) => e.code === 'INVALID_SEC_CONTACT');
});

test('the document pipeline refuses Claude instead of quietly using DeepSeek', () => {
  const { resolveHlgRuntimeMapping } = require('./hlg-bridge.cjs');
  assert.throws(
    () => resolveHlgRuntimeMapping({ provider: 'anthropic', anthropic: { apiKey: 'k' }, deepseek: { apiKey: 'd' } }),
    (e) => e.code === 'HLG_PROVIDER_UNSUPPORTED'
  );
  const ds = resolveHlgRuntimeMapping({ provider: 'deepseek', deepseek: { apiKey: 'd', baseUrl: 'https://api.deepseek.com' } });
  assert.equal(ds.sourceProvider, 'deepseek');
});
