// Environment-variable configuration — the only configuration source. Every
// setting is supplied as an OPENCODE2API_* variable (or read from a .env file
// next to the process cwd); the mapping below converts them into the raw
// config shape that normalize() validates. Real process environment values
// win over .env entries. There is no config file.
import fs from 'node:fs';
import path from 'node:path';
import { ConfigError, normalize } from './config.mjs';

export const ENV_PREFIX = 'OPENCODE2API_';

// scalar maps a variable onto a dotted config path; kind selects the parse.
const SCALARS = [
  ['LISTEN', 'listen', 'string'],
  ['ANONYMOUS', 'anonymous', 'bool'],
  ['UPSTREAM_ANONYMOUS', 'upstream.anonymous', 'string'],
  ['PROMPT_ENVIRONMENT', 'upstream.prompt_environment', 'json'],
  ['RETRY_STREAM_RESUME_ENABLED', 'retry.stream_resume_enabled', 'bool'],
  ['RETRY_STREAM_RESUME_MAX_ATTEMPTS', 'retry.stream_resume_max_attempts', 'int'],
  ['RETRY_STREAM_RESUME_TIMEOUT', 'retry.stream_resume_timeout', 'int'],
  ['MODELS_REFRESH_SECONDS', 'models.refresh_seconds', 'int'],
  ['MODELS_PROTOCOLS', 'models.protocols', 'json'],
  ['MODELS_ALIASES', 'models.aliases', 'json'],
  ['MODELS_STRIP_FREE_SUFFIX', 'models.strip_free_suffix', 'bool'],
  ['MODELS_FREE_ONLY', 'models.free_only', 'bool'],
  ['MODELS_ACTIVE_PROBES', 'models.active_probes', 'bool'],
  ['MODELS_CATALOG', 'models.catalog', 'bool'],
  ['LOG_LEVEL', 'logging.level', 'string'],
  ['LOG_DUMP_REQUEST_BODIES', 'logging.dump_request_bodies', 'bool'],
  ['WEBUI_ENABLED', 'webui.enabled', 'bool'],
  ['WEBUI_SESSION_TTL_MINUTES', 'webui.session_ttl_minutes', 'int'],
  ['REASONING_EFFORT', 'reasoning.effort', 'string'],
  ['REASONING_EFFORT_BY_MODEL', 'reasoning.effort_by_model', 'json'],
];

const LISTS = [
  ['SERVER_KEYS', 'server_keys'],
];

function setPath(target, dotted, value) {
  const keys = dotted.split('.');
  let current = target;
  for (const key of keys.slice(0, -1)) {
    if (typeof current[key] !== 'object' || current[key] === null || Array.isArray(current[key])) current[key] = {};
    current = current[key];
  }
  current[keys[keys.length - 1]] = value;
}

function parseBool(name, value) {
  const lower = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(lower)) return true;
  if (['0', 'false', 'no', 'off', ''].includes(lower)) return false;
  throw new ConfigError(`${name} must be true or false`);
}

function parseIntValue(name, value) {
  const number = Number(value);
  if (!Number.isInteger(number)) throw new ConfigError(`${name} must be an integer`);
  return number;
}

function parseJsonValue(name, value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch (error) {
    throw new ConfigError(`${name} must be valid JSON: ${error.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ConfigError(`${name} must be a JSON object`);
  return parsed;
}

function parseList(value) {
  return value.split(',').map((item) => item.trim()).filter(Boolean);
}

// parseEnvFile reads KEY=VALUE lines, skipping comments and blank lines. Values
// may be single- or double-quoted; an `export ` prefix is accepted. Existing
// process environment variables are never overwritten.
export function parseEnvFile(text) {
  const out = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const index = withoutExport.indexOf('=');
    if (index <= 0) continue;
    const key = withoutExport.slice(0, index).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(index + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"') && value.length >= 2) || (value.startsWith("'") && value.endsWith("'") && value.length >= 2)) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

// loadDotEnv merges a .env file into process.env without overwriting real
// environment values. A missing file is not an error.
export function loadDotEnv(envPath = '.env', env = process.env) {
  let text;
  try {
    text = fs.readFileSync(envPath, 'utf8');
  } catch {
    return;
  }
  for (const [key, value] of Object.entries(parseEnvFile(text))) {
    if (env[key] === undefined) env[key] = value;
  }
}

// envToRaw converts OPENCODE2API_* variables into the raw config shape.
export function envToRaw(env = process.env) {
  const raw = {};
  for (const [suffix, dotted, kind] of SCALARS) {
    const name = ENV_PREFIX + suffix;
    const value = env[name];
    if (value === undefined) continue;
    switch (kind) {
      case 'bool':
        setPath(raw, dotted, parseBool(name, value));
        break;
      case 'int':
        setPath(raw, dotted, parseIntValue(name, value));
        break;
      case 'json':
        setPath(raw, dotted, parseJsonValue(name, value));
        break;
      default:
        setPath(raw, dotted, value);
    }
  }
  for (const [suffix, dotted] of LISTS) {
    const value = env[ENV_PREFIX + suffix];
    if (value === undefined) continue;
    setPath(raw, dotted, parseList(value));
  }
  // Per-key metadata is optional: {"fingerprint-or-key": {"name": ..., "disabled": ...}}
  const metadata = env[ENV_PREFIX + 'SERVER_KEY_METADATA'];
  if (metadata !== undefined) raw.server_key_metadata = parseJsonValue(ENV_PREFIX + 'SERVER_KEY_METADATA', metadata);
  return raw;
}

// loadFromEnv validates the environment configuration. dotenvPath is loaded
// first (without overriding real env vars); cwd anchors relative paths.
export function loadFromEnv({ env = process.env, dotenvPath = '.env', cwd = process.cwd() } = {}) {
  loadDotEnv(path.isAbsolute(dotenvPath) ? dotenvPath : path.resolve(cwd, dotenvPath), env);
  return normalize(envToRaw(env));
}
