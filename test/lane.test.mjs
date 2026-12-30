import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeLaneEntries, laneEntryInfo, protocolForApi, ModelCatalog, PricingRegistry } from '../src/models.mjs';

const entry = (id, api, { input = 1, output = 2, status } = {}) => ({
  id,
  name: `Name ${id}`,
  recommended_api: api,
  status,
  cost: { text: { input: { price: input, cache: { read: 0.1, write: 0.2 } }, output: { price: output } } },
  limit: { context: 200000, input: 160000, output: 32000 },
  capabilities: { reasoning: { supported: true }, tools: { supported: true } },
});

test('protocolForApi maps lane api names to wire protocols', () => {
  assert.equal(protocolForApi('chat-completions'), 'chat');
  assert.equal(protocolForApi('responses'), 'responses');
  assert.equal(protocolForApi('messages'), 'anthropic');
  assert.equal(protocolForApi('systemone'), 'systemone');
  assert.equal(protocolForApi('images'), '');
  assert.equal(protocolForApi(undefined), '');
});

test('laneEntryInfo reads protocol, pricing and limits from the lane shape', () => {
  const info = laneEntryInfo(entry('m1', 'messages', { input: 0, output: 0 }));
  assert.equal(info.protocol, 'anthropic');
  assert.equal(info.input, 0);
  assert.equal(info.output, 0);
  assert.equal(info.cacheRead, 0.1);
  assert.equal(info.contextWindow, 200000);
  assert.equal(info.maxOutput, 32000);
  assert.equal(info.reasoning, true);
  assert.equal(info.toolCall, true);
  // Falls back to the first api key when recommended_api is absent.
  const noRecommended = { id: 'm2', api: { 'chat-completions': {} } };
  assert.equal(laneEntryInfo(noRecommended).protocol, 'chat');
});

test('decodeLaneEntries separates protocols, unsupported and deprecated', () => {
  const result = decodeLaneEntries([
    entry('a', 'chat-completions', { input: 0, output: 0 }),
    entry('b', 'messages'),
    entry('c', 'images'),
    entry('old', 'chat-completions', { status: 'deprecated' }),
  ]);
  assert.deepEqual(result.ids.sort(), ['a', 'b', 'c']);
  assert.equal(result.protocols.get('a'), 'chat');
  assert.equal(result.protocols.get('b'), 'anthropic');
  assert.ok(result.unsupported.has('c'));
  assert.ok(result.deprecated.has('old'));
  assert.equal(result.prices.get('a').input, 0);
});

test('lane discovery drives routing, free detection and metadata without the catalog', () => {
  const pricing = new PricingRegistry({});
  const catalog = new ModelCatalog({ overrides: {}, pricing });
  const zen = decodeLaneEntries([
    entry('free-model', 'chat-completions', { input: 0, output: 0 }),
    entry('paid-model', 'messages'),
  ]);
  catalog.replace({ zen, go: null });
  pricing.installLanePrices(zen.prices);
  assert.equal(catalog.protocolFor('paid-model', 'zen'), 'anthropic');
  assert.equal(catalog.isFreeModel('free-model'), true);
  assert.equal(catalog.isFreeModel('paid-model'), false);
  const route = catalog.route('free-model', { hasZenKeys: true });
  assert.equal(route.anonymous, false);
  assert.deepEqual(route.keyTiers, ['zen']);
  const meta = catalog.metadataFor('paid-model');
  assert.equal(meta.context_window, 200000);
  assert.equal(meta.cost.input, 1);
  const listed = catalog.list({ hasZenKeys: true });
  assert.ok(listed.some((m) => m.id === 'free-model'));
  // Paid models are routable with a Zen key.
  assert.ok(listed.some((m) => m.id === 'paid-model'));
  const paidRoute = catalog.route('paid-model', { hasZenKeys: true });
  assert.equal(paidRoute.tier, 'zen');
  assert.equal(paidRoute.protocol, 'anthropic');
  // Without keys nothing is routable.
  const keyless = catalog.route('paid-model', { hasZenKeys: false });
  assert.ok(keyless instanceof Error);
  assert.equal(keyless.status, 410);
});

test('optional catalog fills gaps and marks deprecated without overriding lane protocols', () => {
  const catalog = new ModelCatalog({ overrides: {} });
  const zen = decodeLaneEntries([entry('lane-model', 'messages')]);
  const capabilities = {
    protocols: { zen: new Map([['lane-model', 'chat'], ['catalog-only', 'responses']]), go: new Map() },
    unsupported: { zen: new Set(), go: new Set() },
    metadata: { zen: new Map(), go: new Map() },
    deprecated: { zen: new Set(['lane-model']), go: new Set() },
  };
  catalog.replace({ zen, go: null, capabilities });
  // Deprecated in the catalog: removed even though the lane listed it.
  assert.equal(catalog.zen.has('lane-model'), false);
  // Catalog-only model is added.
  assert.equal(catalog.protocolFor('catalog-only', 'zen'), 'responses');
});
