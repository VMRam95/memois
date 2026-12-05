// node --test server/server.test.mjs — runs the Notes API against stub Supabase, ElevenLabs and Cortex servers.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const listen = (handler) => new Promise((ok) => { const s = createServer(handler).listen(0, () => ok(s)); });
const USERS = { 'tok-ana': 'ana@themindfactory.es', 'tok-bob': 'bob@themindfactory.es' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const supabase = await listen((req, res) => {
  const email = USERS[(req.headers.authorization ?? '').replace('Bearer ', '')];
  res.writeHead(email && req.headers.apikey === 'anon' ? 200 : 401, { 'content-type': 'application/json' });
  const user_metadata = email === USERS['tok-ana'] ? { full_name: 'Ana García' } : {};
  res.end(JSON.stringify(email ? { email, user_metadata } : { msg: 'bad_jwt' }));
});

// ElevenLabs stub: single-use live tokens, and batch Scribe that rejects scribe_v3 (to check the fallback).
const scribe = { models: [], bytes: 0, tokens: 0 };
const xi = await listen(async (req, res) => {
  let raw = Buffer.alloc(0);
  for await (const c of req) raw = Buffer.concat([raw, c]);
  if (req.headers['xi-api-key'] !== 'xi-key') { res.writeHead(401); return res.end('{"detail":"bad key"}'); }
  if (req.url === '/v1/single-use-token/realtime_scribe') { scribe.tokens++; res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"token":"one-use"}'); }
  const form = await new Response(raw, { headers: { 'content-type': req.headers['content-type'] } }).formData();
  scribe.models.push(form.get('model_id'));
  scribe.bytes = form.get('file').size;
  const ok = form.get('model_id') === 'scribe_v2' && form.get('diarize') === 'true' && scribe.bytes !== 13; // 13 bytes = a file Scribe cannot read
  res.writeHead(ok ? 200 : 422, { 'content-type': 'application/json' });
  const w = (text, start, speaker_id, type = 'word') => ({ text, start, end: start + 0.3, type, speaker_id });
  res.end(JSON.stringify(ok ? { text: 'Hola. Soy Bob, lo despliego el viernes.', language_code: 'spa', words: [w('Hola.', 0.1, 'speaker_0'), w(' ', 0.4, 'speaker_0', 'spacing'), w('(risas)', 0.5, 'speaker_1', 'audio_event'), w('Soy Bob, lo despliego el viernes.', 1.2, 'speaker_1')] } : { detail: { message: 'model not available' } }));
});

// Cortex runner stub: answers every turn with fenced JSON notes, like a chatty model would.
const cortex = { turns: [], reply: null };
const cx = await listen(async (req, res) => {
  let s = '';
  for await (const c of req) s += c;
  if (req.headers.authorization !== 'Bearer cx-token') { res.writeHead(401); return res.end('{}'); }
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.method === 'POST') { cortex.turns.push(JSON.parse(s)); return res.end(JSON.stringify({ turnId: 't' + cortex.turns.length, status: 'queued' })); }
  const n = cortex.turns.length;
  const notes = cortex.reply ?? { title: 'Notes launch', summary: `Summary ${n}`, keyPoints: ['Launch Notes'], decisions: [{ text: 'Deploy on Friday', quote: 'lo despliego el viernes.' }], tasks: [{ title: 'Deploy Notes', owner: 'Bob', due: 'Friday', quote: 'Lo despliego el viernes.' }], extra: 'ignored' };
  const tokenUsage = { last: { inputTokens: 100, outputTokens: 20, cachedInputTokens: 50, totalTokens: 120 }, total: { totalTokens: 120 } };
  res.end(JSON.stringify({ status: 'done', doneAt: Date.now(), tokenUsage, content: 'Here you go:\n```json\n' + JSON.stringify(notes) + '\n```' }));
});

