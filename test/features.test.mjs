import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildContinuationBody, overlapRunes, textTail, forwardStreamResumable } from '../src/protocol/resume.mjs';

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
