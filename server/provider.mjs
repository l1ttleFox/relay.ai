export function normalizeBalance(data, field = 'balance') {
  const value = field.split('.').reduce((node, part) => node?.[part], data);
  if (!['number', 'string'].includes(typeof value) || String(value).trim() === '' || !Number.isFinite(Number(value)) || Number(value) < 0) {
    throw new Error('Неизвестный формат баланса. Настройте CVC_BALANCE_FIELD по ответу провайдера.');
  }
  // This field must represent the remaining key quota, never the parent balance.
  return { remainingTokens: Number(value), updatedAt: new Date().toISOString() };
}
export function createProvider({ origin = process.env.CVC_ORIGIN || 'https://ru.cheapvibecode.ru', fetchImpl = fetch } = {}) {
  const base = new URL(origin);
  if (!['https://ru.cheapvibecode.ru', 'https://cheapvibecode.ru'].includes(base.origin)) throw new Error('Недопустимый CVC_ORIGIN');
  return async (path, key, { signal, timeout = 15000 } = {}) => {
    if (!['/v1/balance', '/v1/models'].includes(path)) throw new Error('Endpoint не поддерживается в MVP');
    const url = new URL(path, base);
    if (url.origin !== base.origin) throw new Error('Endpoint должен принадлежать CheapVibeCode');
    return fetchImpl(url, {
      method: 'GET', headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(timeout)]),
    });
  };
}

// The dashboard has its own read-only key. Keep the provider catalog in memory
// so the public server does not ask every buyer's key for the same data.
export function createCatalogSync({ origin = process.env.CVC_ORIGIN || 'https://ru.cheapvibecode.ru', key = process.env.CVC_CATALOG_KEY, fetchImpl = fetch } = {}) {
  if (!key) return null;
  const base = new URL(origin);
  if (!['https://ru.cheapvibecode.ru', 'https://cheapvibecode.ru'].includes(base.origin)) throw new Error('Недопустимый CVC_ORIGIN');
  const fetchJson = async path => {
    const response = await fetchImpl(new URL(path, base), {
      headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' },
      redirect: 'error', signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Каталог провайдера: HTTP ${response.status}`); }
    return JSON.parse(await readLimitedText(response));
  };
  let snapshot = null;
  let updating = null;
  const refresh = async () => {
    if (updating) return updating;
    updating = (async () => {
      const [models, pricing] = await Promise.all([
        fetchJson('/v1/models').catch(() => null),
        fetchImpl(new URL('/api/public/pricing', base), { headers: { Accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(15000) })
          .then(async response => { if (!response.ok) { await response.body?.cancel(); throw new Error('Тарифы недоступны'); } return JSON.parse(await readLimitedText(response)); }).catch(() => null),
      ]);
      const modelList = models?.data ?? pricing?.pricing_tiers?.map(tier => ({ ...tier, id: tier.model }));
      if (!Array.isArray(modelList) || !modelList.length || modelList.some(model => typeof model.id !== 'string')) throw new Error('Некорректный каталог провайдера');
      const tiers = new Map((pricing?.pricing_tiers || []).map(item => [item.model, item]));
      const data = modelList.map(model => {
        const tier = tiers.get(model.id);
        return { ...model,
          // Claude's /v1/models multiplier follows the key's selected route.
          // The dashboard displays the public Kiro rate instead.
          multiplier: model.id.startsWith('claude')
            ? (tier?.multiplier ?? model.base_multiplier ?? null)
            : (model.multiplier ?? tier?.multiplier ?? null),
          cachedDiscount: tier?.cached_discount ?? null,
          vision: model.supports_vision ?? tier?.supports_vision ?? null,
          input: model.input_modalities ?? tier?.input_modalities ?? null,
          output: model.output_modalities ?? tier?.output_modalities ?? null,
          uptime: null, requests: null, success: null,
        };
      });
      snapshot = { data, updatedAt: new Date().toISOString() };
      return snapshot;
    })().finally(() => { updating = null; });
    return updating;
  };
  return { get: () => snapshot, refresh };
}

export function createInstructionProxy({ origin = process.env.CVC_ORIGIN || 'https://ru.cheapvibecode.ru', fetchImpl = fetch } = {}) {
  const base = new URL(origin);
  if (!['https://ru.cheapvibecode.ru', 'https://cheapvibecode.ru'].includes(base.origin)) throw new Error('Недопустимый CVC_ORIGIN');
  return async (path, signal, headers = {}) => fetchImpl(new URL(path, base), {
    method: 'GET', headers: { Accept: '*/*', ...headers }, redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
  });
}

export async function readLimitedText(response, maxBytes = 2 * 1024 * 1024) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error('Ответ провайдера слишком большой');
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    reader.releaseLock();
  }
}

export async function readProvider(request, path, key, signal) {
  const response = await request(path, key, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    const error = new Error(({ 401: 'Ключ не принят провайдером', 403: 'Нет доступа к данным ключа', 429: 'Лимит запросов. Попробуйте позже' })[response.status] || `Провайдер вернул HTTP ${response.status}`);
    error.status = [401, 403, 429].includes(response.status) ? response.status : 502;
    throw error;
  }
  return JSON.parse(await readLimitedText(response));
}

export async function upstream(path, key, signal) {
  return readProvider(createProvider(), path, key, signal);
}