const data = await mkdtemp(join(tmpdir(), 'notes-'));
const port = 31000 + Math.floor(Math.random() * 1000);
const SERVER = new URL('./server.mjs', import.meta.url).pathname;
const ENV = {
  ...process.env, PORT: port, DATA_DIR: data, SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`, SUPABASE_ANON_KEY: 'anon',
  ELEVENLABS_API_KEY: 'xi-key', ELEVENLABS_BASE: `http://127.0.0.1:${xi.address().port}/v1`,
  CORTEX_URL: `http://127.0.0.1:${cx.address().port}`, CORTEX_RUNNER_TOKEN: 'cx-token', CORTEX_POLL_MS: '20', LIVE_NOTES_MS: '150',
};
const api = spawn(process.execPath, [SERVER], { env: ENV, stdio: 'inherit' });
after(async () => { api.kill(); supabase.close(); xi.close(); cx.close(); await rm(data, { recursive: true, force: true }); });
for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${port}/api/me`); break; } catch { await sleep(100); } }

const call = (path, token, init = {}) => fetch(`http://127.0.0.1:${port}/api${path}`, {
  ...init,
  headers: { ...(token?.startsWith('nt_') ? { authorization: 'Bearer ' + token } : token ? { cookie: `x=1; tmfint_access_token=${token}` } : {}), ...init.headers },
});
const json = (path, token, init) => call(path, token, init).then((r) => r.json());
const post = (path, token, body) => call(path, token, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const until = async (fn, what) => { for (let i = 0; i < 100; i++) { const v = await fn(); if (v) return v; await sleep(50); } assert.fail('timed out waiting for ' + what); };
const ID = '0b9f3c2e-1a2b-4c3d-8e9f-0123456789ab';

// Reads Server-Sent Events until `match` returns true for one event's data.
async function sse(path, token, match) {
  const res = await call(path, token);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  const reader = res.body.getReader();
  let buf = '';
  const seen = [];
  return {
    seen,
    async wait() {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) assert.fail('stream ended');
        buf += new TextDecoder().decode(value);
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i); buf = buf.slice(i + 2);
          const event = /^event: (.+)$/m.exec(frame)?.[1];
          const d = /^data: (.+)$/m.exec(frame)?.[1];
          if (!d) continue;
          const v = JSON.parse(d);
          seen.push({ event, v });
          if (match(event, v)) { reader.cancel(); return v; }
        }
      }
    },
  };
}

test('identity: TMF cookie required', async () => {
  assert.equal((await call('/me')).status, 401);
  assert.equal((await call('/me', 'tok-evil')).status, 401);
  const me = await json('/me', 'tok-ana');
  assert.deepEqual({ ...me, people: undefined }, { email: 'ana@themindfactory.es', name: 'Ana García', agent: false, notesEnabled: true, prefs: { live: true, transcript: true, release: true }, people: undefined, prices: { live: null, final: null } });
  assert.equal(me.people['ana@themindfactory.es'], 'Ana García', 'names come from the TMF account, as in Matrix');
  const out = await call('/logout', null, { redirect: 'manual' });
  assert.equal(out.status, 302);
  assert.match(out.headers.get('set-cookie'), /tmfint_access_token=; Domain=\.internal\.themindfactory\.es; Path=\/; Max-Age=0/);
});

