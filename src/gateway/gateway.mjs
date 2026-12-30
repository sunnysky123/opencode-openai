// The inference gateway: authenticates the caller, resolves the model to a
// route, converts the request to the Zen lane's native protocol, sends it
// upstream with a configured Zen API key, and converts the response or stream
// back to the client's protocol. Only the Zen key lane exists in this build.
// Free models still require agent-shaped bodies on the key lane (the upstream
// rejects unshaped free-tier requests on every lane), so they are shaped like
// official CLI traffic and the stream is collapsed back for JSON clients.
import { asObject, asString, firstString, randomId, sha256Hex, stableJson } from '../util.mjs';
import { TIER_ZEN, forcedEffort, keyFingerprint } from '../config.mjs';
import { ANTHROPIC, CHAT, RESPONSES, SYSTEM_ONE, ConversionError, StreamFailure, isMessageProtocol, protocolPath } from '../protocol/bridge.mjs';
import { applyForcedEffort, prepareRequest } from '../protocol/request.mjs';
import { convertResponse, decodeBridgeResponse, responseUsage } from '../protocol/response.mjs';
import { StreamEncoder, collapseStream, forwardStream, isClientCanceled, transcodeStream } from '../protocol/stream.mjs';
import { buildContinuationBody, forwardStreamResumable } from '../protocol/resume.mjs';
import { renameResponseTool, ChatStreamRenamer } from '../protocol/tools.mjs';
import { deriveRequestIds, projectIdFor } from '../identity.mjs';
import { isV1Upstream, v1UserAgent, v2UserAgent, V1_BUN_VERSION } from '../models.mjs';
import { prepareFreeModelBody } from './shaping.mjs';
import { Transport, isFreeUsageLimit } from '../transport.mjs';
import { HttpError, MAX_UPSTREAM_BYTES, openSSE, readJsonBody, sendError, sendErrorFrom, sendJson } from './http.mjs';

const V1_SDK = { [CHAT]: '4.0.23', [RESPONSES]: '4.0.40', [ANTHROPIC]: '4.0.46' };
const KEY_COOLDOWN_MS = 15_000;

function v1ModelUserAgent(protocol) {
  return `${v1UserAgent()} ai-sdk/provider-utils/${V1_SDK[protocol] ?? V1_SDK.chat} runtime/bun/${V1_BUN_VERSION}`;
}

export class Gateway {
  constructor({ cfg, catalog, telemetry, fetchImpl = fetch, transport = null }) {
    this.cfg = cfg;
    this.catalog = catalog;
    this.telemetry = telemetry;
    this.fetch = fetchImpl;
    // Outbound transport: direct TLS connection with the official client's
    // cipher list and Bun-shaped HTTP layout.
    this.transport = transport ?? new Transport({ cfg, fetchImpl });
    // Round-robin cursor and per-key cooldowns for the Zen key pool.
    this.zenCursor = 0;
    this.zenCooldowns = new Map();
    this.requestEnvironment = { ...asObject(cfg.upstream.prompt_environment) };
  }

  log(level, message, fields) {
    this.telemetry[level](message, { component: 'gateway', ...fields });
  }

  // authenticate returns the server key fingerprint scoping derived identities.
  authenticate(req) {
    const authorization = req.headers.authorization ?? '';
    let key = '';
    if (authorization.toLowerCase().startsWith('bearer ')) key = authorization.slice(7).trim();
    else if (typeof req.headers['x-api-key'] === 'string') key = req.headers['x-api-key'].trim();
    if (!key) throw new HttpError(401, 'invalid local API key', 'authentication_error');
    const id = keyFingerprint(key);
    const entry = this.cfg.server_key_metadata?.[id];
    if (!this.cfg.server_keys.includes(key) || entry?.disabled === true) throw new HttpError(401, 'invalid local API key', 'authentication_error');
    return { key, fingerprint: id, name: entry?.name || '' };
  }

  hasZenKeys() {
    return this.cfg.zen_keys.length > 0;
  }

