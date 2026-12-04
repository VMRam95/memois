// node --test server/server.test.mjs — runs the API against stub Supabase, AssemblyAI and ElevenLabs servers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const listen = (handler) => new Promise((ok) => { const s = createServer(handler).listen(0, () => ok(s)); });
const USERS = { 'tok-ana': 'ana@themindfactory.es', 'tok-bob': 'bob@themindfactory.es' };

const supabase = await listen((req, res) => {
  const email = USERS[(req.headers.authorization ?? '').replace('Bearer ', '')];
  res.writeHead(email && req.headers.apikey === 'anon' ? 200 : 401, { 'content-type': 'application/json' });
  res.end(JSON.stringify(email ? { email } : { msg: 'bad_jwt' }));
});
let uploaded = 0;
const aai = await listen(async (req, res) => {
  const ok = req.headers.authorization === 'server-key';
  for await (const c of req) if (req.url === '/upload') uploaded += c.length;
  res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
  if (!ok) return res.end('{"error":"Invalid API key"}');
  if (req.url === '/upload') return res.end('{"upload_url":"https://cdn/x"}');
  if (req.url === '/transcript') return res.end('{"id":"t1"}');
  res.end(JSON.stringify({ status: 'completed', text: 'hola equipo', utterances: [{ speaker: 'A', text: 'hola equipo', start: 0 }] }));
});
// ElevenLabs stub: rejects scribe_v3 (to check the fallback) and answers scribe_v2 with two speakers.
const scribe = { models: [], bytes: 0 };
const xi = await listen(async (req, res) => {
  let raw = Buffer.alloc(0);
  for await (const c of req) raw = Buffer.concat([raw, c]);
  const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  scribe.models.push(form.get('model_id'));
  scribe.bytes = form.get('file').size;
  const ok = req.headers['xi-api-key'] === 'xi-key' && form.get('model_id') === 'scribe_v2' && form.get('diarize') === 'true';
  res.writeHead(ok ? 200 : 422, { 'content-type': 'application/json' });
  const w = (text, start, speaker_id, type = 'word') => ({ text, start, end: start + 0.3, type, speaker_id });
  res.end(JSON.stringify(ok ? { text: 'Hola. Buenas.', words: [w('Hola.', 0.1, 'speaker_0'), w(' ', 0.4, 'speaker_0', 'spacing'), w('(risas)', 0.5, 'speaker_1', 'audio_event'), w('Buenas.', 1.2, 'speaker_1')] } : { detail: { message: 'model not available' } }));
});

const data = await mkdtemp(join(tmpdir(), 'memois-'));
const port = 31000 + Math.floor(Math.random() * 1000);
const api = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
  env: { ...process.env, PORT: port, DATA_DIR: data, SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`, SUPABASE_ANON_KEY: 'anon', ASSEMBLYAI_API_KEY: 'server-key', ASSEMBLYAI_BASE: `http://127.0.0.1:${aai.address().port}`, POLL_MS: '50', ELEVENLABS_API_KEY: 'xi-key', ELEVENLABS_BASE: `http://127.0.0.1:${xi.address().port}/v1` },
  stdio: 'inherit',
});
after(async () => { api.kill(); supabase.close(); aai.close(); xi.close(); await rm(data, { recursive: true, force: true }); });
for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${port}/api/me`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }

const call = (path, token, init = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, { ...init, headers: { ...(token ? { cookie: `x=1; tmfint_access_token=${token}` } : {}), ...init.headers } });
const ID = '0b9f3c2e-1a2b-4c3d-8e9f-0123456789ab';

test('shared recordings: upload, team visibility, owner rights, server-side transcription', async () => {
  assert.equal((await call('/me')).status, 401);
  assert.equal((await call('/me', 'tok-evil')).status, 401);
  assert.deepEqual(await (await call('/me', 'tok-ana')).json(), { email: 'ana@themindfactory.es', models: ['universal-3-5-pro', 'universal-2', 'scribe_v3'], defaultModel: 'universal-3-5-pro' });

  const meta = encodeURIComponent(JSON.stringify({ name: 'Daily', createdAt: 1, durationMs: 5000, mimeType: 'audio/webm;codecs=opus', source: 'mic+system' }));
  const up = await call(`/recordings/${ID}/audio`, 'tok-ana', { method: 'PUT', headers: { 'x-memois-meta': meta }, body: new Uint8Array(2048) });
  assert.equal(up.status, 200);
  assert.equal((await up.json()).owner, 'ana@themindfactory.es');

  const list = await (await call('/recordings', 'tok-bob')).json();
  assert.equal(list.length, 1, 'the team sees everyone’s recordings');
  assert.equal(list[0].source, 'mic+system');
  assert.equal((await call(`/recordings/${ID}`, 'tok-bob', { method: 'DELETE' })).status, 403, 'only the owner deletes');
  assert.equal((await call(`/recordings/${ID}/audio`, 'tok-bob', { method: 'PUT', body: 'x' })).status, 403, 'nobody overwrites another person’s audio');
  assert.equal((await (await call(`/recordings/${ID}/audio`, 'tok-bob')).arrayBuffer()).byteLength, 2048);

  assert.equal((await call(`/recordings/${ID}/transcribe`, 'tok-bob', { method: 'POST', body: '{"model":"universal-2"}' })).status, 202);
  let r;
  for (let i = 0; i < 50 && r?.status !== 'done'; i++) { await new Promise((ok) => setTimeout(ok, 50)); r = await (await call(`/recordings/${ID}`, 'tok-ana')).json(); }
  assert.equal(r.status, 'done');
  assert.equal(r.transcript.utterances[0].text, 'hola equipo');
  assert.equal(uploaded, 2048, 'the audio went to AssemblyAI with the server key');

  assert.equal((await call(`/recordings/${ID}/transcribe`, 'tok-bob', { method: 'POST', body: '{"model":"nope"}' })).status, 400);
  assert.equal((await call(`/recordings/${ID}/transcribe`, 'tok-bob', { method: 'POST', body: '{"model":"scribe_v3"}' })).status, 202);
  r = null;
  for (let i = 0; i < 50 && r?.status !== 'done'; i++) { await new Promise((ok) => setTimeout(ok, 50)); r = await (await call(`/recordings/${ID}`, 'tok-ana')).json(); }
  assert.equal(r.status, 'done', r.error);
  assert.deepEqual(scribe.models, ['scribe_v3', 'scribe_v2'], 'falls back to the previous Scribe model');
  assert.equal(scribe.bytes, 2048, 'the audio went to ElevenLabs with the server key');
  assert.equal(r.transcript.model, 'scribe_v2');
  assert.deepEqual(r.transcript.utterances, [{ speaker: 'A', text: 'Hola.', start: 100 }, { speaker: 'B', text: 'Buenas.', start: 1200 }]);

  assert.equal((await (await call(`/recordings/${ID}`, 'tok-ana', { method: 'PATCH', body: '{"name":"Retro"}' })).json()).name, 'Retro');
  assert.equal((await call(`/recordings/${ID}`, 'tok-ana', { method: 'DELETE' })).status, 200);
  assert.equal((await (await call('/recordings', 'tok-ana')).json()).length, 0);
  assert.equal((await call('/recordings/..%2F..%2Fetc%2Fpasswd', 'tok-ana')).status, 400);
});
