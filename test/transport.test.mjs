import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import zlib from 'node:zlib';
import { normalize } from '../src/config.mjs';
import { envToRaw } from '../src/env.mjs';
import { Transport, isFreeUsageLimit, rawRequest } from '../src/transport.mjs';

function baseConfig(extra = {}) {
  return normalize({ server_keys: ['local-key-1234567890'], zen_keys: ['sk-zen-test-key'], ...extra });
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

function readRequest(socket) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end < 0) return;
      const head = buffer.subarray(0, end).toString('latin1');
      const lengthMatch = /\r\nContent-Length: (\d+)/i.exec(head);
      const length = lengthMatch ? Number(lengthMatch[1]) : 0;
      if (buffer.length < end + 4 + length) return;
      socket.removeListener('data', onData);
      resolve({ head, body: Buffer.from(buffer.subarray(end + 4, end + 4 + length)) });
    };
    socket.on('data', onData);
    socket.on('error', reject);
  });
}

test('proxies are no longer part of the configuration surface', () => {
  assert.equal(baseConfig().proxies, undefined);
  assert.throws(() => baseConfig({ proxies: ['direct'] }), /unknown field "proxies"/);
  assert.equal(envToRaw({ OPENCODE2API_PROXIES: 'socks5://127.0.0.1:1080', OPENCODE2API_ZEN_KEYS: 'sk-a' }).proxies, undefined);
});

test('isFreeUsageLimit only matches the free-tier refusal body', () => {
  assert.equal(isFreeUsageLimit(429, '{"error":{"type":"FreeUsageLimitError","message":"Free usage limit reached"}}'), true);
  assert.equal(isFreeUsageLimit(429, '{"error":{"message":"Rate limit exceeded"}}'), false);
  assert.equal(isFreeUsageLimit(500, 'Free usage limit reached'), false);
});

test('rawRequest writes a Bun-shaped request and reads a chunked response', async () => {
  const server = net.createServer(async (socket) => {
    const { head, body } = await readRequest(socket);
    server.lastRequest = { head, body };
    socket.end('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/plain\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n');
  });
  const port = await listen(server);
  try {
    const response = await rawRequest(`http://127.0.0.1:${port}/v1/test?x=1`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-opencode-session': 'ses_1',
        Authorization: 'Bearer tok',
        'User-Agent': 'opencode/1.19.3',
        Accept: '*/*',
      },
      body: '{"b":1,"a":2}',
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), 'hello world');
    const { head, body } = server.lastRequest;
    assert.equal(body.toString(), '{"b":1,"a":2}');
    const lines = head.split('\r\n');
    assert.equal(lines[0], 'POST /v1/test?x=1 HTTP/1.1');
    // Known headers keep Bun's spelling and order; unknown headers stay lowercase.
    assert.deepEqual(lines.slice(1, 4), ['Authorization: Bearer tok', 'Content-Length: 13', 'Content-Type: application/json']);
    assert.deepEqual(lines.slice(4), [
      'User-Agent: opencode/1.19.3',
      'x-opencode-session: ses_1',
      'Connection: keep-alive',
      'Accept: */*',
      'Host: 127.0.0.1:' + port,
      'Accept-Encoding: gzip, deflate, br, zstd',
    ]);
  } finally {
    server.close();
  }
});

test('rawRequest decompresses a gzip body and handles 204 without a body', async () => {
  const server = net.createServer(async (socket) => {
    await readRequest(socket);
    const payload = zlib.gzipSync(Buffer.from('{"ok":true}'));
    socket.end(Buffer.concat([
      Buffer.from(`HTTP/1.1 200 OK\r\nContent-Encoding: gzip\r\nContent-Length: ${payload.length}\r\n\r\n`),
      payload,
    ]));
  });
  const port = await listen(server);
  try {
    const response = await rawRequest(`http://127.0.0.1:${port}/x`, { method: 'GET' });
    assert.equal(await response.text(), '{"ok":true}');
  } finally {
    server.close();
  }
  const empty = net.createServer((socket) => socket.end('HTTP/1.1 204 No Content\r\n\r\n'));
  const emptyPort = await listen(empty);
  try {
    const response = await rawRequest(`http://127.0.0.1:${emptyPort}/x`, { method: 'POST', body: '{}' });
    assert.equal(response.status, 204);
    assert.equal(await response.text(), '');
  } finally {
    empty.close();
  }
});

test('rawRequest surfaces a transport failure when the upstream is unreachable', async () => {
  const dead = net.createServer();
  const port = await listen(dead);
  await new Promise((resolve) => dead.close(resolve));
  await assert.rejects(() => rawRequest(`http://127.0.0.1:${port}/x`, { method: 'GET' }), /ECONNREFUSED|connect/i);
});

test('Transport.fetch delegates to the direct raw transport', async () => {
  const server = net.createServer(async (socket) => {
    await readRequest(socket);
    socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}');
  });
  const port = await listen(server);
  try {
    const transport = new Transport({ cfg: baseConfig() });
    const response = await transport.fetch(`http://127.0.0.1:${port}/v1/models`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '{}');
  } finally {
    server.close();
  }
});
