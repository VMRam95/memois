// Client for the Notes team server (server/server.mjs), behind the TMF login. The server holds the
// ElevenLabs team key and talks to Cortex; the browser only ever sees single-use live tokens.
async function call(path, init = {}) {
  const res = await fetch('api/' + path, { credentials: 'same-origin', ...init });
  if (res.status === 401) {
    const b = await res.json().catch(() => ({}));
    location.href = b.loginUrl || `https://auth-internal.internal.themindfactory.es/login?redirect=${encodeURIComponent(location.href)}`;
    throw Object.assign(new Error('Your TMF session expired. Sign in again.'), { api: true });
  }
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw Object.assign(new Error(b.error || `Server error ${res.status}`), { api: true, status: res.status });
  }
  return res;
}
const j = (path, init) => call(path, init).then((r) => r.json());
const body = (method, data) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
const meta = (r) => ({ name: r.name, autoName: !!r.autoName, createdAt: r.createdAt, durationMs: r.durationMs, mimeType: r.mimeType, source: r.source });

export const api = {
  me: () => j('me'),
  list: () => j('recordings'),
  get: (id) => j('recordings/' + id),
  audio: (id) => call(`recordings/${id}/audio`).then((r) => r.blob()),
  upload: (r, blob) => j(`recordings/${r.id}/audio`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'x-memois-meta': encodeURIComponent(JSON.stringify(meta(r))) },
    body: blob,
  }),
  rename: (id, name) => j('recordings/' + id, body('PATCH', { name })),
  remove: (id) => j('recordings/' + id, { method: 'DELETE' }),
  transcribe: (id) => j(`recordings/${id}/transcribe`, { method: 'POST' }),
  notes: (id) => j(`recordings/${id}/notes`, { method: 'POST' }),
  liveToken: () => j('live/token', { method: 'POST' }),
  live: (r, data) => j(`recordings/${r.id}/live`, body('POST', { ...meta(r), ...data })),
  notifications: () => j('notifications'),
  seen: () => j('notifications/seen', { method: 'POST' }),
  tokens: () => j('tokens'),
  createToken: (name) => j('tokens', body('POST', { name })),
  revokeToken: (id) => j('tokens/' + id, { method: 'DELETE' }),
};