test('live meeting: segments, team stream, live notes, then upload, transcript and final notes', async () => {
  assert.deepEqual(await json('/live/token', 'tok-ana', { method: 'POST' }), { token: 'one-use', model: 'scribe_v3_live' });

  // Bob is watching the notifications when Ana goes live.
  const bell = await sse('/notifications/events', 'tok-bob', (e, v) => e === 'notification' && v.kind === 'live');
  const meta = { name: 'Meeting 4 Dec', autoName: true, createdAt: 1, mimeType: 'audio/webm;codecs=opus', source: 'mic+system' };
  assert.equal((await post(`/recordings/${ID}/live`, 'tok-ana', { ...meta, segments: [{ i: 0, parts: [{ speaker: 'A', text: 'Hola, yo soy Ana.', start: 100 }] }], partial: 'Lo desp' })).status, 200);
  const n = await bell.wait();
  assert.equal(n.url, '#/live/' + ID, 'the notice opens the live minutes');
  assert.equal(n.except, 'ana@themindfactory.es', 'the person recording is not told about it');
  assert.equal(n.person, 'Ana García', 'each app words the notice in its own language, with the account name');

  assert.equal((await post(`/recordings/${ID}/live`, 'tok-bob', { segments: [] })).status, 403, 'only the recorder sends live lines');
  const live = await json('/live', 'tok-bob');
  assert.equal(live.length, 1);
  assert.equal(live[0].status, 'live');

  // Bob follows the meeting: the next line arrives as an event, with the upsert by segment index.
  const watch = await sse(`/recordings/${ID}/events`, 'tok-bob', (e, v) => v.live?.segments?.length === 2);
  await post(`/recordings/${ID}/live`, 'tok-ana', { ...meta, segments: [{ i: 1, parts: [{ speaker: 'B', text: 'Lo despliego el viernes.', start: 1200 }] }, { i: 0, parts: [{ speaker: 'A', text: 'Hola, yo soy Ana.', start: 100 }] }], partial: '' });
  const seen = await watch.wait();
  assert.deepEqual(seen.live.segments.map((s) => s.parts[0].text), ['Hola, yo soy Ana.', 'Lo despliego el viernes.']);
  assert.deepEqual(seen.speakers, ['A', 'B']);
  assert.deepEqual(seen.speakerNames, { A: 'Ana' }, '"yo soy Ana" names speaker A');
  await post(`/recordings/${ID}/live`, 'tok-ana', { ...meta, segments: [{ i: 2, parts: [{ speaker: 'C', text: 'Yo soy consciente de eso, y me llamo Ana también.', start: 2000 }] }] });
  assert.deepEqual((await json(`/recordings/${ID}`, 'tok-bob')).speakerNames, { A: 'Ana' }, 'a lowercase word or a name already taken does not count');

  // Live notes from Cortex every LIVE_NOTES_MS, with the cheap model; the auto name becomes the meeting title.
  const r1 = await until(async () => { const r = await json(`/recordings/${ID}`, 'tok-bob'); return r.notes && r; }, 'live notes');
  assert.equal(r1.notes.kind, 'live');
  assert.equal(r1.name, 'Notes launch');
  assert.deepEqual(r1.notes.tasks, [{ title: 'Deploy Notes', owner: 'Bob', due: null, quote: 'Lo despliego el viernes.', addedAt: r1.notes.at }], 'unknown fields dropped, non-ISO dates nulled');
  assert.equal(cortex.turns[0].options.model, 'gpt-6.1-terra');
  assert.equal(cortex.turns[0].options.access, 'read');
  assert.match(cortex.turns[0].attachments[0].text, /\[0:00\] Ana: Hola, yo soy Ana\.\n\[0:01\] Speaker B: Lo despliego el viernes\./);
  assert.match(cortex.turns[0].input, /still in progress/);
  assert.match(cortex.turns[0].input, /Cortex.*never a person/, 'Cortex is never a task owner');
  assert.ok(r1.live.events.some((e) => e.kind === 'join' && e.who === 'bob@themindfactory.es'), 'Bob joining shows in the live transcript');
  assert.deepEqual(r1.viewers, ['bob@themindfactory.es'], 'Bob is following it (a closed tab leaves after 15 s)');

  // The next live notes get the previous ones and only the new lines; nothing the meeting had is lost.
  cortex.reply = { title: 'x', summary: 'Second summary', keyPoints: [], decisions: [], tasks: [{ title: 'Create a Jira ticket', owner: 'Cortes', quote: 'crea un ticket' }], commands: [{ text: 'Create a Jira ticket', quote: 'Cortex, crea un ticket' }] };
  const turns = cortex.turns.length;
  await post(`/recordings/${ID}/live`, 'tok-ana', { ...meta, segments: [{ i: 3, parts: [{ speaker: 'A', text: 'Cortex, crea un ticket.', start: 3000 }] }], paused: true });
  const r2 = await until(async () => { const r = await json(`/recordings/${ID}`, 'tok-bob'); return r.notes?.summary === 'Second summary' && r; }, 'merged live notes');
  const turn = cortex.turns[turns];
  assert.equal(turn.attachments[1].name, 'previous-notes.json');
  assert.doesNotMatch(turn.attachments[0].text, /yo soy Ana/, 'only the recent lines go again');
  assert.match(turn.input, /COMPLETE updated notes/);
  assert.deepEqual(r2.notes.decisions.map((d) => d.text), ['Deploy on Friday'], 'a decision the model left out comes back');
  assert.deepEqual(r2.notes.tasks.map((t) => [t.title, t.owner]), [['Create a Jira ticket', null], ['Deploy Notes', 'Bob']]);
  assert.equal(r2.notes.tasks[0].addedAt, r2.notes.at, 'new items are marked');
  assert.equal(r2.notes.commands[0].text, 'Create a Jira ticket');
  assert.deepEqual(r2.notes.keyPoints, ['Launch Notes']);
  assert.equal(r2.paused, true);
  assert.ok(r2.live.events.some((e) => e.kind === 'pause'), 'the pause is visible to everyone');
  assert.ok(r2.usage.live.calls >= 2 && r2.usage.live.input >= 200 && r2.usage.live.cached >= 100, 'token use is added up');
  cortex.reply = null;
  await post(`/recordings/${ID}/live`, 'tok-ana', { ...meta, segments: [], paused: false });

  // Anyone can fix a name by hand.
  assert.deepEqual((await json(`/recordings/${ID}/speakers`, 'tok-bob', { method: 'PATCH', body: '{"speaker":"C","name":"Carla"}' })).speakerNames, { A: 'Ana', C: 'Carla' });

  // Stop: the upload ends the live session and is transcribed straight away, with speakers.
  const up = await call(`/recordings/${ID}/audio`, 'tok-ana', { method: 'PUT', headers: { 'x-memois-meta': encodeURIComponent(JSON.stringify({ ...meta, durationMs: 5000 })) }, body: new Uint8Array(2048) });
  assert.equal(up.status, 200);
  const done = await until(async () => { const r = await json(`/recordings/${ID}`, 'tok-ana'); return r.status === 'done' && r.notesStatus === 'done' && r; }, 'transcript and final notes');
  assert.deepEqual(scribe.models, ['scribe_v3', 'scribe_v2'], 'falls back to the previous Scribe model');
  assert.equal(scribe.bytes, 2048);
  assert.deepEqual(done.transcript.utterances, [{ speaker: 'A', text: 'Hola.', start: 100 }, { speaker: 'B', text: 'Soy Bob, lo despliego el viernes.', start: 1200 }]);
  assert.deepEqual(done.speakerNames, { B: 'Bob' }, 'names follow the final transcript');
  assert.equal(done.transcript.language, 'spa');
  assert.equal(done.bytes, 2048);
  assert.equal(done.durationMs, 5000);
  assert.ok(done.uploadedAt && done.transcribedAt);
  assert.equal(done.notes.kind, 'final');
  assert.equal(done.notes.model, 'gpt-6.1-sol');
  assert.equal(done.usage.final.calls, 1);
  assert.equal(done.paused, false);
  assert.equal(cortex.turns.at(-1).options.effort, 'medium');
  assert.equal((await json('/live', 'tok-bob')).length, 0, 'no longer live');

  const list = await json('/recordings', 'tok-bob');
  assert.equal(list[0].text, 'Hola. Soy Bob, lo despliego el viernes.');
  assert.equal(list[0].notes, undefined, 'the list stays light');

  const mine = await json('/notifications', 'tok-ana');
  assert.ok(mine.items.some((x) => x.kind === 'transcript' && x.to === 'ana@themindfactory.es'));
  assert.ok(!mine.items.some((x) => x.kind === 'live'), 'Ana does not get her own live notice');
  assert.ok((await json('/notifications', 'tok-bob')).items.some((x) => x.kind === 'transcript' && x.to === 'bob@themindfactory.es'), 'whoever followed it live hears about the transcript too');

  // Renaming by hand stops later notes from renaming it.
  assert.equal((await json(`/recordings/${ID}`, 'tok-ana', { method: 'PATCH', body: '{"name":"Retro"}' })).name, 'Retro');
  assert.equal((await post(`/recordings/${ID}/live`, 'tok-ana', { segments: [] })).status, 409, 'a finished recording cannot go live again');
});

