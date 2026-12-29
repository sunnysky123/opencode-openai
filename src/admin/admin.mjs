// Admin WebUI listener. Serves the static console and the read-only
// management JSON API: login authenticates with an enabled
// OPENCODE2API_SERVER_KEYS value (no separate username/password), then a
// session cookie + CSRF token guard the remaining endpoints.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { asObject, asString } from '../util.mjs';
import { sendJson } from '../gateway/http.mjs';
import { serialize, serverKeyEnabled, keyFingerprint, ConfigError } from '../config.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WEBUI_ROOT = path.resolve(here, '..', '..', 'webui');
const COOKIE = 'opencode2api_session';
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json' };
const VERSION = process.env.OPENCODE2API_VERSION ?? 'dev';

export function maskValue(value) {
  if (typeof value !== 'string' || !value) return '';
  if (value.length <= 8) return '••••';
  return `${value.slice(0, 4)}…${value.slice(-2)}`;
}

function secretView(value) {
  return { id: keyFingerprint(value), value: maskValue(value) };
}

// serverKeyLogin matches the presented key against the enabled server keys in
// constant time per candidate, returning the key's fingerprint on success.
export function serverKeyLogin(cfg, presented) {
  const value = String(presented ?? '');
  if (!value) return null;
  const presentedHash = crypto.createHash('sha256').update(value).digest();
  let matched = null;
  for (const key of cfg.server_keys) {
    const keyHash = crypto.createHash('sha256').update(key).digest();
    if (crypto.timingSafeEqual(presentedHash, keyHash) && serverKeyEnabled(cfg, key)) matched = key;
  }
  return matched ? keyFingerprint(matched) : null;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) out[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch (error) {
        reject(new ConfigError(`invalid JSON body: ${error.message}`));
      }
    });
    req.on('error', reject);
  });
}

function adminError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

// configView renders the environment configuration read-only: secrets masked
// and metadata normalized, with the effective listener values.
export function configView(cfg, args = {}) {
  const view = JSON.parse(serialize(cfg));
  view.server_keys = cfg.server_keys.map((key) => ({ ...secretView(key), name: cfg.server_key_metadata?.[keyFingerprint(key)]?.name ?? '', enabled: serverKeyEnabled(cfg, key) }));
  view.webui = { enabled: cfg.webui.enabled, session_ttl_minutes: cfg.webui.session_ttl_minutes, auth: 'server_keys' };
  view.effective = { listen: args.listen || cfg.listen, webui_enabled: cfg.webui.enabled, config_source: 'env', read_only: true };
  return view;
}

