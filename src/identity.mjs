// Derivation of the upstream identity headers. The free tier validates the
// session id layout (ses_ + 12 hex + 14 base62) and derives a risk window
// from its embedded descending timestamp, so every derived session is encoded
// into that exact shape with a plausible recent date. Official client-minted
// sessions are preserved verbatim for prompt-cache affinity.
import { createHash } from 'node:crypto';
import { asArray, asObject, asString, firstString, randomBase62 } from './util.mjs';

const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const CANONICAL_SESSION = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const DESCENDING_TIME = /^[0-9a-f]{9}f[c-f][0-9a-f]$/;
const MESSAGE_ID = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const CLAUDE_SESSION = /_session_([0-9A-Fa-f-]{36})$/;
const TIMESTAMP_WINDOW_MS = 30 * 24 * 3600 * 1000;
const MESSAGE_TTL_MS = 6 * 3600 * 1000;
const MESSAGE_STORE_LIMIT = 8192;

const bootNonce = Buffer.from(crypto.getRandomValues(new Uint8Array(16)));

function base62Fixed(bytes, width) {
  let value = BigInt(`0x${Buffer.from(bytes).toString('hex')}` || '0');
  const base = 62n;
  let out = '';
  for (let i = 0; i < width; i++) {
    out = BASE62[Number(value % base)] + out;
    value /= base;
  }
  return out;
}

export function randomId(prefix, bytes) {
  return `${prefix}_${Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString('hex')}`;
}

export function randomProjectId() {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(20))).toString('hex');
}

let ascendingClock = { last: 0, counter: 0 };

export function ascendingId(prefix, now = Date.now()) {
  if (now !== ascendingClock.last) ascendingClock = { last: now, counter: 0 };
  ascendingClock.counter++;
  const value = (BigInt(now) << 12n) | BigInt(ascendingClock.counter);
  const timePart = value.toString(16).padStart(12, '0').slice(-12);
  return `${prefix}_${timePart}${randomBase62(14)}`;
}

function isOfficialSession(signal) {
  return CANONICAL_SESSION.test(signal) && DESCENDING_TIME.test(signal.slice(4, 16));
}

function descendingTimePart(now, hash) {
  const window = BigInt(TIMESTAMP_WINDOW_MS);
  const offset = ((BigInt(hash[0]) << 24n) | (BigInt(hash[1]) << 16n) | (BigInt(hash[2]) << 8n) | BigInt(hash[3])) % window;
  const midnight = Math.floor(now / 86400000) * 86400000;
  const base = BigInt(midnight) - offset;
  const current = (base << 12n) | 1n;
  const inverted = ~current & 0xffffffffffffn;
  return inverted.toString(16).padStart(12, '0');
}

export function canonicalSessionId(signal) {
  if (isOfficialSession(signal)) return signal;
  const sum = createHash('sha256').update('ses\0').update(bootNonce).update(Buffer.from([0])).update(signal).digest();
  return `ses_${descendingTimePart(Date.now(), sum)}${base62Fixed(sum.subarray(6, 16), 14)}`;
}

function scopedSessionId(scope, signal) {
  if (isOfficialSession(signal)) return signal;
  return canonicalSessionId(scope ? `${scope}\0${signal}` : signal);
}

function claudeCodeSessionId(userId) {
  if (!userId) return '';
  const match = CLAUDE_SESSION.exec(userId);
  if (match) return match[1];
  try {
    const parsed = JSON.parse(userId);
    return asString(parsed?.session_id);
  } catch {
    return '';
  }
}

function carriesToolResult(content) {
  return asArray(content).some((block) => asString(asObject(block).type) === 'tool_result');
}

function firstUserTurn(body, prelude) {
  const input = body.input;
  if (typeof input === 'string' && input) return input;
  for (const field of ['messages', 'input']) {
    for (const raw of asArray(body[field])) {
      const item = asObject(raw);
      const role = asString(item.role);
      if (role === 'system' || role === 'developer') {
        prelude.push(item.content);
      } else if (role === 'user' && item.content !== undefined && item.content !== null) {
        return item.content;
      }
    }
  }
  return undefined;
}

