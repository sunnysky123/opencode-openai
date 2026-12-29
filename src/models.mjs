// Model discovery and routing: the OpenCode capability/pricing catalog, the
// per-tier /v1/models lists, native protocols per tier, free detection, and
// the route plan for one model given the configured credentials. All state
// is in-memory for the instance lifetime (serverless-friendly, no disk I/O).
import { asArray, asObject, asString, numberAt } from './util.mjs';
import { TIER_GO, TIER_ZEN } from './config.mjs';
import { ANTHROPIC, CHAT, RESPONSES, SYSTEM_ONE, isProtocol } from './protocol/bridge.mjs';

export const CAPABILITIES_URL = 'https://models.opencode.ai/api.json';
export const V1_BASE = 'https://opencode.ai/zen';
export const V2_CLIENT_VERSION = '2.1.1';
export const V1_CLIENT_VERSION = '1.19.3';
export const V1_BUN_VERSION = '1.3.14';
const METADATA_REFRESH_MS = 24 * 3600 * 1000;

export function isV1Upstream(baseUrl) {
  const trimmed = (baseUrl ?? '').trim().replace(/\/+$/, '').toLowerCase();
  return trimmed === V1_BASE.toLowerCase();
}

export function v2UserAgent() {
  return `opencode/latest/${V2_CLIENT_VERSION}/cli`;
}

export function v1UserAgent() {
  return `opencode/${V1_CLIENT_VERSION}`;
}

export function isFreeModelName(model) {
  return (model ?? '').toLowerCase().includes('free');
}

function numberOrNull(object, key) {
  const value = object?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export class PricingRegistry {
  constructor() {
    this.models = new Map();
    this.updatedAt = 0;
  }

  get ready() {
    return this.updatedAt > 0 && this.models.size > 0;
  }

  get stale() {
    return this.ready && Date.now() - this.updatedAt > METADATA_REFRESH_MS;
  }

  // decide reports whether a model counts as free for the anonymous lane.
  decide(model) {
    const nameFree = isFreeModelName(model);
    const fallback = (source) => (nameFree ? { allowed: true, source: 'name_free', known: false } : { allowed: false, source, known: false });
    if (!this.ready) return fallback('metadata_pending');
    const price = this.models.get(model);
    if (!price) return fallback('metadata_model_missing');
    const decision = { allowed: false, source: '', known: true, deprecated: price.deprecated, inputCost: price.input ?? undefined, outputCost: price.output ?? undefined };
    const metadataFree = !price.deprecated && price.input === 0 && price.output === 0;
    if (nameFree || metadataFree) {
      decision.allowed = true;
      decision.source = nameFree && metadataFree ? 'name_and_metadata_free' : nameFree ? 'name_free' : 'metadata_free';
      return decision;
    }
    if (price.deprecated) {
      decision.source = 'metadata_deprecated';
      return decision;
    }
    if (price.input === null || price.output === null) {
      decision.known = false;
      decision.source = 'metadata_cost_unknown';
      return decision;
    }
    decision.source = 'metadata_paid';
    return decision;
  }

  price(model) {
    return this.models.get(model);
  }

  // installLanePrices merges pricing read from lane model lists. Lane data is
  // the primary source; a later catalog refresh may fill gaps but never
  // overwrites a lane-provided price.
  installLanePrices(prices) {
    for (const [id, price] of prices) {
      if (!this.models.has(id)) this.models.set(id, price);
    }
    if (prices.size) this.updatedAt = Date.now();
  }
}

function capabilityTier(providerId, api) {
  const value = `${providerId} ${api ?? ''}`.toLowerCase();
  if (value.includes('opencode-go') || value.includes('/go/')) return TIER_GO;
  if (value.includes('opencode') || value.includes('/zen/')) return TIER_ZEN;
  return '';
}

export function protocolForSdk(npm) {
  const value = (npm ?? '').trim().toLowerCase();
  if (value.includes('anthropic')) return ANTHROPIC;
  if (value === '@ai-sdk/openai' || value.endsWith('/openai')) return RESPONSES;
  if (value.includes('openai-compatible')) return CHAT;
  return '';
}

// decodeCapabilities maps the capability catalog onto per-tier protocols.
export function decodeCapabilities(data) {
  const providers = asObject(data);
  const result = {
    protocols: { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() },
    unsupported: { [TIER_ZEN]: new Set(), [TIER_GO]: new Set() },
    metadata: { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() },
    deprecated: { [TIER_ZEN]: new Set(), [TIER_GO]: new Set() },
  };
  for (const [providerId, rawProvider] of Object.entries(providers)) {
    const provider = asObject(rawProvider);
    const tier = capabilityTier(providerId, asString(provider.api));
    if (!tier) continue;
    for (const [key, rawModel] of Object.entries(asObject(provider.models))) {
      const model = asObject(rawModel);
      const modelId = asString(model.id) || key;
      if (asString(model.status).trim().toLowerCase() === 'deprecated') {
        result.deprecated[tier].add(modelId);
        continue;
      }
      const npm = asString(asObject(model.provider).npm) || asString(provider.npm);
      const protocol = protocolForSdk(npm);
      if (protocol) result.protocols[tier].set(modelId, protocol);
      else result.unsupported[tier].add(modelId);
      const cost = asObject(model.cost);
      const limit = asObject(model.limit);
      result.metadata[tier].set(modelId, {
        id: modelId,
        name: asString(model.name),
        reasoning: model.reasoning === true,
        toolCall: model.tool_call === true,
        attachment: model.attachment === true,
        input: numberOrNull(cost, 'input'),
        output: numberOrNull(cost, 'output'),
        contextWindow: numberAt(limit, 'context'),
        maxOutput: numberAt(limit, 'output'),
        deprecated: false,
      });
    }
  }
  return result;
}

export async function fetchJson(url, headers, fetchImpl = fetch, limit = 64 << 20) {
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > limit) throw new Error(`${url} response exceeds ${limit} bytes`);
  return text;
}