  resolveModel(publicModel) {
    const [upstreamId, aliased] = this.catalog.resolveAlias(publicModel);
    return { upstreamId, aliased };
  }

  routeFor(publicModel) {
    const { upstreamId, aliased } = this.resolveModel(publicModel);
    if (!this.catalog.catalogPending && !this.catalog.known(upstreamId)) {
      throw Object.assign(new HttpError(404, `model "${publicModel}" was not found in the upstream model catalog`, 'model_not_found', 'model'), { publicModel });
    }
    const route = this.catalog.route(upstreamId, { hasZenKeys: this.hasZenKeys() });
    if (route instanceof Error) {
      route.publicModel = publicModel;
      throw route;
    }
    route.publicModel = publicModel;
    route.aliased = aliased;
    return route;
  }

  environmentFor(body) {
    const environment = body.client_environment;
    if (!environment || typeof environment !== 'object') return this.requestEnvironment;
    const normalized = {};
    const directory = asString(environment.working_directory);
    const workspace = asString(environment.workspace_root);
    let platform = asString(environment.platform).trim();
    if (platform === 'windows') platform = 'win32';
    if (directory) normalized.working_directory = directory;
    if (workspace) normalized.workspace_root = workspace;
    if (platform) normalized.platform = platform;
    if (typeof environment.is_git_repo === 'boolean') normalized.is_git_repo = environment.is_git_repo;
    return normalized;
  }

