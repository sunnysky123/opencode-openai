import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envToRaw, loadDotEnv, loadFromEnv, parseEnvFile } from '../src/env.mjs';
import { ConfigError } from '../src/config.mjs';

const BASE = {
  OPENCODE2API_SERVER_KEYS: 'local-key-1234567890',
  OPENCODE2API_ZEN_KEYS: 'sk-zen-test-key',
};

test('env maps scalars, lists, bools, ints and JSON into the config shape', () => {
  const cfg = loadFromEnv({
    env: {
      ...BASE,
      OPENCODE2API_LISTEN: '0.0.0.0:9000',
      OPENCODE2API_ZEN_KEYS: 'sk-a, sk-b',
      OPENCODE2API_MODELS_REFRESH_SECONDS: '120',
      OPENCODE2API_MODELS_FREE_ONLY: '1',
      OPENCODE2API_MODELS_ALIASES: '{"beam-pro":"beam"}',
      OPENCODE2API_REASONING_EFFORT_BY_MODEL: '{"m":"max"}',
      OPENCODE2API_LOG_LEVEL: 'debug',
    },
    dotenvPath: path.join(os.tmpdir(), 'no-such-env-file'),
  });
  assert.equal(cfg.listen, '0.0.0.0:9000');
  assert.deepEqual(cfg.zen_keys, ['sk-a', 'sk-b']);
  assert.equal(cfg.models.refresh_seconds, 120);
  assert.equal(cfg.models.free_only, true);
  assert.deepEqual(cfg.models.aliases, { 'beam-pro': 'beam' });
  assert.deepEqual(cfg.reasoning.effort_by_model, { m: 'max' });
  assert.equal(cfg.logging.level, 'debug');
});

test('bool parsing accepts common spellings and rejects garbage', () => {
  for (const [value, expected] of [['true', true], ['1', true], ['yes', true], ['on', true], ['false', false], ['0', false], ['no', false], ['off', false]]) {
    const raw = envToRaw({ OPENCODE2API_MODELS_FREE_ONLY: value });
    assert.equal(raw.models.free_only, expected, value);
  }
  assert.throws(() => envToRaw({ OPENCODE2API_MODELS_FREE_ONLY: 'maybe' }), ConfigError);
  assert.throws(() => envToRaw({ OPENCODE2API_MODELS_REFRESH_SECONDS: '1.5' }), ConfigError);
  assert.throws(() => envToRaw({ OPENCODE2API_MODELS_ALIASES: 'not json' }), ConfigError);
  assert.throws(() => envToRaw({ OPENCODE2API_MODELS_ALIASES: '[1]' }), ConfigError);
});

test('missing server key or zen key fails validation', () => {
  assert.throws(() => loadFromEnv({ env: { OPENCODE2API_ZEN_KEYS: 'sk-a' }, dotenvPath: path.join(os.tmpdir(), 'no-such-env-file') }), /at least one local key/);
  assert.throws(() => loadFromEnv({ env: { OPENCODE2API_SERVER_KEYS: 'local-key-1234567890' }, dotenvPath: path.join(os.tmpdir(), 'no-such-env-file') }), /at least one OpenCode Zen API key/);
});

test('removed anonymous and go-tier variables are ignored, not mapped', () => {
  const raw = envToRaw({ ...BASE, OPENCODE2API_ANONYMOUS: 'true', OPENCODE2API_UPSTREAM_ANONYMOUS: 'https://x.example', OPENCODE2API_GO_KEYS: 'c', OPENCODE2API_PREFER: 'zen', OPENCODE2API_GO_OAUTH: '{}', OPENCODE2API_ZEN_OAUTH: '{}' });
  assert.equal(raw.anonymous, undefined);
  assert.equal(raw.upstream, undefined);
  assert.equal(raw.go_keys, undefined);
  assert.equal(raw.prefer, undefined);
  assert.equal(raw.go_oauth, undefined);
  assert.equal(raw.zen_oauth, undefined);
});

test('.env parsing handles comments, quotes and export prefixes', () => {
  const parsed = parseEnvFile(`
# comment
OPENCODE2API_LISTEN=127.0.0.1:1234
export OPENCODE2API_SERVER_KEYS="a,b"
OPENCODE2API_ZEN_KEYS='sk-a,sk-b'
BAD LINE
EMPTY=
`);
  assert.equal(parsed.OPENCODE2API_LISTEN, '127.0.0.1:1234');
  assert.equal(parsed.OPENCODE2API_SERVER_KEYS, 'a,b');
  assert.equal(parsed.OPENCODE2API_ZEN_KEYS, 'sk-a,sk-b');
  assert.equal(parsed.EMPTY, '');
  assert.equal(parsed['BAD LINE'], undefined);
});

test('loadDotEnv never overwrites real environment values', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oc2a-env-'));
  const file = path.join(dir, '.env');
  fs.writeFileSync(file, 'OPENCODE2API_LISTEN=from-file:1\nOPENCODE2API_ZEN_KEYS=sk-from-file\n');
  const env = { OPENCODE2API_LISTEN: 'from-real-env:2' };
  loadDotEnv(file, env);
  assert.equal(env.OPENCODE2API_LISTEN, 'from-real-env:2');
  assert.equal(env.OPENCODE2API_ZEN_KEYS, 'sk-from-file');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('removed WebUI variables are ignored, not mapped', () => {
  const raw = envToRaw({ ...BASE, OPENCODE2API_WEBUI_ENABLED: 'true', OPENCODE2API_WEBUI_SESSION_TTL_MINUTES: '60', OPENCODE2API_MODELS_ACTIVE_PROBES: 'true' });
  assert.equal(raw.webui, undefined);
  assert.equal(raw.models, undefined);
  const cfg = loadFromEnv({ env: { ...BASE, OPENCODE2API_WEBUI_ENABLED: 'true' }, dotenvPath: path.join(os.tmpdir(), 'no-such-env-file') });
  assert.equal(cfg.webui, undefined);
});
