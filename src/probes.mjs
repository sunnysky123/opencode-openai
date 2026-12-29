// Active availability probes for free models. A probe sends one minimal
// synthetic inference request ("Reply with OK.") through the anonymous lane;
// only explicit retirement evidence disables a model, while rate limits and
// generic errors stay inconclusive. State is in-memory for the instance
// lifetime; probes run only when explicitly requested.
import { asObject, asString } from './util.mjs';
import { CHAT, SYSTEM_ONE } from './protocol/bridge.mjs';
import { convertRequest, applyForcedEffort } from './protocol/request.mjs';
import { collapseStream } from './protocol/stream.mjs';
import { prepareAnonymousBody, ANONYMOUS_ZEN_KEY } from './gateway/shaping.mjs';
import { canonicalSessionId, randomId, randomProjectId } from './identity.mjs';
import { TIER_ZEN } from './config.mjs';
import { isV1Upstream } from './models.mjs';

export const FREE_MODEL_CHECK_INTERVAL_MS = 3600_000;
export const FAILED_MODEL_CHECK_INTERVAL_MS = 24 * 3600_000;

const UNAVAILABLE_MARKERS = ['model_not_found', 'model_not_available', 'model_retired', 'model_deprecated', 'unknown model', 'model does not exist', 'model has been retired', 'model is no longer available'];

export function isModelUnavailableReason(status, body) {
  if (![400, 404, 410, 422].includes(status)) return false;
  const text = (body ?? '').toLowerCase();
  return UNAVAILABLE_MARKERS.some((marker) => text.includes(marker));
}

export class AvailabilityStore {
  constructor({ logger = console } = {}) {
    this.logger = logger;
    this.items = new Map();
  }

  get(model) {
    return this.items.get(model) ?? { model, disabled: false, manual: false, checked_at: null, next_check: null, reason: '', channel: '', auto_effort: null, effort_checked_at: null };
  }

  disabled(model) {
    return this.get(model).disabled === true;
  }

  setManual(model, manual) {
    const item = this.get(model);
    if (item.manual === manual) return item;
    item.manual = manual;
    if (manual) {
      item.disabled = false;
      item.reason = 'manually_enabled';
      item.next_check = null;
    } else {
      item.next_check = new Date().toISOString();
    }
    this.items.set(model, item);
    return item;
  }

  restore(model) {
    const item = this.get(model);
    item.disabled = false;
    item.manual = true;
    item.reason = 'manually_enabled';
    item.next_check = null;
    this.items.set(model, item);
    return item;
  }

  record(model, { success, reason, channel, effort = null }) {
    const item = this.get(model);
    if (item.manual) return item;
    const now = Date.now();
    item.checked_at = new Date(now).toISOString();
    item.channel = channel ?? '';
    if (success) {
      item.disabled = false;
      item.reason = '';
      item.next_check = new Date(now + FREE_MODEL_CHECK_INTERVAL_MS).toISOString();
      if (effort) {
        item.auto_effort = effort;
        item.effort_checked_at = item.checked_at;
      }
    } else if (reason === 'model_unavailable') {
      item.disabled = true;
      item.reason = reason;
      item.next_check = new Date(now + FAILED_MODEL_CHECK_INTERVAL_MS).toISOString();
    } else {
      item.reason = reason ?? '';
      item.next_check = new Date(now + (item.disabled ? FAILED_MODEL_CHECK_INTERVAL_MS : FREE_MODEL_CHECK_INTERVAL_MS)).toISOString();
    }
    this.items.set(model, item);
    return item;
  }

}

// probePayload builds the minimal synthetic request for one model/protocol.
export function probePayload(model, protocol, effort, v1, environment) {
  if (protocol === SYSTEM_ONE) {
    return JSON.stringify({ model, state: '1 + 1 = 2', questions: { arithmetic: { type: 'noul', instructions: 'Is 1 + 1 equal to 2?' } } });
  }
  const payload = { model, stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'Reply with OK.' }] };
  const converted = convertRequest(CHAT, protocol, payload);
  if (effort) applyForcedEffort(protocol, converted, effort);
  const [shaped] = prepareAnonymousBody(JSON.stringify(converted), protocol, v1, environment);
  return shaped;
}