  // handleInference serves /v1/chat/completions, /v1/responses and /v1/messages.
  async handleInference(req, res, protocol) {
    let auth;
    try {
      auth = this.authenticate(req);
    } catch (error) {
      return sendErrorFrom(res, protocol, error);
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendErrorFrom(res, protocol, error);
    }
    const environment = this.environmentFor(body);
    delete body.client_environment;
    const publicModel = asString(body.model);
    if (!publicModel) return sendError(res, protocol, 400, 'model is required', 'invalid_request_error', '', 'model');
    let route;
    try {
      route = this.routeFor(publicModel);
    } catch (error) {
      return sendErrorFrom(res, protocol, error);
    }
    const ids = deriveRequestIds(req.headers, body, auth.fingerprint);
    res.setHeader('x-request-id', ids.request);
    const started = Date.now();
    const stream = body.stream === true;
    const logFields = { request_id: ids.request, model: publicModel, upstream: route.id, protocol, stream: String(stream) };

    if (protocol !== SYSTEM_ONE && route.protocol === SYSTEM_ONE && isMessageProtocol(protocol)) {
      const decision = this.isDecisionBody(body);
      if (!decision) return sendError(res, protocol, 400, 'this model uses System One decisions, not chat; send state and typed questions to /v1/systemone', 'invalid_request_error', ids.request, 'model');
      return this.serveSystemOneFromMessages(req, res, protocol, route, body, ids, auth);
    }
    if (protocol === SYSTEM_ONE && route.protocol !== SYSTEM_ONE) {
      return sendError(res, protocol, 400, `the model does not use the ${SYSTEM_ONE} protocol`, 'invalid_request_error', ids.request, 'model');
    }

    let prepared;
    try {
      prepared = this.prepareBodies(protocol, route, body, environment);
    } catch (error) {
      if (error instanceof ConversionError) return sendError(res, protocol, 400, error.message, 'invalid_request_error', ids.request);
      throw error;
    }
    const { bodies, renames, shaped } = prepared;
    if (this.telemetry.threshold <= 10 && this.cfg.logging.dump_request_bodies) this.dumpBodies(route, bodies, ids);

    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) controller.abort(new DOMException('client closed request', 'AbortError'));
    });
    const sink = stream ? openSSE(res, ids.request) : null;

    let outcome;
    try {
      outcome = await this.dispatch(route, bodies, ids, { controller, stream, res, sink, protocol, renames, shaped });
    } catch (error) {
      if (isClientCanceled(controller.signal, error)) {
        this.log('debug', 'client canceled request', { ...logFields, event: 'client_canceled' });
        if (sink) sink.end();
        else sendError(res, protocol, 499, 'client closed request', 'client_canceled', ids.request);
        return;
      }
      this.log('warn', 'inference failed', { ...logFields, event: 'inference_failed', error: error.message });
      this.telemetry.recordUsage(route.id, null, false);
      if (sink) {
        emitStreamError(sink, protocol, error);
        return;
      }
      return sendErrorFrom(res, protocol, error, ids.request);
    }
    if (outcome.error) {
      if (outcome.error.status === 499 || isClientCanceled(controller.signal, outcome.error)) {
        this.log('debug', 'client canceled request', { ...logFields, event: 'client_canceled' });
        if (sink) sink.end();
        else sendError(res, protocol, 499, 'client closed request', 'client_canceled', ids.request);
        return;
      }
      this.log('warn', 'inference failed', { ...logFields, event: 'inference_failed', error: outcome.error.message, status: outcome.error.status });
      this.telemetry.recordUsage(route.id, null, false);
      if (sink) {
        emitStreamError(sink, protocol, outcome.error);
        return;
      }
      return sendErrorFrom(res, protocol, outcome.error, ids.request);
    }
    if (outcome.usage) this.telemetry.recordUsage(route.id, outcome.usage, true);
  }

  isDecisionBody(body) {
    return body.state !== undefined && body.questions !== undefined && typeof body.questions === 'object';
  }

  // prepareBodies converts the client body into the Zen lane's protocol and
  // shapes free-model bodies like official CLI traffic (the upstream rejects
  // unshaped free-tier requests on every lane, including the key lane).
  prepareBodies(protocol, route, body, environment) {
    const target = route.protocol;
    let prepared;
    if (protocol === SYSTEM_ONE || target === SYSTEM_ONE) {
      prepared = { ...body };
      if (target !== SYSTEM_ONE) throw new ConversionError('the model uses an upstream protocol that opencode2api does not expose');
    } else {
      prepared = prepareRequest(protocol, target, body, this.cfg.upstream.zen);
      applyForcedEffort(target, prepared, forcedEffort(this.cfg, route.id));
    }
    prepared.model = route.aliased ? route.publicModel : route.id;
    let encoded = stableJson(prepared);
    let renames = null;
    let shaped = false;
    if (target !== SYSTEM_ONE && this.catalog.isFreeModel(route.id)) {
      const [normalized, registry] = prepareFreeModelBody(encoded, target, isV1Upstream(this.cfg.upstream.zen), environment ?? this.requestEnvironment);
      renames = registry;
      shaped = normalized !== encoded;
      encoded = normalized;
    }
    return { bodies: { [route.tier]: encoded }, renames, shaped };
  }

  dumpBodies(route, bodies, ids) {
    for (const [tier, data] of Object.entries(bodies)) {
      const truncated = data.length > 65536;
      this.log('debug', 'outbound upstream request body', { event: 'upstream_request_body', request_id: ids.request, model: route.id, tier, bytes: data.length, sha256: sha256Hex(data).slice(0, 16), truncated, body: truncated ? data.slice(0, 65536) : data });
    }
  }

  baseForTier() {
    return this.cfg.upstream.zen;
  }

  endpointFor(baseURL, protocol) {
    const trimmed = baseURL.replace(/\/+$/, '');
    let endpoint = trimmed + protocolPath(protocol);
    if (protocol === ANTHROPIC && !isV1Upstream(baseURL)) endpoint = withAnthropicBeta(endpoint);
    return endpoint;
  }

  headersFor(baseURL, protocol, ids, key) {
    const headers = { 'Content-Type': 'application/json' };
    if (isV1Upstream(baseURL)) {
      headers.Accept = '*/*';
      headers['User-Agent'] = v1ModelUserAgent(protocol);
      headers['x-opencode-client'] = 'cli';
      headers['x-opencode-session'] = ids.session;
      headers['x-opencode-session-id'] = ids.session;
      headers['x-opencode-request'] = ids.message || randomId('msg', 12);
      headers['x-opencode-project'] = projectIdFor(ids.project);
      if (ids.parentSession) {
        headers['x-opencode-parent-session-id'] = ids.parentSession;
        headers['x-parent-session-id'] = ids.parentSession;
      }
    } else {
      headers['x-opencode-client'] = 'cli';
      headers['x-session-affinity'] = ids.session;
      headers['X-Session-Id'] = ids.session;
      headers['x-opencode-session'] = ids.session;
      headers['x-opencode-session-id'] = ids.childSession || ids.session;
      headers['User-Agent'] = v2UserAgent();
      headers['x-opencode-project'] = projectIdFor(ids.project);
      if (ids.parentSession) {
        headers['x-opencode-parent-session-id'] = ids.parentSession;
        headers['x-parent-session-id'] = ids.parentSession;
      }
      if (protocol === ANTHROPIC) headers['anthropic-beta'] = 'interleaved-thinking-2025-05-14';
    }
    if (protocol === ANTHROPIC) {
      headers['x-api-key'] = key;
      headers['anthropic-version'] = '2023-06-01';
    } else {
      headers.Authorization = `Bearer ${key}`;
    }
    return headers;
  }

  // zenKeyPlan orders the configured keys round-robin, skipping keys still in
  // cooldown; if every key is cooling down the full pool is returned so a
  // request is never rejected purely because of recent failures.
  zenKeyPlan() {
    const keys = this.cfg.zen_keys;
    const now = Date.now();
    const ordered = [];
    for (let i = 0; i < keys.length; i++) {
      const index = (this.zenCursor + i) % keys.length;
      ordered.push(keys[index]);
    }
    this.zenCursor = (this.zenCursor + 1) % keys.length;
    const ready = ordered.filter((key) => (this.zenCooldowns.get(keyFingerprint(key)) ?? 0) <= now);
    const chosen = ready.length ? ready : ordered;
    return chosen.map((key) => ({ tier: TIER_ZEN, anonymous: false, key, keyId: keyFingerprint(key) }));
  }

  noteKeyFailure(key, status) {
    if (status === 429 || status === 401 || status === 403 || status === 0 || status >= 500) {
      this.zenCooldowns.set(keyFingerprint(key), Date.now() + KEY_COOLDOWN_MS);
    }
  }

  noteKeySuccess(key) {
    this.zenCooldowns.delete(keyFingerprint(key));
  }

  // dispatch sends the request through the Zen key lane, the only tier,
  // rotating the configured Zen keys. A free-usage-limit 429 is tied to the
  // egress rather than the credential, so it is reported but does not cool
  // the key.
  async dispatch(route, bodies, ids, context) {
    const attempts = [];
    const keys = this.zenKeyPlan();
    if (!keys.length) {
      throw new HttpError(503, 'no OpenCode Zen API key is configured for this request', 'proxy_error');
    }
    let lastError = null;
    let attempt = 0;
    let rateLimited = false;
    const maxAttempts = Math.max(1, Math.min(12, keys.length));
    for (const step of keys) {
      if (attempt >= maxAttempts) break;
      attempt++;
      const outcome = await this.attempt(step, route, bodies, ids, context, attempt);
      attempts.push(outcome.summary);
      if (outcome.ok) return { ...outcome, attempts };
      lastError = outcome.error;
      rateLimited = rateLimited || outcome.rateLimited === true;
      if (outcome.fatal) {
        if (lastError) throw Object.assign(lastError, { rateLimited });
        throw new HttpError(502, 'all upstream attempts failed', 'upstream_error');
      }
    }
    if (lastError) throw Object.assign(lastError, { rateLimited });
    throw new HttpError(502, 'all upstream attempts failed', 'upstream_error');
  }

  async attempt(step, route, bodies, ids, context, attemptNumber) {
    const started = Date.now();
    const baseURL = this.baseForTier();
    const protocol = route.protocols[step.tier] ?? route.protocol;
    const targetProtocol = protocol;
    let body = bodies[step.tier];
    if (!body) body = bodies[route.tier];
    const endpoint = this.endpointFor(baseURL, protocol);
    const headers = this.headersFor(baseURL, protocol, ids, step.key);
    const summary = { request_id: ids.request, time: new Date(started).toISOString(), attempt: attemptNumber, model: route.id, tier: step.tier, key_id: step.keyId, anonymous: false, protocol, status: 0, duration_ms: 0, error: '' };
    let response;
    try {
      response = await this.transport.fetch(endpoint, { method: 'POST', headers, body, signal: context.controller.signal });
    } catch (error) {
      summary.duration_ms = Date.now() - started;
      summary.error = error.message;
      if (isClientCanceled(context.controller.signal, error)) return { ok: false, fatal: true, error: new HttpError(499, 'client closed request', 'client_canceled'), summary };
      this.noteKeyFailure(step.key, 0);
      return { ok: false, fatal: false, error: new HttpError(502, `upstream transport failed: ${error.message}`, 'upstream_error'), summary };
    }
    summary.status = response.status;
    summary.duration_ms = Date.now() - started;
    if (!response.ok) {
      const text = await safeText(response);
      summary.error = redactUpstreamError(text);
      const freeTier = isFreeUsageLimit(response.status, text);
      if (!freeTier) this.noteKeyFailure(step.key, response.status);
      if (freeTier) {
        this.log('warn', 'free-tier limit reached on this egress', { event: 'free_tier_limit', request_id: ids.request, model: route.id, status: response.status });
      }
      const lower = text.toLowerCase();
      if (response.status === 404 && /model|not found|unavailable/.test(lower)) {
        return { ok: false, fatal: true, error: new HttpError(404, `model "${route.publicModel}" was not found in the upstream model catalog`, 'model_not_found'), summary };
      }
      if (response.status === 401 || response.status === 403) {
        return { ok: false, fatal: false, rateLimited: freeTier, error: upstreamHttpError(response.status, text), summary };
      }
      return { ok: false, fatal: false, rateLimited: response.status === 429, error: upstreamHttpError(response.status, text), summary };
    }
    this.noteKeySuccess(step.key);
    const usage = await this.relayResponse({ response, route, protocol: targetProtocol, clientProtocol: context.protocol, ids, stream: context.stream, renames: context.renames, shaped: context.shaped, res: context.res, sink: context.sink, model: route.publicModel, step, baseURL, headers, originalBody: body, controller: context.controller });
    return { ok: true, tier: step.tier, keyId: step.keyId, anonymous: false, usage, summary: { ...summary, status: response.status } };
  }

  // relayResponse converts and writes the upstream response for the client.
  async relayResponse({ response, route, protocol, clientProtocol, ids, stream, renames, shaped, res, sink, model, step, baseURL, headers, originalBody, controller }) {
    const contentType = response.headers.get('content-type') ?? '';
    const isSSE = contentType.includes('text/event-stream');
    if (stream) {
      if (!isSSE) {
        // Upstream answered a streaming request with JSON: emit it as a single
        // final frame in the client's protocol.
        const text = await response.text();
        const converted = protocol === clientProtocol ? text : convertResponse(protocol, clientProtocol, text);
        const parsed = JSON.parse(converted);
        parsed.model = model;
        const frames = jsonAsStream(clientProtocol, parsed);
        for (const frame of frames) sink.write(frame);
        sink.end();
        return (responseUsage(clientProtocol, JSON.stringify(parsed)))[0];
      }
      const upstream = response.body;
      let usage = null;
      if (protocol === clientProtocol) {
        let renamer = null;
        if (renames && !renames.empty && clientProtocol === CHAT) renamer = new ChatStreamRenamer(renames);
        const wrapped = renamer ? renameChatStream(upstream, renamer) : upstream;
        const resumable = this.cfg.retry.stream_resume_enabled && clientProtocol === CHAT && route.protocol === CHAT && (!renames || renames.empty);
        let result;
        if (resumable) {
          const resumeSegment = async (partial, reasoning) => {
            const body = buildContinuationBody(originalBody, partial, reasoning);
            const response = await this.transport.fetch(this.endpointFor(baseURL, CHAT), {
              method: 'POST',
              headers,
              body,
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(this.cfg.retry.stream_resume_timeout * 1000)]),
            });
            if (!response.ok || !(response.headers.get('content-type') ?? '').includes('text/event-stream')) {
              throw new Error('stream continuation did not return a successful SSE response');
            }
            this.log('info', 'stream continued', { event: 'stream_continued', request_id: ids.request, model: route.id });
            return response.body;
          };
          result = await forwardStreamResumable(wrapped, model, (frame) => sink.write(frame), this.signalFor(res), resumeSegment, this.cfg.retry.stream_resume_max_attempts);
        } else {
          result = await forwardStream(wrapped, clientProtocol, (frame) => sink.write(frame), this.signalFor(res));
        }
        sink.end();
        if (result.error && !result.normal && !result.canceled) throw result.error;
        usage = result.usage;
      } else {
        const result = await transcodeStream(renameStreamIfNeeded(upstream, protocol, renames), protocol, clientProtocol, model, (frame) => sink.write(frame), this.signalFor(res));
        sink.end();
        if (result.error && !result.canceled) throw result.error instanceof StreamFailure ? new HttpError(502, result.error.message, 'upstream_error') : result.error;
        usage = result.usage;
      }
      return usage;
    }
    if (isSSE) {
      // A non-streaming client received a stream (shaped free-model requests
      // are force-streamed): collapse it back into a single JSON document.
      let text;
      if (protocol === clientProtocol) text = await collapseStream(response.body, protocol, model);
      else {
        const frames = [];
        await transcodeStream(response.body, protocol, clientProtocol, model, (frame) => frames.push(frame));
        text = await collapseStream(new Response(frames.join('')).body, clientProtocol, model);
      }
      let parsed = JSON.parse(text);
      if (renames && !renames.empty) parsed = JSON.parse(renameResponseTool(JSON.stringify(parsed), clientProtocol, renames));
      parsed.model = model;
      const out = JSON.stringify(parsed);
      sendJson(res, 200, parsed, { 'x-request-id': ids.request });
      return (responseUsage(clientProtocol, out))[0];
    }
    let text = await response.text();
    if (text.length > MAX_UPSTREAM_BYTES) throw new HttpError(502, 'upstream response exceeds 64 MiB', 'upstream_error');
    if (renames && !renames.empty) text = renameResponseTool(text, protocol, renames);
    let out = protocol === clientProtocol ? text : convertResponse(protocol, clientProtocol, text);
    try {
      const parsed = JSON.parse(out);
      parsed.model = model;
      out = JSON.stringify(parsed);
    } catch {
      throw new HttpError(502, 'unsupported upstream response', 'upstream_error');
    }
    sendJson(res, 200, JSON.parse(out), { 'x-request-id': ids.request });
    return (responseUsage(clientProtocol, out))[0];
  }

  signalFor(res) {
    const controller = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) controller.abort(new DOMException('client closed request', 'AbortError'));
    });
    return controller.signal;
  }

  // handleSystemOne forwards a native decision request without translation.
  async handleSystemOne(req, res) {
    let auth;
    try {
      auth = this.authenticate(req);
    } catch (error) {
      return sendErrorFrom(res, SYSTEM_ONE, error);
    }
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendErrorFrom(res, SYSTEM_ONE, error);
    }
    delete body.client_environment;
    const publicModel = asString(body.model);
    if (!publicModel) return sendError(res, SYSTEM_ONE, 400, 'model is required', 'invalid_request_error', '', 'model');
    let route;
    try {
      route = this.routeFor(publicModel);
    } catch (error) {
      return sendErrorFrom(res, SYSTEM_ONE, error);
    }
    const ids = deriveRequestIds(req.headers, body, auth.fingerprint);
    res.setHeader('x-request-id', ids.request);
    const controller = new AbortController();
    req.on('close', () => {
      if (!res.writableEnded) controller.abort(new DOMException('client closed request', 'AbortError'));
    });
    let outcome;
    try {
      outcome = await this.dispatchSystemOne(route, body, ids, { controller });
    } catch (error) {
      return sendErrorFrom(res, SYSTEM_ONE, error, ids.request);
    }
    if (outcome.error) return sendErrorFrom(res, SYSTEM_ONE, outcome.error, ids.request);
  }

  async dispatchSystemOne(route, body, ids, { controller }) {
    const keys = this.zenKeyPlan();
    let lastError = null;
    for (const step of keys) {
      const baseURL = this.baseForTier();
      const protocol = route.protocols[step.tier] ?? route.protocol;
      const endpoint = this.endpointFor(baseURL, SYSTEM_ONE);
      const headers = this.headersFor(baseURL, SYSTEM_ONE, ids, step.key);
      let response;
      try {
        response = await this.transport.fetch(endpoint, { method: 'POST', headers, body: stableJson({ ...body, model: route.id }), signal: controller.signal });
      } catch (error) {
        lastError = new HttpError(502, `upstream transport failed: ${error.message}`, 'upstream_error');
        continue;
      }
      if (!response.ok) {
        const text = await safeText(response);
        lastError = upstreamHttpError(response.status, text);
        continue;
      }
      const text = await response.text();
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') parsed.model = route.publicModel;
      return { ok: true, body: JSON.stringify(parsed), protocol };
    }
    return { ok: false, error: lastError ?? new HttpError(502, 'all upstream attempts failed', 'upstream_error') };
  }

  async serveSystemOneFromMessages(req, res, protocol, route, body, ids, auth) {
    const decision = { model: body.model, state: body.state, questions: body.questions };
    const outcome = await this.dispatchSystemOne(route, decision, ids, { controller: new AbortController() });
    if (outcome.error) return sendErrorFrom(res, protocol, outcome.error, ids.request);
    const parsed = JSON.parse(outcome.body);
    sendJson(res, 200, parsed, { 'x-request-id': ids.request });
  }

  handleModels(req, res) {
    let auth;
    try {
      auth = this.authenticate(req);
    } catch (error) {
      return sendErrorFrom(res, CHAT, error);
    }
    const models = this.catalog.list({ hasZenKeys: this.hasZenKeys() });
    sendJson(res, 200, { object: 'list', data: models });
  }

  handleHealth(res) {
    const snapshot = this.catalog.snapshot();
    const ready = !this.catalog.catalogPending;
    const now = Date.now();
    const cooling = this.cfg.zen_keys.filter((key) => (this.zenCooldowns.get(keyFingerprint(key)) ?? 0) > now).length;
    const body = {
      status: ready ? (this.catalog.stale ? 'degraded' : 'ok') : 'unavailable',
      models: snapshot,
      credentials: { zen_keys: this.cfg.zen_keys.length, zen_keys_cooling: cooling },
    };
    sendJson(res, ready ? 200 : 503, body);
  }
}

