import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CHAT, RESPONSES, ANTHROPIC } from '../src/protocol/bridge.mjs';
import { convertRequest, applyForcedEffort } from '../src/protocol/request.mjs';
import { convertResponse } from '../src/protocol/response.mjs';
import { StreamParser, StreamEncoder, collapseStream, transcodeStream, forwardStream } from '../src/protocol/stream.mjs';

const chatRequest = {
  model: 'm',
  messages: [
    { role: 'system', content: 'be brief' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_time', arguments: '{"tz":"utc"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '12:00' },
    { role: 'user', content: 'thanks' },
  ],
  tools: [{ type: 'function', function: { name: 'get_time', description: 'd', parameters: { type: 'object', properties: { tz: { type: 'string' } } } } }],
  tool_choice: 'auto',
  reasoning_effort: 'high',
  stream: false,
};

function streamOf(frames) {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const frame of frames) controller.enqueue(encoder.encode(frame));
      controller.close();
    },
  });
}

test('chat -> anthropic request encodes tool history and thinking', () => {
  const out = convertRequest(CHAT, ANTHROPIC, chatRequest);
  assert.equal(out.thinking.budget_tokens, 8192);
  assert.equal(out.output_config.effort, 'high');
  assert.equal(out.system[0].text, 'be brief');
  assert.equal(out.messages.length, 3);
  assert.equal(out.messages[1].role, 'assistant');
  const types = out.messages[1].content.map((item) => item.type);
  assert.deepEqual(types, ['text', 'tool_use']);
  const toolUse = out.messages[1].content.find((item) => item.type === 'tool_use');
  assert.equal(toolUse.name, 'get_time');
  assert.deepEqual(toolUse.input, { tz: 'utc' });
  assert.equal(out.messages[2].content[0].type, 'tool_result');
  assert.equal(out.messages[2].content[0].tool_use_id, 'c1');
  assert.equal(out.tools[0].input_schema.properties.tz.type, 'string');
  assert.equal(out.tool_choice.type, 'auto');
});

test('chat -> anthropic -> chat round trip keeps tool pairing', () => {
  const anthropic = convertRequest(CHAT, ANTHROPIC, chatRequest);
  const back = convertRequest(ANTHROPIC, CHAT, anthropic);
  const roles = back.messages.map((m) => m.role);
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'tool', 'user']);
  assert.equal(back.messages[2].tool_calls[0].function.name, 'get_time');
  assert.equal(back.messages[2].tool_calls[0].function.arguments, '{"tz":"utc"}');
  assert.equal(back.messages[3].tool_call_id, 'c1');
  assert.equal(back.reasoning_effort, 'high');
});

test('chat -> responses -> chat round trip', () => {
  const responses = convertRequest(CHAT, RESPONSES, chatRequest);
  assert.equal(responses.instructions, 'be brief');
  assert.equal(responses.reasoning.effort, 'high');
  const types = responses.input.map((item) => item.type);
  assert.deepEqual(types, ['message', 'message', 'function_call', 'function_call_output', 'message']);
  assert.equal(responses.input[2].call_id, 'c1');
  assert.equal(responses.input[3].output, '12:00');
  const back = convertRequest(RESPONSES, CHAT, responses);
  assert.equal(back.messages[2].tool_calls[0].id, 'c1');
});

test('responses tool output images become user attachments in chat', () => {
  const responses = {
    model: 'm',
    input: [
      { type: 'function_call', call_id: 'c1', name: 'shot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: 'done' }, { type: 'input_image', image_url: 'data:image/png;base64,AAA' }] },
    ],
  };
  const chat = convertRequest(RESPONSES, CHAT, responses);
  assert.equal(chat.messages[0].role, 'assistant');
  assert.equal(chat.messages[1].role, 'tool');
  assert.equal(chat.messages[1].content, 'done');
  assert.equal(chat.messages[2].role, 'user');
  assert.equal(chat.messages[2].content[0].type, 'image_url');
});

test('unpaired tool results are rejected when converting to chat', () => {
  const anthropic = { messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: 'y' }] }] };
  assert.throws(() => convertRequest(ANTHROPIC, CHAT, anthropic), /no pending tool call/);
});

test('forced effort does not override an explicit client level', () => {
  const body = { reasoning_effort: 'low' };
  applyForcedEffort(CHAT, body, 'max');
  assert.equal(body.reasoning_effort, 'low');
  const anthropic = { max_tokens: 1000 };
  applyForcedEffort(ANTHROPIC, anthropic, 'max');
  assert.equal(anthropic.thinking.budget_tokens, 32768);
  assert.ok(anthropic.max_tokens > 32768);
});