export class ProbeRunner {
  constructor({ catalog, availability, gateway, cfg, logger = console, fetchImpl = fetch }) {
    this.catalog = catalog;
    this.availability = availability;
    this.gateway = gateway;
    this.cfg = cfg;
    this.logger = logger;
    this.fetch = fetchImpl;
    this.running = false;
  }

  enabled() {
    return this.cfg.models.active_probes === true;
  }

  // candidates lists free models on the Zen tier that are due for a check.
  candidates() {
    const ids = new Set([...this.catalog.zen, ...this.catalog.nativeProtocols[TIER_ZEN].keys()]);
    const out = [];
    for (const model of ids) {
      if (!this.catalog.isFreeModel(model)) continue;
      const item = this.availability.get(model);
      if (item.manual) continue;
      if (!item.next_check || Date.parse(item.next_check) <= Date.now()) out.push(model);
    }
    return out.sort();
  }

  async sweep({ force = false } = {}) {
    if (!this.enabled() && !force) return { probed: 0, skipped: 'disabled' };
    if (this.running) return { probed: 0, skipped: 'running' };
    this.running = true;
    let probed = 0;
    try {
      for (const model of this.candidates()) {
        await this.probe(model);
        probed++;
      }
    } finally {
      this.running = false;
    }
    return { probed };
  }

  // probe checks one model through the anonymous lane.
  async probe(model) {
    if (!this.catalog.isFreeModel(model)) return { reason: 'not_free' };
    const protocol = this.catalog.protocolFor(model, TIER_ZEN);
    const lanes = [];
    if (this.cfg.anonymous && this.gateway.anonymousLaneState().allowed) {
      lanes.push({ key: ANONYMOUS_ZEN_KEY, name: 'anonymous', baseUrl: this.cfg.upstream.anonymous });
    }
    if (!lanes.length) {
      this.availability.record(model, { success: false, reason: 'no_probe_channel', channel: '' });
      return { reason: 'no_probe_channel' };
    }
    let unavailableSeen = false;
    let lastReason = 'no_probe_channel';
    for (const lane of lanes) {
      const result = await this.attempt(lane, model, protocol);
      if (result.success) {
        if (lane.name === 'anonymous') this.gateway.noteAnonymousSuccess();
        this.availability.record(model, { success: true, reason: '', channel: lane.name });
        return { success: true, channel: lane.name };
      }
      lastReason = result.reason;
      if (result.reason === 'model_unavailable') unavailableSeen = true;
    }
    this.availability.record(model, { success: false, reason: unavailableSeen ? 'model_unavailable' : lastReason, channel: lanes[lanes.length - 1].name });
    return { success: false, reason: unavailableSeen ? 'model_unavailable' : lastReason };
  }

  async attempt(lane, model, protocol) {
    const v1 = isV1Upstream(lane.baseUrl);
    let body;
    try {
      body = probePayload(model, protocol, '', v1, this.gateway.requestEnvironment);
    } catch {
      return { success: false, reason: 'unsupported_probe' };
    }
    const ids = { session: canonicalSessionId(randomId('availability', 16)), childSession: '', request: randomId('req', 16), message: '', project: randomProjectId(), parentSession: '' };
    const endpoint = this.gateway.endpointFor(lane.baseUrl, protocol);
    const headers = this.gateway.headersFor(lane.baseUrl, protocol, ids, lane.key);
    let response;
    try {
      response = await this.fetch(endpoint, { method: 'POST', headers, body, signal: AbortSignal.timeout(30_000) });
    } catch {
      return { success: false, reason: 'transport_error' };
    }
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      if (isModelUnavailableReason(response.status, text)) return { success: false, reason: 'model_unavailable' };
      if (response.status === 429) return { success: false, reason: 'rate_limited' };
      if (response.status === 401 || response.status === 403) return { success: false, reason: 'auth_error' };
      return { success: false, reason: 'upstream_error' };
    }
    try {
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream')) await collapseStream(response.body, protocol, model);
      else await response.text();
      return { success: true };
    } catch (error) {
      return { success: false, reason: error?.name === 'StreamFailure' ? 'upstream_error' : 'stream_error' };
    }
  }
}