test('a recording kept private while live is hidden from the team until it is shared', async () => {
  const P = '5a6b7c8d-1111-4222-8333-944455566677';
  const meta = { name: 'One to one', createdAt: Date.now(), share: false };
  assert.equal((await post(`/recordings/${P}/live`, 'tok-ana', { ...meta, segments: [] })).status, 200);
  assert.equal((await json('/live', 'tok-bob')).length, 0);
  assert.equal((await call(`/recordings/${P}`, 'tok-bob')).status, 404);
  assert.ok(!(await json('/recordings', 'tok-bob')).some((r) => r.id === P));
  assert.equal((await json(`/recordings/${P}`, 'tok-ana')).share, false, 'the owner still sees it');
  assert.ok(!(await json('/notifications', 'tok-bob')).items.some((n) => n.kind === 'live' && n.url.endsWith(P)), 'no live notice');
  await post(`/recordings/${P}/live`, 'tok-ana', { ...meta, share: true, segments: [] });
  assert.equal((await json(`/recordings/${P}`, 'tok-bob')).id, P);
  await until(async () => (await json('/notifications', 'tok-bob')).items.some((n) => n.kind === 'live' && n.url.endsWith(P)), 'the live notice once shared');
  assert.equal((await call(`/recordings/${P}`, 'tok-ana', { method: 'DELETE' })).status, 200);
});

