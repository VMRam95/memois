// Memois team API: shared recordings and transcripts for TMF internal users.
// Node 24 standard library only. Identity comes from the shared TMF login cookie,
// validated against the internal Supabase. AssemblyAI and ElevenLabs are called with the
// server's team keys, so browsers never see them. Data: DATA_DIR/recordings/<id>.json + DATA_DIR/audio/<id>.
import { createServer, request as httpRequest } from 'node:http';
import { createReadStream, createWriteStream, openAsBlob } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import { mkdir, readFile, writeFile, rename, readdir, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { join } from 'node:path';

const env = (k, d) => process.env[k] ?? d;
const PORT = Number(env('PORT', 3019));
const DATA = env('DATA_DIR', './data');
const SUPABASE_URL = env('SUPABASE_URL');
const SUPABASE_ANON_KEY = env('SUPABASE_ANON_KEY');
const AAI_KEY = env('ASSEMBLYAI_API_KEY');
const AAI = env('ASSEMBLYAI_BASE', 'https://api.assemblyai.com/v2');
const XI_KEY = env('ELEVENLABS_API_KEY');
const XI = env('ELEVENLABS_BASE', 'https://api.elevenlabs.io/v1');
const AUTH_APP_URL = env('AUTH_APP_URL', 'https://auth-internal.internal.themindfactory.es');
const COOKIE = env('AUTH_COOKIE_NAME', 'tmfint_access_token');
const MAX_BYTES = 1024 ** 3; // 1 GB, about 30 hours of Opus
for (const k of ['SUPABASE_URL', 'SUPABASE_ANON_KEY']) if (!process.env[k]) throw new Error(`Missing ${k}`);
if (!AAI_KEY && !XI_KEY) throw new Error('Missing ASSEMBLYAI_API_KEY or ELEVENLABS_API_KEY');

// Model the user picks -> provider and the models to try, best first.
const MODELS = {
  'universal-3-5-pro': { provider: 'assemblyai', try: ['universal-3-5-pro', 'universal-2'] },
  'universal-2': { provider: 'assemblyai', try: ['universal-2'] },
  'scribe_v3': { provider: 'elevenlabs', try: ['scribe_v3', 'scribe_v2'] },
};
const PROVIDERS = [AAI_KEY && 'assemblyai', XI_KEY && 'elevenlabs'].filter(Boolean);
const usable = (model) => PROVIDERS.includes(MODELS[model]?.provider);
const DEFAULT_MODEL = Object.keys(MODELS).find(usable);
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const metaPath = (id) => join(DATA, 'recordings', id + '.json');
const audioPath = (id) => join(DATA, 'audio', id);

// ---------- auth ----------

const sessions = new Map(); // token -> { email, until }
async function whoAmI(req) {
  let value;
  for (const m of (req.headers.cookie ?? '').matchAll(/(?:^|;\s*)([^=;\s]+)=([^;]*)/g)) if (m[1] === COOKIE) value = m[2];
  if (!value) return null;
  const hit = sessions.get(value);
  if (hit && hit.until > Date.now()) return hit.email;
  const res = await fetch(SUPABASE_URL + '/auth/v1/user', { headers: { apikey: SUPABASE_ANON_KEY, authorization: 'Bearer ' + value } });
  if (!res.ok) return null;
  const email = (await res.json()).email?.toLowerCase();
  if (!email) return null;
  if (sessions.size > 500) sessions.clear();
  sessions.set(value, { email, until: Date.now() + 60_000 });
  return email;
}

// ---------- storage ----------

const locks = new Map();
// Serialises read-modify-write per recording, so a rename and a finishing transcript never overwrite each other.
function update(id, fn) {
  const run = (locks.get(id) ?? Promise.resolve()).then(async () => {
    const cur = await load(id);
    if (!cur) return null;
    const next = { ...cur, ...(await fn(cur)), updatedAt: Date.now() };
    await save(next);
    return next;
  });
  locks.set(id, run.catch(() => {}));
  return run;
}
const load = (id) => readFile(metaPath(id), 'utf8').then(JSON.parse, () => null);
async function save(r) {
  const tmp = metaPath(r.id) + '.tmp';
  await writeFile(tmp, JSON.stringify(r));
  await rename(tmp, metaPath(r.id));
}
const summary = ({ transcript, ...r }) => ({ ...r, text: transcript?.text ?? '' });

// ---------- AssemblyAI ----------

async function aai(path, init = {}) {
  const res = await fetch(AAI + path, { ...init, headers: { authorization: AAI_KEY, ...init.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `AssemblyAI error ${res.status}`);
  return body;
}

async function transcribe(id, model, speakerLabels) {
  if (MODELS[model].provider === 'elevenlabs') return scribe(id, model, speakerLabels);
  try {
    const up = await aai('/upload', { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: createReadStream(audioPath(id)), duplex: 'half' });
    const t = await aai('/transcript', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ audio_url: up.upload_url, speaker_labels: speakerLabels, speech_models: MODELS[model].try }),
    });
    await update(id, () => ({ transcriptId: t.id }));
    await poll(id, t.id);
  } catch (err) {
    await update(id, () => ({ status: 'failed', error: err.message }));
  }
}

