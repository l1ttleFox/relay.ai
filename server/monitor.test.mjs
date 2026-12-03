import test from 'node:test';
import assert from 'node:assert/strict';
import { checkWithRetries, summarize, probeModel, canProbe, createMonitor } from './monitor.mjs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('only the first successful attempt counts and retries stop immediately', async () => {
  let count = 0;
  const result = await checkWithRetries(async () => ++count === 2 ? { ok: true, ttftMs: 123 } : { ok: false });
  assert.equal(count, 2);
  assert.deepEqual(result, { ok: true, ttftMs: 123 });
  count = 0;
  assert.deepEqual(await checkWithRetries(async () => { count++; throw new Error('down'); }), { ok: false, ttftMs: null });
  assert.equal(count, 3);
});

test('rolling uptime excludes old checks and latest failure clears latency', () => {
  const now = Date.now();
  const samples = [{ at: now - 86400001, ok: false }, { at: now - 100, ok: true, ttftMs: 50 }, { at: now, ok: false }];
  const stats = summarize(samples, now);
  assert.equal(stats.uptime, 0.5);
  assert.equal(stats.requests, 2);
  assert.equal(stats.ttftMs, null);
  assert.equal(summarize([], now).uptime, null);
  assert.equal(canProbe({ id: 'image', output: ['image'] }), false);
});

test('quota/auth/rate limit errors do not count as model downtime or trigger paid retries', async () => {
  let calls = 0;
  const result = await checkWithRetries(async () => { calls++; return { ok: false, status: 402, ttftMs: null }; });
  assert.equal(result.keyUnavailable, true);
  assert.equal(calls, 1);
});

test('probe ignores role-only events, parses fragmented SSE and requests minimal tokens', async () => {
  const encoder = new TextEncoder();
  const fetchImpl = async (url, options) => {
    assert.equal(url.pathname, '/v1/chat/completions');
    assert.equal(JSON.parse(options.body).max_tokens, 1);
    assert.equal(options.headers.Authorization, 'Bearer dedicated');
    return new Response(new ReadableStream({ start(controller) {
      for (const part of ['data: {"choices":[{"delta":{"role":"assistant"}}]}\n\n', 'data: {"choices":[{"delta":{"con', 'tent":"O"}}]}\n\ndata: [DONE]\n\n']) controller.enqueue(encoder.encode(part));
      controller.close();
    } }), { headers: { 'Content-Type': 'text/event-stream' } });
  };
  const result = await probeModel({ model: 'test', key: 'dedicated', fetchImpl });
  assert.equal(result.ok, true);
  assert.equal(typeof result.ttftMs, 'number');
  assert.equal(result.tokensPerSecond, null);
});

test('HTTP 200 with an empty stream is not a successful model check', async () => {
  const result = await probeModel({ model: 'test', key: 'key', fetchImpl: async () => new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } }) });
  assert.equal(result.ok, false);
  assert.equal(result.ttftMs, null);
});

test('manual probe finishes on DONE even when usage is omitted', async () => {
  const encoder = new TextEncoder();
  const result = await probeModel({ model: 'test', key: 'key', manual: true, fetchImpl: async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: [DONE]\n\n')); },
  }), { headers: { 'Content-Type': 'text/event-stream' } }) });
  assert.equal(result.ok, true);
  assert.equal(result.tokensPerSecond, null);
});

test('background GPT probe aborts on first reasoning token without consuming the rest', async () => {
  let requestSignal;
  let cancelled = false;
  const encoder = new TextEncoder();
  const result = await probeModel({ model: 'gpt-test', key: 'key', fetchImpl: async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.max_completion_tokens, 1);
    assert.equal(body.max_tokens, undefined);
    assert.equal(body.reasoning_effort, 'minimal');
    assert.equal(body.messages[0].content, '.');
    requestSignal = options.signal;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"reasoning_content":"x"}}]}\n\n')); },
      cancel() { cancelled = true; },
    }), { headers: { 'Content-Type': 'text/event-stream' } });
  } });
  assert.equal(result.ok, true);
  assert.equal(requestSignal.aborted, true);
  assert.equal(cancelled, true);
});

test('monitor persists one result per check and restores it after restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'relay-monitor-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'health.json');
  const catalog = { get: () => ({ data: [{ id: 'text', output: ['text'] }, { id: 'image', output: ['image'] }] }) };
  let calls = 0;
  const monitor = createMonitor({ catalog, key: 'secret', file, probe: async () => {
    calls++;
    return calls === 1 ? { ok: false } : { ok: true, ttftMs: 42 };
  } });
  await monitor.run();
  const data = monitor.decorate(catalog.get()).data;
  assert.equal(calls, 2);
  assert.equal(data[0].requests, 1);
  assert.equal(data[0].uptime, 1);
  assert.equal(data[0].ttftMs, 42);
  assert.equal(data[1].probeSupported, false);
  const restored = createMonitor({ catalog: { get: () => ({ data: [] }) }, key: 'secret', file });
  await restored.run();
  assert.equal(restored.decorate(catalog.get()).data[0].ttftMs, 42);
});