function conversationSeed(body) {
  const prelude = [];
  for (const field of ['system', 'instructions']) {
    if (body[field] !== undefined && body[field] !== null) prelude.push(body[field]);
  }
  const first = firstUserTurn(body, prelude);
  if (first === undefined) return '';
  try {
    return JSON.stringify([...prelude, first]);
  } catch {
    return '';
  }
}

const userMessages = { turns: new Map(), latest: new Map() };

function userTurn(body) {
  const input = body.input;
  if (typeof input === 'string' && input) return turnFingerprint(1, input);
  let count = 0;
  let last;
  for (const field of ['messages', 'input']) {
    for (const raw of asArray(body[field])) {
      const item = asObject(raw);
      if (asString(item.role) !== 'user' || carriesToolResult(item.content)) continue;
      count++;
      last = item.content;
    }
  }
  if (!count) return '';
  return turnFingerprint(count, last);
}

function turnFingerprint(count, content) {
  const sum = createHash('sha256').update(JSON.stringify(content)).digest('hex');
  return `${count}:${sum.slice(0, 16)}`;
}

function pruneMessages(now) {
  for (const store of [userMessages.turns, userMessages.latest]) {
    for (const [key, entry] of store) {
      if (now - entry.seen > MESSAGE_TTL_MS) store.delete(key);
    }
    for (const key of store.keys()) {
      if (store.size <= (MESSAGE_STORE_LIMIT * 3) / 4) break;
      store.delete(key);
    }
  }
}

export function userMessageId(headers, body, session, now = Date.now()) {
  const header = asString(headers['x-opencode-request']);
  if (MESSAGE_ID.test(header)) return header;
  const turn = userTurn(body);
  const key = `${session}\0${turn}`;
  let entry = turn ? userMessages.turns.get(key) : userMessages.latest.get(session);
  if (!entry || now - entry.seen > MESSAGE_TTL_MS) entry = { id: ascendingId('msg', now), seen: now };
  entry.seen = now;
  if (turn) userMessages.turns.set(key, entry);
  userMessages.latest.set(session, entry);
  if (userMessages.turns.size > MESSAGE_STORE_LIMIT || userMessages.latest.size > MESSAGE_STORE_LIMIT) pruneMessages(now);
  return entry.id;
}

// deriveRequestIds mirrors identity.DeriveRequestIDs: scope is the caller's
// server key fingerprint so two callers never share an upstream session.
export function deriveRequestIds(headers, body, scope) {
  let signal = firstString(
    headers['x-opencode-session'],
    headers['x-opencode-session-id'],
    headers['x-session-affinity'],
    headers['x-session-id'],
    headers['session_id'],
    headers['conversation-id'],
    headers['conversation_id'],
    asString(body.conversation_id),
    asString(asObject(body.metadata).session_id),
    claudeCodeSessionId(asString(asObject(body.metadata).user_id)),
  );
  if (!signal) signal = conversationSeed(body);
  if (!signal) signal = asString(body.previous_response_id);
  if (!signal || signal === '{}') signal = randomId('fallback', 16);
  const session = scopedSessionId(scope, signal);
  let childSession = asString(headers['x-opencode-session-id']);
  if (childSession) childSession = scopedSessionId(scope, childSession);
  let projectSignal = firstString(headers['x-opencode-project'], asString(asObject(body.metadata).project_id));
  if (!projectSignal) projectSignal = randomProjectId();
  let parentSession = firstString(headers['x-parent-session-id'], asString(asObject(body.metadata).parent_session_id));
  if (parentSession) parentSession = scopedSessionId(scope, parentSession);
  return {
    session,
    childSession,
    request: randomId('req', 16),
    message: userMessageId(headers, body, session),
    project: projectSignal,
    parentSession,
  };
}

// projectIdFor renders the project id per lane: the v2 lane requires a bare
// 40-hex value, the v1 lane passes a client's prj_ id through.
export function projectIdFor(project) {
  if (/^[0-9a-f]{40}$/.test(project)) return project;
  if (project.startsWith('prj_')) return project;
  return createHash('sha256').update(project).digest('hex').slice(0, 40);
}