// fetchModels lists a tier's /v1/models with key, returning the full entries
// so protocol, pricing and limits can be read directly from the lane.
export async function fetchModels(baseUrl, key, fetchImpl = fetch) {
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${key}`, 'x-opencode-client': 'cli', 'User-Agent': isV1Upstream(trimmed) ? v1UserAgent() : v2UserAgent() };
  const text = await fetchJson(`${trimmed}/v1/models`, headers, fetchImpl, 8 << 20);
  const payload = JSON.parse(text);
  const entries = asArray(payload.data).map(asObject).filter((item) => asString(item.id));
  if (!entries.length) throw new Error('models endpoint returned an empty list');
  return entries;
}

// protocolForApi maps the lane's recommended_api / api keys onto a wire protocol.
export function protocolForApi(api) {
  switch ((api ?? '').trim().toLowerCase()) {
    case 'chat-completions':
    case 'chat/completions':
      return CHAT;
    case 'responses':
      return RESPONSES;
    case 'messages':
      return ANTHROPIC;
    case 'systemone':
      return SYSTEM_ONE;
    default:
      return '';
  }
}

// laneEntryInfo extracts protocol, pricing and limits from one lane entry.
// The lane list is the primary discovery source: recommended_api names the
// native protocol directly and cost carries the free-tier signal.
export function laneEntryInfo(entry) {
  const id = asString(entry.id);
  const apiKeys = Object.keys(asObject(entry.api));
  const recommended = asString(entry.recommended_api);
  const protocol = protocolForApi(recommended) || protocolForApi(apiKeys[0]) || '';
  const text = asObject(asObject(entry.cost).text);
  const input = numberOrNull(asObject(text.input), 'price');
  const output = numberOrNull(asObject(text.output), 'price');
  const cacheRead = numberOrNull(asObject(asObject(text.input).cache), 'read');
  const cacheWrite = numberOrNull(asObject(asObject(text.input).cache), 'write');
  const limit = asObject(entry.limit);
  const capabilities = asObject(entry.capabilities);
  return {
    id,
    name: asString(entry.name) || id,
    protocol,
    reasoning: asObject(capabilities.reasoning).supported === true,
    toolCall: asObject(capabilities.tools).supported === true,
    attachment: entry.attachment === true,
    input,
    output,
    cacheRead,
    cacheWrite,
    contextWindow: numberAt(limit, 'context'),
    maxInput: numberAt(limit, 'input'),
    maxOutput: numberAt(limit, 'output'),
    deprecated: asString(entry.status).trim().toLowerCase() === 'deprecated' || entry.deprecated === true,
  };
}

// decodeLaneEntries turns a lane's model list into the per-tier discovery
// shape: protocols, unsupported set and metadata, plus the model ID list.
export function decodeLaneEntries(entries) {
  const ids = [];
  const protocols = new Map();
  const unsupported = new Set();
  const metadata = new Map();
  const deprecated = new Set();
  const prices = new Map();
  for (const entry of entries) {
    const info = laneEntryInfo(entry);
    if (!info.id) continue;
    if (info.deprecated) {
      deprecated.add(info.id);
      continue;
    }
    ids.push(info.id);
    if (info.protocol) protocols.set(info.id, info.protocol);
    else unsupported.add(info.id);
    metadata.set(info.id, info);
    prices.set(info.id, {
      id: info.id,
      input: info.input,
      output: info.output,
      cacheRead: info.cacheRead,
      cacheWrite: info.cacheWrite,
      contextWindow: info.contextWindow,
      maxInput: info.maxInput,
      maxOutput: info.maxOutput,
      deprecated: false,
    });
  }
  return { ids, protocols, unsupported, metadata, deprecated, prices };
}

export class ModelCatalog {
  constructor({ overrides = {}, pricing, availability = null } = {}) {
    this.overrides = new Map(Object.entries(overrides).filter(([model, protocol]) => model && isProtocol(protocol)));
    this.pricing = pricing;
    this.availability = availability;
    this.zen = new Set();
    this.go = new Set();
    this.nativeProtocols = { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() };
    this.unsupported = { [TIER_ZEN]: new Set(), [TIER_GO]: new Set() };
    this.metadata = { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() };
    this.updatedAt = 0;
    this.refreshSeconds = 300;
    this.freeOnly = false;
    this.aliases = new Map();
    this.stripFreeSuffix = false;
  }

  isDisabled(model) {
    return this.availability ? this.availability.disabled(model) : false;
  }

  setAliases(aliases, stripFreeSuffix) {
    this.aliases = new Map(Object.entries(aliases ?? {}));
    this.stripFreeSuffix = stripFreeSuffix === true;
  }

  // replace installs a discovery result. zen/go are per-tier lane discovery
  // results (from decodeLaneEntries); capabilities is the optional decoded
  // capability catalog used only to fill gaps and mark deprecated models.
  replace({ zen = null, go = null, capabilities = null }) {
    const lanes = { [TIER_ZEN]: zen, [TIER_GO]: go };
    this.zen = new Set(zen?.ids ?? []);
    this.go = new Set(go?.ids ?? []);
    this.nativeProtocols = { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() };
    this.unsupported = { [TIER_ZEN]: new Set(), [TIER_GO]: new Set() };
    this.metadata = { [TIER_ZEN]: new Map(), [TIER_GO]: new Map() };
    for (const tier of [TIER_ZEN, TIER_GO]) {
      const lane = lanes[tier];
      if (lane) {
        this.nativeProtocols[tier] = new Map(lane.protocols);
        this.unsupported[tier] = new Set(lane.unsupported);
        this.metadata[tier] = new Map(lane.metadata);
      }
      if (capabilities) {
        // The catalog fills gaps the lane list did not cover and marks
        // deprecated models; the lane's own protocol wins where both exist.
        for (const [model, protocol] of capabilities.protocols[tier]) {
          if (capabilities.deprecated[tier].has(model)) continue;
          if (!this.nativeProtocols[tier].has(model)) this.nativeProtocols[tier].set(model, protocol);
        }
        for (const model of capabilities.unsupported[tier]) {
          if (!this.nativeProtocols[tier].has(model)) this.unsupported[tier].add(model);
        }
        for (const [model, meta] of capabilities.metadata[tier]) {
          if (!this.metadata[tier].has(model)) this.metadata[tier].set(model, meta);
        }
        for (const model of capabilities.deprecated[tier]) {
          this.nativeProtocols[tier].delete(model);
          this.unsupported[tier].delete(model);
          this.metadata[tier].delete(model);
          this.zen.delete(model);
          this.go.delete(model);
        }
      }
    }
    this.updatedAt = Date.now();
  }

  get stale() {
    return this.updatedAt > 0 && Date.now() - this.updatedAt > Math.max(2 * this.refreshSeconds * 1000, 60_000);
  }

  protocolFor(model, tier) {
    return this.overrides.get(model) || this.nativeProtocols[tier]?.get(model) || CHAT;
  }

  tierSupported(model, tier) {
    if (this.overrides.has(model)) return true;
    if (this.unsupported[tier]?.has(model)) return false;
    return true;
  }

  get catalogPending() {
    return this.zen.size === 0 && this.go.size === 0 && this.nativeProtocols[TIER_ZEN].size === 0 && this.nativeProtocols[TIER_GO].size === 0;
  }

  anonymousDecision(model) {
    if (this.pricing) return this.pricing.decide(model);
    return isFreeModelName(model) ? { allowed: true, source: 'name_fallback_metadata_pending', known: false } : { allowed: false, source: 'metadata_pending', known: false };
  }

  isFreeModel(model) {
    return this.anonymousDecision(model).allowed;
  }

  // resolveAlias maps a client-facing name onto its upstream ID.
  resolveAlias(requested) {
    const explicit = this.aliases.get(requested);
    if (explicit) return [explicit, true];
    if (this.stripFreeSuffix) {
      const [base, found] = stripSuffix(requested, '-free');
      if (found && !this.isKnownId(base) && !this.aliases.has(base)) return [`${base}-free`, true];
    }
    return [requested, false];
  }

  isKnownId(model) {
    return this.zen.has(model) || this.go.has(model) || this.nativeProtocols[TIER_ZEN].has(model) || this.nativeProtocols[TIER_GO].has(model) || this.overrides.has(model) || isFreeModelName(model);
  }

  known(model) {
    return this.isKnownId(model) || [...this.aliases.values()].includes(model);
  }

  freeOnlyError(model) {
    if (!this.freeOnly) return null;
    if (this.isFreeModel(model)) return null;
    return Object.assign(new Error(`model "${model}" is not a free model and models.free_only is enabled`), { status: 404, type: 'model_not_found' });
  }

  // route builds the plan for one model. Only the anonymous free lane exists.
  route(model, { hasAnonymous }) {
    if (this.isDisabled(model)) return Object.assign(new Error(`model "${model}" is disabled after a failed availability check; restore it via /api/models/restore`), { status: 404, type: 'model_not_found' });
    const freeError = this.freeOnlyError(model);
    if (freeError) return freeError;
    const decision = this.anonymousDecision(model);
    const zenSupported = this.overrides.has(model) || !this.unsupported[TIER_ZEN].has(model);
    const advertised = this.catalogPending || this.zen.has(model) || this.go.has(model);
    if (hasAnonymous && decision.allowed && zenSupported && advertised) {
      const protocol = this.protocolFor(model, TIER_ZEN);
      return { id: model, tier: TIER_ZEN, protocol, protocols: { [TIER_ZEN]: protocol }, anonymous: true, keyTiers: [] };
    }
    if (!this.known(model)) return Object.assign(new Error(`model "${model}" is not a known model`), { status: 404, type: 'model_not_found' });
    return Object.assign(new Error(`model "${model}" is not a free model; this build only serves the anonymous free tier`), { status: 410, type: 'model_gone' });
  }

  // list returns the routable models with their public names and metadata.
  list({ hasAnonymous }) {
    const ids = new Set([...this.zen, ...this.go]);
    if (this.catalogPending) for (const tier of [TIER_ZEN, TIER_GO]) for (const model of this.nativeProtocols[tier].keys()) ids.add(model);
    const out = [];
    const seen = new Set();
    const push = (publicName, upstreamId) => {
      if (seen.has(publicName)) return;
      const route = this.route(upstreamId, { hasAnonymous });
      if (route instanceof Error) return;
      seen.add(publicName);
      const meta = this.metadataFor(upstreamId);
      const tier = route.anonymous ? TIER_ZEN : route.tier;
      out.push({
        id: publicName,
        object: 'model',
        created: Math.floor(this.updatedAt / 1000) || Math.floor(Date.now() / 1000),
        owned_by: 'opencode',
        upstream_id: upstreamId,
        native_protocol: this.protocolFor(upstreamId, tier),
        native_protocols: Object.fromEntries(Object.entries(route.protocols).map(([key, value]) => [key, value])),
        supported_endpoints: Object.values(route.protocols).map((protocol) => protocolPathName(protocol)),
        anonymous: route.anonymous,
        tiers: route.keyTiers,
        ...meta,
      });
    };
    for (const model of [...ids].sort()) push(model, model);
    for (const [publicName, upstreamId] of [...this.aliases.entries()].sort((a, b) => a[0].localeCompare(b[0]))) push(publicName, upstreamId);
    if (this.stripFreeSuffix) {
      for (const model of [...ids].sort()) {
        if (!model.endsWith('-free')) continue;
        const base = model.slice(0, -5);
        if (!base || this.isKnownId(base) || this.aliases.has(base)) continue;
        push(base, model);
      }
    }
    return out;
  }

  metadataFor(model) {
    const zen = this.metadata[TIER_ZEN].get(model);
    const go = this.metadata[TIER_GO].get(model);
    const price = this.pricing?.price(model);
    const merged = { ...(zen ?? {}), ...(go ?? {}) };
    return {
      name: merged.name || model,
      reasoning: merged.reasoning ?? false,
      tool_call: merged.tool_call ?? false,
      attachment: merged.attachment ?? false,
      context_window: merged.contextWindow || price?.contextWindow || 0,
      max_output_tokens: merged.maxOutput || price?.maxOutput || 0,
      cost: price ? { input: price.input, output: price.output, cache_read: price.cacheRead, cache_write: price.cacheWrite } : { input: merged.input ?? null, output: merged.output ?? null },
      free: this.isFreeModel(model),
    };
  }

  snapshot({ hasAnonymous } = {}) {
    const supported = (model) => this.tierSupported(model, TIER_ZEN) || this.tierSupported(model, TIER_GO);
    const zen = [...this.zen].filter(supported).length;
    const go = [...this.go].filter(supported).length;
    const exposed = hasAnonymous === undefined ? zen + go : this.list({ hasAnonymous }).length;
    return { zen, go, total: new Set([...this.zen, ...this.go]).size, exposed, updated_at: this.updatedAt ? new Date(this.updatedAt).toISOString() : undefined, stale: this.stale };
  }
}

function stripSuffix(value, suffix) {
  return value.endsWith(suffix) && value.length > suffix.length ? [value.slice(0, -suffix.length), true] : [value, false];
}

function protocolPathName(protocol) {
  return { [CHAT]: '/v1/chat/completions', [RESPONSES]: '/v1/responses', [ANTHROPIC]: '/v1/messages', [SYSTEM_ONE]: '/v1/systemone' }[protocol] ?? '/v1/chat/completions';
}

export { stripSuffix, TIER_ZEN, TIER_GO };
