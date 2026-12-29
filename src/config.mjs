// Configuration validation and normalization. Configuration comes exclusively
// from OPENCODE2API_* environment variables (see env.mjs); there is no config
// file. Unknown fields and invalid values are rejected so a typo never
// silently disables a feature.
import crypto from 'node:crypto';
import { asObject, asString, isObject } from './util.mjs';

export const PROTOCOLS = ['chat', 'responses', 'anthropic', 'systemone'];
export const EFFORTS = ['', 'auto', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'none'];
export const TIER_ZEN = 'zen';
export const TIER_GO = 'go';
export const ANONYMOUS_UPSTREAM = 'https://opencode.ai/inference';

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

export const DEFAULTS = Object.freeze({
  listen: '127.0.0.1:8080',
  server_keys: [],
  server_key_metadata: {},
  anonymous: true,
  upstream: { anonymous: ANONYMOUS_UPSTREAM, prompt_environment: {} },
  retry: { stream_resume_enabled: false, stream_resume_max_attempts: 1, stream_resume_timeout: 60 },
  models: { refresh_seconds: 300, protocols: {}, aliases: {}, strip_free_suffix: false, free_only: false, active_probes: false, catalog: false },
  logging: { level: 'info', dump_request_bodies: false },
  webui: { enabled: true, session_ttl_minutes: 720 },
  reasoning: { effort: '', effort_by_model: {} },
});