test('agent tokens are personal, read-only and revocable', async () => {
  const created = await (await post('/tokens', 'tok-ana', { name: 'Claude' })).json();
  assert.match(created.token, /^nt_[\w-]{30,}$/);
  assert.equal((await json('/tokens', 'tok-bob')).length, 0, 'tokens are personal');
  const listed = await json('/tokens', 'tok-ana');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].hash, undefined, 'the hash never leaves the server');

  assert.equal((await call('/live', created.token)).status, 200);
  assert.equal((await json('/me', created.token)).agent, true);
  assert.equal((await post('/live/token', created.token, {})).status, 403, 'agents cannot spend ElevenLabs credit');
  assert.equal((await call(`/recordings/${ID}`, created.token, { method: 'DELETE' })).status, 403);
  assert.equal((await call('/tokens', created.token)).status, 403);
  assert.equal((await call('/me', 'nt_' + 'x'.repeat(32))).status, 401);

  assert.equal((await call('/tokens/' + created.id, 'tok-ana', { method: 'DELETE' })).status, 200);
  assert.equal((await call('/live', created.token)).status, 401, 'revoked straight away');
});

test('release announcement reaches everyone, and the bell remembers what was seen', async () => {
  const open = await sse('/notifications/events', 'tok-bob', (e, v) => e === 'notification' && v.kind === 'release');
  execFileSync(process.execPath, [SERVER, 'announce', '2.0.0', 'Notes 2.0 is here', 'Live transcripts and AI notes'], { env: ENV });
  assert.equal((await open.wait()).title, 'Notes 2.0 is here', 'apps already open get it too');
  const bob = await json('/notifications', 'tok-bob');
  const rel = bob.items.find((x) => x.kind === 'release');
  assert.equal(rel.version, '2.0.0');
  assert.equal(rel.url, '#/news');
  assert.ok(rel.at > bob.seenAt);
  assert.deepEqual(bob.readIds, []);
  await post('/notifications/seen', 'tok-bob', { id: rel.id });
  const one = await json('/notifications', 'tok-bob');
  assert.deepEqual(one.readIds, [rel.id], 'one notice marked as read');
  assert.equal(one.seenAt, bob.seenAt, 'the others stay unread');
  assert.deepEqual((await json('/notifications', 'tok-ana')).readIds, [], 'only for that person');
  await post('/notifications/seen', 'tok-bob', {});
  const all = await json('/notifications', 'tok-bob');
  assert.ok(all.seenAt >= rel.at, 'mark all as read');
  assert.deepEqual(all.readIds, []);
});

