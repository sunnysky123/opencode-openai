import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { normalize, keyFingerprint } from '../src/config.mjs';
import { Telemetry } from '../src/telemetry.mjs';
import { ModelCatalog } from '../src/models.mjs';
import { Gateway } from '../src/gateway/gateway.mjs';
import { decodeLaneEntries } from '../src/models.mjs';

function laneEntries(...specs) {
  return specs.map(([id, protocol]) => ({
    id,
    name: id,
    recommended_api: { chat: 'chat-completions', responses: 'responses', anthropic: 'messages', systemone: 'systemone' }[protocol] ?? 'chat-completions',
    cost: { text: { input: { price: id.includes('free') ? 0 : 1 }, output: { price: id.includes('free') ? 0 : 2 } } },
    limit: { context: 100000, output: 8000 },
    capabilities: { reasoning: { supported: true }, tools: { supported: true } },
  }));
}

function baseConfig(extra = {}) {
  return normalize({
    listen: '127.0.0.1:0',
    server_keys: ['local-key'],
    zen_keys: ['sk-zen-test'],
    ...extra,
  });
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

function sse(res, frames) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  for (const frame of frames) res.write(frame);
  res.end();
}

function readSseBody(response) {
  return response.text();
}

async function setupGateway(t, upstreamHandler, extraConfig = {}, { populate = true } = {}) {
  const { server, url } = await startServer(upstreamHandler);
  const cfg = baseConfig({ upstream: { zen: url }, ...extraConfig });
  const telemetry = new Telemetry({ level: 'error' });
  const catalog = new ModelCatalog({ overrides: {}, logger: telemetry });
  if (populate) {
    catalog.replace({
      zen: decodeLaneEntries(laneEntries(['model-a-free', 'chat'], ['model-b-free', 'anthropic'])),
      go: null,
    });
  }
  const gateway = new Gateway({ cfg, catalog, telemetry, fetchImpl: fetch });
  const api = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://x').pathname;
    if (pathname === '/v1/models') return gateway.handleModels(req, res);
    if (pathname === '/v1/chat/completions') return gateway.handleInference(req, res, 'chat');
    if (pathname === '/v1/responses') return gateway.handleInference(req, res, 'responses');
    if (pathname === '/v1/messages') return gateway.handleInference(req, res, 'anthropic');
    if (pathname === '/healthz') return gateway.handleHealth(res);
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  const apiBase = `http://127.0.0.1:${api.address().port}`;
  t.after(async () => {
    api.close();
    server.close();
  });
  return { apiBase, gateway, catalog, cfg };
}

