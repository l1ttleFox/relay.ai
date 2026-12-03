import { mkdir, readFile, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';

export const CHECK_INTERVAL = 5 * 60 * 1000;
const DAY = 24 * 60 * 60 * 1000;

export function canProbe(model) {
  const output = model.output ?? model.output_modalities;
  return (!output || output.includes('text')) && !/transcribe|web_search/.test(model.id);
}

export async function probeModel({ model, key, manual = false, origin = process.env.CVC_ORIGIN || 'https://ru.cheapvibecode.ru', fetchImpl = fetch, signal }) {
  if (!['https://ru.cheapvibecode.ru', 'https://cheapvibecode.ru'].includes(new URL(origin).origin)) throw new Error('Недопустимый CVC_ORIGIN');
  const started = performance.now();
  let first = null;
  let last = null;
  let outputTokens = null;
  // Abort the HTTP request as soon as a background probe receives its first
  // token. Some gateways ignore max_tokens or expand it for reasoning models.
  const probeController = new AbortController();
  const budget = manual ? { max_tokens: 64 } : /^gpt-|^o[134](?:-|$)/.test(model)
    ? { max_completion_tokens: 1, reasoning_effort: 'minimal' }
    : { max_tokens: 1 };
  const response = await fetchImpl(new URL('/v1/chat/completions', origin), {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    signal: AbortSignal.any([probeController.signal, AbortSignal.timeout(60000), ...(signal ? [signal] : [])]),
    body: JSON.stringify({ model, messages: [{ role: 'user', content: manual ? 'Count from 1 to 30, separated by spaces. No explanation.' : '.' }], ...budget, stream: true, ...(manual ? { stream_options: { include_usage: true } } : {}) }),
  });
  if (!response.ok) { await response.body?.cancel(); return { ok: false, status: response.status, ttftMs: null, tokensPerSecond: null }; }
  if (!response.body || !response.headers.get('content-type')?.includes('text/event-stream')) { await response.body?.cancel(); return { ok: false, reason: 'invalid-stream', ttftMs: null, tokensPerSecond: null }; }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  let finished = false;
  let doneEvent = false;
  let chunks = 0;
  try {
    while (!finished) {
      const part = await reader.read();
      if (part.done) break;
      size += part.value.byteLength;
      if (size > 256 * 1024) throw new Error('Probe response too large');
      buffer += decoder.decode(part.value, { stream: true });
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') { doneEvent = true; finished = true; break; }
        if (!payload) continue;
        const event = JSON.parse(payload);
        if (event.error) throw new Error('Probe stream error');
        if (Number.isFinite(event.usage?.completion_tokens)) outputTokens = event.usage.completion_tokens;
        for (const choice of event.choices || []) {
          const content = choice.delta?.content || choice.delta?.reasoning_content || choice.delta?.reasoning;
          if (typeof content === 'string' && content.length) {
            first ??= performance.now();
            last = performance.now();
            chunks++;
            if (!manual) {
              finished = true;
              probeController.abort();
              break;
            }
          }
          if (choice.finish_reason) finished = true;
        }
        if (!manual && first != null) break;
      }
      // Usage is commonly sent after finish_reason; keep reading for manual tests.
      if (manual && finished && outputTokens == null && !doneEvent) finished = false;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const durationMs = Math.round(performance.now() - started);
  const generationMs = first == null ? 0 : last - first;
  return { ok: first != null, ttftMs: first == null ? null : Math.round(first - started), durationMs,
    outputTokens, tokensPerSecond: outputTokens > 1 && chunks > 1 && generationMs > 0 ? Math.round((outputTokens - 1) * 10000 / generationMs) / 10 : null };
}

export async function checkWithRetries(probe) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const result = await probe();
      if ([401, 402, 403, 429].includes(result.status)) return { ...result, keyUnavailable: true };
      if (result.ok) return result;
    } catch { /* A failed attempt is retried immediately. */ }
  }
  return { ok: false, ttftMs: null };
}

export function summarize(samples, now = Date.now()) {
  const recent = samples.filter(sample => sample.at > now - DAY && sample.at <= now);
  const last = recent.at(-1);
  return { uptime: recent.length ? recent.filter(sample => sample.ok).length / recent.length : null,
    requests: recent.length, success: recent.filter(sample => sample.ok).length,
    ttftMs: last?.ok ? last.ttftMs : null, checkedAt: last ? new Date(last.at).toISOString() : null };
}

export function createMonitor({ catalog, key = process.env.CVC_CATALOG_KEY, file = process.env.CVC_MONITOR_PATH || 'data/model-health.json', probe = probeModel, onError = console.error } = {}) {
  let history = {};
  let running = null;
  let timer;
  let stopped = false;
  let keyUnavailable = false;
  const controller = new AbortController();
  const ready = readFile(file, 'utf8').then(text => { history = JSON.parse(text); }).catch(error => { if (error.code !== 'ENOENT') onError('Could not load model health history'); });
  const run = () => {
    if (running) return running;
    running = (async () => {
      await ready;
      const queue = (catalog.get()?.data || []).filter(canProbe);
      keyUnavailable = false;
      await Promise.all(Array.from({ length: 3 }, async () => {
        while (queue.length && !stopped && !keyUnavailable) {
          const model = queue.shift();
          const result = await checkWithRetries(() => {
            if (stopped) throw new Error('Stopped');
            return probe({ model: model.id, key, signal: controller.signal });
          });
          if (stopped) break;
          if (result.keyUnavailable) { keyUnavailable = true; continue; }
          const now = Date.now();
          history[model.id] = [...(history[model.id] || []).filter(sample => sample.at > now - DAY), { at: now, ok: result.ok, ttftMs: result.ok ? result.ttftMs : null }];
        }
      }));
      for (const id of Object.keys(history)) {
        history[id] = history[id].filter(sample => sample.at > Date.now() - DAY);
        if (!history[id].length) delete history[id];
      }
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file + '.tmp', JSON.stringify(history), { mode: 0o600 });
      await rename(file + '.tmp', file);
    })().finally(() => { running = null; });
    return running;
  };
  return {
    run,
    start() { run().catch(() => onError('Model health check failed')); timer = setInterval(() => run().catch(() => onError('Model health check failed')), CHECK_INTERVAL); timer.unref(); },
    stop() { stopped = true; clearInterval(timer); controller.abort(); },
    decorate(snapshot) { return { ...snapshot, healthSource: 'relay-probes', monitoringKeyUnavailable: keyUnavailable, data: snapshot.data.map(model => ({ ...model,
      uptime: null, requests: 0, success: 0, ttftMs: null, checkedAt: null,
      ...(canProbe(model) ? summarize(history[model.id] || []) : {}), probeSupported: canProbe(model),
    })) }; },
  };
}
