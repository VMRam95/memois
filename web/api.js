// Memois team server (server/server.mjs). It holds the shared AssemblyAI key and everyone's
// recordings, behind the TMF login. Mirrors Sources/App/Models/TranscriptionModel.swift.
export const MODELS = {
  'universal-3-5-pro': { label: 'Universal-3.5 Pro (Best)' },
  'universal-2': { label: 'Universal-2 (Cheaper, 99 languages)' },
};
export const DEFAULT_MODEL = 'universal-3-5-pro';

async function call(path, init = {}) {
  const res = await fetch('api/' + path, { credentials: 'same-origin', ...init });
  if (res.status === 401) {
    const b = await res.json().catch(() => ({}));
    location.href = `${b.loginUrl || 'https://auth-internal.internal.themindfactory.es/login'}?redirect=${encodeURIComponent(location.href)}`;
    throw Object.assign(new Error('Your TMF session expired. Sign in again.'), { api: true });
  }
  if (!res.ok) {
    const b = await res.json().catch(() => ({}));
    throw Object.assign(new Error(b.error || `Server error ${res.status}`), { api: true });
  }
  return res;
}
const j = (path, init) => call(path, init).then((r) => r.json());
const body = (method, data) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });

export const api = {
  me: () => j('me'),
  list: () => j('recordings'),
  get: (id) => j('recordings/' + id),
  audio: (id) => call(`recordings/${id}/audio`).then((r) => r.blob()),
  upload: (r, blob) => j(`recordings/${r.id}/audio`, {
    method: 'PUT',
    headers: { 'content-type': 'application/octet-stream', 'x-memois-meta': encodeURIComponent(JSON.stringify({ name: r.name, createdAt: r.createdAt, durationMs: r.durationMs, mimeType: r.mimeType, source: r.source })) },
    body: blob,
  }),
  rename: (id, name) => j('recordings/' + id, body('PATCH', { name })),
  remove: (id) => j('recordings/' + id, { method: 'DELETE' }),
  transcribe: (id, model, speakerLabels) => j(`recordings/${id}/transcribe`, body('POST', { model, speakerLabels })),
};
