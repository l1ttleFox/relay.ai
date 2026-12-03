const apiUrl = (import.meta.env.VITE_API_URL || '').replace(/\/$/, '');
const REQUEST_TIMEOUT = 30000;

async function request(path, key, signal, method = 'GET') {
  const requestSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(method === 'POST' ? 70000 : REQUEST_TIMEOUT)])
    : AbortSignal.timeout(method === 'POST' ? 70000 : REQUEST_TIMEOUT);
  const response = await fetch(`${apiUrl}/api/${path}`, {
    method,
    headers: key ? { Authorization: `Bearer ${key}` } : {},
    signal: requestSignal, cache: 'no-store',
  });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(data?.error || `Сервер вернул HTTP ${response.status}`);
  if (!data) throw new Error('Некорректный ответ сервера');
  return data;
}
export const api = {
  testModel: (key, model, signal) => request(`model-test?model=${encodeURIComponent(model)}&confirm=1`, key, signal, 'POST'),
  getCatalog: signal => request('catalog', '', signal),
  getAccount: (key, signal) => request('account', key, signal),
  getModels: (key, signal) => request('models', key, signal),
  getInstructions: signal => request('instructions', '', signal),
};