function withAnthropicBeta(endpoint) {
  const url = new URL(endpoint);
  if (url.searchParams.get('beta') !== 'true') url.searchParams.set('beta', 'true');
  return url.toString();
}

// emitStreamError writes an in-band error frame once an SSE response is open.
function emitStreamError(sink, protocol, error) {
  try {
    const encoder = new StreamEncoder(protocol, '', (frame) => sink.write(frame));
    encoder.emit({ kind: 'error', error: error?.message || 'upstream stream failed', errorType: error?.type || 'upstream_error' });
  } catch {
    // the error event was already written
  }
  sink.end();
}

async function safeText(response) {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function redactUpstreamError(text) {
  let message = text;
  try {
    const parsed = JSON.parse(text);
    message = firstString(asString(asObject(parsed.error).message), asString(parsed.message), text);
  } catch {
    // keep raw text
  }
  return message.replace(/Bearer\s+\S+/gi, 'Bearer [redacted]').slice(0, 500);
}

function upstreamHttpError(status, text) {
  const message = redactUpstreamError(text) || `upstream returned HTTP ${status}`;
  if (status === 429) return new HttpError(429, message, 'rate_limit_error');
  if (status === 401) return new HttpError(502, message, 'upstream_auth_error');
  if (status === 403 && /free\s*tier|freetier/i.test(message)) return new HttpError(403, message, 'free_tier_error');
  if (status === 404) return new HttpError(404, message, 'model_not_found');
  if (status === 410) return new HttpError(410, message, 'model_gone');
  if (status >= 500) return new HttpError(502, message, 'upstream_error');
  return new HttpError(status, message, 'upstream_error');
}

// jsonAsStream renders one complete response as the protocol's stream frames.
function jsonAsStream(protocol, parsed) {
  const frames = [];
  const enc = new StreamEncoder(protocol, parsed.model ?? '', (frame) => frames.push(frame));
  enc.id = parsed.id ?? '';
  enc.start();
  const response = decodeBridgeResponse(protocol, parsed);
  const reasoningText = response.reasoning.map((item) => item.text).join('');
  if (reasoningText) enc.emit({ kind: 'reasoning', text: reasoningText });
  if (response.text) enc.emit({ kind: 'text', text: response.text });
  for (const tool of response.tools) {
    enc.emit({ kind: 'tool_start', toolKey: tool.id, toolId: tool.id, toolName: tool.name });
    enc.emit({ kind: 'tool_delta', toolKey: tool.id, text: tool.argumentsJson || '{}' });
  }
  enc.emit({ kind: 'usage', usage: response.usage });
  enc.emit({ kind: 'finish', stop: response.stop });
  enc.emit({ kind: 'done' });
  return frames;
}

function renameChatStream(stream, renamer) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  return new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of stream) {
          buffer += decoder.decode(chunk, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index + 1);
            buffer = buffer.slice(index + 1);
            controller.enqueue(encoder.encode(rewriteLine(line, renamer)));
          }
        }
        if (buffer) controller.enqueue(encoder.encode(rewriteLine(buffer, renamer, true)));
      } catch (error) {
        controller.error(error);
        return;
      }
      controller.close();
    },
  });
}

