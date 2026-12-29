import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContinuationBody, overlapRunes, textTail, forwardStreamResumable } from '../src/protocol/resume.mjs';
import { AvailabilityStore, isModelUnavailableReason, probePayload, ProbeRunner } from '../src/probes.mjs';
import { normalize } from '../src/config.mjs';
import { ModelCatalog } from '../src/models.mjs';

function streamOf(frames) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

const chatFrame = (delta, extra = {}) => `data: ${JSON.stringify({ id: 'chatcmpl_r1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;

test('continuation body appends partial answer and instruction', () => {
  const base = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'write a story' }], stream: true });
  const body = JSON.parse(buildContinuationBody(base, 'Once upon', ''));
  assert.equal(body.messages.length, 3);
  assert.equal(body.messages[1].role, 'assistant');
  assert.equal(body.messages[1].content, 'Once upon');
  assert.match(body.messages[2].content, /Continue exactly where you stopped/);
  assert.equal(body.stream, true);
  const reasoningOnly = JSON.parse(buildContinuationBody(base, '', 'thought about it'));
  assert.match(reasoningOnly.messages[1].content, /thought about it/);
  assert.throws(() => buildContinuationBody(base, '', ''), /delivered output/);
  assert.throws(() => buildContinuationBody(JSON.stringify({ n: 2, messages: [{}] }), 'x', ''), /single Chat choice/);
});

test('overlap detection trims only exact repeated tails', () => {
  assert.equal(overlapRunes('upon a time there was', textTail('Once upon a time')), 11);
  assert.equal(overlapRunes('completely new text', textTail('Once upon a time')), 0);
  assert.equal(overlapRunes('abc', 'xxabc'), 0); // below the 4-rune minimum
});

test('interrupted text stream resumes and keeps one response id', async () => {
  const segment1 = [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ content: 'Hello wor' }),
    // stream cut: no finish, no [DONE]
  ];
  const segment2 = [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ content: 'world continues' }),
    `data: ${JSON.stringify({ id: 'chatcmpl_r2', object: 'chat.completion.chunk', created: 2, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'data: {"id":"chatcmpl_r2","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}}\n\n',
    'data: [DONE]\n\n',
  ];
  let out = '';
  let resumeCalls = 0;
  const result = await forwardStreamResumable(streamOf(segment1), 'm', (frame) => { out += frame; }, null, async (partial) => {
    resumeCalls++;
    assert.equal(partial, 'Hello wor');
    return streamOf(segment2);
  }, 1);
  assert.equal(result.error, null);
  assert.equal(resumeCalls, 1);
  assert.ok(out.includes('Hello wor'));
  assert.ok(out.includes('world continues'));
  // The continuation's new id must be rewritten to the original.
  assert.ok(!out.includes('chatcmpl_r2'));
  assert.ok(out.includes('data: [DONE]'));
  assert.equal(result.usage.input, 5);
});

test('tool-bearing streams are never resumed', async () => {
  const frames = [
    chatFrame({ role: 'assistant', content: '' }),
    chatFrame({ tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '{}' } }] }),
  ];
  let resumeCalls = 0;
  let out = '';
  const result = await forwardStreamResumable(streamOf(frames), 'm', (frame) => { out += frame; }, null, async () => { resumeCalls++; return streamOf([]); }, 3);
  assert.equal(resumeCalls, 0);
  assert.ok(result.error);
  assert.equal(result.reason, 'tool_seen');
});

test('unavailable evidence requires explicit markers and status', () => {
  assert.equal(isModelUnavailableReason(404, '{"error":{"type":"model_not_found"}}'), true);
  assert.equal(isModelUnavailableReason(400, 'Model is unavailable. model has been retired'), true);
  assert.equal(isModelUnavailableReason(429, 'Free usage limit reached'), false);
  assert.equal(isModelUnavailableReason(500, 'model_not_found'), false);
  assert.equal(isModelUnavailableReason(401, 'invalid key'), false);
});

test('availability store records, disables only on evidence, and honors manual', () => {
  const store = new AvailabilityStore({ statePath: '' });
  store.record('m1', { success: false, reason: 'rate_limited', channel: 'anonymous' });
  assert.equal(store.disabled('m1'), false);
  store.record('m1', { success: false, reason: 'model_unavailable', channel: 'zen' });
  assert.equal(store.disabled('m1'), true);
  store.restore('m1');
  assert.equal(store.disabled('m1'), false);
  assert.equal(store.get('m1').manual, true);
  store.record('m1', { success: false, reason: 'model_unavailable', channel: 'zen' });
  assert.equal(store.disabled('m1'), false); // manual freezes the record
  store.setManual('m1', false);
  assert.equal(store.get('m1').manual, false);
});

test('probe payload is shaped agent traffic', () => {
  const body = JSON.parse(probePayload('big-pickle', 'chat', '', false, {}));
  assert.equal(body.stream, true);
  assert.ok(body.messages[0].content.startsWith('You are opencode'));
  assert.ok(body.tools.some((tool) => tool.function.name === 'read'));
  const systemone = JSON.parse(probePayload('sys-model', 'systemone', '', false, {}));
  assert.equal(systemone.state, '1 + 1 = 2');
});

test('probe runner disables a model on retirement evidence and keeps 429 inconclusive', async () => {
  const cfg = normalize({ server_keys: ['k123456789012345'], anonymous: true, models: { active_probes: true } });
  const catalog = new ModelCatalog({ overrides: {} });
  catalog.replace({ zen: ['gone-free', 'busy-free'], go: [], capabilities: { protocols: { zen: new Map([['gone-free', 'chat'], ['busy-free', 'chat']]), go: new Map() }, unsupported: { zen: new Set(), go: new Set() }, metadata: { zen: new Map(), go: new Map() }, deprecated: { zen: new Set(), go: new Set() } } });
  const availability = new AvailabilityStore({ statePath: '' });
  const gateway = {
    requestEnvironment: {},
    anonymousLaneState: () => ({ allowed: true }),
    noteAnonymousSuccess: () => {},
    endpointFor: (base, protocol) => `${base}/${protocol}`,
    headersFor: () => ({}),
  };
  const fetchImpl = async (url) => {
    if (url.includes('gone-free') || url.includes('gone')) return new Response('{"error":{"type":"model_not_found"}}', { status: 404 });
    return new Response('{"error":"Free usage limit reached"}', { status: 429 });
  };
  // Route the model into the URL via the payload: endpointFor ignores model,
  // so use a fetch that inspects the body instead.
  const fetchByBody = async (url, options) => {
    const body = JSON.parse(options.body);
    return fetchImpl(body.model, options);
  };
  const runner = new ProbeRunner({ catalog, availability, gateway, cfg, fetchImpl: fetchByBody });
  const result = await runner.sweep();
  assert.equal(result.probed, 2);
  assert.equal(availability.disabled('gone-free'), true);
  assert.equal(availability.disabled('busy-free'), false);
  assert.equal(availability.get('busy-free').reason, 'rate_limited');
  // A second sweep skips models whose next_check is in the future.
  const again = await runner.sweep();
  assert.equal(again.probed, 0);
});
