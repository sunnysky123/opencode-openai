import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalize, serialize } from '../src/config.mjs';
import { configView, serverKeyLogin } from '../src/admin/admin.mjs';

function base(extra = {}) {
  return { server_keys: ['local-key-1234567890'], anonymous: true, ...extra };
}

test('normalize fills defaults without any WebUI credential', () => {
  const cfg = normalize(base());
  assert.deepEqual(cfg.server_keys, ['local-key-1234567890']);
  assert.equal(cfg.anonymous, true);
  assert.equal(cfg.upstream.anonymous, 'https://opencode.ai/inference');
  assert.equal(cfg.webui.enabled, true);
  assert.equal(cfg.webui.password, undefined);
  assert.equal(cfg.webui.username, undefined);
  assert.ok(Object.values(cfg.server_key_metadata)[0].created_at);
});

test('config rejects unknown fields and invalid values', () => {
  assert.throws(() => normalize(base({ bogus: 1 })), /unknown field "bogus"/);
  assert.throws(() => normalize(base({ webui: { password: 'whatever' } })), /unknown field "password"/);
  assert.throws(() => normalize(base({ anonymous: false })), /only serves the anonymous free tier/);
  assert.throws(() => normalize(base({ server_keys: [] })), /at least one local key/);
});

test('keyed tiers, OAuth and rotation were removed and are rejected as unknown', () => {
  assert.throws(() => normalize(base({ zen_keys: ['k'] })), /unknown field "zen_keys"/);
  assert.throws(() => normalize(base({ go_keys: ['k'] })), /unknown field "go_keys"/);
  assert.throws(() => normalize(base({ prefer: 'zen' })), /unknown field "prefer"/);
  assert.throws(() => normalize(base({ go_oauth: {} })), /unknown field "go_oauth"/);
  assert.throws(() => normalize(base({ zen_oauth: {} })), /unknown field "zen_oauth"/);
  assert.throws(() => normalize(base({ rotation: { sota: { alias: 'sota', order: [] } } })), /unknown field "rotation"/);
  assert.throws(() => normalize(base({ upstream: { zen: 'https://x.example' } })), /unknown field "zen"/);
});

test('config view masks secrets and reports the read-only env source', () => {
  const cfg = normalize(base());
  const view = configView(cfg, {});
  assert.ok(view.server_keys[0].value.includes('…'));
  assert.equal(view.webui.auth, 'server_keys');
  assert.equal(view.effective.config_source, 'env');
  assert.equal(view.effective.read_only, true);
});

test('WebUI login accepts enabled server keys only', () => {
  const cfg = normalize(base({ server_keys: ['key-one-1234567890', 'key-two-1234567890'], server_key_metadata: {} }));
  const idOne = serverKeyLogin(cfg, 'key-one-1234567890');
  assert.ok(idOne);
  assert.equal(serverKeyLogin(cfg, 'key-two-1234567890') !== idOne, true);
  assert.equal(serverKeyLogin(cfg, 'wrong-key'), null);
  assert.equal(serverKeyLogin(cfg, ''), null);
  // A disabled key is refused even though it is configured.
  const disabled = normalize(base());
  disabled.server_key_metadata[Object.keys(disabled.server_key_metadata)[0]].disabled = true;
  assert.equal(serverKeyLogin(disabled, 'local-key-1234567890'), null);
});

test('serialize emits plain JSON that normalize accepts again', () => {
  const cfg = normalize(base());
  const text = serialize(cfg);
  assert.equal(/(^|[^:])\/\//.test(text), false);
  const reloaded = normalize(JSON.parse(text));
  assert.deepEqual(reloaded.server_keys, cfg.server_keys);
});