const polling = new Set();
async function poll(id, transcriptId) {
  if (polling.has(id)) return;
  polling.add(id);
  try {
    for (;;) {
      const t = await aai('/transcript/' + transcriptId);
      if (t.status === 'completed') {
        const transcript = { text: t.text ?? '', model: t.speech_model_used ?? null, utterances: (t.utterances ?? []).map((u) => ({ speaker: u.speaker, text: u.text, start: u.start })) };
        await update(id, () => ({ status: 'done', transcript, error: null }));
        return;
      }
      if (t.status === 'error') { await update(id, () => ({ status: 'failed', error: t.error || 'Transcription failed.' })); return; }
      if (!(await load(id))) return; // deleted meanwhile
      await new Promise((r) => setTimeout(r, Number(env('POLL_MS', 4000))));
    }
  } catch (err) {
    await update(id, () => ({ status: 'failed', error: err.message }));
  } finally {
    polling.delete(id);
  }
}

// ---------- ElevenLabs ----------

// node:http(s) instead of fetch: Scribe answers only when the whole file is done, and fetch
// gives up after 5 minutes without response headers, too soon for a long meeting.
function xi(form) {
  const req = new Request(XI + '/speech-to-text', { method: 'POST', body: form });
  return new Promise((resolve, reject) => {
    const out = (req.url.startsWith('https:') ? httpsRequest : httpRequest)(req.url, { method: 'POST', headers: { 'xi-api-key': XI_KEY, 'content-type': req.headers.get('content-type') } }, async (res) => {
      let s = '';
      for await (const c of res) s += c;
      let body = {};
      try { body = JSON.parse(s); } catch { /* not JSON */ }
      if (res.statusCode >= 400) reject(Object.assign(new Error(body.detail?.message || (typeof body.detail === 'string' && body.detail) || `ElevenLabs error ${res.statusCode}`), { status: res.statusCode }));
      else resolve(body);
    });
    out.on('error', reject);
    Readable.fromWeb(req.body).pipe(out);
  });
}

// Scribe words (with speaker_id) -> utterances shaped like AssemblyAI's: speaker A, B…, start in ms.
function utterances(words = []) {
  const ids = [];
  const out = [];
  for (const w of words) {
    if (w.type === 'audio_event') continue;
    const sid = w.speaker_id ?? 'speaker_0';
    if (!ids.includes(sid)) ids.push(sid);
    const speaker = String.fromCharCode(65 + (ids.indexOf(sid) % 26));
    const last = out.at(-1);
    if (last?.speaker === speaker) last.text += w.text;
    else if (w.type !== 'spacing') out.push({ speaker, text: w.text, start: Math.round((w.start ?? 0) * 1000) });
  }
  return out.map((u) => ({ ...u, text: u.text.trim() }));
}

async function scribe(id, model, speakerLabels) {
  try {
    const r = await load(id);
    let t, used;
    for (const m of MODELS[model].try) {
      const form = new FormData();
      form.append('model_id', m);
      form.append('diarize', String(speakerLabels));
      form.append('tag_audio_events', 'false');
      form.append('file', await openAsBlob(audioPath(id), { type: r?.mimeType ?? 'audio/webm' }), 'recording');
      try { t = await xi(form); used = m; break; } catch (err) { if (![400, 404, 422].includes(err.status) || m === MODELS[model].try.at(-1)) throw err; }
    }
    const transcript = { text: t.text ?? '', model: used, utterances: speakerLabels ? utterances(t.words) : [] };
    await update(id, () => ({ status: 'done', transcript, error: null }));
  } catch (err) {
    await update(id, () => ({ status: 'failed', error: err.message }));
  }
}

// ---------- http ----------