export function createAdminServer(app) {
  const sessions = new Map();
  const loginAttempts = new Map();
  let lastInference = null;
  let csrfSecret = crypto.randomBytes(32);
  let authVersion = serverKeysVersion(app.cfg);

  function serverKeysVersion(cfg) {
    return crypto.createHash('sha256').update(cfg.server_keys.join('\0')).digest('hex');
  }

  const sessionTtlMs = () => Math.max(app.cfg.webui.session_ttl_minutes, 5) * 60_000;

  function sessionFor(req) {
    const token = parseCookies(req)[COOKIE];
    if (!token) return null;
    const session = sessions.get(token);
    if (!session) return null;
    if (session.expires < Date.now() || session.authVersion !== authVersion) {
      sessions.delete(token);
      return null;
    }
    return session;
  }

  function csrfToken(session) {
    return crypto.createHmac('sha256', csrfSecret).update(session.id).digest('hex');
  }

  function checkCsrf(req, session) {
    const token = req.headers['x-csrf-token'];
    return typeof token === 'string' && token.length === 64 && crypto.timingSafeEqual(Buffer.from(token), Buffer.from(csrfToken(session)));
  }

  function loginThrottled(ip) {
    return (loginAttempts.get(ip)?.until ?? 0) > Date.now();
  }

  function noteLoginFailure(ip) {
    const attempts = loginAttempts.get(ip) ?? { count: 0, until: 0 };
    attempts.count++;
    if (attempts.count >= 5) {
      attempts.until = Date.now() + Math.min(30_000 * 2 ** (attempts.count - 5), 15 * 60_000);
      attempts.count = 0;
    }
    loginAttempts.set(ip, attempts);
  }

  function resources() {
    const gateway = app.gateway;
    const routable = app.catalog.list({ hasAnonymous: gateway.hasAnonymous() });
    return {
      models: { ...app.catalog.snapshot({ hasAnonymous: gateway.hasAnonymous() }), exposed: routable.length },
      anonymous: app.cfg.anonymous,
    };
  }

  async function handleApi(req, res, url) {
    const pathname = url.pathname;
    const method = req.method;
    const ip = req.socket.remoteAddress ?? '';

    if (method === 'POST' && pathname === '/api/auth/login') {
      if (loginThrottled(ip)) return adminError(res, 429, 'rate_limited', 'too many login attempts; wait and retry');
      const body = await readBody(req);
      const presented = asString(body.key) || asString(body.password);
      const fingerprint = serverKeyLogin(app.cfg, presented);
      if (!fingerprint) {
        noteLoginFailure(ip);
        return adminError(res, 401, 'invalid_credentials', 'invalid API key; use an enabled OPENCODE2API_SERVER_KEYS value');
      }
      loginAttempts.delete(ip);
      const token = crypto.randomBytes(32).toString('hex');
      const expires = Date.now() + sessionTtlMs();
      const session = { id: token, keyId: fingerprint, authVersion, csrf: '', expires };
      session.csrf = csrfToken(session);
      sessions.set(token, session);
      res.setHeader('Set-Cookie', `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(sessionTtlMs() / 1000)}`);
      return sendJson(res, 200, { key_id: fingerprint, csrf_token: session.csrf, expires_at: new Date(expires).toISOString() });
    }
    if (method === 'GET' && pathname === '/api/auth/session') {
      const session = sessionFor(req);
      if (!session) return adminError(res, 401, 'unauthenticated', 'authentication required');
      return sendJson(res, 200, { authenticated: true, key_id: session.keyId, csrf_token: session.csrf, expires_at: new Date(session.expires).toISOString() });
    }

    const session = sessionFor(req);
    if (!session) return adminError(res, 401, 'unauthenticated', 'authentication required');
    if (method !== 'GET' && method !== 'HEAD' && !checkCsrf(req, session)) return adminError(res, 403, 'csrf_failed', 'invalid CSRF token');

    if (method === 'POST' && pathname === '/api/auth/logout') {
      sessions.delete(session.id);
      res.setHeader('Set-Cookie', `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      res.writeHead(204);
      return res.end();
    }
    if (method === 'GET' && pathname === '/api/config') {
      return sendJson(res, 200, configView(app.cfg, app.args ?? {}), { 'Cache-Control': 'no-store' });
    }
    // Configuration is environment-only and read-only. Every write endpoint
    // answers 403 with the variable to change instead of mutating state.
    const readOnly = {
      'PUT /api/config': 'OPENCODE2API_* variables',
      'POST /api/config/reload': 'restart the process after changing OPENCODE2API_* variables',
      'POST /api/config/reveal': 'the process environment',
      'PUT /api/account': 'OPENCODE2API_SERVER_KEYS (WebUI login uses a server key)',
    };
    const writeKey = `${method} ${pathname}`;
    if (readOnly[writeKey]) {
      return adminError(res, 403, 'read_only', `configuration is environment-only and read-only; change ${readOnly[writeKey]} and restart`);
    }
    if (method === 'GET' && pathname === '/api/monitor') {
      const usage = app.telemetry.usageSummary();
      return sendJson(res, 200, {
        version: VERSION,
        usage,
        resources: { ...resources(), metadata: { ready: app.pricing.ready, models: app.pricing.models.size, updated_at: app.pricing.updatedAt ? new Date(app.pricing.updatedAt).toISOString() : null, stale: app.pricing.stale } },
      });
    }
    if (method === 'GET' && pathname === '/api/debug/models') {
      const gateway = app.gateway;
      const credentials = { hasAnonymous: gateway.hasAnonymous() };
      const models = app.catalog.list(credentials);
      return sendJson(res, 200, {
        models: models.map((model) => {
          const eligibility = app.catalog.anonymousDecision(model.upstream_id);
          return {
            model: model.id,
            upstream_id: model.upstream_id,
            native_protocol: model.native_protocol,
            protocol_source: app.catalog.overrides.has(model.upstream_id) ? 'configured' : 'upstream',
            anonymous: model.anonymous,
            key_tiers: model.tiers,
            route_error: '',
            anonymous_eligibility: {
              allowed: eligibility.allowed,
              source: eligibility.source,
              input_cost: eligibility.inputCost ?? model.cost?.input ?? null,
              output_cost: eligibility.outputCost ?? model.cost?.output ?? null,
            },
            free: model.free,
          };
        }),
        metadata: Object.fromEntries(models.map((model) => [model.id, { name: model.name, cost: model.cost, context_window: model.context_window }])),
        keys: { zen: [], go: [] },
        relays: [],
        catalog: resources().models,
        last_inference: lastInference,
      }, { 'Cache-Control': 'no-store' });
    }
    if (method === 'POST' && pathname === '/api/debug/inference') {
      const body = await readBody(req);
      const request = { ...asObject(body.request) };
      const protocol = asString(body.protocol) || 'chat';
      const apiPath = { chat: '/v1/chat/completions', responses: '/v1/responses', anthropic: '/v1/messages' }[protocol];
      if (!apiPath) return adminError(res, 400, 'invalid_protocol', 'protocol must be chat, responses, or anthropic');
      if (!asString(request.model)) return adminError(res, 400, 'invalid_request', 'request.model is required');
      const serverKey = app.cfg.server_keys.find((key) => serverKeyEnabled(app.cfg, key));
      if (!serverKey) return adminError(res, 400, 'no_server_key', 'no enabled local API key');
      request.stream = false;
      const started = Date.now();
      let outcome;
      try {
        const response = await fetch(`${app.apiBase}${apiPath}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${serverKey}` }, body: JSON.stringify(request) });
        const text = await response.text();
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = text;
        }
        outcome = { ok: response.ok, http_status: response.status, duration_ms: Date.now() - started, request_id: response.headers.get('x-request-id') ?? '', response: parsed };
      } catch (error) {
        outcome = { ok: false, http_status: 0, duration_ms: Date.now() - started, request_id: '', response: { error: { message: error.message } } };
      }
      lastInference = outcome;
      return sendJson(res, 200, outcome, { 'Cache-Control': 'no-store' });
    }
    if (method === 'GET' && pathname === '/api/models/availability') {
      // Every free-eligible model in the catalog, with its probe state.
      const gateway = app.gateway;
      const now = Date.now();
      const ids = new Set([...app.catalog.zen, ...app.catalog.go, ...app.catalog.nativeProtocols.zen.keys(), ...app.catalog.nativeProtocols.go.keys()]);
      const models = [];
      for (const id of [...ids].sort()) {
        if (!app.catalog.isFreeModel(id)) continue;
        const decision = app.catalog.anonymousDecision(id);
        const item = app.availability.get(id);
        const blockedUntil = gateway.anonymous.blockedUntil;
        models.push({
          model: id,
          disabled: item.disabled === true,
          manual: item.manual === true,
          channel: item.channel || decision.source,
          reason: item.reason || (blockedUntil > now ? 'anonymous lane temporarily rate-limited' : ''),
          checked_at: item.checked_at,
          next_check: item.next_check,
          auto_effort: item.auto_effort,
          effort_checked_at: item.effort_checked_at,
        });
      }
      return sendJson(res, 200, { models, active_probes: app.cfg.models.active_probes === true }, { 'Cache-Control': 'no-store' });
    }
    if (method === 'POST' && pathname === '/api/models/restore') {
      const body = await readBody(req);
      const model = asString(body.model);
      if (!model) return adminError(res, 400, 'invalid_request', 'model is required');
      app.availability.restore(model);
      return sendJson(res, 200, { ok: true, item: app.availability.get(model) });
    }
    if (method === 'POST' && pathname === '/api/models/manual') {
      const body = await readBody(req);
      const model = asString(body.model);
      if (!model) return adminError(res, 400, 'invalid_request', 'model is required');
      app.availability.setManual(model, body.manual === true);
      return sendJson(res, 200, { ok: true, item: app.availability.get(model) });
    }
    if (method === 'POST' && pathname === '/api/models/probe') {
      const result = await app.probes.sweep({ force: true });
      return sendJson(res, 200, { ok: true, ...result });
    }
    if (method === 'POST' && pathname === '/api/discover') {
      await app.discover();
      return sendJson(res, 200, { ok: true });
    }
    return adminError(res, 404, 'not_found', `unknown admin endpoint ${pathname}`);
  }

  async function serveStatic(res, pathname) {
    const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const target = path.resolve(WEBUI_ROOT, relative);
    if (!target.startsWith(WEBUI_ROOT)) return adminError(res, 403, 'forbidden', 'forbidden');
    try {
      const data = await fs.promises.readFile(target);
      res.writeHead(200, { 'Content-Type': MIME[path.extname(target)] ?? 'application/octet-stream', 'Cache-Control': 'no-cache' });
      res.end(data);
    } catch {
      try {
        const index = await fs.promises.readFile(path.join(WEBUI_ROOT, 'index.html'));
        res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
        res.end(index);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('webui not built');
      }
    }
  }

  // handle serves the console routes on the shared listener: /api/* goes to
  // the management API, everything else to the static console. Returns true
  // when the request was handled here.
  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
      return true;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      adminError(res, 405, 'method_not_allowed', 'method not allowed');
      return true;
    }
    await serveStatic(res, url.pathname);
    return true;
  }

  return (req, res) => {
    handle(req, res).catch((error) => {
      app.telemetry.error('admin handler failed', { error: error.stack || error.message });
      if (!res.headersSent) adminError(res, 500, 'internal_error', 'internal server error');
      else res.end();
    });
  };
}
