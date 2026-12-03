import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createApp } from './app.mjs';
import { createProvider } from './provider.mjs';

const headers = key => ({ Authorization: `Bearer ${key}` });
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
async function setup(t, fetchImpl, instructionFetchImpl, catalog = null, probe) {
  const request = createProvider({ fetchImpl });
  if (instructionFetchImpl) request.instruction = (...args) => instructionFetchImpl(...args);
  const app = createApp({ request, catalog, probe });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  t.after(async () => { app.closeAllConnections(); await new Promise(resolve => app.close(resolve)); });
  return `http://127.0.0.1:${app.address().port}`;
}

test('public catalog serves the shared snapshot without changing buyer model access', async t => {
  let snapshot = null;
  const base = await setup(t, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer buyer');
    return json({ data: [{ id: 'buyer-only' }] });
  }, null, { get: () => snapshot });
  assert.equal((await fetch(base + '/api/catalog')).status, 503);
  snapshot = { data: [{ id: 'shared-model', multiplier: 2 }], updatedAt: '2026-12-03T00:00:00Z', uptimeAvailable: false };
  assert.deepEqual(await (await fetch(base + '/api/catalog')).json(), snapshot);
  assert.equal((await fetch(base + '/api/models')).status, 401);
  assert.deepEqual(await (await fetch(base + '/api/models', { headers: headers('buyer') })).json(), { data: [{ id: 'buyer-only' }] });
});

test('manual probe requires confirmation, uses the buyer key and validates model support', async t => {
  const base = await setup(t, async () => { throw new Error('Unexpected provider read'); }, null,
    { get: () => ({ data: [{ id: 'text', output: ['text'] }, { id: 'image', output: ['image'] }] }) },
    async options => { assert.equal(options.key, 'buyer'); assert.equal(options.model, 'text'); assert.equal(options.manual, true); return { ok: true, ttftMs: 123, tokensPerSecond: 45 }; });
  const post = path => fetch(base + path, { method: 'POST', headers: headers('buyer') });
  assert.equal((await post('/api/model-test?model=text')).status, 400);
  assert.equal((await post('/api/model-test?model=image&confirm=1')).status, 400);
  assert.equal((await fetch(base + '/api/model-test?model=text&confirm=1', { method: 'POST' })).status, 401);
  assert.equal((await fetch(base + '/api/model-test?model=text&confirm=1')).status, 405);
  const result = await (await post('/api/model-test?model=text&confirm=1')).json();
  assert.equal(result.tokensPerSecond, 45);
});

test('balance is read using the buyer key, preserves zero and refreshes each request', async t => {
  let balance = 10000;
  const base = await setup(t, async (url, options) => {
    assert.equal(url.href, 'https://ru.cheapvibecode.ru/v1/balance');
    assert.equal(options.method, 'GET');
    assert.equal(options.redirect, 'error');
    assert.equal(options.headers.Cookie, undefined);
    return json({ token_balance: options.headers.Authorization === 'Bearer key-a' ? balance : 0 });
  });
  const get = key => fetch(base + '/api/account', { headers: headers(key) });
  const response = await get('key-a');
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal((await response.json()).remainingTokens, 10000);
  balance = 9500;
  assert.equal((await (await get('key-a')).json()).remainingTokens, 9500);
  assert.equal((await (await get('key-b')).json()).remainingTokens, 0);
  assert.equal((await fetch(base + '/api/account')).status, 401);
});