function call(apiBase, pathname, body, headers = {}) {
  return fetch(`${apiBase}${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-key', ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
}

test('gateway rejects requests without a valid local key', async (t) => {
  const { apiBase } = await setupGateway(t, (req, res) => res.end());
  const response = await fetch(`${apiBase}/v1/models`);
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.error.type, 'authentication_error');
});

test('gateway lists routable models with aliases', async (t) => {
  const { apiBase, catalog } = await setupGateway(t, (req, res) => res.end());
  catalog.replace({ zen: decodeLaneEntries(laneEntries(['model-a-free', 'chat'], ['model-b-free', 'anthropic'], ['model-c-free', 'responses'])), go: null });
  catalog.setAliases({ 'my-alias': 'model-b-free' }, false);
  const response = await call(apiBase, '/v1/models');
  const list = await response.json();
  const ids = list.data.map((item) => item.id).sort();
  assert.deepEqual(ids, ['model-a-free', 'model-b-free', 'model-c-free', 'my-alias']);
});

test('chat client to anthropic upstream converts request and response', async (t) => {
  let received;
  const { apiBase } = await setupGateway(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = { url: req.url, headers: req.headers, body: JSON.parse(body) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'msg_up1', type: 'message', role: 'assistant', model: 'model-b-free', content: [{ type: 'text', text: 'Hello from anthropic' }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 2 } }));
    });
  });
  const response = await call(apiBase, '/v1/chat/completions', { model: 'model-b-free', messages: [{ role: 'user', content: 'hi' }] });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.choices[0].message.content, 'Hello from anthropic');
  assert.equal(body.choices[0].finish_reason, 'stop');
  assert.equal(body.usage.prompt_tokens, 5);
  assert.ok(received.url.endsWith('/v1/messages?beta=true'), received.url);
  assert.equal(received.headers['x-api-key'], 'sk-zen-test');
  assert.equal(received.body.messages[0].content[0].text, 'hi');
  assert.equal(received.body.model, 'model-b-free');
});

test('chat client streaming from anthropic upstream transcodes SSE', async (t) => {
  const { apiBase } = await setupGateway(t, (req, res) => {
    sse(res, [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s1","model":"model-b-free","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"streamed"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ]);
  });
  const response = await call(apiBase, '/v1/chat/completions', { model: 'model-b-free', messages: [{ role: 'user', content: 'hi' }], stream: true });
  assert.equal(response.status, 200);
  assert.ok(response.headers.get('content-type').includes('text/event-stream'));
  const text = await readSseBody(response);
  assert.ok(text.includes('"content":"streamed"'));
  assert.ok(text.includes('"finish_reason":"stop"'));
  assert.ok(text.includes('data: [DONE]'));
});

test('free model on the zen lane is shaped and collapses to JSON', async (t) => {
  let received;
  const { apiBase } = await setupGateway(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = { headers: req.headers, body: JSON.parse(body), url: req.url };
      sse(res, [
        'data: {"id":"chatcmpl_x","model":"model-a-free","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
        'data: {"id":"chatcmpl_x","model":"model-a-free","choices":[{"index":0,"delta":{"content":"free reply"}}]}\n\n',
        'data: {"id":"chatcmpl_x","model":"model-a-free","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
        'data: {"id":"chatcmpl_x","model":"model-a-free","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });
  });
  const response = await call(apiBase, '/v1/chat/completions', { model: 'model-a-free', messages: [{ role: 'user', content: 'hi' }] });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.choices[0].message.content, 'free reply');
  assert.equal(body.model, 'model-a-free');
  assert.equal(received.headers.authorization, 'Bearer sk-zen-test');
  assert.equal(received.headers['x-opencode-client'], 'cli');
  assert.ok(received.headers['user-agent'].startsWith('opencode/'));
  // Free models require agent shape even on the key lane: forced streaming,
  // official CLI prompt and the official tool set (v2 names on a v2 origin).
  assert.equal(received.body.stream, true);
  assert.ok(received.body.messages[0].content.startsWith('You are opencode, an interactive CLI tool'));
  assert.ok(received.body.tools.some((tool) => tool.function.name === 'read'));
});

test('paid models are routable with a zen key and pass through unshaped', async (t) => {
  let received;
  const { apiBase, catalog } = await setupGateway(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: 'chatcmpl_2', object: 'chat.completion', created: 1, model: 'paid-model', choices: [{ index: 0, message: { role: 'assistant', content: 'paid reply' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
  }, {}, { populate: false });
  catalog.replace({ zen: decodeLaneEntries(laneEntries(['paid-model', 'chat'])), go: null });
  const listed = await call(apiBase, '/v1/models');
  assert.ok((await listed.json()).data.some((m) => m.id === 'paid-model'));
  const response = await call(apiBase, '/v1/chat/completions', { model: 'paid-model', messages: [{ role: 'user', content: 'hi' }] });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.choices[0].message.content, 'paid reply');
  assert.equal(received.model, 'paid-model');
  // Paid models keep their original bodies: no forced stream or CLI prompt.
  assert.equal(received.stream, undefined);
  assert.deepEqual(received.messages, [{ role: 'user', content: 'hi' }]);
  assert.equal(received.tools, undefined);
});

test('free model tools are renamed to wire names and restored in the reply', async (t) => {
  let received;
  const { apiBase } = await setupGateway(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received = JSON.parse(body);
      const clientTool = received.tools.find((tool) => tool.function.name.startsWith('mcp_'));
      sse(res, [
        `data: {"id":"c","model":"model-a-free","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n`,
        `data: {"id":"c","model":"model-a-free","choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"${clientTool.function.name}","arguments":"{\\"city\\":\\"Paris\\"}"}}]}}]}\n\n`,
        'data: {"id":"c","model":"model-a-free","choices":[{"index":0,"delta":{},"finish_reason":"tool_calls"}]}\n\n',
        'data: {"id":"c","model":"model-a-free","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n',
        'data: [DONE]\n\n',
      ]);
    });
  });
  const response = await call(apiBase, '/v1/chat/completions', {
    model: 'model-a-free',
    messages: [{ role: 'user', content: 'weather?' }],
    tools: [{ type: 'function', function: { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }],
  });
  const body = await response.json();
  const call_ = body.choices[0].message.tool_calls[0];
  assert.equal(call_.function.name, 'get_weather');
  assert.equal(call_.function.arguments, '{"city":"Paris"}');
  assert.equal(body.choices[0].finish_reason, 'tool_calls');
  assert.ok(!received.tools.some((tool) => tool.function.name === 'get_weather'));
});

