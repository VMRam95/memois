// Client for the Notes team server (server/server.mjs), behind the TMF login. The server holds the
// ElevenLabs team key and talks to Cortex; the browser only ever sees single-use live tokens.
import { t, tErr } from './i18n.js';
function failure(status, b) {
  if (status === 401) {
    location.href = b.loginUrl || `https://auth-internal.internal.themindfactory.es/login?redirect=${encodeURIComponent(location.href)}`;
    return Object.assign(new Error(t('Your TMF session expired. Sign in again.')), { api: true });
  }
  return Object.assign(new Error(tErr(b.error) || t('Server error {status}', { status })), { api: true, status });
}
async function call(path, init = {}) {
  const res = await fetch('api/' + path, { credentials: 'same-origin', ...init });
  if (!res.ok) throw failure(res.status, await res.json().catch(() => ({})));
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
  // XMLHttpRequest, not fetch: only it reports upload progress. onProgress gets 0..1.
  upload: (r, blob, onProgress) => new Promise((ok, fail) => {
    const x = new XMLHttpRequest();
    x.open('PUT', `api/recordings/${r.id}/audio`);
    x.setRequestHeader('content-type', 'application/octet-stream');
    x.setRequestHeader('x-memois-meta', encodeURIComponent(JSON.stringify(meta(r))));
    x.upload.onprogress = (e) => { if (e.lengthComputable) onProgress?.(e.loaded / e.total); };
    x.onload = () => {
      let b = {};
      try { b = JSON.parse(x.responseText); } catch { /* not JSON */ }
      if (x.status >= 200 && x.status < 300) ok(b); else fail(failure(x.status, b));
    };
    x.onerror = x.onabort = () => fail(new TypeError('Upload failed'));
    x.send(blob);
  }),
  savePrefs: (prefs) => j('me/prefs', body('PUT', prefs)),
  renameSpeaker: (id, speaker, name) => j(`recordings/${id}/speakers`, body('PATCH', { speaker, name })),
  rename: (id, name) => j('recordings/' + id, body('PATCH', { name })),
  remove: (id) => j('recordings/' + id, { method: 'DELETE' }),
  transcribe: (id) => j(`recordings/${id}/transcribe`, { method: 'POST' }),
  notes: (id) => j(`recordings/${id}/notes`, { method: 'POST' }),
  liveToken: () => j('live/token', { method: 'POST' }),
  live: (r, data) => j(`recordings/${r.id}/live`, body('POST', { ...meta(r), ...data })),
  notifications: () => j('notifications'),
  seen: (id) => j('notifications/seen', body('POST', id ? { id } : {})),
  tokens: () => j('tokens'),
  createToken: (name) => j('tokens', body('POST', { name })),
  revokeToken: (id) => j('tokens/' + id, { method: 'DELETE' }),
};