function rewriteLine(line, renamer) {
  const match = /^data:\s?(.*)$/s.exec(line.replace(/\r?\n$/, ''));
  if (!match || match[1] === '[DONE]') return line;
  const rewritten = renamer.rewrite(match[1]);
  if (rewritten === match[1]) return line;
  return `data: ${rewritten}${line.endsWith('\n') ? '\n' : ''}`;
}

function renameStreamIfNeeded(stream, protocol, renames) {
  if (!renames || renames.empty || protocol === CHAT) return stream;
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = '';
  return new ReadableStream({
    async start(controller) {
      try {
        for await (const chunk of stream) {
          buffer += decoder.decode(chunk, { stream: true });
          let boundary;
          while ((boundary = nextFrameEnd(buffer)) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary);
            controller.enqueue(encoder.encode(renameFrame(frame, protocol, renames)));
          }
        }
        if (buffer) controller.enqueue(encoder.encode(renameFrame(buffer, protocol, renames)));
      } catch (error) {
        controller.error(error);
        return;
      }
      controller.close();
    },
  });
}

function nextFrameEnd(buffer) {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf < 0 && crlf < 0) return -1;
  if (crlf >= 0 && crlf < lf) return crlf + 4;
  return lf + 2;
}

function renameFrame(frame, protocol, renames) {
  const lines = frame.split('\n');
  const out = [];
  for (const line of lines) {
    const match = /^data:\s?(.*)$/.exec(line.replace(/\r$/, ''));
    if (match && match[1] && match[1] !== '[DONE]') {
      const renamed = renameResponseTool(match[1], protocol, renames);
      out.push(renamed === match[1] ? line : `data: ${renamed}${line.endsWith('\r') ? '\r' : ''}`);
    } else {
      out.push(line);
    }
  }
  return out.join('\n');
}

