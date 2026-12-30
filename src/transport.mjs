// Outbound upstream transport. Requests are written on the wire the way Bun's
// fetch writes them (request headers, spelling and order included) and the
// TLS ClientHello offers the exact cipher-suite list of the official client,
// because the OpenCode free tier fingerprints both and answers mismatches
// with 429 FreeUsageLimitError. No proxy layer: traffic leaves directly from
// this host.
import net from 'node:net';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';

const BUN_VERSION = '1.3.14';
const DEFAULT_ACCEPT_ENCODING = 'gzip, deflate, br, zstd';

// The cipher-suite list, in order, that the official Bun client offers: the
// three TLS 1.3 suites followed by the fourteen TLS 1.2 suites Bun keeps
// enabled. OpenSSL's default 52-suite offer is refused with 429
// FreeUsageLimitError; constraining the offer to this list gets the handshake
// accepted (names are OpenSSL names because Node's tls module takes them; the
// wire list matches the Bun offer slot for slot).
const BUN_CIPHERS = [
  'TLS_AES_128_GCM_SHA256', 'TLS_AES_256_GCM_SHA384', 'TLS_CHACHA20_POLY1305_SHA256',
  'ECDHE-ECDSA-AES128-GCM-SHA256', 'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-ECDSA-AES256-GCM-SHA384', 'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-ECDSA-CHACHA20-POLY1305', 'ECDHE-RSA-CHACHA20-POLY1305',
  'ECDHE-ECDSA-AES128-SHA', 'ECDHE-RSA-AES128-SHA',
  'ECDHE-ECDSA-AES256-SHA', 'ECDHE-RSA-AES256-SHA',
  'AES128-GCM-SHA256', 'AES256-GCM-SHA384', 'AES128-SHA', 'AES256-SHA',
].join(':');

// Order and spelling of the headers Bun's fetch writes ahead of every other
// header (mirrors upstream internal/httpx/bun.go bunCommonHeaders).
const BUN_COMMON_HEADERS = [
  'Accept', 'Accept-Charset', 'Accept-Encoding', 'Accept-Language', 'Authorization', 'Cache-Control',
  'Connection', 'Content-Encoding', 'Content-Language', 'Content-Length', 'Content-Type', 'Cookie', 'DNT',
  'Expect', 'Host', 'If-None-Match', 'Keep-Alive', 'Last-Event-Id', 'Origin', 'Pragma',
  'Proxy-Authorization', 'Range', 'Referer', 'Sec-Fetch-Mode', 'TE', 'Upgrade-Insecure-Requests',
  'User-Agent',
];

// isFreeUsageLimit reports whether an upstream 429 body is the free-tier
// egress/usage refusal rather than a transient rate limit.
export function isFreeUsageLimit(status, text) {
  return status === 429 && /free\s*usage\s*limit|FreeUsageLimitError/i.test(String(text ?? ''));
}

function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  return new DOMException('This operation was aborted', 'AbortError');
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