test('one buyer can test three distinct models concurrently; duplicates and overflow are rejected', async t => {
  const waiting = [];
  const started = [];
  let notify;
  const allStarted = new Promise(resolve => { notify = resolve; });
  const base = await setup(t, async () => json({}), null,
    { get: () => ({ data: ['a', 'b', 'c', 'd'].map(id => ({ id, output: ['text'] })) }) },
    options => new Promise(resolve => {
      started.push(options.model); waiting.push(resolve);
      if (started.length === 3) notify();
    }));
  const post = id => fetch(`${base}/api/model-test?model=${id}&confirm=1`, { method: 'POST', headers: headers('buyer') });
  const pending = ['a', 'b', 'c'].map(post);
  await allStarted;
  assert.equal((await post('a')).status, 429);
  assert.equal((await post('d')).status, 429);
  waiting.forEach(resolve => resolve({ ok: true, ttftMs: 1 }));
  assert.deepEqual((await Promise.all(pending)).map(response => response.status), [200, 200, 200]);
});

test('old GitHub Pages origin no longer receives CORS access', async t => {
  const base = await setup(t, async () => json({ token_balance: 10000 }));
  const origin = 'https://l1ttlefox.github.io';
  const preflight = await fetch(base + '/api/account', {
    method: 'OPTIONS',
    headers: {
      Origin: origin,
      'Access-Control-Request-Method': 'GET',
      'Access-Control-Request-Headers': 'authorization',
    },
  });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);

  const response = await fetch(base + '/api/account', {
    headers: { ...headers('key-a'), Origin: origin },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), null);

  const denied = await fetch(base + '/api/account', {
    method: 'OPTIONS',
    headers: { Origin: 'https://example.org' },
  });
  assert.equal(denied.status, 403);
  assert.equal(denied.headers.has('access-control-allow-origin'), false);
});

test('generation and history routes cannot invoke upstream', async t => {
  const base = await setup(t, async () => assert.fail('must not contact upstream'));
  for (const path of ['/v1/chat/completions', '/v1/responses', '/v1/messages', '/backend-api/codex', '/v1/balance', '/api/history']) {
    for (const method of ['GET', 'POST']) {
      const r = await fetch(base + path, { method, headers: headers('key-a') });
      assert.equal(r.status, 404, `${method} ${path}`);
    }
  }
  const r = await fetch(base + '/api/account', { method: 'POST', headers: headers('key-a') });
  assert.equal(r.status, 405); assert.equal(r.headers.get('allow'), 'GET');
});

test('documented installer routes are served through this backend', async t => {
  const base = await setup(t, async () => assert.fail('AI data endpoint must not be called'), async (url, signal, options) => {
    assert.equal(new URL(url, 'http://127.0.0.1:3000').pathname, '/icw');
    assert.equal(options.Authorization, 'Bearer key-a');
    return new Response("iex(irm 'https://ru.cheapvibecode.ru/icm'); Invoke-RestMethod 'https://ru.cheapvibecode.ru/v1/models'", { headers: { 'Content-Type': 'text/plain' } });
  });
  const response = await fetch(base + '/icw', { headers: headers('key-a') });
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "iex(irm 'http://127.0.0.1:3000/icm'); Invoke-RestMethod 'https://ru.cheapvibecode.ru/v1/models'");
  assert.equal((await fetch(base + '/v1/chat/completions')).status, 404);
});