function merge(base, overlay) {
  const out = { ...base };
  if (!isObject(overlay)) return out;
  for (const [key, value] of Object.entries(overlay)) {
    if (isObject(value) && isObject(base?.[key]) && !Array.isArray(base[key])) {
      out[key] = merge(base[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

const KNOWN_TOP = new Set(Object.keys(DEFAULTS));
const KNOWN = {
  upstream: ['anonymous', 'prompt_environment'],
  retry: ['stream_resume_enabled', 'stream_resume_max_attempts', 'stream_resume_timeout'],
  models: ['refresh_seconds', 'protocols', 'aliases', 'strip_free_suffix', 'free_only', 'active_probes', 'catalog'],
  logging: ['level', 'dump_request_bodies'],
  webui: ['enabled', 'session_ttl_minutes'],
  reasoning: ['effort', 'effort_by_model'],
};

function rejectUnknown(raw, where, allowed) {
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) throw new ConfigError(`${where}contains unknown field "${key}"`);
  }
}

function trimList(list, name) {
  if (!Array.isArray(list)) throw new ConfigError(`${name} must be an array`);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') throw new ConfigError(`${name} must contain strings`);
    const value = item.trim();
    if (!value || seen.has(value)) continue;
    seen.add(value);
    out.push(value);
  }
  return out;
}

function validateEffort(name, value) {
  if (!EFFORTS.includes(value)) {
    throw new ConfigError(`${name} must be one of auto, minimal, low, medium, high, xhigh, max, none, or empty to disable the override`);
  }
}

function normalizeAliases(cfg) {
  const aliases = cfg.models.aliases;
  if (!isObject(aliases)) throw new ConfigError('models.aliases must be an object');
  const out = {};
  const control = /[\u0000-\u001f\u007f-\u009f]/;
  for (const [rawPublic, rawModel] of Object.entries(aliases)) {
    if (control.test(rawPublic) || control.test(asString(rawModel))) throw new ConfigError('models.aliases must contain nonempty names without control characters');
    const publicName = rawPublic.trim();
    const model = asString(rawModel).trim();
    if (!publicName || !model) throw new ConfigError('models.aliases must contain nonempty names');
    if (out[publicName] !== undefined && out[publicName] !== model) throw new ConfigError('models.aliases contains conflicting entries for the same public name');
    out[publicName] = model;
  }
  const known = new Set(Object.values(out));
  for (const model of Object.keys(cfg.models.protocols)) known.add(model);
  for (const [publicName, model] of Object.entries(out)) {
    if (publicName !== model && known.has(publicName)) throw new ConfigError(`models.aliases public name "${publicName}" shadows an upstream model ID`);
  }
  cfg.models.aliases = out;
}

function normalizeReasoning(cfg) {
  const reasoning = cfg.reasoning;
  reasoning.effort = asString(reasoning.effort).trim().toLowerCase();
  validateEffort('reasoning.effort', reasoning.effort);
  const byModel = {};
  if (isObject(reasoning.effort_by_model)) {
    for (const [rawModel, rawEffort] of Object.entries(reasoning.effort_by_model)) {
      const model = rawModel.trim();
      if (!model) throw new ConfigError('reasoning.effort_by_model must not contain an empty model ID');
      const effort = asString(rawEffort).trim().toLowerCase();
      validateEffort(`reasoning.effort_by_model["${model}"]`, effort);
      if (byModel[model] !== undefined && byModel[model] !== effort) throw new ConfigError('reasoning.effort_by_model contains conflicting entries for the same model ID');
      byModel[model] = effort;
    }
  }
  reasoning.effort_by_model = byModel;
}

function validateUrl(name, value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new ConfigError(`${name} must be an http or https URL`);
  }
  if (!parsed.host || !['http:', 'https:'].includes(parsed.protocol)) throw new ConfigError(`${name} must be an http or https URL`);
}

function normalizeServerKeys(cfg) {
  const metadata = {};
  let keys;
  if (Array.isArray(cfg.server_keys) && cfg.server_keys.every((key) => typeof key === 'string')) {
    keys = trimList(cfg.server_keys, 'server_keys');
  } else if (Array.isArray(cfg.server_keys)) {
    keys = [];
    for (const entry of cfg.server_keys) {
      if (!isObject(entry)) throw new ConfigError('server_keys entries must be strings or objects');
      const key = asString(entry.key).trim();
      if (!key || keys.includes(key)) continue;
      keys.push(key);
      metadata[fingerprint(key)] = { name: asString(entry.name), disabled: entry.enabled === false, created_at: entry.created_at ?? new Date().toISOString() };
    }
  } else {
    throw new ConfigError('server_keys must be an array');
  }
  // Metadata is keyed by fingerprint; a stored entry whose key was removed is dropped.
  const stored = isObject(cfg.server_key_metadata) ? cfg.server_key_metadata : {};
  for (const key of keys) {
    const id = fingerprint(key);
    if (!metadata[id]) {
      const existing = isObject(stored[id]) ? stored[id] : {};
      metadata[id] = { name: asString(existing.name), disabled: existing.disabled === true, created_at: existing.created_at ?? new Date().toISOString() };
    }
  }
  cfg.server_keys = keys;
  cfg.server_key_metadata = metadata;
}

// normalize validates raw (already JSON-parsed) and returns a frozen-shape
// configuration with defaults filled in. It mutates and returns cfg.
export function normalize(raw) {
  if (!isObject(raw)) throw new ConfigError('configuration must be a JSON object');
  rejectUnknown(raw, '', KNOWN_TOP);
  for (const [section, fields] of Object.entries(KNOWN)) {
    if (isObject(raw[section])) rejectUnknown(raw[section], `${section}.`, new Set(fields));
  }
  const cfg = merge(DEFAULTS, raw);
  normalizeServerKeys(cfg);
  cfg.anonymous = cfg.anonymous !== false;
  cfg.listen = asString(cfg.listen).trim();
  if (!cfg.listen) throw new ConfigError('listen must not be empty');
  cfg.upstream = merge(DEFAULTS.upstream, cfg.upstream);
  cfg.upstream.anonymous = asString(cfg.upstream.anonymous).trim();
  if (!cfg.upstream.anonymous) cfg.upstream.anonymous = ANONYMOUS_UPSTREAM;
  validateUrl('upstream.anonymous', cfg.upstream.anonymous);
  const environment = cfg.upstream.prompt_environment;
  if (!isObject(environment)) throw new ConfigError('upstream.prompt_environment must be an object');
  for (const field of ['working_directory', 'workspace_root', 'platform', 'is_git_repo']) {
    if (environment[field] === undefined) continue;
    if (field === 'is_git_repo') {
      if (typeof environment[field] !== 'boolean') throw new ConfigError('upstream.prompt_environment.is_git_repo must be a boolean');
      continue;
    }
    const value = asString(environment[field]);
    if (/[\u0000-\u001f\u007f<>]/.test(value)) throw new ConfigError(`upstream.prompt_environment.${field} must not contain control characters, line separators, or angle brackets`);
    if (field === 'platform' && !['', 'linux', 'darwin', 'win32', 'windows'].includes(value)) throw new ConfigError('upstream.prompt_environment.platform must be linux, darwin, win32, windows, or empty');
  }
  if (!cfg.server_keys.length) throw new ConfigError('server_keys must contain at least one local key');
  if (!cfg.server_keys.some((key) => serverKeyEnabled(cfg, key))) throw new ConfigError('at least one server key must remain enabled');
  if (!cfg.anonymous) throw new ConfigError('this build only serves the anonymous free tier; anonymous must not be disabled');
  cfg.retry = merge(DEFAULTS.retry, cfg.retry);
  cfg.retry.stream_resume_enabled = cfg.retry.stream_resume_enabled === true;
  if (!(cfg.retry.stream_resume_max_attempts >= 1 && cfg.retry.stream_resume_max_attempts <= 10)) throw new ConfigError('retry.stream_resume_max_attempts must be between 1 and 10');
  if (!(cfg.retry.stream_resume_timeout >= 1 && cfg.retry.stream_resume_timeout <= 86400)) throw new ConfigError('retry.stream_resume_timeout must be between 1 and 86400 seconds');
  cfg.models = merge(DEFAULTS.models, cfg.models);
  if (!(cfg.models.refresh_seconds >= 1)) throw new ConfigError('models.refresh_seconds must be at least 1');
  cfg.models.active_probes = cfg.models.active_probes === true;
  cfg.models.catalog = cfg.models.catalog === true;
  cfg.models.strip_free_suffix = cfg.models.strip_free_suffix === true;
  cfg.models.free_only = cfg.models.free_only === true;
  if (!isObject(cfg.models.protocols)) throw new ConfigError('models.protocols must be an object');
  for (const [model, protocol] of Object.entries(cfg.models.protocols)) {
    if (!model || !PROTOCOLS.includes(protocol)) throw new ConfigError(`models.protocols contains invalid mapping "${model}": "${protocol}"`);
  }
  if (!isObject(cfg.models.aliases)) throw new ConfigError('models.aliases must be an object');
  cfg.logging = merge(DEFAULTS.logging, cfg.logging);
  if (!['debug', 'info', 'warn', 'error'].includes(cfg.logging.level)) throw new ConfigError('logging.level must be debug, info, warn, or error');
  cfg.logging.dump_request_bodies = cfg.logging.dump_request_bodies === true;
  cfg.webui = merge(DEFAULTS.webui, cfg.webui);
  cfg.webui.enabled = cfg.webui.enabled !== false;
  if (cfg.webui.enabled) {
    if (!(cfg.webui.session_ttl_minutes >= 5 && cfg.webui.session_ttl_minutes <= 10080)) throw new ConfigError('webui.session_ttl_minutes must be between 5 and 10080');
  }
  cfg.reasoning = merge(DEFAULTS.reasoning, cfg.reasoning);
  normalizeReasoning(cfg);
  normalizeAliases(cfg);
  return cfg;
}

export function serverKeyEnabled(cfg, key) {
  return cfg.server_key_metadata?.[fingerprint(key)]?.disabled !== true;
}

export function keyFingerprint(key) {
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

const fingerprint = keyFingerprint;

export function forcedEffort(cfg, model) {
  const byModel = cfg.reasoning.effort_by_model;
  if (Object.prototype.hasOwnProperty.call(byModel, model)) return byModel[model];
  return cfg.reasoning.effort;
}

// serialize renders a configuration as indented JSON (used for in-memory
// cloning and the read-only admin view; nothing is written to disk).
export function serialize(cfg) {
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

export function parseListen(address) {
  const match = /^(?:\[([^\]]+)\]|([^:]*)):(\d+)$/.exec(address);
  if (!match) throw new ConfigError(`listen address "${address}" must be host:port`);
  return { host: match[1] ?? match[2] ?? '0.0.0.0', port: Number(match[3]) };
}