test('chat response -> anthropic and responses', () => {
  const chatResponse = JSON.stringify({
    id: 'chatcmpl_1', object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content: 'hi', reasoning_content: 'thinking' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
  });
  const anthropic = JSON.parse(convertResponse(CHAT, ANTHROPIC, chatResponse));
  assert.equal(anthropic.content[0].type, 'thinking');
  assert.equal(anthropic.content[1].text, 'hi');
  assert.equal(anthropic.stop_reason, 'end_turn');
  const responses = JSON.parse(convertResponse(CHAT, RESPONSES, chatResponse));
  assert.equal(responses.output[0].type, 'reasoning');
  assert.equal(responses.output[1].content[0].text, 'hi');
  assert.equal(responses.usage.input_tokens, 3);
});

test('chat stream transcodes to anthropic and responses', async () => {
  const frames = [
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{"reasoning_content":"think"}}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"get_time","arguments":"{\\"tz\\":\\"utc\\"}"}}]}}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
    'data: {"id":"chatcmpl_1","model":"m","choices":[],"usage":{"prompt_tokens":3,"completion_tokens":4,"total_tokens":7}}\n\n',
    'data: [DONE]\n\n',
  ];
  let out = '';
  const result = await transcodeStream(streamOf(frames), CHAT, ANTHROPIC, 'm', (frame) => { out += frame; });
  assert.equal(result.error, null);
  assert.equal(result.usage.input, 3);
  assert.ok(out.includes('event: message_start'));
  assert.ok(out.includes('"type":"thinking_delta","thinking":"think"'));
  assert.ok(out.includes('"type":"text_delta","text":"Hel"'));
  assert.ok(out.includes('"type":"tool_use","id":"c1","name":"get_time"'));
  assert.ok(out.includes('"partial_json":"{\\"tz\\":\\"utc\\"}"'));
  assert.ok(out.includes('"stop_reason":"tool_use"'));
  assert.ok(out.includes('event: message_stop'));

  let responsesOut = '';
  await transcodeStream(streamOf(frames), CHAT, RESPONSES, 'm', (frame) => { responsesOut += frame; });
  assert.ok(responsesOut.includes('event: response.created'));
  assert.ok(responsesOut.includes('event: response.output_text.delta'));
  assert.ok(responsesOut.includes('event: response.function_call_arguments.delta'));
  assert.ok(responsesOut.includes('event: response.completed'));
  assert.ok(responsesOut.includes('"status":"completed"'));
});

test('anthropic stream transcodes to chat and collapses', async () => {
  const frames = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","model":"m","usage":{"input_tokens":2,"output_tokens":0}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ];
  let out = '';
  const result = await transcodeStream(streamOf(frames), ANTHROPIC, CHAT, 'm', (frame) => { out += frame; });
  assert.equal(result.error, null);
  assert.ok(out.includes('"content":"Hi"'));
  assert.ok(out.includes('"finish_reason":"stop"'));
  assert.ok(out.includes('"prompt_tokens":2'));
  assert.ok(out.includes('data: [DONE]'));

  const collapsed = JSON.parse(await collapseStream(streamOf(frames), ANTHROPIC, 'm'));
  assert.equal(collapsed.content[0].text, 'Hi');
  assert.equal(collapsed.stop_reason, 'end_turn');
  assert.equal(collapsed.usage.input_tokens, 2);
});

test('responses stream transcodes to chat', async () => {
  const frames = [
    'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"m"}}\n\n',
    'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Yo","output_index":0}\n\n',
    'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed","output":[{"type":"message"}],"usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}}\n\n',
  ];
  let out = '';
  const result = await transcodeStream(streamOf(frames), RESPONSES, CHAT, 'm', (frame) => { out += frame; });
  assert.equal(result.error, null);
  assert.ok(out.includes('"content":"Yo"'));
  assert.ok(out.includes('data: [DONE]'));
});

test('forwardStream relays frames and reports usage', async () => {
  const frames = ['data: {"id":"x","choices":[{"delta":{"content":"a"}}]}\n\n', 'data: {"id":"x","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n', 'data: [DONE]\n\n'];
  let out = '';
  const result = await forwardStream(streamOf(frames), CHAT, (frame) => { out += frame; });
  assert.equal(result.error, null);
  assert.equal(result.usage.total, 2);
  assert.ok(out.endsWith('data: [DONE]\n\n'));
});

test('upstream error frames stop the stream with a failure', async () => {
  const frames = ['data: {"error":{"message":"boom","type":"server_error"}}\n\n'];
  let out = '';
  const result = await transcodeStream(streamOf(frames), CHAT, ANTHROPIC, 'm', (frame) => { out += frame; });
  assert.ok(result.error);
  assert.ok(out.includes('event: error'));
  assert.ok(out.includes('"message":"upstream stream failed"'));
});