test('installer scripts keep direct API URLs on the provider host', async t => {
  const script = [
    `$ApiRoot = "https://ru.cheapvibecode.ru"`,
    `$ModelsUrl = "https://ru.cheapvibecode.ru/v1/models"`,
    `Invoke-RestMethod -Uri 'https://ru.cheapvibecode.ru/backend-api/codex/models'`,
    `OPENAI_BASE_URL=https://ru.cheapvibecode.ru/v1`,
    `base_url = "https://ru.cheapvibecode.ru/backend-api/codex"`,
    `$ConfigUrl = "https://ru.cheapvibecode.ru/downloads/opencode.jsonc"`,
    `iex(irm 'https://ru.cheapvibecode.ru/uc?shell=powershell')`,
  ].join('\n');
  let upstreamPath;
  const base = await setup(t, async () => assert.fail('AI data endpoint must not be called'), async (url) => {
    upstreamPath = url;
    return new Response(script, { headers: { 'Content-Type': 'text/plain' } });
  });
  const rewritten = await (await fetch(base + '/iow', { headers: headers('key-a') })).text();
  assert.equal(upstreamPath, '/iow');
  assert.equal(rewritten, [
    `$ApiRoot = "https://ru.cheapvibecode.ru"`,
    `$ModelsUrl = "https://ru.cheapvibecode.ru/v1/models"`,
    `Invoke-RestMethod -Uri 'https://ru.cheapvibecode.ru/backend-api/codex/models'`,
    `OPENAI_BASE_URL=https://ru.cheapvibecode.ru/v1`,
    `base_url = "https://ru.cheapvibecode.ru/backend-api/codex"`,
    `$ConfigUrl = "http://127.0.0.1:3000/downloads/opencode.jsonc"`,
    `iex(irm 'http://127.0.0.1:3000/uc?shell=powershell')`,
  ].join('\n'));

  // The query string must be preserved when proxying to the upstream.
  await fetch(base + '/uc?shell=powershell', { headers: headers('key-a') });
  assert.equal(upstreamPath, '/uc?shell=powershell');
});

test('proxied scripts rebrand the provider as Relay AI but keep API URLs', async t => {
  const script = [
    `$ProviderId = 'cheapvibecode'`,
    `$ProviderName = 'CheapVibeCode'`,
    `"name": "CheapVibeCode",`,
    `"small_model": "cheapvibecode/claude-haiku-4-5",`,
    `"baseURL": "https://cheapvibecode.ru/v1",`,
    `"X-CheapVibeCode-Client": "opencode"`,
    `$ApiRoot = "https://ru.cheapvibecode.ru"`,
    `if (/cheapvibecode/i.test(currentBase)) { }`,
    `legacy_model_names = ["cheapvibecode-grok","cheapvibecode-composer"]`,
    `$env:CVC_API_KEY='key'; # previous_cvc_api_key`,
  ].join('\n');
  const base = await setup(t, async () => assert.fail('AI data endpoint must not be called'),
    async () => new Response(script, { headers: { 'Content-Type': 'text/plain' } }));
  assert.equal(await (await fetch(base + '/iow', { headers: headers('key-a') })).text(), [
    `$ProviderId = 'relayai'`,
    `$ProviderName = 'Relay AI'`,
    `"name": "Relay AI",`,
    `"small_model": "relayai/claude-haiku-4-5",`,
    `"baseURL": "https://cheapvibecode.ru/v1",`,
    `"X-RelayAI-Client": "opencode"`,
    `$ApiRoot = "https://ru.cheapvibecode.ru"`,
    `if (/cheapvibecode/i.test(currentBase)) { }`,
    `legacy_model_names = ["cheapvibecode-grok","cheapvibecode-composer"]`,
    `$env:CVC_API_KEY='key'; # previous_cvc_api_key`,
  ].join('\n'));
  // Kimi imports its provider from the upstream registry, so its id is kept.
  assert.equal(await (await fetch(base + '/ikw', { headers: headers('key-a') })).text(), [
    `$ProviderId = 'cheapvibecode'`,
    `$ProviderName = 'Relay AI'`,
    `"name": "Relay AI",`,
    `"small_model": "cheapvibecode/claude-haiku-4-5",`,
    `"baseURL": "https://cheapvibecode.ru/v1",`,
    `"X-RelayAI-Client": "opencode"`,
    `$ApiRoot = "https://ru.cheapvibecode.ru"`,
    `if (/cheapvibecode/i.test(currentBase)) { }`,
    `legacy_model_names = ["cheapvibecode-grok","cheapvibecode-composer"]`,
    `$env:CVC_API_KEY='key'; # previous_cvc_api_key`,
  ].join('\n'));
});

