import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../src/config.mjs';

function base(extra = {}) {
  return { server_keys: ['local-key-1234567890'], anonymous: true, ...extra };
}

test('normalize fills defaults for the API-only build', () => {
  const cfg = normalize(base());
  assert.deepEqual(cfg.server_keys, ['local-key-1234567890']);
  assert.equal(cfg.anonymous, true);
  assert.equal(cfg.upstream.anonymous, 'https://opencode.ai/inference');
  assert.equal(cfg.webui, undefined);
  assert.ok(Object.values(cfg.server_key_metadata)[0].created_at);
});

test('config rejects unknown fields and invalid values', () => {
  assert.throws(() => normalize(base({ bogus: 1 })), /unknown field "bogus"/);
  assert.throws(() => normalize(base({ anonymous: false })), /only serves the anonymous free tier/);
  assert.throws(() => normalize(base({ server_keys: [] })), /at least one local key/);
});

test('removed features are rejected as unknown fields', () => {
  assert.throws(() => normalize(base({ webui: { enabled: true } })), /unknown field "webui"/);
  assert.throws(() => normalize(base({ models: { active_probes: true } })), /unknown field "active_probes"/);
  assert.throws(() => normalize(base({ zen_keys: ['k'] })), /unknown field "zen_keys"/);
  assert.throws(() => normalize(base({ go_keys: ['k'] })), /unknown field "go_keys"/);
  assert.throws(() => normalize(base({ prefer: 'zen' })), /unknown field "prefer"/);
  assert.throws(() => normalize(base({ go_oauth: {} })), /unknown field "go_oauth"/);
  assert.throws(() => normalize(base({ zen_oauth: {} })), /unknown field "zen_oauth"/);
  assert.throws(() => normalize(base({ rotation: { sota: { alias: 'sota', order: [] } } })), /unknown field "rotation"/);
  assert.throws(() => normalize(base({ upstream: { zen: 'https://x.example' } })), /unknown field "zen"/);
});

test('disabled server keys cannot be the only key', () => {
  const cfg = normalize(base());
  const id = Object.keys(cfg.server_key_metadata)[0];
  assert.throws(() => normalize(base({ server_key_metadata: { [id]: { disabled: true } } })), /at least one server key must remain enabled/);
});
