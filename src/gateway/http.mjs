// HTTP helpers on top of node:http: JSON body reading with a size cap, JSON
// responses, protocol-specific error envelopes, and SSE response setup.
import { ANTHROPIC } from '../protocol/bridge.mjs';

export const MAX_BODY_BYTES = 32 << 20;
export const MAX_UPSTREAM_BYTES = 64 << 20;

export class HttpError extends Error {
  constructor(status, message, type = 'invalid_request_error', param) {
    super(message);
    this.status = status;
    this.type = type;
    this.param = param;
  }
}

export function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return;
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), ...headers });
  res.end(data);
}

// sendError writes the error envelope the protocol's clients expect.
export function sendError(res, protocol, status, message, type = 'invalid_request_error', requestId = '', param) {
  const headers = requestId ? { 'x-request-id': requestId } : {};
  if (protocol === ANTHROPIC) {
    sendJson(res, status, { type: 'error', error: { type, message } }, headers);
    return;
  }
  sendJson(res, status, { error: { message, type, param: param ?? null, code: null } }, headers);
}

export function sendErrorFrom(res, protocol, error, requestId = '') {
  if (error instanceof HttpError) {
    sendError(res, protocol, error.status, error.message, error.type, requestId, error.param);
    return;
  }
  const status = typeof error.status === 'number' ? error.status : 502;
  const type = error.type ?? 'upstream_error';
  sendError(res, protocol, status, error.message || 'upstream error', type, requestId);
}

// readBody reads a request body fully, enforcing the size cap.
export function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'request body is too large or unreadable'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', (error) => reject(new HttpError(400, `request body is too large or unreadable: ${error.message}`)));
  });
}

export async function readJsonBody(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw.length) throw new HttpError(400, 'request body must be a JSON object');
  let parsed;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'request body is too large or unreadable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new HttpError(400, 'request body must be a JSON object');
  return parsed;
}

// openSSE prepares a response for an SSE stream and returns a writer.
export function openSSE(res, requestId = '') {
  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };
  if (requestId) headers['x-request-id'] = requestId;
  res.writeHead(200, headers);
  res.flushHeaders?.();
  return {
    write(frame) {
      return res.write(frame);
    },
    end() {
      res.end();
    },
    get writable() {
      return !res.writableEnded && !res.destroyed;
    },
  };
}
