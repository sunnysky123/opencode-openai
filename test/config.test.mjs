import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize } from '../src/config.mjs';

function base(extra = {}) {
  return { server_keys: ['local-key-1234567890'], zen_keys: ['sk-zen-test-key'], ...extra };
}

test('normalize fills defaults for the API-only build', () => {
  const cfg = normalize(base());
  assert.deepEqual(cfg.server_keys, ['local-key-1234567890']);
  assert.deepEqual(cfg.zen_keys, ['sk-zen-test-key']);
  assert.equal(cfg.upstream.zen, 'https://opencode.ai/zen');
  assert.equal(cfg.anonymous, undefined);
  assert.equal(cfg.webui, undefined);
  assert.ok(Object.values(cfg.server_key_metadata)[0].created_at);
});

test('config rejects unknown fields and invalid values', () => {
  assert.throws(() => normalize(base({ bogus: 1 })), /unknown field "bogus"/);
  assert.throws(() => normalize(base({ server_keys: [] })), /at least one local key/);
  assert.throws(() => normalize(base({ zen_keys: [] })), /at least one OpenCode Zen API key/);
  assert.throws(() => normalize(base({ upstream: { zen: 'not-a-url' } })), /upstream.zen must be an http or https URL/);
});

test('zen keys are trimmed, deduplicated and must be strings', () => {
  const cfg = normalize(base({ zen_keys: [' sk-a ', 'sk-b', 'sk-a', ''] }));
  assert.deepEqual(cfg.zen_keys, ['sk-a', 'sk-b']);
  assert.throws(() => normalize(base({ zen_keys: 'sk-a' })), /zen_keys must be an array/);
  assert.throws(() => normalize(base({ zen_keys: [1] })), /zen_keys must contain strings/);
});

test('removed features are rejected as unknown fields', () => {
  assert.throws(() => normalize(base({ webui: { enabled: true } })), /unknown field "webui"/);
  assert.throws(() => normalize(base({ models: { active_probes: true } })), /unknown field "active_probes"/);
  assert.throws(() => normalize(base({ anonymous: true })), /unknown field "anonymous"/);
  assert.throws(() => normalize(base({ go_keys: ['k'] })), /unknown field "go_keys"/);
  assert.throws(() => normalize(base({ prefer: 'zen' })), /unknown field "prefer"/);
  assert.throws(() => normalize(base({ go_oauth: {} })), /unknown field "go_oauth"/);
  assert.throws(() => normalize(base({ zen_oauth: {} })), /unknown field "zen_oauth"/);
  assert.throws(() => normalize(base({ rotation: { sota: { alias: 'sota', order: [] } } })), /unknown field "rotation"/);
  assert.throws(() => normalize(base({ upstream: { anonymous: 'https://x.example' } })), /unknown field "anonymous"/);
});

test('prompt_environment validates fields for free-model shaping', () => {
  const cfg = normalize(base({ upstream: { prompt_environment: { platform: 'win32', is_git_repo: true } } }));
  assert.equal(cfg.upstream.prompt_environment.platform, 'win32');
  assert.throws(() => normalize(base({ upstream: { prompt_environment: { platform: 'solaris' } } })), /platform must be linux, darwin, win32, windows, or empty/);
  assert.throws(() => normalize(base({ upstream: { prompt_environment: { is_git_repo: 'yes' } } })), /is_git_repo must be a boolean/);
});

test('disabled server keys cannot be the only key', () => {
  const cfg = normalize(base());
  const id = Object.keys(cfg.server_key_metadata)[0];
  assert.throws(() => normalize(base({ server_key_metadata: { [id]: { disabled: true } } })), /at least one server key must remain enabled/);
});