function connectTcp(host, port, signal) {
  return new Promise((resolve, reject) => {
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }
    const socket = net.connect({ host, port });
    let settled = false;
    const cleanup = () => {
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', fail);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(error);
    };
    const onAbort = () => fail(abortError(signal));
    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };
    socket.once('connect', onConnect);
    socket.once('error', fail);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function upgradeTls(socket, hostname, signal) {
  return new Promise((resolve, reject) => {
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }
    const options = {
      socket,
      ALPNProtocols: ['http/1.1'],
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.3',
      ciphers: BUN_CIPHERS,
    };
    if (!net.isIP(hostname)) options.servername = hostname;
    const secure = tls.connect(options);
    let settled = false;
    const cleanup = () => {
      secure.removeListener('secureConnect', onSecure);
      secure.removeListener('error', fail);
      signal?.removeEventListener('abort', onAbort);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      secure.destroy();
      reject(error);
    };
    const onAbort = () => fail(abortError(signal));
    const onSecure = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(secure);
    };
    secure.once('secureConnect', onSecure);
    secure.once('error', fail);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

// ConnReader buffers socket data so response parsing can read exact byte
// counts, lines, or whatever is currently available without losing bytes
// that arrived in the same segment.
class ConnReader {
  constructor(socket, signal) {
    this.socket = socket;
    this.signal = signal;
    this.buffer = Buffer.alloc(0);
    this.error = null;
    this.closed = false;
    this.waiters = [];
    this.onData = (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.wake();
    };
    this.onError = (error) => {
      if (!this.error) this.error = error;
      this.wake();
    };
    this.onClose = () => {
      this.closed = true;
      this.wake();
    };
    this.onAbort = () => {
      this.error = abortError(signal);
      this.wake();
    };
    socket.on('data', this.onData);
    socket.once('error', this.onError);
    socket.once('close', this.onClose);
    signal?.addEventListener('abort', this.onAbort, { once: true });
  }

  wake() {
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
  }

  async read(count) {
    while (this.buffer.length < count) {
      if (this.error) throw this.error;
      if (this.signal?.aborted) throw abortError(this.signal);
      if (this.closed) throw new Error('connection closed unexpectedly');
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    const out = Buffer.from(this.buffer.subarray(0, count));
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  // readUpTo waits for at least one byte and returns up to max; null means the
  // peer closed the connection and the buffer is empty.
  async readUpTo(max) {
    while (!this.buffer.length) {
      if (this.error) throw this.error;
      if (this.signal?.aborted) throw abortError(this.signal);
      if (this.closed) return null;
      await new Promise((resolve) => this.waiters.push(resolve));
    }
    const count = Math.min(max, this.buffer.length);
    const out = Buffer.from(this.buffer.subarray(0, count));
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  async readLine(max = 65536) {
    while (true) {
      const index = this.buffer.indexOf('\r\n');
      if (index >= 0) {
        const line = this.buffer.subarray(0, index).toString('latin1');
        this.buffer = this.buffer.subarray(index + 2);
        return line;
      }
      if (this.buffer.length > max) throw new Error('header line is too long');
      if (this.error) throw this.error;
      if (this.signal?.aborted) throw abortError(this.signal);
      if (this.closed) throw new Error('connection closed unexpectedly');
      await new Promise((resolve) => this.waiters.push(resolve));
    }
  }

  detach() {
    this.socket.removeListener('data', this.onData);
    this.socket.removeListener('error', this.onError);
    this.socket.removeListener('close', this.onClose);
    this.signal?.removeEventListener('abort', this.onAbort);
    return this.buffer;
  }
}

// buildRequestHead lays out the request exactly like Bun's fetch: the request
// line, Bun's known headers in alphabetical order, every other header
// lowercased and sorted, then Connection, default User-Agent/Accept, Host,
// default Accept-Encoding and Content-Length.
function buildRequestHead({ method, target, headers, body }) {
  const values = new Map();
  for (const [rawName, rawValue] of Object.entries(headers ?? {})) {
    if (rawValue === undefined || rawValue === null) continue;
    const name = rawName.toLowerCase();
    if (name === 'host' || name === 'connection' || name === 'content-length' || name === 'transfer-encoding') continue;
    const value = Array.isArray(rawValue) ? rawValue.join(', ') : String(rawValue);
    if (values.has(name) && name !== 'accept') values.set(name, `${values.get(name)}, ${value}`);
    else values.set(name, value);
  }
  let hasAccept = true;
  if (values.get('accept') === '*/*') {
    values.delete('accept');
    hasAccept = false;
  }
  const hasUserAgent = values.has('user-agent');
  const hasEncoding = values.has('accept-encoding');
  let wroteLength = false;
  const lines = [`${method} ${target.pathname}${target.search} HTTP/1.1`];
  for (const name of BUN_COMMON_HEADERS) {
    const lower = name.toLowerCase();
    if (lower === 'content-length' && body !== null) {
      lines.push(`${name}: ${body.length}`);
      values.delete(lower);
      wroteLength = true;
      continue;
    }
    if (lower === 'connection' || lower === 'host') continue;
    if (values.has(lower)) {
      lines.push(`${name}: ${values.get(lower)}`);
      values.delete(lower);
    }
  }
  for (const name of [...values.keys()].sort()) {
    lines.push(`${name}: ${values.get(name)}`);
  }
  lines.push('Connection: keep-alive');
  if (!hasUserAgent) lines.push(`User-Agent: Bun/${BUN_VERSION}`);
  if (!hasAccept) lines.push('Accept: */*');
  const host = target.protocol === 'https:' ? target.host.replace(/:443$/, '') : target.host.replace(/:80$/, '');
  lines.push(`Host: ${host}`);
  if (!hasEncoding) lines.push(`Accept-Encoding: ${DEFAULT_ACCEPT_ENCODING}`);
  if (body !== null && !wroteLength) lines.push(`Content-Length: ${body.length}`);
  return `${lines.join('\r\n')}\r\n\r\n`;
}

function parseResponseHead(statusLine, headerLines) {
  const match = /^HTTP\/\d(?:\.\d)?\s+(\d{3})(?:\s+(.*))?$/.exec(statusLine);
  if (!match) throw new Error(`invalid HTTP response status line: ${statusLine.slice(0, 80)}`);
  const headers = new Map();
  for (const line of headerLines) {
    const index = line.indexOf(':');
    if (index <= 0) continue;
    const name = line.slice(0, index).trim().toLowerCase();
    const value = line.slice(index + 1).trim();
    if (name === 'set-cookie') {
      if (!headers.has(name)) headers.set(name, []);
      headers.get(name).push(value);
    } else if (headers.has(name)) {
      headers.set(name, `${headers.get(name)}, ${value}`);
    } else {
      headers.set(name, value);
    }
  }
  return { status: Number(match[1]), statusText: match[2] ?? '', headers };
}

async function* bodyChunks(reader, mode, length) {
  if (mode === 'length') {
    let remaining = length;
    while (remaining > 0) {
      const chunk = await reader.readUpTo(Math.min(remaining, 65536));
      if (chunk === null) throw new Error('upstream closed the response body early');
      remaining -= chunk.length;
      yield chunk;
    }
    return;
  }
  if (mode === 'chunked') {
    while (true) {
      const line = await reader.readLine(4096);
      const size = parseInt(line.split(';')[0].trim(), 16);
      if (!Number.isFinite(size) || size < 0) throw new Error('invalid chunked transfer encoding');
      if (size === 0) {
        while (true) {
          const trailer = await reader.readLine(65536);
          if (!trailer) break;
        }
        return;
      }
      let remaining = size;
      while (remaining > 0) {
        const chunk = await reader.readUpTo(Math.min(remaining, 65536));
        if (chunk === null) throw new Error('upstream closed the chunked response early');
        remaining -= chunk.length;
        yield chunk;
      }
      const crlf = await reader.read(2);
      if (crlf[0] !== 0x0d || crlf[1] !== 0x0a) throw new Error('invalid chunked transfer terminator');
    }
  }
  while (true) {
    const chunk = await reader.readUpTo(65536);
    if (chunk === null) return;
    yield chunk;
  }
}

function decoderFor(encoding) {
  switch (encoding) {
    case 'gzip':
    case 'x-gzip':
      return zlib.createGunzip();
    case 'deflate':
      return zlib.createInflate();
    case 'br':
      return zlib.createBrotliDecompress();
    case 'zstd':
      return typeof zlib.createZstdDecompress === 'function' ? zlib.createZstdDecompress() : null;
    default:
      return null;
  }
}

// rawRequest connects directly to the target, writes a Bun-shaped HTTP
// request and returns a standard Response with a streaming, decompressed body.
export async function rawRequest(urlString, init = {}) {
  const signal = init.signal;
  throwIfAborted(signal);
  const target = new URL(urlString);
  const targetPort = target.port ? Number(target.port) : target.protocol === 'https:' ? 443 : 80;
  const httpsTarget = target.protocol === 'https:';
  const method = (init.method ?? 'GET').toUpperCase();
  const headers = { ...(init.headers ?? {}) };
  let body = init.body;
  if (body !== undefined && body !== null && !Buffer.isBuffer(body)) {
    if (body instanceof Uint8Array) body = Buffer.from(body);
    else body = Buffer.from(String(body), 'utf8');
  }
  if (body === undefined) body = null;

  let socket = await connectTcp(target.hostname, targetPort, signal);
  try {
    if (httpsTarget) socket = await upgradeTls(socket, target.hostname, signal);
  } catch (error) {
    socket.destroy();
    throw error;
  }

  const onAbort = () => socket.destroy(abortError(signal));
  signal?.addEventListener('abort', onAbort, { once: true });
  const cleanup = () => signal?.removeEventListener('abort', onAbort);

  try {
    const head = buildRequestHead({ method, target, headers, body });
    socket.write(head);
    if (body !== null && body.length) socket.write(body);
    const reader = new ConnReader(socket, signal);
    let responseHead;
    while (true) {
      const statusLine = await reader.readLine();
      const headerLines = [];
      while (true) {
        const line = await reader.readLine();
        if (!line) break;
        headerLines.push(line);
      }
      responseHead = parseResponseHead(statusLine, headerLines);
      if (responseHead.status >= 100 && responseHead.status < 200 && responseHead.status !== 101) continue;
      break;
    }
    const { status, statusText, headers: responseHeaders } = responseHead;
    const responseHeaderObject = new Headers();
    for (const [name, value] of responseHeaders) {
      if (Array.isArray(value)) for (const item of value) responseHeaderObject.append(name, item);
      else responseHeaderObject.append(name, value);
    }
    const noBody = method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
    if (noBody) {
      cleanup();
      reader.detach();
      socket.end();
      return new Response(null, { status, statusText, headers: responseHeaderObject });
    }
    const transferEncoding = (responseHeaders.get('transfer-encoding') ?? '').toLowerCase();
    let mode = 'close';
    let length = 0;
    if (transferEncoding.includes('chunked')) mode = 'chunked';
    else if (responseHeaders.has('content-length')) {
      mode = 'length';
      length = Number(responseHeaders.get('content-length'));
      if (!Number.isFinite(length) || length < 0) mode = 'close';
    }
    const encoding = (responseHeaders.get('content-encoding') ?? '').trim().toLowerCase();
    const nodeBody = Readable.from(bodyChunks(reader, mode, length));
    const decoder = encoding ? decoderFor(encoding) : null;
    const decoded = decoder ? nodeBody.pipe(decoder) : nodeBody;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      socket.end();
    };
    decoded.once('end', finish);
    decoded.once('error', () => socket.destroy());
    socket.once('close', () => {
      if (!finished) {
        finished = true;
        cleanup();
      }
    });
    const webBody = Readable.toWeb(decoded);
    return new Response(webBody, { status, statusText, headers: responseHeaderObject });
  } catch (error) {
    cleanup();
    socket.destroy();
    throw error;
  }
}

// Transport is the single entry point used by the gateway and model discovery.
export class Transport {
  fetch(url, init) {
    return rawRequest(url, init);
  }
}