const send = (res, code, body) => {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
async function json(req) {
  let s = '';
  for await (const c of req) { s += c; if (s.length > 1e5) throw new Error('Body too large'); }
  return s ? JSON.parse(s) : {};
}
const clean = (s, max) => String(s ?? '').trim().slice(0, max);

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'Not found' });
  const me = await whoAmI(req);
  if (!me) return send(res, 401, { error: 'Sign in to TMF to use Memois.', loginUrl: AUTH_APP_URL + '/login' });

  const [, , section, id, sub] = url.pathname.split('/'); // '', 'api', section, id, sub
  if (section === 'me' && req.method === 'GET') return send(res, 200, { email: me, models: Object.keys(MODELS).filter(usable), defaultModel: DEFAULT_MODEL });
  if (section !== 'recordings') return send(res, 404, { error: 'Not found' });

  if (!id) {
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    const files = (await readdir(join(DATA, 'recordings'))).filter((f) => f.endsWith('.json'));
    const all = (await Promise.all(files.map((f) => load(f.slice(0, -5))))).filter(Boolean);
    return send(res, 200, all.map(summary).sort((a, b) => b.createdAt - a.createdAt));
  }
  if (!ID.test(id)) return send(res, 400, { error: 'Bad id' });
  const r = await load(id);

  if (sub === 'audio' && req.method === 'PUT') {
    if (r && r.owner !== me) return send(res, 403, { error: 'This recording belongs to someone else.' });
    let meta;
    try { meta = JSON.parse(decodeURIComponent(req.headers['x-memois-meta'] ?? '{}')); } catch { return send(res, 400, { error: 'Bad metadata' }); }
    if (Number(req.headers['content-length'] ?? 0) > MAX_BYTES) return send(res, 413, { error: 'Recording too large.' });
    const tmp = audioPath(id) + '.part';
    let bytes = 0;
    try {
      await pipeline(req, async function* (src) { for await (const c of src) { bytes += c.length; if (bytes > MAX_BYTES) throw new Error('too large'); yield c; } }, createWriteStream(tmp));
    } catch {
      await rm(tmp, { force: true });
      return send(res, bytes > MAX_BYTES ? 413 : 400, { error: 'Upload failed.' });
    }
    if (!bytes) { await rm(tmp, { force: true }); return send(res, 400, { error: 'Empty recording.' }); }
    await rename(tmp, audioPath(id));
    const rec = r ?? {
      id, owner: me, status: 'uploaded', transcript: null, error: null,
      name: clean(meta.name, 120) || 'Untitled meeting',
      createdAt: Number(meta.createdAt) || Date.now(),
      durationMs: Number(meta.durationMs) || 0,
      mimeType: /^audio\/[\w.+-]+(;\s*codecs=[\w.,-]+)?$/.test(meta.mimeType) ? meta.mimeType : 'audio/webm',
      source: meta.source === 'mic+system' ? 'mic+system' : 'mic',
    };
    await save({ ...rec, bytes, updatedAt: Date.now() });
    return send(res, 200, summary(await load(id)));
  }

  if (!r) return send(res, 404, { error: 'This recording no longer exists.' });

  if (sub === 'audio' && req.method === 'GET') {
    const s = await stat(audioPath(id)).catch(() => null);
    if (!s) return send(res, 404, { error: 'The audio file is missing.' });
    res.writeHead(200, { 'content-type': r.mimeType, 'content-length': s.size, 'cache-control': 'private, max-age=31536000, immutable' });
    return pipeline(createReadStream(audioPath(id)), res);
  }
  if (sub === 'transcribe' && req.method === 'POST') {
    if (r.status === 'processing') return send(res, 200, r);
    const body = await json(req);
    const model = body.model ?? DEFAULT_MODEL;
    if (!usable(model)) return send(res, 400, { error: MODELS[model] ? 'That transcription service is not set up on the server.' : 'Unknown model.' });
    const next = await update(id, () => ({ status: 'processing', error: null, model, transcriptId: null }));
    transcribe(id, model, body.speakerLabels !== false);
    return send(res, 202, next);
  }
  if (sub) return send(res, 404, { error: 'Not found' });
  if (req.method === 'GET') return send(res, 200, r);
  if (r.owner !== me) return send(res, 403, { error: 'Only the person who recorded it can change it.' });
  if (req.method === 'PATCH') {
    const name = clean((await json(req)).name, 120) || 'Untitled meeting';
    return send(res, 200, await update(id, () => ({ name })));
  }
  if (req.method === 'DELETE') {
    await rm(metaPath(id), { force: true });
    await rm(audioPath(id), { force: true });
    return send(res, 200, { ok: true });
  }
  return send(res, 405, { error: 'Method not allowed' });
}

await mkdir(join(DATA, 'recordings'), { recursive: true });
await mkdir(join(DATA, 'audio'), { recursive: true });
// Resume transcripts that were in flight when the server stopped.
for (const f of await readdir(join(DATA, 'recordings'))) {
  const r = f.endsWith('.json') && (await load(f.slice(0, -5)));
  if (r?.status === 'processing') r.transcriptId ? poll(r.id, r.transcriptId) : transcribe(r.id, usable(r.model) ? r.model : DEFAULT_MODEL, true);
}

export const server = createServer((req, res) => handle(req, res).catch((err) => {
  console.error(err);
  if (!res.headersSent) send(res, 500, { error: 'Server error.' });
  else res.destroy();
}));
server.listen(PORT, () => console.log(`memois api on :${PORT}`));