test('notification preferences, and the owner hears when a transcription fails', async () => {
  assert.deepEqual((await json('/me', 'tok-bob')).prefs, { live: true, transcript: true, release: true });
  const put = (body) => call('/me/prefs', 'tok-bob', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
  assert.deepEqual(await put({ release: false, live: 'no', other: true }), { live: true, transcript: true, release: false }, 'known kinds and booleans only');
  assert.equal((await json('/me', 'tok-bob')).prefs.release, false, 'kept for the next session');
  assert.ok(!(await json('/notifications', 'tok-bob')).items.some((n) => n.kind === 'release'), 'a muted kind leaves the bell');
  assert.ok((await json('/notifications', 'tok-ana')).items.some((n) => n.kind === 'release'), 'other people keep theirs');

  const BAD = '7d1e2f3a-4b5c-4d6e-8f70-112233445566';
  const meta = encodeURIComponent(JSON.stringify({ name: 'Broken audio', durationMs: 1000, mimeType: 'audio/webm', createdAt: Date.now() }));
  const up = await (await call(`/recordings/${BAD}/audio`, 'tok-bob', { method: 'PUT', headers: { 'x-memois-meta': meta }, body: 'not an audio!' })).json();
  assert.equal(up.status, 'processing');
  assert.ok(up.processingAt > 0, 'the app estimates progress from processingAt');
  await until(async () => (await json(`/recordings/${BAD}`, 'tok-bob')).status === 'failed', 'the failed transcription');
  const n = await until(async () => (await json('/notifications', 'tok-bob')).items.find((x) => x.title === 'Transcription failed'), 'the failure notice');
  assert.equal(n.url, '#/r/' + BAD);
  assert.ok(!(await json('/notifications', 'tok-ana')).items.some((x) => x.title === 'Transcription failed'), 'only the owner is told');
  assert.equal((await call(`/recordings/${BAD}`, 'tok-bob', { method: 'DELETE' })).status, 200);
  assert.equal((await call('/me/prefs', 'nt_fake', { method: 'PUT', body: '{}' })).status, 401);
});

test('owner rights and paths', async () => {
  assert.equal((await call(`/recordings/${ID}`, 'tok-bob', { method: 'DELETE' })).status, 403, 'only the owner deletes');
  assert.equal((await call(`/recordings/${ID}/audio`, 'tok-bob', { method: 'PUT', body: 'x' })).status, 403, 'nobody overwrites another person’s audio');
  assert.equal((await (await call(`/recordings/${ID}/audio`, 'tok-bob')).arrayBuffer()).byteLength, 2048);
  assert.equal((await call(`/recordings/${ID}/notes`, 'tok-bob', { method: 'POST' })).status, 202, 'anyone can ask for the notes again');
  assert.equal((await call('/recordings/..%2F..%2Fetc%2Fpasswd', 'tok-ana')).status, 400);
  await until(async () => (await json(`/recordings/${ID}`, 'tok-ana')).notesStatus === 'done', 'notes again');
  assert.equal((await call(`/recordings/${ID}`, 'tok-ana', { method: 'DELETE' })).status, 200);
  assert.equal((await json('/recordings', 'tok-ana')).length, 0);
});

test('an upload left in "uploaded" (Notes 1.x) is transcribed when the server starts', async () => {
  // Its own server and data, last, so the shared stubs' counters stay as the other tests expect.
  const dir = await mkdtemp(join(tmpdir(), 'notes-legacy-'));
  const LEGACY = '5e1ec7ed-0000-4000-8000-0000000000aa';
  await mkdir(join(dir, 'recordings'), { recursive: true });
  await mkdir(join(dir, 'audio'), { recursive: true });
  await writeFile(join(dir, 'audio', LEGACY), Buffer.alloc(2048));
  await writeFile(join(dir, 'recordings', LEGACY + '.json'), JSON.stringify({ id: LEGACY, owner: USERS['tok-bob'], status: 'uploaded', transcript: null, error: null, name: 'Legacy upload', createdAt: 1, durationMs: 1000, mimeType: 'audio/webm', source: 'mic', bytes: 2048 }));
  const p2 = port + 1;
  const api2 = spawn(process.execPath, [SERVER], { env: { ...ENV, PORT: p2, DATA_DIR: dir }, stdio: 'inherit' });
  try {
    const get = () => fetch(`http://127.0.0.1:${p2}/api/recordings/${LEGACY}`, { headers: { cookie: 'tmfint_access_token=tok-bob' } }).then((r) => r.json()).catch(() => ({}));
    const r = await until(async () => { const v = await get(); return v.status === 'done' && v; }, 'the legacy transcript');
    assert.ok(r.processingAt > 0 && r.transcript.text, 'went through processing to a transcript');
  } finally {
    api2.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