test('upstream errors are mapped without exposing upstream bodies', async t => {
  let status = 401;
  const base = await setup(t, async () => {
    if (status === 504) throw new DOMException('private timeout', 'TimeoutError');
    return json({ error: 'PRIVATE' }, status);
  });
  for (status of [401, 403, 429, 500, 504]) {
    const r = await fetch(base + '/api/account', { headers: headers('key-a') });
    assert.equal(r.status, status === 500 ? 502 : status);
    assert.equal((await r.text()).includes('PRIVATE'), false);
  }
});

test('malformed balance never becomes a successful empty or negative balance', async t => {
  let data = {};
  const base = await setup(t, async () => json(data));
  for (data of [{}, { token_balance: -1 }, { token_balance: false }]) {
    assert.equal((await fetch(base + '/api/account', { headers: headers('key-a') })).status, 502);
  }
});

test('catalog reads only models with buyer authorization', async t => {
  const base = await setup(t, async (url, options) => {
    assert.equal(url.pathname, '/v1/models');
    assert.equal(options.headers.Authorization, 'Bearer key-b');
    return json({ data: [{ id: 'example-model' }] });
  });
  const r = await fetch(base + '/api/models', { headers: headers('key-b') });
  assert.deepEqual(await r.json(), { data: [{ id: 'example-model' }] });
});

test('instructions are hosted locally while AI endpoints remain direct', async t => {
  const base = await setup(t, async () => assert.fail('public instructions must not contact upstream'));
  const r = await fetch(base + '/api/instructions');
  const data = await r.json();
  assert.equal(data.connectionMode, 'direct');
  assert.equal(data.baseUrl, 'https://ru.cheapvibecode.ru/v1');
  assert.equal(data.autoSynced, false);
  assert.equal(data.sourceUrl, undefined);
  assert.equal(data.sourceAsset, undefined);
  assert.equal(new Set(data.guides.map(g => g.id)).size, data.guides.length);
  for (const guide of data.guides) for (const example of guide.examples) {
    assert.equal(example.code.includes('localhost'), false);
    if (example.scriptUrl) assert.equal(new URL(example.scriptUrl).origin, 'http://127.0.0.1:3000');
    if (guide.id === 'curl' || guide.id === 'python' || guide.id === 'javascript') {
      assert.equal(example.code.includes('https://ru.cheapvibecode.ru/v1/models'), false);
    } else {
      assert.equal(example.code.includes('cheapvibecode.ru'), false);
    }
  }
  const get = id => data.guides.find(g => g.id === id);
  assert.deepEqual(get('codex').os, ['Windows', 'macOS']);
  assert.ok(get('vscode').examples.find(e => e.os === 'Windows').code.includes('/iw'));
  assert.ok(get('codex-cli').examples.find(e => e.os === 'macOS').code.includes('/icm'));
  assert.ok(get('claude').examples[0].code.includes('-Headers $h'));
  assert.equal(get('cursor').modelFormat, 'MODEL_ID-cursor');
  assert.equal(get('opencode').modelFormat, 'relayai/MODEL_ID');
  assert.equal(get('kimi-code').modelFormat, 'cheapvibecode/MODEL_ID');
  assert.equal(get('python').source, 'local-example');
  assert.ok(get('python').examples[0].code.includes('base_url="https://ru.cheapvibecode.ru/v1"'));
  assert.equal(data.endpoints.models, 'http://127.0.0.1:3000/api/models');
  assert.equal(data.endpoints.balance, 'http://127.0.0.1:3000/api/account');
  assert.equal(data.endpoints.chat, 'https://ru.cheapvibecode.ru/v1/chat/completions');
});

test('adapter refuses unsupported routes and origins', async () => {
  assert.throws(() => createProvider({ origin: 'https://example.org' }));
  const request = createProvider({ fetchImpl: () => assert.fail('must not fetch') });
  for (const path of ['/v1/chat/completions', '/api/portal/me', 'https://example.org/v1/balance']) {
    await assert.rejects(request(path, 'key-a'));
  }
});
