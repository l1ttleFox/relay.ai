import test from 'node:test';
import assert from 'node:assert/strict';
import { createCatalogSync, normalizeBalance, readLimitedText } from './provider.mjs';
test('balance is remaining quota, not reduced again by usage', () => {
  assert.equal(normalizeBalance({ balance: '100', used: 90 }).remainingTokens, 100);
  assert.equal(normalizeBalance({ quota: { remaining: 0 } }, 'quota.remaining').remainingTokens, 0);
  for (const balance of [null, '', ' ', undefined, 'invalid', false, [], -1, Infinity]) assert.throws(() => normalizeBalance({ balance }));
});

test('catalog sync merges current pricing without exposing credentials', async () => {
  const calls = [];
  const catalog = createCatalogSync({ key: 'server-secret', fetchImpl: async (url, options) => {
    calls.push([url.pathname, options.headers]);
    return Response.json(url.pathname === '/v1/models' ? { data: [{ id: 'new-model', multiplier: 2 }] }
      : url.pathname === '/api/public/pricing' ? { pricing_tiers: [{ model: 'new-model', multiplier: 3, supports_vision: true }] }
        : { models: [{ model: 'new-model', uptime: 0.99, requests: 100, success: 99 }] });
  } });
  const data = await catalog.refresh();
  assert.equal(data.data[0].multiplier, 2);
  assert.equal(data.data[0].vision, true);
  assert.equal(data.data[0].uptime, null);
  assert.ok(data.updatedAt);
  assert.equal(catalog.get(), data);
  assert.ok(!JSON.stringify(data).includes('server-secret'));
  assert.equal(calls.find(([path]) => path === '/api/public/pricing')[1].Authorization, undefined);
});

test('catalog sync tolerates unavailable uptime/pricing and preserves last success on failure', async () => {
  let broken = false;
  const catalog = createCatalogSync({ key: 'test', fetchImpl: async url => {
    if (url.pathname === '/v1/models') return Response.json(broken ? { error: 'broken' } : { data: [{ id: 'model', multiplier: 0 }] });
    return new Response('', { status: 401 });
  } });
  const data = await catalog.refresh();
  assert.equal(data.data[0].uptime, null);
  assert.equal(data.data[0].multiplier, 0);
  broken = true;
  await assert.rejects(catalog.refresh(), /Некорректный каталог/);
  assert.equal(catalog.get(), data);
});

test('Claude catalog uses public Kiro pricing rather than the key-specific route', async () => {
  const catalog = createCatalogSync({ key: 'test', fetchImpl: async url => Response.json(url.pathname === '/v1/models'
    ? { data: [{ id: 'claude-fable-5', multiplier: 12 }, { id: 'gpt-test', multiplier: 2 }] }
    : { pricing_tiers: [{ model: 'claude-fable-5', multiplier: 8, claude_max_multiplier: 12, cc_max_multiplier: 24 }] }) });
  const result = await catalog.refresh();
  assert.equal(result.data[0].multiplier, 8);
  assert.equal(result.data[1].multiplier, 2);
});

test('catalog sync deduplicates overlapping refreshes and rejects foreign origins', async () => {
  let calls = 0;
  const catalog = createCatalogSync({ key: 'test', fetchImpl: async url => {
    calls++;
    return Response.json(url.pathname === '/v1/models' ? { data: [{ id: 'model' }] } : {});
  } });
  await Promise.all([catalog.refresh(), catalog.refresh()]);
  assert.equal(calls, 2);
  assert.throws(() => createCatalogSync({ key: 'test', origin: 'https://example.com' }), /CVC_ORIGIN/);
  assert.equal(createCatalogSync({ key: '' }), null);
});
test('upstream response reader enforces the byte limit', async () => {
  assert.equal(await readLimitedText(new Response('hello'), 5), 'hello');
  await assert.rejects(readLimitedText(new Response('hello!'), 5), /слишком большой/);
  assert.equal(await readLimitedText(new Response(null), 5), '');
});