test('anthropic client to responses upstream converts both directions', async (t) => {
  const { apiBase, catalog } = await setupGateway(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (!Array.isArray(parsed.input)) {
        res.end(JSON.stringify({ error: { message: `unexpected body shape: ${Object.keys(parsed).join(',')}` } }));
        return;
      }
      res.end(JSON.stringify({ id: 'resp_9', object: 'response', created_at: 1, status: 'completed', model: 'model-c-free', output: [{ id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: 'responses says hi', annotations: [] }] }], usage: { input_tokens: 2, output_tokens: 3, total_tokens: 5 } }));
    });
  });
  catalog.replace({ zen: decodeLaneEntries(laneEntries(['model-c-free', 'responses'])), go: null });
  const response = await call(apiBase, '/v1/messages', { model: 'model-c-free', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.type, 'message');
  assert.equal(body.content[0].text, 'responses says hi');
  assert.equal(body.stop_reason, 'end_turn');
  assert.equal(body.usage.input_tokens, 2);
});

test('unknown model returns 404 and unsupported model returns 410', async (t) => {
  const { apiBase, catalog } = await setupGateway(t, (req, res) => res.end(), {}, { populate: false });
  catalog.replace({ zen: decodeLaneEntries([]), go: decodeLaneEntries([]), capabilities: { protocols: { zen: new Map([['retired-model', 'chat']]), go: new Map() }, unsupported: { zen: new Set(), go: new Set() }, metadata: { zen: new Map(), go: new Map() }, deprecated: { zen: new Set(), go: new Set() } } });
  const missing = await call(apiBase, '/v1/chat/completions', { model: 'never-existed', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(missing.status, 404);
  const gone = await call(apiBase, '/v1/chat/completions', { model: 'retired-model', messages: [{ role: 'user', content: 'x' }] });
  assert.equal(gone.status, 410);
});

test('upstream 429 fails over to the next zen key and cools the failed one', async (t) => {
  const calls = [];
  const { apiBase, gateway } = await setupGateway(t, (req, res) => {
    calls.push(req.headers.authorization);
    if (req.headers.authorization === 'Bearer sk-bad') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Rate limit reached.' } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ id: 'c', object: 'chat.completion', created: 1, model: 'model-a-free', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  }, { zen_keys: ['sk-bad', 'sk-good'] });
  const response = await call(apiBase, '/v1/chat/completions', { model: 'model-a-free', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ['Bearer sk-bad', 'Bearer sk-good']);
  assert.ok(gateway.zenCooldowns.get(keyFingerprint('sk-bad')) > Date.now());
  // The cooled key is skipped on the next request.
  const again = await call(apiBase, '/v1/chat/completions', { model: 'model-a-free', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(again.status, 200);
  assert.deepEqual(calls.slice(2), ['Bearer sk-good']);
});

test('all keys rate-limited surfaces 429 without blocking later requests', async (t) => {
  const calls = [];
  const { apiBase } = await setupGateway(t, (req, res) => {
    calls.push(req.headers.authorization);
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'Rate limit reached.' } }));
  });
  const response = await call(apiBase, '/v1/chat/completions', { model: 'model-a-free', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(response.status, 429);
  const body = await response.json();
  assert.equal(body.error.type, 'rate_limit_error');
  // A single key in cooldown is still attempted: no instance-wide breaker.
  const second = await call(apiBase, '/v1/chat/completions', { model: 'model-a-free', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(second.status, 429);
  assert.equal(calls.length, 2);
});

test('health reports catalog status without a key', async (t) => {
  const { apiBase, catalog } = await setupGateway(t, (req, res) => res.end());
  catalog.replace({ zen: decodeLaneEntries(laneEntries(['a', 'chat'])), go: decodeLaneEntries([]) });
  const response = await fetch(`${apiBase}/healthz`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.status, 'ok');
  assert.equal(body.models.zen, 1);
  assert.equal(body.credentials.zen_keys, 1);
});
